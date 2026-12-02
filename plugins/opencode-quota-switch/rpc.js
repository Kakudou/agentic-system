import { kinds, tones, unavailableReport } from "./src/status-view.js"

const runSchema = {
  type: "object", required: ["text", "tone"], additionalProperties: false,
  properties: { text: { type: "string" }, tone: { type: "string", enum: tones } },
}
const rowSchema = {
  type: "object", required: ["kind", "runs"], additionalProperties: false,
  properties: { kind: { type: "string", enum: kinds }, runs: { type: "array", items: runSchema } },
}

export const QuotaStatus = {
  id: "quota-switch",
  methods: { status: {
    input: { type: "object", properties: { sessionID: { type: "string", minLength: 1 },
      timeZone: { type: "string", maxLength: 128 } }, additionalProperties: false },
    output: { type: "object", properties: { text: { type: "string" }, rows: { type: "array", items: rowSchema } },
      required: ["text"], additionalProperties: false },
  } },
  events: { notice: { schema: { type: "object", required: ["sessionID", "message"], additionalProperties: false,
    properties: { sessionID: { type: "string" }, message: { type: "string" } } } } },
}

export async function readStatus(client, sessionID, location) {
  try {
    const input = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    if (sessionID) input.sessionID = sessionID
    return await client.rpc(QuotaStatus).status(input, { location })
  } catch {
    return unavailableReport("Quota status is unavailable on this server. Check the plugin is loaded, or run quota-status.js --both on the server.")
  }
}

// Older TUI entries can still consume the plain-text report.
export async function displayStatus(client, sessionID, location, present) {
  const report = await readStatus(client, sessionID, location)
  await present(report.text)
}
