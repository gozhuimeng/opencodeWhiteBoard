import { createHash, randomBytes } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_ANNOTATIONS = 20
export const MAX_ANNOTATION_LENGTH = 2000

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const UPLOAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = "HttpError"
    this.status = status
    this.code = code
  }
}

export function assertSessionId(sessionId) {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId) || sessionId.includes("..")) {
    throw new HttpError(400, "invalid_session_id", "Invalid session id")
  }
  return sessionId
}

function assertUploadId(uploadId) {
  if (typeof uploadId !== "string" || !UPLOAD_ID_RE.test(uploadId) || uploadId.includes("..")) {
    throw new HttpError(400, "invalid_upload_id", "Invalid upload id")
  }
  return uploadId
}

function readPngSize(buffer) {
  if (buffer.length < 24) return null
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (!width || !height) return null
  return { width, height }
}

export function decodePngBase64(imageBase64) {
  if (typeof imageBase64 !== "string" || imageBase64.length === 0) {
    throw new HttpError(400, "invalid_image", "imageBase64 is required")
  }
  const stripped = imageBase64.replace(/^data:image\/png;base64,/, "").replace(/\s+/g, "")
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
    throw new HttpError(400, "invalid_image", "imageBase64 is not valid base64")
  }
  const buffer = Buffer.from(stripped, "base64")
  if (buffer.length < PNG_SIGNATURE.length || !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new HttpError(400, "invalid_image", "image must be a PNG")
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new HttpError(413, "image_too_large", `image exceeds ${MAX_IMAGE_BYTES} bytes`)
  }
  return buffer
}

export function normalizeAnnotations(value) {
  if (value == null) return []
  if (!Array.isArray(value)) throw new HttpError(400, "invalid_annotations", "annotations must be an array")
  if (value.length > MAX_ANNOTATIONS) throw new HttpError(400, "invalid_annotations", "too many annotations")
  const result = []
  for (const item of value) {
    if (typeof item !== "string") throw new HttpError(400, "invalid_annotations", "annotation must be a string")
    const text = item.trim()
    if (!text) continue
    if (text.length > MAX_ANNOTATION_LENGTH) {
      throw new HttpError(400, "invalid_annotations", "annotation is too long")
    }
    result.push(text)
  }
  return result
}

function normalizeSelection(value) {
  if (value == null) return null
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_meta", "meta.selection must be an object")
  }
  const numbers = ["x", "y", "w", "h"].map((key) => {
    const number = Number(value[key])
    if (!Number.isFinite(number)) throw new HttpError(400, "invalid_meta", `meta.selection.${key} must be a number`)
    return number
  })
  const [x, y, w, h] = numbers
  if (w <= 0 || h <= 0) throw new HttpError(400, "invalid_meta", "meta.selection must have positive width and height")
  return { x, y, w, h }
}

function normalizeMeta(meta) {
  if (meta == null) return {}
  if (typeof meta !== "object" || Array.isArray(meta)) throw new HttpError(400, "invalid_meta", "meta must be an object")
  const result = {}
  if (typeof meta.canvasId === "string" && meta.canvasId.trim()) {
    result.canvasId = meta.canvasId.trim().slice(0, 128)
  }
  const selection = normalizeSelection(meta.selection)
  if (selection) result.selection = selection
  return result
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  await fs.rename(tmp, file)
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"))
  } catch (error) {
    if (error && error.code === "ENOENT") return fallback
    throw error
  }
}

function formatStamp(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
}

export class WhiteboardStore {
  constructor({ dataDir, now = () => new Date(), randomId = () => randomBytes(4).toString("hex") }) {
    this.dataDir = dataDir
    this.now = now
    this.randomId = randomId
    this.queues = new Map()
  }

  async init() {
    await fs.mkdir(path.join(this.dataDir, "sessions"), { recursive: true })
  }

  sessionDir(sessionId) {
    return path.join(this.dataDir, "sessions", assertSessionId(sessionId))
  }

  uploadsDir(sessionId) {
    return path.join(this.sessionDir(sessionId), "uploads")
  }

  pendingPath(sessionId) {
    return path.join(this.sessionDir(sessionId), "pending.json")
  }

  async serialize(sessionId, task) {
    const previous = this.queues.get(sessionId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(task)
    this.queues.set(sessionId, next.catch(() => {}))
    return next
  }

  async readPending(sessionId) {
    const value = await readJson(this.pendingPath(sessionId), [])
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : []
  }

  async writePending(sessionId, ids) {
    await writeJsonAtomic(this.pendingPath(sessionId), ids)
  }

  uploadInfo(meta, pendingIds) {
    return { ...meta, pending: pendingIds.includes(meta.id) }
  }

  async addUpload({ sessionId, imageBase64, annotations, meta }) {
    assertSessionId(sessionId)
    const buffer = decodePngBase64(imageBase64)
    const cleanAnnotations = normalizeAnnotations(annotations)
    const cleanMeta = normalizeMeta(meta)
    const size = readPngSize(buffer)

    return this.serialize(sessionId, async () => {
      const dir = this.uploadsDir(sessionId)
      await fs.mkdir(dir, { recursive: true })
      const now = this.now()
      let id = `${formatStamp(now)}-${this.randomId()}`
      while (true) {
        try {
          await fs.access(path.join(dir, `${id}.json`))
          id = `${formatStamp(now)}-${this.randomId()}`
        } catch (error) {
          if (error && error.code === "ENOENT") break
          throw error
        }
      }
      const filename = `${id}.png`
      const record = {
        id,
        sessionId,
        filename,
        mime: "image/png",
        bytes: buffer.length,
        sha256: createHash("sha256").update(buffer).digest("hex"),
        width: size?.width ?? null,
        height: size?.height ?? null,
        annotations: cleanAnnotations,
        meta: cleanMeta,
        createdAt: now.getTime(),
      }
      await fs.writeFile(path.join(dir, filename), buffer)
      await writeJsonAtomic(path.join(dir, `${id}.json`), record)
      const pending = await this.readPending(sessionId)
      if (!pending.includes(id)) await this.writePending(sessionId, [...pending, id])
      return this.uploadInfo(record, [id])
    })
  }

  async listUploads(sessionId) {
    assertSessionId(sessionId)
    const dir = this.uploadsDir(sessionId)
    let entries
    try {
      entries = await fs.readdir(dir)
    } catch (error) {
      if (error && error.code === "ENOENT") return []
      throw error
    }
    const pending = await this.readPending(sessionId)
    const records = []
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue
      let record
      try {
        record = JSON.parse(await fs.readFile(path.join(dir, entry), "utf8"))
      } catch {
        continue
      }
      if (!record || typeof record.id !== "string") continue
      try {
        await fs.access(path.join(dir, `${record.id}.png`))
      } catch {
        continue
      }
      records.push(this.uploadInfo(record, pending))
    }
    records.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    return records
  }

  imagePath(sessionId, uploadId) {
    assertSessionId(sessionId)
    assertUploadId(uploadId)
    return path.join(this.uploadsDir(sessionId), `${uploadId}.png`)
  }

  async getUpload(sessionId, uploadId) {
    assertSessionId(sessionId)
    assertUploadId(uploadId)
    const dir = this.uploadsDir(sessionId)
    const record = await readJson(path.join(dir, `${uploadId}.json`), null)
    if (!record) throw new HttpError(404, "upload_not_found", "Upload not found")
    const imagePath = this.imagePath(sessionId, uploadId)
    try {
      await fs.access(imagePath)
    } catch {
      throw new HttpError(404, "upload_not_found", "Upload image not found")
    }
    return { record, imagePath }
  }

  /**
   * Atomically takes all pending uploads for a session (used by the prompt hook).
   * Pending is cleared inside the per-session serialized section so concurrent
   * prompt admissions cannot attach the same upload twice.
   */
  async consumePending(sessionId) {
    assertSessionId(sessionId)
    return this.serialize(sessionId, async () => {
      const pending = await this.readPending(sessionId)
      if (pending.length === 0) return []
      const records = []
      for (const uploadId of pending) {
        try {
          const { record } = await this.getUpload(sessionId, uploadId)
          records.push(record)
        } catch {
          // Skip missing or malformed records; the queue is still cleared below.
        }
      }
      await this.writePending(sessionId, [])
      return records
    })
  }

  async requeueUpload(sessionId, uploadId) {
    assertSessionId(sessionId)
    assertUploadId(uploadId)
    return this.serialize(sessionId, async () => {
      await this.getUpload(sessionId, uploadId)
      const pending = await this.readPending(sessionId)
      if (!pending.includes(uploadId)) await this.writePending(sessionId, [...pending, uploadId])
      const { record } = await this.getUpload(sessionId, uploadId)
      return this.uploadInfo(record, [uploadId])
    })
  }

  async removePending(sessionId, uploadId) {
    assertSessionId(sessionId)
    assertUploadId(uploadId)
    return this.serialize(sessionId, async () => {
      const pending = await this.readPending(sessionId)
      await this.writePending(
        sessionId,
        pending.filter((id) => id !== uploadId),
      )
      return { ok: true }
    })
  }

  async deleteUpload(sessionId, uploadId) {
    assertSessionId(sessionId)
    assertUploadId(uploadId)
    return this.serialize(sessionId, async () => {
      const dir = this.uploadsDir(sessionId)
      await fs.rm(path.join(dir, `${uploadId}.png`), { force: true })
      await fs.rm(path.join(dir, `${uploadId}.json`), { force: true })
      const pending = await this.readPending(sessionId)
      await this.writePending(
        sessionId,
        pending.filter((id) => id !== uploadId),
      )
      return { ok: true }
    })
  }

  async listSessionIds() {
    let entries
    try {
      entries = await fs.readdir(path.join(this.dataDir, "sessions"), { withFileTypes: true })
    } catch (error) {
      if (error && error.code === "ENOENT") return []
      throw error
    }
    return entries.filter((entry) => entry.isDirectory() && SESSION_ID_RE.test(entry.name)).map((entry) => entry.name)
  }
}
