import { withUiActivity } from "../canvas/activity"
import { drawStroke } from "../canvas/engine"
import type { Stroke } from "../canvas/types"
import { pingBenchmark } from "../api"

export interface BenchmarkCaseResult {
  ms: number
  details: Record<string, number>
}

export interface BenchmarkCase {
  id: string
  name: string
  category: "render" | "export" | "network"
  description: string
  run: (round: number) => Promise<BenchmarkCaseResult>
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeStrokes(width: number, height: number, count: number, pointsPerStroke: number, seed: number): Stroke[] {
  const random = mulberry32(seed)
  const colors = ["#111827", "#2563eb", "#dc2626", "#059669"]
  const strokes: Stroke[] = []
  for (let strokeIndex = 0; strokeIndex < count; strokeIndex += 1) {
    const startX = width * (0.04 + 0.92 * random())
    const startY = height * (0.05 + 0.9 * random())
    const amplitude = Math.min(width, height) * (0.03 + 0.1 * random())
    const phase = random() * Math.PI * 2
    const points = []
    const steps = Math.max(6, Math.round(pointsPerStroke / 6))
    for (let pointIndex = 0; pointIndex < pointsPerStroke; pointIndex += 1) {
      const t = pointIndex / Math.max(1, pointsPerStroke - 1)
      const angle = phase + t * Math.PI * 2 * steps
      const radius = amplitude * (0.4 + 0.6 * t)
      const x = Math.min(width - 2, Math.max(2, startX + Math.cos(angle) * radius + t * width * 0.12 * (random() - 0.5)))
      const y = Math.min(height - 2, Math.max(2, startY + Math.sin(angle) * radius * 0.55 + t * height * 0.35))
      points.push({ x, y, p: 0.35 + 0.65 * random() })
    }
    strokes.push({
      id: `bench-${strokeIndex}`,
      color: colors[strokeIndex % colors.length],
      size: 3.5 + random() * 2,
      points,
    })
  }
  return strokes
}

function createCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("Canvas 2D context is unavailable")
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, width, height)
  return { canvas, ctx }
}

function paintAll(ctx: CanvasRenderingContext2D, strokes: Stroke[], width: number, height: number): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, width, height)
  for (const stroke of strokes) drawStroke(ctx, stroke)
}

function blobFromCanvas(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return withUiActivity(
    () =>
      new Promise((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob)
          else reject(new Error(`导出 ${type} 失败`))
        }, type, quality)
      }),
  )
}

async function runRenderTest(strokes: Stroke[], width: number, height: number, frames: number): Promise<BenchmarkCaseResult> {
  const { ctx } = createCanvas(width, height)
  // Warm up once so JIT and glyph/canvas initialization do not dominate round 1.
  paintAll(ctx, strokes, width, height)
  let total = 0
  for (let frame = 0; frame < frames; frame += 1) {
    const start = performance.now()
    paintAll(ctx, strokes, width, height)
    total += performance.now() - start
  }
  const avgFrameMs = total / frames
  return {
    ms: total,
    details: {
      avgFrameMs: Math.round(avgFrameMs * 100) / 100,
      frames,
      points: strokes.reduce((sum, stroke) => sum + stroke.points.length, 0),
      strokes: strokes.length,
      width,
      height,
    },
  }
}

async function runExportTest(
  strokes: Stroke[],
  width: number,
  height: number,
  mime: "image/jpeg" | "image/png",
): Promise<BenchmarkCaseResult> {
  const { canvas, ctx } = createCanvas(width, height)
  const drawStart = performance.now()
  paintAll(ctx, strokes, width, height)
  const drawEnd = performance.now()
  const blob = await blobFromCanvas(canvas, mime, mime === "image/jpeg" ? 0.92 : undefined)
  const end = performance.now()
  const details: Record<string, number> = {
    drawMs: Math.round((drawEnd - drawStart) * 100) / 100,
    encodeMs: Math.round((end - drawEnd) * 100) / 100,
    bytes: blob.size,
    width,
    height,
  }
  return { ms: end - drawStart, details }
}

async function runScaledExportTest(
  scale: number,
  mime: "image/jpeg" | "image/png",
  content: BenchmarkContentLike | null,
): Promise<BenchmarkCaseResult> {
  // A 450×270 base canvas keeps 2×/3×/4× outputs (900×540 / 1350×810 / 1800×1080)
  // below the app's 1800px long-side cap so each multiplier tests a distinct size.
  const baseWidth = 450
  const baseHeight = 270
  const strokes = content
    ? fitStrokes(content.strokes, content.width, content.height, baseWidth, baseHeight)
    : makeStrokes(baseWidth, baseHeight, 14, 100, 20261232)
  const width = baseWidth * scale
  const height = baseHeight * scale
  const { canvas, ctx } = createCanvas(width, height)
  const drawStart = performance.now()
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  for (const stroke of strokes) drawStroke(ctx, stroke)
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  const drawEnd = performance.now()
  const blob = await blobFromCanvas(canvas, mime, mime === "image/jpeg" ? 0.92 : undefined)
  const end = performance.now()
  return {
    ms: end - drawStart,
    details: {
      drawMs: Math.round((drawEnd - drawStart) * 100) / 100,
      encodeMs: Math.round((end - drawEnd) * 100) / 100,
      bytes: blob.size,
      width,
      height,
    },
  }
}

export interface BenchmarkContentLike {
  width: number
  height: number
  strokes: Stroke[]
}

function fitStrokes(strokes: Stroke[], srcW: number, srcH: number, dstW: number, dstH: number): Stroke[] {
  if (srcW === dstW && srcH === dstH) return strokes
  const scale = Math.min(dstW / srcW, dstH / srcH)
  const offsetX = (dstW - srcW * scale) / 2
  const offsetY = (dstH - srcH * scale) / 2
  return strokes.map((stroke) => ({
    ...stroke,
    size: Math.max(0.5, stroke.size * scale),
    points: stroke.points.map((point) => ({
      x: point.x * scale + offsetX,
      y: point.y * scale + offsetY,
      p: point.p,
    })),
  }))
}

function repeatStrokes(strokes: Stroke[], layers = 3): Stroke[] {
  const copies: Stroke[] = []
  for (let layer = 0; layer < layers; layer += 1) {
    const dx = layer === 0 ? 0 : layer === 1 ? 5 : -5
    const dy = layer === 0 ? 0 : layer === 1 ? 4 : -4
    for (const stroke of strokes) {
      copies.push({
        ...stroke,
        id: `${stroke.id}-l${layer}`,
        points: stroke.points.map((point) => ({ x: point.x + dx, y: point.y + dy, p: point.p })),
      })
    }
  }
  return copies
}

function countPoints(strokes: Stroke[]): number {
  return strokes.reduce((sum, stroke) => sum + stroke.points.length, 0)
}

export function createBenchmarkCases(content: BenchmarkContentLike | null = null): BenchmarkCase[] {
  const custom = content && Array.isArray(content.strokes) && content.strokes.length > 0 ? content : null
  const customPoints = custom ? countPoints(custom.strokes) : 0
  const customLabel = custom ? `自定义画面（${custom.strokes.length} 条笔迹 / ${customPoints} 点）` : ""
  const typicalLarge = () =>
    custom ? fitStrokes(custom.strokes, custom.width, custom.height, 1120, 770) : makeStrokes(1120, 770, 30, 160, 20261229)
  const denseLarge = () =>
    custom ? repeatStrokes(fitStrokes(custom.strokes, custom.width, custom.height, 1120, 770), 3) : makeStrokes(1120, 770, 70, 260, 20261230)
  const typicalSmall = () =>
    custom ? fitStrokes(custom.strokes, custom.width, custom.height, 675, 403) : makeStrokes(675, 403, 16, 120, 20261231)

  return [
    {
      id: "render_typical",
      name: "笔迹重绘 · 典型内容",
      category: "render",
      description: custom
        ? `${customLabel} 适配 1120×770，连续重绘 4 帧取平均`
        : "1120×770 画布，30 条笔迹共 4800 个采样点，连续重绘 4 帧取平均",
      run: () => runRenderTest(typicalLarge(), 1120, 770, 4),
    },
    {
      id: "render_dense",
      name: "笔迹重绘 · 密集内容",
      category: "render",
      description: custom
        ? `${customLabel} 复制 3 层（共 ${customPoints * 3} 点）适配 1120×770，连续重绘 2 帧取平均`
        : "1120×770 画布，70 条笔迹共 18200 个采样点，连续重绘 2 帧取平均",
      run: () => runRenderTest(denseLarge(), 1120, 770, 2),
    },
    {
      id: "export_jpeg_small",
      name: "导出 JPEG · 小选区 675×403",
      category: "export",
      description: custom ? `${customLabel} 适配 675×403，1× 导出 JPEG（质量 0.92）` : "典型内容，1× 导出 JPEG（质量 0.92）",
      run: () => runExportTest(typicalSmall(), 675, 403, "image/jpeg"),
    },
    {
      id: "export_jpeg_large",
      name: "导出 JPEG · 大选区 1120×770",
      category: "export",
      description: custom ? `${customLabel} 适配 1120×770，1× 导出 JPEG（质量 0.92）` : "典型内容，1× 导出 JPEG（质量 0.92）",
      run: () => runExportTest(typicalLarge(), 1120, 770, "image/jpeg"),
    },
    {
      id: "export_png_large",
      name: "导出 PNG · 大选区 1120×770",
      category: "export",
      description: custom ? `${customLabel} 适配 1120×770，1× 导出 PNG` : "与 JPEG 大选区相同内容，1× 导出 PNG",
      run: () => runExportTest(typicalLarge(), 1120, 770, "image/png"),
    },
    {
      id: "export_jpeg_dense",
      name: "导出 JPEG · 密集笔迹 1120×770",
      category: "export",
      description: custom
        ? `${customLabel} 复制 3 层（共 ${customPoints * 3} 点），1× 导出 JPEG（质量 0.92）`
        : "70 条笔迹共 18200 点，1× 导出 JPEG（质量 0.92）",
      run: () => runExportTest(denseLarge(), 1120, 770, "image/jpeg"),
    },
    {
      id: "export_png_dense",
      name: "导出 PNG · 密集笔迹 1120×770",
      category: "export",
      description: custom
        ? `${customLabel} 复制 3 层（共 ${customPoints * 3} 点），1× 导出 PNG`
        : "与 JPEG 密集笔迹相同内容，1× 导出 PNG",
      run: () => runExportTest(denseLarge(), 1120, 770, "image/png"),
    },
    {
      id: "export_jpeg_2x",
      name: "导出 JPEG · 2× 上采样 900×540",
      category: "export",
      description: custom
        ? `${customLabel} 适配 450×270 基准后按 2× 渲染导出 JPEG`
        : "450×270 基准内容（14 条笔迹 1400 点）按 2× 渲染后导出 JPEG",
      run: () => runScaledExportTest(2, "image/jpeg", custom),
    },
    {
      id: "export_jpeg_3x",
      name: "导出 JPEG · 3× 上采样 1350×810",
      category: "export",
      description: custom
        ? `${customLabel} 适配 450×270 基准后按 3× 渲染导出 JPEG`
        : "450×270 基准内容按 3× 渲染后导出 JPEG",
      run: () => runScaledExportTest(3, "image/jpeg", custom),
    },
    {
      id: "export_jpeg_4x",
      name: "导出 JPEG · 4× 上采样 1800×1080",
      category: "export",
      description: custom
        ? `${customLabel} 适配 450×270 基准后按 4× 渲染导出 JPEG（1800×1080）`
        : "450×270 基准内容按 4× 渲染后导出 JPEG（1800×1080，未超过 1800 长边上限）",
      run: () => runScaledExportTest(4, "image/jpeg", custom),
    },
    {
      id: "export_png_2x",
      name: "导出 PNG · 2× 上采样 900×540",
      category: "export",
      description: custom
        ? `${customLabel} 适配 450×270 基准后按 2× 渲染导出 PNG`
        : "450×270 基准内容按 2× 渲染后导出 PNG",
      run: () => runScaledExportTest(2, "image/png", custom),
    },
    {
      id: "export_png_3x",
      name: "导出 PNG · 3× 上采样 1350×810",
      category: "export",
      description: custom
        ? `${customLabel} 适配 450×270 基准后按 3× 渲染导出 PNG`
        : "450×270 基准内容按 3× 渲染后导出 PNG",
      run: () => runScaledExportTest(3, "image/png", custom),
    },
    {
      id: "export_png_4x",
      name: "导出 PNG · 4× 上采样 1800×1080",
      category: "export",
      description: custom
        ? `${customLabel} 适配 450×270 基准后按 4× 渲染导出 PNG（1800×1080）`
        : "450×270 基准内容按 4× 渲染后导出 PNG（1800×1080，未超过 1800 长边上限）",
      run: () => runScaledExportTest(4, "image/png", custom),
    },
    {
      id: "upload_64kb",
      name: "上传 64KB 请求",
      category: "network",
      description: "向当前服务端发送 64KB JSON 请求并等待响应",
      run: async () => {
        const payload = JSON.stringify({ data: "x".repeat(64 * 1024) })
        const start = performance.now()
        const result = await pingBenchmark(payload)
        const ms = performance.now() - start
        return { ms, details: { bytes: result.bytes ?? payload.length } }
      },
    },
  ]
}
