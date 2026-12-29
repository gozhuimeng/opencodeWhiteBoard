import { existsSync } from "node:fs"
import { access, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin"
import { WhiteboardRpc } from "./rpc.js"
import { buildUrls, defaultDataDir, loadOrCreateToken } from "./server/config.js"
import { createWhiteboardApp } from "./server/http.js"
import { fetchOpenCodeSessions, resolveOpenCodeConfig } from "./server/sessions.js"
import { WhiteboardStore } from "./server/store.js"

export const PLUGIN_ID = "opencode-whiteboard"
const moduleDir = path.dirname(fileURLToPath(import.meta.url))
const SHARED_RUNTIME_KEY = Symbol.for("opencode.whiteboard.runtime.v1")

function parsePort(value) {
  if (value === undefined || value === null || value === "") return 5188
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`opencode-whiteboard: invalid port "${value}"`)
  return port
}

function resolveWebDir(option, baseDir) {
  const candidates = [option, path.join(baseDir, "web"), path.join(baseDir, "..", "dist", "web")]
    .filter(Boolean)
    .map((candidate) => path.resolve(String(candidate)))
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "index.html"))) return candidate
  }
  return candidates[0] ?? path.join(baseDir, "web")
}

function normalizeOptions(options = {}, baseDir = moduleDir) {
  const raw = options && typeof options === "object" ? options : {}
  return {
    host: raw.host || process.env.WHITEBOARD_HOST || "0.0.0.0",
    port: parsePort(raw.port ?? process.env.WHITEBOARD_PORT),
    dataDir: path.resolve(raw.dataDir || process.env.WHITEBOARD_DATA_DIR || defaultDataDir()),
    token: raw.token || process.env.WHITEBOARD_TOKEN || undefined,
    webDir: resolveWebDir(raw.webDir || process.env.WHITEBOARD_WEB_DIR, baseDir),
  }
}

function mapSession(session, fallbackDirectory) {
  return {
    id: session.id,
    title: session.title || session.id,
    updatedAt: session.time?.updated ?? session.time?.created ?? null,
    directory: session.location?.directory ?? session.directory ?? fallbackDirectory ?? null,
  }
}

function whiteboardFilename(upload) {
  const date = new Date(Number.isFinite(upload.createdAt) ? upload.createdAt : Date.now())
  const pad = (value) => String(value).padStart(2, "0")
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  const suffix = String(upload.id ?? "").replace(/[^A-Za-z0-9]/g, "").slice(-4).padStart(4, "0")
  const ext = upload.mime === "image/jpeg" || String(upload.filename ?? "").toLowerCase().endsWith(".jpg") ? "jpg" : "png"
  return `whiteboard-${stamp}-${suffix}.${ext}`
}

/**
 * Creates the OpenCode V2 server plugin setup. State is kept per factory call so
 * multiple locations share one HTTP listener while each location registers its
 * own prompt hook and RPC handlers.
 */
export function createWhiteboardPluginSetup({
  logger = console,
  createApp = createWhiteboardApp,
  loadToken = loadOrCreateToken,
  makeStore = (dataDir) => new WhiteboardStore({ dataDir }),
  moduleDirectory = moduleDir,
  runtimeKey,
  resident = true,
  fetchSessions = async () => {
    const config = resolveOpenCodeConfig()
    return fetchOpenCodeSessions({ opencodeUrl: config.url, opencodePassword: config.password, limit: 50 })
  },
} = {}) {
  const state = runtimeKey ? getSharedState(runtimeKey) : createState()

  function createState() {
    return {
      entries: new Map(),
      rpcRegs: new Map(),
      app: null,
      store: null,
      dataDir: "",
      webDir: "",
      token: "",
      host: "",
      port: 0,
      actualPort: 0,
      urls: [],
      url: "",
      starting: null,
    }
  }

  function getSharedState(key) {
    let shared = globalThis[key]
    if (!shared) {
      shared = createState()
      Object.defineProperty(globalThis, key, {
        value: shared,
        configurable: true,
        enumerable: false,
        writable: false,
      })
    }
    return shared
  }

  async function emitChanged(sessionId) {
    if (!state.store) return
    let count = 0
    try {
      count = (await state.store.listUploads(sessionId)).filter((upload) => upload.pending).length
    } catch {
      count = 0
    }
    for (const registration of state.rpcRegs.values()) {
      try {
        await registration.events?.emit?.("changed", { sessionID: sessionId, count })
      } catch (error) {
        logger?.warn?.(`[${PLUGIN_ID}] failed to emit pending change: ${error?.message ?? error}`)
      }
    }
  }

  async function listSessions() {
    const sessions = new Map()
    const warnings = []
    let listed = false
    for (const entry of state.entries.values()) {
      const ctx = entry.ctx
      if (!ctx?.session?.list) continue
      try {
        // No directory filter: let OpenCode return sessions from every project so the
        // tablet selector is independent of which location loaded the plugin.
        const page = await ctx.session.list({ limit: 50 })
        const rows = Array.isArray(page?.data) ? page.data : Array.isArray(page) ? page : []
        listed = true
        for (const session of rows) {
          if (!session || session.archived) continue
          sessions.set(session.id, mapSession(session, ctx.location?.directory))
        }
      } catch (error) {
        warnings.push(error?.message ?? String(error))
      }
    }
    if (!listed) {
      // All locations may be evicted while the service stays resident. Ask the local
      // OpenCode service directly so the session picker keeps working.
      try {
        const fallback = await fetchSessions()
        const rows = Array.isArray(fallback) ? fallback : Array.isArray(fallback?.sessions) ? fallback.sessions : []
        warnings.length = 0
        listed = true
        for (const session of rows) {
          if (!session || session.archived) continue
          sessions.set(session.id, mapSession(session, null))
        }
      } catch (error) {
        warnings.push(error?.message ?? String(error))
      }
    }
    const list = [...sessions.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 50)
    if (list.length === 0) {
      // Never fall back to an unattached "local" session in plugin mode: the prompt hook
      // can only attach pending uploads to a real OpenCode session id.
      return {
        sessions: [],
        source: "opencode",
        warning:
          warnings.length > 0
            ? `OpenCode 会话列表暂不可用：${warnings.join("; ")}`
            : "当前还没有 OpenCode 会话，请先在 OpenCode 中创建或打开一个会话，然后刷新白板页的会话列表",
      }
    }
    return {
      sessions: list,
      source: "opencode",
      ...(warnings.length > 0 ? { warning: `部分会话列表不可用：${warnings.join("; ")}` } : {}),
    }
  }

  async function releaseWhenEmpty() {
    if (state.entries.size !== 0) return
    if (resident) {
      const baseUrl = state.url.replace(/\?.*$/, "")
      logger?.log?.(`[${PLUGIN_ID}] no active locations; web service stays resident at ${baseUrl}`)
      return
    }
    await stopServer()
  }

  async function startServer(options) {
    const token = await loadToken(options.dataDir, options.token)
    const store = makeStore(options.dataDir)
    await store.init()
    const app = createApp({
      dataDir: options.dataDir,
      token,
      webDir: options.webDir,
      store,
      sessionProvider: { list: listSessions },
      onPendingChange: (sessionId) => {
        void emitChanged(sessionId)
      },
    })
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        app.server.off("listening", onListening)
        reject(error)
      }
      const onListening = () => {
        app.server.off("error", onError)
        resolve()
      }
      app.server.once("error", onError)
      app.server.once("listening", onListening)
      app.server.listen(options.port, options.host)
    }).catch((error) => {
      throw new Error(`opencode-whiteboard: failed to listen on ${options.host}:${options.port}: ${error?.message ?? error}`)
    })
    const address = app.server.address()
    const actualPort = typeof address === "object" && address ? address.port : options.port
    const urls = buildUrls({ host: options.host, port: actualPort, token })
    const primary = urls.find((url) => !/\/\/127\.0\.0\.1[:/]/.test(url)) ?? urls[0] ?? ""
    Object.assign(state, {
      app,
      store,
      dataDir: options.dataDir,
      webDir: options.webDir,
      token,
      host: options.host,
      port: options.port,
      actualPort,
      urls,
      url: primary,
    })
  }

  async function ensureServer(options) {
    if (state.app) return
    if (!state.starting) {
      state.starting = startServer(options).catch((error) => {
        state.starting = null
        throw error
      })
    }
    await state.starting
  }

  async function stopServer() {
    const app = state.app
    if (!app) return
    state.app = null
    state.starting = null
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000)
      timer.unref?.()
      try {
        app.server.close(() => {
          clearTimeout(timer)
          resolve()
        })
        app.server.closeIdleConnections?.()
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
    state.store = null
    state.urls = []
    state.url = ""
  }

  async function attachPending(event) {
    const store = state.store
    if (!store || !event?.sessionID || !event.prompt) return
    const uploads = await store.consumePending(event.sessionID)
    if (uploads.length === 0) return
    const attached = []
    const notes = []
    for (const upload of uploads) {
      const imagePath = store.imagePath(event.sessionID, upload.id, upload.filename)
      try {
        await access(imagePath)
      } catch {
        continue
      }
      let data
      try {
        data = (await readFile(imagePath)).toString("base64")
      } catch {
        continue
      }
      const annotations = Array.isArray(upload.annotations)
        ? upload.annotations.filter((annotation) => typeof annotation === "string" && annotation.trim())
        : []
      attached.push({
        data,
        mime: upload.mime === "image/jpeg" ? "image/jpeg" : "image/png",
        name: whiteboardFilename(upload),
        description: annotations.length > 0 ? annotations.join("；") : "tablet whiteboard selection",
      })
      notes.push(...annotations)
    }
    if (attached.length === 0) {
      void emitChanged(event.sessionID)
      return
    }

    // Match a normal Desktop/TUI pasted attachment: inline image data, a human-readable
    // name and an `@filename` mention in the prompt text so the sent message keeps the
    // thumbnail/mention visible in history.
    const originalText = typeof event.prompt.text === "string" ? event.prompt.text : ""
    const mentions = []
    let offset = 0
    for (const item of attached) {
      const mentionText = `@${item.name}`
      mentions.push({ start: offset, end: offset + mentionText.length, text: mentionText })
      offset += mentionText.length + (mentions.length < attached.length ? 1 : 0)
    }
    const mentionLine = attached.map((item) => `@${item.name}`).join(" ")
    let text = originalText ? `${mentionLine}${originalText.startsWith("\n") ? "\n" : " "}${originalText}` : mentionLine
    if (notes.length > 0) {
      const block = `[白板备注]\n${notes.map((note) => `- ${note}`).join("\n")}`
      text = text.trim() ? `${text}\n\n${block}` : block
    }

    const files = attached.map((item, index) => ({
      uri: `data:${item.mime};base64,${item.data}`,
      name: item.name,
      description: item.description,
      mention: mentions[index],
    }))
    event.prompt.text = text
    event.prompt.files = [...(event.prompt.files ?? []), ...files]
    void emitChanged(event.sessionID)
  }

  async function setup(ctx) {
    const key = ctx?.location?.directory || ctx?.location?.project?.canonical || `location-${state.entries.size + 1}`
    const options = normalizeOptions(ctx?.options, moduleDirectory)
    await ensureServer(options)

    const previous = state.entries.get(key)
    if (previous) {
      try {
        await previous.hookReg?.dispose?.()
      } catch {
        // Ignore stale hook disposal errors during reload.
      }
      try {
        await previous.rpcReg?.dispose?.()
      } catch {
        // Ignore stale RPC disposal errors during reload.
      }
      state.rpcRegs.delete(key)
    }

    const entry = { ctx, hookReg: null, rpcReg: null }
    state.entries.set(key, entry)
    try {
      if (ctx?.session?.hook) {
        entry.hookReg = await ctx.session.hook("prompt", async (event) => {
          await attachPending(event)
        })
      }
      if (ctx?.rpc?.register) {
        entry.rpcReg = await ctx.rpc.register(WhiteboardRpc, {
          info: async () => ({ url: state.url, urls: state.urls, dataDir: state.dataDir }),
          pending: async (input) => {
            const list = await state.store.listUploads(input.sessionID)
            return {
              uploads: list
                .filter((upload) => upload.pending)
                .map((upload) => ({
                  id: upload.id,
                  sessionId: upload.sessionId,
                  annotations: upload.annotations ?? [],
                  createdAt: upload.createdAt,
                })),
            }
          },
          drop: async (input) => {
            await state.store.removePending(input.sessionID, input.uploadID)
            void emitChanged(input.sessionID)
            return { ok: true }
          },
        })
        state.rpcRegs.set(key, entry.rpcReg)
      }
    } catch (error) {
      state.entries.delete(key)
      if (entry.rpcReg) state.rpcRegs.delete(key)
      try {
        await entry.hookReg?.dispose?.()
      } catch {
        // Ignore cleanup errors after failed setup.
      }
      await releaseWhenEmpty()
      throw error
    }

    const baseUrl = state.url.replace(/\?.*$/, "")
    logger?.log?.(
      `[${PLUGIN_ID}] loaded in ${key}; web UI: ${baseUrl} (access token is stored in ${path.join(state.dataDir, "config.json")})`,
    )

    let disposed = false
    const cleanup = async () => {
      if (disposed) return
      disposed = true
      try {
        await entry.hookReg?.dispose?.()
      } catch {
        // Hook disposal is best-effort.
      }
      try {
        await entry.rpcReg?.dispose?.()
      } catch {
        // RPC disposal is best-effort.
      }
      if (state.entries.get(key) === entry) state.entries.delete(key)
      if (state.rpcRegs.get(key) === entry.rpcReg) state.rpcRegs.delete(key)
      await releaseWhenEmpty()
    }
    cleanup.stop = stopServer
    return cleanup
  }

  return setup
}

export default Plugin.define({
  id: PLUGIN_ID,
  setup: createWhiteboardPluginSetup({ runtimeKey: SHARED_RUNTIME_KEY }),
})
