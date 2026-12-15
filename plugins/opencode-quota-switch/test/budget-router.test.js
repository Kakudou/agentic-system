import test from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { execFile } from "node:child_process"
import { modelKey, modelRef, settings } from "../src/config.js"
import { readClaudeLimits, readClaudeBucket } from "../src/claude.js"
import { MeterError } from "../src/sources.js"
import { harness, limits, epoch } from "./fixtures.js"

const plan = JSON.parse(await readFile(new URL("../examples/opencode-legacy.json", import.meta.url)))
const options = structuredClone(plan.plugins[0].options)
// Regression suite for the original two-tier policy, with the new optional daily cap disabled.
for (const budget of Object.values(options.budgets)) delete budget.windows.daily
const m = value => modelRef(value)
const p = id => m(plan.agents[id].model)
const f = id => m(options.agents[id].fallback)
const status = (h, sessionID, timeZone = "UTC") => h.rpc.get("quota-switch").status({ sessionID, timeZone })
const claude = (s = 10, w = 20, at = epoch, scoped = []) => ({
  subscription_type: "max", rate_limits_available: true, rate_limits: {
    five_hour: { utilization: s, resets_at: new Date(at + 18000000).toISOString() },
    seven_day: { utilization: w, resets_at: new Date(at + 604800000).toISOString() },
    model_scoped: scoped,
  },
})
async function setup(extra = {}) {
  const h = await harness({ ...options, ...extra })
  h.claudeResult = claude()
  for (const id of Object.keys(plan.agents)) {
    h.agentModels.set(id, p(id))
    h.sessions.set(id, { agent: id, model: p(id) })
    h.catalog.push(p(id), f(id))
  }
  h.current = id => h.sessions.get(id).model
  h.dispatch = (id, kind = "primary", model = h.current(id)) =>
    h.hooks["session.experimental.model.resolve"]({ sessionID: id, model, kind })
  h.command = (name, id) => h.commands.get(name).execute({ sessionID: id, prompt: { text: "" } })
  return h
}

test("all shipped presets use the two subscription providers for both primary and fallback models", async () => {
  const directory = new URL("../examples/", import.meta.url)
  const supported = new Set(["openai", "claude-agent"])
  const files = (await readdir(directory)).filter(name => name.endsWith(".json"))
  assert.ok(files.includes("opencode.json"))
  for (const file of files) {
    const preset = JSON.parse(await readFile(new URL(file, directory), "utf8"))
    const plugin = preset.plugins.find(entry => entry.package === "./plugins/opencode-quota-switch")
    assert.ok(plugin, file + " must configure the quota plugin")
    assert.deepEqual(Object.keys(plugin.options.budgets).sort(), [...supported].sort())
    for (const provider of Object.keys(preset.providers ?? {})) assert.ok(supported.has(provider), provider)
    const models = [preset.model, ...Object.values(preset.agents).map(agent => agent.model),
      ...Object.values(plugin.options.agents).map(agent => agent.fallback)]
    for (const model of models) assert.ok(supported.has(modelRef(model).providerID), file + " uses " + model)
  }
})

test("the cloud preset preserves all eight primary/fallback assignments and efforts", async () => {
  const expected = [
    ["osho","openai/gpt-6.2-sol#medium","claude-agent/sonnet#medium"],
    ["kinsho","claude-agent/sonnet#high","openai/gpt-6.2-sol#high"],
    ["kakugyo","claude-agent/opus#xhigh","openai/gpt-6.2-astra#xhigh"],
    ["fuhyo","claude-agent/opus#high","openai/gpt-6.2-astra#high"],
    ["ginsho","openai/gpt-6.2-astra#high","claude-agent/opus#high"],
    ["keima","openai/gpt-6.2-astra#xhigh","claude-agent/opus#xhigh"],
    ["kyosha","openai/gpt-6.2-sol#medium","claude-agent/sonnet#high"],
    ["hisha","openai/gpt-6.2-sol#low","claude-agent/sonnet#medium"],
  ]
  assert.equal(plan.plugins[0].package, "./plugins/opencode-quota-switch")
  assert.equal(plan.default_agent, "osho")
  assert.equal(expected.length, Object.keys(plan.agents).length)
  for (const [id, primary, fallback] of expected) {
    assert.equal(plan.agents[id].model, primary)
    assert.equal(options.agents[id].fallback, fallback)
  }
  const h = await setup()
  await Promise.all(expected.map(([id]) => h.prompt(id)))
  assert.deepEqual([h.reads, h.claudeReads, h.changes.length], [1, 1, 0])
  h.tick(60000)
  h.claudeResult = claude(85, 12)
  await Promise.all(expected.map(([id]) => h.prompt(id)))
  for (const [id] of expected) assert.deepEqual(h.current(id), p(id).providerID === "openai" ? p(id) : f(id))
  assert.deepEqual([h.reads, h.claudeReads], [2, 2])
})

test("status previews a fallback and both subscription meters with cutoffs and local reset times", async () => {
  const h = await setup()
  h.claudeResult = claude(86.25, 31, epoch, [{display_name:"Opus", utilization:42,
    resets_at: new Date(epoch + 400000).toISOString()}])
  h.result = limits(23, 54); h.result.rateLimits.planType = "plus"
  const [a, b] = await Promise.all([status(h,"fuhyo","Europe/Paris"), status(h,"fuhyo","Europe/Paris")])
  assert.deepEqual(a,b)
  for (const part of ["Selected  claude-agent/opus#high", "Next request  fallback · openai/gpt-6.2-astra#high",
    "Claude Max (claude-agent)", "ChatGPT Plus / Codex (openai)", "Opus weekly  42% used"]) assert.ok(a.text.includes(part),part)
  assert.match(a.text,/5-hour  86\.25% used · 13\.75% left\n[█░]+  cutoff 85% · reached/)
  assert.match(a.text,/Weekly  54% used · 46% left\n[█░]+  cutoff 90%/)
  assert.match(a.text,/Resets 20 Nov 2026, 06:00:00 (?:CET|GMT\+1)/)
  assert.deepEqual([h.reads,h.claudeReads,h.changes.length,h.probes.length,h.stored.size],[1,1,0,0,0])
  await h.prompt("fuhyo")
  assert.deepEqual(h.current("fuhyo"),f("fuhyo"))
  assert.deepEqual([h.reads,h.claudeReads],[1,1])
})

test("status respects dated holds, covers both exhausted providers, and never creates or clears holds", async () => {
  const h = await setup()
  h.claudeResult = claude(86,20)
  await h.prompt("fuhyo")
  h.tick(61000)
  h.claudeResult = claude(5,10,h.at)
  h.result = limits(100,15,h.at)
  const state = structuredClone([...h.stored])
  const result = await status(h,"fuhyo")
  assert.match(result.text,/Selected  openai\/gpt-6.2-astra#high/)
  assert.match(result.text,/Next request  blocked/)
  assert.match(result.text,/Primary blocked\n  5h 86%/)
  assert.match(result.text,/Primary on hold until/)
  assert.match(result.text,/Fallback blocked\n  5h 100%/)
  assert.match(result.text,/Automatic routing held until/)
  assert.deepEqual([...h.stored],state)
})

test("status reflects failure of just one meter without exposing raw errors and has no reserve or job rows", async () => {
  const h = await setup()
  h.claudeResult = claude(87,40)
  await h.prompt("fuhyo")
  const state = structuredClone([...h.stored])
  const report = await status(h,"fuhyo")
  assert.match(report.text,/Next request  fallback/)
  assert.doesNotMatch(report.text,/Reserve|Job queued|Job paused/)
  assert.deepEqual([...h.stored],state)
  h.tick(61000); h.claudeResult = new Error("secret fixture noise")
  const partial = await status(h,"fuhyo","invalid-zone")
  assert.match(partial.text,/Quota meter unavailable: claude/)
  assert.match(partial.text,/5-hour  10% used/); assert.doesNotMatch(partial.text,/secret fixture noise/)
  assert.doesNotMatch(partial.text,/Reserve|Job queued/)
  assert.match(partial.text,/UTC/)
})

test("status covers a location overview, unmanaged sessions, a custom cutoff and an optional Codex bucket", async () => {
  const budgets = structuredClone(options.budgets)
  budgets.openai.switchAt = 75
  budgets.openai.modelBuckets = { "gpt-6.2-astra":"astra-limit" }
  const h = await setup({budgets})
  h.result = limits(11,12)
  h.result.rateLimitsByLimitId = { "astra-limit":{limitId:"astra-limit",secondary:{
    usedPercent:92,windowDurationMins:10080,resetsAt:epoch/1000+600}} }
  const overview = await status(h,undefined)
  assert.match(overview.text,/11% used · 89% left\n[█░]+  cutoff 75%/); assert.match(overview.text,/astra-limit Weekly  92% used/)
  assert.doesNotMatch(overview.text,/Next request/)
  h.sessions.set("loose",{agent:"unmanaged",model:p("osho")})
  assert.match((await status(h,"loose")).text,/Agent unmanaged has no configured fallback/)
  assert.match((await status(h,"keima")).text,/Next request  fallback/)
  const legacy = await harness()
  assert.match((await status(legacy,"s")).text,/No shared subscription budgets/)
})
test("primary wins on either side below the cutoffs, including 89% weekly", async () => {
  const h = await setup()
  h.claudeResult = claude(84.9, 89.9)
  h.result = limits(84, 89)
  await h.prompt("osho"); await h.prompt("fuhyo")
  assert.equal(h.changes.length, 0)
  h.tick(60000); h.result = limits(12, 90)
  await h.prompt("osho")
  assert.deepEqual(h.current("osho"), f("osho"))
})
test("both candidates are blocked at dispatch, including backup, restart and auxiliary requests", async () => {
  const h = await setup()
  h.claudeResult = claude(85, 22)
  await h.prompt("fuhyo")
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  h.tick(61000); h.result = limits(10, 90)
  await h.tool("fuhyo")
  await assert.rejects(h.dispatch("fuhyo"), error =>
    /fuhyo blocked\./.test(error.message) && !/paused/.test(error.message) &&
    error.message.endsWith("Use /quota-refresh after an external reset, or /quota-pause to bypass plugin limits."))
  const reads = [h.reads, h.claudeReads]
  await h.reload()
  for (const kind of ["primary","compaction","title","generate"]) await assert.rejects(h.dispatch("fuhyo", kind), /blocked/)
  assert.deepEqual([h.reads, h.claudeReads], reads)
  assert.equal(h.probes.length, 0)
})
test("the removed reserve commands are not registered and only the four control commands remain", async () => {
  const h = await setup()
  assert.deepEqual([...h.commands.keys()].sort(), ["quota-pause", "quota-refresh", "quota-resume", "quota-switch"])
})
test("a 100% window is an ordinary dated hold: one sample, kept across restart until the reported deadline", async () => {
  const h = await setup()
  h.claudeResult = claude(100, 42)
  await h.prompt("kakugyo")
  assert.equal(h.claudeReads, 1, "no second sampling for a separate hard rule")
  assert.equal([...h.stored.keys()].filter(k => k.startsWith("quota-reset/")).length, 1, "only the normal-rule hold is journaled")
  await h.reload()
  h.claudeResult = claude(23, 10)
  const seen = h.claudeReads
  await h.prompt("kakugyo"); assert.deepEqual(h.current("kakugyo"), f("kakugyo"))
  assert.equal(h.claudeReads, seen)
  h.tick(18000001); h.claudeResult = claude(20, 31, h.at)
  await h.prompt("kakugyo"); assert.deepEqual(h.current("kakugyo"), p("kakugyo"))
})
test("an unavailable effort is ineligible even if its model is enabled", async () => {
  const h = await setup()
  for (const entry of h.catalog) if (modelKey(entry) === modelKey(p("kakugyo"))) entry.variants = [{id:"medium"}]
  await h.prompt("kakugyo"); assert.deepEqual(h.current("kakugyo"), f("kakugyo"))
  assert.match((await status(h,"kakugyo")).text, /effort xhigh unavailable/)
})
test("reported Opus-specific cap leaves Sonnet usable, independent of its role as a primary or fallback", async () => {
  const h = await setup()
  h.claudeResult = claude(22, 21, epoch, [{ display_name: "Opus", utilization: 90, resets_at: new Date(epoch + 300000).toISOString() },
    { display_name: "Fable", utilization: 100 }])
  await h.prompt("kakugyo"); await h.prompt("kinsho")
  assert.deepEqual(h.current("kakugyo"), f("kakugyo")); assert.deepEqual(h.current("kinsho"), p("kinsho"))
  h.tick(60000); h.result = limits(85, 25)
  await h.prompt("ginsho"); await h.prompt("osho")
  await assert.rejects(h.dispatch("ginsho"), /Opus weekly/)
  assert.deepEqual(h.current("osho"), f("osho"))
  h.tick(240001); h.claudeResult = claude(21, 20, h.at)
  await h.prompt("kakugyo"); assert.deepEqual(h.current("kakugyo"), p("kakugyo"))
  assert.equal(h.probes.length, 0)
})
test("missing or stale telemetry cannot authorize a fallback", async () => {
  const h = await setup()
  h.claudeResult = new Error("offline")
  await h.prompt("kinsho"); assert.deepEqual(h.current("kinsho"), f("kinsho"))
  h.result = new Error("offline")
  h.tick(60000); await h.prompt("kinsho")
  await assert.rejects(h.dispatch("kinsho"), /blocked.*unavailable/)
  h.tick(10001); h.claudeResult = claude(5, 8, h.at)
  h.claudeResult.rate_limits.five_hour.resets_at = new Date(h.at - 1).toISOString()
  await assert.rejects(h.dispatch("kinsho"), /Missing current 5h/)
})
test("hard account flags and optional model-specific Codex buckets apply in both roles", async () => {
  const h = await setup()
  h.result = { ...limits(20, 35), ordinaryUsageAllowed: false }; await h.prompt("osho")
  assert.deepEqual(h.current("osho"), f("osho"))
  h.tick(60001)
  const astra = p("keima").id
  h.result = limits(22, 33); h.result.rateLimitsByLimitId = { [astra]: {
    limitId: astra, secondary: { usedPercent: 91, windowDurationMins: 10080, resetsAt: epoch / 1000 + 999 },
  } }
  await h.prompt("keima"); await h.prompt("osho")
  assert.deepEqual(h.current("keima"), f("keima")); assert.deepEqual(h.current("osho"), p("osho"))
  const configured = structuredClone(options.budgets)
  configured.openai.modelBuckets = { [astra]: "custom" }
  const other = await setup({ budgets: configured })
  await other.prompt("ginsho"); assert.deepEqual(other.current("ginsho"), f("ginsho"), "the mapped bucket is required")
})
test("a real pre-dispatch failure retries once on an eligible alternate, even when routing is reversed", async () => {
  const h = await setup()
  const id = "kakugyo"
  await h.prompt(id)
  assert.deepEqual(await h.retry(p(id), 429, true, id), { retry: true, delay: 0 })
  assert.deepEqual(h.current(id), f(id))
  assert.deepEqual(await h.retry(f(id), 429, true, id), { retry: false })
  await assert.rejects(h.dispatch(id), /blocked/)
  h.tick(120001)
  await h.prompt(id); assert.deepEqual(h.current(id), p(id)); assert.equal(h.probes.length, 0)
})
test("preserve Retry-After and avoid replay of partial failures", async () => {
  const h = await setup()
  const id = "ginsho"
  await h.hooks["session.http.response"]({ sessionID:id, kind:"primary", model:p(id), response:new Response(null,
    { status:503, headers:{"retry-after":"300"} }) })
  assert.deepEqual(await h.retry(p(id), {type:"provider.internal", status:503}, false, id), { retry:false })
  assert.deepEqual(h.current(id), f(id))
  h.tick(130000)
  assert.match((await status(h,id)).text, /Primary blocked\n  HTTP 503/)
  h.tick(171000); await h.prompt(id); assert.deepEqual(h.current(id), p(id))
})
test("a dispatch-only cross-provider transition stops the stale call and prepares the next one", async () => {
  const h = await setup()
  h.claudeResult = claude(85, 18)
  await assert.rejects(h.dispatch("fuhyo"), /Selected openai\/gpt-6.2-astra/)
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  await h.dispatch("fuhyo")
})
test("a five-hour reset cannot release a still-blocked weekly allowance; the last reset needs current quota", async () => {
  const h = await setup()
  h.claudeResult = claude(86, 91)
  h.claudeResult.rate_limits.five_hour.resets_at = new Date(epoch + 5000).toISOString()
  h.claudeResult.rate_limits.seven_day.resets_at = new Date(epoch + 15000).toISOString()
  await h.prompt("fuhyo"); assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  const reads = h.claudeReads
  h.tick(6000); h.claudeResult = new Error("temporarily offline")
  await h.prompt("fuhyo"); assert.equal(h.claudeReads, reads)
  h.tick(10000); await h.prompt("fuhyo"); assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  h.tick(11000); h.claudeResult = claude(1, 2, h.at)
  await h.prompt("fuhyo"); assert.deepEqual(h.current("fuhyo"), p("fuhyo"))
})
test("unconfigured agents keep native behavior, commands never switch a manual selection, and an old route migrates", async () => {
  const h = await setup()
  h.sessions.set("outside", {agent:"unmanaged",model:p("osho")})
  h.result = limits(95, 99); await h.dispatch("outside")
  assert.equal(h.reads, 0)
  const old = m("custom/previous-model")
  h.sessions.get("fuhyo").model = old
  for (const name of ["quota-refresh", "quota-pause", "quota-resume"]) await h.command(name, "fuhyo")
  await h.command("quota-refresh", "outside")
  assert.deepEqual(h.current("fuhyo"), old)
  assert.deepEqual(h.current("outside"), p("osho"))
  h.sessions.get("kinsho").model = old
  h.stored.set("session/kinsho", {agent:"kinsho", fallback:old})
  await h.prompt("kinsho"); assert.deepEqual(h.current("kinsho"), p("kinsho"))
  assert.equal(h.stored.has("session/kinsho"), false)
})
test("invalid provider budgets and stale percentages cannot authorize spending", () => {
  for (const bad of [
    { openai: { meter: "missing" } }, { openai: { meter: "codex", resumeAt: 70 } },
    { openai: { meter: "codex", modelScopes: { m: "Foo" } } },
  ]) assert.throws(() => settings({ budgets:bad, agents:{a:{ fallback:"openai/m" }} }))
})
test("newer Claude window rows report utilization and active scope without confusing 0.85% with 85%", () => {
  const report = claude()
  report.rate_limits.limits = [
    {kind:"session",percent:0.85,resets_at:new Date(epoch + 30000).toISOString()},
    {kind:"weekly_scoped",percent:97,scope:{model:{display_name:"Claude Opus 5.5"}},resets_at:null},
  ]
  const sample = readClaudeBucket(report, "Opus", epoch)
  assert.equal(sample.fiveHour.used,0.85); assert.equal(sample.scopedRows[0].used,97)
  assert.equal(readClaudeBucket(report,"Sonnet",epoch).scopedRows,undefined)
})
test("Claude transport uses real pipes with exactly one quota control message and redacts CLI errors", async () => {
  const peer = fileURLToPath(new URL("./claude-peer.js", import.meta.url))
  const call = (mode, timeoutMs = 4000) => readClaudeLimits({timeoutMs,run:(command,args,opts,callback) => {
    assert.equal(command,"claude"); assert.ok(args.includes("--safe-mode")); assert.equal(opts.shell,false)
    return execFile(process.execPath,[peer,mode],opts,callback)
  }})
  const sample = await call("ok")
  assert.equal(sample.rate_limits.five_hour.utilization,85)
  await assert.rejects(call("missing"), e => /subscription quota/.test(e.message) && !/private fixture/.test(e.message))
  await assert.rejects(call("timeout",120), /did not answer/)
})

test("Ōshō's exhausted Codex session leads with Sonnet and the later of the two local resets", async () => {
  const h = await setup()
  h.at = Date.parse("2026-11-23T14:58:52Z")
  h.claudeResult = claude(4, 36, h.at)
  h.claudeResult.rate_limits.five_hour.resets_at = "2026-11-23T19:49:59Z"
  h.claudeResult.rate_limits.seven_day.resets_at = "2026-11-25T22:59:59Z"
  h.result = limits(100, 99, h.at)
  const account = h.result.rateLimits
  account.planType = "plus"
  account.rateLimitReachedType = "rate_limit_reached"
  account.primary.resetsAt = Date.parse("2026-11-23T15:44:15Z") / 1000
  account.secondary.resetsAt = Date.parse("2026-11-23T16:49:55Z") / 1000

  await h.prompt("osho")
  assert.deepEqual(h.current("osho"), f("osho"))
  const before = structuredClone([...h.stored])
  const report = await status(h, "osho", "Europe/Paris")
  assert.deepEqual([...h.stored], before)
  assert.match(report.text, /^Agent  osho\nNext request  fallback · claude-agent\/sonnet#medium\nPrimary on hold until 23 Nov 2026, 17:49:55 (?:CET|GMT\+1)/)
  assert.ok(report.text.indexOf("ChatGPT Plus") < report.text.indexOf("Claude Max"))
  assert.ok(report.text.indexOf("Claude Max") < report.text.indexOf("Routing details"))
  assert.match(report.text, /5-hour  100% used · 0% left\n█{18}  cutoff 85% · reached\nResets 23 Nov 2026, 16:44:15/)
  assert.match(report.text, /Weekly  99% used · 1% left\n█{17}░  cutoff 90% · reached\nResets 23 Nov 2026, 17:49:55/)
  assert.match(report.text, /5-hour  4% used · 96% left\n█░{17}  cutoff 85%/)
  assert.match(report.text, /Weekly  36% used · 64% left/)
  assert.equal((report.text.match(/claude-agent\/sonnet#medium/g) ?? []).length, 1)
  assert.doesNotMatch(report.text, /T\d\d:\d\d:.*Z|\x1b/)
})

test("a Codex transport diagnostic keeps both unknown bars, configured cutoffs and the working Claude meter", async () => {
  const h = await setup()
  const message = "Codex CLI is missing from the OpenCode server's PATH"
  h.reader = async () => { throw new MeterError(message) }
  const { text } = await status(h, undefined, "Europe/Paris")
  assert.equal(text.split(message).length - 1, 1)
  assert.match(text, /5-hour  Usage unknown\n·{18}  cutoff 85%\nReset unknown/)
  assert.match(text, /Weekly  Usage unknown\n·{18}  cutoff 90%\nReset unknown/)
  assert.match(text, /Claude Max \(claude-agent\)/)
  assert.match(text, /5-hour  10% used · 90% left/)
})

// A session on exactly the model this plugin recorded selecting stays managed after the agent's pair changes.
async function onRecordedFallback() {
  const h = await setup()
  // Claude over its cutoff with a 5h window that resets in one minute: fuhyo moves to its fallback.
  h.claudeResult = claude(86, 20, h.at - 18000000 + 60000)
  await h.prompt("fuhyo")
  assert.deepEqual(h.current("fuhyo"), f("fuhyo"))
  assert.deepEqual(h.stored.get("budget-session/fuhyo")?.selected, f("fuhyo"))
  // Then Claude recovers and OpenAI crosses its cutoff.
  h.tick(61000)
  h.claudeResult = claude(10, 20, h.at)
  h.result = limits(85, 20, h.at)
  return h
}
const label = model => modelKey(model) + (model.variant ? "#" + model.variant : "")
const unmanagedClause = agent => "This session is on neither " + agent + "'s primary (" + label(p(agent)) +
  ") nor its fallback (" + label(f(agent)) + "), so no automatic switch was attempted. " +
  "Switch to another model with /models, or to the primary or fallback to resume routing."

test("a session on its recorded selection is still routed after the agent's fallback changes", async () => {
  const h = await onRecordedFallback()
  h.ctx.options = { ...h.ctx.options, agents: { ...h.ctx.options.agents, fuhyo: { fallback: options.agents.kinsho.fallback } } }
  await h.reload()
  await h.prompt("fuhyo")
  assert.deepEqual(h.current("fuhyo"), p("fuhyo"))
  await h.dispatch("fuhyo")
  assert.deepEqual(h.current("fuhyo"), p("fuhyo"))
})

test("manual picks stay unmanaged and blocked: no saved record, or a pick other than the recorded selection", async () => {
  const h = await setup()
  h.result = limits(85, 20)
  const manual = p("ginsho")
  h.select(manual, "osho")
  await h.prompt("osho")
  assert.deepEqual(h.current("osho"), manual)
  await assert.rejects(h.dispatch("osho"), error => error.message.startsWith("[quota-switch] " + modelKey(manual) + " blocked. "))
  assert.deepEqual([h.current("osho"), h.changes.length], [manual, 0])

  const g = await onRecordedFallback()
  const other = p("osho")
  g.select(other, "fuhyo")
  const changes = g.changes.length
  await g.prompt("fuhyo")
  assert.deepEqual(g.current("fuhyo"), other)
  await assert.rejects(g.dispatch("fuhyo"), error => error.message.startsWith("[quota-switch] " + modelKey(other) + " blocked. "))
  assert.deepEqual([g.current("fuhyo"), g.changes.length], [other, changes])
})

test("the blocked message names an unmanaged session model and keeps the hint; managed auxiliary blocks do not", async () => {
  const h = await setup()
  h.result = limits(85, 20)
  const manual = p("ginsho")
  h.select(manual, "osho")
  await assert.rejects(h.dispatch("osho"), error => {
    return error.message.startsWith("[quota-switch] " + modelKey(manual) + " blocked. 5h 85% used (switch at 85%)") &&
      error.message.includes(" " + unmanagedClause("osho") + " ") &&
      error.message.includes("(openai/gpt-6.2-sol#medium)") && error.message.includes("(claude-agent/sonnet#medium)") &&
      error.message.endsWith(" Use /quota-refresh after an external reset, or /quota-pause to bypass plugin limits.") &&
      !error.message.includes("\n")
  })
  const k = await setup()
  k.result = limits(85, 20)
  await assert.rejects(k.dispatch("osho", "title"), error =>
    /^\[quota-switch\] openai\/gpt-6\.2-sol blocked\. /.test(error.message) && !error.message.includes("outside") &&
    !error.message.includes("neither") && !error.message.includes("no automatic switch") &&
    error.message.endsWith("Use /quota-refresh after an external reset, or /quota-pause to bypass plugin limits."))
})
