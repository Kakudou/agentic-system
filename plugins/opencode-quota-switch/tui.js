import { readStatus, QuotaStatus } from "./rpc.js"
import { presentQuotaDialog } from "./src/tui-status.js"

export default {
  id: "quota-switch-tui",
  setup(ctx) {
    let unsubscribe
    try {
      unsubscribe = ctx.client.rpc(QuotaStatus).events?.on("notice", ({ data }) => {
        const page = ctx.ui.router.current()
        if (page?.type === "session" && page.sessionID === data.sessionID) {
          ctx.ui.toast?.show({ title: "Quota switch", message: data.message, variant: "info", duration: 5500 })
        }
      })
    } catch { /* The status command can still be used once the server is reachable. */ }
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "quota-switch.status", title: "Show quota status", group: "Quota", palette: true,
        slash: { name: "quota-status" },
        run: async () => {
          const route = ctx.ui.router.current()
          const sessionID = route?.type === "session" ? route.sessionID : undefined
          const location = (sessionID && ctx.data.session.get(sessionID)?.location) || ctx.location
          return presentQuotaDialog(ctx, await readStatus(ctx.client, sessionID, location))
        },
      }],
    }))
    return unsubscribe
  },
}
