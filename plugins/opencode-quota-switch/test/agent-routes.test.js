import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { modelRef, modelKey, settings } from "../src/config.js"
import { harness, limits, sol, terra, backupModel } from "./fixtures.js"

const plan = JSON.parse(await readFile(new URL("../examples/opencode-legacy.json", import.meta.url), "utf8"))
const backup = modelKey(backupModel)
const errorOnly = { fallback: backup }
const threshold = { meter: "codex", switchAt: 80, resumeAt: 70 }
const policy = { fallback: backup, threshold }
const route = agents => ({ agents })
const shortWait = { recheckSeconds: 1, backgroundRecovery: true }

test("a legacy threshold routes three configured agents and each recovers its native model at the shared reset", async () => {
  const managed = ["osho", "keima", "hisha"]
  const resetPolicy = { fallback: backup, threshold: { meter: "codex", switchAt: 80 } }
  const agents = Object.fromEntries(managed.map(id => [id, resetPolicy]))
  const h = await harness({ agents, backgroundRecovery: true, recheckSeconds: 300, pollSeconds: 60 })
  const expected = Object.fromEntries(Object.entries(plan.agents).map(([id, agent]) => [id, agent.model]))
  for (const [agent, value] of Object.entries(expected)) {
    const model = modelRef(value)
    h.catalog.push(model)
    h.agentModels.set(agent, model)
    h.sessions.set(agent, { agent, model })
  }
  h.result = limits(25, 80)
  await Promise.all(Object.keys(expected).map(id => h.prompt(id)))
  assert.equal(h.reads, 1)
  for (const [agent, value] of Object.entries(expected)) {
    assert.deepEqual(h.sessions.get(agent).model, managed.includes(agent) ? backupModel : modelRef(value))
  }
  assert.equal(h.probes.length, 0)
  h.tick(300000); h.result = limits(0, 70)
  await h.runTimers()
  assert.deepEqual(h.sessions.get("osho").model, backupModel)
  h.tick(604800000 - 300000)
  await h.runTimers()
  for (const [id, value] of Object.entries(expected)) assert.deepEqual(h.sessions.get(id).model, modelRef(value))
  assert.equal(h.probes.length, 0)
  assert.equal(h.reads, 1, "all three idle sessions recover from the saved weekly reset")
  assert.equal(h.timers.size, 0)
  h.dispose()
})

test("per-agent thresholds can differ for the same model and an unmanaged agent is never routed", async () => {
  const h = await harness(route({ kinsho: policy, keima: { ...policy, threshold: { ...threshold, switchAt: 95 } } }))
  h.sessions.set("k", { model: sol, agent: "keima" })
  h.sessions.set("u", { model: sol, agent: "independent" })
  h.result = limits(89, 23)
  await Promise.all([h.prompt(), h.prompt("k"), h.prompt("u")])
  assert.equal(h.reads, 1)
  assert.deepEqual(h.changes, [{ sessionID: "s", model: backupModel }])
  assert.deepEqual(await h.retry(sol, 503, true, "u"), { retry: true, delay: 2000 })
  assert.equal(h.stored.has("cooldown/" + modelKey(sol)), false)
})

test("an error-only route uses arbitrary configured models and restores the native effort on an idle timer", async () => {
  const primary = modelRef("custom/org/local-model#fast")
  const fallback = modelRef("other/a-decoder#small")
  const h = await harness({ ...shortWait, agents: { kinsho: { fallback } } })
  h.agentModels.set("kinsho", { providerID: "custom", model: "org/local-model", variant: "fast" })
  h.catalog.push(primary, fallback)
  h.select(null)
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, primary)
  await h.hooks["session.http.response"]({ sessionID: "s", agent: "kinsho", model: primary, kind: "primary",
    response: new Response(null, { status: 503 }) })
  assert.deepEqual(h.sessions.get("s").model, fallback)
  h.probe = () => { throw new Error("model offline") }
  h.tick(); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, fallback)
  h.probe = () => ({ text: "OK" })
  h.tick(); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, primary)
  assert.deepEqual(h.probes.map(p => p.model), [primary, primary])
  assert.deepEqual(h.probes.map(p => Object.keys(p).sort()), [["model", "prompt"], ["model", "prompt"]])
  assert.equal(h.reads, 0)
  assert.equal(h.stored.size, 0)
  assert.equal(h.timers.size, 0)
})

test("typed availability errors choose fallback, with a retry on eligible or clearly pre-dispatch failures", async () => {
  for (const [error, nativeRetry, expected] of [
    [{ type: "provider.transport", message: "ENOTFOUND api" }, false, true],
    [{ type: "provider.transport", message: "connection reset while streaming" }, false, false],
    [{ type: "provider.timeout", message: "deadline" }, true, true],
    [{ type: "provider.internal", status: 502 }, true, true],
    [{ type: "provider.auth", status: 401 }, false, true],
    [{ type: "provider.no-route" }, false, true],
  ]) {
    const h = await harness(route({ kinsho: errorOnly }))
    const decision = await h.retry(sol, error, nativeRetry)
    assert.deepEqual(decision, expected ? { retry: true, delay: 0 } : { retry: false })
    assert.deepEqual(h.sessions.get("s").model, backupModel)
    assert.equal(h.reads, 0)
  }
})

test("invalid prompts, safety filters, cancellations and tool errors keep the original route", async () => {
  const h = await harness(route({ kinsho: errorOnly }))
  for (const error of [
    { type: "provider.invalid-request", status: 400 }, { type: "provider.content-filter", status: 403 },
    { type: "permission.rejected", status: 403 }, { type: "tool.execution", status: 500 },
    { type: "cancelled" }, { type: "context-overflow" }, { type: "provider.transport", message: "aborted by user" },
  ]) assert.deepEqual(await h.retry(sol, error, false), { retry: false })
  assert.equal(h.changes.length, 0)
  assert.equal(h.stored.size, 0)
  assert.equal(h.reads, 0)
})

test("a persisted route re-arms its timer after restart and honors provider Retry-After", async () => {
  const h = await harness({ ...shortWait, agents: { kinsho: errorOnly } })
  await h.hooks["session.http.response"]({ sessionID: "s", agent: "kinsho", kind: "primary", model: sol,
    response: new Response(null, { status: 503, headers: { "retry-after": "9" } }) })
  await h.reload()
  assert.equal(h.timers.size, 1)
  h.tick(8999); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.equal(h.probes.length, 0)
  h.tick(1); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, sol)
  assert.equal(h.probes.length, 1)
})

test("recovery across concurrent sessions coalesces checks and an older successful probe never clears a newer outage", async () => {
  const h = await harness({ ...shortWait, agents: { keima: errorOnly, kinsho: errorOnly } })
  h.sessions.set("k", { agent: "keima", model: sol })
  await h.retry(sol, 429)
  await h.prompt("k")
  assert.deepEqual(h.sessions.get("k").model, backupModel)
  let release, entered
  const started = new Promise(r => { entered = r })
  h.probe = async () => { entered(); return new Promise(r => { release = r }) }
  h.tick()
  const pending = h.prompt()
  await started
  await h.retry(sol, 503, true, "k")
  release({ text: "OK" })
  await pending
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.ok(h.stored.get("cooldown/" + modelKey(sol)))
  h.probe = () => new Promise(r => setImmediate(() => r({ text: "OK" })))
  h.tick(); await h.runTimers()
  assert.equal(h.probes.length, 2)
  assert.deepEqual([h.sessions.get("s").model, h.sessions.get("k").model], [sol, sol])
})

test("an unavailable catalog primary diverts without polling, and recovers only after it is listed and healthy", async () => {
  const h = await harness({ ...shortWait, agents: { kinsho: policy } })
  h.catalog.splice(h.catalog.indexOf(sol), 1)
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.equal(h.reads, 0)
  h.tick(); await h.runTimers()
  assert.equal(h.probes.length, 0)
  h.catalog.push(sol)
  h.tick(); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, sol)
  assert.equal(h.probes.length, 1)
})

test("manual changes and deleted sessions cancel recovery; unload cancels pending timers", async () => {
  for (const change of ["agent", "model", "deleted", "unload"]) {
    const h = await harness({ ...shortWait, agents: { kinsho: errorOnly } })
    await h.retry(sol, 429)
    if (change === "agent") h.sessions.get("s").agent = "osho"
    if (change === "model") h.select(terra)
    if (change === "deleted") h.sessions.delete("s")
    if (change === "unload") h.dispose()
    h.tick(); await h.runTimers()
    assert.equal(h.probes.length, 0)
    assert.equal(h.timers.size, 0)
    if (change !== "unload") assert.equal(h.stored.has("session/s"), false)
  }
})

test("an early reset or a health deadline refreshes quota even when the ordinary cache lasts longer", async () => {
  const h = await harness({ ...shortWait, pollSeconds: 3600, agents: { kinsho: policy } })
  h.result = limits(80, 0); await h.prompt()
  h.result = limits(68, 0); h.tick(); await h.runTimers()
  assert.equal(h.reads, 2)
  assert.deepEqual(h.sessions.get("s").model, sol)
})

test("changing the native agent primary while on fallback recovers to its new configured model and effort", async () => {
  const h = await harness({ ...shortWait, agents: { kinsho: policy } })
  h.result = limits(95, 0); await h.prompt()
  h.agentModels.set("kinsho", terra)
  await h.reload()
  h.result = limits(10, 0); h.tick(); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, terra)
  assert.deepEqual(h.probes[0].model, terra)
})

test("empty configuration and explicit null fallback leave OpenCode in control", async () => {
  assert.equal(settings().agents.size + settings().legacy.size, 0)
  const h = await harness(route({ kinsho: { fallback: null }, other: null }))
  await h.prompt(); await h.tool()
  assert.deepEqual(h.changes, [])
  assert.ok(h.commands.has("quota-switch"))
  assert.equal(h.reads, 0)
})

test("a new agent inheriting a plugin-selected fallback uses its own main model; a manually chosen third model wins", async () => {
  const h = await harness(route({ kinsho: policy, kakugyo: errorOnly }))
  h.result = limits(90, 0); await h.prompt()
  h.sessions.get("s").agent = "kakugyo"
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, terra)
  h.select({ id: "manual", providerID: "local" })
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, { id: "manual", providerID: "local" })
})

test("a bare primary reference inherits the configured effort and a named manual effort survives recovery", async () => {
  const h = await harness(route({ kinsho: policy }))
  h.select(modelRef(modelKey(sol)))
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, sol)
  const custom = { ...sol, variant: "high" }
  h.select(custom)
  await h.retry(custom, 429)
  h.tick(); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, custom)
})

test("declaring per-agent policies replaces old model-wide routing", async () => {
  const h = await harness({ agents: { keima: errorOnly }, primaryModels: { [modelKey(sol)]: "codex" }, fallback: backup })
  h.result = limits(99, 99)
  await h.prompt()
  assert.equal(h.reads, 0)
  assert.deepEqual(h.sessions.get("s").model, sol)
})

test("a provider hook can identify an implicit agent and its idle recovery uses the same identity", async () => {
  const h = await harness({ ...shortWait, agents: { kinsho: errorOnly } })
  delete h.sessions.get("s").agent
  await h.hooks["session.http.response"]({ sessionID: "s", agent: "kinsho", model: sol, kind: "primary",
    response: new Response(null, { status: 503 }) })
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  h.tick(); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, sol)
})

test("implicit default agents can opt into a first-prompt threshold", async () => {
  const h = await harness({ defaultAgent: "kinsho", agents: { kinsho: policy } })
  delete h.sessions.get("s").agent
  h.result = limits(80, 0)
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.equal(h.reads, 1)
})

test("idle reconciliation hands a plugin-owned backup to the newly selected managed agent", async () => {
  const h = await harness({ ...shortWait, agents: { kinsho: policy, kakugyo: errorOnly } })
  h.result = limits(85, 0); await h.prompt()
  h.sessions.get("s").agent = "kakugyo"
  h.tick(); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, terra)
  assert.equal(h.stored.has("session/s"), false)
})
