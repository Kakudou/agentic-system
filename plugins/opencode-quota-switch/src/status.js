import { modelKey, modelRef } from "./config.js"
import { composeReport, line, windowRows } from "./status-view.js"

function modelLabel(model) {
  if (!model) return "session default"
  const ref = modelRef(model)
  return modelKey(ref) + (ref.variant ? "#" + ref.variant : "")
}

export function statusClock(timeZone) {
  const options = { timeZone: timeZone || "UTC", day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short" }
  try { return new Intl.DateTimeFormat("en-GB", options) }
  catch { return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }) }
}

function blockerRows(label, admission) {
  if (admission.ok) return []
  const messages = (admission.blockers ?? [admission]).flatMap(b => b.reason.split(/, (?=5h |weekly |Codex reports )/))
  return [line("note", label + " blocked", "near"),
    ...Array.from(new Set(messages), message => line("detail", "  " + message))]
}

function sessionRows(route, session, availability, at, date) {
  if (!session) return { lead: [], details: [] }
  if (!route) return { lead: [line("section", "Agent route", "accent"),
    line("detail", "Agent " + (session.agent || "(default)") + " has no configured fallback."),
    line("detail", "Selected  " + modelLabel(session.model))], details: [] }
  const lead = [line("section", "Agent  " + route.agent, "accent")]
  const details = [line("section", "Routing details", "accent")]
  const current = modelLabel(route.current ?? route.primary)
  let nextModel
  if (route.managed) {
    const [primary, fallback] = availability
    const next = primary.ok ? "primary" : fallback.ok ? "fallback" : "blocked"
    if (next !== "blocked") nextModel = modelLabel(route[next])
    const tone = primary.ok ? "good" : fallback.ok ? "near" : "high"
    const runs = [{ text: "Next request  ", tone: "muted" }, { text: next, tone }]
    if (nextModel) runs.push({ text: " · " + nextModel, tone: "base" })
    lead.push({ kind: "detail", runs })
    if (primary.until > at) lead.push(line("meta", "Primary on hold until " + date.format(primary.until), "near"))
    if (current !== nextModel) details.push(line("detail", "Selected  " + current))
    if (next !== "primary") details.push(line("detail", "Primary  " + modelLabel(route.primary)))
    if (next !== "fallback") details.push(line("detail", "Fallback  " + modelLabel(route.fallback)))
    details.push(...blockerRows("Primary", primary), ...blockerRows("Fallback", fallback))
    if (fallback.until > at) details.push(line("meta", "Fallback on hold until " + date.format(fallback.until), "near"))
  } else {
    lead.push(line("detail", "Manual model selection · " + current))
    details.push(line("detail", "Primary  " + modelLabel(route.primary)), line("detail", "Fallback  " + modelLabel(route.fallback)))
  }
  return { lead, details }
}

function meterRows({ provider, type, groups }, date, at) {
  const plan = String(groups[0].plan ?? "").toLowerCase()
  const brand = type === "claude" ? (plan === "max" ? "Claude Max" : "Claude")
    : (plan === "plus" ? "ChatGPT Plus / Codex" : "ChatGPT / Codex")
  const rows = [line("section", brand + " (" + provider + ")", "accent"),
    line("meta", "Checked " + date.format(groups[0].sampledAt), "muted")]
  const notes = new Map()
  for (const { windows, decision, label, scope, holdUntil, reached } of groups) {
    for (const row of windows) {
      let name = row.name === "fiveHour" ? "5-hour" : row.name === "weekly" ? "Weekly" : row.name
      if (scope && windows.length === 1) name = scope + " weekly"
      if (label) name = label + " " + name
      rows.push(...windowRows(name, row.used, row.switchAt, row.resetAt ? date.format(row.resetAt) : null))
    }
    if (decision.state === "unknown") notes.set(decision.reason, "unknown")
    if (reached) notes.set((label ? label + " — " : "") + "Provider reports an account limit.", "high")
    if (holdUntil > at && decision.state !== "high") notes.set((label || scope || "Automatic routing") +
      " held until " + date.format(holdUntil), "near")
  }
  return [...rows, ...Array.from(notes, ([message, tone]) => line("note", message, tone))]
}

export function formatQuotaStatus({ meterReports, timeZone, route, session, availability, at }) {
  const date = statusClock(timeZone)
  const { lead, details } = sessionRows(route, session, availability, at, date)
  const primaryProvider = route?.primary.providerID
  const meters = primaryProvider ? [
    ...meterReports.filter(m => m.provider === primaryProvider),
    ...meterReports.filter(m => m.provider !== primaryProvider),
  ] : meterReports
  const sections = [lead, ...meters.map(m => meterRows(m, date, at)), details]
  const rows = []
  for (const section of sections) {
    if (!section.length) continue
    if (rows.length) rows.push(line("gap", ""))
    rows.push(...section)
  }
  return composeReport(rows)
}

// While routing is paused the report reads no meter and writes nothing. It shows the stored state only.
export function formatPausedStatus({ since, holds, timeZone, route, session, at }) {
  const date = statusClock(timeZone)
  const sections = [[line("section", "Routing paused", "near"),
    line("meta", "Paused since " + date.format(since), "near"),
    line("detail", "Plugin limits are bypassed. Use /quota-resume to restore routing.", "muted")]]
  if (session) {
    const rows = []
    if (route) {
      rows.push(line("section", "Agent  " + route.agent, "accent"),
        line("detail", "Selected  " + modelLabel(route.current ?? route.primary)),
        line("detail", "Primary  " + modelLabel(route.primary)), line("detail", "Fallback  " + modelLabel(route.fallback)))
      if (!route.managed) rows.push(line("meta", "Manual model selection", "muted"))
    } else {
      rows.push(line("section", "Agent route", "accent"),
        line("detail", "Agent " + (session.agent || "(default)") + " has no configured fallback."),
        line("detail", "Selected  " + modelLabel(session.model)))
    }
    sections.push(rows)
  }
  const primaryProvider = route?.primary.providerID
  const ordered = primaryProvider ? [...holds.filter(h => h.provider === primaryProvider), ...holds.filter(h => h.provider !== primaryProvider)] : holds
  for (const { provider, type, holds: dated } of ordered) {
    const brand = type === "claude" ? "Claude" : "ChatGPT / Codex"
    sections.push([line("section", brand + " (" + provider + ")", "accent"),
      line("note", "Usage not measured while paused", "unknown"),
      ...dated.map(h => line("note", (h.label || "Automatic routing") + " held until " + date.format(h.until), "near"))])
  }
  const rows = []
  for (const section of sections) {
    if (rows.length) rows.push(line("gap", ""))
    rows.push(...section)
  }
  return composeReport(rows)
}
