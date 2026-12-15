import { same } from "./config.js"

// Passive selection timers. When a dated hold or cooldown ends, the timer re-runs normal routing
// for that session and switches its selected model. It never creates or resumes work.
// Records written by older versions can carry `pending`, `origin` or `target`. They are read as
// plain timers: a record that still matches its route only restores the selection.
export function budgetRecovery(ctx, { config, now, setTimer, clearTimer, signal, run, log, control }) {
  const prefix = "budget-wake/"
  const directory = ctx.location?.directory ?? ""
  const timers = new Map()
  const get = id => ctx.storage.get(prefix + id)

  function matches(watch, route) {
    return watch && route?.managed && watch.directory === directory && watch.agent === route.agent &&
      same(watch.primary, route.primary) && same(watch.fallback, route.fallback) &&
      (!watch.lastResort || same(watch.lastResort, route.lastResort)) &&
      (!watch.sessionDirectory || !route.sessionDirectory || watch.sessionDirectory === route.sessionDirectory) &&
      (same(watch.selected, route.current) || (watch.target && same(watch.target, route.current)))
  }
  function cancel(id) {
    const old = timers.get(id)
    if (old) clearTimer(old.timer)
    timers.delete(id)
  }
  function arm(id, due) {
    if (signal.aborted || !config.background) return
    if (timers.get(id)?.due === due) return
    cancel(id)
    const slot = { due }
    slot.timer = setTimer(async () => {
      if (timers.get(id) !== slot || signal.aborted) return
      timers.delete(id)
      // While paused a timer is a no-op. Resume re-arms every stored timer.
      if (control.paused) return
      if (due > now()) { arm(id, due); return }
      try { await run(id) }
      catch (error) {
        if (signal.aborted || control.paused) return
        if (control.notFound(error)) {
          try { await ctx.session.get({ sessionID: id }) }
          catch (check) {
            if (control.notFound(check)) { await remove(id); return }
          }
        }
        log("[quota-switch] Selection timer will retry for session " + id)
        if (!timers.has(id)) arm(id, now() + config.pollMs)
      }
    }, Math.max(1, Math.min(2147483647, due - now())))
    timers.set(id, slot)
    slot.timer?.unref?.()
  }
  async function remove(id) {
    cancel(id)
    await ctx.storage.remove(prefix + id)
  }
  // `op` is the calling operation. Its check throws before any write once a pause or resume superseded it.
  async function track(route, next, op) {
    const old = await get(route.id)
    const due = next.checkAt
    if (!config.background || !due) {
      if (old) { op?.check(); await remove(route.id) }
      return
    }
    const watch = { directory, sessionDirectory: route.sessionDirectory ?? null, agent: route.agent,
      primary: route.primary, fallback: route.fallback, due, selected: next.model ?? route.current }
    if (route.lastResort) watch.lastResort = route.lastResort
    op?.check()
    if (signal.aborted) return
    await ctx.storage.set(prefix + route.id, watch)
    arm(route.id, due)
  }
  async function restore() {
    if (!config.background || !ctx.storage.scan || control.paused) return
    let after
    do {
      const page = await ctx.storage.scan({ prefix, after, limit: 100 })
      for (const { key, value } of page.entries) {
        if (value?.directory === directory && Number.isFinite(value.due)) arm(key.slice(prefix.length), value.due)
      }
      after = page.next
    } while (after && !signal.aborted)
  }
  signal.addEventListener("abort", () => { for (const id of timers.keys()) cancel(id) }, { once: true })
  return { get, matches, track, remove, restore }
}
