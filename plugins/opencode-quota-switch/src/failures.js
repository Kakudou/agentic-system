const availability = new Set([
  "provider.auth", "provider.quota", "provider.rate-limit", "provider.transport", "provider.timeout",
  "provider.internal", "provider.unavailable", "provider.no-route", "provider.unknown", "model.unavailable",
  "model.not-found", "provider.not-found",
])
const preDispatch = new Set([
  "provider.auth", "provider.quota", "provider.rate-limit", "provider.no-route",
  "model.unavailable", "model.not-found", "provider.not-found",
])
export function retryAfter(header, at) {
  if (!header?.trim()) return 0
  const value = header.trim()
  if (!/^\d+$/.test(value) && !/^[A-Za-z]{3}, .+ GMT$/i.test(value)) return 0
  const time = /^\d+$/.test(value) ? at + Number(value) * 1000 : Date.parse(value)
  return Number.isSafeInteger(time) && time > at && time <= 8640000000000000 ? time : 0
}
export function unavailableStatus(status) {
  return [401, 402, 403, 404, 408, 425, 429].includes(status) || (status >= 500 && status < 600)
}
export function availabilityFailure(error) {
  const type = error?.type ?? ""
  if (type === "provider.content-filter" || type === "provider.invalid-output" ||
      (type && !/^(provider\.|model\.|unknown$)/.test(type))) return null
  if (/\b(?:aborted|cancelled|canceled) by (?:the )?user\b|\buser (?:aborted|cancelled|canceled)\b/i.test(error?.message ?? "")) return null
  const status = error?.status
  if (unavailableStatus(status)) {
    return { reason: "HTTP " + status, safeRetry: [401, 402, 403, 404, 425, 429].includes(status) }
  }
  if ((status >= 400 && status < 500) || !availability.has(type)) return null
  const beforeConnect = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/.test(error.message ?? "")
  return { reason: type, safeRetry: preDispatch.has(type) || beforeConnect }
}
