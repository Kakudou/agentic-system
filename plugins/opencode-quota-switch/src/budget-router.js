import { randomUUID } from "node:crypto"
import { modelKey, modelRef, same } from "./config.js"
import { availabilityFailure, retryAfter } from "./failures.js"
import { formatQuotaStatus, formatPausedStatus } from "./status.js"
import { budgetRecovery } from "./budget-recovery.js"
import { Stale } from "./control.js"

const prefix = "[quota-switch] "
const hint = " Use /quota-refresh after an external reset, or /quota-pause to bypass plugin limits."
const sessionKey = id => "budget-session/" + id
const outagePrefix = "budget-outage/"
const cooldownKey = model => outagePrefix + modelKey(model)
const deadlineText = until => until ? " until " + new Date(until).toISOString() : ""

function unavailable(blockers) {
  return {
    ok: false,
    reason: blockers.map(b => b.reason + deadlineText(b.until)).join(", "),
    blockers,
    until: Math.max(0, ...blockers.map(b => b.until || 0)),
  }
}

export async function budgetRouter(ctx, { config, meter, now, log, serialize, signal, setTimer, clearTimer, notify, control }) {
  const quota = meter.evaluate
  const recovery = budgetRecovery(ctx, { config, now, setTimer, clearTimer, signal, run: wake, log, control })
  function applicableRules(model, budget, base) {
    const rules = [base]
    const scope = budget.scopes.get(model.id)
    if (scope) rules.push({ ...base, scope, resetKey: base.resetKey + "/scope/" + encodeURIComponent(scope) })
    if (budget.type === "codex") {
      const bucketID = budget.buckets.get(model.id)
      rules.push({ ...base, codexModel: model.id, bucketID,
        resetKey: base.resetKey + "/model/" + encodeURIComponent(bucketID ?? model.id) })
    }
    return rules
  }

  async function quotaFor(model, freshSince = 0, readOnly = false, op) {
    const budget = config.budgets.get(model.providerID)
    if (!budget) return { ok: false, reason: "no subscription budget configured" }
    const rules = applicableRules(model, budget, budget.normal)
    const known = (await Promise.all(rules.map(r => ctx.storage.get(r.resetKey)))).filter(hold => hold?.until > now())
    if (known.length) return unavailable(known)
    const readings = await Promise.all(rules.map(rule => quota(rule, freshSince, { readOnly, guard: op?.check })))
    const blocked = readings.filter(reading => reading.state !== "low")
    if (!blocked.length) return { ok: true }
    return unavailable(blocked.map(r => ({ reason: r.reason, until: r.hold?.until })))
  }

  async function eligible(model, catalog, freshSince, readOnly, op) {
    const info = catalog.find(m => m.enabled !== false && modelKey(m) === modelKey(model))
    if (!info) {
      return { ok: false, reason: "model unavailable in OpenCode" }
    }
    if (model.variant && model.variant !== "default" && Array.isArray(info.variants) &&
        !info.variants.some(v => (v?.id ?? v) === model.variant)) {
      return { ok: false, reason: "effort " + model.variant + " unavailable in OpenCode" }
    }
    const cooldown = await ctx.storage.get(cooldownKey(model))
    if (cooldown?.until > now()) return unavailable([cooldown])
    return quotaFor(model, freshSince, readOnly, op)
  }

  async function route(id, session) {
    session ??= await ctx.session.get({ sessionID: id })
    const saved = await ctx.storage.get(sessionKey(id))
    const agent = session.agent ?? config.defaultAgent
    const policy = config.agents.get(agent)
    if (!policy) return null
    const info = await ctx.agent.get({ agentID: agent })
    const native = (info?.data ?? info)?.model
    if (!native) throw new Error(prefix + "Set agents." + agent + ".model before routing it.")
    const primary = modelRef(native)
    const current = session.model ? modelRef(session.model) : null
    const fallback = policy.fallback
    if (modelKey(primary) === modelKey(fallback)) throw new Error(prefix + agent + " needs a distinct fallback.")
    const previousRoute = !saved && current && ![modelKey(primary), modelKey(fallback)].includes(modelKey(current))
      ? await ctx.storage.get("session/" + id) : null
    const managed = !current || [modelKey(primary), modelKey(fallback)].includes(modelKey(current)) ||
      (previousRoute?.agent === agent && same(previousRoute.fallback, current)) ||
      (saved && same(current, saved.selected))
    return { id, agent, policy, primary, fallback, current, managed, saved, previousRoute,
      sessionDirectory: session.location?.directory }
  }

  async function storeSelection(r, selected, op) {
    if (signal.aborted) throw new Error(prefix + "Routing was interrupted.")
    const before = await ctx.session.get({ sessionID: r.id })
    const model = before.model ? modelRef(before.model) : null
    if ((before.agent ?? config.defaultAgent) !== r.agent || !same(model, r.current)) {
      throw new Error(prefix + "Session selection changed during quota lookup.")
    }
    const value = { agent: r.agent, primary: r.primary, selected }
    // Journal first. On restart the real session selection is checked on every admission.
    const track = !same(selected, r.primary)
    if (track && (r.saved?.agent !== r.agent || !same(r.saved?.selected, selected) || !same(r.saved?.primary, r.primary))) {
      op.check()
      await ctx.storage.set(sessionKey(r.id), value)
    }
    if (!same(model, selected)) {
      op.check()
      await ctx.session.switchModel({ sessionID: r.id, model: selected })
      log(prefix + r.agent + " selected " + modelKey(selected) + (selected.variant ? "#" + selected.variant : ""))
    }
    if (!track && r.saved) { op.check(); await ctx.storage.remove(sessionKey(r.id)) }
    if (r.previousRoute) { op.check(); await ctx.storage.remove("session/" + r.id) }
  }

  async function choose(r, op, { freshSince = 0 } = {}) {
    const { data: catalog } = await ctx.model.list()
    const first = await eligible(r.primary, catalog, freshSince, false, op)
    if (first.ok) return { model: r.primary, checkAt: 0 }
    const backup = await eligible(r.fallback, catalog, freshSince, false, op)
    const later = now() + r.policy.recheckMs
    const primaryCheck = first.until || later
    if (backup.ok) return { model: r.fallback, checkAt: primaryCheck }
    const checkAt = Math.min(primaryCheck, backup.until || later)
    return { checkAt, reason: r.agent + " blocked. " + modelKey(r.primary) + " — " + first.reason +
      ". " + modelKey(r.fallback) + " — " + backup.reason + "." + hint }
  }

  // A passive timer: restore the selection once a hold or cooldown ends. It never creates work.
  async function wake(id) {
    if (signal.aborted || control.paused) return
    const op = control.op()
    try {
      return await serialize(sessionKey(id), async () => {
        const watch = await recovery.get(id)
        if (signal.aborted || !watch || watch.due > now()) return
        const session = await ctx.session.get({ sessionID: id })
        const r = await route(id, session)
        if (!recovery.matches(watch, r) || session.revert || session.time?.archived) {
          op.check()
          await recovery.remove(id)
          return
        }
        const next = await choose(r, op, { freshSince: watch.due })
        if (next.model) await storeSelection(r, next.model, op)
        await recovery.track(next.model ? { ...r, current: next.model } : r, next, op)
      })
    } catch (error) {
      if (error instanceof Stale || !op.valid()) return
      throw error
    }
  }

  async function reconcile(id, op) {
    if (!id || signal.aborted) return null
    return serialize(sessionKey(id), async () => {
      const r = await route(id)
      if (!r?.managed) {
        if (await recovery.get(id)) { op.check(); await recovery.remove(id) }
        return null
      }
      const next = await choose(r, op)
      if (next.model) await storeSelection(r, next.model, op)
      await recovery.track(next.model ? { ...r, current: next.model } : r, next, op)
      return next.model ?? null
    })
  }

  function classify(error, model) {
    const meterName = config.budgets.get(model.providerID)?.normal.meter
    const isClaude = config.meters.get(meterName)?.type === "claude"
    const message = error?.message ?? ""
    if (isClaude && ["provider.unknown", "unknown"].includes(error?.type) &&
        /(?:you(?:'|’)ve hit your (?:session|weekly|usage) limit|claude code subscription limit reached)/i.test(message)) {
      return { reason: "Claude subscription limit", safeRetry: false, quota: true }
    }
    const failure = availabilityFailure(error)
    if (!failure || (error?.type === "provider.unknown" && !error.status && !failure.safeRetry)) return null
    return { ...failure, quota: error.status === 429 || ["provider.rate-limit", "provider.quota"].includes(error.type) }
  }

  // Each record carries an ID and a quota flag. A merged record is quota-classified only when
  // every still-active contributing failure was.
  async function rememberFailure(r, model, failure, until, op) {
    const key = cooldownKey(model)
    await serialize(key, async () => {
      const old = await ctx.storage.get(key)
      const active = old?.until > now()
      const end = Math.max(old?.until ?? 0, until > now() ? until : now() + r.policy.recheckMs)
      op.check()
      await ctx.storage.set(key, { id: randomUUID(), reason: failure.reason, until: end,
        quota: Boolean(failure.quota) && (!active || old.quota === true) })
    })
    // Independent failures can arrive before the quota CLI refreshes. Keep both sources of evidence.
    if (failure.quota) await quotaFor(model, now(), false, op)
  }

  // ----- control: refresh, observation and resume -----
  async function knownModels() {
    const models = new Map()
    const add = model => { if (model && config.budgets.has(model.providerID)) models.set(modelKey(model), model) }
    for (const [agent, policy] of config.agents) {
      add(policy.fallback)
      try {
        const info = await ctx.agent.get({ agentID: agent })
        const native = (info?.data ?? info)?.model
        if (native) add(modelRef(native))
      } catch { /* An agent without a native model has no primary to refresh. */ }
    }
    for (const [provider, budget] of config.budgets) {
      for (const id of [...budget.scopes.keys(), ...budget.buckets.keys()]) add({ providerID: provider, id })
    }
    return [...models.values()]
  }
  async function cooldownKeys() {
    if (ctx.storage.scan) {
      const keys = []
      let after
      do {
        const page = await ctx.storage.scan({ prefix: outagePrefix, after, limit: 100 })
        keys.push(...page.entries.map(e => e.key))
        after = page.next
      } while (after && !signal.aborted)
      return keys
    }
    return (await knownModels()).map(cooldownKey)
  }
  async function observeCooldowns() {
    const observed = new Map()
    for (const key of await cooldownKeys()) {
      const record = await ctx.storage.get(key)
      if (record) observed.set(key, { id: record.id ?? null })
    }
    return observed
  }
  function describe(decisions) {
    const states = []
    for (const [provider, budget] of config.budgets) {
      const state = decisions.get(budget.normal.resetKey)?.state
      states.push(provider + " " + (state === "low" ? "below cutoff" : state === "high" ? "blocked" : "unavailable"))
    }
    return states.join(" · ")
  }
  async function evaluateAll(mark, options) {
    const decisions = new Map()
    const evaluateRule = rule => {
      if (!decisions.has(rule.resetKey)) decisions.set(rule.resetKey, quota(rule, 0, { ...options, forced: mark }))
      return decisions.get(rule.resetKey)
    }
    for (const budget of config.budgets.values()) evaluateRule(budget.normal)
    for (const model of await knownModels()) {
      const budget = config.budgets.get(model.providerID)
      for (const rule of applicableRules(model, budget, budget.normal)) evaluateRule(rule)
    }
    const settled = new Map()
    for (const [key, pending] of decisions) settled.set(key, await pending)
    return { decisions: settled, evaluateRule }
  }
  async function refreshState(mark, op, observed) {
    const { decisions, evaluateRule } = await evaluateAll(mark, { guard: op.check })
    const counts = { cleared: 0, rewritten: 0, kept: 0, cooldowns: 0 }
    for (const decision of decisions.values()) if (decision.change in counts) counts[decision.change]++
    for (const [key, seen] of observed) {
      await serialize(key, async () => {
        const current = await ctx.storage.get(key)
        // Outages, ambiguous records and anything written after the evidence reading started stay.
        if (!current || !seen.id || current.id !== seen.id || current.quota !== true) return
        const model = modelRef(key.slice(outagePrefix.length))
        const budget = config.budgets.get(model.providerID)
        if (!budget) return
        const states = await Promise.all(applicableRules(model, budget, budget.normal).map(evaluateRule))
        if (!states.every(s => s.state === "low")) return
        op.check()
        await ctx.storage.remove(key)
        counts.cooldowns++
      })
    }
    const changes = [["holds cleared", counts.cleared], ["holds updated", counts.rewritten],
      ["holds kept (reading unavailable)", counts.kept], ["cooldowns cleared", counts.cooldowns]]
      .filter(([, n]) => n).map(([text, n]) => text + " " + n)
    return [describe(decisions), ...changes].join(" · ")
  }
  async function observe(mark) {
    const { decisions } = await evaluateAll(mark, { readOnly: true })
    return describe(decisions)
  }
  async function commandReconcile(id, op) {
    const selected = await reconcile(id, op)
    return selected
  }

  const thresholds = () => [...config.budgets.values()].map(budget => budget.normal)

  if (config.agents.size) {
    await ctx.session.hook("prompt", control.guard((op, { sessionID }) => reconcile(sessionID, op)))
    await ctx.tool.hook("execute.after", control.guard((op, { sessionID }) => reconcile(sessionID, op)))
    await ctx.session.hook("http.response", control.guard(async (op, { kind, sessionID, model, response }) => {
      if (kind !== "primary" || !sessionID || !config.budgets.has(model?.providerID) ||
          !(response.status === 429 || (response.status >= 500 && response.status < 600))) return
      await serialize(sessionKey(sessionID), async () => {
        const r = await route(sessionID)
        if (!r?.managed || ![modelKey(r.primary), modelKey(r.fallback)].includes(modelKey(model))) return
        await rememberFailure(r, model, { reason: "HTTP " + response.status, quota: response.status === 429 },
          retryAfter(response.headers.get("retry-after"), now()), op)
      })
    }))
    await ctx.session.hook("retry", control.guard(async (op, event) => {
      if (event.error?.message?.includes(prefix)) { event.decision = { retry: false }; return }
      if (!event.model || !event.sessionID || !config.budgets.has(event.model.providerID)) return
      const failure = classify(event.error, event.model)
      if (!failure) return
      await serialize(sessionKey(event.sessionID), async () => {
        const r = await route(event.sessionID)
        if (!r?.managed || (event.agent && r.agent !== event.agent) ||
            ![modelKey(r.primary), modelKey(r.fallback)].includes(modelKey(event.model))) return
        const existing = await ctx.storage.get(cooldownKey(event.model))
        if (!(existing?.until > now())) await rememberFailure(r, event.model, failure, 0, op)
        const next = await choose(r, op)
        if (next.model) await storeSelection(r, next.model, op)
        const retry = next.model && modelKey(next.model) !== modelKey(event.model) && (event.decision.retry || failure.safeRetry)
        if (next.model || failure.quota) await recovery.track(next.model ? { ...r, current: next.model } : r, next, op)
        op.check()
        event.decision = retry ? { retry: true, delay: 0 } : { retry: false }
      })
    }))

    // Covers tool loops, auxiliary calls, and executions resumed by the host without a new prompt.
    // A cross-provider switch must change the session. The resolve hook can only substitute within one provider.
    await ctx.session.hook("experimental.model.resolve", control.guard(async (op, event) => {
      if (!config.budgets.has(event.model?.providerID) || !event.sessionID) return
      await serialize(sessionKey(event.sessionID), async () => {
        const r = await route(event.sessionID)
        if (!r) return
        const routed = r.managed && (!event.agent || event.agent === r.agent) &&
          [r.primary, r.fallback].some(model => modelKey(event.model) === modelKey(model))
        const { data: catalog } = await ctx.model.list()
        const admission = await eligible(event.model, catalog, 0, false, op)
        if (admission.ok) return
        const routeCompaction = event.kind === "compaction" && same(event.model, r.current ?? r.primary)
        if ((event.kind === "primary" || routeCompaction) && routed) {
          const next = await choose(r, op)
          if (!next.model) {
            await recovery.track(r, next, op)
            op.check()
            throw new Error(prefix + next.reason)
          }
          await storeSelection(r, next.model, op)
          await recovery.track({ ...r, current: next.model }, next, op)
          op.check()
          if (next.model.providerID === event.model.providerID) {
            event.model = next.model
            return
          }
          throw new Error(prefix + "Quota changed before dispatch. Selected " + modelKey(next.model) + " for this session.")
        }
        op.check()
        const label = model => modelKey(model) + (model.variant ? "#" + model.variant : "")
        const unmanaged = r.managed ? "" : " This session is on neither " + r.agent + "'s primary (" + label(r.primary) +
          ") nor its fallback (" + label(r.fallback) + "), so no automatic switch was attempted. " +
          "Switch to another model with /models, or to the primary or fallback to resume routing."
        throw new Error(prefix + modelKey(event.model) + " blocked. " + admission.reason + "." + unmanaged + hint)
      })
    }))
    await recovery.restore()
  }

  return {
    status,
    thresholds,
    observeCooldowns,
    refresh: refreshState,
    observe,
    reconcile: (id, op) => config.agents.size ? commandReconcile(id, op) : null,
    rearm: () => { void recovery.restore().catch(() => log(prefix + "Could not restore selection timers")) },
  }

  async function status({ sessionID, timeZone }) {
    const session = sessionID ? await ctx.session.get({ sessionID }) : null
    const r = session && config.agents.size ? await route(sessionID, session) : null
    const candidates = r ? [r.primary, r.fallback] : []
    const rulesFor = (provider, budget) => {
      const rules = new Map([[budget.normal.resetKey, budget.normal]])
      // Include reported family windows on the overview, and model buckets for this agent.
      const models = new Set([...budget.scopes.keys(), ...budget.buckets.keys(),
        ...candidates.filter(m => m.providerID === provider).map(m => m.id)])
      for (const id of models) {
        for (const rule of applicableRules({ providerID: provider, id }, budget, budget.normal)) rules.set(rule.resetKey, rule)
      }
      return [...rules.values()]
    }
    if (control.paused) {
      // No meter reads and no writes while paused. Show stored dated holds only.
      const holds = await Promise.all(Array.from(config.budgets, async ([provider, budget]) => ({
        provider, type: budget.type,
        holds: (await Promise.all(rulesFor(provider, budget).map(async rule => ({
          label: rule.codexModel ? (rule.bucketID ?? rule.codexModel) : rule.scope ?? "",
          until: (await ctx.storage.get(rule.resetKey))?.until,
        })))).filter(h => h.until > now()),
      })))
      return formatPausedStatus({ since: control.since, holds, timeZone, route: r, session, at: now() })
    }
    const meterReports = await Promise.all(Array.from(config.budgets, async ([provider, budget]) => {
      const groups = await Promise.all(rulesFor(provider, budget).map(async rule => {
        const [snapshot, hold] = await Promise.all([meter.inspect(rule), ctx.storage.get(rule.resetKey)])
        return { ...snapshot, label: rule.codexModel ? (rule.bucketID ?? rule.codexModel) : "",
          scope: rule.scope, holdUntil: hold?.until }
      }))
      return { provider, type: budget.type, groups }
    }))
    let availability = []
    if (r?.managed) {
      const { data: catalog } = await ctx.model.list()
      availability = await Promise.all(candidates.map(model => eligible(model, catalog, 0, true)))
    }
    return formatQuotaStatus({ meterReports, timeZone, route: r, session, availability, at: now() })
  }
}
