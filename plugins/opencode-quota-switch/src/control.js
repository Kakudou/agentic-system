// Location-wide routing control shared by the budget and legacy routers.
// The pause flag lives in memory. It is hydrated once at setup, before any hook registers,
// and flipped synchronously by the commands. Hooks never wait on storage to learn it.

const prefix = "[quota-switch] "

// Thrown when an operation outlived a pause/resume change. Callers swallow it and discard the result.
export class Stale extends Error {
  constructor() { super(prefix + "Routing control changed during this operation.") }
}

const notFound = error => error?.status === 404 || error?.statusCode === 404 ||
  /NotFound/.test(error?._tag ?? error?.name ?? "")

export function createControl(ctx, { now, log }) {
  const directory = ctx.location?.directory ?? ""
  const key = "quota-pause/" + encodeURIComponent(directory)
  let paused = null
  let generation = 0
  let latest = 0
  let chain = Promise.resolve()

  // Every operation captures the generation it started in. A later pause or resume invalidates it.
  function op() {
    const gen = generation
    const startedPaused = Boolean(paused)
    const valid = () => generation === gen
    const live = () => valid() && !paused
    return { gen, paused: startedPaused, valid, live, check() { if (!live()) throw new Stale() } }
  }

  // Run a hook body as one guarded operation. While paused the hook is a no-op.
  function guard(fn) {
    return async (...args) => {
      if (paused) return
      const current = op()
      try { return await fn(current, ...args) }
      catch (error) {
        if (error instanceof Stale || !current.valid()) return
        throw error
      }
    }
  }

  // One control queue. Command commit phases run in admission order. Lookups happen before admission
  // to the queue, so a command never waits on another command's meter reads.
  function commit(work) {
    const next = chain.catch(() => {}).then(work)
    chain = next.catch(() => {})
    return next
  }

  async function hydrate() {
    try {
      const saved = await ctx.storage.get(key)
      if (Number.isFinite(saved?.since)) paused = { since: saved.since }
    } catch {
      log(prefix + "Could not read the saved pause state. Routing starts unpaused.")
    }
  }

  // Durable state always mirrors the in-memory flag at write time, so the last command wins.
  async function persist() {
    const state = paused
    try {
      if (state) await ctx.storage.set(key, { since: state.since, directory })
      else await ctx.storage.remove(key)
      return true
    } catch {
      log(prefix + "Could not save the pause state.")
      return false
    }
  }

  // Returns false for a missing session (no session, or the host reports 404).
  async function sessionExists(sessionID) {
    if (!sessionID) return false
    try { await ctx.session.get({ sessionID }); return true }
    catch (error) { if (notFound(error)) return false; throw error }
  }

  function bind({ meter, router, notify }) {
    const iso = at => new Date(at).toISOString()
    const say = async (sessionID, message) => { if (await sessionExists(sessionID)) await notify(sessionID, message) }
    const label = model => model ? model.providerID + "/" + model.id + (model.variant ? "#" + model.variant : "") : null

    async function pause({ sessionID } = {}) {
      // A no-op command does not supersede an in-flight one.
      if (paused) {
        const since = paused.since
        return commit(() => say(sessionID, "Routing already paused since " + iso(since)))
      }
      latest++
      paused = { since: now() }
      generation++
      log(prefix + "Routing paused for " + (directory || "this location"))
      return commit(async () => {
        const saved = await persist()
        await say(sessionID, saved ? "Routing paused · plugin limits bypassed until /quota-resume"
          : "Routing paused until restart; could not save")
      })
    }

    async function resume({ sessionID } = {}) {
      if (!paused) return commit(() => say(sessionID, "Routing is not paused"))
      const seq = ++latest
      paused = null
      generation++
      meter.invalidate()
      const current = op()
      log(prefix + "Routing resumed for " + (directory || "this location"))
      // Fresh evidence first, outside the queue.
      const mark = meter.mark()
      await meter.force(router.thresholds(), mark).catch(() => {})
      return commit(async () => {
        const saved = await persist()
        if (!current.valid()) return
        router.rearm()
        let selected = null
        if (seq === latest && await sessionExists(sessionID)) {
          try { selected = await router.reconcile(sessionID, current, { kind: "resume" }) }
          catch (error) { if (error instanceof Stale || !current.valid()) return; throw error }
        }
        if (!current.valid()) return
        await say(sessionID, "Routing resumed" + (selected ? " · " + label(selected) : "") +
          (saved ? "" : "; could not clear the saved pause"))
      })
    }

    async function refresh({ sessionID } = {}) {
      const seq = ++latest
      const current = op()
      // Cooldown identities are observed before the evidence reading starts.
      const observed = current.paused ? null : await router.observeCooldowns()
      const mark = meter.mark()
      await meter.force(router.thresholds(), mark)
      return commit(async () => {
        if (!current.valid() || seq !== latest) return
        if (current.paused) {
          const summary = await router.observe(mark)
          if (!current.valid()) return
          await say(sessionID, "Observed only (routing paused) · " + summary)
          return
        }
        try {
          const summary = await router.refresh(mark, current, observed)
          let selected = null
          if (await sessionExists(sessionID)) {
            selected = await router.reconcile(sessionID, current, { kind: "refresh", forced: mark })
          }
          current.check()
          await say(sessionID, "Quota refreshed · " + summary + (selected ? " · " + label(selected) : ""))
        } catch (error) {
          if (error instanceof Stale || !current.valid()) return
          throw error
        }
      })
    }

    return { pause, resume, refresh }
  }

  async function register(handlers) {
    if (!ctx.command?.transform) return
    await ctx.command.transform(editor => {
      editor.add({ name: "quota-pause", description: "Pause quota routing in this location; plugin limits are bypassed until /quota-resume",
        execute: input => handlers.pause(input) })
      editor.add({ name: "quota-resume", description: "Resume quota routing in this location",
        execute: input => handlers.resume(input) })
      editor.add({ name: "quota-refresh", description: "Read every quota meter now and update holds after an external reset",
        execute: input => handlers.refresh(input) })
    })
  }

  return {
    hydrate, op, guard, bind, register, notFound,
    get paused() { return Boolean(paused) },
    get since() { return paused?.since ?? null },
    get generation() { return generation },
  }
}
