import { timingSafeEqual } from "node:crypto"
import { createReadStream, promises as fs } from "node:fs"
import http from "node:http"
import path from "node:path"
import { createSessionProvider, resolveOpenCodeConfig } from "./sessions.js"
import { BenchmarkStore, summarizeBenchmark } from "./benchmarks.js"
import { deleteBenchmarkContent, loadBenchmarkContent, saveBenchmarkContent } from "./benchmark-content.js"
import { HttpError, WhiteboardStore, assertSessionId } from "./store.js"

const MAX_BODY_BYTES = 32 * 1024 * 1024
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json; charset=utf-8",
}

function parseCookies(header) {
  const cookies = {}
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=")
    if (index === -1) continue
    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (key) cookies[key] = decodeURIComponent(value)
  }
  return cookies
}

function extractToken(req, url) {
  const header = req.headers["x-whiteboard-token"]
  if (typeof header === "string" && header) return header
  const query = url.searchParams.get("k")
  if (query) return query
  const cookies = parseCookies(req.headers.cookie)
  return cookies.wb_token || ""
}

function isAuthorized(req, url, token) {
  const provided = extractToken(req, url)
  const expected = Buffer.from(token)
  const actual = Buffer.from(provided)
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  })
  res.end(body)
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large", "Request body is too large")
    chunks.push(chunk)
  }
  if (total === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw new HttpError(400, "invalid_json", "Request body must be valid JSON")
  }
}

function routeMatch(pathname, pattern) {
  const match = pattern.exec(pathname)
  if (!match) return null
  return match.slice(1).map((part) => decodeURIComponent(part))
}

async function serveStatic(req, res, url, webDir) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "content-type": "text/plain; charset=utf-8" })
    res.end("Method not allowed")
    return
  }
  const root = path.resolve(webDir)
  let pathname
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" })
    res.end("Bad request")
    return
  }
  const requested = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
  const target = path.resolve(root, requested)
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" })
    res.end("Forbidden")
    return
  }
  let filePath = target
  let stat
  try {
    stat = await fs.stat(filePath)
  } catch {
    stat = null
  }
  if (!stat || !stat.isFile()) {
    // Single page app fallback for paths without an extension.
    if (!path.extname(requested)) {
      filePath = path.join(root, "index.html")
      try {
        stat = await fs.stat(filePath)
      } catch {
        stat = null
      }
    }
  }
  if (!stat || !stat.isFile()) {
    if (requested === "index.html") {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" })
      res.end("Web UI is not built yet. Run `npm run build` first.")
      return
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
    res.end("Not found")
    return
  }
  const mime = MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream"
  res.writeHead(200, {
    "content-type": mime,
    "content-length": stat.size,
    "cache-control": "no-cache",
  })
  if (req.method === "HEAD") {
    res.end()
    return
  }
  createReadStream(filePath).pipe(res)
}

export function createWhiteboardApp({
  dataDir,
  token,
  webDir,
  store,
  sessionProvider,
  opencodeUrl,
  opencodePassword,
  onPendingChange,
} = {}) {
  if (!dataDir) throw new Error("dataDir is required")
  if (!token) throw new Error("token is required")
  const actualStore = store || new WhiteboardStore({ dataDir })
  const actualSessionProvider = sessionProvider || createSessionProvider(resolveOpenCodeConfig({ url: opencodeUrl, password: opencodePassword }))
  const benchmarkStore = new BenchmarkStore({ dataDir })

  const notifyPending = (sessionId) => {
    if (!onPendingChange) return
    try {
      const result = onPendingChange(sessionId)
      if (result && typeof result.catch === "function") result.catch(() => {})
    } catch {
      // Notification is best-effort and must never break the request.
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost")
      const pathname = url.pathname

      if (pathname.startsWith("/api/")) {
        if (!isAuthorized(req, url, token)) {
          sendJson(res, 401, { error: { code: "unauthorized", message: "Missing or invalid whiteboard token" } })
          return
        }

        if (pathname === "/api/health" && req.method === "GET") {
          sendJson(res, 200, { ok: true, service: "opencode-whiteboard" })
          return
        }

        if (pathname === "/api/sessions" && req.method === "GET") {
          const result = await actualSessionProvider.list()
          sendJson(res, 200, result)
          return
        }

        if (pathname === "/api/benchmark-content") {
          if (req.method === "GET") {
            sendJson(res, 200, { content: await loadBenchmarkContent(dataDir) })
            return
          }
          if (req.method === "PUT" || req.method === "POST") {
            const body = await readJsonBody(req)
            const content = await saveBenchmarkContent(dataDir, body)
            sendJson(res, 200, { content })
            return
          }
          if (req.method === "DELETE") {
            sendJson(res, 200, await deleteBenchmarkContent(dataDir))
            return
          }
        }

        if (pathname === "/api/benchmarks/ping" && req.method === "POST") {
          const raw = []
          let total = 0
          for await (const chunk of req) {
            total += chunk.length
            if (total > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large", "Request body is too large")
            raw.push(chunk)
          }
          sendJson(res, 200, { ok: true, bytes: total })
          return
        }

        if (pathname === "/api/benchmarks" && req.method === "GET") {
          const limit = Number(url.searchParams.get("limit") || 20)
          const runs = await benchmarkStore.list(limit)
          sendJson(res, 200, { runs: runs.map(summarizeBenchmark) })
          return
        }

        if (pathname === "/api/benchmarks" && req.method === "POST") {
          const body = await readJsonBody(req)
          const result = await benchmarkStore.add(body)
          sendJson(res, 201, { run: result.record, analysis: result.analysis })
          return
        }

        let params = routeMatch(pathname, /^\/api\/sessions\/([^/]+)\/uploads$/)
        if (params) {
          const [sessionId] = params
          assertSessionId(sessionId)
          if (req.method === "GET") {
            sendJson(res, 200, { uploads: await actualStore.listUploads(sessionId) })
            return
          }
          if (req.method === "POST") {
            const body = await readJsonBody(req)
            const upload = await actualStore.addUpload({
              sessionId,
              imageBase64: body.imageBase64,
              annotations: body.annotations,
              meta: body.meta,
            })
            notifyPending(sessionId)
            sendJson(res, 201, { upload })
            return
          }
        }

        params = routeMatch(pathname, /^\/api\/sessions\/([^/]+)\/uploads\/([^/]+)\/image$/)
        if (params && req.method === "GET") {
          const [sessionId, uploadId] = params
          const { imagePath, record } = await actualStore.getUpload(sessionId, uploadId)
          const stat = await fs.stat(imagePath)
          res.writeHead(200, {
            "content-type": record.mime || "image/png",
            "content-length": stat.size,
            "cache-control": "private, max-age=30",
            "x-whiteboard-upload-id": record.id,
          })
          if (req.method === "HEAD") res.end()
          else createReadStream(imagePath).pipe(res)
          return
        }

        params = routeMatch(pathname, /^\/api\/sessions\/([^/]+)\/uploads\/([^/]+)\/requeue$/)
        if (params && req.method === "POST") {
          const [sessionId, uploadId] = params
          const upload = await actualStore.requeueUpload(sessionId, uploadId)
          notifyPending(sessionId)
          sendJson(res, 200, { upload })
          return
        }

        params = routeMatch(pathname, /^\/api\/sessions\/([^/]+)\/uploads\/([^/]+)$/)
        if (params && req.method === "DELETE") {
          const [sessionId, uploadId] = params
          sendJson(res, 200, await actualStore.deleteUpload(sessionId, uploadId))
          notifyPending(sessionId)
          return
        }

        params = routeMatch(pathname, /^\/api\/sessions\/([^/]+)\/pending\/([^/]+)$/)
        if (params && req.method === "DELETE") {
          const [sessionId, uploadId] = params
          sendJson(res, 200, await actualStore.removePending(sessionId, uploadId))
          notifyPending(sessionId)
          return
        }

        sendJson(res, 404, { error: { code: "not_found", message: "Unknown API route" } })
        return
      }

      await serveStatic(req, res, url, webDir)
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: { code: error.code, message: error.message } })
        return
      }
      console.error("[whiteboard] request failed", error)
      if (!res.headersSent) {
        sendJson(res, 500, { error: { code: "internal_error", message: "Internal server error" } })
      } else {
        res.destroy()
      }
    }
  })

  return { server, store: actualStore, sessionProvider: actualSessionProvider, benchmarkStore }
}
