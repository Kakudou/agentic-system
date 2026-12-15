import { modelRef, modelKey, same } from "./config.js"
import { modelLabel } from "./forced.js"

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
  let policyGeneration = 0
  let resizeBarrier = null
  let latest = 0
  let switchRequest = 0
  let chain = Promise.resolve()

  // Every operation captures the generation it started in. A later pause or resume invalidates it.
  function op() {
    const gen = generation
    const startedPaused = Boolean(paused)
    const policy = policyGeneration
    const valid = () => generation === gen && policyGeneration === policy
    const live = () => valid() && !paused
    return { gen, policy, paused: startedPaused, valid, live, check() { if (!live()) throw new Stale() } }
  }

  // Run a hook body as one guarded operation. While paused the hook is a no-op.
  function guard(fn) {
    return async (...args) => {
      // Resize is a policy mutation, not a bypass. Re-evaluate an overlapping
      // admission against the new policy rather than silently accepting it.
      for (;;) {
        if (paused) return
        while (resizeBarrier && !paused) await resizeBarrier
        if (paused) return
        const current = op()
        try {
          const value = await fn(current, ...args)
          if (current.gen === generation && current.policy !== policyGeneration) continue
          return value
        } catch (error) {
          if (current.gen === generation && current.policy !== policyGeneration) continue
          if (error instanceof Stale || !current.valid()) return
          throw error
        }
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
      if (Number.isFinite(saved?.since)) paused = { since: saved.since, ...(saved.forced ? { forced: modelRef(saved.forced) } : {}) }
    } catch {
      log(prefix + "Could not read the saved pause state. Routing starts unpaused.")
    }
  }

  // Durable state always mirrors the in-memory flag at write time, so the last command wins.
  async function persist() {
    const state = paused
    try {
      if (state) await ctx.storage.set(key, { since: state.since, directory, ...(state.forced ? { forced: state.forced } : {}) })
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

  function bind({ meter, router, notify, forced }) {
    const iso = at => new Date(at).toISOString()
    const say = async (sessionID, message) => { if (await sessionExists(sessionID)) await notify(sessionID, message) }
    const label = model => model ? model.providerID + "/" + model.id + (model.variant ? "#" + model.variant : "") : null

    async function pause({ sessionID } = {}) {
      switchRequest++
      // A no-op command does not supersede an in-flight one.
      if (paused && !paused.forced) {
        const since = paused.since
        return commit(() => say(sessionID, "Routing already paused since " + iso(since)))
      }
      latest++
      const wasForced = Boolean(paused?.forced)
      paused = { since: now() }
      generation++
      log(prefix + "Routing paused for " + (directory || "this location"))
      return commit(async () => {
        const saved = await persist()
        if (wasForced && !paused?.forced) {
          await forced.apply(sessionID)
          await forced.restoreAll(sessionID)
        }
        await say(sessionID, saved ? "Routing paused · plugin limits bypassed until /quota-resume" +
          (router.automatic?.() ? " · Active → paused · all configured providers · provider limits still apply" : "")
          : "Routing paused until restart; could not save")
      })
    }

    async function resume({ sessionID } = {}) {
      switchRequest++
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
        await forced.apply(sessionID)
        await forced.restoreAll(sessionID)
        if (!current.valid()) return
        router.rearm()
        let selected = null
        if (seq === latest && await sessionExists(sessionID)) {
          try { selected = await router.reconcile(sessionID, current, { kind: "resume" }) }
          catch (error) { if (error instanceof Stale || !current.valid()) return; throw error }
        }
        if (!current.valid()) return
        await say(sessionID, "Routing resumed" + (selected ? " · " + label(selected) : "") +
          (router.automatic?.() ? " · Paused → active · fresh quota; all configured providers" +
            (selected ? "" : " · selection unchanged or blocked") : "") +
          (saved ? "" : "; could not clear the saved pause"))
      })
    }

    async function switchModel({ sessionID, prompt } = {}) {
      const input = String(prompt?.text ?? "").trim()
      if (!input || input === "list") {
        const { data: catalog } = await ctx.model.list()
        const models = catalog.filter(m => m.enabled !== false).map(m => modelKey(m)).sort()
        return say(sessionID, "Usage: /quota-switch provider/model[#variant] · Available: " + models.join(", "))
      }
      let target
      try { target = modelRef(input) }
      catch { return say(sessionID, "Usage: /quota-switch provider/model[#variant]") }
      const seq = ++switchRequest
      const { data: catalog } = await ctx.model.list()
      const info = catalog.find(m => m.enabled !== false && modelKey(m) === modelKey(target))
      if (!info || (target.variant && target.variant !== "default" && Array.isArray(info.variants) &&
          !info.variants.some(v => (v?.id ?? v) === target.variant))) {
        return say(sessionID, "Model or variant unavailable: " + modelLabel(target))
      }
      return commit(async () => {
        if (seq !== switchRequest) return
        latest++
        if (!same(paused?.forced, target)) {
          paused = { since: now(), forced: target }
          generation++
        }
        const saved = await persist()
        if (await sessionExists(sessionID)) await forced.apply(sessionID)
        if (seq !== switchRequest || !same(paused?.forced, target)) return
        await say(sessionID, "Routing forced · " + modelLabel(target) + " · all agents in this location · provider limits still apply" +
          (saved ? "" : " · not saved; until restart"))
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
          await say(sessionID, "Quota refreshed · " + summary + (selected ? " · " + label(selected) : "") +
            (router.automatic?.() ? " · Active · accrued usage and adjustments preserved" + (selected ? "" : " · selection unchanged or blocked") : ""))
        } catch (error) {
          if (error instanceof Stale || !current.valid()) return
          throw error
        }
      })
    }

    async function resize({ sessionID, prompt } = {}) {
      return commit(async () => {
        if (paused) return say(sessionID, "Routing paused; resume before resizing quota.")
        // The barrier applies even while the command reads fresh telemetry. All
        // new hooks wait and overlapping hooks must recheck after it settles.
        let release
        resizeBarrier = new Promise(resolve => { release = resolve })
        policyGeneration++
        latest++
        const current = op()
        try {
          const result = await router.resize(prompt?.text, current)
          current.check()
          if (!result.changed) return say(sessionID, result.message)
          router.rearm()
          const selected = await sessionExists(sessionID) ? await router.reconcile(sessionID, current) : null
          current.check()
          await say(sessionID, "Quota resized · " + result.message + (selected ? " · Next model " + label(selected) : " · Selection unchanged or blocked"))
        } catch (error) {
          if (error instanceof Stale || !current.valid()) return
          throw error
        } finally {
          resizeBarrier = null
          release()
        }
      })
    }
    return { pause, resume, refresh, switchModel, ...(router.automatic?.() ? { resize } : {}) }
  }

  async function register(handlers) {
    if (!ctx.command?.transform) return
    await ctx.command.transform(editor => {
      editor.add({ name: "quota-switch", description: "Force provider/model[#variant] for all agents in this location; list shows available models",
        execute: input => handlers.switchModel(input) })
      editor.add({ name: "quota-pause", description: "Pause quota routing in this location; plugin limits are bypassed until /quota-resume",
        execute: input => handlers.pause(input) })
      editor.add({ name: "quota-resume", description: "Resume quota routing in this location",
        execute: input => handlers.resume(input) })
      editor.add({ name: "quota-refresh", description: "Read every quota meter now and update holds after an external reset",
        execute: input => handlers.refresh(input) })
      if (handlers.resize) editor.add({ name: "quota-resize", description: "Adjust today's accrued allowance: <provider> +5%|-10%|reset, reset, or list",
        execute: input => handlers.resize(input) })
    })
  }

  return {
    hydrate, op, guard, bind, register, notFound,
    get forced() { return paused?.forced ?? null },
    get paused() { return Boolean(paused) },
    get since() { return paused?.since ?? null },
    get generation() { return generation },
  }
}
