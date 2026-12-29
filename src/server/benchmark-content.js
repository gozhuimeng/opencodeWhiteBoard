import { randomBytes } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { HttpError } from "./store.js"

export const MAX_CONTENT_BYTES = 4 * 1024 * 1024
const MAX_STROKES = 2000
const MAX_POINTS = 200000
const MAX_POINTS_PER_STROKE = 20000
const MAX_COORD = 100000
const COLOR_RE = /^#[0-9a-fA-F]{6}$/
const STROKE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function normalizeBenchmarkContent(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(400, "invalid_content", "payload must be an object")
  }
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_CONTENT_BYTES) {
    throw new HttpError(413, "content_too_large", `benchmark content exceeds ${MAX_CONTENT_BYTES} bytes`)
  }
  const width = Number(payload.width)
  const height = Number(payload.height)
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 100 || width > 4000 || height < 100 || height > 4000) {
    throw new HttpError(400, "invalid_content", "width and height must be integers between 100 and 4000")
  }
  if (!Array.isArray(payload.strokes) || payload.strokes.length === 0) {
    throw new HttpError(400, "invalid_content", "strokes must be a non-empty array")
  }
  if (payload.strokes.length > MAX_STROKES) {
    throw new HttpError(400, "invalid_content", "too many strokes")
  }
  let totalPoints = 0
  const strokes = payload.strokes.map((stroke, strokeIndex) => {
    if (!stroke || typeof stroke !== "object" || Array.isArray(stroke)) {
      throw new HttpError(400, "invalid_content", `strokes[${strokeIndex}] must be an object`)
    }
    const color = typeof stroke.color === "string" && COLOR_RE.test(stroke.color) ? stroke.color.toLowerCase() : "#111827"
    const size = Number(stroke.size)
    if (!Number.isFinite(size) || size < 0.5 || size > 64) {
      throw new HttpError(400, "invalid_content", `strokes[${strokeIndex}].size is invalid`)
    }
    if (!Array.isArray(stroke.points) || stroke.points.length === 0) {
      throw new HttpError(400, "invalid_content", `strokes[${strokeIndex}].points must be a non-empty array`)
    }
    if (stroke.points.length > MAX_POINTS_PER_STROKE) {
      throw new HttpError(400, "invalid_content", `strokes[${strokeIndex}] has too many points`)
    }
    totalPoints += stroke.points.length
    if (totalPoints > MAX_POINTS) throw new HttpError(413, "content_too_large", "too many points in benchmark content")
    const points = stroke.points.map((point, pointIndex) => {
      const x = Number(point?.x)
      const y = Number(point?.y)
      const p = point?.p === undefined ? 0.5 : Number(point.p)
      if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > MAX_COORD || Math.abs(y) > MAX_COORD) {
        throw new HttpError(400, "invalid_content", `strokes[${strokeIndex}].points[${pointIndex}] is invalid`)
      }
      if (!Number.isFinite(p)) {
        throw new HttpError(400, "invalid_content", `strokes[${strokeIndex}].points[${pointIndex}].p is invalid`)
      }
      return { x: round(x, 2), y: round(y, 2), p: round(Math.min(1, Math.max(0, p)), 3) }
    })
    const id =
      typeof stroke.id === "string" && STROKE_ID_RE.test(stroke.id) ? stroke.id.slice(0, 64) : `stroke-${strokeIndex}`
    return { id, color, size: round(size, 2), points }
  })
  // Only whitelisted fields survive; extra metadata sent by clients is dropped.
  return { width, height, strokes }
}

function contentPath(dataDir) {
  return path.join(dataDir, "benchmark-content.json")
}

export async function loadBenchmarkContent(dataDir) {
  try {
    const content = JSON.parse(await fs.readFile(contentPath(dataDir), "utf8"))
    if (!content || typeof content.id !== "string" || !Array.isArray(content.strokes)) return null
    return content
  } catch (error) {
    if (error && error.code === "ENOENT") return null
    throw error
  }
}

export async function saveBenchmarkContent(dataDir, payload) {
  const normalized = normalizeBenchmarkContent(payload)
  const now = new Date()
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
  const content = {
    id: `${stamp}-${randomBytes(4).toString("hex")}`,
    createdAt: now.getTime(),
    ...normalized,
    strokeCount: normalized.strokes.length,
    pointCount: normalized.strokes.reduce((sum, stroke) => sum + stroke.points.length, 0),
  }
  await fs.mkdir(dataDir, { recursive: true })
  const file = contentPath(dataDir)
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(content)}\n`, "utf8")
  await fs.rename(tmp, file)
  return content
}

export async function deleteBenchmarkContent(dataDir) {
  await fs.rm(contentPath(dataDir), { force: true })
  return { ok: true }
}
