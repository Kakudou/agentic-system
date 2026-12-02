// Only messages constructed by the quota readers may be displayed to the user.
export class MeterError extends Error {}

// A bounded operation also settles if an older host ignores request cancellation.
export async function bounded(run, timeoutMs, parent) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  parent?.addEventListener("abort", cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new MeterError("The request timed out after " + timeoutMs / 1000 + "s.")), timeoutMs)
  try {
    if (parent?.aborted) throw new Error("Cancelled")
    const abort = new Promise((_, reject) => controller.signal.addEventListener("abort",
      () => reject(controller.signal.reason instanceof MeterError ? controller.signal.reason : new Error("Request cancelled")), { once: true }))
    return await Promise.race([abort, run(controller.signal)])
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener("abort", cancel)
  }
}

async function request(source, fetcher, signal) {
  const headers = { accept: "application/json" }
  if (source.bearerEnv) {
    const token = process.env[source.bearerEnv]
    if (!token) throw new Error("Missing meter or healthcheck credential")
    headers.authorization = "Bearer " + token
  }
  return fetcher(source.url, { method: "GET", headers, redirect: "error", cache: "no-store", signal })
}

export async function readHttpMeter(source, fetcher, signal) {
  const response = await request(source, fetcher, signal)
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error("Quota endpoint returned HTTP " + response.status)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error("Empty quota response")
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 262144) { await reader.cancel(); throw new Error("Quota response too large") }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  let value = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  for (const key of source.path) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) throw new Error("Quota field is missing")
    value = value[key]
  }
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error("Expected a numeric used percentage from 0 to 100")
  return { usage: { used: value, resetAt: null } }
}

export async function probePrimary(ctx, primary, source, fetcher, signal) {
  if (source) {
    const response = await request(source, fetcher, signal)
    await response.body?.cancel()
    return response.ok
  }
  const generate = ctx.experimental?.generate ?? ctx.generate
  if (!generate?.text) throw new Error("Configure a healthcheck URL or use a host with stateless generation")
  const result = await generate.text({ model: primary, prompt: "Reply with just OK." }, { signal })
  return typeof result?.text === "string" && result.text.trim().length > 0
}
