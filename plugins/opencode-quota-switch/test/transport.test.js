import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { readCodexLimits } from "../src/codex.js"
import { harness, backupModel } from "./fixtures.js"

const peer = fileURLToPath(new URL("./codex-peer.js", import.meta.url))
function transport(mode, options = {}) {
  return readCodexLimits({ timeoutMs: 3000, ...options, spawnProcess(command, args, spawnOptions) {
    assert.equal(command, "codex")
    assert.deepEqual(args, ["app-server", "--listen", "stdio://"])
    assert.equal(spawnOptions.shell, false)
    return spawn(process.execPath, [peer, mode], spawnOptions)
  } })
}

test("real pipes, fragmented JSON, and interleaved notifications drive the complete routing path", async () => {
  const h = await harness()
  h.reader = () => transport("success")
  await h.prompt()
  assert.deepEqual(h.sessions.get("s").model, backupModel)
})

for (const [mode, expected] of [
  ["rpc-error", /could not read plan quota/], ["exit", /closed before/],
  ["bad-json", /invalid JSON/], ["oversize", /size limit/],
]) {
  test("the transport handles " + mode, async () => {
    await assert.rejects(transport(mode), (error) => {
      assert.match(error.message, expected)
      assert.doesNotMatch(error.message, /DO_NOT_EMIT_PRIVATE_DETAIL/)
      return true
    })
  })
}
test("timeouts and unload aborts terminate the quota reader", async () => {
  await assert.rejects(transport("timeout", { timeoutMs: 120 }), /timed out/)
  const controller = new AbortController()
  const request = transport("timeout", { signal: controller.signal })
  controller.abort()
  await assert.rejects(request, /cancelled/)
  await assert.rejects(transport("timeout", { signal: controller.signal }), /cancelled/)
})

test("a missing Codex executable produces an actionable bounded failure", async () => {
  await assert.rejects(readCodexLimits({
    spawnProcess: (_command, args, options) => spawn("/nonexistent/opencode-quota-test/codex", args, options),
  }), /missing from the OpenCode server's PATH/)
})

test("Codex automatic transport reads identity and quota using one RPC process", async () => {
  const result = await transport("success", { identify:true })
  assert.match(result.quotaAccount,/^[a-f0-9]{64}$/)
  assert.equal(result.rateLimits.primary.usedPercent,82)
  assert.doesNotMatch(JSON.stringify(result),/fixture@example/)
  assert.equal((await transport("no-account",{identify:true})).quotaAccount,null)
  await assert.rejects(transport("account-change",{identify:true}),/account changed during quota lookup/)
})
