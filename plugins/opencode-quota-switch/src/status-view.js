// Shared wire format for terminal, desktop and plain text. Rows and color roles carry no terminal escape codes.
export const tones = ["base", "muted", "accent", "good", "near", "high", "unknown"]
export const kinds = ["section", "window", "bar", "meta", "detail", "note", "gap"]

export function line(kind, text, tone = "base") {
  return { kind, runs: [{ text, tone }] }
}

export function windowRows(name, used, cutoff, reset) {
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

export function composeReport(rows) {
  return { rows, text: rows.map(row => row.runs.map(run => run.text).join("")).join("\n") }
}

export function unavailableReport(message) {
  return composeReport([
    line("section", "Quota service", "accent"), line("note", message, "unknown"),
    ...windowRows("5-hour", null, null, null), ...windowRows("Weekly", null, null, null),
  ])
}
