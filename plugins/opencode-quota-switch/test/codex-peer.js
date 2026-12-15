// Deterministic stdio peer for transport tests. Runs as a separate process.
import { createInterface } from "node:readline"
import { readFile } from "node:fs/promises"
const mode = process.argv[2]
const lines = createInterface({ input: process.stdin })
let phase = 0
for await (const line of lines) {
  const message = JSON.parse(line)
  if (phase === 0 && message.method === "initialize" && message.params.clientInfo.name === "opencode_quota_switch") {
    phase++
    if (mode === "timeout") continue
    if (mode === "oversize") { process.stdout.write("x".repeat(1100000)); continue }
    if (mode === "bad-json") { process.stdout.write("broken json\n"); continue }
    if (mode === "exit") process.exit(0)
    process.stdout.write('{"method":"test/notification","params":{}}\n')
    process.stdout.write('{"id":1,"res')
    setImmediate(() => process.stdout.write('ult":{"platformOs":"linux"}}\n'))
  } else if (phase === 1 && message.method === "initialized" && message.id === undefined) {
    phase++
  } else if (phase === 2 && message.method === "account/read" && message.params.refreshToken === false) {
    const account = mode === "no-account" ? null : {type:"chatgpt",email:"fixture@example.test",planType:"plus"}
    process.stdout.write(JSON.stringify({id:3,result:{account}}) + "\n")
    if (mode === "account-change") process.stdout.write('{"method":"account/updated","params":{"planType":"pro"}}\n')
  } else if (phase === 2 && message.method === "account/rateLimits/read" && message.params.excludeResetCreditDetails) {
    if (mode === "app-server" && process.env.QUOTA_SMOKE_FILE) {
      const result = JSON.parse(await readFile(process.env.QUOTA_SMOKE_FILE, "utf8"))
      process.stdout.write(JSON.stringify({ id: 2, result }) + "\n")
    } else if (mode === "rpc-error") {
      process.stdout.write('{"id":2,"error":{"code":-1,"message":"DO_NOT_EMIT_PRIVATE_DETAIL"}}\n')
    } else {
      process.stdout.write('{"id":2,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":82,"windowDurationMins":300},"secondary":{"usedPercent":3,"windowDurationMins":10080}}}}\n')
    }
    phase++
  } else {
    process.exitCode = 2
    break
  }
}
