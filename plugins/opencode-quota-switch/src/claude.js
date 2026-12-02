import { execFile } from "node:child_process"
import { tmpdir } from "node:os"
import { MeterError } from "./sources.js"

// Only a control message is sent on stdin. The CLI owns its login and performs the lookup.
export function readClaudeLimits({ timeoutMs = 15000, signal, run = execFile } = {}) {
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
