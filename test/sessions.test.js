import assert from "node:assert/strict"
import http from "node:http"
import { test } from "node:test"
import { createSessionProvider } from "../src/server/sessions.js"

test("falls back to a local session without an OpenCode URL", async () => {
  const provider = createSessionProvider()
  const result = await provider.list()
  assert.equal(result.source, "local")
  assert.equal(result.sessions[0].id, "local")
})

test("proxies OpenCode sessions with basic auth and maps the fields", async () => {
  let receivedAuth = ""
  let receivedPath = ""
  const fake = http.createServer((req, res) => {
    receivedAuth = req.headers.authorization || ""
    receivedPath = req.url || ""
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        data: [
          { id: "ses_a", title: "Math", time: { updated: 123 }, directory: "/tmp", archived: null },
          { id: "ses_b", title: "Archived", time: { updated: 100 }, archived: 111 },
        ],
      }),
    )
  })
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve))
  const port = fake.address().port
  try {
    const provider = createSessionProvider({ opencodeUrl: `http://127.0.0.1:${port}`, opencodePassword: "secret" })
    const result = await provider.list()
    assert.equal(result.source, "opencode")
    assert.deepEqual(result.sessions, [{ id: "ses_a", title: "Math", updatedAt: 123, directory: "/tmp" }])
    assert.equal(receivedPath, "/api/session?limit=30")
    assert.equal(receivedAuth, `Basic ${Buffer.from("opencode:secret").toString("base64")}`)
  } finally {
    await new Promise((resolve) => fake.close(resolve))
  }
})

test("falls back to local session with a warning when OpenCode is unreachable", async () => {
  const provider = createSessionProvider({
    opencodeUrl: "http://127.0.0.1:1",
    opencodePassword: "secret",
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED")
    },
  })
  const result = await provider.list()
  assert.equal(result.source, "local")
  assert.match(result.warning, /ECONNREFUSED/)
})
