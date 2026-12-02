import { modelKey, modelRef } from "../src/config.js"
import { setupRouter } from "../index.js"

export const sol = { ...modelRef("openai/gpt-6.2-sol"), variant: "medium" }
export const terra = { ...modelRef("openai/gpt-6.1-terra"), variant: "high" }
export const backupModel = modelRef("fixture/standby")
export const epoch = Date.UTC(2026, 10, 20)
export const windowData = (usedPercent, windowDurationMins, resetsAt) => ({
  usedPercent, windowDurationMins, resetsAt,
})
export function limits(short, weekly, at = epoch) {
  return { rateLimits: {
    limitId: "codex",
    primary: windowData(short, 300, at / 1000 + 18000),
    secondary: windowData(weekly, 10080, at / 1000 + 604800),
  } }
}

export async function harness(options = {}) {
  const hooks = {}
  const stored = new Map()
  const sessions = new Map([["s", { model: sol, agent: "kinsho" }]])
  const catalog = [sol, terra, backupModel]
  const changes = []
  const agentModels = new Map([["kinsho", sol], ["kakugyo", terra], ["keima", sol], ["osho", backupModel]])
  const timers = new Set()
  const oldConfig = Object.hasOwn(options, "agents") ? {} : {
    primaryModels: { [modelKey(sol)]: "codex", [modelKey(terra)]: "codex" },
    fallback: modelKey(backupModel),
  }
  const logs = []
  const commands = new Map()
  const rpc = new Map()
  const h = {
    at: epoch, result: limits(10, 20), reads: 0, claudeReads: 0, commands, rpc,
    probes: [], changes, stored, sessions, catalog, logs, hooks, agentModels, timers,
    async runTimers() {
      const ready = [...timers].filter(t => t.at <= h.at)
      await Promise.all(ready.map(t => { timers.delete(t); return t.fn() }))
    },
    tick(ms = 1001) { h.at += ms },
    select(model, id = "s") { sessions.get(id).model = model },
  }
  const hook = (group) => async (name, fn) => { hooks[group + "." + name] = fn }
  const ctx = {
    options: { ...oldConfig, pollSeconds: 1, recheckSeconds: options.cooldownSeconds ?? 1, backgroundRecovery: false, ...options },
    location: { directory: "/shogi" },
    agent: { async get({ agentID }) { return { data: { id: agentID, model: agentModels.get(agentID) } } } },
    experimental: { generate: { async text(input, { signal }) {
      signal.throwIfAborted()
      h.probes.push(input)
      return h.probe ? h.probe(input, signal) : { text: "OK" }
    } } },
    session: {
      hook: hook("session"),
      async get({ sessionID }) {
        if (!sessions.has(sessionID)) throw Object.assign(new Error("Missing session"), { status: 404 })
        return structuredClone(sessions.get(sessionID))
      },
      async switchModel({ sessionID, model }) {
        changes.push({ sessionID, model })
        h.select(structuredClone(model), sessionID)
      },
    },
    tool: { hook: hook("tool") },
    command: { async transform(fn) { fn({ add(command) { commands.set(command.name, command) } }) } },
    rpc: { async register(definition, handlers) { rpc.set(definition.id, handlers) } },
    storage: {
      async scan({ prefix, after, limit }) {
        const eligible = [...stored.keys()].filter(k => k.startsWith(prefix) && (!after || k > after)).sort()
        const keys = eligible.slice(0, limit)
        return { entries: keys.map(key => ({ key, value: structuredClone(stored.get(key)) })),
          next: eligible.length > limit ? keys.at(-1) : undefined }
      },
      async get(key) { return structuredClone(stored.get(key)) },
      async set(key, value) { stored.set(key, structuredClone(value)) },
      async remove(key) { stored.delete(key) },
    },
    model: {
      async default() { return { location: {}, data: { ...sol, displayName: "Sol" } } },
      async list() { return { location: {}, data: catalog } },
    },
  }
  async function load() {
    h.dispose?.()
    h.dispose = await setupRouter(ctx, {
      now: () => h.at,
      setTimer(fn, ms) { const t = { fn, at: h.at + ms }; timers.add(t); return t },
      clearTimer(t) { timers.delete(t) },
      fetcher: (...args) => (h.fetcher ?? fetch)(...args),
      log: (line) => logs.push(line),
      readClaude: async (params) => {
        h.claudeReads++
        if (h.claudeReader) return h.claudeReader(params)
        if (!h.claudeResult || h.claudeResult instanceof Error) throw new Error("Claude quota unavailable")
        return h.claudeResult
      },
      read: async (params) => {
        h.reads++
        if (h.reader) return h.reader(params)
        if (h.result instanceof Error) throw h.result
        return h.result
      },
    })
  }
  h.ctx = ctx
  h.reload = load
  h.prompt = (id = "s") => hooks["session.prompt"]({ sessionID: id, prompt: { text: "continue" } })
  h.tool = (id = "s") => hooks["tool.execute.after"]({ sessionID: id, status: "completed" })
  h.retry = async (model = sol, status = 429, retry = true, id = "s") => {
    const error = typeof status === "object" ? status : { type: "provider.rate-limit", status }
    const event = { sessionID: id, agent: sessions.get(id)?.agent, model, error, attempt: 2,
      decision: retry ? { retry: true, delay: 2000 } : { retry: false } }
    await hooks["session.retry"](event)
    return event.decision
  }
  await load()
  return h
}
