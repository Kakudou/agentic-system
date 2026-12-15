// /quota-pause, /quota-resume and /quota-refresh in budget and legacy mode.
import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { modelKey, modelRef, settings } from "../src/config.js"
import { harness, limits, epoch, sol, terra, backupModel } from "./fixtures.js"

const plan = JSON.parse(await readFile(new URL("../examples/opencode-legacy.json", import.meta.url)))
const options = structuredClone(plan.plugins[0].options)
// Regression suite for the original two-tier policy, with the new optional daily cap disabled.
for (const budget of Object.values(options.budgets)) delete budget.windows.daily
const m = value => modelRef(value)
const p = id => m(plan.agents[id].model)
const f = id => m(options.agents[id].fallback)
const pauseKey = "quota-pause/" + encodeURIComponent("/shogi")
const claude = (s = 10, w = 20, at = epoch) => ({
  subscription_type: "max", rate_limits_available: true, rate_limits: {
    five_hour: { utilization: s, resets_at: new Date(at + 18000000).toISOString() },
    seven_day: { utilization: w, resets_at: new Date(at + 604800000).toISOString() },
    model_scoped: [],
  },
})
const until = async condition => { for (let i = 0; i < 200 && !condition(); i++) await new Promise(r => setImmediate(r)) }
const holds = h => [...h.stored].filter(([k]) => k.startsWith("quota-reset/"))
const copy = h => structuredClone([...h.stored].sort(([a], [b]) => a.localeCompare(b)))

function capture(h) {
  h.notices = []
  h.work = []
  h.ctx.rpc.register = async (schema, handlers) => {
    h.rpc.set(schema.id, handlers)
    return { events: { emit: async (name, data) => h.notices.push({ name, ...data }) } }
  }
  h.ctx.session.synthetic = async input => { h.work.push(input) }
  h.run = (name, sessionID) => h.commands.get(name).execute(sessionID === undefined ? {} : { sessionID, prompt: { text: "" } })
  h.said = () => h.notices.map(n => n.message)
}
async function setup(extra = {}) {
  const h = await harness({ ...options, ...extra })
  capture(h)
  await h.reload()
  h.claudeResult = claude()
  for (const id of Object.keys(plan.agents)) {
    h.agentModels.set(id, p(id))
    h.sessions.set(id, { agent: id, model: p(id) })
    h.catalog.push(p(id), f(id))
  }
  h.current = id => h.sessions.get(id).model
  h.dispatch = (id, kind = "primary", model = h.current(id)) =>
    h.hooks["session.experimental.model.resolve"]({ sessionID: id, model, kind })
  h.status = (sessionID, timeZone = "UTC") => h.rpc.get("quota-switch").status({ sessionID, timeZone })
  return h
}

test("reserveMinutes is accepted and ignored without validation", () => {
  for (const reserveMinutes of [15, 0, 999, "anything"]) {
    const config = settings({ ...options, reserveMinutes })
    assert.equal("reserveMs" in config, false)
    for (const budget of config.budgets.values()) assert.equal("hard" in budget, false)
  }
})

test("while paused every hook is a no-op: no reads, writes, switches, blocks or retry changes", async () => {
  const h = await setup({ backgroundRecovery: true })
  h.claudeResult = claude(90, 20)
  await h.prompt("fuhyo")
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  assert.equal(h.timers.size, 1)
  await h.run("quota-pause", "fuhyo")
  assert.match(h.said().at(-1), /^Routing paused · plugin limits bypassed/)
  assert.deepEqual(h.stored.get(pauseKey), { since: epoch, directory: "/shogi" })
  h.result = limits(99, 99)
  const reads = [h.reads, h.claudeReads], state = copy(h)
  await h.prompt("osho"); await h.tool("osho"); await h.prompt("fuhyo")
  await h.dispatch("osho")
  await h.dispatch("fuhyo", "primary", p("fuhyo"))
  await h.hooks["session.http.response"]({ sessionID: "osho", kind: "primary", model: p("osho"),
    response: new Response(null, { status: 429, headers: { "retry-after": "60" } }) })
  const event = { sessionID: "osho", agent: "osho", model: p("osho"), error: { type: "provider.rate-limit", status: 429 },
    attempt: 2, decision: { retry: true, delay: 2000 } }
  await h.hooks["session.retry"](event)
  assert.deepEqual(event.decision, { retry: true, delay: 2000 })
  const own = { ...event, error: { message: "[quota-switch] osho blocked." }, decision: { retry: true, delay: 1 } }
  await h.hooks["session.retry"](own)
  assert.deepEqual(own.decision, { retry: true, delay: 1 }, "even the plugin's own errors keep OpenCode's decision")
  h.tick(18000001); await h.runTimers()
  assert.deepEqual([h.reads, h.claudeReads], reads)
  assert.deepEqual(copy(h), state)
  assert.deepEqual([h.current("osho"), h.current("fuhyo")], [p("osho"), f("fuhyo")])
  assert.equal(h.probes.length, 0)
  assert.deepEqual(h.work, [])
})

test("status while paused shows the banner, selections and stored dated holds without reading or writing", async () => {
  const h = await setup()
  h.claudeResult = claude(90, 20)
  await h.prompt("fuhyo")
  await h.run("quota-pause", "fuhyo")
  const reads = [h.reads, h.claudeReads], state = copy(h)
  const report = await h.status("fuhyo", "Europe/Paris")
  for (const part of ["Routing paused", "Paused since 20 Nov 2026, 01:00:00", "Agent  fuhyo",
    "Selected  openai/gpt-6.2-astra#high", "Usage not measured while paused", "Automatic routing held until 20 Nov 2026, 06:00:00"]) {
    assert.ok(report.text.includes(part), part)
  }
  assert.doesNotMatch(report.text, /% used|Next request/)
  const overview = await h.status(undefined)
  assert.match(overview.text, /Routing paused/)
  assert.deepEqual([h.reads, h.claudeReads], reads)
  assert.deepEqual(copy(h), state)
})

test("the pause survives a restart, is hydrated before hooks run, and a repeated pause keeps its start", async () => {
  const h = await setup()
  await h.run("quota-pause", "osho")
  h.tick(5000)
  await h.reload()
  await h.run("quota-pause", "osho")
  assert.match(h.said().at(-1), /^Routing already paused since 2026-11-20T00:00:00\.000Z/)
  assert.equal(h.stored.get(pauseKey).since, epoch)
  h.result = limits(99, 99)
  await h.prompt("osho")
  await h.dispatch("osho")
  assert.deepEqual([h.reads, h.current("osho")], [0, p("osho")])
})

test("a failed save keeps the pause in memory; a failed read at setup starts unpaused and logs", async () => {
  const h = await setup()
  const set = h.ctx.storage.set, get = h.ctx.storage.get
  h.ctx.storage.set = async (key, value) => { if (key === pauseKey) throw new Error("disk full"); return set(key, value) }
  await h.run("quota-pause", "osho")
  assert.equal(h.said().at(-1), "Routing paused until restart; could not save")
  h.result = limits(99, 99)
  await h.prompt("osho")
  assert.deepEqual([h.reads, h.current("osho")], [0, p("osho")])
  h.ctx.storage.set = set
  h.stored.set(pauseKey, { since: epoch, directory: "/shogi" })
  h.ctx.storage.get = async key => { if (key === pauseKey) throw new Error("unreadable"); return get(key) }
  await h.reload()
  assert.ok(h.logs.some(line => /Could not read the saved pause state/.test(line)))
  await h.prompt("osho")
  assert.deepEqual(h.current("osho"), f("osho"))
})

test("an operation in flight when the pause starts discards its result", async () => {
  const h = await setup()
  const releases = []
  h.claudeReader = () => new Promise(resolve => releases.push(resolve))
  const prompt = h.prompt("fuhyo")
  const dispatch = h.dispatch("kakugyo")
  await until(() => releases.length === 1)
  await h.run("quota-pause", "fuhyo")
  releases[0](claude(95, 20))
  await prompt
  await dispatch
  assert.deepEqual([h.current("fuhyo"), h.current("kakugyo")], [p("fuhyo"), p("kakugyo")])
  assert.deepEqual(holds(h), [])
  assert.equal([...h.stored.keys()].some(k => k.startsWith("budget-session/")), false)
})

test("resume reads fresh quota, reconciles only the invoking session by selection, and keeps manual choices", async () => {
  const h = await setup()
  await h.prompt("fuhyo"); await h.prompt("kakugyo")
  await h.run("quota-resume", "fuhyo")
  assert.equal(h.said().at(-1), "Routing is not paused")
  await h.run("quota-pause", "fuhyo")
  const manual = m("custom/manual")
  h.sessions.get("kinsho").model = manual
  h.claudeResult = claude(90, 20)
  const reads = h.claudeReads
  await h.run("quota-resume", "fuhyo")
  assert.equal(h.claudeReads, reads + 1, "the cached reading from before the pause is not reused")
  assert.equal(h.said().at(-1), "Routing resumed · openai/gpt-6.2-astra#high")
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  assert.deepEqual(h.current("kakugyo"), p("kakugyo"), "other sessions reconcile at their next request")
  assert.equal(h.stored.has(pauseKey), false)
  await h.prompt("kakugyo")
  assert.deepEqual(h.current("kakugyo"), f("kakugyo"))
  await h.prompt("kinsho")
  await h.run("quota-refresh", "kinsho")
  assert.deepEqual(h.current("kinsho"), manual)
  assert.equal(h.probes.length, 0)
  assert.deepEqual(h.work, [])
})

test("a timer due while paused does nothing; resume re-arms it", async () => {
  const h = await setup({ backgroundRecovery: true })
  h.claudeResult = claude(90, 20)
  await h.prompt("fuhyo")
  await h.run("quota-pause")
  h.tick(18000001); h.claudeResult = claude(5, 20, h.at)
  await h.runTimers()
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  assert.equal(h.timers.size, 0)
  await h.run("quota-resume")
  assert.equal(h.notices.length, 0, "no session, no notice")
  assert.equal(h.timers.size, 1)
  h.tick(1); await h.runTimers()
  assert.deepEqual(h.current("fuhyo"), p("fuhyo"))
  assert.deepEqual(h.work, [])
})

test("refresh takes a forced reading in the same millisecond, clears a stale hold and returns the session to primary", async () => {
  const h = await setup()
  h.claudeResult = claude(90, 20)
  await h.prompt("fuhyo")
  assert.equal(holds(h).length, 1)
  h.claudeResult = claude(5, 20)
  const reads = [h.reads, h.claudeReads]
  await h.run("quota-refresh", "fuhyo")
  assert.deepEqual([h.reads, h.claudeReads], [reads[0] + 1, reads[1] + 1], "one forced reading per source")
  assert.deepEqual(holds(h), [])
  assert.deepEqual(h.current("fuhyo"), p("fuhyo"))
  assert.match(h.said().at(-1), /^Quota refreshed · claude-agent below cutoff · openai below cutoff · holds cleared 1 · claude-agent\/opus#high$/)
  const state = copy(h)
  await h.run("quota-refresh", "fuhyo")
  assert.deepEqual(copy(h), state, "a repeated refresh causes no extra state change")
  assert.equal(h.probes.length, 0)
})

test("refresh ignores a reading that was already in flight when the command was admitted", async () => {
  const h = await setup()
  const releases = []
  h.claudeReader = () => new Promise(resolve => releases.push(resolve))
  const prompt = h.prompt("fuhyo")
  await until(() => releases.length === 1)
  const refresh = h.run("quota-refresh", "fuhyo")
  await until(() => releases.length === 2)
  releases[1](claude(5, 20))
  await new Promise(r => setImmediate(r))
  releases[0](claude(95, 20))
  await Promise.all([prompt, refresh])
  assert.deepEqual(holds(h), [])
  assert.deepEqual(h.current("fuhyo"), p("fuhyo"))
  assert.match(h.said().at(-1), /claude-agent below cutoff/)
})

test("refresh rewrites a high hold with new dates and keeps a hold when the reading fails, without leaking the error", async () => {
  const h = await setup()
  h.claudeResult = claude(90, 20)
  await h.prompt("fuhyo")
  const [[key, before]] = holds(h)
  h.tick(60000); h.claudeResult = claude(95, 20, h.at)
  await h.run("quota-refresh", "fuhyo")
  assert.equal(h.stored.get(key).until, before.until + 60000)
  assert.match(h.said().at(-1), /claude-agent blocked · openai below cutoff · holds updated 1/)
  const kept = h.stored.get(key)
  h.claudeResult = new Error("secret transport detail")
  await h.run("quota-refresh", "fuhyo")
  assert.deepEqual(h.stored.get(key), kept)
  assert.match(h.said().at(-1), /claude-agent unavailable · openai below cutoff · holds kept \(reading unavailable\) 1/)
  assert.doesNotMatch(h.said().join("\n"), /secret transport detail/)
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
})

test("refresh clears only quota-classified, unchanged cooldowns whose rules are now low", async () => {
  const h = await setup()
  const outage = "budget-outage/" + modelKey(p("ginsho"))
  const quotaKey = "budget-outage/" + modelKey(p("kakugyo"))
  const ambiguous = "budget-outage/" + modelKey(p("osho"))
  const late = "budget-outage/" + modelKey(f("osho"))
  assert.deepEqual(await h.retry(p("kakugyo"), 429, true, "kakugyo"), { retry: true, delay: 0 })
  assert.equal(h.stored.get(quotaKey).quota, true)
  await h.hooks["session.http.response"]({ sessionID: "ginsho", kind: "primary", model: p("ginsho"),
    response: new Response(null, { status: 503, headers: { "retry-after": "300" } }) })
  assert.equal(h.stored.get(outage).quota, false)
  h.stored.set(ambiguous, { reason: "HTTP 429", until: epoch + 600000 })
  h.stored.set(late, { id: "first", reason: "HTTP 429", until: epoch + 600000, quota: true })
  // A new failure recorded after the evidence reading started must survive.
  h.claudeReader = async () => {
    h.stored.set(late, { id: "second", reason: "HTTP 429", until: epoch + 900000, quota: true })
    return claude()
  }
  await h.run("quota-refresh", "kakugyo")
  assert.equal(h.stored.has(quotaKey), false)
  assert.equal(h.stored.get(outage).reason, "HTTP 503")
  assert.equal(h.stored.get(ambiguous).reason, "HTTP 429")
  assert.equal(h.stored.get(late).id, "second")
  assert.deepEqual(h.current("kakugyo"), p("kakugyo"))
  assert.match(h.said().at(-1), /cooldowns cleared 1/)
  assert.equal(h.probes.length, 0)
})

test("a merged cooldown stays quota-classified only when every active failure was a quota failure", async () => {
  const h = await setup()
  const key = "budget-outage/" + modelKey(p("ginsho"))
  await h.hooks["session.http.response"]({ sessionID: "ginsho", kind: "primary", model: p("ginsho"),
    response: new Response(null, { status: 503 }) })
  await h.hooks["session.http.response"]({ sessionID: "ginsho", kind: "primary", model: p("ginsho"),
    response: new Response(null, { status: 429 }) })
  assert.equal(h.stored.get(key).quota, false)
  await h.run("quota-refresh")
  assert.ok(h.stored.has(key))
})

test("while paused refresh only observes: fresh reading, no writes, no switch", async () => {
  const h = await setup()
  h.claudeResult = claude(90, 20)
  await h.prompt("fuhyo")
  await h.run("quota-pause", "fuhyo")
  h.claudeResult = claude(5, 20)
  const reads = h.claudeReads, state = copy(h)
  await h.run("quota-refresh", "fuhyo")
  assert.equal(h.claudeReads, reads + 1)
  assert.equal(h.said().at(-1), "Observed only (routing paused) · claude-agent below cutoff · openai below cutoff")
  assert.deepEqual(copy(h), state)
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
})

test("commands work without a session or with a deleted one, skipping only the session reconcile and notice", async () => {
  const h = await setup()
  h.claudeResult = claude(90, 20)
  await h.prompt("fuhyo")
  h.claudeResult = claude(5, 20)
  await h.run("quota-refresh", "missing")
  assert.deepEqual(holds(h), [])
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  await h.run("quota-pause")
  assert.ok(h.stored.has(pauseKey))
  await h.run("quota-resume", "missing")
  assert.equal(h.stored.has(pauseKey), false)
  assert.deepEqual(h.notices, [])
})

test("the last control command wins and a pause discards an in-flight refresh", async () => {
  const h = await setup()
  await Promise.all([h.run("quota-pause", "osho"), h.run("quota-resume", "osho")])
  assert.equal(h.stored.has(pauseKey), false)
  const reads = h.reads
  h.tick(60001); await h.prompt("osho")
  assert.equal(h.reads, reads + 1, "routing is live again")
  await h.run("quota-pause", "osho")
  await Promise.all([h.run("quota-resume", "osho"), h.run("quota-pause", "osho")])
  assert.ok(h.stored.has(pauseKey))
  await h.run("quota-resume")
  h.tick(60001); h.claudeResult = claude(90, 20, h.at); h.result = limits(10, 20, h.at)
  await h.prompt("fuhyo")
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  const releases = []
  h.claudeReader = () => new Promise(resolve => releases.push(resolve))
  const refresh = h.run("quota-refresh", "fuhyo")
  await until(() => releases.length === 1)
  const before = h.notices.length
  await h.run("quota-pause", "fuhyo")
  releases[0](claude(5, 20))
  await refresh
  assert.equal(holds(h).length, 1, "the refresh result was discarded")
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  assert.deepEqual(h.said().slice(before), ["Routing paused · plugin limits bypassed until /quota-resume"])
})

async function legacy(agents, extra = {}) {
  const h = await harness({ agents, ...extra })
  capture(h)
  await h.reload()
  return h
}
const threshold = { fallback: modelKey(backupModel), threshold: { meter: "codex", switchAt: 80 } }

test("legacy and error-only routes register the same commands and honor the pause", async () => {
  for (const agents of [{ kinsho: threshold }, { kinsho: { fallback: modelKey(backupModel) } }]) {
    const h = await legacy(agents)
    assert.deepEqual([...h.commands.keys()].sort(), ["quota-pause", "quota-refresh", "quota-resume", "quota-switch"])
    await h.run("quota-pause", "s")
    h.result = limits(95, 0)
    await h.prompt(); await h.tool()
    assert.deepEqual(await h.retry(sol, 429, true), { retry: true, delay: 2000 })
    await h.hooks["session.http.response"]({ sessionID: "s", agent: "kinsho", model: sol, kind: "primary",
      response: new Response(null, { status: 503 }) })
    assert.deepEqual([h.reads, h.changes.length, h.probes.length], [0, 0, 0])
    assert.deepEqual([...h.stored.keys()], [pauseKey])
    assert.match((await h.rpc.get("quota-switch").status({})).text, /^Routing paused since/)
  }
})

test("a legacy timer due while paused does nothing and resume re-arms it", async () => {
  const h = await legacy({ kinsho: threshold }, { backgroundRecovery: true })
  h.result = limits(85, 0); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  await h.run("quota-pause")
  h.tick(18000000); await h.runTimers()
  assert.deepEqual([h.sessions.get("s").model, h.timers.size], [backupModel, 0])
  await h.run("quota-resume")
  assert.equal(h.timers.size, 1)
  h.tick(1); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, sol)
})

test("legacy refresh returns a session held only by quota now and keeps an untimed 429 that needs a healthcheck", async () => {
  const h = await legacy({ kinsho: threshold, keima: threshold }, { backgroundRecovery: true })
  h.agentModels.set("keima", terra)
  h.sessions.set("k", { agent: "keima", model: terra })
  h.result = limits(5, 0)
  await h.retry(terra, 429, true, "k")
  const outageKey = "cooldown/" + modelKey(terra)
  const outage = h.stored.get(outageKey)
  assert.deepEqual([outage.timed, outage.quota], [false, false])
  assert.deepEqual(h.sessions.get("k").model, backupModel)
  h.tick(1000); h.result = limits(85, 0); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.equal(h.stored.get("session/s").nextAt, epoch + 18000000)
  await h.run("quota-refresh", "k")
  assert.deepEqual(h.stored.get(outageKey), outage)
  assert.deepEqual(h.sessions.get("k").model, backupModel)
  await h.run("quota-refresh", "s")
  assert.match(h.said().at(-1), /codex blocked/)
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  h.result = limits(5, 0)
  await h.run("quota-refresh", "s")
  assert.deepEqual(h.sessions.get("s").model, sol, "returned before the journaled nextAt")
  assert.equal(h.stored.has("session/s"), false)
  assert.equal([...h.stored.keys()].some(k => k.startsWith("quota-reset/")), false)
  assert.match(h.said().at(-1), /^Quota refreshed · codex below cutoff · holds cleared 1 · openai\/gpt-6.2-sol#medium$/)
  assert.deepEqual(h.stored.get(outageKey), outage)
  assert.deepEqual(h.sessions.get("k").model, backupModel)
  assert.equal(h.probes.length, 0)
})

test("legacy refresh clears a timed quota cooldown once the meter is low", async () => {
  const h = await legacy({ kinsho: threshold })
  h.result = limits(10, 0); await h.prompt()
  h.tick(1001); h.result = limits(100, 0)
  await h.hooks["session.http.response"]({ sessionID: "s", agent: "kinsho", model: sol, kind: "primary",
    response: new Response(null, { status: 429, headers: { "retry-after": "60" } }) })
  const key = "cooldown/" + modelKey(sol)
  assert.deepEqual([h.stored.get(key).timed, h.stored.get(key).quota], [true, true])
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  h.result = limits(5, 0)
  await h.run("quota-refresh", "s")
  assert.equal(h.stored.has(key), false)
  assert.deepEqual(h.sessions.get("s").model, sol)
  assert.match(h.said().at(-1), /cooldowns cleared 1/)
  assert.equal(h.probes.length, 0)
})
