import { readCodexLimits } from "./src/codex.js"
import { readBucket } from "./src/quota.js"
import { readClaudeLimits, readClaudeBucket, readClaudeSubscription } from "./src/claude.js"
import { statusClock } from "./src/status.js"
import { line, windowRows } from "./src/status-view.js"

const clock = statusClock(Intl.DateTimeFormat().resolvedOptions().timeZone)
const colors = { accent: 36, good: 32, near: 33, high: 31, muted: 90, unknown: 90 }
const useColor = process.stdout.isTTY && process.env.TERM !== "dumb" && !Object.hasOwn(process.env, "NO_COLOR")

function windowDisplay(label, window) {
  return windowRows(label, window?.used, null, window?.resetAt ? clock.format(window.resetAt) : null)
}

async function report(source, bucket) {
  const claude = source === "Claude"
  const rows = [line("section", claude ? "Claude subscription" : "Codex quota bucket " + bucket, "accent")]
  try {
    const raw = claude ? await readClaudeLimits({identify:true}) : await readCodexLimits({identify:true})
    const at = Date.now()
    const sample = claude ? readClaudeSubscription(raw, null, at) : readBucket(raw, bucket, at)
    if (sample.monthly) {
      const m = sample.monthly
      rows.push(line("window", "Monthly  $" + m.money.used.toFixed(2) + " / $" + m.money.limit.toFixed(2) + " · " + Number(m.used.toFixed(3)) + "% used"),
        line("meta", "Resets " + clock.format(m.resetAt)))
    } else rows.push(...windowDisplay("5-hour", sample.fiveHour), ...windowDisplay("Weekly", sample.weekly))
    if (claude) {
      const scopes = new Set((raw.rate_limits?.model_scoped ?? []).map(r => r?.display_name))
      for (const limit of raw.rate_limits?.limits ?? []) {
        if (limit?.kind === "weekly_scoped") scopes.add(limit.scope?.model?.display_name)
      }
      for (const scope of scopes) {
        if (!scope) continue
        for (const window of readClaudeBucket(raw, scope, at).scopedRows ?? []) {
          rows.push(...windowDisplay(scope + " weekly", window))
        }
      }
    } else {
      const ids = Object.keys(raw.rateLimitsByLimitId ?? {})
      if (ids.length) rows.push(line("note", "Reported bucket IDs: " + ids.join(", ")))
    }
    rows.push(line("meta", raw.quotaAccount ? "Account verified" : "Account identity unavailable (automatic routing will not admit this provider)",
      raw.quotaAccount ? "muted" : "unknown"))
    if (!raw.quotaAccount) process.exitCode = 1
    if (sample.reached) rows.push(line("note", "Provider reports a reached account limit.", "high"))
    if (sample.unavailable || (!sample.monthly && (!sample.fiveHour || !sample.weekly))) process.exitCode = 1
  } catch (error) {
    process.exitCode = 1
    rows.push(line("note", source + " unavailable: " + error.message, "unknown"),
      ...windowDisplay("5-hour"), ...windowDisplay("Weekly"))
  }
  return rows.map(row => (row.kind === "window" ? "\n" : "") + row.runs.map(({ text, tone }) =>
    useColor && colors[tone] ? "\x1b[" + colors[tone] + "m" + text + "\x1b[0m" : text
  ).join("")).join("\n")
}

const arg = process.argv[2] ?? "codex"
const jobs = arg === "--both" ? [report("Claude"), report("Codex", "codex")]
  : [arg === "--claude" ? report("Claude") : report("Codex", arg)]
console.log((await Promise.all(jobs)).join("\n\n"))
