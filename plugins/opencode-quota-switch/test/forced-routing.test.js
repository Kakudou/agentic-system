import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { harness, sol, terra, backupModel, limits } from "./fixtures.js"
import { modelKey } from "../src/config.js"

const plan = JSON.parse(await readFile(new URL("../examples/opencode-legacy.json", import.meta.url)))
const budgets = structuredClone(plan.plugins[0].options)
for (const budget of Object.values(budgets.budgets)) delete budget.windows.daily
const pauseKey = "quota-pause/" + encodeURIComponent("/shogi")
const run = (h, name, text = "", sessionID = "s") => h.commands.get(name).execute({ sessionID, prompt: { text } })
const dispatch = async (h, id, model, kind = "primary") => {
  const event = { sessionID: id, model, kind }
  await h.hooks["session.experimental.model.resolve"](event)
  return event.model
}

for (const [mode, options] of [["legacy", {}], ["budget", budgets], ["no policies", { agents: {} }]]) {
  test(`${mode}: forced provider applies to existing and new child sessions, bypasses quota, restores native selections`, async () => {
    const h = await harness(options)
    const target = { providerID: "alternative", id: "local-test", variant: "fast" }
    h.catalog.push({ ...target, variants: ["fast"] })
    h.sessions.set("child", { agent: "kakugyo", model: terra, parentID: "s" })
    const before = [h.reads, h.claudeReads]
    await run(h, "quota-switch", "alternative/local-test#fast")
    assert.deepEqual(h.sessions.get("s").model, target)
    assert.deepEqual(h.stored.get(pauseKey).forced, target)
    await h.prompt("child")
    h.sessions.set("new", { agent: "unmanaged", model: backupModel, parentID: "s" })
    await h.prompt("new")
    assert.deepEqual(h.sessions.get("child").model, target)
    assert.deepEqual(h.sessions.get("new").model, target)
    assert.equal(h.sessions.get("child").agent, "kakugyo")
    assert.deepEqual(await dispatch(h, "new", target), target)
    assert.deepEqual(await h.retry(target, 429, true, "new"), { retry: true, delay: 2000 })
    h.result = limits(99, 99)
    await h.tool("child")
    assert.deepEqual([h.reads, h.claudeReads], before)
    assert.match((await h.rpc.get("quota-switch").status({})).text, /Routing forced.*\nSelected  alternative\/local-test#fast/)
    await h.reload()
    await h.prompt("child")
    assert.deepEqual(h.sessions.get("child").model, target)
    await run(h, "quota-pause")
    assert.deepEqual(h.sessions.get("s").model, sol)
    assert.deepEqual(h.sessions.get("child").model, terra)
    assert.deepEqual(h.sessions.get("new").model, backupModel)
    assert.equal(h.stored.get(pauseKey).forced, undefined)
    assert.equal([...h.stored.keys()].filter(k => k.startsWith("quota-forced/")).length, 0)
  })
}

test("forced dispatch rejects a stale cross-provider request and substitutes a same-provider model", async () => {
  const h = await harness()
  await run(h, "quota-switch", modelKey(terra) + "#high")
  assert.deepEqual(await dispatch(h, "s", sol), terra)
  await run(h, "quota-switch", modelKey(backupModel))
  await assert.rejects(dispatch(h, "s", sol), /Forced model changed before dispatch/)
  assert.deepEqual(await h.retry(sol, { message: "[quota-switch] Forced model changed before dispatch." }), { retry: false })
  assert.deepEqual(await dispatch(h, "s", backupModel), backupModel)
  assert.deepEqual(await dispatch(h, "s", sol, "title"), sol)
})

test("invalid model and known invalid variant leave routing mode unchanged", async () => {
  const h = await harness()
  h.catalog.push({ providerID: "x", id: "y", variants: ["fast"] })
  for (const text of ["invalid", "missing/model", "x/y#unknown", "list"]) await run(h, "quota-switch", text)
  assert.equal(h.stored.has(pauseKey), false)
  assert.deepEqual(h.changes, [])
})

test("repeated force switches preserve the original fallback ownership and resume reevaluates quota", async () => {
  const h = await harness()
  h.result = limits(99, 99)
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  await run(h, "quota-switch", modelKey(terra) + "#high")
  await run(h, "quota-switch", modelKey(sol) + "#medium")
  await run(h, "quota-switch", modelKey(backupModel))
  h.result = limits(10, 10)
  // Legacy recovery may wait for its normal healthcheck; use a native, healthy session instead.
  await run(h, "quota-pause")
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.deepEqual(h.stored.get("session/s").original, sol)
  await run(h, "quota-resume")
  assert.equal(h.stored.has(pauseKey), false)
})

test("resume restores a managed primary and evaluates automatic routing again", async () => {
  const h = await harness()
  await run(h, "quota-switch", modelKey(terra) + "#high")
  h.result = limits(99, 99)
  await run(h, "quota-resume")
  assert.deepEqual(h.sessions.get("s").model, backupModel)
  assert.deepEqual(h.stored.get("session/s").original, sol)
  assert.equal(h.stored.has(pauseKey), false)
})

test("without storage scan, other sessions restore lazily on their next prompt", async () => {
  const h = await harness()
  h.ctx.storage.scan = undefined
  h.sessions.set("child", { agent: "kakugyo", model: terra })
  await run(h, "quota-switch", modelKey(backupModel))
  await h.prompt("child")
  await run(h, "quota-pause")
  assert.deepEqual(h.sessions.get("child").model, backupModel)
  await h.prompt("child")
  assert.deepEqual(h.sessions.get("child").model, terra)
})

test("switching agent while forced restores the new agent's native model", async () => {
  const h = await harness()
  await run(h, "quota-switch", modelKey(backupModel))
  h.sessions.get("s").agent = "kakugyo"
  await h.prompt()
  await run(h, "quota-pause")
  assert.deepEqual(h.sessions.get("s").model, terra)
})


test("a child born on the inherited forced model restores the parent's original model", async () => {
  const h = await harness()
  await run(h, "quota-switch", modelKey(backupModel))
  h.sessions.set("child", { agent: "unconfigured", model: backupModel, parentID: "s" })
  await h.prompt("child")
  h.sessions.set("grandchild", { agent: "unconfigured", model: backupModel, parentID: "child" })
  await h.prompt("grandchild")
  await run(h, "quota-pause")
  assert.deepEqual(h.sessions.get("child").model, sol)
  assert.deepEqual(h.sessions.get("grandchild").model, sol)
})

test("pause cancels a pending model catalog lookup, even if already paused", async () => {
  const h = await harness()
  await run(h, "quota-pause")
  let release
  const catalog = h.ctx.model.list
  h.ctx.model.list = () => new Promise(resolve => { release = resolve })
  const pending = run(h, "quota-switch", modelKey(backupModel))
  await run(h, "quota-pause")
  release(await catalog())
  await pending
  assert.equal(h.stored.get(pauseKey).forced, undefined)
  assert.deepEqual(h.sessions.get("s").model, sol)
})
