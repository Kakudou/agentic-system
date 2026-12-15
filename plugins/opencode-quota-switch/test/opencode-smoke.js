// Optional Linux/macOS integration check. Exercises an installed V2 server over its HTTP API.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, delimiter } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { limits } from "./fixtures.js"

const version = spawnSync("opencode", ["--version"], { encoding: "utf8", timeout: 10000 })
if (version.status !== 0 || !/\bv?2\.\d+\.\d+/.test(version.stdout ?? "")) {
  console.error("test:opencode requires an installed OpenCode v2 CLI on PATH")
  process.exit(1)
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  return server.address().port
}
const closeServer = (server) => new Promise((resolve) => server.close(resolve))
const dir = await mkdtemp(join(tmpdir(), "opencode-quota-smoke-"))
const meterFile = join(dir, "quota.json")
const dual = process.argv.includes("--budgets")
const claudeFile = join(dir, "claude-quota.json")
const token = randomBytes(24).toString("hex")
let ready = false
let healthChecks = 0
let primaryAttempts = 0
let backupAttempts = 0
const upstream = createServer((req, res) => {
  if (req.url === "/ready") {
    healthChecks++
    res.writeHead(ready ? 204 : 503).end()
    return
  }
  if (req.method !== "POST") {
    res.writeHead(200, { "content-type": "application/json" }).end('{"object":"list","data":[]}')
    return
  }
  req.resume()
  if (req.url.startsWith("/primary/")) {
    primaryAttempts++
    if (!dual) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "3" })
      .end('{"error":{"type":"rate_limit_exceeded","message":"Fixture limit"}}')
      return
    }
  } else if (req.url.startsWith("/backup/")) {
    backupAttempts++
  } else {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const chunk = { id: "fixture-chat", created: 1, object: "chat.completion.chunk", model: "demo" }
  const send = (delta, finish_reason) => res.write("data: " + JSON.stringify({
    ...chunk, choices: [{ index: 0, delta, finish_reason }],
  }) + "\n\n")
  send({ role: "assistant", content: "Recovered on backup." }, null)
  send({}, "stop")
  res.end("data: [DONE]\n\n")
})
let child, stopped
try {
  const providerPort = await listen(upstream)
  const allocator = createServer()
  const port = await listen(allocator)
  await closeServer(allocator)
  const bin = join(dir, "bin")
  await mkdir(bin)
  const peer = new URL("./codex-peer.js", import.meta.url).href
  await writeFile(join(bin, "codex"), "#!/usr/bin/env node\nimport(" + JSON.stringify(peer) + ")\n", { mode: 0o755 })
  if (dual) {
    const claudePeer = new URL("./claude-peer.js", import.meta.url).href
    await writeFile(join(bin, "claude"), "#!/usr/bin/env node\nimport(" + JSON.stringify(claudePeer) + ")\n", { mode: 0o755 })
  }
  const provider = name => ({
    env: ["QUOTA_SMOKE_KEY"], package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: `http://127.0.0.1:${providerPort}/${name}/v1` },
    models: { demo: { name: "Quota smoke fixture", capabilities: { tools: true } } },
  })
  const project = {
    model: "quota-primary/demo",
    agents: { build: { model: "quota-primary/demo" }, quota_child: { mode: "subagent", model: "quota-primary/demo" } },
    providers: { "quota-primary": provider("primary"), "quota-backup": provider("backup") },
    plugins: [{ package: fileURLToPath(new URL("../", import.meta.url)), options: {
      agents: { build: { fallback: "quota-backup/demo", threshold: { meter: "codex", switchAt: 80 },
        healthcheck: { url: `http://127.0.0.1:${providerPort}/ready` } } },
      pollSeconds: 1, recheckSeconds: 1, backgroundRecovery: false,
    } }],
  }
  // reserveMinutes belongs to a removed feature. It stays here to prove the host accepts and ignores it.
  if (dual) project.plugins[0].options = {
    defaultAgent: "build", agents: {build: {fallback: "quota-backup/demo"}},
    budgets: { "quota-primary": {meter:"codex", switchAt:85, legacySession:true}, "quota-backup":{meter:"claude", switchAt:85, legacySession:true} },
    pollSeconds:1, recheckSeconds:1, reserveMinutes:1, timeoutSeconds:5,
  }
  await writeFile(join(dir, "opencode.json"), JSON.stringify(project))
  const env = Object.fromEntries(["HOME", "LANG", "TMPDIR", "SystemRoot"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]))
  Object.assign(env, {
    PATH: bin + delimiter + process.env.PATH,
    OPENCODE_PASSWORD: token, OPENCODE_DISABLE_FREE_MODELS: "1",
    QUOTA_SMOKE_KEY: "local-fixture", QUOTA_SMOKE_FILE: meterFile,
    QUOTA_CLAUDE_FIXTURE: claudeFile,
    XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"),
    XDG_CACHE_HOME: join(dir, "cache"), XDG_STATE_HOME: join(dir, "state"),
  })
  child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: dir, env, stdio: "ignore",
  })
  stopped = new Promise((resolve) => { child.once("error", resolve); child.once("close", resolve) })
  async function api(path, body) {
    const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json",
        Authorization: "Basic " + Buffer.from("opencode:" + token).toString("base64") },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`)
    if (response.status === 204) return
    const result = await response.json()
    return result.data ?? result
  }
  const deadline = Date.now() + 30000
  while (true) {
    try { await api("info"); break }
    catch (error) {
      if (child.exitCode !== null || child.signalCode || Date.now() >= deadline) throw error
      await delay(100)
    }
  }
  async function session(title) {
    const s = await api("session", { location: { directory: dir }, title, agent: "build",
      model: { providerID: "quota-primary", id: "demo" } })
    assert.ok(s.id, "OpenCode must return a session ID")
    return "session/" + encodeURIComponent(s.id)
  }
  async function testBudgets() {
    const reset = new Date(Date.now() + 900000).toISOString()
    const setClaude = (used, windowReset = reset) => writeFile(claudeFile, JSON.stringify({rate_limits_available:true, rate_limits:{
      five_hour:{utilization:used, resets_at:windowReset}, seven_day:{utilization:20, resets_at:reset},
    }}))
    const status = sessionID => api("rpc/quota-switch/status", { input: { sessionID, timeZone: "UTC" } })
    const attempts = () => primaryAttempts + backupAttempts
    await writeFile(meterFile, JSON.stringify(limits(86, 25, Date.now())))
    await setClaude(35)
    const first = await session("Safely route to second plan")
    await api(first + "/prompt", {text:"Select the available fallback.", resume:false})
    assert.equal((await api(first)).model?.providerID, "quota-backup")
    const sessionID = decodeURIComponent(first.slice("session/".length))
    const attemptsBeforeStatus = attempts()
    const report = await status(sessionID)
    assert.match(report.output.text, /Next request  fallback/)
    assert.match(report.output.text, /86% used/)
    assert.match(report.output.text, /35% used/)
    assert.equal(attempts(), attemptsBeforeStatus)
    const fallbackReset = Date.now() + 600000
    await setClaude(95, new Date(fallbackReset).toISOString())
    await delay(1200)
    const held = await session("Hold both subscription budgets")
    const heldID = decodeURIComponent(held.slice("session/".length))
    await api(held + "/prompt", {text:"Return one short sentence."})
    await api("experimental/" + held + "/wait", {})
    assert.equal(attempts(), 0, "both protected budgets must stop actual provider dispatch")
    assert.match((await status(heldID)).output.text, /Next request  blocked/)

    // An external reset: /quota-refresh clears the stale hold now and only changes the selection.
    await setClaude(10, new Date(fallbackReset).toISOString())
    await api(held + "/command", {name:"quota-refresh", text:""})
    assert.equal((await api(held)).model?.providerID, "quota-backup")
    await delay(500)
    assert.equal(attempts(), 0, "refresh must not create or resume work")
    assert.match((await status(heldID)).output.text, /Next request  fallback/)

    // /quota-pause bypasses the plugin's limits for every session in this location.
    await setClaude(95, new Date(fallbackReset).toISOString())
    await delay(1100)
    await api(held + "/command", {name:"quota-pause", text:""})
    const paused = await status(heldID)
    assert.match(paused.output.text, /Routing paused/)
    assert.match(paused.output.text, /Usage not measured while paused/)
    await api(held + "/prompt", {text:"Return one short sentence while paused."})
    await api("experimental/" + held + "/wait", {})
    assert.ok(backupAttempts > 0, "a paused plugin must not block dispatch")
    assert.equal((await api(held)).model?.providerID, "quota-backup", "the selected model stays while paused")

    // /quota-resume restores routing against a fresh reading; nothing is resumed or queued.
    const beforeResume = attempts()
    await api(held + "/command", {name:"quota-resume", text:""})
    assert.match((await status(heldID)).output.text, /Next request  blocked/)
    await delay(500)
    assert.equal(attempts(), beforeResume)
    await api(held + "/prompt", {text:"Return one short sentence after resuming."})
    await api("experimental/" + held + "/wait", {})
    assert.equal(attempts(), beforeResume, "routing blocks dispatch again after resume")
    assert.equal((await api(first)).model?.providerID, "quota-backup")
    console.log("Passed on " + version.stdout.trim() + ". Refresh, pause and resume changed only selection and admission, with no continuation.")
  }

  async function testLegacy() {
    const path = await session("Quota threshold smoke")
    async function admit(used, expected, reset) {
      const meter = limits(used, 10, Date.now())
      if (reset) meter.rateLimits.primary.resetsAt = reset
      await writeFile(meterFile, JSON.stringify(meter))
      await api(path + "/prompt", { text: "quota smoke " + used, resume: false })
      assert.equal((await api(path)).model?.providerID, expected, `selection after ${used}%`)
    }
    await admit(79, "quota-primary")
    await delay(1100)
    const reset = Math.ceil(Date.now() / 1000) + 5
    await admit(80, "quota-backup", reset)
    await admit(10, "quota-backup")
    await delay(Math.max(0, reset * 1000 - Date.now()) + 50)
    await admit(79, "quota-primary")
    assert.equal(healthChecks, 0)
    assert.equal(primaryAttempts + backupAttempts, 0)

    const active = await session("Provider failure smoke")
    await api(active + "/prompt", { text: "Reply with one short sentence." })
    const deadlineForBackup = Date.now() + 30000
    while (!backupAttempts && Date.now() < deadlineForBackup) await delay(100)
    assert.ok(primaryAttempts > 0 && backupAttempts > 0, "the same prompt must reach the backup after a primary 429")
    await api("experimental/" + active + "/wait", {})
    assert.equal((await api(active)).model?.providerID, "quota-backup")
    const messages = await api(active + "/message")
    assert.ok(messages.some(m => m.type === "assistant" && m.model.providerID === "quota-backup" &&
      m.content.some(part => part.type === "text" && part.text.includes("Recovered on backup."))),
      "the backup reply must be recorded on the same session")
    // The 429 here happened at 79%, independently of the dated account hold.
    await delay(3100)
    await api(active + "/prompt", { text: "Check provider recovery.", resume: false })
    assert.equal((await api(active)).model?.providerID, "quota-backup")
    ready = true
    await delay(1100)
    await api(active + "/prompt", { text: "Check provider recovery again.", resume: false })
    assert.equal((await api(active)).model?.providerID, "quota-primary")
    assert.equal(healthChecks, 2)
    // The control commands are registered in legacy mode too.
    await api(path + "/command", { name: "quota-pause", text: "" })
    await admit(95, "quota-primary")
    await api(path + "/command", { name: "quota-resume", text: "" })
    assert.equal((await api(path)).model?.providerID, "quota-backup", "resume reconciles against a fresh reading")
    assert.equal(healthChecks, 2, "commands never probe")
    console.log("Passed on " + version.stdout.trim() + ". Verified the recorded quota deadline without a model probe, a same-turn 429 fallback, and outage recovery.")
  }
  if (dual) await testBudgets()
  else await testLegacy()

  // Real child sessions (with no quota policy) must use the forced provider on
  // their first admitted prompt, and send an actual model call there.
  const parent = await session("Forced parent")
  const parentID = decodeURIComponent(parent.slice("session/".length))
  const before = primaryAttempts + backupAttempts
  await api(parent + "/command", { name: "quota-switch", text: "quota-backup/demo" })
  assert.equal((await api(parent)).model?.providerID, "quota-backup")
  assert.equal(primaryAttempts + backupAttempts, before, "switch does not launch work")
  const childInfo = await api("session", { parentID, title: "Forced child", agent: "quota_child",
    model: { providerID: "quota-primary", id: "demo" } })
  const childPath = "session/" + encodeURIComponent(childInfo.id)
  const oldBackup = backupAttempts
  await api(childPath + "/prompt", { text: "Reply with one sentence." })
  await api("experimental/" + childPath + "/wait", {})
  assert.equal((await api(childPath)).model?.providerID, "quota-backup")
  assert.ok(backupAttempts > oldBackup, "child's primary request reaches the forced provider")
  const childMessages = await api(childPath + "/message")
  assert.ok(childMessages.some(m => m.type === "assistant" && m.model?.providerID === "quota-backup" &&
    m.content?.some(part => part.type === "text" && part.text.includes("Recovered on backup."))))
  await api(parent + "/command", { name: "quota-pause", text: "" })
  await api(childPath + "/prompt", { text: "Verify restored native selection.", resume: false })
  assert.equal((await api(childPath)).model?.providerID, "quota-primary")
  assert.equal((await api(parent)).model?.providerID, "quota-primary")
  console.log("Forced-routing smoke passed for a child session and native restoration.")
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill()
    const force = setTimeout(() => child.kill("SIGKILL"), 1500)
    try { await stopped } finally { clearTimeout(force) }
  }
  if (upstream.listening) await closeServer(upstream)
  await rm(dir, { recursive: true, force: true })
}
