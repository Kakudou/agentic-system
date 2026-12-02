import test from "node:test"
import assert from "node:assert/strict"
import { harness, limits, sol, terra, backupModel, epoch } from "./fixtures.js"
import { modelKey } from "../src/config.js"

const cutoff = { meter: "codex", switchAt: 80 }
const rule = { fallback: backupModel, threshold: cutoff }
const options = { agents: { kinsho: rule, keima: rule }, recheckSeconds: 60, backgroundRecovery: true }
const short = 9000, week = 45000
function reading(usedShort, usedWeek, shortDate = epoch + short, weekDate = epoch + week) {
  const r = limits(usedShort, usedWeek)
  r.rateLimits.primary.resetsAt = shortDate === null ? null : shortDate / 1000
  r.rateLimits.secondary.resetsAt = weekDate === null ? null : weekDate / 1000
  return r
}
const row = (h, id = "s") => h.stored.get("session/" + id)
const model = (h, id = "s") => h.sessions.get(id).model
async function http(h, status, retryAfter, id = "s") {
  const headers = retryAfter === undefined ? {} : { "retry-after": String(retryAfter) }
  await h.hooks["session.http.response"]({ sessionID: id, agent: h.sessions.get(id).agent, model: sol,
    kind: "primary", response: new Response(null, { status, headers }) })
}

for (const example of [
  { name: "only five-hour", usage: [80, 79], held: { fiveHour: epoch + short }, delay: short },
  { name: "only weekly", usage: [25, 100], held: { weekly: epoch + week }, delay: week },
  { name: "both", usage: [87, 86], held: { fiveHour: epoch + short, weekly: epoch + week }, delay: week },
  { name: "both, with the weekly reset sooner", usage: [81, 90], dates: [epoch + week, epoch + short],
    held: { fiveHour: epoch + week, weekly: epoch + short }, delay: week },
]) {
  test(example.name + " windows hold until the last blocking deadline, with no inference or metering while held", async () => {
    const h = await harness(options)
    h.result = reading(...example.usage, ...(example.dates ?? []))
    if (example.usage[1] === 100) h.result.rateLimits.rateLimitReachedType = "rate_limit_reached"
    await h.prompt()
    assert.deepEqual(model(h), backupModel)
    const saved = row(h)
    assert.equal(saved.nextAt, epoch + example.delay)
    assert.deepEqual(saved.quotaHold.windows, example.held)
    assert.equal(saved.quotaHold.clockSafe, true)
    assert.deepEqual(h.stored.get(saved.quotaHold.key), saved.quotaHold)
    h.result = new Error("meter offline")
    h.tick(example.delay - 1); await h.runTimers(); await h.tool()
    assert.deepEqual(model(h), backupModel)
    assert.equal(h.reads, 1)
    h.tick(1); await h.runTimers()
    assert.deepEqual(model(h), sol)
    assert.equal(h.reads, 1)
    assert.equal(h.probes.length, 0)
    assert.equal(h.timers.size, 0)
    h.dispose()
  })
}

test("a new agent and a restarted server reuse the account hold and restore the original model and effort for each session", async () => {
  const h = await harness(options)
  h.result = reading(13, 81)
  await h.prompt()
  await h.reload()
  h.agentModels.set("keima", terra)
  h.sessions.set("new", { model: terra, agent: "keima" })
  h.result = new Error("meter unavailable")
  h.tick(5000)
  await h.prompt("new")
  assert.equal(h.reads, 1)
  assert.deepEqual(model(h, "new"), backupModel)
  h.dispose()
  h.tick(week)
  await h.reload()
  h.tick(1); await h.runTimers()
  assert.deepEqual([model(h), model(h, "new")], [sol, terra])
  assert.equal(h.reads, 1)
  assert.equal(h.probes.length, 0)
})

test("active work refreshes the two windows at the deadline and catches quota used by another client", async () => {
  const h = await harness({ ...options, backgroundRecovery: false, pollSeconds: 3600 })
  h.result = reading(84, 72); await h.prompt()
  h.tick(short)
  h.result = reading(0, 82, epoch + 100000)
  await h.prompt()
  assert.deepEqual(model(h), backupModel)
  assert.equal(row(h).nextAt, epoch + week)
  assert.deepEqual(row(h).quotaHold.windows, { weekly: epoch + week })
  h.tick(week - short)
  h.result = reading(79, 0, epoch + 100000, epoch + 200000)
  await h.prompt()
  assert.deepEqual(model(h), sol, "79% used is eligible without a separate resume threshold")
  assert.equal(h.reads, 3)
  assert.equal(h.probes.length, 0)
})

test("the first real prompt after a timer restored the primary catches a newly blocked window", async () => {
  const h = await harness(options)
  h.result = reading(80, 20); await h.prompt()
  h.tick(short); await h.runTimers()
  assert.deepEqual(model(h), sol)
  h.result = reading(12, 85, epoch + 200000)
  await h.prompt()
  assert.deepEqual(model(h), backupModel)
  assert.equal(row(h).nextAt, epoch + week)
  assert.equal(h.reads, 2)
  assert.equal(h.probes.length, 0)
})

test("missing or ambiguous reset data rechecks only the quota meter", async () => {
  for (const problem of ["undated", "missing sibling", "mixed dates", "account-only", "spend and dated"]) {
    const h = await harness({ ...options, recheckSeconds: 2 })
    h.result = problem === "undated" ? reading(86, 7, null)
      : problem === "mixed dates" ? reading(80, 90, epoch + short, null)
      : problem === "account-only" ? reading(0, 0) : reading(80, 4)
    if (problem === "missing sibling") h.result.rateLimits.secondary = null
    if (problem === "account-only" || problem === "spend and dated") h.result.rateLimits.spendControlReached = true
    await h.prompt()
    const saved = row(h)
    assert.equal(saved.quotaHold.clockSafe, false)
    const wait = ["undated", "account-only"].includes(problem) ? 2000 : short
    assert.equal(saved.nextAt, epoch + wait)
    h.tick(wait)
    h.result = new Error("unavailable"); await h.runTimers()
    assert.deepEqual(model(h), backupModel)
    h.tick(2000); h.result = reading(79, 75, h.at + short, h.at + week); await h.runTimers()
    assert.deepEqual(model(h), sol)
    assert.equal(h.reads, 3)
    assert.equal(h.probes.length, 0)
    h.dispose()
  }
})

test("a metered 429 respects the window and a longer Retry-After without an inference probe", async () => {
  for (const retryAfter of [undefined, 2, 21]) {
    const h = await harness(options)
    h.result = reading(0, 0); await h.prompt()
    h.tick(2); h.result = reading(100, 3)
    await http(h, 429, retryAfter)
    assert.deepEqual(await h.retry(sol, 429, false), { retry: true, delay: 0 })
    const due = Math.max(epoch + short, h.at + (retryAfter ?? 0) * 1000)
    assert.equal(row(h).nextAt, due)
    const reads = h.reads
    h.tick(due - h.at - 1); await h.runTimers()
    assert.deepEqual(model(h), backupModel)
    h.tick(1); await h.runTimers()
    assert.deepEqual(model(h), sol)
    assert.equal(h.probes.length, 0)
    assert.equal(h.reads, reads)
    h.dispose()
  }
})

test("an independent service outage during a quota hold still needs a successful healthcheck", async () => {
  const h = await harness({ ...options, recheckSeconds: 2 })
  h.result = reading(10, 85); await h.prompt()
  await http(h, 503)
  await http(h, 429, 2)
  h.probe = () => { throw new Error("service unavailable") }
  h.tick(4000); await h.runTimers()
  assert.deepEqual(model(h), backupModel)
  assert.equal(h.probes.length, 0)
  h.tick(week - 4000)
  h.result = reading(0, 0, h.at + short, h.at + week)
  await h.runTimers()
  assert.deepEqual(model(h), backupModel)
  assert.equal(h.probes.length, 1)
  h.tick(2000); h.probe = () => ({ text: "OK" }); await h.runTimers()
  assert.deepEqual(model(h), sol)
  assert.equal(h.probes.length, 2)
})

test("a burst 429 below the quota threshold uses normal provider recovery", async () => {
  const h = await harness({ ...options, recheckSeconds: 1 })
  h.result = reading(5, 9); await http(h, 429)
  assert.equal(row(h).quotaHold, undefined)
  h.tick(1000); await h.runTimers()
  assert.deepEqual(model(h), sol)
  assert.equal(h.probes.length, 1)
})

test("other meter buckets, disabled windows and different agent thresholds have independent holds", async () => {
  const custom = { ...cutoff, switchAt: 95 }
  const h = await harness({ agents: { kinsho: rule, keima: { ...rule, threshold: custom },
    single: { ...rule, threshold: { ...cutoff, windows: { weekly: null } } },
    alternate: { ...rule, threshold: { ...cutoff, meter: "other" } } },
    meters: { other: { type: "codex", bucket: "separate" } } })
  h.result = reading(33, 85)
  h.result.rateLimitsByLimitId = { separate: { ...reading(8, 10).rateLimits, limitId: "separate" } }
  await h.prompt()
  for (const id of ["keima", "single", "alternate"]) {
    h.agentModels.set(id, sol)
    h.sessions.set(id, { agent: id, model: sol })
    await h.prompt(id)
    assert.deepEqual(model(h, id), sol)
  }
  assert.equal(h.reads, 1)
})

test("manual model selection during a timed quota hold releases ownership and never gets overwritten", async () => {
  const h = await harness(options)
  h.result = reading(85, 5); await h.prompt()
  h.select(terra)
  h.tick(short); await h.runTimers()
  assert.deepEqual(model(h), terra)
  assert.equal(row(h), undefined)
  assert.equal(h.reads, 1)
})

test("active work at a trusted deadline respects onUnknown and an unavailable quota meter", async () => {
  for (const onUnknown of ["keep", "fallback"]) {
    const h = await harness({ agents: { kinsho: { ...rule, onUnknown } } })
    h.result = reading(86, 0); await h.prompt()
    h.tick(short); h.result = new Error("offline"); await h.tool()
    assert.deepEqual(model(h), onUnknown === "keep" ? sol : backupModel)
    assert.equal(h.probes.length, 0)
  }
})

test("an old 0.2 fallback journal can recover with the reset preset", async () => {
  const h = await harness(options)
  h.select(backupModel)
  h.stored.set("session/s", { agent: "kinsho", original: sol, configured: sol, fallback: backupModel,
    directory: "/shogi", nextAt: epoch + 1000, reason: "weekly 90% used (switch at 80%)", redirected: false })
  await h.reload()
  h.tick(1000)
  h.result = reading(77, 0)
  await h.runTimers()
  assert.deepEqual(model(h), sol)
  assert.equal(h.probes.length, 0)
  assert.equal(h.stored.has("cooldown/" + modelKey(sol)), false)
})

test("a separate weekly cutoff can use all weekly allowance while keeping the five-hour reserve", async () => {
  const h = await harness({ agents: { kinsho: { ...rule, threshold: { ...cutoff, windows: { weekly: { switchAt: 100 } } } } } })
  h.result = reading(79, 99); await h.prompt()
  assert.deepEqual(model(h), sol)
  h.tick(1001); h.result = reading(80, 99); await h.prompt()
  assert.deepEqual(row(h).quotaHold.windows, { fiveHour: epoch + short })
  h.tick(short)
  h.result = reading(0, 100, h.at + short)
  await h.prompt()
  assert.deepEqual(row(h).quotaHold.windows, { weekly: epoch + week })
  assert.equal(h.probes.length, 0)
})
