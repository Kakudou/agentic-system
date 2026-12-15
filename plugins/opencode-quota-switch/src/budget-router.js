import { randomUUID } from "node:crypto"
import { modelKey, modelRef, same } from "./config.js"
import { availabilityFailure, retryAfter } from "./failures.js"
import { formatQuotaStatus, formatPausedStatus } from "./status.js"
import { budgetRecovery } from "./budget-recovery.js"
import { Stale } from "./control.js"
import { MeterError } from "./sources.js"
import { pct, signed, money } from "./accrual.js"

const prefix = "[quota-switch] "
const hint = " Use /quota-refresh after an external reset, or /quota-pause to bypass plugin limits."
const sessionKey = id => "budget-session/" + id
const outagePrefix = "budget-outage/"
const cooldownKey = model => outagePrefix + modelKey(model)
const autoOutagePrefix = "budget-auto-outage/"
const autoCooldownKey = (model, reading) => reading?.account && reading?.subscription
  ? autoOutagePrefix + encodeURIComponent(JSON.stringify([modelKey(model), reading.account, reading.subscription])) : null
const deadlineText = until => until ? " until " + new Date(until).toISOString() : ""

function unavailable(blockers) {
  return {
    ok: false,
    reason: blockers.map(b => b.reason + deadlineText(b.until)).join(", "),
    blockers,
    until: Math.max(0, ...blockers.map(b => b.until || 0)),
  }
}

export async function budgetRouter(ctx, { config, meter, now, log, serialize, signal, setTimer, clearTimer, notify, control, forced }) {
  const quota = meter.evaluate
  const candidatesOf = r => [r.primary, r.fallback, r.lastResort].filter(Boolean)
  const isCandidate = (r, model) => candidatesOf(r).some(candidate => modelKey(candidate) === modelKey(model))
  const lastResortKeys = new Set([...config.agents.values()].map(policy => modelKey(policy.lastResort)).filter(Boolean))
  const guardedModel = model => config.budgets.has(model?.providerID) || lastResortKeys.has(modelKey(model))
  const dispatchedAccounts = new Map()
  const dispatchKey = (sessionID, model) => JSON.stringify([sessionID, modelKey(model)])
  const rememberDispatch = (sessionID, model, admission) => {
    if (!admission.automatic || !admission.account) return
    const key = dispatchKey(sessionID, model)
    dispatchedAccounts.delete(key)
    dispatchedAccounts.set(key, { account: admission.account, subscription: admission.subscription })
    if (dispatchedAccounts.size > 4096) dispatchedAccounts.delete(dispatchedAccounts.keys().next().value)
  }
  signal.addEventListener("abort", () => dispatchedAccounts.clear(), {once:true})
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
    const known = budget.normal.auto ? [] :
      (await Promise.all(rules.map(r => ctx.storage.get(r.resetKey)))).filter(hold => hold?.until > now())
    if (!budget.normal.auto && known.length) return unavailable(known)
    const readings = await Promise.all(rules.map(rule => quota(rule, freshSince, { readOnly, guard: op?.check })))
    const blocked = readings.filter(reading => reading.state !== "low")
    const identity = budget.normal.auto ? { account: readings[0].account, subscription: readings[0].subscription, automatic: true } : {}
    if (budget.normal.auto && readings.some(r => r.account !== identity.account || r.subscription !== identity.subscription)) {
      return { ok: false, reason: "Account or subscription changed during quota evaluation", ...identity }
    }
    if (!blocked.length) return { ok: true, ...identity }
    return { ...unavailable(blocked.map(r => ({ reason: r.reason, until: r.hold?.until }))), ...identity }
  }

  async function eligible(model, catalog, freshSince, readOnly, op, unmetered = false) {
    const info = catalog.find(m => m.enabled !== false && modelKey(m) === modelKey(model))
    if (!info) {
      return { ok: false, reason: "model unavailable in OpenCode" }
    }
    if (model.variant && model.variant !== "default" && Array.isArray(info.variants) &&
        !info.variants.some(v => (v?.id ?? v) === model.variant)) {
      return { ok: false, reason: "effort " + model.variant + " unavailable in OpenCode" }
    }
    const automatic = config.budgets.get(model.providerID)?.normal.auto
    if (automatic) {
      const reading = await quotaFor(model, freshSince, readOnly, op)
      if (!reading.ok) return reading
      const key = autoCooldownKey(model, reading)
      const cooldown = key && await ctx.storage.get(key)
      return cooldown?.until > now() ? { ...unavailable([cooldown]), automatic: true } : reading
    }
    const cooldown = await ctx.storage.get(cooldownKey(model))
    if (cooldown?.until > now()) return unavailable([cooldown])
    return unmetered ? { ok: true } : quotaFor(model, freshSince, readOnly, op)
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
    const lastResort = policy.lastResort
    if (modelKey(primary) === modelKey(fallback)) throw new Error(prefix + agent + " needs a distinct fallback.")
    if (lastResort && modelKey(primary) === modelKey(lastResort)) throw new Error(prefix + agent + " needs a distinct lastResort.")
    const candidateKeys = [primary, fallback, lastResort].filter(Boolean).map(modelKey)
    const previousRoute = !saved && current && !candidateKeys.includes(modelKey(current))
      ? await ctx.storage.get("session/" + id) : null
    const managed = !current || candidateKeys.includes(modelKey(current)) ||
      (previousRoute?.agent === agent && same(previousRoute.fallback, current)) ||
      (saved && same(current, saved.selected))
    return { id, agent, policy, primary, fallback, lastResort, current, managed, saved, previousRoute,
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
    // Account switches, new telemetry and resized policies may make a held provider
    // usable before its original reset. Recheck automatic providers at poll cadence.
    const check = (admission, model) => {
      const due = admission.until || later
      return config.budgets.get(model.providerID)?.normal.auto ? Math.min(due, now() + config.pollMs) : due
    }
    const primaryCheck = check(first, r.primary)
    if (backup.ok) return { model: r.fallback, checkAt: primaryCheck }
    let checkAt = Math.min(primaryCheck, check(backup, r.fallback))
    let reason = r.agent + " blocked. " + modelKey(r.primary) + " — " + first.reason +
      ". " + modelKey(r.fallback) + " — " + backup.reason + "."
    if (r.lastResort) {
      const last = await eligible(r.lastResort, catalog, freshSince, false, op, true)
      if (last.ok) return { model: r.lastResort, checkAt }
      checkAt = Math.min(checkAt, last.until || later)
      reason += " " + modelKey(r.lastResort) + " — " + last.reason + "."
    }
    return { checkAt, reason: reason + hint }
  }

  // A passive timer: restore the selection once a hold or cooldown ends. It never creates work.
  async function wake(id) {
    if (signal.aborted || control.paused) return
    const op = control.op()
    try {
      await forced.apply(id)
      op.check()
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
        /(?:you(?:'|’)ve hit your (?:session|weekly|usage|monthly|individual spend|monthly spend) limit|claude code subscription limit reached)/i.test(message)) {
      return { reason: "Claude subscription limit", safeRetry: false, quota: true }
    }
    const failure = availabilityFailure(error)
    if (!failure || (error?.type === "provider.unknown" && !error.status && !failure.safeRetry)) return null
    return { ...failure, quota: error.status === 429 || ["provider.rate-limit", "provider.quota"].includes(error.type) }
  }

  // Each record carries an ID and a quota flag. A merged record is quota-classified only when
  // every still-active contributing failure was.
  async function rememberFailure(r, model, failure, until, op) {
    const budget = config.budgets.get(model.providerID)
    const key = budget?.normal.auto
      ? autoCooldownKey(model, dispatchedAccounts.get(dispatchKey(r.id, model)) ??
        await quota(budget.normal, 0, { readOnly: true })) : cooldownKey(model)
    if (!key) return // Missing identity is already an unknown quota; never persist an unbound failure.
    await serialize(key, async () => {
      const old = await ctx.storage.get(key)
      const active = old?.until > now()
      const end = Math.max(old?.until ?? 0, until > now() ? until : now() + r.policy.recheckMs)
      op.check()
      await ctx.storage.set(key, { id: randomUUID(), reason: failure.reason, until: end,
        quota: Boolean(failure.quota) && (!active || old.quota === true) })
    })
    // Independent failures can arrive before the quota CLI refreshes. Keep both sources of evidence.
    if (failure.quota && config.budgets.has(model.providerID)) await quotaFor(model, now(), false, op)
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
      for (const prefix of [outagePrefix, autoOutagePrefix]) {
        after = undefined
        do {
          const page = await ctx.storage.scan({ prefix, after, limit: 100 })
          keys.push(...page.entries.map(e => e.key))
          after = page.next
        } while (after && !signal.aborted)
      }
      return keys
    }
    const keys = []
    for (const model of await knownModels()) {
      const budget = config.budgets.get(model.providerID)
      const key = budget.normal.auto ? autoCooldownKey(model, await meter.inspect(budget.normal)) : cooldownKey(model)
      if (key) keys.push(key)
    }
    return [...new Set([...keys, ...[...lastResortKeys].map(key => outagePrefix + key)])]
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
      const decision = decisions.get(budget.normal.resetKey)
      const state = decision?.state
      states.push(provider + (decision?.automatic && decision.subscription ? " (" + decision.subscription + ")" : "") +
        " " + (state === "low" ? "below cutoff" : state === "high" ? "blocked" : "unavailable"))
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
        let model, account, subscription
        if (key.startsWith(autoOutagePrefix)) {
          try { [model, account, subscription] = JSON.parse(decodeURIComponent(key.slice(autoOutagePrefix.length))); model = modelRef(model) }
          catch { return }
        } else model = modelRef(key.slice(outagePrefix.length))
        const budget = config.budgets.get(model.providerID)
        if (!budget || Boolean(budget.normal.auto) !== Boolean(account)) return
        const states = await Promise.all(applicableRules(model, budget, budget.normal).map(evaluateRule))
        if (!states.every(s => s.state === "low" && (!account || s.account === account && s.subscription === subscription))) return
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
  const automatic = () => thresholds().some(t => t.auto)
  const showAvailable = report => {
    const row = report.windows.find(w => w.automaticDaily && w.pacing)
    if (!row) return "allowance unavailable"
    const amount = row.pacing.available
    return pct(amount) + (row.money ? " (" + money(row.money.limit * amount / 100) + ")" : "")
  }
  async function resize(input, op) {
    const words = String(input ?? "").trim().split(/\s+/).filter(Boolean)
    const candidates = [...config.budgets].filter(([, b]) => b.normal.auto && b.normal.pacing)
    const names = candidates.map(([provider]) => provider)
    const help = "Usage: /quota-resize <provider> +5%|-10%|reset; /quota-resize reset; /quota-resize. Providers: " + names.join(", ")
    if (!words.length) {
      const reports = await Promise.all(candidates.map(async ([provider, b]) => {
        const report = await meter.inspect(b.normal)
        const row = report.windows.find(w => w.automaticDaily && w.pacing)
        return provider + ": " + (row ? signed(row.pacing.adjustment) + " · available " + showAvailable(report) +
          " · expires " + new Date(row.pacing.adjustmentExpiresAt).toISOString() : "unavailable")
      }))
      return { message: reports.join(" · ") || "No automatic daily quotas configured", changed: false }
    }
    let targets, delta
    if (words.length === 1 && words[0] === "reset") { targets = candidates; delta = null }
    else if (words.length === 2 && names.includes(words[0])) {
      targets = candidates.filter(([provider]) => provider === words[0])
      if (words[1] === "reset") delta = null
      else if (/^[+-](?:\d+(?:\.\d{1,6})?|\.\d{1,6})%$/.test(words[1])) delta = Number(words[1].slice(0,-1))
      else return { message: help, changed: false }
      if (delta !== null && (!Number.isFinite(delta) || Math.abs(delta) > 100)) return { message: help, changed: false }
    } else return { message: help, changed: false }
    if (control.paused) return { message: "Routing paused; resume before resizing quota.", changed: false }
    const mark = meter.mark()
    await meter.force(targets.map(([, b]) => b.normal), mark)
    op.check()
    const messages = []
    let changed = false
    for (const [provider, b] of targets) {
      try {
        const result = await meter.resize(b.normal, delta, op.check)
        changed ||= result.previous !== result.next
        messages.push(provider + ": available " + showAvailable(result.before) + " → " + showAvailable(result.after) +
          " · adjustment " + signed(result.previous) + " → " + signed(result.next) +
          " · expires " + new Date(result.expiresAt).toISOString() + " · permanent cutoff unchanged" +
          (result.after.accountChanged ? " · account changed; adjustment saved only for the previous account" : ""))
      } catch (error) {
        if (error instanceof Stale) throw error
        messages.push(provider + ": " + (error instanceof MeterError ? error.message : "Could not save resize"))
      }
    }
    if (words.length === 1 && words[0] === "reset") {
      const removed = await meter.resetAdjustments(names, op.check)
      if (removed === null) messages.push("Inactive account adjustments cannot be scanned by this host")
      else if (removed) { changed = true; messages.push("Additional stored adjustments cleared " + removed) }
    }
    return { message: messages.join(" · ") || "No automatic daily quotas configured", changed }
  }

  await ctx.session.hook("prompt", forced.admission(control.guard((op, { sessionID }) => config.agents.size ? reconcile(sessionID, op) : null)))
  await ctx.tool.hook("execute.after", forced.admission(control.guard((op, { sessionID }) => config.agents.size ? reconcile(sessionID, op) : null)))
  if (config.agents.size) {
    await ctx.session.hook("http.response", control.guard(async (op, { kind, sessionID, model, response }) => {
      if (kind !== "primary" || !sessionID || !guardedModel(model) ||
          !(response.status === 429 || (response.status >= 500 && response.status < 600))) return
      await serialize(sessionKey(sessionID), async () => {
        const r = await route(sessionID)
        if (!r?.managed || !isCandidate(r, model)) return
        await rememberFailure(r, model, { reason: "HTTP " + response.status, quota: response.status === 429 },
          retryAfter(response.headers.get("retry-after"), now()), op)
      })
    }))
    await ctx.session.hook("retry", forced.retry(control.guard(async (op, event) => {
      if (event.error?.message?.includes(prefix)) { event.decision = { retry: false }; return }
      if (!event.model || !event.sessionID || !guardedModel(event.model)) return
      const failure = classify(event.error, event.model)
      if (!failure) return
      await serialize(sessionKey(event.sessionID), async () => {
        const r = await route(event.sessionID)
        if (!r?.managed || (event.agent && r.agent !== event.agent) ||
            !isCandidate(r, event.model)) return
        const budget = config.budgets.get(event.model.providerID)
        const key = budget?.normal.auto ? autoCooldownKey(event.model,
          dispatchedAccounts.get(dispatchKey(r.id, event.model)) ?? await quota(budget.normal, 0, {readOnly: true})) : cooldownKey(event.model)
        const existing = key && await ctx.storage.get(key)
        if (!(existing?.until > now())) await rememberFailure(r, event.model, failure, 0, op)
        const next = await choose(r, op)
        if (next.model) await storeSelection(r, next.model, op)
        const retry = next.model && modelKey(next.model) !== modelKey(event.model) && (event.decision.retry || failure.safeRetry)
        if (next.model || failure.quota) await recovery.track(next.model ? { ...r, current: next.model } : r, next, op)
        op.check()
        event.decision = retry ? { retry: true, delay: 0 } : { retry: false }
      })
    })))

    // Covers tool loops, auxiliary calls, and executions resumed by the host without a new prompt.
    // A cross-provider switch must change the session. The resolve hook can only substitute within one provider.
    await ctx.session.hook("experimental.model.resolve", forced.dispatch(control.guard(async (op, event) => {
      if (!guardedModel(event.model) || !event.sessionID) return
      await serialize(sessionKey(event.sessionID), async () => {
        const r = await route(event.sessionID)
        if (!r) return
        const routed = r.managed && (!event.agent || event.agent === r.agent) &&
          isCandidate(r, event.model)
        const unmetered = !config.budgets.has(event.model.providerID)
        // Outside a managed route, an unmetered provider remains entirely the host's responsibility.
        if (unmetered && !routed) return
        const { data: catalog } = await ctx.model.list()
        const admission = await eligible(event.model, catalog, 0, false, op, unmetered)
        if (admission.ok) { op.check(); rememberDispatch(event.sessionID, event.model, admission); return }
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
            const selectedAdmission = await eligible(event.model, catalog, 0, true, op)
            op.check()
            if (!selectedAdmission.ok) throw new Error(prefix + modelKey(event.model) + " blocked. " + selectedAdmission.reason)
            rememberDispatch(event.sessionID, event.model, selectedAdmission)
            return
          }
          throw new Error(prefix + "Quota changed before dispatch. Selected " + modelKey(next.model) + " for this session.")
        }
        op.check()
        const label = model => modelKey(model) + (model.variant ? "#" + model.variant : "")
        const unmanaged = r.managed ? "" : " This session is on neither " + r.agent + "'s primary (" + label(r.primary) +
          ") nor its fallback (" + label(r.fallback) + ")" + (r.lastResort ? " nor its last resort (" + label(r.lastResort) + ")" : "") +
          ", so no automatic switch was attempted. " +
          "Switch to another model with /models, or to the primary or fallback" + (r.lastResort ? " or last resort" : "") + " to resume routing."
        throw new Error(prefix + modelKey(event.model) + " blocked. " + admission.reason + "." + unmanaged + hint)
      })
    })))
    await recovery.restore()
  } else {
    await ctx.session.hook("experimental.model.resolve", forced.dispatch())
    await ctx.session.hook("retry", forced.retry())
  }

  return {
    status,
    thresholds, automatic, resize,
    observeCooldowns,
    refresh: refreshState,
    observe,
    reconcile: (id, op) => config.agents.size ? commandReconcile(id, op) : null,
    rearm: () => { void recovery.restore().catch(() => log(prefix + "Could not restore selection timers")) },
  }

  async function status({ sessionID, timeZone }) {
    const session = sessionID ? await ctx.session.get({ sessionID }) : null
    const r = session && config.agents.size ? await route(sessionID, session) : null
    const candidates = r ? candidatesOf(r) : []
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
          until: rule.auto ? null : (await ctx.storage.get(rule.resetKey))?.until,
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
      return { provider, type: budget.type, groups, automatic: budget.normal.auto }
    }))
    let availability = []
    if (r?.managed) {
      const { data: catalog } = await ctx.model.list()
      availability = await Promise.all(candidates.map(model => eligible(model, catalog, 0, true, undefined, modelKey(model) === modelKey(r.lastResort))))
    }
    return formatQuotaStatus({ meterReports, timeZone, route: r, session, availability, at: now() })
  }
}
