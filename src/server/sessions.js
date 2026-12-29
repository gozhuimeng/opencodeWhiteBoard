import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

function normalizeServiceUrl(raw) {
  const value = String(raw || "").trim()
  if (!value) return ""
  try {
    const url = new URL(value)
    if (url.hostname === "0.0.0.0" || url.hostname === "::") url.hostname = "127.0.0.1"
    return url.toString().replace(/\/+$/, "")
  } catch {
    return value.replace(/\/+$/, "")
  }
}

function readServiceRegistration() {
  const home = os.homedir()
  const stateHome = process.env.XDG_STATE_HOME || path.join(home, ".local", "state")
  const candidates = [
    path.join(stateHome, "opencode", "service.json"),
    path.join(home, ".config", "opencode", "service.json"),
  ]
  for (const servicePath of candidates) {
    try {
      const service = JSON.parse(readFileSync(servicePath, "utf8"))
      const url = service.url || (service.port ? `http://127.0.0.1:${service.port}` : "")
      const password = service.password || ""
      if (url || password) return { url: normalizeServiceUrl(url), password }
    } catch {
      // Try the next location (older OpenCode releases used ~/.config/opencode/service.json).
    }
  }
  return { url: "", password: "" }
}

export function resolveOpenCodeConfig({ url, password } = {}) {
  let resolvedUrl = url || process.env.OPENCODE_URL || ""
  let resolvedPassword = password || process.env.OPENCODE_PASSWORD || ""

  if (!resolvedUrl || !resolvedPassword) {
    const service = readServiceRegistration()
    if (!resolvedUrl) resolvedUrl = service.url
    if (!resolvedPassword) resolvedPassword = service.password
  }
  return { url: normalizeServiceUrl(resolvedUrl), password: resolvedPassword }
}

function mapOpenCodeSession(session) {
  return {
    id: session.id,
    title: session.title || session.id,
    updatedAt: session.time?.updated ?? session.time?.created ?? null,
    directory: session.location?.directory ?? session.directory ?? null,
  }
}

export async function fetchOpenCodeSessions({
  opencodeUrl,
  opencodePassword,
  limit = 50,
  fetchImpl = fetch,
} = {}) {
  if (!opencodeUrl) throw new Error("OpenCode server URL is not configured")
  const headers = { accept: "application/json" }
  if (opencodePassword) {
    headers.authorization = `Basic ${Buffer.from(`opencode:${opencodePassword}`).toString("base64")}`
  }
  const response = await fetchImpl(new URL(`/api/session?limit=${limit}`, opencodeUrl), {
    headers,
    signal: AbortSignal.timeout(4000),
  })
  if (!response.ok) throw new Error(`OpenCode API returned ${response.status}`)
  const payload = await response.json()
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  return rows.filter((session) => session && !session.archived).map(mapOpenCodeSession)
}

const LOCAL_SESSION = { id: "local", title: "本地白板", local: true, updatedAt: null }

export function createSessionProvider({ opencodeUrl, opencodePassword, fetchImpl = fetch } = {}) {
  return {
    async list() {
      if (!opencodeUrl) return { sessions: [LOCAL_SESSION], source: "local" }
      try {
        const sessions = await fetchOpenCodeSessions({
          opencodeUrl,
          opencodePassword,
          limit: 30,
          fetchImpl,
        })
        if (sessions.length === 0) sessions.push(LOCAL_SESSION)
        return { sessions, source: "opencode" }
      } catch (error) {
        return {
          sessions: [LOCAL_SESSION],
          source: "local",
          warning: `OpenCode 会话列表不可用，已回退到本地会话：${error.message}`,
        }
      }
    },
  }
}

export { LOCAL_SESSION }
