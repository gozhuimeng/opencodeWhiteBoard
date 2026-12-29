import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { createWhiteboardApp } from "../src/server/http.js"

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
const TOKEN = "test-token"

let tmpDir
let webDir
let dataDir
let server
let baseUrl

async function api(pathname, options = {}) {
  const headers = new Headers(options.headers)
  headers.set("x-whiteboard-token", TOKEN)
  return fetch(`${baseUrl}${pathname}`, { ...options, headers })
}

async function upload(sessionId, payload) {
  return api(`/api/sessions/${sessionId}/uploads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  })
}

before(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ocwb-test-"))
  dataDir = path.join(tmpDir, "data")
  webDir = path.join(tmpDir, "web")
  await fs.mkdir(webDir, { recursive: true })
  await fs.writeFile(path.join(webDir, "index.html"), "<!doctype html><title>Whiteboard</title>")
  await fs.writeFile(path.join(webDir, "app.js"), "console.log('ok')")
  const app = createWhiteboardApp({
    dataDir,
    token: TOKEN,
    webDir,
    sessionProvider: { list: async () => ({ sessions: [{ id: "local", title: "本地白板", local: true }], source: "local" }) },
  })
  await app.store.init()
  server = app.server
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  await fs.rm(tmpDir, { recursive: true, force: true })
})

test("rejects API requests without a token", async () => {
  const response = await fetch(`${baseUrl}/api/health`)
  assert.equal(response.status, 401)
  const body = await response.json()
  assert.equal(body.error.code, "unauthorized")
})

test("accepts token via header, query and cookie", async () => {
  assert.equal((await api("/api/health")).status, 200)
  const query = await fetch(`${baseUrl}/api/health?k=${TOKEN}`)
  assert.equal(query.status, 200)
  const cookie = await fetch(`${baseUrl}/api/health`, { headers: { cookie: `wb_token=${TOKEN}` } })
  assert.equal(cookie.status, 200)
  const wrong = await fetch(`${baseUrl}/api/health`, { headers: { "x-whiteboard-token": "wrong" } })
  assert.equal(wrong.status, 401)
})

test("serves the built web app and static assets", async () => {
  const index = await fetch(`${baseUrl}/`)
  assert.equal(index.status, 200)
  assert.match(await index.text(), /Whiteboard/)
  const asset = await fetch(`${baseUrl}/app.js`)
  assert.equal(asset.status, 200)
  assert.match(asset.headers.get("content-type"), /javascript/)
  const spam = await fetch(`${baseUrl}/some/route`)
  assert.equal(spam.status, 200)
  assert.match(await spam.text(), /Whiteboard/)
  const traversal = await fetch(`${baseUrl}/..%2F..%2Fetc/passwd`)
  assert.equal(traversal.status, 403)
})

test("lists sessions from the provider", async () => {
  const response = await api("/api/sessions")
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.source, "local")
  assert.equal(body.sessions[0].id, "local")
})

test("validates upload payloads", async () => {
  assert.equal((await upload("s1", {})).status, 400)
  const notPng = await upload("s1", { imageBase64: Buffer.from("hello").toString("base64") })
  assert.equal(notPng.status, 400)
  const body = await notPng.json()
  assert.equal(body.error.code, "invalid_image")
  const tooMany = await upload("s1", {
    imageBase64: PNG_1X1_BASE64,
    annotations: Array.from({ length: 21 }, () => "note"),
  })
  assert.equal(tooMany.status, 400)
  const badMeta = await upload("s1", {
    imageBase64: PNG_1X1_BASE64,
    meta: { selection: { x: 0, y: 0, w: -1, h: 1 } },
  })
  assert.equal(badMeta.status, 400)
})

test("stores uploads per session, queues pending items and serves the original PNG", async () => {
  const response = await upload("s1", {
    imageBase64: `data:image/png;base64,${PNG_1X1_BASE64}`,
    annotations: ["  这步有问题  ", "", "订正版"],
    meta: { canvasId: "canvas-1", selection: { x: 10, y: 20, w: 100, h: 50 }, extra: "ignored" },
  })
  assert.equal(response.status, 201)
  const { upload: created } = await response.json()
  assert.equal(created.sessionId, "s1")
  assert.equal(created.pending, true)
  assert.equal(created.width, 1)
  assert.equal(created.height, 1)
  assert.deepEqual(created.annotations, ["这步有问题", "订正版"])
  assert.deepEqual(created.meta, { canvasId: "canvas-1", selection: { x: 10, y: 20, w: 100, h: 50 } })

  const pngPath = path.join(dataDir, "sessions", "s1", "uploads", `${created.id}.png`)
  const metaPath = path.join(dataDir, "sessions", "s1", "uploads", `${created.id}.json`)
  assert.deepEqual(await fs.readFile(pngPath), Buffer.from(PNG_1X1_BASE64, "base64"))
  assert.equal(JSON.parse(await fs.readFile(metaPath, "utf8")).sha256, created.sha256)

  const list = await (await api("/api/sessions/s1/uploads")).json()
  assert.equal(list.uploads.length, 1)
  assert.equal(list.uploads[0].pending, true)

  const image = await api(`/api/sessions/s1/uploads/${created.id}/image`)
  assert.equal(image.status, 200)
  assert.equal(image.headers.get("content-type"), "image/png")
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(PNG_1X1_BASE64, "base64"))

  // Another session does not see s1's pending queue.
  const other = await (await api("/api/sessions/s2/uploads")).json()
  assert.deepEqual(other.uploads, [])
  const otherPending = await fs.readFile(path.join(dataDir, "sessions", "s1", "pending.json"), "utf8")
  assert.deepEqual(JSON.parse(otherPending), [created.id])

  // Removing from pending keeps the archived image; requeue puts it back.
  const remove = await api(`/api/sessions/s1/pending/${created.id}`, { method: "DELETE" })
  assert.equal(remove.status, 200)
  assert.equal((await (await api("/api/sessions/s1/uploads")).json()).uploads[0].pending, false)

  const requeue = await api(`/api/sessions/s1/uploads/${created.id}/requeue`, { method: "POST" })
  assert.equal(requeue.status, 200)
  assert.equal((await requeue.json()).upload.pending, true)

  const removed = await api(`/api/sessions/s1/uploads/${created.id}`, { method: "DELETE" })
  assert.equal(removed.status, 200)
  assert.deepEqual((await (await api("/api/sessions/s1/uploads")).json()).uploads, [])
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, "sessions", "s1", "pending.json"), "utf8")), [])
  await assert.rejects(fs.access(pngPath))
  await assert.rejects(fs.access(metaPath))
})

test("rejects unsafe session ids and missing uploads", async () => {
  const badSession = await api("/api/sessions/bad%2Fid/uploads")
  assert.equal(badSession.status, 400)
  const missing = await api("/api/sessions/s1/uploads/does-not-exist/image")
  assert.equal(missing.status, 404)
  const unknownApi = await api("/api/unknown")
  assert.equal(unknownApi.status, 404)
})
