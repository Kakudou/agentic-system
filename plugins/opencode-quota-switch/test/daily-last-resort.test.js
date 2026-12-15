import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { modelKey, modelRef, settings } from "../src/config.js"
import { dailyUsage, dayStart } from "../src/daily-quota.js"
import { harness, epoch, limits } from "./fixtures.js"

const preset = JSON.parse(await readFile(new URL("../examples/opencode-legacy.json", import.meta.url)))
const options = preset.plugins[0].options
const local = modelRef("local/my-llm#fast")
const primary = modelRef(preset.agents.osho.model)
const secondary = modelRef(options.agents.osho.fallback)
const day = 86400000
const reset = epoch + 7 * day

function codex(h, weekly, short = 10, weeklyReset = reset) {
  h.result = limits(short, weekly, h.at)
  h.result.rateLimits.secondary.resetsAt = weeklyReset / 1000
}
function claude(h, weekly, short = 10, weeklyReset = reset, scoped = []) {
  h.claudeResult = { rate_limits_available: true, rate_limits: {
    five_hour: { utilization: short, resets_at: new Date(h.at + 18000000).toISOString() },
    seven_day: { utilization: weekly, resets_at: new Date(weeklyReset).toISOString() },
    model_scoped: scoped,
  } }
}

async function setup(extra = {}) {
  const h = await harness({ ...options, pollSeconds: 1, recheckSeconds: 1,
    lastResort: "local/my-llm#fast", ...extra })
  for (const [id, agent] of Object.entries(preset.agents)) {
    const model = modelRef(agent.model)
    h.agentModels.set(id, model)
    h.sessions.set(id, { agent: id, model })
    h.catalog.push(model, modelRef(options.agents[id].fallback))
  }
  h.catalog.push({ ...local, variants: ["fast"] })
  h.current = (id = "osho") => h.sessions.get(id).model
  h.dispatch = (model = h.current(), kind = "primary", id = "osho") =>
    h.hooks["session.experimental.model.resolve"]({ sessionID: id, model, kind })
  h.status = (id = "osho") => h.rpc.get("quota-switch").status({ sessionID: id, timeZone: "UTC" })
  h.command = (name, id = "osho") => h.commands.get(name).execute({ sessionID: id, prompt: { text: "" } })
  codex(h, 35)
  claude(h, 10)
  return h
}

test("the enhanced preset enables 20% daily caps without guessing a local provider", () => {
  const config = settings(options)
  assert.equal(config.budgets.get("openai").normal.dailyAt, 20)
  assert.equal(config.budgets.get("claude-agent").normal.dailyAt, 20)
  assert.equal(config.agents.get("osho").lastResort, null)
  for (const bad of [0, 101, "20", NaN, undefined]) {
    const budgets = structuredClone(options.budgets)
    budgets.openai.windows.daily.switchAt = bad
    assert.throws(() => settings({ ...options, budgets }), /daily/i)
  }
  const budgets = structuredClone(options.budgets)
  budgets.openai.windows.weekly = null
  assert.throws(() => settings({ ...options, budgets }), /weekly/)
  assert.throws(() => settings({ ...options, lastResort: "openai/another-model" }), /outside/)
  assert.throws(() => settings({ ...options, lastResort: "invalid" }), /provider\/model/)
  assert.throws(() => settings({ agents: { a: { fallback: "cloud/b", lastResort: "local/c" } } }), /requires provider budgets/)
})

test("daily consumption is based on deltas, shared across agents, inclusive, and persisted", async () => {
  const h = await setup()
  await h.prompt("osho")
  assert.deepEqual(h.current(), primary)
  h.tick(); codex(h, 54.9)
  await Promise.all([h.prompt("osho"), h.prompt("kyosha"), h.prompt("hisha")])
  assert.deepEqual(h.current(), primary)
  const ledgers = () => [...h.stored].filter(([key]) => key.startsWith("quota-daily/"))
  assert.equal(ledgers().length, 1)
  assert.equal(ledgers()[0][1].used, 19.9)
  h.tick(); codex(h, 55)
  await Promise.all([h.prompt("osho"), h.prompt("kyosha"), h.prompt("hisha")])
  assert.deepEqual(h.current(), secondary)
  assert.equal(ledgers().find(([key]) => key.includes("codex"))[1].used, 20)
  assert.match((await h.status()).text, /Daily \(weekly quota\)  20% of weekly quota used today · 0% available today/)
  assert.match((await h.status()).text, /daily 20% used \(switch at 20%\)/)
  h.tick(); await h.reload()
  await h.prompt("osho")
  assert.deepEqual(h.current(), secondary)
  assert.equal(ledgers().find(([key]) => key.includes("codex"))[1].used, 20)
  h.dispose()
})

test("both subscriptions at daily cap select the last resort; midnight restores primary passively", async () => {
  const h = await setup({backgroundRecovery: true})
  await h.prompt("osho")
  await h.prompt("kinsho") // Establish the other subscription's baseline.
  h.tick(); codex(h, 55); claude(h, 30)
  await h.prompt("osho")
  assert.deepEqual(h.current(), local)
  await h.dispatch()
  const report = await h.status()
  assert.match(report.text, /Next request  last resort \(unmetered\) · local\/my-llm#fast/)
  assert.match(report.text, /Primary blocked/)
  assert.match(report.text, /Fallback blocked/)
  assert.equal(h.stored.get("budget-wake/osho").due, epoch + day)
  h.tick(100); await h.reload()
  await h.prompt("osho")
  assert.deepEqual(h.current(), local)
  h.at = epoch + day
  codex(h, 55); claude(h, 30)
  await h.runTimers()
  assert.deepEqual(h.current(), primary)
  assert.equal(h.stored.has("budget-wake/osho"), false)
  assert.equal(h.probes.length, 0)
  await h.dispatch()
  assert.match((await h.status()).text, /0% of weekly quota used today · 20% available today/)
  h.dispose()
})

test("last resort is used for 5h/weekly holds and unknown meters even without daily limits", async () => {
  const budgets = structuredClone(options.budgets)
  for (const budget of Object.values(budgets)) delete budget.windows.daily
  const h = await setup({budgets})
  codex(h, 90); claude(h, 20, 85)
  await h.prompt("osho")
  assert.deepEqual(h.current(), local)
  await h.dispatch()
  assert.equal(h.reads, 1)
  assert.equal(h.claudeReads, 1)
  const reads = [h.reads, h.claudeReads]
  await h.dispatch()
  assert.deepEqual([h.reads,h.claudeReads], reads)
  h.dispose()
  const missing = await setup({budgets})
  missing.result = new Error("offline")
  missing.claudeResult = new Error("offline")
  await missing.prompt("osho")
  assert.deepEqual(missing.current(), local)
  missing.dispose()
})

test("last-resort recovery prefers the secondary first if its hold expires before the primary", async () => {
  const h = await setup({backgroundRecovery:true})
  codex(h, 90); claude(h, 10, 85)
  const earliest = h.at + 18000000
  await h.prompt("osho")
  assert.deepEqual(h.current(), local)
  assert.equal(h.stored.get("budget-wake/osho").due, earliest)
  h.at = earliest; claude(h, 10)
  await h.runTimers()
  assert.deepEqual(h.current(), secondary)
  assert.equal(h.stored.get("budget-wake/osho").due, reset)
  h.dispose()
})

test("last resort supports agent overrides, opt-outs, unavailable variants and manual selections", async () => {
  const override = modelRef("another/my-llm")
  const h = await setup({ agents: { ...options.agents,
    kinsho: {...options.agents.kinsho, lastResort: "another/my-llm"},
    fuhyo: {...options.agents.fuhyo, lastResort: null},
  } })
  h.catalog.push(override)
  codex(h, 90); claude(h, 90)
  await h.prompt("kinsho"); assert.deepEqual(h.current("kinsho"), override)
  await h.prompt("fuhyo"); await assert.rejects(h.dispatch(h.current("fuhyo"), "primary", "fuhyo"), /blocked/)
  h.catalog.find(m => modelKey(m) === modelKey(local)).variants = ["slow"]
  await h.prompt("osho"); await assert.rejects(h.dispatch(), /effort fast unavailable/)
  assert.match((await h.status()).text, /Last resort blocked/)
  h.select(modelRef("fixture/standby"), "osho")
  await h.prompt("osho")
  assert.equal(modelKey(h.current()), "fixture/standby")
  await h.dispatch()
  h.dispose()
})

test("late cross-provider change blocks stale dispatch, then dispatches the last resort", async () => {
  const h = await setup()
  await h.prompt("osho")
  h.tick(); codex(h, 90); claude(h, 90)
  await assert.rejects(h.dispatch(primary), /Quota changed before dispatch. Selected local\/my-llm/)
  assert.deepEqual(h.current(), local)
  await h.dispatch()
  h.dispose()
})

test("last resort also handles retryable failures and avoids spinning on an unavailable last resort", async () => {
  const h = await setup()
  await h.prompt("osho")
  assert.deepEqual(await h.retry(primary, 429, true, "osho"), {retry:true,delay:0})
  assert.deepEqual(h.current(), secondary)
  assert.deepEqual(await h.retry(secondary, 429, true, "osho"), {retry:true,delay:0})
  assert.deepEqual(h.current(), local)
  assert.deepEqual(await h.retry(local, 429, true, "osho"), {retry:false})
  await assert.rejects(h.dispatch(), /blocked.*local\/my-llm/)
  assert.ok(h.stored.has("budget-outage/local/my-llm"))
  h.dispose()
})

test("refresh cannot erase same-day spend; status and paused refresh stay read-only", async () => {
  const h = await setup()
  await h.prompt("osho")
  h.tick(); codex(h, 55)
  const stored = structuredClone([...h.stored])
  const report = await h.status()
  assert.match(report.text, /20% of weekly quota used today/)
  assert.deepEqual([...h.stored], stored)
  await h.prompt("osho")
  assert.deepEqual(h.current(), secondary)
  h.tick(); codex(h, 10) // External downward correction is not a refund.
  await h.command("quota-refresh")
  assert.deepEqual(h.current(), secondary)
  assert.match((await h.status()).text, /20% of weekly quota used today/)
  await h.command("quota-pause")
  const paused = structuredClone([...h.stored])
  const reads = h.reads + h.claudeReads
  await h.prompt("osho"); await h.dispatch()
  assert.equal(h.reads + h.claudeReads, reads)
  await h.command("quota-refresh")
  assert.deepEqual([...h.stored], paused)
  await h.command("quota-resume")
  assert.deepEqual(h.current(), secondary)
  h.dispose()
})

test("a weekly reset within one day preserves the prior day's ongoing daily spend", async () => {
  const h = await setup()
  const weeklyReset = epoch + 60000
  codex(h, 65, 10, weeklyReset)
  await h.prompt("osho")
  h.tick(); codex(h, 75, 10, weeklyReset)
  await h.prompt("osho")
  h.at = weeklyReset; codex(h, 10, 10, weeklyReset + 7 * day)
  await h.prompt("osho")
  assert.deepEqual(h.current(), secondary)
  assert.match((await h.status()).text, /20% of weekly quota used today/)
  h.dispose()
})

test("weekly model bucket and family usage also receive separate daily counters", async () => {
  const h = await setup()
  const scoped = used => [{ display_name: "Opus", utilization: used, resets_at: new Date(reset).toISOString() }]
  claude(h, 10, 10, reset, scoped(20))
  await h.prompt("fuhyo")
  h.tick(); claude(h, 11, 10, reset, scoped(40))
  await h.prompt("fuhyo")
  assert.equal(h.current("fuhyo").providerID, "openai")
  await h.prompt("kinsho")
  assert.equal(h.current("kinsho").providerID, "claude-agent")
  const bucket = used => ({ limitId: primary.id, secondary: {
    usedPercent: used, windowDurationMins: 10080, resetsAt: reset / 1000,
  } })
  h.tick(); codex(h, 35); h.result.rateLimitsByLimitId = { [primary.id]: bucket(25) }
  await h.prompt("osho")
  h.tick(); codex(h, 40); h.result.rateLimitsByLimitId = { [primary.id]: bucket(45) }
  await h.prompt("osho")
  assert.deepEqual(h.current(), secondary)
  assert.match((await h.status()).text, /gpt-6.2-sol Daily \(weekly quota\)  20%/)
  h.dispose()
})

test("daily usage is monotonic within a day and never reuses a stale sample from yesterday", () => {
  let prev = dailyUsage(null, {used:35,resetAt:reset}, epoch)
  prev = dailyUsage(prev, {used:55,resetAt:reset}, epoch + 10)
  assert.equal(prev.used, 20)
  assert.equal(dailyUsage(prev, {used:10,resetAt:reset}, epoch + 5), prev)
  prev = dailyUsage(prev, {used:50,resetAt:reset}, epoch + 20)
  assert.equal(prev.used, 20)
  prev = dailyUsage(prev, {used:50,resetAt:reset}, epoch + day)
  assert.equal(prev.used, 0)
  assert.equal(prev.day, dayStart(epoch + day))
})

test("the daily counter survives a cap change and does not replace longer weekly holds", async () => {
  const h = await setup()
  await h.prompt("osho")
  h.tick(); codex(h, 55)
  await h.prompt("osho")
  assert.deepEqual(h.current(), secondary)
  const budgets = structuredClone(options.budgets)
  budgets.openai.windows.daily.switchAt = 30
  h.ctx.options = { ...h.ctx.options, budgets }
  await h.reload()
  await h.prompt("osho")
  assert.deepEqual(h.current(), primary)
  assert.match((await h.status()).text, /20% of weekly quota used today · 10% available today/)
  h.tick(); codex(h, 90)
  await h.prompt("osho")
  assert.deepEqual(h.current(), secondary)
  h.at = epoch + day; codex(h, 90); claude(h, 10)
  await h.prompt("osho")
  assert.deepEqual(h.current(), secondary, "the midnight reset must not release a weekly hold")
  h.dispose()
})

test("a fresh measurement is required at midnight even when yesterday's sample is still cached", async () => {
  const h = await setup({pollSeconds:3600})
  h.at = epoch + day - 100
  codex(h, 35)
  await h.prompt("osho")
  assert.equal(h.reads, 1)
  h.at = epoch + day
  codex(h, 36)
  await h.prompt("osho")
  assert.equal(h.reads, 2)
  assert.match((await h.status()).text, /1% of weekly quota used today/)
  h.dispose()
})

test("both subscriptions with missing weekly readings are not eligible for a daily route", async () => {
  const h = await setup()
  h.result.rateLimits.secondary = null
  h.claudeResult.rate_limits.seven_day = null
  await h.prompt("osho")
  assert.deepEqual(h.current(), local)
  const report = await h.status()
  assert.match(report.text, /Daily \(weekly quota\)  Usage unknown/)
  assert.match(report.text, /Missing current weekly and daily quota/)
  h.dispose()
})
