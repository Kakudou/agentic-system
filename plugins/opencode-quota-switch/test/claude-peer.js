import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
const mode = process.argv[2]
if (mode === "auth") {
  assert.equal(process.argv[3],"status")
  console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",email:"fixture@example.test",orgId:"fixture-org"}))
  process.exit(0)
}
if (process.env.QUOTA_CLAUDE_FIXTURE && mode !== "-p") process.exit(1)
let payload = ""
for await (const part of process.stdin) payload += part
const cmd = JSON.parse(payload)
assert.deepEqual(cmd, { type: "control_request", request_id: "quota-switch-usage",
  request: { subtype: "get_usage", skip_behaviors: true } })
if (mode === "timeout") await new Promise(done => setTimeout(done, 10000))
process.stdout.write(JSON.stringify({ type: "system" }) + "\n")
const response = { type: "control_response", response: { request_id: cmd.request_id, subtype: "success",
  response: { subscription_type: "max", rate_limits_available: mode === "ok", rate_limits: {
    five_hour: { utilization: 85, resets_at: "2026-11-22T00:00:00Z" },
    seven_day: { utilization: 55, resets_at: "2026-11-27T00:00:00Z" },
  } } } }
if (mode === "-p" && process.env.QUOTA_CLAUDE_FIXTURE) {
  response.response.response = JSON.parse(await readFile(process.env.QUOTA_CLAUDE_FIXTURE, "utf8"))
}
process.stderr.write("private fixture detail")
process.stdout.write(JSON.stringify(response) + "\n")
