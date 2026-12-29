import type { Stroke } from "./canvas/types"

export interface SessionInfo {
  id: string
  title: string
  updatedAt?: number | null
  directory?: string | null
  local?: boolean
}

export interface SessionListResponse {
  sessions: SessionInfo[]
  source: "opencode" | "local"
  warning?: string
}

export interface UploadMeta {
  canvasId?: string
  selection?: { x: number; y: number; w: number; h: number }
}

export interface UploadInfo {
  id: string
  sessionId: string
  filename: string
  mime: string
  bytes: number
  sha256: string
  width: number | null
  height: number | null
  annotations: string[]
  meta: UploadMeta
  createdAt: number
  pending: boolean
}

export class ApiError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.code = code
  }
}

const TOKEN_KEY = "wb.token"

function resolveToken(): string {
  const params = new URLSearchParams(window.location.search)
  const fromUrl = params.get("k")
  if (fromUrl) {
    try {
      window.localStorage.setItem(TOKEN_KEY, fromUrl)
    } catch {
      // Ignore storage failures (private mode).
    }
    params.delete("k")
    const query = params.toString()
    window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`)
    return fromUrl
  }
  try {
    return window.localStorage.getItem(TOKEN_KEY) ?? ""
  } catch {
    return ""
  }
}

let token = resolveToken()

export function getToken(): string {
  return token
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (token) headers.set("x-whiteboard-token", token)
  const response = await fetch(path, { ...init, headers })
  let payload: unknown = null
  const text = await response.text()
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  }
  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string } } | null)?.error
    if (response.status === 401) {
      throw new ApiError(401, error?.code ?? "unauthorized", "访问令牌缺失或无效，请使用带 ?k= 的完整链接重新打开")
    }
    throw new ApiError(response.status, error?.code ?? "request_failed", error?.message ?? `请求失败（${response.status}）`)
  }
  return payload as T
}

function uploadUrl(sessionId: string, uploadId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}`
}

export async function listSessions(): Promise<SessionListResponse> {
  return request<SessionListResponse>("/api/sessions")
}

export async function listUploads(sessionId: string): Promise<UploadInfo[]> {
  const result = await request<{ uploads: UploadInfo[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/uploads`)
  return result.uploads
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ""
  const chunkSize = 0x8000
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize))
  }
  return btoa(binary)
}

export async function uploadSelection(params: {
  sessionId: string
  blob: Blob
  annotations: string[]
  meta: UploadMeta
}): Promise<UploadInfo> {
  const imageBase64 = arrayBufferToBase64(await params.blob.arrayBuffer())
  const result = await request<{ upload: UploadInfo }>(`/api/sessions/${encodeURIComponent(params.sessionId)}/uploads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      imageBase64,
      annotations: params.annotations,
      meta: params.meta,
    }),
  })
  return result.upload
}

export function uploadImageUrl(sessionId: string, uploadId: string): string {
  return `${uploadUrl(sessionId, uploadId)}/image?k=${encodeURIComponent(token)}`
}

export async function requeueUpload(sessionId: string, uploadId: string): Promise<UploadInfo> {
  const result = await request<{ upload: UploadInfo }>(`${uploadUrl(sessionId, uploadId)}/requeue`, { method: "POST" })
  return result.upload
}

export async function removePending(sessionId: string, uploadId: string): Promise<void> {
  await request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/pending/${encodeURIComponent(uploadId)}`, {
    method: "DELETE",
  })
}

export async function deleteUpload(sessionId: string, uploadId: string): Promise<void> {
  await request<{ ok: boolean }>(uploadUrl(sessionId, uploadId), { method: "DELETE" })
}

export interface BenchmarkTestRound {
  ms: number
  [key: string]: number
}

export interface BenchmarkTest {
  id: string
  name: string
  category: string | null
  rounds: BenchmarkTestRound[]
  medianMs: number
  minMs: number
  maxMs: number
  meanMs: number
}

export interface BenchmarkDevice {
  soc: string | null
  label: string | null
  platform: string | null
  browser: string | null
  cores: number | null
  memory: number | null
}

export interface BenchmarkRun {
  id: string
  createdAt: number
  version: number
  device: BenchmarkDevice
  startedAt: number | null
  durationMs: number | null
  tests: BenchmarkTest[]
}

export interface BenchmarkFinding {
  level: "info" | "warning"
  title: string
  detail: string
}

export interface BenchmarkAnalysis {
  summary: {
    totalMedianMs: number
    slowestTest: { id: string; name: string; medianMs: number } | null
    medians: Record<string, number>
  }
  findings: BenchmarkFinding[]
  previousId: string | null
}

export interface BenchmarkSummary {
  id: string
  createdAt: number
  device: BenchmarkDevice
  durationMs: number | null
  totalMedianMs: number
  medians: Record<string, number>
}

export async function pingBenchmark(payload: string): Promise<{ ok: boolean; bytes: number }> {
  return request<{ ok: boolean; bytes: number }>("/api/benchmarks/ping", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: payload,
  })
}

export async function submitBenchmark(payload: unknown): Promise<{ run: BenchmarkRun; analysis: BenchmarkAnalysis }> {
  return request<{ run: BenchmarkRun; analysis: BenchmarkAnalysis }>("/api/benchmarks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  })
}

export async function listBenchmarks(limit = 10): Promise<BenchmarkSummary[]> {
  const result = await request<{ runs: BenchmarkSummary[] }>(`/api/benchmarks?limit=${limit}`)
  return result.runs
}

export interface BenchmarkContent {
  id: string
  createdAt: number
  width: number
  height: number
  strokes: Stroke[]
  strokeCount: number
  pointCount: number
}

export async function getBenchmarkContent(): Promise<BenchmarkContent | null> {
  const result = await request<{ content: BenchmarkContent | null }>("/api/benchmark-content")
  return result.content
}

export async function saveBenchmarkContent(payload: {
  width: number
  height: number
  strokes: Stroke[]
}): Promise<BenchmarkContent> {
  const result = await request<{ content: BenchmarkContent }>("/api/benchmark-content", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  })
  return result.content
}

export async function deleteBenchmarkContent(): Promise<void> {
  await request<{ ok: boolean }>("/api/benchmark-content", { method: "DELETE" })
}
