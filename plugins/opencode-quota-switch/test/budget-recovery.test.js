// Passive selection timers. A held route restores the session's selected model when a hold ends.
// Nothing here may create, queue or resume work: continuations were removed.
import assert from "node:assert/strict"
import test from "node:test"
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises"
import { spawn, execFile } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { setupRouter } from "../index.js"
import { readClaudeLimits } from "../src/claude.js"
import { readCodexLimits } from "../src/codex.js"
import { modelRef } from "../src/config.js"
import { harness, limits } from "./fixtures.js"

const plan = JSON.parse(await readFile(new URL("../examples/opencode-legacy.json", import.meta.url)))
const policies = structuredClone(plan.plugins[0].options)
// Regression suite for the original two-tier policy, with the new optional daily cap disabled.
for (const budget of Object.values(policies.budgets)) delete budget.windows.daily
const at = Date.parse("2026-11-23T19:48:00Z")
const claudeReset = Date.parse("2026-11-23T19:50:00.354Z")
const codexReset = Date.parse("2026-11-23T20:45:48Z")
const storeKey = id => "budget-wake/" + id

function readings(h, { gpt = 85, claude = 86, codexAt = codexReset, claudeAt = claudeReset, claudeWeekly = 50 } = {}) {
  h.result = limits(gpt, 13, h.at)
  h.result.rateLimits.primary.resetsAt = codexAt / 1000
  h.claudeResult = { rate_limits_available: true, rate_limits: {
    five_hour: { utilization: claude, resets_at: claudeAt === null ? null : new Date(claudeAt).toISOString() },
    seven_day: { utilization: claudeWeekly, resets_at: new Date(h.at + 7 * 86400000).toISOString() },
  } }
}

async function scenario(agent = "osho", options = {}) {
  const h = await harness({ ...policies, backgroundRecovery: true, ...options })
  h.at = at
  const primary = modelRef(plan.agents[agent].model)
  const fallback = modelRef(policies.agents[agent].fallback)
  h.agentModels.set(agent, primary)
  h.catalog.push(primary, fallback)
  h.sessions.set(agent, { agent, model: primary })
  const session = h.sessions.get(agent)
  const work = [], notices = []
  const dispatch = (kind = "primary") => h.hooks["session.experimental.model.resolve"]({ sessionID: agent, kind, model: session.model })
  // Any attempt to create or wait for work is recorded. The tests require none.
  h.ctx.session.synthetic = async input => { work.push(structuredClone(input)) }
  h.ctx.session.wait = async () => { work.push("wait") }
  h.ctx.rpc.register = async (schema, handlers) => {
    h.rpc.set(schema.id, handlers)
    return { events: { emit: async (name, data) => notices.push({ name, ...data }) } }
  }
  await h.reload()
  readings(h)
  return { h, session, agent, primary, fallback, dispatch, work, notices,
    async block() {
      await h.prompt(agent)
      await assert.rejects(dispatch(), /blocked/)
      session.outcome = "failed"
    },
    async clock(time) { h.at = time; await h.runTimers() },
    status() { return h.rpc.get("quota-switch").status({ sessionID: agent, timeZone: "Europe/Paris" }) },
  }
}

for (const agent of ["osho", "kinsho"]) {
  test(agent + " gets its selection restored at the first reset, without any new work", async () => {
    const s = await scenario(agent)
    const isOsho = agent === "osho"
    const earlier = isOsho ? claudeReset : codexReset
    const later = isOsho ? codexReset : codexReset + 3600000
    if (!isOsho) readings(s.h, { claudeAt: later })
    await s.block()
    const watch = s.h.stored.get(storeKey(agent))
    assert.equal(watch.due, earlier)
    assert.equal("pending" in watch || "origin" in watch, false)
    assert.doesNotMatch((await s.status()).text, /Job queued|Job paused|Reserve/)
    const reads = [s.h.reads, s.h.claudeReads]
    await s.clock(earlier - 1)
    assert.deepEqual([s.h.reads, s.h.claudeReads], reads)
    s.h.at = earlier
    // A fresh idle Claude window can legitimately have no next reset date.
    readings(s.h, isOsho ? { claude: 0, claudeAt: null } : { gpt: 0, codexAt: earlier + 18000000, claudeAt: later })
    await s.clock(earlier)
    assert.deepEqual(s.session.model, s.fallback)
    assert.equal(s.h.probes.length, 0)
    s.h.at = later
    readings(s.h, { claude: 0, gpt: 0, claudeAt: null, codexAt: later + 18000000 })
    await s.clock(later)
    assert.deepEqual(s.session.model, s.primary)
    assert.deepEqual(s.work, [], "a selection timer never creates or waits for work")
    assert.equal(s.notices.length, 0)
  })
}

test("a restarted service restores an overdue timer and selects primary if both windows have cleared", async () => {
  const s = await scenario()
  await s.block()
  s.h.dispose()
  assert.equal(s.h.timers.size, 0)
  s.h.at = codexReset + 100
  readings(s.h, { claude: 0, claudeAt: null, gpt: 1, codexAt: s.h.at + 18000000 })
  await s.h.reload()
  await s.clock(s.h.at + 1)
  assert.deepEqual(s.session.model, s.primary)
  assert.deepEqual(s.work, [])
})

test("a five-hour reset cannot restore a provider whose weekly window is still held", async () => {
  const s = await scenario()
  readings(s.h, { claudeWeekly: 93 })
  await s.block()
  assert.equal(s.h.stored.get(storeKey(s.agent)).due, codexReset)
  await s.clock(claudeReset)
  assert.deepEqual(s.session.model, s.primary)
  s.h.at = codexReset
  readings(s.h, { gpt: 0, codexAt: codexReset + 18000000, claude: 0, claudeAt: null, claudeWeekly: 93 })
  await s.clock(codexReset)
  assert.deepEqual(s.session.model, s.primary)
  await s.dispatch()
})

test("failed or stale readings keep the timer and retry until the provider confirms fresh quota", async () => {
  const s = await scenario()
  await s.block()
  s.h.claudeResult = new Error("offline")
  await s.clock(claudeReset)
  assert.deepEqual(s.session.model, s.primary)
  let next = s.h.stored.get(storeKey(s.agent)).due
  assert.ok(next > claudeReset && next < codexReset)
  s.h.at = next
  readings(s.h, { claude: 0, claudeAt: claudeReset })
  await s.clock(next)
  assert.deepEqual(s.session.model, s.primary)
  next = s.h.stored.get(storeKey(s.agent)).due
  readings(s.h, { claude: 0, claudeAt: null })
  await s.clock(next)
  assert.deepEqual(s.session.model, s.fallback)
  assert.deepEqual(s.work, [])
})

test("without a published reset the configured recheck interval restores a recovered fallback", async () => {
  const s = await scenario()
  readings(s.h, { claudeAt: null })
  await s.block()
  const due = at + policies.recheckSeconds * 1000
  assert.equal(s.h.stored.get(storeKey(s.agent)).due, due)
  readings(s.h, { claude: 0, claudeAt: null })
  await s.clock(due)
  assert.deepEqual(s.session.model, s.fallback)
})

test("an older ticketed record is only a passive timer: it switches the selection and never continues work", async () => {
  const s = await scenario()
  readings(s.h, { claude: 0, claudeAt: null })
  s.h.stored.set(storeKey(s.agent), { directory: "/shogi", sessionDirectory: null, agent: s.agent,
    primary: s.primary, fallback: s.fallback, pending: "msg_old_ticket", origin: "msg_user", due: at + 1,
    selected: s.primary, target: null })
  s.h.stored.set("budget-adopt/" + s.agent, "msg_old_failure")
  s.session.outcome = "failed"
  await s.h.reload()
  await s.clock(at + 1)
  assert.deepEqual(s.session.model, s.fallback)
  assert.deepEqual(s.work, [])
  const watch = s.h.stored.get(storeKey(s.agent))
  assert.equal(watch.pending, undefined)
  assert.equal(watch.origin, undefined)
  assert.equal(s.notices.length, 0)
})

test("an older ticketed record that no longer matches its route is removed without a switch", async () => {
  const s = await scenario()
  readings(s.h, { claude: 0, claudeAt: null })
  const manual = modelRef("other/manual")
  s.session.model = manual
  s.h.stored.set(storeKey(s.agent), { directory: "/shogi", agent: s.agent, primary: s.primary, fallback: s.fallback,
    pending: "msg_old_ticket", origin: null, due: at + 1, selected: s.primary })
  await s.h.reload()
  await s.clock(at + 1)
  assert.deepEqual(s.session.model, manual)
  assert.equal(s.h.stored.has(storeKey(s.agent)), false)
  assert.deepEqual(s.work, [])
})

test("viewing a session stopped by an older version adopts nothing and queues nothing", async () => {
  const s = await scenario()
  s.session.outcome = "failed"
  s.h.ctx.session.context = async () => [{ type: "idle", outcome: "failed", id: "msg_old",
    error: { message: "[quota-switch] osho paused. Use /quota-finish in this session to request the primary reserve." } }]
  let subscribed = false
  s.h.ctx.event = { async *subscribe() { subscribed = true; yield { type: "session.viewed", data: { sessionID: s.agent } } } }
  readings(s.h, { claude: 0, claudeAt: null })
  await s.h.reload()
  await new Promise(done => setImmediate(done))
  await s.clock(at + 1)
  assert.equal(subscribed, false)
  assert.equal([...s.h.stored.keys()].some(k => k.startsWith("budget-wake/") || k.startsWith("budget-adopt/")), false)
  assert.deepEqual(s.session.model, s.primary)
  assert.deepEqual(s.work, [])
})

test("backgroundRecovery false arms no selection timer", async () => {
  const s = await scenario("osho", { backgroundRecovery: false })
  await s.block()
  assert.equal(s.h.timers.size, 0)
  assert.equal(s.h.stored.has(storeKey(s.agent)), false)
})

test("two held sessions share one meter reading at reset and each gets its own selection restored", async () => {
  const s = await scenario()
  const id2 = "another-osho"
  s.h.sessions.set(id2, { agent: s.agent, model: s.primary, outcome: "failed" })
  await s.block()
  await s.h.prompt(id2)
  await assert.rejects(s.h.hooks["session.experimental.model.resolve"]({ sessionID: id2, kind: "primary", model: s.primary }), /blocked/)
  readings(s.h, { claude: 0, claudeAt: null })
  const previousReads = s.h.claudeReads
  await s.clock(claudeReset)
  assert.equal(s.h.claudeReads, previousReads + 1)
  assert.deepEqual([s.session.model, s.h.sessions.get(id2).model], [s.fallback, s.fallback])
  assert.deepEqual(s.work, [])
})

test("a real reset timer restores the selection through the CLI transports", { timeout: 15000 }, async t => {
  const s = await scenario()
  s.h.dispose()
  const scratch = await mkdtemp(join(tmpdir(), "quota-selection-timer-"))
  t.after(async () => {
    s.h.dispose()
    await rm(scratch, { recursive: true, force: true })
  })
  const env = { ...process.env, QUOTA_SMOKE_FILE: join(scratch, "codex.json"), QUOTA_CLAUDE_FIXTURE: join(scratch, "claude.json") }
  const peer = name => fileURLToPath(new URL("./" + name + "-peer.js", import.meta.url))
  const deadline = Date.now() + 1800
  const setClaude = async (used, reset) => writeFile(env.QUOTA_CLAUDE_FIXTURE, JSON.stringify({
    rate_limits_available: true, rate_limits: { five_hour: { utilization: used, resets_at: reset },
      seven_day: { utilization: 50, resets_at: new Date(deadline + 86400000).toISOString() } },
  }))
  await setClaude(86, new Date(deadline).toISOString())
  await writeFile(env.QUOTA_SMOKE_FILE, JSON.stringify(limits(85, 13, Date.now())))
  s.h.dispose = await setupRouter(s.h.ctx, {
    log() {},
    read: args => readCodexLimits({ ...args, spawnProcess: (_bin, argv, opts) =>
      spawn(process.execPath, [peer("codex"), ...argv], { ...opts, env }) }),
    readClaude: args => readClaudeLimits({ ...args, run: (_bin, argv, opts, cb) =>
      execFile(process.execPath, [peer("claude"), ...argv], { ...opts, env }, cb) }),
  })
  await s.block()
  assert.deepEqual(s.session.model, s.primary)
  await setClaude(0, null)
  while (!(s.session.model?.providerID === s.fallback.providerID) && Date.now() < deadline + 8000) await delay(50)
  assert.deepEqual(s.session.model, s.fallback)
  assert.ok(Date.now() >= deadline)
  assert.deepEqual(s.work, [])
})
