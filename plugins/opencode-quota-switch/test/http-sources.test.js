import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { bounded, readHttpMeter } from "../src/sources.js"
import { settings } from "../src/config.js"
import { harness, backupModel, sol } from "./fixtures.js"

test("HTTP metering and model readiness use distinct authenticated endpoints, sharing one reading for concurrent agents", async t => {
  let used = 85, ready = false
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ path: req.url, method: req.method, auth: req.headers.authorization })
    if (req.url === "/quota") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ account: { used } }))
    } else if (req.url === "/ready" && ready) res.writeHead(204).end()
    else res.writeHead(503).end()
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const base = "http://127.0.0.1:" + server.address().port
  const env = "QUOTA_SWITCH_HTTP_TEST_TOKEN"
  const prior = process.env[env]
  process.env[env] = "fixture-only"
  t.after(() => { if (prior === undefined) delete process.env[env]; else process.env[env] = prior })
  const rule = { fallback: backupModel, threshold: { meter: "local", switchAt: 80, resumeAt: 70 },
    healthcheck: { url: base + "/ready", bearerEnv: env } }
  const h = await harness({ agents: { kinsho: rule, keima: rule }, backgroundRecovery: true,
    meters: { local: { type: "http", url: base + "/quota", usedPercentPath: "account.used", bearerEnv: env } } })
  h.sessions.set("second", { agent: "keima", model: sol })
  await Promise.all([h.prompt(), h.prompt("second")])
  assert.deepEqual(h.changes.map(c => c.model), [backupModel, backupModel])
  assert.deepEqual(requests.map(r => r.path), ["/quota"])
  used = 69; h.tick(); await h.runTimers()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.deepEqual(requests.map(r => r.path), ["/quota", "/quota", "/ready"])
  ready = true; h.tick(); await h.runTimers()
  assert.deepEqual([h.sessions.get("s").model, h.sessions.get("second").model], [sol, sol])
  assert.deepEqual(requests.map(r => r.path), ["/quota", "/quota", "/ready", "/quota", "/ready"])
  assert.ok(requests.every(r => r.method === "GET" && r.auth === "Bearer fixture-only"))
  assert.equal(h.probes.length + h.reads, 0)
  assert.ok(h.logs.every(line => !line.includes("fixture-only")))
  h.dispose()
})

test("HTTP metering rejects broken paths, invalid or oversized data, and HTTP errors", async () => {
  const source = { url: "http://localhost/quota", path: ["account", "used"] }
  for (const body of ['{"account":0}', '{"account":{}}', '{"account":{"used":-1}}', '{"account":{"used":"0"}}',
    '{"account":{"used":101}}', "invalid json", " ".repeat(262145)]) {
    await assert.rejects(readHttpMeter(source, () => new Response(body)))
  }
  await assert.rejects(readHttpMeter(source, () => new Response(null, { status: 401 })))
  const value = await readHttpMeter(source, (_url, req) => {
    assert.equal(req.redirect, "error")
    return new Response('{"account":{"used":0}}')
  })
  assert.equal(value.usage.used, 0)
})

test("health timeouts and unload settle even when an unresponsive host ignores its signal", async () => {
  const h = await harness({ agents: { kinsho: { fallback: backupModel } }, backgroundRecovery: true })
  await h.retry(sol, 429)
  let started
  const entered = new Promise(r => { started = r })
  h.probe = () => { started(); return new Promise(() => {}) }
  h.tick()
  const pending = h.runTimers()
  await entered
  h.dispose()
  await pending
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.equal(h.timers.size, 0)
  await assert.rejects(bounded(() => new Promise(() => {}), 10), /timed out/)
})

test("invalid meter names, URLs and credentials are rejected during configuration", () => {
  const http = { type: "http", url: "https://example.test/quota", usedPercentPath: "used" }
  for (const m of [{ ...http, url: "file:///tmp/quota" }, { ...http, usedPercentPath: "usage..percent" },
    { ...http, url: "https://name:secret@example.test" }, { ...http, bearerEnv: "not a var" }, { type: "unknown" }]) {
    assert.throws(() => settings({ meters: { local: m } }))
  }
  assert.throws(() => settings({ agents: { a: { fallback: backupModel, threshold: { meter: "not-configured" } } } }))
})
