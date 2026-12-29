import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export function resolveOpenCodeConfig({ url, password } = {}) {
  let resolvedUrl = url || process.env.OPENCODE_URL || ""
  let resolvedPassword = password || process.env.OPENCODE_PASSWORD || ""

  if (!resolvedUrl || !resolvedPassword) {
    // Convenience for the local prototype: read the shared service registration when present.
    try {
      const servicePath = path.join(os.homedir(), ".config", "opencode", "service.json")
      const service = JSON.parse(readFileSync(servicePath, "utf8"))
      if (!resolvedUrl && service.port) resolvedUrl = `http://127.0.0.1:${service.port}`
      if (!resolvedPassword && service.password) resolvedPassword = service.password
    } catch {
      // OpenCode integration is optional; fall back to a local session.
    }
  }
  return { url: resolvedUrl.replace(/\/+$/, ""), password: resolvedPassword }
}

const LOCAL_SESSION = { id: "local", title: "本地白板", local: true, updatedAt: null }

export function createSessionProvider({ opencodeUrl, opencodePassword, fetchImpl = fetch } = {}) {
  return {
    async list() {
      if (!opencodeUrl) return { sessions: [LOCAL_SESSION], source: "local" }
      try {
        const headers = { accept: "application/json" }
        if (opencodePassword) {
          headers.authorization = `Basic ${Buffer.from(`opencode:${opencodePassword}`).toString("base64")}`
        }
        const response = await fetchImpl(new URL("/api/session?limit=30", opencodeUrl), {
          headers,
          signal: AbortSignal.timeout(4000),
        })
        if (!response.ok) throw new Error(`OpenCode API returned ${response.status}`)
        const payload = await response.json()
        const sessions = Array.isArray(payload.data)
          ? payload.data
              .filter((session) => session && !session.archived)
              .map((session) => ({
                id: session.id,
                title: session.title || session.id,
                updatedAt: session.time?.updated ?? null,
                directory: session.directory ?? null,
              }))
          : []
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
