import { randomBytes } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { HttpError } from "./store.js"

export const MAX_BENCHMARK_BYTES = 256 * 1024
const MAX_TESTS = 30
const MAX_ROUNDS = 20
const MAX_ROUND_MS = 600000
const TEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const DETAIL_KEYS = ["drawMs", "encodeMs", "avgFrameMs", "bytes", "width", "height", "frames", "points", "strokes"]

function cleanText(value, maxLength) {
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text) return null
  return text.slice(0, maxLength)
}

function cleanNumber(value, min, max, integer = false) {
  if (value === null || value === undefined || value === "") return null
  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max) return null
  if (integer && !Number.isInteger(number)) return null
  return number
}

function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function roundNumber(value) {
  return Math.round(value * 100) / 100
}

function normalizeDevice(value) {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? value : {}
  // Whitelist only coarse, benchmark-relevant fields. Raw user-agent, IPs, identifiers
  // and any other fields sent by the client are deliberately dropped.
  return {
    soc: cleanText(raw.soc, 80),
    label: cleanText(raw.label, 80),
    platform: cleanText(raw.platform, 40),
    browser: cleanText(raw.browser, 40),
    cores: cleanNumber(raw.cores, 1, 1024, true),
    memory: cleanNumber(raw.memory, 0, 1024),
  }
}

function normalizeRound(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_benchmark", "each round must be an object")
  }
  const ms = cleanNumber(value.ms, 0, MAX_ROUND_MS)
  if (ms === null) throw new HttpError(400, "invalid_benchmark", "round.ms must be a number between 0 and 600000")
  const round = { ms: roundNumber(ms) }
  if (value.details && typeof value.details === "object" && !Array.isArray(value.details)) {
    for (const key of DETAIL_KEYS) {
      const number = cleanNumber(value.details[key], 0, 1e12)
      if (number !== null) round[key] = roundNumber(number)
    }
  }
  return round
}

function normalizeTest(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_benchmark", `tests[${index}] must be an object`)
  }
  const id = typeof value.id === "string" && TEST_ID_RE.test(value.id) ? value.id : null
  if (!id) throw new HttpError(400, "invalid_benchmark", `tests[${index}].id is invalid`)
  if (!Array.isArray(value.rounds) || value.rounds.length === 0) {
    throw new HttpError(400, "invalid_benchmark", `tests[${index}].rounds must be a non-empty array`)
  }
  if (value.rounds.length > MAX_ROUNDS) {
    throw new HttpError(400, "invalid_benchmark", `tests[${index}].rounds has too many entries`)
  }
  const rounds = value.rounds.map(normalizeRound)
  const values = rounds.map((round) => round.ms)
  const medianMs = roundNumber(median(values))
  return {
    id,
    name: cleanText(value.name, 160) || id,
    category: cleanText(value.category, 40),
    rounds,
    medianMs,
    minMs: roundNumber(Math.min(...values)),
    maxMs: roundNumber(Math.max(...values)),
    meanMs: roundNumber(values.reduce((sum, item) => sum + item, 0) / values.length),
  }
}

export function normalizeBenchmarkPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(400, "invalid_benchmark", "payload must be an object")
  }
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_BENCHMARK_BYTES) {
    throw new HttpError(413, "benchmark_too_large", `benchmark payload exceeds ${MAX_BENCHMARK_BYTES} bytes`)
  }
  if (!Array.isArray(payload.tests) || payload.tests.length === 0) {
    throw new HttpError(400, "invalid_benchmark", "tests must be a non-empty array")
  }
  if (payload.tests.length > MAX_TESTS) {
    throw new HttpError(400, "invalid_benchmark", "too many tests")
  }
  const seen = new Set()
  const tests = payload.tests.map((test, index) => {
    const normalized = normalizeTest(test, index)
    if (seen.has(normalized.id)) throw new HttpError(400, "invalid_benchmark", `duplicate test id: ${normalized.id}`)
    seen.add(normalized.id)
    return normalized
  })
  return {
    version: 1,
    device: normalizeDevice(payload.device),
    startedAt: cleanNumber(payload.startedAt, 0, 8.64e15),
    durationMs: cleanNumber(payload.durationMs, 0, 3600000),
    tests,
  }
}

function formatMs(value) {
  if (!Number.isFinite(value)) return "?"
  if (value >= 1000) return `${(value / 1000).toFixed(2)}s`
  return `${value.toFixed(value < 10 ? 1 : 0)}ms`
}

function byId(tests) {
  const map = {}
  for (const test of tests) map[test.id] = test
  return map
}

function findTest(map, id) {
  return map[id]?.medianMs ?? null
}

export function summarizeBenchmark(record) {
  const medians = Object.fromEntries(record.tests.map((test) => [test.id, test.medianMs]))
  const totalMedianMs = roundNumber(record.tests.reduce((sum, test) => sum + test.medianMs, 0))
  return {
    id: record.id,
    createdAt: record.createdAt,
    device: record.device,
    durationMs: record.durationMs ?? null,
    totalMedianMs,
    medians,
  }
}

export function analyzeBenchmark(record, previous = null) {
  const map = byId(record.tests)
  const medians = Object.fromEntries(record.tests.map((test) => [test.id, test.medianMs]))
  const findings = []
  const add = (level, title, detail) => findings.push({ level, title, detail })

  const jpegLarge = findTest(map, "export_jpeg_large")
  const pngLarge = findTest(map, "export_png_large")
  const jpegDense = findTest(map, "export_jpeg_dense")
  const pngDense = findTest(map, "export_png_dense")
  const renderTypical = findTest(map, "render_typical")
  const renderDense = findTest(map, "render_dense")
  const upload = findTest(map, "upload_64kb")

  if (jpegLarge !== null && pngLarge !== null) {
    const ratio = pngLarge / Math.max(jpegLarge, 0.01)
    if (pngLarge > 200 || ratio > 3) {
      add(
        "warning",
        "PNG 编码是主要开销",
        `1120×770 同类内容：JPEG 中位 ${formatMs(jpegLarge)}，PNG 中位 ${formatMs(pngLarge)}（约 ${ratio.toFixed(1)}×）。移动端建议保持默认 JPEG 导出，需要无损时再切换 PNG。`,
      )
    } else {
      add("info", "JPEG / PNG 导出速度接近", `1120×770：JPEG ${formatMs(jpegLarge)}，PNG ${formatMs(pngLarge)}（${ratio.toFixed(1)}×）。`)
    }
  }

  if (jpegLarge !== null && jpegDense !== null) {
    const ratio = jpegDense / Math.max(jpegLarge, 0.01)
    if (jpegDense > 100 && ratio > 2) {
      add(
        "warning",
        "密集笔迹导出偏慢",
        `JPEG 1120×770：典型内容 ${formatMs(jpegLarge)}，密集笔迹 ${formatMs(jpegDense)}（${ratio.toFixed(1)}×），瓶颈来自大量笔迹的重绘而非编码。可减少画布同时保留的笔迹或降低采样点密度。`,
      )
    } else {
      add("info", "密集笔迹导出正常", `JPEG 1120×770：典型 ${formatMs(jpegLarge)}，密集 ${formatMs(jpegDense)}。`)
    }
  }

  if (jpegDense !== null && pngDense !== null) {
    const ratio = pngDense / Math.max(jpegDense, 0.01)
    if (pngDense > 300 && ratio > 2.5) {
      add("warning", "密集内容 PNG 更慢", `密集笔迹 1120×770：JPEG ${formatMs(jpegDense)}，PNG ${formatMs(pngDense)}（约 ${ratio.toFixed(1)}×）。`)
    }
  }

  if (renderTypical !== null) {
    const level = renderTypical > 16 ? "warning" : "info"
    add(
      level,
      "典型笔迹重绘",
      `典型内容重绘中位 ${formatMs(renderTypical)}/帧${renderTypical > 16 ? "，超过 16ms 可能掉帧；建议减少可见笔迹或采样点。" : "，书写交互应保持流畅。"}`,
    )
  }

  const outliers = []
  for (const test of record.tests) {
    for (let index = 0; index < test.rounds.length; index += 1) {
      const ms = test.rounds[index].ms
      if (test.medianMs > 0 && ms > Math.max(500, test.medianMs * 3)) {
        outliers.push({ test, round: index + 1, ms, medianMs: test.medianMs })
      }
    }
  }
  if (outliers.length > 0) {
    outliers.sort((a, b) => b.ms - a.ms)
    const shown = outliers
      .slice(0, 3)
      .map((item) => `${item.test.name} 第 ${item.round} 轮 ${formatMs(item.ms)}（该项中位 ${formatMs(item.medianMs)}）`)
      .join("；")
    add(
      "warning",
      "存在偶发长尾卡顿",
      `${shown}${outliers.length > 3 ? ` 等共 ${outliers.length} 轮` : ""}。这类单轮异常通常来自浏览器后台调度/GC 或设备降频，结果统计以中位数为准；若反复出现可能是浏览器异步编码被节流。`,
    )
  }
  if (renderDense !== null) {
    const level = renderDense > 33 ? "warning" : "info"
    add(
      level,
      "密集笔迹重绘",
      `密集内容重绘中位 ${formatMs(renderDense)}/帧${renderDense > 33 ? "，长草稿页可能出现明显卡顿。" : "，仍可接受。"}`,
    )
  }
  if (upload !== null) {
    const level = upload > 300 ? "warning" : "info"
    add(level, "网络上传（64KB）", `中位 ${formatMs(upload)}${upload > 300 ? "，网络延迟偏高，请检查平板到 OpenCode 主机的链路。" : "，网络链路正常。"}`)
  }

  for (const [label, prefix] of [
    ["JPEG", "export_jpeg"],
    ["PNG", "export_png"],
  ]) {
    const series = [2, 3, 4]
      .map((scale) => [scale, findTest(map, `${prefix}_${scale}x`)])
      .filter((entry) => entry[1] !== null)
    if (series.length < 2) continue
    const first = series[0]
    const last = series[series.length - 1]
    const pixelRatio = (last[0] / first[0]) ** 2
    const timeRatio = last[1] / Math.max(first[1], 0.01)
    const text = series.map(([scale, ms]) => `${scale}× ${formatMs(ms)}`).join(" → ")
    add(
      "info",
      `${label} 多倍采样开销`,
      `450×270 基准内容：${text}。${last[0]}× 输出像素数是 ${first[0]}× 的 ${pixelRatio.toFixed(1)} 倍，中位耗时约 ${timeRatio.toFixed(1)} 倍。`,
    )
    const maxScale = series[series.length - 1][0]
    const maxMs = series[series.length - 1][1]
    const threshold = label === "PNG" ? 800 : 300
    if (maxScale === 4 && maxMs > threshold) {
      add(
        "warning",
        `${label} 4× 上采样偏慢`,
        `4× 上采样（1800×1080）中位 ${formatMs(maxMs)}。日常建议保持默认 1×，确需更清晰时优先 2×/3×；大图或 PNG 4× 的编码开销明显更高。`,
      )
    }
  }

  const sorted = [...record.tests].sort((a, b) => b.medianMs - a.medianMs)
  if (sorted.length > 0) {
    const slowest = sorted[0]
    const total = record.tests.reduce((sum, test) => sum + test.medianMs, 0)
    add(
      "info",
      "最耗时测试",
      `${slowest.name}：中位 ${formatMs(slowest.medianMs)}，约占各项中位耗时总和的 ${total > 0 ? Math.round((slowest.medianMs / total) * 100) : 0}%。`,
    )
  }

  const previousSummary = previous ? summarizeBenchmark(previous) : null
  if (record.device.soc && previousSummary) {
    const currentTotal = summarizeBenchmark(record).totalMedianMs
    const previousTotal = previousSummary.totalMedianMs
    if (previousTotal > 0) {
      const delta = ((currentTotal - previousTotal) / previousTotal) * 100
      const direction = delta <= 0 ? "更快" : "更慢"
      add(
        "info",
        "与同 SoC 上次测试对比",
        `上次（${new Date(previous.createdAt).toLocaleString("zh-CN")}）各项中位耗时总和 ${formatMs(previousTotal)}，本次 ${formatMs(currentTotal)}，${direction} ${Math.abs(delta).toFixed(1)}%。`,
      )
    }
  } else if (!record.device.soc) {
    add("info", "未填写 SoC 型号", "填写 SoC 型号后，后续可以与同型号设备的历史结果做对比。")
  }

  return {
    summary: {
      totalMedianMs: roundNumber(record.tests.reduce((sum, test) => sum + test.medianMs, 0)),
      slowestTest: sorted[0] ? { id: sorted[0].id, name: sorted[0].name, medianMs: sorted[0].medianMs } : null,
      medians,
    },
    findings,
    previousId: previous?.id ?? null,
  }
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  await fs.rename(tmp, file)
}

export class BenchmarkStore {
  constructor({ dataDir, now = () => new Date() }) {
    this.dir = path.join(dataDir, "benchmarks")
    this.now = now
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true })
  }

  async readAll() {
    let entries
    try {
      entries = await fs.readdir(this.dir)
    } catch (error) {
      if (error && error.code === "ENOENT") return []
      throw error
    }
    const records = []
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue
      try {
        const record = JSON.parse(await fs.readFile(path.join(this.dir, entry), "utf8"))
        if (record && typeof record.id === "string" && Array.isArray(record.tests)) records.push(record)
      } catch {
        // Skip corrupt entries.
      }
    }
    records.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    return records
  }

  async list(limit = 20) {
    const records = await this.readAll()
    return records.slice(0, Math.max(1, Math.min(100, Number(limit) || 20)))
  }

  async add(payload) {
    const normalized = normalizeBenchmarkPayload(payload)
    const previous =
      normalized.device.soc
        ? (await this.readAll()).find(
            (record) => record.device?.soc && record.device.soc.toLowerCase() === normalized.device.soc.toLowerCase(),
          ) ?? null
        : null
    const now = this.now()
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
    const id = `${stamp}-${randomBytes(4).toString("hex")}`
    const record = { id, createdAt: now.getTime(), ...normalized }
    await writeJsonAtomic(path.join(this.dir, `${id}.json`), record)
    return { record, analysis: analyzeBenchmark(record, previous) }
  }
}
