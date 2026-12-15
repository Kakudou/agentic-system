import { bounded, MeterError, readHttpMeter } from "./sources.js"
import { readClaudeLimits, readClaudeBucket } from "./claude.js"
import { dailyUsage, dayStart } from "./daily-quota.js"
import { normalizeAuto, inspectAuto, adjustmentKey } from "./auto-quota.js"

const windows = new Map([[300, "fiveHour"], [10080, "weekly"]])

export function readBucket(response, id, now) {
  const buckets = response?.rateLimitsByLimitId
  let bucket
  if (buckets && Object.hasOwn(buckets, id)) bucket = buckets[id]
  else if (response?.rateLimits?.limitId === id ||
      (id === "codex" && !response?.rateLimits?.limitId && !Object.keys(buckets ?? {}).length)) {
    bucket = response?.rateLimits
  }
  if (!bucket || (bucket.limitId != null && bucket.limitId !== id)) return {}
  const result = {
    reached: Boolean(bucket.rateLimitReachedType || bucket.spendControlReached === true || response.ordinaryUsageAllowed === false),
    windowLimit: bucket.rateLimitReachedType === "rate_limit_reached" && bucket.spendControlReached !== true &&
      response.ordinaryUsageAllowed !== false,
    unavailable: response.ordinaryUsageAllowed === null,
  }
  for (const raw of [bucket.primary, bucket.secondary]) {
    const name = windows.get(raw?.windowDurationMins)
    if (!name || !Number.isFinite(raw.usedPercent) || raw.usedPercent < 0) continue
    const resetAt = raw.resetsAt == null ? null : raw.resetsAt * 1000
    if (resetAt !== null && (!Number.isFinite(raw.resetsAt) || resetAt <= now || resetAt > 8640000000000000)) continue
    const used = Math.min(100, raw.usedPercent)
    if (!result[name] || used > result[name].used) result[name] = { used, resetAt }
  }
  return result
}

export function assess(sample, rules) {
  const missing = []
  let canResume = true
  const summary = []
  const blocked = {}
  const reasons = []
  let exhausted = false
  for (const [name, rule] of Object.entries(rules)) {
    if (!rule) continue
    const label = name === "fiveHour" ? "5h" : name
    const window = sample[name]
    if (!window) {
      missing.push(label)
      continue
    }
    summary.push(`${label} ${window.used}% used`)
    if (window.used >= rule.switchAt) {
      blocked[name] = window.resetAt
      reasons.push(`${label} ${window.used}% used (switch at ${rule.switchAt}%)`)
      if (window.used >= 100) exhausted = true
    }
    if (rule.resumeAt !== undefined && window.used > rule.resumeAt) canResume = false
  }
  if (sample.reached || reasons.length) {
    if (sample.reached) reasons.push("Codex reports a reached account limit")
    const dates = Object.values(blocked)
    const clockSafe = dates.length > 0 && dates.every(Number.isFinite) && !missing.length &&
      (!sample.reached || (sample.windowLimit && exhausted))
    return { state: "high", reason: reasons.join(", "), blocked, clockSafe }
  }
  if (sample.unavailable) return { state: "unknown", reason: "Subscription usage is unavailable" }
  if (missing.length) return { state: "unknown", reason: `Missing current ${missing.join(" and ")} quota` }
  return { state: canResume ? "low" : "band", reason: summary.join(", ") }
}

// Cache measurements, not route decisions. Agents can use different thresholds on the same account.
export function quotaReader(config, readCodex, fetcher, now, signal, storage, serialize, readClaude = readClaudeLimits) {
  const sources = new Map()
  // Every reading gets a sequence number when it starts. Freshness for commands compares sequence
  // numbers, never timestamps, so a read that started earlier in the same millisecond is still stale.
  let readSeq = 0
  let floor = 0
  const identified = new Set([...config.budgets.values()].filter(b => b.normal.auto).map(b => config.meters.get(b.normal.meter).type))
  function source(threshold) {
    const meter = config.meters.get(threshold.meter)
    if (meter.type === "http") return { key: "http/" + threshold.meter, load: s => readHttpMeter(meter, fetcher, s) }
    const read = meter.type === "codex" ? readCodex : readClaude
    return { key: meter.type + "-rpc", load: s => read({ timeoutMs: config.timeoutMs, signal: s, identify: identified.has(meter.type) }) }
  }
  async function sample(key, load, freshSince = 0, after = 0) {
    let entry = sources.get(key)
    if (!entry) { entry = {}; sources.set(key, entry) }
    const min = Math.max(after, floor)
    function start() {
      const seq = ++readSeq
      const started = now()
      const pending = (async () => {
        let value = null, error = false, expires
        try {
          value = await bounded(load, config.timeoutMs, signal)
          expires = now() + config.pollMs
        } catch (failure) {
          error = failure instanceof MeterError ? failure.message : true
          expires = now() + Math.min(config.pollMs, 10000)
        }
        // A slower, older reading never replaces a newer one.
        if (!(entry.seq > seq)) Object.assign(entry, { value, error, expires, started, seq })
      })().finally(() => { if (entry.pending === pending) entry.pending = undefined })
      Object.assign(entry, { pending, pendingSeq: seq, pendingStarted: started })
      return pending
    }
    const usable = () => entry.seq > min && entry.expires != null && now() < entry.expires && entry.started >= freshSince
    if (!usable()) {
      if (entry.pending && entry.pendingSeq > min && entry.pendingStarted >= freshSince) await entry.pending
      if (!(entry.seq > min) || entry.started < freshSince || entry.expires == null || now() >= entry.expires) await start()
    }
    return entry
  }
  async function measure(threshold, freshSince, after = 0, { readOnly = true, guard } = {}) {
    const meter = config.meters.get(threshold.meter)
    const { key, load } = source(threshold)
    if (threshold.dailyAt !== undefined || threshold.auto && threshold.pacing) freshSince = Math.max(freshSince, dayStart(now()))
    let entry = await sample(key, load, freshSince, after)
    // Never reuse yesterday's cached reading for today's admission.
    if ((threshold.dailyAt !== undefined || threshold.auto && threshold.pacing) && entry.started < dayStart(now())) {
      entry = await sample(key, load, dayStart(now()), after)
    }
    const observedAt = entry.started
    const observedSeq = entry.seq
    const snapshot = (decision, windows = []) => ({ decision, windows, sampledAt: observedAt })
    if (threshold.auto) {
      if (entry.error) {
        const reason = typeof entry.error === "string" ? entry.error : "Quota meter unavailable: " + threshold.meter
        return { ...snapshot({ state: "unknown", reason }), automatic: true, account: null, identityVerified: false }
      }
      const value = normalizeAuto(meter, threshold, entry.value, now(), readBucket)
      const plan = meter.type === "claude" ? entry.value?.subscription_type
        : entry.value?.rateLimitsByLimitId?.[meter.bucket]?.planType ?? entry.value?.rateLimits?.planType
      const result = await inspectAuto({ threshold, sample: value, at: now(), observedAt, plan, getAdjustment })
      for (const row of result.windows) {
        if (row.resetAt && entry.seq === observedSeq) entry.expires = Math.min(entry.expires, row.resetAt)
      }
      return result
    }
    if (entry.error) {
      const reason = typeof entry.error === "string" ? entry.error : "Quota meter unavailable: " + threshold.meter
      const rows = threshold.scope || threshold.codexModel ? [] : Object.entries(threshold.rules).map(([name, rule]) =>
        ({ name, switchAt: rule.switchAt, used: null, resetAt: null }))
      if (threshold.dailyAt !== undefined && !threshold.scope && !threshold.codexModel) {
        rows.push({ name: "daily", switchAt: threshold.dailyAt, used: null, resetAt: dayStart(now()) + 86400000 })
      }
      return snapshot({ state: "unknown", reason }, rows)
    }
    let value = entry.value
    if (meter.type === "codex") value = readBucket(value, meter.bucket, now())
    if (meter.type === "claude") value = readClaudeBucket(value, threshold.scope, now())
    let rules = threshold.rules
    if (threshold.codexModel) {
      const report = entry.value
      const bucketID = threshold.bucketID ?? threshold.codexModel
      const bucket = report?.rateLimitsByLimitId?.[bucketID]
      if (!bucket) {
        return snapshot(threshold.bucketID ? { state: "unknown", reason: "Missing Codex quota bucket " + bucketID }
          : { state: "low", reason: "no separate quota reported for this model ID" })
      }
      rules = {}
      for (const row of [bucket.primary, bucket.secondary]) {
        const name = windows.get(row?.windowDurationMins)
        if (name && threshold.rules[name]) rules[name] = threshold.rules[name]
      }
      value = readBucket(report, bucketID, now())
      if (!Object.keys(rules).length && !value.reached) return snapshot({ state: "unknown", reason: "No usable windows in " + bucketID })
    }
    if (threshold.scope) {
      // The provider can return several applicable weekly limits for the same family.
      rules = {}
      for (const [index, row] of (value.scopedRows ?? []).entries()) {
        const name = threshold.scope + " weekly " + (index + 1)
        rules[name] = threshold.rules.weekly
        value[name] = row
      }
    }
    if (threshold.dailyAt !== undefined) {
      const dailyRules = {}
      for (const name of Object.keys(rules).filter(name => name === "weekly" || name.includes(" weekly "))) {
        const dailyName = name === "weekly" ? "daily" : name + " daily"
        const ledgerKey = "quota-daily/" + encodeURIComponent(JSON.stringify([
          threshold.meter, meter.bucket ?? null, threshold.scope ?? null,
          threshold.bucketID ?? threshold.codexModel ?? null, name,
        ]))
        const weekly = value.unavailable ? null : value[name]
        // Every session sharing this subscription/scope observes the same ledger. A read-only
        // inspection projects the next value but never commits it or creates a new baseline.
        const current = await serialize(ledgerKey, async () => {
          const previous = await storage.get(ledgerKey)
          const next = dailyUsage(previous, weekly, observedAt)
          if (next && !readOnly && (!previous || JSON.stringify(previous) !== JSON.stringify(next))) {
            guard?.()
            await storage.set(ledgerKey, next)
          }
          return next
        })
        dailyRules[dailyName] = { switchAt: threshold.dailyAt }
        if (current) value[dailyName] = { used: current.used, resetAt: dayStart(observedAt) + 86400000 }
      }
      rules = { ...rules, ...dailyRules }
    }
    const rows = Object.entries(rules).map(([name, rule]) => {
      const row = value[name]
      if (row?.resetAt && entry.seq === observedSeq) entry.expires = Math.min(entry.expires, row.resetAt)
      const daily = name === "daily" || name.endsWith(" daily")
      return { name, used: row?.used ?? null, resetAt: row?.resetAt ?? (daily ? dayStart(observedAt) + 86400000 : null), switchAt: rule.switchAt }
    })
    const plan = meter.type === "claude" ? entry.value?.subscription_type
      : entry.value?.rateLimitsByLimitId?.[meter.bucket]?.planType ?? entry.value?.rateLimits?.planType
    return { ...snapshot(assess(value, rules), rows), reached: Boolean(value.reached), plan }
  }
  function holdOf(key, decision) {
    const until = Math.max(0, ...Object.values(decision.blocked).filter(Number.isFinite))
    return { key, windows: decision.blocked, until, clockSafe: decision.clockSafe, reason: decision.reason }
  }
  // `forced` is a reading mark from a refresh command: it ignores the saved hold and the cache,
  // rewrites or clears the hold from that fresh reading, and preserves it when the reading is unusable.
  // `guard` throws when the calling operation became stale; it runs before every write.
  async function evaluate(threshold, freshSince = 0, { priorHold, idle = false, onUnknown, readOnly = false, forced, guard } = {}) {
    if (!threshold) return { state: "low", reason: "error-only route" }
    if (threshold.auto) {
      // Holds are projections of the current account/period, never durable or reusable
      // between logins. Polling, resize and reset all re-evaluate the evidence.
      const result = await measure(threshold, freshSince, forced ?? 0, { readOnly, guard })
      const decision = result.decision
      return { ...decision, account: result.account, subscription: result.subscription,
        automatic: true, ...(decision.state === "high" ? { hold: holdOf(threshold.resetKey, decision) } : {}) }
    }
    const key = threshold.resetKey
    if (!key) return (await measure(threshold, freshSince, forced ?? 0)).decision
    return serialize(key, async () => {
      const saved = await storage.get(key)
      if (forced !== undefined) {
        const { decision } = await measure(threshold, 0, forced, { readOnly, guard })
        if (decision.state === "high") {
          const hold = holdOf(key, decision)
          if (!readOnly) { guard?.(); await storage.set(key, hold) }
          return { ...decision, hold, change: saved ? "rewritten" : "held" }
        }
        if (decision.state === "low" && saved) {
          if (!readOnly) { guard?.(); await storage.remove(key) }
          return { ...decision, change: "cleared" }
        }
        return { ...decision, change: saved ? "kept" : null }
      }
      if (saved?.until > now()) return { state: "high", reason: saved.reason, hold: saved }

      // An idle timer only changes session selection. Actual work always runs normal quota admission.
      const previous = saved ?? priorHold
      const elapsed = priorHold?.key === key && previous?.clockSafe && previous.until > 0 && previous.until <= now()
      if (elapsed && idle) {
        return { state: "low", resetElapsed: true, reason: "recorded quota reset reached" }
      }
      const { decision } = await measure(threshold, Math.max(freshSince, saved?.until ?? 0), 0, { readOnly, guard })
      // A prompt racing an idle timer should also resume on schedule if telemetry is offline and policy is "keep".
      if (decision.state === "unknown" && elapsed && onUnknown === "keep") {
        return { state: "low", resetElapsed: true, reason: "recorded quota reset reached" }
      }
      if (decision.state === "high") {
        const hold = holdOf(key, decision)
        if (!readOnly) { guard?.(); await storage.set(key, hold) }
        return { ...decision, hold }
      }
      if (!readOnly && saved) {
        if (decision.state === "low") { guard?.(); await storage.remove(key) }
        else if (saved.clockSafe && decision.state === "unknown") { guard?.(); await storage.set(key, { ...saved, clockSafe: false }) }
      }
      return decision
    })
  }
  // A command takes a mark, then forces one reading per configured source that started after it.
  const mark = () => readSeq
  function invalidate() { floor = readSeq }
  async function force(thresholds, after) {
    const unique = new Map()
    for (const threshold of thresholds) {
      if (!threshold) continue
      const { key, load } = source(threshold)
      unique.set(key, load)
    }
    await Promise.all(Array.from(unique, ([key, load]) => sample(key, load, 0, after)))
  }
  async function getAdjustment(key, at) {
    return serialize(key, async () => {
      const saved = await storage.get(key)
      return saved?.day === dayStart(at) && Number.isFinite(saved.delta) ? saved.delta : 0
    })
  }
  async function resize(threshold, delta, guard) {
    const before = await measure(threshold, 0)
    if (!threshold.auto || !threshold.pacing) throw new MeterError("Daily resizing requires automatic calendar pacing.")
    if (!before.account || !before.subscription) throw new MeterError("Cannot verify active subscription or account.")
    const key = adjustmentKey(threshold.provider, before.account, before.subscription)
    const at = now(), day = dayStart(at)
    const change = await serialize(key, async () => {
      const saved = await storage.get(key)
      const previous = saved?.day === day && Number.isFinite(saved.delta) ? saved.delta : 0
      if (now() >= day + 86400000) throw new MeterError("UTC day changed during resize; retry.")
      const next = delta === null ? 0 : Number((previous + delta).toFixed(6))
      if (Math.abs(next) > 100) throw new MeterError("Accumulated adjustment must be between -100% and +100%.")
      guard?.()
      if (next === 0) { if (saved) await storage.remove(key) }
      else if (next !== previous) await storage.set(key, { day, delta: next })
      return { previous, next, expiresAt: day + 86400000 }
    })
    const after = await measure(threshold, 0)
    return { before, after: after.account === before.account && after.subscription === before.subscription ? after :
      { windows: [], accountChanged: true }, ...change }
  }
  async function resetAdjustments(providers, guard) {
    if (!storage.scan) return null
    const keys = []
    let after
    do {
      const page = await storage.scan({ prefix: "quota-resize/", after, limit: 100 })
      for (const { key } of page.entries) {
        try {
          const [provider, account, subscription] = JSON.parse(decodeURIComponent(key.slice("quota-resize/".length)))
          if (providers.includes(provider) && /^[a-f0-9]{64}$/.test(account) &&
              ["session","dollars"].includes(subscription)) keys.push(key)
        } catch { /* Ignore unrelated malformed entries. */ }
      }
      after = page.next
    } while (after && !signal.aborted)
    let removed = 0
    for (const key of keys) await serialize(key, async () => {
      if (!(await storage.get(key))) return
      guard?.()
      await storage.remove(key)
      removed++
    })
    return removed
  }
  return { evaluate, inspect: threshold => measure(threshold, 0), resize, resetAdjustments, mark, invalidate, force }
}
