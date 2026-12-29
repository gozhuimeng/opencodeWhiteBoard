import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createWhiteboardPluginSetup, PLUGIN_ID } from "../src/plugin.js"

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
const TOKEN = "plugin-token"
const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "web")

function createFakeContext({ directory, options, sessions = [] }) {
  const hooks = []
  const rpcs = []
  const emitted = []
  const logs = []
  const listInputs = []
  const ctx = {
    location: { directory, project: { canonical: directory } },
    options,
    session: {
      hook: async (name, callback) => {
        const entry = { name, callback, disposed: false }
        hooks.push(entry)
        return {
          dispose: async () => {
            entry.disposed = true
          },
        }
      },
      list: async (input) => {
        listInputs.push(input)
        return { data: sessions, cursor: {} }
      },
    },
    rpc: {
      register: async (definition, handlers) => {
        const entry = {
          definition,
          handlers,
          disposed: false,
          events: {
            emit: async (name, data) => {
              emitted.push({ name, data })
            },
          },
        }
        rpcs.push(entry)
        return {
          events: entry.events,
          dispose: async () => {
            entry.disposed = true
          },
        }
      },
    },
  }
  const logger = {
    log: (line) => logs.push(String(line)),
    warn: (line) => logs.push(String(line)),
  }
  return { ctx, hooks, rpcs, emitted, logs, logger, listInputs }
}

async function makeTempData() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ocwb-plugin-"))
  return { root, dataDir: path.join(root, "data"), directory: path.join(root, "project") }
}

async function httpJson(url, { method = "GET", token = TOKEN, body } = {}) {
  const headers = { "x-whiteboard-token": token }
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 30))

test("plugin exposes the OpenCode V2 definition", async () => {
  const mod = await import("../src/plugin.js")
  assert.equal(mod.default.id, PLUGIN_ID)
  assert.equal(typeof mod.default.setup, "function")
  assert.equal(PLUGIN_ID, "opencode-whiteboard")
})

test("server plugin starts the shared web service, proxies sessions, and registers prompt hook + RPC", async () => {
  const { root, dataDir, directory } = await makeTempData()
  const fake = createFakeContext({
    directory,
    options: { host: "127.0.0.1", port: 0, dataDir, token: TOKEN, webDir },
    sessions: [
      { id: "ses_a", title: "数学", time: { updated: 200 }, location: { directory } },
      { id: "ses_b", title: "旧会话", time: { updated: 100 }, archived: 123 },
    ],
  })
  const setup = createWhiteboardPluginSetup({ logger: fake.logger, resident: false })
  const cleanup = await setup(fake.ctx)
  try {
    assert.equal(fake.hooks.length, 1)
    assert.equal(fake.hooks[0].name, "prompt")
    assert.equal(fake.rpcs.length, 1)
    assert.equal(fake.rpcs[0].definition.id, "whiteboard")
    assert.equal(fake.logs.length, 1)
    assert.ok(!fake.logs[0].includes(TOKEN), "token must not be written to OpenCode logs")

    const info = await fake.rpcs[0].handlers.info({})
    assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\/\?k=plugin-token$/)
    assert.equal(info.dataDir, dataDir)
    const base = new URL(info.url).origin

    const sessions = await httpJson(`${base}/api/sessions`)
    assert.equal(sessions.status, 200)
    assert.equal(sessions.body.source, "opencode")
    assert.deepEqual(
      sessions.body.sessions.map((session) => ({ id: session.id, directory: session.directory })),
      [{ id: "ses_a", directory }],
    )
    assert.equal(fake.listInputs[0].limit, 50)
    assert.equal("directory" in fake.listInputs[0], false, "session list is not limited to the active location")

    const missingToken = await httpJson(`${base}/api/health`, { token: "wrong" })
    assert.equal(missingToken.status, 401)

    // Upload enters pending queue and emits a change event.
    const uploaded = await httpJson(`${base}/api/sessions/ses_a/uploads`, {
      method: "POST",
      body: {
        imageBase64: PNG_1X1_BASE64,
        annotations: ["这步有问题"],
        meta: { canvasId: "canvas-1", selection: { x: 0, y: 0, w: 10, h: 10 } },
      },
    })
    assert.equal(uploaded.status, 201)
    const upload = uploaded.body.upload
    assert.equal(upload.pending, true)
    await flush()
    assert.ok(fake.emitted.some((event) => event.name === "changed" && event.data.sessionID === "ses_a" && event.data.count === 1))

    const pending = await fake.rpcs[0].handlers.pending({ sessionID: "ses_a" })
    assert.deepEqual(
      pending.uploads.map((item) => ({ id: item.id, sessionId: item.sessionId, annotations: item.annotations })),
      [{ id: upload.id, sessionId: "ses_a", annotations: ["这步有问题"] }],
    )

    // Prompt for another session does not touch ses_a's queue.
    const otherEvent = { sessionID: "ses_b", prompt: { text: "hi", files: [] }, delivery: "steer" }
    await fake.hooks[0].callback(otherEvent)
    assert.equal(otherEvent.prompt.files.length, 0)
    assert.equal((await fake.rpcs[0].handlers.pending({ sessionID: "ses_a" })).uploads.length, 1)

    // Next prompt in the target session gets the PNG as a file attachment and annotations appended.
    const event = { sessionID: "ses_a", prompt: { text: "请检查这道题", files: [] }, delivery: "steer" }
    await fake.hooks[0].callback(event)
    assert.equal(event.prompt.files.length, 1)
    const file = event.prompt.files[0]
    assert.match(file.name, /^whiteboard-\d{8}-\d{6}-[0-9a-f]{4}\.png$/)
    assert.ok(file.uri.startsWith("data:image/png;base64,"))
    assert.deepEqual(Buffer.from(file.uri.split(",")[1], "base64"), Buffer.from(PNG_1X1_BASE64, "base64"))
    assert.equal(file.description, "这步有问题")
    assert.deepEqual(file.mention, { start: 0, end: file.name.length + 1, text: `@${file.name}` })
    assert.equal(event.prompt.text, `@${file.name} 请检查这道题\n\n[白板备注]\n- 这步有问题`)
    assert.equal(event.prompt.text.slice(file.mention.start, file.mention.end), file.mention.text)

    await flush()
    assert.deepEqual((await fake.rpcs[0].handlers.pending({ sessionID: "ses_a" })).uploads, [])
    assert.ok(fake.emitted.some((ev) => ev.name === "changed" && ev.data.sessionID === "ses_a" && ev.data.count === 0))

    // A prompt with no pending uploads leaves the prompt unchanged.
    const plain = { sessionID: "ses_a", prompt: { text: "普通消息" }, delivery: "steer" }
    await fake.hooks[0].callback(plain)
    assert.equal(plain.prompt.text, "普通消息")
    assert.equal(plain.prompt.files, undefined)

    // requeue + drop through RPC
    const requeued = await httpJson(`${base}/api/sessions/ses_a/uploads/${upload.id}/requeue`, { method: "POST" })
    assert.equal(requeued.status, 200)
    assert.equal((await fake.rpcs[0].handlers.pending({ sessionID: "ses_a" })).uploads.length, 1)
    const dropped = await fake.rpcs[0].handlers.drop({ sessionID: "ses_a", uploadID: upload.id })
    assert.deepEqual(dropped, { ok: true })
    assert.deepEqual((await fake.rpcs[0].handlers.pending({ sessionID: "ses_a" })).uploads, [])
  } finally {
    await cleanup()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("JPEG uploads are attached as inline data:image/jpeg mentions with a .jpg name", async () => {
  const { root, dataDir, directory } = await makeTempData()
  const fake = createFakeContext({
    directory,
    options: { host: "127.0.0.1", port: 0, dataDir, token: TOKEN, webDir },
    sessions: [{ id: "ses_jpg", title: "JPEG", time: { updated: 1 }, directory }],
  })
  const cleanup = await createWhiteboardPluginSetup({ logger: fake.logger, resident: false })(fake.ctx)
  try {
    const base = new URL((await fake.rpcs[0].handlers.info({})).url).origin
    const app0 = Buffer.alloc(18)
    app0.writeUInt16BE(0xffe0, 0)
    app0.writeUInt16BE(16, 2)
    const sof = Buffer.alloc(19)
    sof.writeUInt16BE(0xffc0, 0)
    sof.writeUInt16BE(17, 2)
    sof[4] = 8
    sof.writeUInt16BE(480, 5)
    sof.writeUInt16BE(640, 7)
    sof[9] = 3
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])])
    const res = await httpJson(`${base}/api/sessions/ses_jpg/uploads`, {
      method: "POST",
      body: { imageBase64: jpeg.toString("base64"), annotations: [] },
    })
    assert.equal(res.status, 201)
    const event = { sessionID: "ses_jpg", prompt: { text: "检查" }, delivery: "steer" }
    await fake.hooks[0].callback(event)
    assert.equal(event.prompt.files.length, 1)
    const file = event.prompt.files[0]
    assert.ok(file.uri.startsWith("data:image/jpeg;base64,"))
    assert.match(file.name, /^whiteboard-\d{8}-\d{6}-[0-9a-f]{4}\.jpg$/)
    assert.deepEqual(Buffer.from(file.uri.split(",")[1], "base64"), jpeg)
  } finally {
    await cleanup()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("concurrent prompt admissions consume pending uploads only once and keep order", async () => {
  const { root, dataDir, directory } = await makeTempData()
  const fake = createFakeContext({
    directory,
    options: { host: "127.0.0.1", port: 0, dataDir, token: TOKEN, webDir },
    sessions: [{ id: "ses_a", title: "Math", time: { updated: 1 }, directory }],
  })
  const cleanup = await createWhiteboardPluginSetup({ logger: fake.logger, resident: false })(fake.ctx)
  try {
    const base = new URL((await fake.rpcs[0].handlers.info({})).url).origin
    for (const note of ["第一张", "第二张"]) {
      const res = await httpJson(`${base}/api/sessions/ses_a/uploads`, {
        method: "POST",
        body: { imageBase64: PNG_1X1_BASE64, annotations: [note] },
      })
      assert.equal(res.status, 201)
    }
    const event1 = { sessionID: "ses_a", prompt: { text: "A" }, delivery: "steer" }
    const event2 = { sessionID: "ses_a", prompt: { text: "B" }, delivery: "steer" }
    await Promise.all([fake.hooks[0].callback(event1), fake.hooks[0].callback(event2)])
    const withFiles = [event1, event2].filter((event) => (event.prompt.files ?? []).length > 0)
    assert.equal(withFiles.length, 1)
    assert.equal(withFiles[0].prompt.files.length, 2)
    assert.match(withFiles[0].prompt.text, /第一张[\s\S]*第二张/)
  } finally {
    await cleanup()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("multiple locations share one HTTP listener and merge their sessions", async () => {
  const { root, dataDir, directory } = await makeTempData()
  const options = { host: "127.0.0.1", port: 0, dataDir, token: TOKEN, webDir }
  const first = createFakeContext({
    directory: path.join(directory, "one"),
    options,
    sessions: [{ id: "ses_1", title: "One", time: { updated: 100 } }],
  })
  const second = createFakeContext({
    directory: path.join(directory, "two"),
    options,
    sessions: [{ id: "ses_2", title: "Two", time: { updated: 300 } }],
  })
  const setup = createWhiteboardPluginSetup({ logger: first.logger, resident: false })
  const cleanup1 = await setup(first.ctx)
  const cleanup2 = await setup(second.ctx)
  try {
    const info1 = await first.rpcs[0].handlers.info({})
    const info2 = await second.rpcs[0].handlers.info({})
    assert.equal(info1.url, info2.url)
    const base = new URL(info1.url).origin
    const response = await httpJson(`${base}/api/sessions`)
    assert.deepEqual(
      response.body.sessions.map((session) => session.id),
      ["ses_2", "ses_1"],
    )
    // Cleanup of one location keeps the shared server alive.
    await cleanup1()
    const stillUp = await httpJson(`${base}/api/health`)
    assert.equal(stillUp.status, 200)
  } finally {
    await cleanup1()
    await cleanup2()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("returns an empty session list with guidance instead of an unattached local session", async () => {
  const { root, dataDir, directory } = await makeTempData()
  const fake = createFakeContext({
    directory,
    options: { host: "127.0.0.1", port: 0, dataDir, token: TOKEN, webDir },
    sessions: [],
  })
  const cleanup = await createWhiteboardPluginSetup({ logger: fake.logger, resident: false })(fake.ctx)
  try {
    const base = new URL((await fake.rpcs[0].handlers.info({})).url).origin
    const response = await httpJson(`${base}/api/sessions`)
    assert.equal(response.status, 200)
    assert.equal(response.body.source, "opencode")
    assert.deepEqual(response.body.sessions, [])
    assert.match(response.body.warning, /还没有 OpenCode 会话/)
  } finally {
    await cleanup()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("separate plugin module instances share one HTTP listener via the runtime key", async () => {
  const { root, dataDir, directory } = await makeTempData()
  const runtimeKey = Symbol("whiteboard-shared-runtime-test")
  const options = { host: "127.0.0.1", port: 0, dataDir, token: TOKEN, webDir }
  const first = createFakeContext({
    directory: path.join(directory, "one"),
    options,
    sessions: [{ id: "ses_1", title: "One", time: { updated: 100 } }],
  })
  const second = createFakeContext({
    directory: path.join(directory, "two"),
    options,
    sessions: [{ id: "ses_2", title: "Two", time: { updated: 300 } }],
  })
  const cleanup1 = await createWhiteboardPluginSetup({ logger: first.logger, resident: false, runtimeKey })(first.ctx)
  const cleanup2 = await createWhiteboardPluginSetup({ logger: second.logger, resident: false, runtimeKey })(second.ctx)
  try {
    const info1 = await first.rpcs[0].handlers.info({})
    const info2 = await second.rpcs[0].handlers.info({})
    assert.equal(info1.url, info2.url)
    const response = await httpJson(`${new URL(info1.url).origin}/api/sessions`)
    assert.deepEqual(
      response.body.sessions.map((session) => session.id),
      ["ses_2", "ses_1"],
    )
  } finally {
    await cleanup1()
    await cleanup2()
    delete globalThis[runtimeKey]
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("service stays resident after all locations unload and lists sessions via the local service fallback", async () => {
  const { root, dataDir, directory } = await makeTempData()
  const runtimeKey = Symbol("whiteboard-resident-runtime-test")
  let fallbackCalls = 0
  const fake = createFakeContext({
    directory,
    options: { host: "127.0.0.1", port: 0, dataDir, token: TOKEN, webDir },
    sessions: [{ id: "ses_ctx", title: "Context session", time: { updated: 100 } }],
  })
  const setup = createWhiteboardPluginSetup({
    logger: fake.logger,
    runtimeKey,
    fetchSessions: async () => {
      fallbackCalls += 1
      return [
        { id: "ses_live", title: "Live session", time: { updated: 500 }, location: { directory: "/tmp/live" } },
        { id: "ses_archived", title: "Archived", time: { updated: 400 }, archived: 1 },
      ]
    },
  })
  const cleanup = await setup(fake.ctx)
  const base = new URL((await fake.rpcs[0].handlers.info({})).url).origin
  try {
    const before = await httpJson(`${base}/api/sessions`)
    assert.deepEqual(before.body.sessions.map((session) => session.id), ["ses_ctx"])
    assert.equal(fallbackCalls, 0)

    await cleanup()
    const health = await httpJson(`${base}/api/health`)
    assert.equal(health.status, 200, "listener must stay alive when the last location unloads")
    const after = await httpJson(`${base}/api/sessions`)
    assert.equal(after.status, 200)
    assert.equal(fallbackCalls, 1)
    assert.deepEqual(
      after.body.sessions.map((session) => ({ id: session.id, directory: session.directory })),
      [{ id: "ses_live", directory: "/tmp/live" }],
    )
    assert.equal(after.body.warning, undefined)
    assert.match(fake.logs.join("\n"), /stays resident/)
  } finally {
    await cleanup.stop()
    delete globalThis[runtimeKey]
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("invalid port option fails fast without leaking state", async () => {
  const { root, dataDir, directory } = await makeTempData()
  const fake = createFakeContext({
    directory,
    options: { host: "127.0.0.1", port: 70000, dataDir, token: TOKEN, webDir },
  })
  const setup = createWhiteboardPluginSetup({ logger: fake.logger, resident: false })
  await assert.rejects(() => setup(fake.ctx), /invalid port/)
  await fs.rm(root, { recursive: true, force: true })
})
