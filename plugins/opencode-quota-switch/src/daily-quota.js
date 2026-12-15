// Subscription meters expose cumulative weekly usage, not per-request costs.
// Keep a small durable ledger of observed positive deltas, independently of cutoff policy.
const dayMs = 86400000
export const dayStart = at => Math.floor(at / dayMs) * dayMs

export function dailyUsage(previous, weekly, at) {
  const day = dayStart(at)
  if (!weekly) return null
  if (previous?.at > at) {
    // An older asynchronous sample must not roll the ledger back.
    return previous.day === day ? previous : null
  }
  let used = previous?.day === day ? previous.used : 0
  if (previous) {
    // Weekly reset during a day: preserve the old day's spend and add usage of the new week.
    const reset = Number.isFinite(previous.weeklyResetAt) && previous.weeklyResetAt <= at
      && (weekly.resetAt === null || weekly.resetAt > previous.weeklyResetAt)
    used += reset ? weekly.used : Math.max(0, weekly.used - previous.weeklyUsed)
  }
  return { day, at, used: Math.min(100, Number(used.toFixed(6))),
    weeklyUsed: weekly.used, weeklyResetAt: weekly.resetAt }
}
