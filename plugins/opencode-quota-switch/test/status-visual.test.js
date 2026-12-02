import test from "node:test"
import assert from "node:assert/strict"
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { composeReport, unavailableReport, windowRows } from "../src/status-view.js"
import { QuotaStatus, readStatus } from "../rpc.js"
import { presentQuotaDialog } from "../src/tui-status.js"

const run = promisify(execFile)
const cli = fileURLToPath(new URL("../quota-status.js", import.meta.url))
const fixture = composeReport([
  ...windowRows("5-hour", 10, 85, "23 Nov 2026, 16:44:15 CET"),
  ...windowRows("Weekly", 99, 90, "23 Nov 2026, 17:49:55 CET"),
])

test("usage bars distinguish unknown, empty, partial and full windows across custom cutoffs", () => {
  for (const [used, expectedFill, tone] of [
    [null, 0, "unknown"], [0, 0, "good"], [0.1, 1, "good"], [64.99, 12, "good"],
    [65, 12, "near"], [74.99, 13, "near"], [75, 14, "high"], [99, 17, "high"], [100, 18, "high"],
  ]) {
    const rows = windowRows("5-hour", used, 75, null)
    assert.equal(rows[0].runs[1].tone, tone)
    const bar = rows[1].runs.map(r => r.text).join("").split("  ")[0]
    assert.equal(bar.length, 18)
    assert.equal([...bar].filter(c => c === "█").length, expectedFill)
    if (used === null) {
      assert.equal(bar, "·".repeat(18))
      assert.equal(rows[0].runs[1].text, "Usage unknown")
    } else {
      assert.equal(bar.includes("·"), false)
      assert.ok(rows[0].runs[1].text.includes(used + "% used"))
    }
  }
})

test("rich terminal dialog wraps, scrolls and colors individual runs, with keyboard close", async () => {
  const node = tag => ({ tag, props: {}, children: [] })
  let tree, close = 0, handler, effect
  const size = { width: 48, height: 14 }
  const ui = {
    createElement: node,
    setProp: (target, name, value) => { target.props[name] = value },
    insertNode: (target, child) => target.children.push(child),
    insert: (target, text) => target.children.push(text),
    effect: fn => { effect = fn; fn() },
    useTerminalDimensions: () => () => size,
    useKeyboard: fn => { handler = fn },
  }
  const ctx = { theme: { text: { muted: "#888888" } }, ui: { dialog: {
    set: options => assert.equal(options.size, "large"),
    show: render => { tree = render() },
    clear: () => { close++ },
    alert: () => assert.fail("expected the colored dialog"),
  } } }
  await presentQuotaDialog(ctx, fixture, async () => ui)
  const body = tree.children.find(child => child.tag === "scrollbox")
  assert.equal(body.props.focused, true)
  assert.equal(body.props.scrollY, true)
  assert.equal(body.props.scrollX, false)
  assert.equal(body.props.height, 6)
  size.height = 30
  effect()
  assert.ok(body.props.height > 6)
  assert.ok(body.children.every(row => row.props.wrapMode === "word"))
  const spans = body.children.flatMap(row => row.children)
  const colorAt = text => spans.find(span => span.children[0] === text).props.style.fg
  assert.notEqual(colorAt("10% used · 90% left"), colorAt("99% used · 1% left"))
  assert.equal(colorAt("░".repeat(16)), "#888888")
  for (const name of ["up", "escape", "return"]) {
    let handled = false
    handler({ name, preventDefault() { handled = true } })
    assert.equal(handled, name !== "up")
  }
  assert.equal(close, 2)
})

test("text-only hosts retain complete bars and line breaks, including an unreachable status service", async () => {
  const report = await readStatus({ rpc() { throw new Error("private fixture") } })
  assert.ok(report.text.includes("Usage unknown"))
  assert.equal(report.rows.filter(row => row.kind === "bar").length, 2)
  assert.equal(report.text.includes("private fixture"), false)
  let alert
  await presentQuotaDialog({ ui: { dialog: {
    show() { assert.fail() }, set() { assert.fail() }, alert(value) { alert = value },
  } } }, fixture, async () => { throw new Error("older client") })
  assert.equal(alert.message, fixture.text)
  assert.match(alert.message, /cutoff 90% · reached\nResets/)
})

test("Desktop reads the same wire contract, colors the report and keeps provider strings as text", async () => {
  const exports = {}
  const document = { createElement(tag) {
    return { tag, style: {}, children: [], appendChild(child) { this.children.push(child) } }
  } }
  const command = Symbol("Command")
  const file = new URL("../status-client.cjs", import.meta.url)
  vm.runInNewContext(await readFile(file, "utf8"), { exports, document, require: () => ({ Command: command }) })
  assert.deepEqual(JSON.parse(JSON.stringify(exports.QuotaStatus)), QuotaStatus)
  const report = unavailableReport("<private-like fixture>")
  let action, options
  exports.default.setup({
    add(_, fn) { action = fn() }, sessions: { current: () => null },
    client: { rpc: () => ({ status: async () => report }) },
    dialogs: { open: render => render() }, ui: { Dialog: input => { options = input } },
  })
  await action.run()
  assert.equal(options.title, "Quota status")
  const body = options.children
  assert.equal(body.children[1].children[0].textContent, "<private-like fixture>")
  assert.ok(body.children[0].children[0].style.color)
  assert.match(body.style.cssText, /overflow:auto/)
  assert.equal(body.children.filter(row => row.children[0]?.textContent === "·".repeat(18)).length, 2)
})

test("the standalone diagnostic shows both unknown bars and the CLI failure even when piped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quota-visual-"))
  try {
    await assert.rejects(run(process.execPath, [cli, "codex"], { env: { ...process.env, PATH: dir } }), error => {
      assert.equal(error.code, 1)
      assert.match(error.stdout, /Codex unavailable: .*PATH/)
      assert.equal(error.stdout.split("·".repeat(18)).length - 1, 2)
      assert.doesNotMatch(error.stdout, /0% used|\x1b/)
      return true
    })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("the standalone diagnostic reports both providers with local dates and no assumed routing cutoff", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quota-visual-"))
  try {
    const reset = "2080-11-23T16:49:55Z"
    const claude = { rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 4, resets_at: reset }, seven_day: { utilization: 36, resets_at: reset },
    } }
    const codex = { rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Date.parse(reset)/1000 },
      secondary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: Date.parse(reset)/1000 } } }
    for (const [name, value] of [["claude", claude], ["codex", codex]]) {
      const peer = new URL("./" + name + "-peer.js", import.meta.url).href
      await writeFile(join(dir, name), "#!" + process.execPath + "\nimport(" + JSON.stringify(peer) + ")\n", { mode: 0o755 })
      await writeFile(join(dir, name + ".json"), JSON.stringify(value))
    }
    const { stdout } = await run(process.execPath, [cli, "--both"], { env: { ...process.env, PATH: dir,
      TZ: "Europe/Paris", QUOTA_SMOKE_FILE: join(dir, "codex.json"), QUOTA_CLAUDE_FIXTURE: join(dir, "claude.json") } })
    assert.match(stdout, /Claude subscription\n\n5-hour  4% used · 96% left/)
    assert.match(stdout, /Codex quota bucket codex\n\n5-hour  100% used · 0% left\n█{18}\n/)
    assert.match(stdout, /Weekly  99% used · 1% left\n█{17}░\nResets 23 Nov 2080, 17:49:55/)
    assert.doesNotMatch(stdout, /cutoff|\x1b/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
