// Self-contained OpenCode Desktop entry. The terminal and server load the native ES modules.
Object.defineProperty(exports, "__esModule", { value: true })
// Shared wire format for terminal, desktop and plain text. Rows and color roles carry no terminal escape codes.
const tones = ["base", "muted", "accent", "good", "near", "high", "unknown"]
const kinds = ["section", "window", "bar", "meta", "detail", "note", "gap"]

function line(kind, text, tone = "base") {
  return { kind, runs: [{ text, tone }] }
}

function windowRows(name, used, cutoff, reset) {
  const width = 18
  const known = Number.isFinite(used)
  let tone = "unknown"
  if (known) {
    if (Number.isFinite(cutoff)) tone = used >= cutoff ? "high" : cutoff - used <= 10 ? "near" : "good"
    else tone = used === 100 ? "high" : "accent"
  }
  const filled = !known || used === 0 ? 0 : used >= 100 ? width : Math.min(width - 1, Math.max(1, Math.round(width * used / 100)))
  const summary = known ? used + "% used · " + Number((100 - used).toFixed(3)) + "% left" : "Usage unknown"
  const bar = []
  if (filled) bar.push({ text: "█".repeat(filled), tone })
  if (filled < width) bar.push({ text: (known ? "░" : "·").repeat(width - filled), tone: "muted" })
  if (Number.isFinite(cutoff)) bar.push({ text: "  cutoff " + cutoff + "%", tone: "muted" })
  if (Number.isFinite(cutoff) && (tone === "high" || tone === "near")) {
    bar.push({ text: tone === "high" ? " · reached" : " · near", tone })
  }
  return [
    { kind: "window", runs: [{ text: name + "  ", tone: "base" }, { text: summary, tone }] },
    { kind: "bar", runs: bar },
    line("meta", reset ? "Resets " + reset : "Reset unknown", "muted"),
  ]
}

function composeReport(rows) {
  return { rows, text: rows.map(row => row.runs.map(run => run.text).join("")).join("\n") }
}

function unavailableReport(message) {
  return composeReport([
    line("section", "Quota service", "accent"), line("note", message, "unknown"),
    ...windowRows("5-hour", null, null, null), ...windowRows("Weekly", null, null, null),
  ])
}


const runSchema = {
  type: "object", required: ["text", "tone"], additionalProperties: false,
  properties: { text: { type: "string" }, tone: { type: "string", enum: tones } },
}
const rowSchema = {
  type: "object", required: ["kind", "runs"], additionalProperties: false,
  properties: { kind: { type: "string", enum: kinds }, runs: { type: "array", items: runSchema } },
}

const QuotaStatus = {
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

async function readStatus(client, sessionID, location) {
  try {
    const input = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    if (sessionID) input.sessionID = sessionID
    return await client.rpc(QuotaStatus).status(input, { location })
  } catch {
    return unavailableReport("Quota status is unavailable on this server. Check the plugin is loaded, or run quota-status.js --both on the server.")
  }
}

// Older TUI entries can still consume the plain-text report.
async function displayStatus(client, sessionID, location, present) {
  const report = await readStatus(client, sessionID, location)
  await present(report.text)
}

function desktopReport(ctx, report) {
  if (!report.rows?.length || !ctx.dialogs.open || !ctx.ui?.Dialog || typeof document === "undefined") {
    return ctx.dialogs.alert({ title: "Quota status", description: report.text })
  }
  const colors = { accent: "var(--text-interactive-base, light-dark(#265e93, #83b8e4))",
    good: "var(--text-success-base, light-dark(#216740, #7acb96))",
    near: "var(--text-warning-base, light-dark(#805300, #e7bd6b))",
    high: "var(--text-critical-base, light-dark(#ad3542, #f28a94))",
    base: "inherit", muted: "var(--text-weak, light-dark(#596371, #a5aebb))",
    unknown: "var(--text-weak, light-dark(#596371, #a5aebb))" }
  ctx.dialogs.open(() => {
    const body = document.createElement("div")
    body.style.cssText = "max-height:65vh;overflow:auto;padding:0 20px 16px;line-height:1.45;overflow-wrap:anywhere"
    for (const row of report.rows) {
      const item = document.createElement(row.kind === "section" ? "h3" : "div")
      item.style.margin = "0"
      if (row.kind === "section") { item.style.fontWeight = "700"; item.style.fontSize = "1rem" }
      if (row.kind === "gap") item.style.height = "1rem"
      if (row.kind === "window") { item.style.marginTop = ".6rem"; item.style.fontWeight = "600" }
      if (row.kind === "bar") item.style.fontFamily = "ui-monospace, monospace"
      if (row.kind === "meta") item.style.fontSize = ".9em"
      item.style.whiteSpace = "pre-wrap"
      for (const run of row.runs) {
        const span = document.createElement("span")
        span.textContent = run.text
        span.style.color = colors[run.tone]
        item.appendChild(span)
      }
      body.appendChild(item)
    }
    return ctx.ui.Dialog({ title: "Quota status", children: body })
  })
}

exports.QuotaStatus = QuotaStatus
exports.displayStatus = displayStatus
exports.default = {
  setup(ctx) {
    const { Command } = require("@opencode/plugin/gui")
    ctx.add(Command, () => ({
      id: "quota-status", title: "Show quota status", slash: { name: "quota-status" },
      run: async () => {
        const session = ctx.sessions.current()
        const location = session?.location ?? (session?.directory ? { directory: session.directory } : undefined)
        const report = await readStatus(session?.server.client ?? ctx.client, session?.pending ? undefined : session?.id, location)
        return desktopReport(ctx, report)
      },
    }))
  },
}
