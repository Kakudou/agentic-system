import { randomUUID } from "node:crypto"
import { settings, modelKey, modelRef, same } from "./src/config.js"
import { readCodexLimits } from "./src/codex.js"
import { quotaReader } from "./src/quota.js"
import { bounded, probePrimary } from "./src/sources.js"
import { availabilityFailure, retryAfter } from "./src/failures.js"
import { budgetRouter } from "./src/budget-router.js"
import { forcedRouting, forcedStatus } from "./src/forced.js"
import { createControl, Stale } from "./src/control.js"
import { QuotaStatus } from "./rpc.js"
export { retryAfter } from "./src/failures.js"

function keyedQueue() {
  const pending = new Map()
  return (key, work) => {
    const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(work)
    pending.set(key, next)
    return next.finally(() => { if (pending.get(key) === next) pending.delete(key) })
  }
}

export async function setupRouter(ctx, {
  read = readCodexLimits, readClaude, fetcher = fetch, now = Date.now, log = console.warn,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const config = settings(ctx.options)
  const controller = new AbortController()
  const noBudgets = "No shared subscription budgets are configured here. The Claude Max and ChatGPT Plus preset enables this report."
  const { signal } = controller
  const serialize = keyedQueue()
  // The pause flag is hydrated before any hook registers.
  const control = createControl(ctx, { now, log })
  await control.hydrate()
  const forced = forcedRouting(ctx, control, { serialize, signal, log,
    sessionKey: id => (config.budgets.size ? "budget-session/" : "session/") + id })
  const meter = quotaReader(config, read, fetcher, now, signal, ctx.storage, serialize, readClaude)
  const quota = meter.evaluate
  let registration
  const notify = async (sessionID, message) => {
    try { await registration?.events?.emit("notice", { sessionID, message }) }
    catch { /* The persistent status remains available to disconnected clients. */ }
  }
  if (config.budgets.size) {
    const router = await budgetRouter(ctx, { config, meter, now, log, serialize, signal, setTimer, clearTimer, notify, control, forced })
    if (ctx.rpc?.register) registration = await ctx.rpc.register(QuotaStatus, { status: input => control.forced ? forcedStatus(control) : router.status(input) })
    await control.register(control.bind({ meter, router, notify, forced }))
    return () => controller.abort()
  }
  if (ctx.rpc?.register) {
    registration = await ctx.rpc.register(QuotaStatus, { status: async () => control.forced ? forcedStatus(control) : ({
      text: (control.paused ? "Routing paused since " + new Date(control.since).toISOString() +
        ". Plugin limits are bypassed. Use /quota-resume to restore routing.\n\n" : "") + noBudgets,
    }) })
  }
  const timers = new Map()
  const probes = new Map()
  const warnings = new Map()
  const directory = ctx.location?.directory ?? ""
  const sessionKey = (id) => "session/" + id
  const circuitKey = (model) => "cooldown/" + modelKey(model)
  const warn = (key, message) => {
    if (warnings.get(key) === message) return
    warnings.set(key, message)
    log("[quota-switch] " + message)
  }

  function cancelTimer(id) {
    if (timers.has(id)) clearTimer(timers.get(id))
    timers.delete(id)
  }
  function schedule(id, due, op) {
    if (!config.background || signal.aborted || (op && !op.live())) return
    cancelTimer(id)
    const timer = setTimer(() => {
      timers.delete(id)
      return check(id, { kind: "timer" })
    }, Math.max(1, Math.min(2147483647, due - now())))
    timer?.unref?.()
    timers.set(id, timer)
  }
  async function forget(id, op) {
    op?.check()
    cancelTimer(id)
    await ctx.storage.remove(sessionKey(id))
  }
  async function save(id, owner, op) {
    op.check()
    await ctx.storage.set(sessionKey(id), owner)
    schedule(id, owner.nextAt, op)
  }

  async function selection(id, agentHint) {
    const s = await ctx.session.get({ sessionID: id })
    return { agent: s.agent ?? agentHint ?? null, model: s.model ? modelRef(s.model) : null }
  }
  async function unchanged(id, original) {
    if (signal.aborted) return false
    const current = await selection(id, original.agent)
    return !signal.aborted && current.agent === original.agent && same(current.model, original.model)
  }
  async function selectPolicy(current, owner, inheritedFallback) {
    const policy = config.agents.get(current.agent)
    if (policy) {
      const output = await ctx.agent.get({ agentID: current.agent })
      const native = (output?.data ?? output)?.model
      if (!native) {
        warn("agent/" + current.agent, "Set agents." + current.agent + ".model to enable its fallback.")
        return null
      }
      const configured = modelRef(native)
      if (modelKey(configured) === modelKey(policy.fallback)) {
        warn("agent/" + current.agent, "Choose a different fallback model for " + current.agent + ".")
        return null
      }
      if (!owner && !inheritedFallback && current.model && modelKey(current.model) !== modelKey(configured)) return null
      const previous = owner?.original ?? (inheritedFallback ? null : current.model)
      const keepVariant = previous && modelKey(previous) === modelKey(configured) &&
        (previous.variant || !configured.variant) && (!owner?.configured || same(owner.configured, configured))
      return { policy, configured, primary: keepVariant ? previous : configured }
    }
    if (!config.legacy.size) return null
    const raw = owner?.original ?? current.model ?? (await ctx.model.default()).data
    if (!raw) return null
    const primary = modelRef(raw)
    const oldPolicy = config.legacy.get(modelKey(primary))
    return oldPolicy ? { policy: oldPolicy, configured: primary, primary } : null
  }

  async function failureOf(model) {
    const data = await ctx.storage.get(circuitKey(model))
    if (Number.isFinite(data)) return { id: "v1/" + data, at: 0, until: data, reason: "HTTP 429" }
    return data?.id ? data : null
  }
  function failedUntil(failure, policy) {
    if (!failure) return 0
    return failure.timed ? failure.until : Math.max(failure.until, failure.at + policy.recheckMs)
  }
  async function currentFailure(model, op) {
    return serialize(circuitKey(model), async () => {
      const previous = await failureOf(model)
      if (!previous?.timed || previous.until > now()) return previous
      op.check()
      await ctx.storage.remove(circuitKey(model))
      return null
    })
  }
  // A timed failure comes from a 429 matched by a blocked quota meter, so it is quota-classified.
  // A merged record stays quota-classified only when every still-active contribution was.
  async function recordFailure(model, reason, until = 0, timed = false, op) {
    return serialize(circuitKey(model), async () => {
      const previous = await failureOf(model)
      // A metered 429 can extend Retry-After, but cannot clear an independent provider outage.
      if (timed && previous && !previous.timed && until <= previous.until) return previous
      const failure = timed && previous && !previous.timed
        ? { ...previous, id: randomUUID(), until }
        : { id: randomUUID(), at: now(), until: Math.max(previous?.until ?? 0, until), reason, timed,
          quota: timed && (!(previous?.until > now()) || previous.quota === true) }
      op.check()
      await ctx.storage.set(circuitKey(model), failure)
      return failure
    })
  }

  // Share a probe for the same model, variant, health endpoint and outage generation.
  async function healthy(primary, policy, failure, op) {
    const tag = [modelKey(primary), primary.variant ?? "", policy.health?.url ?? "", policy.health?.bearerEnv ?? ""]
    const key = JSON.stringify(tag)
    const generation = failure?.id ?? ""
    let entry = probes.get(key)
    const matchesOutage = entry && (entry.generation === generation || (entry.cleared && !failure))
    if (!matchesOutage || (!entry.pending && now() >= entry.expires)) {
      entry = { generation, expires: 0 }
      probes.set(key, entry)
      entry.pending = (async () => {
        let ok = false
        try {
          ok = await bounded(s => probePrimary(ctx, primary, policy.health, fetcher, s), config.healthTimeoutMs, signal)
        } catch { /* A failed or timed-out probe leaves the route on fallback. */ }
        if (signal.aborted || !op.live()) return false
        return serialize(circuitKey(primary), async () => {
          const current = await failureOf(primary)
          if ((current?.id ?? "") !== generation || !op.live()) return false
          if (ok) {
            if (current) await ctx.storage.remove(circuitKey(primary))
            entry.cleared = true
          } else {
            await ctx.storage.set(circuitKey(primary), { id: randomUUID(), at: now(), until: 0, reason: "healthcheck failed" })
          }
          return ok
        })
      })().then(result => {
        entry.result = result
        entry.expires = now() + Math.min(10000, policy.recheckMs)
        return result
      }).finally(() => { delete entry.pending })
    }
    return entry.pending ?? entry.result
  }

  async function reconcile(id, trigger) {
    if (signal.aborted) return false
    const { op } = trigger
    let owner = await ctx.storage.get(sessionKey(id))
    const before = await selection(id, trigger.agent ?? config.defaultAgent ?? owner?.agent)
    const inheritedFallback = owner && owner.agent !== before.agent && same(owner.fallback, before.model)
    if (owner && (owner.agent !== before.agent || !owner.original?.id || !same(owner.fallback, before.model))) {
      await forget(id, op)
      owner = null
    }
    if (trigger.kind === "timer" && !owner && !inheritedFallback) return false
    if (trigger.agent && trigger.agent !== before.agent) return false
    const route = await selectPolicy(before, owner, inheritedFallback)
    if (!route) {
      if (owner) await forget(id, op)
      return false
    }
    const { policy, configured, primary } = route
    if (trigger.model && modelKey(trigger.model) !== modelKey(primary)) return false
    const resetKey = policy.threshold?.resetKey
    const priorHold = resetKey && owner?.quotaHold?.key === resetKey ? owner.quotaHold : null
    const changedQuota = owner?.quotaHold && !priorHold
    let decision
    if (resetKey && trigger.quotaError) decision = await quota(policy.threshold, now(), { guard: op.check })
    const meteredError = decision?.state === "high"
    let failure = trigger.failure && (!meteredError || trigger.until > now())
      ? await recordFailure(primary, trigger.failure.reason, trigger.until, meteredError, op)
      : await currentFailure(primary, op)
    const fromFailure = Boolean(trigger.failure)
    const due = Math.max(changedQuota ? 0 : owner?.nextAt ?? 0, failedUntil(failure, policy))
    // After /quota-refresh, a session held only by a quota hold is re-evaluated now, whatever its journaled time.
    const quotaOnly = trigger.kind === "refresh" && owner?.quotaHold && !failure && !owner.needsHealth
    if (owner && !fromFailure && now() < due && same(owner.fallback, policy.fallback) && !quotaOnly) {
      schedule(id, due, op)
      return false
    }

    const { data: catalog } = await ctx.model.list()
    const listed = m => catalog.some(item => item.enabled !== false && modelKey(item) === modelKey(m))
    let reason, recovery
    let hold = decision?.hold ?? (priorHold?.until > now() ? priorHold : null)
    let needsHealth = Boolean(owner?.needsHealth || owner?.reason === "primary missing from the catalog" ||
      (failure && !failure.timed))
    if (!listed(primary)) {
      reason = "primary missing from the catalog"
      needsHealth = true
    } else if (failure && now() < failedUntil(failure, policy)) reason = failure.reason
    else {
      const checkAt = !changedQuota && owner?.nextAt <= now() ? owner.nextAt : 0
      decision ??= await quota(policy.threshold, Math.max(checkAt, failedUntil(failure, policy)), {
        priorHold: needsHealth ? null : priorHold, idle: trigger.kind === "timer", onUnknown: policy.onUnknown,
        forced: trigger.forced, guard: op.check,
      })
      hold = decision.hold ?? null
      if (decision.state === "unknown") warn("meter/" + policy.threshold?.meter, decision.reason)
      else if (policy.threshold) warnings.delete("meter/" + policy.threshold.meter)
      if (decision.state === "high" || (decision.state === "unknown" && (owner || policy.onUnknown === "fallback")) ||
          (decision.state === "band" && owner)) reason = decision.reason
      if (!reason && (owner || failure)) {
        if (decision.state === "unknown") reason = decision.reason
        else if (needsHealth || (!resetKey && !changedQuota)) {
          // Commands never probe a model. The route stays as it is until normal recovery runs.
          if (trigger.noProbe) return false
          if (await healthy(primary, policy, failure, op)) recovery = "a successful healthcheck"
          else reason = "primary healthcheck has not passed"
        } else if (decision.resetElapsed) recovery = "the recorded quota reset"
        else recovery = policy.threshold ? "the quota meter cleared the threshold" : "the quota rule was removed"
      }
    }
    if (signal.aborted) return false
    // A different session may have reported a failure while metering or probing this model.
    if (!reason) {
      failure = await currentFailure(primary, op)
      if (failure) reason = failure.reason
    }

    if (!reason) {
      if (!owner && same(before.model, primary)) return false
      if (!await unchanged(id, before)) return false
      op.check()
      await ctx.session.switchModel({ sessionID: id, model: primary })
      if (owner) {
        await forget(id, op)
        log("[quota-switch] " + id + " returned to " + modelKey(primary) + " after " + recovery)
      }
      return false
    }

    if (!listed(policy.fallback)) {
      warn("target/" + modelKey(policy.fallback), modelKey(policy.fallback) + " is unavailable in the model catalog.")
      if (owner) schedule(id, now() + policy.recheckMs, op)
      return false
    }
    const retryAt = failure?.timed ? failure.until : now() + policy.recheckMs
    const nextAt = Math.max(hold?.until > now() ? hold.until : retryAt, failedUntil(failure, policy))
    const next = { agent: before.agent, configured, original: primary, fallback: policy.fallback, directory,
      nextAt, reason, needsHealth, redirected: owner?.redirected ?? false }
    if (hold) next.quotaHold = hold
    if (!await unchanged(id, before)) return false
    const stay = owner && same(before.model, policy.fallback)
    if (!stay) {
      // Journal first so an interrupted host write can be reconciled from the session's actual model.
      op.check()
      await ctx.storage.set(sessionKey(id), next)
      if (!await unchanged(id, before)) { await forget(id, op); return false }
      op.check()
      await ctx.session.switchModel({ sessionID: id, model: policy.fallback })
      log("[quota-switch] " + id + " " + modelKey(primary) + " -> " + modelKey(policy.fallback) + " (" + reason + ")")
    }
    const redirect = trigger.kind === "retry" && trigger.allowRetry && !next.redirected
    if (redirect) next.redirected = true
    await save(id, next, op)
    return redirect
  }

  // While paused every check is a no-op. A check that outlives a pause or resume discards its result.
  async function check(id, trigger) {
    if (!id || signal.aborted || control.paused) return false
    const op = trigger.op ?? control.op()
    try {
      if (trigger.kind === "timer") await forced.apply(id)
      op.check()
      return await serialize(sessionKey(id), () => reconcile(id, { ...trigger, op }))
    } catch (error) {
      if (signal.aborted || error instanceof Stale || !op.valid()) return false
      if (trigger.kind === "timer") {
        if (control.notFound(error)) {
          await forget(id, op).catch(() => {})
        } else schedule(id, now() + 60000, op)
      }
      warn("host", "A routing operation failed. Check the OpenCode server log and configured agent/model IDs.")
      return false
    }
  }

  await ctx.session.hook("prompt", forced.admission(async ({ sessionID }) => { await check(sessionID, { kind: "prompt" }) }))
  await ctx.tool.hook("execute.after", forced.admission(async ({ sessionID, agent }) => { await check(sessionID, { kind: "tool", agent }) }))
  await ctx.session.hook("experimental.model.resolve", forced.dispatch())
  await ctx.session.hook("http.response", async ({ sessionID, kind, model, agent, response }) => {
    // Only unambiguous capacity/service failures at this layer. Other provider errors are classified by retry.
    if (control.paused || kind !== "primary" || !(response.status === 429 || (response.status >= 500 && response.status < 600))) return
    await check(sessionID, { kind: "http", model, agent, quotaError: response.status === 429, failure: { reason: "HTTP " + response.status },
      until: retryAfter(response.headers.get("retry-after"), now()) })
  })
  await ctx.session.hook("retry", forced.retry(async event => {
    // While paused OpenCode's own retry decision stands.
    if (control.paused) return
    const failure = availabilityFailure(event.error)
    if (!failure) return
    const quotaError = event.error.status === 429 || ["provider.quota", "provider.rate-limit"].includes(event.error.type)
    const redirect = await check(event.sessionID, { kind: "retry", model: event.model, agent: event.agent,
      failure, quotaError, allowRetry: event.decision.retry || failure.safeRetry })
    if (redirect) event.decision = { retry: true, delay: 0 }
  }))

  async function restoreTimers() {
    if (!config.background || !ctx.storage.scan || control.paused) return
    let after
    do {
      const page = await ctx.storage.scan({ prefix: "session/", after, limit: 100 })
      for (const { key, value } of page.entries) {
        if (value?.directory === directory && Number.isFinite(value.nextAt)) schedule(key.slice(8), value.nextAt)
      }
      after = page.next
    } while (after && !signal.aborted)
  }
  await restoreTimers()

  // ----- control: /quota-refresh, /quota-resume -----
  const thresholds = () => [...config.legacy.values(), ...config.agents.values()].map(p => p.threshold).filter(Boolean)
  async function scanKeys(prefix) {
    const keys = []
    if (!ctx.storage.scan) return keys
    let after
    do {
      const page = await ctx.storage.scan({ prefix, after, limit: 100 })
      keys.push(...page.entries.map(e => e.key))
      after = page.next
    } while (after && !signal.aborted)
    return keys
  }
  async function primaryThresholds(key) {
    const found = []
    const old = config.legacy.get(key)
    if (old?.threshold) found.push(old.threshold)
    for (const [agent, policy] of config.agents) {
      if (!policy.threshold) continue
      try {
        const output = await ctx.agent.get({ agentID: agent })
        const native = (output?.data ?? output)?.model
        if (native && modelKey(modelRef(native)) === key) found.push(policy.threshold)
      } catch { /* An agent without a native model has no primary. */ }
    }
    return found
  }
  const rank = { high: 3, unknown: 2, band: 1, low: 0 }
  const words = { high: "blocked", unknown: "unavailable", band: "above its resume level", low: "below cutoff" }
  function describe(pairs) {
    const byMeter = new Map()
    for (const [threshold, decision] of pairs) {
      const name = threshold.meter.replace(/^v1:/, "")
      const state = decision.state in rank ? decision.state : "unknown"
      if (!byMeter.has(name) || rank[state] > rank[byMeter.get(name)]) byMeter.set(name, state)
    }
    return Array.from(byMeter, ([name, state]) => name + " " + words[state]).join(" · ") || "no quota meters configured"
  }
  async function evaluateAll(mark, options) {
    const decisions = new Map()
    const evaluateRule = threshold => {
      const key = threshold.resetKey ?? threshold
      if (!decisions.has(key)) decisions.set(key, quota(threshold, 0, { ...options, forced: mark }))
      return decisions.get(key)
    }
    const pairs = []
    for (const threshold of thresholds()) pairs.push([threshold, await evaluateRule(threshold)])
    return { pairs, evaluateRule }
  }
  const router = {
    thresholds,
    async observeCooldowns() {
      const observed = new Map()
      for (const key of await scanKeys("cooldown/")) {
        const record = await ctx.storage.get(key)
        if (record != null) observed.set(key, { id: record?.id ?? null })
      }
      return observed
    },
    async refresh(mark, op, observed) {
      const { pairs, evaluateRule } = await evaluateAll(mark, { guard: op.check })
      const counts = { cleared: 0, rewritten: 0, kept: 0, cooldowns: 0 }
      const seen = new Set()
      for (const [threshold, decision] of pairs) {
        if (!threshold.resetKey || seen.has(threshold.resetKey)) continue
        seen.add(threshold.resetKey)
        if (decision.change in counts) counts[decision.change]++
      }
      for (const [key, before] of observed) {
        await serialize(key, async () => {
          const current = await ctx.storage.get(key)
          // Outages, failed healthchecks, untimed 429s, ambiguous records and newer writes stay.
          if (!current?.id || !before.id || current.id !== before.id || current.quota !== true || !current.timed) return
          const rules = await primaryThresholds(key.slice("cooldown/".length))
          if (!rules.length) return
          const states = await Promise.all(rules.map(evaluateRule))
          if (!states.every(s => s.state === "low")) return
          op.check()
          await ctx.storage.remove(key)
          counts.cooldowns++
        })
      }
      const changes = [["holds cleared", counts.cleared], ["holds updated", counts.rewritten],
        ["holds kept (reading unavailable)", counts.kept], ["cooldowns cleared", counts.cooldowns]]
        .filter(([, n]) => n).map(([text, n]) => text + " " + n)
      return [describe(pairs), ...changes].join(" · ")
    },
    async observe(mark) {
      const { pairs } = await evaluateAll(mark, { readOnly: true })
      return describe(pairs)
    },
    async reconcile(id, op, trigger) {
      await check(id, { kind: trigger.kind, forced: trigger.forced, noProbe: true, op })
      op.check()
      const session = await ctx.session.get({ sessionID: id })
      return session.model ? modelRef(session.model) : null
    },
    rearm() { void restoreTimers().catch(() => warn("host", "Could not restore routing timers.")) },
  }
  await control.register(control.bind({ meter, router, notify, forced }))
  return () => {
    controller.abort()
    for (const id of timers.keys()) cancelTimer(id)
    probes.clear()
  }
}

export default { id: "quota-switch", setup: ctx => setupRouter(ctx) }
