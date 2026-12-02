import test from "node:test"
import assert from "node:assert/strict"
import { modelRef, settings } from "../src/config.js"
import { assess, readBucket } from "../src/quota.js"
import { limits, epoch } from "./fixtures.js"

function rules(windows) {
  return settings({ agents: { check: { fallback: "backup/b", threshold: { meter: "codex", resumeAt: 70, windows } } } })
    .agents.get("check").threshold.rules
}
const defaults = rules()
const state = (body, windows = defaults, id = "codex") => assess(readBucket(body, id, epoch), windows).state

test("80 and 70 are inclusive; the interval between them retains the current route", () => {
  assert.equal(state(limits(79, 10)), "band")
  assert.equal(state(limits(80, 10)), "high")
  assert.equal(state(limits(10, 80)), "high")
  assert.equal(state(limits(70, 70)), "low")
  assert.equal(state(limits(5, 70.1)), "band")
})

test("weekly-only, swapped and partial reports are classified by duration", () => {
  const record = limits(10, 81)
  record.rateLimits.primary = record.rateLimits.secondary
  record.rateLimits.secondary = null
  assert.equal(state(record), "high")
  record.rateLimits.primary.usedPercent = 10
  assert.equal(state(record), "unknown")
  assert.equal(state(record, rules({ fiveHour: null })), "low")
  const swapped = limits(8, 84)
  const first = swapped.rateLimits.primary
  swapped.rateLimits.primary = swapped.rateLimits.secondary
  swapped.rateLimits.secondary = first
  assert.equal(state(swapped), "high")
})

test("expiry, malformed readings and unrecognized durations cannot release a fallback", () => {
  for (const value of [null, "0", -1, NaN, Infinity]) assert.equal(state(limits(value, 0)), "unknown")
  const record = limits(0, 0)
  record.rateLimits.primary.resetsAt = epoch / 1000
  assert.equal(state(record), "unknown")
  record.rateLimits.primary.resetsAt = null
  assert.equal(state(record), "low")
  record.rateLimits.primary.windowDurationMins = 60
  assert.equal(state(record), "unknown")
  assert.equal(state({}), "unknown")
})

test("account-level exhaustion wins, and named quota buckets are isolated", () => {
  const main = limits(10, 20)
  main.rateLimitsByLimitId = { special: { ...main.rateLimits, limitId: "special", spendControlReached: true } }
  assert.equal(state(main), "low")
  assert.equal(state(main, defaults, "special"), "high")
  assert.equal(state(main, defaults, "absent"), "unknown")
  main.rateLimits.rateLimitReachedType = "rate_limit_reached"
  assert.equal(state(main), "high")
  main.rateLimitsByLimitId.codex = { ...limits(15, 0).rateLimits, limitId: "codex" }
  assert.equal(state(main), "low")
})

test("custom thresholds and fallback IDs are validated before any hooks are registered", () => {
  const windows = rules({ fiveHour: { switchAt: 85, resumeAt: 60 }, weekly: null })
  assert.equal(state(limits(84, 99), windows), "band")
  assert.equal(state(limits(85, 0), windows), "high")
  assert.deepEqual(modelRef("acme/org/model"), { providerID: "acme", id: "org/model" })
  for (const options of [
    { agents: { a: { fallback: "backup/b", threshold: { meter: "codex", windows: { fiveHour: null, weekly: null } } } } },
    { agents: { a: { fallback: "backup/b", threshold: { meter: "codex", resumeAt: 80 } } } },
    { fallback: "openai/gpt-6.1-terra" }, { fallback: "unqualified" }, { pollSeconds: 0 },
    { agents: { a: { fallback: "backup/b", onUnknown: "guess" } } }, { primaryModels: {} }, { primaryModels: { "test/a": "" } },
  ]) assert.throws(() => settings(options))
})
