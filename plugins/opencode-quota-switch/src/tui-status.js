// OpenTUI's Solid renderer exports the same primitives its JSX compiler calls.
export function renderQuotaDialog(ui, ctx, rows) {
  const theme = ctx.theme ?? {}
  const palette = {
    base: theme.text?.base ?? "#dae2ec", muted: theme.text?.muted ?? "#8893a1",
    accent: theme.text?.action?.primary?.base ?? "#62acdf",
    good: theme.hue?.green?.[300] ?? "#49a773", near: theme.hue?.yellow?.[300] ?? "#d3a13c",
    high: theme.hue?.red?.[300] ?? "#e26969", unknown: theme.text?.muted ?? "#8893a1",
  }
  function element(name, props = {}) {
    const node = ui.createElement(name)
    for (const [key, value] of Object.entries(props)) ui.setProp(node, key, value)
    return node
  }
  function textRow(row) {
    const text = element("text", { flexShrink: 0, wrapMode: "word", marginTop: row.kind === "window" ? 1 : 0 })
    for (const run of row.runs) {
      const span = element(row.kind === "section" ? "strong" : "span", { style: { fg: palette[run.tone] } })
      ui.insert(span, run.text)
      ui.insertNode(text, span)
    }
    return text
  }
  const root = element("box", { flexDirection: "column", width: "100%", paddingLeft: 1, paddingRight: 1 })
  const header = element("box", { flexDirection: "row", justifyContent: "space-between", flexShrink: 0, marginBottom: 1 })
  ui.insertNode(header, textRow({ kind: "section", runs: [{ text: "Quota status", tone: "base" }] }))
  ui.insertNode(header, element("text", { content: "↑↓ scroll · esc close", fg: palette.muted }))
  ui.insertNode(root, header)
  const body = element("scrollbox", { width: "100%", scrollX: false, scrollY: true,
    contentOptions: { flexDirection: "column", alignItems: "stretch" } })
  ui.insertNode(root, body)
  for (const row of rows) {
    ui.insertNode(body, row.kind === "gap" ? element("box", { height: 1, flexShrink: 0 }) : textRow(row))
  }
  const dimensions = ui.useTerminalDimensions()
  const minimumLines = rows.length + rows.filter(row => row.kind === "window").length
  ui.effect(() => ui.setProp(body, "height", Math.max(1, Math.min(minimumLines + 2, dimensions().height - 8))))
  ui.setProp(body, "focused", true)
  ui.useKeyboard(key => {
    if (key.name === "return" || key.name === "escape") {
      key.preventDefault()
      key.stopPropagation?.()
      ctx.ui.dialog.clear()
    }
  })
  return root
}

export async function presentQuotaDialog(ctx, report, load = () => import("@opentui/solid")) {
  const dialog = ctx.ui.dialog
  if (report.rows?.length && dialog.show && dialog.set) {
    let ui
    try { ui = await load() } catch { /* Plain text also includes the bars and reset lines. */ }
    const primitives = ["createElement", "setProp", "insert", "insertNode", "useTerminalDimensions", "effect", "useKeyboard"]
    if (ui && primitives.every(name => typeof ui[name] === "function")) {
      dialog.set({ size: "large", centered: true })
      dialog.show(() => renderQuotaDialog(ui, ctx, report.rows))
      return
    }
  }
  return dialog.alert({ title: "Quota status", message: report.text })
}
