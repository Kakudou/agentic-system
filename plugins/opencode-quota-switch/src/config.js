export function modelKey(model) {
  return model && model.providerID + "/" + model.id
}

export function modelRef(value) {
  if (typeof value !== "string") {
    if (!value?.providerID || !(value.id ?? value.model)) throw new Error("Expected a provider/model reference")
    value = value.providerID + "/" + (value.id ?? value.model) + (value.variant ? "#" + value.variant : "")
  }
  const match = /^([^/#\s]+)\/([^#\s]+)(?:#([^#/\s]+))?$/.exec(value)
  if (!match) throw new Error("Expected provider/model or provider/model#variant")
  const [, providerID, id, variant] = match
  return variant ? { providerID, id, variant } : { providerID, id }
}

export function same(a, b) {
  return modelKey(a) === modelKey(b) && (a?.variant ?? "default") === (b?.variant ?? "default")
}

function object(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(field + " must be an object")
  return value
}
function numeric(value, min, max, field) {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(field + " must be between " + min + " and " + max)
  return value
}
function choice(value) {
  if (!["keep", "fallback"].includes(value)) throw new Error("onUnknown must be keep or fallback")
  return value
}
function range(rule, defaults = {}) {
  const switchAt = numeric(rule.switchAt ?? defaults.switchAt ?? 80, 1, 100, "switchAt")
  const resumeAt = numeric(rule.resumeAt ?? defaults.resumeAt ?? Math.max(0, switchAt - 10), 0, 99, "resumeAt")
  if (resumeAt >= switchAt) throw new Error("resumeAt must be lower than switchAt")
  return { switchAt, resumeAt }
}
function httpSource(raw) {
  const url = new URL(raw.url)
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP(S) URL and keep credentials in a server environment variable")
  }
  if (raw.bearerEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.bearerEnv)) {
    throw new Error("bearerEnv must name an environment variable")
  }
  return { url: url.href, bearerEnv: raw.bearerEnv }
}
function meterDefinition(raw) {
  object(raw, "meter")
  if (raw.type === "claude") return { type: "claude" }
  if (raw.type === "codex") {
    const bucket = raw.bucket ?? "codex"
    if (typeof bucket !== "string" || !bucket.trim()) throw new Error("bucket must be a nonempty ID")
    return { type: "codex", bucket }
  }
  if (raw.type === "http") {
    if (typeof raw.usedPercentPath !== "string" || !raw.usedPercentPath.split(".").every(Boolean)) {
      throw new Error("HTTP quota meters require usedPercentPath, a dot path to a numeric used percentage")
    }
    return { type: "http", ...httpSource(raw), path: raw.usedPercentPath.split(".") }
  }
  throw new Error("Quota meter type must be codex, claude or http")
}
function quotaRule(raw, meters, legacy) {
  if (raw == null) return null
  object(raw, "threshold")
  if (!meters.has(raw.meter)) throw new Error("Unknown threshold meter: " + raw.meter)
  const source = meters.get(raw.meter)
  if (source.type === "http") {
    if (raw.windows !== undefined) throw new Error("An HTTP percentage meter has one window")
    return { meter: raw.meter, rules: { usage: range(raw) } }
  }
  const overrides = object(raw.windows ?? {}, "threshold.windows")
  if (Object.keys(overrides).some(k => !["fiveHour", "weekly"].includes(k))) throw new Error("Unknown quota window")
  const percentage = legacy || raw.resumeAt !== undefined || Object.values(overrides).some(v => v?.resumeAt !== undefined)
  const common = percentage ? range(raw) : { switchAt: numeric(raw.switchAt ?? 80, 1, 100, "switchAt") }
  const rules = {}
  for (const k of ["fiveHour", "weekly"]) {
    if (overrides[k] !== null) {
      const override = object(overrides[k] ?? {}, k)
      rules[k] = percentage ? range(override, common) : {
        switchAt: numeric(override.switchAt ?? common.switchAt, 1, 100, "switchAt"),
      }
    }
  }
  if (!Object.keys(rules).length) throw new Error("Enable a quota window or omit threshold")
  if (percentage) return { meter: raw.meter, rules }
  // Sessions with the same meter, bucket, enabled windows and cutoffs share one durable deadline.
  const scope = [raw.meter, source.bucket, rules.fiveHour?.switchAt ?? null, rules.weekly?.switchAt ?? null]
  return { meter: raw.meter, rules, resetKey: "quota-reset/" + encodeURIComponent(JSON.stringify(scope)) }
}

export function settings(options = {}) {
  object(options, "options")
  const meters = new Map([["codex", { type: "codex", bucket: "codex" }], ["claude", { type: "claude" }]])
  for (const [name, raw] of Object.entries(object(options.meters ?? {}, "meters"))) meters.set(name, meterDefinition(raw))
  const agents = new Map()
  const legacy = new Map()
  const recheck = options.recheckSeconds ?? options.cooldownSeconds ?? 300
  const makeRule = (raw, legacy = false) => {
    object(raw, "agent route")
    return {
      fallback: modelRef(raw.fallback),
      lastResort: (raw.lastResort === undefined ? options.lastResort : raw.lastResort) == null ? null
        : modelRef(raw.lastResort === undefined ? options.lastResort : raw.lastResort),
      threshold: quotaRule(raw.threshold, meters, legacy),
      onUnknown: choice(raw.onUnknown ?? options.onUnknown ?? "keep"),
      recheckMs: 1000 * numeric(raw.recheckSeconds ?? recheck, 1, 86400, "recheckSeconds"),
      health: raw.healthcheck == null ? null : httpSource(object(raw.healthcheck, "healthcheck")),
    }
  }
  for (const [id, raw] of Object.entries(object(options.agents ?? {}, "agents"))) {
    if (raw == null || raw.fallback === null) continue
    agents.set(id, makeRule(raw))
  }
  // Older explicit model maps remain usable. An empty configuration names no models.
  if (options.agents === undefined && (options.primaryModels !== undefined || options.fallback !== undefined)) {
    if (!options.primaryModels || !options.fallback) throw new Error("Legacy routing requires both primaryModels and fallback. Or use options.agents.")
    const mappings = Object.entries(object(options.primaryModels, "primaryModels"))
    if (!mappings.length) throw new Error("primaryModels is empty")
    for (const [name, bucket] of mappings) {
      const id = modelKey(modelRef(name))
      const meter = "v1:" + bucket
      meters.set(meter, meterDefinition({ type: "codex", bucket }))
      const policy = makeRule({ fallback: options.fallback, threshold: { meter, windows: options.windows } }, true)
      if (modelKey(policy.fallback) === id) throw new Error("The fallback must differ from the primary model")
      legacy.set(id, policy)
    }
  }
  if (options.backgroundRecovery !== undefined && typeof options.backgroundRecovery !== "boolean") {
    throw new Error("backgroundRecovery must be true or false")
  }
  if (options.defaultAgent !== undefined && (typeof options.defaultAgent !== "string" || !options.defaultAgent.trim())) {
    throw new Error("defaultAgent must be a nonempty agent ID")
  }
  const budgets = new Map()
  for (const [provider, raw] of Object.entries(object(options.budgets ?? {}, "budgets"))) {
    object(raw, "provider budget")
    const meter = meters.get(raw.meter)
    if (!meter || meter.type === "http") throw new Error("Provider budgets require a Claude or Codex subscription meter")
    if (raw.resumeAt !== undefined || Object.values(raw.windows ?? {}).some(w => w?.resumeAt !== undefined)) {
      throw new Error("Provider budgets recover at reset. Remove resumeAt from the budget.")
    }
    const { daily, ...windows } = object(raw.windows ?? {}, "budget.windows")
    // The automatic policy is the default even for a fixed daily allocation.
    // 0.6's independent daily ledger can be retained explicitly during migration.
    if (raw.legacySession !== undefined && typeof raw.legacySession !== "boolean") {
      throw new Error("legacySession must be true or false")
    }
    const legacyBudget = raw.legacySession === true
    let normal
    if (legacyBudget) {
      normal = quotaRule({ ...raw, windows }, meters, false)
      if (daily != null) {
        object(daily, "budget.windows.daily")
        if (!normal.rules.weekly) throw new Error("Daily quota requires an enabled weekly window")
        if (Object.keys(daily).some(key => key !== "switchAt") || daily.switchAt === undefined) {
          throw new Error("Daily quota requires windows.daily.switchAt (percentage of weekly quota)")
        }
        normal.dailyAt = numeric(daily.switchAt, 1, 100, "daily.switchAt")
        normal.resetKey += "/daily/" + normal.dailyAt
      }
    } else {
      if (Object.keys(windows).some(k => !["fiveHour","weekly","monthly"].includes(k))) throw new Error("Unknown quota window")
      const common = numeric(raw.switchAt ?? 85, 1, 100, "switchAt")
      const rules = {}
      for (const name of ["fiveHour","weekly","monthly"]) {
        if (windows[name] === null) continue
        const override = object(windows[name] ?? {}, name)
        if (Object.keys(override).some(k => k !== "switchAt")) throw new Error("Invalid " + name + " override")
        rules[name] = { switchAt: numeric(override.switchAt ?? common, 1, 100, name + ".switchAt") }
      }
      if (!rules.weekly && !rules.monthly && daily !== null) throw new Error("Daily quota requires an enabled weekly or monthly window")
      if (!Object.keys(rules).length) throw new Error("Enable at least one quota window")
      let pacing = null
      if (daily !== null) {
        const rule = object(daily ?? {}, "budget.windows.daily")
        if (Object.keys(rule).some(k => !["switchAt","rollover","workingDays"].includes(k))) throw new Error("Invalid daily override")
        if (rule.rollover !== undefined && rule.rollover !== true) throw new Error("Automatic daily quotas require rollover:true; use legacySession for independent daily caps")
        const days = rule.workingDays ?? raw.workingDays ?? [1,2,3,4,5]
        if (!Array.isArray(days) || !days.length || new Set(days).size !== days.length ||
            days.some(d => !Number.isInteger(d) || d < 1 || d > 7)) throw new Error("workingDays must contain unique ISO weekday numbers 1 through 7")
        const switchAt = rule.switchAt ?? "auto"
        pacing = { switchAt: switchAt === "auto" ? switchAt : numeric(switchAt, 1e-6, 100, "daily.switchAt"),
          workingDays: [...days].sort((a,b) => a-b) }
      }
      normal = { meter: raw.meter, auto: true, provider, rules, pacing,
        resetKey: "quota-auto/" + encodeURIComponent(JSON.stringify([provider, raw.meter, rules, pacing])) }
    }
    const scopes = new Map()
    for (const [model, name] of Object.entries(object(raw.modelScopes ?? {}, "modelScopes"))) {
      if (meter.type !== "claude" || !normal.rules.weekly || typeof name !== "string" || !name.trim()) {
        throw new Error("Model scopes require a Claude weekly budget and a model scope name")
      }
      scopes.set(model, name.trim())
    }
    const buckets = new Map(Object.entries(object(raw.modelBuckets ?? {}, "modelBuckets")))
    for (const id of buckets.values()) {
      if (meter.type !== "codex" || typeof id !== "string" || !id.trim()) {
        throw new Error("Model buckets require a Codex meter and an exact bucket ID")
      }
    }
    budgets.set(provider, { normal, scopes, buckets, type: meter.type })
  }
  if (budgets.size && (legacy.size || [...agents.values()].some(a => a.threshold))) {
    throw new Error("For provider budgets put thresholds under budgets and keep only fallback settings on each agent")
  }
  if (budgets.size && [...agents.values()].some(a => !budgets.has(a.fallback.providerID))) {
    throw new Error("Each fallback provider must have a budget")
  }
  if (options.lastResort != null) modelRef(options.lastResort)
  if (!budgets.size && (options.lastResort != null || [...agents.values()].some(a => a.lastResort))) {
    throw new Error("lastResort requires provider budgets")
  }
  for (const agent of agents.values()) {
    if (agent.lastResort && budgets.has(agent.lastResort.providerID)) {
      throw new Error("lastResort must use a provider outside the configured budgets")
    }
  }
  // `reserveMinutes` belonged to a removed feature. It is accepted and ignored, without validation.
  return { agents, legacy, meters, budgets,
    defaultAgent: options.defaultAgent, background: options.backgroundRecovery ?? true,
    pollMs: 1000 * numeric(options.pollSeconds ?? 60, 1, 3600, "pollSeconds"),
    timeoutMs: 1000 * numeric(options.timeoutSeconds ?? 6, 1, 60, "timeoutSeconds"),
    healthTimeoutMs: 1000 * numeric(options.healthTimeoutSeconds ?? 15, 1, 120, "healthTimeoutSeconds") }
}
