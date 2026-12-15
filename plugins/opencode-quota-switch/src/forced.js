import { modelKey, modelRef, same } from "./config.js"
import { composeReport, line } from "./status-view.js"

export const modelLabel = m => modelKey(m) + (m.variant ? "#" + m.variant : "")
export const forcedError = "[quota-switch] Forced model changed before dispatch."

// A durable per-session undo journal, independent of automatic routing ownership.
// Share the router's session queue so an old quota lookup cannot race a forced write.
export function forcedRouting(ctx, control, { serialize, sessionKey, signal, log }) {
  const prefix = "quota-forced/" + encodeURIComponent(ctx.location?.directory ?? "") + "/"
  const key = id => prefix + encodeURIComponent(id)
  const check = generation => {
    if (signal.aborted || generation !== control.generation) return false
    return true
  }
  async function apply(id) {
    if (!id || signal.aborted) return
    return serialize(sessionKey(id), async () => {
      for (;;) {
        if (signal.aborted) return
        const generation = control.generation, target = control.forced
        const saved = await ctx.storage.get(key(id))
        if (!check(generation)) continue
        if (!target && !saved) return
        let session
        try { session = await ctx.session.get({ sessionID: id }) }
        catch (error) {
          if (!control.notFound(error)) throw error
          if (saved && check(generation)) await ctx.storage.remove(key(id))
          return
        }
        const current = session.model ? modelRef(session.model) : null
        if (!check(generation)) continue
        if (target) {
          if (same(current, target) && saved && saved.agent === session.agent && same(saved.selected, target)) return { target }
          let original = saved && saved.agent === session.agent ? saved.original : current
          // A child without an explicit model can be born already on its parent's
          // forced selection. Recover the selection it would have inherited without
          // the override, rather than silently making the forced model permanent.
          if (!saved && same(current, target)) {
            const parent = session.parentID ? await ctx.storage.get(key(session.parentID)) : null
            if (!check(generation)) continue
            if (!parent || !same(parent.selected, target)) return { target }
            const agent = session.agent ? await ctx.agent.get({ agentID: session.agent }) : null
            const native = (agent?.data ?? agent)?.model
            original = native ? modelRef(native) : parent.original
            if (same(original, target)) return { target }
          }
          // A newly selected agent may inherit the previous forced selection.
          if (!original || (saved && saved.agent !== session.agent && same(current, saved.selected))) {
            const agent = session.agent ? await ctx.agent.get({ agentID: session.agent }) : null
            const native = (agent?.data ?? agent)?.model ?? (await ctx.model.default()).data
            original = native ? modelRef(native) : null
          }
          if (!original) throw new Error("[quota-switch] Cannot determine the original model for " + id)
          if (!check(generation)) continue
          const previous = saved && (same(current, saved.selected) || same(current, saved.previous)) ? current : null
          await ctx.storage.set(key(id), { agent: session.agent, original, selected: target, ...(previous ? { previous } : {}) })
          if (!check(generation)) continue
          if (!same(current, target)) await ctx.session.switchModel({ sessionID: id, model: target })
          if (!check(generation)) continue
          if (previous) {
            await ctx.storage.set(key(id), { agent: session.agent, original, selected: target })
            if (!check(generation)) continue
          }
          return { target }
        }
        // Respect a manual selection or a changed agent after the override.
        const restore = saved.agent === session.agent && (same(current, saved.selected) || (saved.previous && same(current, saved.previous))) && !same(current, saved.original)
        if (restore) {
          if (!check(generation)) continue
          await ctx.session.switchModel({ sessionID: id, model: saved.original })
        }
        if (!check(generation)) continue
        await ctx.storage.remove(key(id))
        if (!check(generation)) continue
        return restore ? { restored: saved.original, from: current } : undefined
      }
    })
  }
  // Restore previously touched idle sessions as well, where storage scanning is supported.
  // Admission also restores lazily, including on hosts without scan.
  async function restoreAll(except) {
    if (!ctx.storage.scan) return
    let after
    do {
      const page = await ctx.storage.scan({ prefix, after, limit: 100 })
      for (const entry of page.entries) {
        if (control.forced || signal.aborted) return
        const id = decodeURIComponent(entry.key.slice(prefix.length))
        if (id !== except) await apply(id).catch(error => log("[quota-switch] Could not restore " + id + ": " + error.message))
      }
      after = page.next
    } while (after)
  }
  function admission(native = async () => {}) {
    return async event => {
      for (;;) {
        const generation = control.generation
        await apply(event.sessionID)
        if (generation !== control.generation) continue
        if (!control.paused) await native(event)
        if (generation === control.generation) return
      }
    }
  }
  function dispatch(native = async () => {}) {
    return async event => {
      if (!event.sessionID || event.kind !== "primary") return control.paused ? undefined : native(event)
      for (;;) {
        const generation = control.generation
        const result = await apply(event.sessionID)
        const target = result?.target
        if (generation !== control.generation) continue
        if (!target) {
          // A resumed session may still have the old forced model in this request.
          if (result?.restored && same(event.model, result.from)) {
            if (event.model.providerID !== result.restored.providerID) throw new Error(forcedError + " Restored " + modelLabel(result.restored) + "; retry the request.")
            event.model = result.restored
          }
          if (!control.paused) await native(event)
          if (generation === control.generation) return
          continue
        }
        if (same(event.model, target)) return
        if (event.model.providerID === target.providerID) { event.model = target; return }
        throw new Error(forcedError + " Selected " + modelLabel(target) + "; retry the request.")
      }
    }
  }
  function retry(native = async () => {}) {
    return async event => {
      if (event.error?.message?.includes(forcedError)) { event.decision = { retry: false }; return }
      if (!control.paused) return native(event)
    }
  }
  return { apply, restoreAll, admission, dispatch, retry }
}

export function forcedStatus(control) {
  return composeReport([
    line("section", "Routing forced", "accent"),
    line("detail", "Selected  " + modelLabel(control.forced)),
    line("meta", "Forced since " + new Date(control.since).toISOString()),
    line("detail", "All agents in this location use the forced model on their next primary request."),
    line("note", "Plugin quota limits and automatic fallback are bypassed; provider limits still apply.", "near"),
    line("detail", "Use /quota-resume to restore automatic routing or /quota-pause for native routing.", "muted"),
  ])
}
