import { accrue, pct, money, signed } from "./accrual.js"
import { readClaudeSubscription } from "./claude.js"

const durations = new Map([[300,"fiveHour"],[10080,"weekly"]])
const label = name => name === "fiveHour" ? "5h" : name
const identity = report => typeof report?.quotaAccount === "string" && /^[a-f0-9]{64}$/.test(report.quotaAccount) ? report.quotaAccount : null
export const adjustmentKey = (provider, account, subscription) =>
  "quota-resize/" + encodeURIComponent(JSON.stringify([provider, account, subscription]))

export function normalizeAuto(meter, threshold, report, at, readBucket) {
  const account = identity(report)
  if (meter.type === "claude") {
    const sample = readClaudeSubscription(report, threshold.scope, at)
    return { ...sample, account }
  }
  const bucketID = threshold.bucketID ?? threshold.codexModel ?? meter.bucket
  const bucket = report?.rateLimitsByLimitId?.[bucketID] ??
    (report?.rateLimits?.limitId === bucketID ||
      (bucketID === "codex" && !report?.rateLimits?.limitId && !Object.keys(report?.rateLimitsByLimitId ?? {}).length)
      ? report?.rateLimits : null)
  if (!bucket) {
    if (threshold.codexModel && !threshold.bucketID) return { optional: true, account, subscription: "session", declared: [] }
    return { unavailable: true, account, subscription: "session", declared: [] }
  }
  const sample = readBucket(report, bucketID, at)
  const declared = [...new Set([bucket.primary, bucket.secondary].map(row => durations.get(row?.windowDurationMins)).filter(Boolean))]
  return { ...sample, declared, subscription: "session", account }
}

const adjustmentText = (n, monetary) => signed(n) + (monetary ? " (" + (n >= 0 ? "+" : "-") + money(Math.abs(n) * monetary.limit / 100) + ")" : "")

export async function inspectAuto({ threshold, sample, at, observedAt, plan, getAdjustment }) {
  const rows = []
  const account = sample.account
  const subscription = sample.subscription
  const base = !threshold.scope && !threshold.codexModel
  const out = decision => ({ decision, windows: rows, sampledAt: observedAt, plan, subscription,
    account, identityVerified: Boolean(account), reached: Boolean(sample.reached), automatic: true })
  if (sample.optional || (threshold.scope && subscription === "dollars")) return out(account ?
    { state: "low", reason: "No applicable separate model quota." } : { state: "unknown", reason: "Account identity unavailable" })
  if (sample.unavailable && !sample.reached) return out({ state: "unknown", reason: "Subscription quota unavailable; no verified active windows." })
  const adjustment = account && threshold.pacing && subscription ? await getAdjustment(adjustmentKey(threshold.provider, account, subscription), at) : 0
  let declared = sample.declared
  let rules = threshold.rules
  if (threshold.scope) {
    const scoped = sample.scopedRows ?? []
    if (!scoped.length) return out({ state: "low", reason: "No separate model-family quota reported." })
    declared = scoped.map((_, i) => threshold.scope + " weekly " + (i+1))
    rules = Object.fromEntries(declared.map(name => [name, threshold.rules.weekly]))
    sample = { ...sample, ...Object.fromEntries(declared.map((name,i) => [name,scoped[i]])) }
  }
  const reasons = [], missing = [], blocked = {}, summaries = []
  for (const name of declared) {
    const rule = rules[name]
    if (!rule) continue
    const row = sample[name]
    const long = name === "weekly" || name === "monthly" || name.includes(" weekly ")
    const format = percent => pct(percent) + (row?.money ? " (" + money(row.money.limit * percent / 100) + ")" : "")
    rows.push({ name, used: row?.used ?? null, resetAt: row?.resetAt ?? null, switchAt: rule.switchAt, money: row?.money })
    if (!row || !Number.isFinite(row.used)) { missing.push(label(name)); continue }
    summaries.push(label(name) + " " + format(row.used) + " used")
    if (row.used >= rule.switchAt || row.zeroLimit) {
      reasons.push(label(name) + " " + format(row.used) + " used (cutoff " + format(rule.switchAt) + ")")
      blocked[name] = row.resetAt
    }
    if (long && threshold.pacing) {
      const pacing = accrue({ name: name === "monthly" ? "monthly" : "weekly", window: row,
        cutoff: rule.switchAt, daily: threshold.pacing, at, adjustment })
      const dailyName = name === "weekly" || name === "monthly" ? "daily" : name + " daily"
      rows.push({ name: dailyName, used: row.used, money: row.money, pacing,
        resetAt: pacing?.nextAt ?? null, switchAt: pacing?.effective ?? null, automaticDaily: true })
      if (!pacing) { missing.push(dailyName + " period"); continue }
      if (row.used >= pacing.effective - 1e-9) {
        reasons.push(dailyName + " accrued allowance reached (" + format(row.used) + " used / " +
          format(pacing.effective) + ")" + (adjustment ? " · adjustment " + adjustmentText(adjustment, row.money) : ""))
        blocked[dailyName] = pacing.nextAt
      }
    }
  }
  if (base && threshold.pacing && !declared.some(n => (n === "weekly" || n === "monthly") && rules[n])) {
    missing.push("weekly or monthly quota for daily pacing")
  }
  if (!rows.length && !sample.reached) missing.push("enabled reported quota")
  if (sample.reached) {
    reasons.push("Provider reports a reached account limit")
    // In monthly mode the account-wide spend limit resets with the monthly window.
    if (subscription === "dollars" && sample.monthly?.resetAt) blocked.monthly = sample.monthly.resetAt
  }
  if (!account) return out({ state: "unknown", reason: "Account identity unavailable; cannot safely apply quota policy." })
  if (reasons.length) {
    return out({ state: "high", reason: reasons.join(", "), blocked,
      clockSafe: Object.values(blocked).length > 0 && Object.values(blocked).every(Number.isFinite) && !missing.length })
  }
  if (missing.length) return out({ state: "unknown", reason: "Missing current " + missing.join(", ") })
  return out({ state: "low", reason: summaries.join(", ") })
}
