import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { createWhiteboardApp } from "../src/server/http.js"

const TOKEN = "bench-token"
let tmpDir
let dataDir
let server
let baseUrl

async function api(pathname, options = {}) {
  const headers = new Headers(options.headers)
  headers.set("x-whiteboard-token", TOKEN)
  if (options.body && !headers.has("content-type")) headers.set("content-type", "application/json")
  return fetch(`${baseUrl}${pathname}`, { ...options, headers })
}

function round(ms, details) {
  return details ? { ms, details } : { ms }
}

function benchmarkPayload(overrides = {}) {
  return {
    version: 1,
    device: {
      soc: "Test SoC",
      label: "平板",
      platform: "Android",
      browser: "Chrome",
      cores: 8,
      memory: 4,
      // Fields below are not whitelisted and must be dropped by the server.
      userAgent: "SECRET-UA",
      email: "secret@example.com",
      ip: "10.0.0.1",
    },
    startedAt: 1798524000000,
    durationMs: 12345,
    extraField: "should be ignored",
    tests: [
      { id: "render_typical", name: "典型重绘", category: "render", rounds: [round(8), round(9), round(10)] },
      { id: "render_dense", name: "密集重绘", category: "render", rounds: [round(50), round(48), round(52)] },
      {
        id: "export_jpeg_large",
        name: "JPEG 大选区",
        category: "export",
        rounds: [round(100, { drawMs: 5, encodeMs: 95, bytes: 50000 }), round(110, { drawMs: 6, encodeMs: 104 }), round(105)],
      },
      {
        id: "export_png_large",
        name: "PNG 大选区",
        category: "export",
        rounds: [round(2000, { drawMs: 5, encodeMs: 1995 }), round(2100), round(1950)],
      },
      { id: "upload_64kb", name: "上传 64KB", category: "network", rounds: [round(400), round(450), round(420)] },
    ],
    ...overrides,
  }
}

before(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ocwb-bench-"))
  dataDir = path.join(tmpDir, "data")
  const app = createWhiteboardApp({
    dataDir,
    token: TOKEN,
    webDir: path.join(tmpDir, "web"),
    sessionProvider: { list: async () => ({ sessions: [], source: "local" }) },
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

test("benchmark endpoints require the whiteboard token", async () => {
  assert.equal((await fetch(`${baseUrl}/api/benchmarks`)).status, 401)
  assert.equal((await fetch(`${baseUrl}/api/benchmarks/ping`, { method: "POST", body: "{}" })).status, 401)
})

test("ping accepts a 64KB payload and reports the received byte count", async () => {
  const body = JSON.stringify({ data: "x".repeat(64 * 1024) })
  const response = await api("/api/benchmarks/ping", { method: "POST", body })
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.equal(result.ok, true)
  assert.equal(result.bytes, Buffer.byteLength(body))
})

test("rejects malformed benchmark payloads", async () => {
  const empty = await api("/api/benchmarks", { method: "POST", body: JSON.stringify({ tests: [] }) })
  assert.equal(empty.status, 400)
  const badRound = await api("/api/benchmarks", {
    method: "POST",
    body: JSON.stringify({ tests: [{ id: "t1", rounds: [{ ms: "fast" }] }] }),
  })
  assert.equal(badRound.status, 400)
  const dup = await api("/api/benchmarks", {
    method: "POST",
    body: JSON.stringify({ tests: [{ id: "t1", rounds: [{ ms: 1 }] }, { id: "t1", rounds: [{ ms: 2 }] }] }),
  })
  assert.equal(dup.status, 400)
})

test("stores sanitized benchmark results, returns analysis and lists summaries", async () => {
  const response = await api("/api/benchmarks", { method: "POST", body: JSON.stringify(benchmarkPayload()) })
  assert.equal(response.status, 201)
  const { run, analysis } = await response.json()

  // Privacy whitelist: raw UA / email / IP / arbitrary fields are not persisted.
  assert.deepEqual(run.device, { soc: "Test SoC", label: "平板", platform: "Android", browser: "Chrome", cores: 8, memory: 4 })
  const rawFile = await fs.readFile(path.join(dataDir, "benchmarks", `${run.id}.json`), "utf8")
  assert.ok(!rawFile.includes("SECRET-UA"))
  assert.ok(!rawFile.includes("secret@example.com"))
  assert.ok(!rawFile.includes("10.0.0.1"))
  assert.ok(!rawFile.includes("extraField"))
  assert.equal(run.tests[0].medianMs, 9)
  assert.equal(run.tests[0].minMs, 8)
  assert.equal(run.tests[0].maxMs, 10)
  assert.equal(run.tests[0].meanMs, 9)
  assert.equal(run.tests[2].rounds[0].encodeMs, 95)
  assert.equal(run.tests[2].rounds[0].extraKey, undefined)

  assert.equal(analysis.previousId, null)
  const titles = analysis.findings.map((finding) => finding.title)
  assert.ok(titles.includes("PNG 编码是主要开销"))
  assert.ok(titles.includes("密集笔迹重绘"))
  assert.ok(titles.includes("网络上传（64KB）"))
  assert.equal(analysis.summary.totalMedianMs, 9 + 50 + 105 + 2000 + 420)
  assert.equal(analysis.summary.slowestTest.id, "export_png_large")

  const list = await (await api("/api/benchmarks?limit=5")).json()
  assert.equal(list.runs.length, 1)
  assert.equal(list.runs[0].id, run.id)
  assert.equal(list.runs[0].totalMedianMs, analysis.summary.totalMedianMs)
  assert.equal(list.runs[0].device.soc, "Test SoC")
})

test("analyzes 2x/3x/4x upscaled export cases", async () => {
  const response = await api("/api/benchmarks", {
    method: "POST",
    body: JSON.stringify({
      version: 1,
      device: { soc: "Scale SoC", label: "平板", platform: "Android", browser: "Chrome", cores: 8, memory: 4 },
      tests: [
        { id: "export_jpeg_2x", name: "JPEG 2x", category: "export", rounds: [round(100, { width: 900, height: 540 }), round(110), round(105)] },
        { id: "export_jpeg_3x", name: "JPEG 3x", category: "export", rounds: [round(200), round(210), round(205)] },
        { id: "export_jpeg_4x", name: "JPEG 4x", category: "export", rounds: [round(420, { width: 1800, height: 1080 }), round(400), round(410)] },
        { id: "export_png_2x", name: "PNG 2x", category: "export", rounds: [round(120), round(130), round(125)] },
        { id: "export_png_3x", name: "PNG 3x", category: "export", rounds: [round(500), round(520), round(510)] },
        { id: "export_png_4x", name: "PNG 4x", category: "export", rounds: [round(1500), round(1600), round(1550)] },
      ],
    }),
  })
  assert.equal(response.status, 201)
  const { analysis } = await response.json()
  const titles = analysis.findings.map((finding) => finding.title)
  assert.ok(titles.includes("JPEG 多倍采样开销"))
  assert.ok(titles.includes("PNG 多倍采样开销"))
  assert.ok(titles.includes("PNG 4× 上采样偏慢"))
  const jpegFinding = analysis.findings.find((finding) => finding.title === "JPEG 多倍采样开销")
  assert.match(jpegFinding.detail, /2× 105ms → 3× 205ms → 4× 410ms/)
  assert.match(jpegFinding.detail, /4\.0 倍/)
  assert.match(jpegFinding.detail, /3\.9 倍/)
})

test("flags long-tail outlier rounds separately from the median", async () => {
  const response = await api("/api/benchmarks", {
    method: "POST",
    body: JSON.stringify({
      version: 1,
      device: { soc: "Outlier SoC", label: "平板", platform: "Android", browser: "Chrome", cores: 8, memory: 4 },
      tests: [
        { id: "export_png_dense", name: "PNG 密集", category: "export", rounds: [round(100), round(110), round(8000), round(105), round(95)] },
      ],
    }),
  })
  assert.equal(response.status, 201)
  const { analysis } = await response.json()
  const finding = analysis.findings.find((item) => item.title === "存在偶发长尾卡顿")
  assert.ok(finding)
  assert.match(finding.detail, /第 3 轮 8\.00s/)
  assert.match(finding.detail, /以中位数为准/)
})

test("saves, loads and deletes custom benchmark content with validation", async () => {
  const initial = await api("/api/benchmark-content")
  assert.equal(initial.status, 200)
  assert.equal((await initial.json()).content, null)

  const invalid = await api("/api/benchmark-content", {
    method: "PUT",
    body: JSON.stringify({ width: 1120, height: 770, strokes: [] }),
  })
  assert.equal(invalid.status, 400)
  const badPoint = await api("/api/benchmark-content", {
    method: "PUT",
    body: JSON.stringify({ width: 1120, height: 770, strokes: [{ size: 4, points: [{ x: "a", y: 2 }] }] }),
  })
  assert.equal(badPoint.status, 400)
  const badSize = await api("/api/benchmark-content", {
    method: "PUT",
    body: JSON.stringify({ width: 50, height: 770, strokes: [{ size: 4, points: [{ x: 1, y: 2 }] }] }),
  })
  assert.equal(badSize.status, 400)

  const payload = {
    width: 1120,
    height: 770,
    extra: "must be dropped",
    strokes: [
      {
        id: "s1",
        color: "#FF0000",
        size: 5.25,
        extraStroke: "dropped",
        points: [
          { x: 10.1234, y: 20.5678, p: 0.6, extraPoint: true },
          { x: 30, y: 40 },
        ],
      },
    ],
  }
  const saved = await api("/api/benchmark-content", { method: "PUT", body: JSON.stringify(payload) })
  assert.equal(saved.status, 200)
  const { content } = await saved.json()
  assert.equal(content.width, 1120)
  assert.equal(content.height, 770)
  assert.equal(content.strokeCount, 1)
  assert.equal(content.pointCount, 2)
  assert.equal(content.strokes[0].color, "#ff0000")
  assert.equal(content.strokes[0].size, 5.25)
  assert.deepEqual(content.strokes[0].points[0], { x: 10.12, y: 20.57, p: 0.6 })
  assert.equal(content.strokes[0].points[1].p, 0.5)
  const raw = await fs.readFile(path.join(dataDir, "benchmark-content.json"), "utf8")
  assert.ok(!raw.includes("must be dropped"))
  assert.ok(!raw.includes("extraStroke"))
  assert.ok(!raw.includes("extraPoint"))

  const loaded = await api("/api/benchmark-content")
  assert.equal((await loaded.json()).content.id, content.id)

  const cleared = await api("/api/benchmark-content", { method: "DELETE" })
  assert.equal(cleared.status, 200)
  assert.equal((await (await api("/api/benchmark-content")).json()).content, null)
})

test("compares against the previous run with the same SoC", async () => {
  const second = benchmarkPayload({
    device: { soc: "test soc", label: "平板", platform: "Android", browser: "Chrome", cores: 8, memory: 4 },
    tests: [
      { id: "render_typical", name: "典型重绘", category: "render", rounds: [round(4), round(5), round(6)] },
      { id: "export_jpeg_large", name: "JPEG 大选区", category: "export", rounds: [round(50), round(55), round(60)] },
    ],
  })
  const response = await api("/api/benchmarks", { method: "POST", body: JSON.stringify(second) })
  assert.equal(response.status, 201)
  const { analysis } = await response.json()
  assert.ok(analysis.previousId)
  const comparison = analysis.findings.find((finding) => finding.title === "与同 SoC 上次测试对比")
  assert.ok(comparison)
  assert.match(comparison.detail, /本次/)
})
