import test from "node:test"
import assert from "node:assert/strict"
import plugin, { retryAfter } from "../index.js"
import { harness, limits, sol, terra, backupModel, epoch } from "./fixtures.js"

test("server entrypoint registers v2 hooks without making a model or quota request at startup", async () => {
  assert.equal(typeof plugin.setup, "function")
  const h = await harness()
  assert.deepEqual(Object.keys(h.hooks).sort(), ["session.experimental.model.resolve", "session.http.response", "session.prompt", "session.retry", "tool.execute.after"])
  assert.equal(h.reads, 0)
})

test("a new prompt goes to the configured fallback at the threshold before its first provider call", async () => {
  const h = await harness()
  h.result = limits(80, 10)
  const dispatch = async () => { await h.prompt(); return h.sessions.get("s").model }
  assert.deepEqual(await dispatch(), backupModel)
  assert.deepEqual(h.stored.get("session/s").original, sol)
  assert.match(h.logs.at(-1), /5h 80% used/)
})

test("a tool boundary switches the next model step; recovery restores the exact original variant", async () => {
  const h = await harness()
  await h.prompt()
  h.tick(); h.result = limits(20, 81)
  await h.tool()
  h.tick(); h.result = limits(30, 74)
  await h.tool()
  assert.deepEqual(h.changes.map((c) => c.model), [backupModel])
  h.tick(); h.result = limits(70, 70)
  await h.prompt()
  assert.deepEqual(h.changes.map((c) => c.model), [backupModel, sol])
  assert.equal(h.stored.has("session/s"), false)
})

test("an agent assigned the standby model keeps its selection without polling another provider", async () => {
  const h = await harness()
  h.select(backupModel)
  await h.prompt(); await h.tool()
  assert.equal(h.reads, 0)
  assert.equal(h.changes.length, 0)
})

test("manual model and agent changes release ownership", async () => {
  for (const change of ["model", "agent", "variant"]) {
    const h = await harness()
    h.result = limits(99, 20); await h.prompt()
    if (change === "model") h.select({ id: "other", providerID: "example" })
    if (change === "agent") h.sessions.get("s").agent = "osho"
    if (change === "variant") h.select({ ...backupModel, variant: "high" })
    h.tick(); h.result = limits(0, 0); await h.prompt()
    assert.equal(h.changes.length, 1)
    assert.equal(h.stored.has("session/s"), false)
  }
})

test("unavailable telemetry keeps the current model and never restores from stale data", async () => {
  const h = await harness()
  h.result = new Error("offline")
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, sol)
  h.tick(); h.result = limits(10, 84); await h.prompt()
  h.tick(); h.result = new Error("offline"); await h.prompt(); await h.tool()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  h.tick(); h.result = limits(null, 0); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
})

test("onUnknown=fallback and reload preserve the user's original model", async () => {
  const h = await harness({ onUnknown: "fallback" })
  h.result = new Error("offline"); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  await h.reload()
  h.tick(); h.result = limits(2, 19); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, sol)
})

test("simultaneous admissions and parallel tools share the read and apply at most one switch per session", async () => {
  const h = await harness()
  h.sessions.set("child", { agent: "kakugyo", model: terra })
  h.reader = () => new Promise((resolve) => setImmediate(() => resolve(limits(80, 29))))
  await Promise.all([h.prompt(), h.prompt(), h.tool(), h.prompt("child"), h.tool("child")])
  assert.equal(h.reads, 1)
  assert.equal(h.changes.length, 2)
  h.reader = undefined; h.tick(); h.result = limits(1, 1)
  await Promise.all([h.prompt("child"), h.prompt()])
  assert.deepEqual(h.sessions.get("child").model, terra)
  assert.deepEqual(h.sessions.get("s").model, sol)
})

test("a reported reset invalidates the cache but cannot prove recovery by itself", async () => {
  const h = await harness({ pollSeconds: 60 })
  h.result = limits(83, 40); h.result.rateLimits.primary.resetsAt = epoch / 1000 + 2
  await h.prompt()
  h.tick(2000); await h.prompt()
  assert.equal(h.reads, 2)
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  h.tick(60001); h.result = limits(0, 31); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, sol)
})

test("catalog misses do not strand a session on an invalid model; the next hook retries", async () => {
  const h = await harness()
  h.catalog.pop(); h.result = limits(94, 70); await h.prompt()
  assert.equal(h.changes.length, 0)
  assert.equal(h.stored.has("session/s"), false)
  h.catalog.push(backupModel); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
})

test("a failed host write is reconciled on retry, even if the switch committed before the error", async () => {
  for (const committed of [false, true]) {
    const h = await harness()
    const switchModel = h.ctx.session.switchModel
    h.ctx.session.switchModel = async (input) => {
      if (committed) await switchModel(input)
      throw new Error("lost acknowledgement")
    }
    h.result = limits(98, 0); await h.prompt()
    h.ctx.session.switchModel = switchModel
    await h.reload(); await h.prompt()
    h.tick(); h.result = limits(0, 0); await h.prompt()
    assert.deepEqual(h.changes.map((c) => c.model), [backupModel, sol])
  }
})

test("a manual selection made during a slow quota read wins", async () => {
  const h = await harness()
  h.reader = async () => { h.select(terra); return limits(100, 5) }
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, terra)
  assert.equal(h.changes.length, 0)
})

test("a session inheriting the default restores a clean Model.Ref", async () => {
  const h = await harness()
  h.select(undefined); h.result = limits(81, 8); await h.prompt()
  h.tick(); h.result = limits(2, 8); await h.prompt()
  assert.deepEqual(h.changes.map((c) => c.model), [backupModel, sol])
})

test("a protected model's 429 sets a cooldown without reading the stream or polling the old model", async () => {
  const h = await harness()
  const response = new Response("rate limited", { status: 429, headers: { "retry-after": "750" } })
  await h.hooks["session.http.response"]({ sessionID: "s", agent: "kinsho", kind: "primary", model: sol, response })
  assert.equal(response.bodyUsed, false)
  assert.deepEqual(await h.retry(), { retry: true, delay: 0 })
  assert.equal(h.reads, 0)
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  await h.reload(); h.tick(301000); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  h.tick(450000); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, sol)
})

test("auxiliary and fallback errors stay native; a terminal 429 can redirect once", async () => {
  const h = await harness()
  await h.hooks["session.http.response"]({ sessionID: "s", kind: "title", model: sol, response: new Response("", { status: 429 }) })
  assert.deepEqual(await h.retry(backupModel), { retry: true, delay: 2000 })
  assert.equal(h.stored.size, 0)
  assert.deepEqual(await h.retry(sol, 429, false), { retry: true, delay: 0 })
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.deepEqual(await h.retry(sol, 429, false), { retry: false })
  assert.deepEqual(await h.retry(backupModel, 429), { retry: true, delay: 2000 })
  assert.equal(h.changes.length, 1)
})

test("HTTP-date, delta seconds, expired and invalid Retry-After values", () => {
  assert.equal(retryAfter("20", epoch), epoch + 20000)
  assert.equal(retryAfter(new Date(epoch + 50000).toUTCString(), epoch), epoch + 50000)
  for (const value of [null, "", "0", "junk", "-9999", "1.5", "9".repeat(90), new Date(epoch - 50000).toUTCString()]) {
    assert.equal(retryAfter(value, epoch), 0)
  }
})

test("manual changes during the recovery journal write are preserved", async () => {
  const h = await harness()
  const save = h.ctx.storage.set
  h.ctx.storage.set = async (key, value) => {
    await save(key, value)
    if (key === "session/s") h.select(terra)
  }
  h.result = limits(82, 0); await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, terra)
  assert.equal(h.changes.length, 0)
  assert.equal(h.stored.has("session/s"), false)
})

test("429 cooldowns cover all variants of the same primary model", async () => {
  const h = await harness()
  assert.deepEqual(await h.retry({ providerID: sol.providerID, id: sol.id }), { retry: true, delay: 0 })
  assert.deepEqual(h.sessions.get("s").model, backupModel)
})

test("cooldown expiry requires a new quota read even when the configured cache TTL is longer", async () => {
  const h = await harness({ pollSeconds: 3600, cooldownSeconds: 5 })
  await h.prompt()
  await h.retry()
  h.tick(5001)
  h.result = limits(1, 95)
  await h.prompt()
  assert.equal(h.reads, 2)
  assert.deepEqual(h.sessions.get("s").model, backupModel)
})
