// Scheduling policy is entirely derived from the provider's cumulative quota window.
// UTC calendar days are deliberate; no clock-local DST or per-day spend ledger.
export const dayMs = 86400000
export const dayStart = at => Math.floor(at / dayMs) * dayMs
const dayOf = at => new Date(at).getUTCDay() || 7
const precision = n => Number(n.toFixed(9))
export const pct = n => Number(n.toFixed(3)) + "%"
export const money = n => "$" + n.toFixed(2)
export const signed = n => (n > 0 ? "+" : n < 0 ? "-" : "") + pct(Math.abs(n))

export function nextMonth(at) {
  const d = new Date(at)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
}

export function previousMonth(at) {
  const d = new Date(at)
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)).getUTCDate()
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, Math.min(last, d.getUTCDate()),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}

function period(name, resetAt, at, used) {
  if (Number.isFinite(resetAt) && resetAt > at) {
    const start = name === "monthly" ? previousMonth(resetAt) : resetAt - 7 * dayMs
    if (start > at) return null // Bad/far-future reset; do not mint an allowance.
    return { start, end: resetAt }
  }
  // An idle rolling window may not yet have a reset. Its first day can be admitted
  // if the provider explicitly reports zero usage. Never guess a non-zero window's age.
  if (name === "weekly" && resetAt == null && used === 0) return { start: dayStart(at), end: dayStart(at) + 7 * dayMs, idle: true }
  return null
}

export function accrue({ name, window, cutoff, daily, at, adjustment = 0 }) {
  if (!window || !Number.isFinite(window.used)) return null
  const p = period(name, window.resetAt, at, window.used)
  if (!p) return null
  const first = dayStart(p.start)
  // A seven-day rolling cycle has precisely seven UTC day slots. First partial
  // day receives an allocation, last partial day can spend the remaining allowance.
  const finalExclusive = dayStart(p.end)
  const today = dayStart(at)
  const days = []
  for (let d = first; d < finalExclusive; d += dayMs) if (daily.workingDays.includes(dayOf(d))) days.push(d)
  if (!days.length) return null
  const elapsed = days.filter(d => d <= today).length
  const allocation = daily.switchAt === "auto" ? cutoff / days.length : daily.switchAt
  const prior = Math.min(cutoff, allocation * days.filter(d => d < today).length)
  const currentAllocation = Math.min(cutoff, allocation * elapsed) - prior
  const nominal = Math.min(cutoff, prior + currentAllocation)
  const effective = Math.min(cutoff, Math.max(0, nominal + adjustment))
  const available = Math.max(0, effective - window.used)
  const next = Math.min(p.end, ...(days.filter(d => d > today)))
  // A negative adjustment expires at UTC midnight even if the next day is a weekend.
  const nextAt = adjustment ? Math.min(next, today + dayMs) : next
  const normalize = values => Object.fromEntries(Object.entries(values).map(([k,v]) => [k, typeof v === "number" ? precision(v) : v]))
  return normalize({ cutoff, allocation, currentAllocation, prior, nominal, adjustment, effective,
    available, consumed: window.used, elapsed, totalDays: days.length, nextAt, resetAt: window.resetAt,
    day: today, adjustmentExpiresAt: today + dayMs })
}
