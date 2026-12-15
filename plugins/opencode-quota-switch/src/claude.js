import { execFile } from "node:child_process"
import { tmpdir } from "node:os"
import { MeterError } from "./sources.js"
import { accountFingerprint } from "./account.js"
import { nextMonth } from "./accrual.js"

// Only a control message is sent on stdin. The CLI owns its login and performs the lookup.
function readClaudeUsage({ timeoutMs = 15000, signal, run = execFile } = {}) {
  const requestID = "quota-switch-usage"
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json",
    "--verbose", "--safe-mode", "--no-session-persistence"]
  return new Promise((resolve, reject) => {
    const process = run("claude", args, {
      cwd: tmpdir(), encoding: "utf8", timeout: timeoutMs, signal,
      maxBuffer: 2 * 1024 * 1024, windowsHide: true, shell: false,
    }, (error, stdout) => {
      // The CLI may exit with a nonzero status after a successful control-only request.
      for (const line of (stdout ?? "").split("\n")) {
        if (!line.trim()) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        const body = message?.response
        if (message?.type !== "control_response" || body?.request_id !== requestID) continue
        if (body.subtype === "success" && body.response?.rate_limits_available === true && body.response.rate_limits) {
          return resolve(body.response)
        }
        return reject(new MeterError("Claude Code did not return subscription quota. Check its version and plan login."))
      }
      reject(new MeterError(error?.code === "ENOENT" ? "Claude Code is missing from the OpenCode server's PATH"
        : "Claude Code did not answer get_usage. Check its version and plan login."))
    })
    process.stdin.on("error", () => {}) // The exit callback handles an early close without leaking CLI output.
    process.stdin.end(JSON.stringify({ type: "control_request", request_id: requestID,
      request: { subtype: "get_usage", skip_behaviors: true } }) + "\n")
  })
}

function windowValue(used, reset, now) {
  if (!Number.isFinite(used) || used < 0 || used > 100) return null
  const resetAt = typeof reset === "number" ? reset * 1000 : typeof reset === "string" ? Date.parse(reset) : null
  if (resetAt !== null && (!Number.isFinite(resetAt) || resetAt <= now || resetAt > 8640000000000000)) return null
  return { used, resetAt }
}

export function readClaudeBucket(response, scope, now) {
  const raw = response?.rate_limits
  if (response?.rate_limits_available !== true || !raw) return { unavailable: true }
  const sample = {}
  const scopeName = scope?.toLowerCase()
  // Prefer current structured windows. Older CLI versions return the named fields alone.
  const entries = Array.isArray(raw.limits) ? raw.limits : []
  const scopedRows = []
  function namedWindow(kind, legacy) {
    const row = entries.find(v => v?.kind === kind && v.is_active !== false)
    return row ? windowValue(row.percent, row.resets_at, now)
      : windowValue(legacy?.utilization, legacy?.resets_at, now)
  }
  sample.fiveHour = namedWindow("session", raw.five_hour)
  sample.weekly = namedWindow("weekly_all", raw.seven_day)
  if (!scopeName) return sample
  function matches(...names) {
    return names.some(n => typeof n === "string" && (n.toLowerCase() === scopeName ||
      n.toLowerCase().split(/[^a-z0-9]+/).includes(scopeName)))
  }
  for (const row of entries) {
    const model = row?.scope?.model
    if (row?.kind === "weekly_scoped" && row.is_active !== false && matches(model?.id, model?.display_name)) {
      scopedRows.push(windowValue(row.percent, row.resets_at, now))
    }
  }
  if (!scopedRows.length) {
    for (const row of Array.isArray(raw.model_scoped) ? raw.model_scoped : []) {
      if (matches(row?.display_name)) scopedRows.push(windowValue(row.utilization, row.resets_at, now))
    }
  }
  // An absent model window is optional. A reported but unreadable one is unknown.
  if (scopedRows.length) {
    sample.scopedRows = scopedRows
  }
  return sample
}

// The documented auth-status command owns credentials; only the identity fingerprint
// accompanies the usage sample. Check both sides of the probe to reject login races.
async function claudeAccount({ timeoutMs = 15000, signal, run = execFile } = {}) {
  return new Promise(resolve => {
    run("claude", ["auth", "status"], { cwd: tmpdir(), encoding: "utf8", timeout: timeoutMs,
      signal, maxBuffer: 128 * 1024, windowsHide: true, shell: false }, (error, stdout) => {
      if (error) return resolve(null)
      try { resolve(accountFingerprint("claude", JSON.parse(stdout))) }
      catch { resolve(null) }
    })
  })
}
export async function readClaudeLimits(options = {}) {
  if (!options.identify) return readClaudeUsage(options)
  const before = await claudeAccount(options)
  const result = await readClaudeUsage(options)
  const after = await claudeAccount(options)
  if (before !== after) throw new MeterError("Claude account changed during quota lookup; retry the reading.")
  return { ...result, quotaAccount: before }
}

function minorMoney(value, currency, exponent) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 ||
      !Number.isInteger(exponent) || exponent < 0 || exponent > 6 || currency !== "USD") return null
  return value / 10 ** exponent
}
function spendPair(spend, extra) {
  if (spend?.enabled === true) {
    const used = minorMoney(spend.used?.amount_minor, spend.used?.currency, spend.used?.exponent)
    const limit = minorMoney(spend.limit?.amount_minor, spend.limit?.currency, spend.limit?.exponent)
    if (used !== null && limit !== null) return { used, limit, reset: spend.resets_at ?? extra?.resets_at }
  }
  if (extra?.is_enabled === true) {
    const used = minorMoney(extra.used_credits, extra.currency, extra.decimal_places)
    const limit = minorMoney(extra.monthly_limit, extra.currency, extra.decimal_places)
    if (used !== null && limit !== null) return { used, limit, reset: extra.resets_at }
  }
  return null
}

// Account-level spend, never session.total_cost_usd. Structured monetary amounts
// take precedence; extra_usage is the legacy minor-unit representation.
export function readClaudeMonthly(response, now) {
  const raw = response?.rate_limits
  if (response?.rate_limits_available !== true || !raw) return null
  const pair = spendPair(raw.spend, raw.extra_usage)
  if (!pair) return null
  const resetAt = pair.reset == null ? nextMonth(now)
    : typeof pair.reset === "number" ? pair.reset * 1000 : Date.parse(pair.reset)
  if (!Number.isFinite(resetAt) || resetAt <= now || resetAt > 8640000000000000) return null
  return { used: pair.limit === 0 ? 100 : pair.used * 100 / pair.limit, resetAt,
    money: { used: pair.used, limit: pair.limit, currency: "USD" }, zeroLimit: pair.limit === 0 }
}

export function readClaudeSubscription(response, scope, now) {
  if (response?.rate_limits_available !== true || !response.rate_limits) return { unavailable: true, declared: [] }
  const raw = response.rate_limits
  const entries = Array.isArray(raw.limits) ? raw.limits : []
  const declared = []
  if (raw.five_hour != null || entries.some(r => r?.kind === "session" && r.is_active !== false)) declared.push("fiveHour")
  if (raw.seven_day != null || entries.some(r => r?.kind === "weekly_all" && r.is_active !== false)) declared.push("weekly")
  // Personal plans may expose optional paid overage too. Rolling quotas win if
  // actually reported; malformed rolling data must not silently become dollars.
  if (declared.length) return { ...readClaudeBucket(response, scope, now), declared, subscription: "session" }
  // An account explicitly reporting a personal seat plan with missing time windows
  // is not proof of a spend-only subscription; credits may just be paid overage.
  const plan = String(response.subscription_type ?? "").toLowerCase()
  if (["pro", "max", "ultra"].includes(plan)) return { unavailable: true, declared: [], subscription: "session" }
  const monthly = readClaudeMonthly(response, now)
  if (monthly) return { monthly, declared: ["monthly"], subscription: "dollars",
    reached: monthly.zeroLimit || raw.extra_usage?.spend_limit_reached === true }
  return { unavailable: true, declared: [], subscription: null }
}
