import { createHash } from "node:crypto"

const nonempty = s => typeof s === "string" && s.trim().length > 0
// Never persist or render raw email addresses or org IDs. A verified identity is
// used solely to namespace temporary settings and account-specific cooldowns.
export function accountFingerprint(type, account) {
  if (!account || typeof account !== "object") return null
  let fields
  if (type === "claude") {
    if (account.loggedIn !== true || !nonempty(account.email) || !nonempty(account.orgId)) return null
    if (account.authMethod && account.authMethod !== "claude.ai") return null
    fields = [account.email.trim().toLowerCase(), account.orgId]
  } else if (type === "codex") {
    if (account.type !== "chatgpt" || !nonempty(account.email) || !nonempty(account.planType)) return null
    const workspace = account.workspaceId ?? account.accountId ?? account.chatgptAccountId
    // An email/plan cannot identify two workspaces on the same organization plan.
    // The documented personal plans are safe to identify by email and plan.
    if (!nonempty(workspace) && !["free", "plus", "pro", "go", "ultra"].includes(account.planType.toLowerCase())) return null
    fields = [account.email.trim().toLowerCase(), workspace ?? null, account.planType.toLowerCase()]
  } else return null
  return createHash("sha256").update(JSON.stringify([type, ...fields])).digest("hex")
}
