import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { MeterError } from "./sources.js"
import { accountFingerprint } from "./account.js"

// One short-lived stdio connection. The only account operation is a quota read.
export function readCodexLimits({ timeoutMs = 6000, signal, identify = false, spawnProcess = spawn } = {}) {
  if (signal?.aborted) return Promise.reject(new MeterError("Quota check cancelled"))
  return new Promise((resolve, reject) => {
    const child = spawnProcess("codex", ["app-server", "--listen", "stdio://"], {
      cwd: tmpdir(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell: false,
    })
    let settled = false
    let initialized = false
    let quotaAccount = null
    let gotAccount = !identify
    let changed = false
    let buffer = ""
    let bytes = 0
    let forceKill
    const cancel = () => finish(new MeterError("Quota check cancelled"))
    const timer = setTimeout(() => finish(new MeterError("Codex quota check timed out")), timeoutMs)
    signal?.addEventListener("abort", cancel, { once: true })

    function finish(error, result) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      child.stdin.end()
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill()
        forceKill = setTimeout(() => child.kill("SIGKILL"), 500)
        forceKill.unref()
      }
      if (error) reject(error)
      else resolve(result)
    }

    function send(message) {
      child.stdin.write(JSON.stringify(message) + "\n")
    }

    function receive(message) {
      if (message?.id === 1 && !initialized && !message.method) {
        if (!message.result || message.error) return finish(new MeterError("Codex initialization failed"))
        initialized = true
        send({ method: "initialized" })
        if (identify) send({ id: 3, method: "account/read", params: { refreshToken: false } })
        else send({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } })
      } else if (message?.id === 3 && identify && !gotAccount && !message.method) {
        quotaAccount = accountFingerprint("codex", message.result?.account)
        gotAccount = true
        send({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } })
      } else if (message?.method === "account/updated" && identify && gotAccount) {
        changed = true
      } else if (message?.id === 2 && initialized && !message.method) {
        if (!message.result || message.error) {
          return finish(new MeterError("Codex could not read plan quota. Check the CLI's ChatGPT login."))
        }
        if (changed) return finish(new MeterError("Codex account changed during quota lookup; retry the reading."))
        finish(null, identify ? { ...message.result, quotaAccount } : message.result)
      } else if (message?.id !== undefined && message.method) {
        send({ id: message.id, error: { code: -32601, message: "Client method unavailable" } })
      }
    }

    child.once("error", (error) => finish(new MeterError(error.code === "ENOENT"
      ? "Codex CLI is missing from the OpenCode server's PATH" : "Could not start Codex CLI")))
    child.once("close", () => {
      finish(new MeterError("Codex closed before returning quota"))
      clearTimeout(forceKill)
    })
    child.stdin.on("error", () => finish(new MeterError("Codex input closed before returning quota")))
    child.stdout.on("error", () => finish(new MeterError("Could not read Codex output")))
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      if (settled) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > 1024 * 1024) return finish(new MeterError("Codex response exceeded the size limit"))
      buffer += chunk
      let newline
      while (!settled && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        let message
        try { message = JSON.parse(line) }
        catch { return finish(new MeterError("Codex returned invalid JSON")) }
        receive(message)
      }
    })
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "opencode_quota_switch", title: "OpenCode Quota Switch", version: "0.7.0" },
      capabilities: { experimentalApi: false },
    } })
  })
}
