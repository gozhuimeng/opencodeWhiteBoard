import { useCallback, useEffect, useRef, useState } from "react"
import * as api from "../api"
import type { BenchmarkContent } from "../api"
import { drawStroke } from "../canvas/engine"
import type { Stroke } from "../canvas/types"

const WIDTH = 1120
const HEIGHT = 770
const COLORS = ["#111827", "#2563eb", "#dc2626", "#059669"]
const SIZES = [3, 5, 8]

interface Props {
  content: BenchmarkContent | null
  onContentChange: (content: BenchmarkContent | null) => void
  disabled?: boolean
}

function cloneStroke(stroke: Stroke): Stroke {
  return { ...stroke, points: stroke.points.map((point) => ({ ...point })) }
}

function fitContentStrokes(strokes: Stroke[], srcW: number, srcH: number): Stroke[] {
  if (srcW === WIDTH && srcH === HEIGHT) return strokes.map(cloneStroke)
  const scale = Math.min(WIDTH / srcW, HEIGHT / srcH)
  const offsetX = (WIDTH - srcW * scale) / 2
  const offsetY = (HEIGHT - srcH * scale) / 2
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

export default function BenchmarkContentCanvas({ content, onContentChange, disabled = false }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const strokesRef = useRef<Stroke[]>([])
  const undoRef = useRef<Stroke[][]>([])
  const currentStrokeRef = useRef<Stroke | null>(null)
  const activePointerRef = useRef<number | null>(null)
  const eraseSnapshotRef = useRef<Stroke[] | null>(null)

  const [tool, setTool] = useState<"pen" | "eraser">("pen")
  const [color, setColor] = useState(COLORS[0])
  const [size, setSize] = useState(SIZES[1])
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<{ text: string; tone: "info" | "success" | "error" } | null>(null)
  const toolRef = useRef(tool)
  const colorRef = useRef(color)
  const sizeRef = useRef(size)
  const disabledRef = useRef(disabled)
  toolRef.current = tool
  colorRef.current = color
  sizeRef.current = size
  disabledRef.current = disabled

  const redraw = useCallback(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext("2d")
    if (!ctx) return
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = "#ffffff"
    ctx.fillRect(0, 0, WIDTH, HEIGHT)
    for (const stroke of strokesRef.current) drawStroke(ctx, stroke)
    if (currentStrokeRef.current) drawStroke(ctx, currentStrokeRef.current)
  }, [])

  // Load/replace canvas when the saved cloud content changes.
  useEffect(() => {
    const strokes = content ? fitContentStrokes(content.strokes, content.width, content.height) : []
    strokesRef.current = strokes
    undoRef.current = []
    currentStrokeRef.current = null
    setDirty(false)
    redraw()
  }, [content, redraw])

  useEffect(() => {
    redraw()
    return () => {
      activePointerRef.current = null
      currentStrokeRef.current = null
    }
  }, [redraw])

  const toLogical = (event: PointerEvent): { x: number; y: number } => {
    const canvas = canvasRef.current
    if (!canvas) return { x: 0, y: 0 }
    const rect = canvas.getBoundingClientRect()
    return {
      x: ((event.clientX - rect.left) / Math.max(1, rect.width)) * WIDTH,
      y: ((event.clientY - rect.top) / Math.max(1, rect.height)) * HEIGHT,
    }
  }

  const pressureOf = (event: PointerEvent): number => {
    if (event.pointerType === "pen" && event.pressure > 0) return Math.min(1, Math.max(0.01, event.pressure))
    return 0.5
  }

  const appendPoint = useCallback((event: PointerEvent, world: { x: number; y: number }, pressure: number) => {
    const stroke = currentStrokeRef.current
    if (!stroke) return
    const last = stroke.points[stroke.points.length - 1]
    if (last) {
      const dx = world.x - last.x
      const dy = world.y - last.y
      if (dx * dx + dy * dy < 0.16 && Math.abs(pressure - last.p) < 0.05) return
    }
    stroke.points.push({ x: world.x, y: world.y, p: pressure })
    void event
  }, [])

  const eraseAt = useCallback(
    (x: number, y: number) => {
      const radius = Math.max(12, sizeRef.current * 2)
      const next = strokesRef.current.filter(
        (stroke) => !stroke.points.some((point) => (point.x - x) ** 2 + (point.y - y) ** 2 <= radius * radius),
      )
      if (next.length !== strokesRef.current.length) {
        strokesRef.current = next
        setDirty(true)
        redraw()
      }
    },
    [redraw],
  )

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (disabledRef.current) return
    if (event.pointerType === "touch") return
    if (event.pointerType === "mouse" && event.button !== 0) return
    if (activePointerRef.current !== null) return
    event.preventDefault()
    const native = event.nativeEvent
    activePointerRef.current = native.pointerId
    try {
      event.currentTarget.setPointerCapture(native.pointerId)
    } catch {
      // Ignore capture failures.
    }
    const world = toLogical(native)
    if (toolRef.current === "eraser") {
      eraseSnapshotRef.current = strokesRef.current.map(cloneStroke)
      eraseAt(world.x, world.y)
      return
    }
    currentStrokeRef.current = {
      id: `bench-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      color: colorRef.current,
      size: sizeRef.current,
      points: [{ x: world.x, y: world.y, p: pressureOf(native) }],
    }
    redraw()
  }

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const native = event.nativeEvent
    if (activePointerRef.current !== native.pointerId) return
    event.preventDefault()
    if (toolRef.current === "eraser") {
      const world = toLogical(native)
      eraseAt(world.x, world.y)
      return
    }
    if (!currentStrokeRef.current) return
    const coalesced = typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : []
    if (coalesced.length > 0) {
      for (const item of coalesced) appendPoint(item, toLogical(item), pressureOf(item))
    } else {
      appendPoint(native, toLogical(native), pressureOf(native))
    }
    redraw()
  }

  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const native = event.nativeEvent
    if (activePointerRef.current !== native.pointerId) return
    try {
      event.currentTarget.releasePointerCapture(native.pointerId)
    } catch {
      // Ignore release failures.
    }
    activePointerRef.current = null
    if (toolRef.current === "eraser") {
      const snapshot = eraseSnapshotRef.current
      eraseSnapshotRef.current = null
      if (snapshot && snapshot.length !== strokesRef.current.length) {
        undoRef.current.push(snapshot)
        setDirty(true)
      }
      redraw()
      return
    }
    const stroke = currentStrokeRef.current
    currentStrokeRef.current = null
    if (stroke && stroke.points.length > 0) {
      appendPoint(native, toLogical(native), pressureOf(native))
      undoRef.current.push(strokesRef.current.map(cloneStroke))
      strokesRef.current = [...strokesRef.current, stroke]
      setDirty(true)
    }
    redraw()
  }

  const handleUndo = () => {
    if (disabled) return
    const previous = undoRef.current.pop()
    if (!previous) return
    strokesRef.current = previous
    setDirty(true)
    redraw()
  }

  const handleClearCanvas = () => {
    if (disabled || strokesRef.current.length === 0) return
    undoRef.current.push(strokesRef.current.map(cloneStroke))
    strokesRef.current = []
    setDirty(true)
    redraw()
  }

  const handleSave = async () => {
    if (disabled || saving) return
    if (strokesRef.current.length === 0) {
      setStatus({ text: "画布为空，请先绘制内容再保存", tone: "error" })
      return
    }
    setSaving(true)
    setStatus(null)
    try {
      const saved = await api.saveBenchmarkContent({
        width: WIDTH,
        height: HEIGHT,
        strokes: strokesRef.current.map(cloneStroke),
      })
      setDirty(false)
      setStatus({
        text: `已保存到云端：${saved.strokeCount} 条笔迹 / ${saved.pointCount} 点，后续测试将使用这张画面`,
        tone: "success",
      })
      onContentChange(saved)
    } catch (error) {
      setStatus({ text: `保存失败：${error instanceof Error ? error.message : String(error)}`, tone: "error" })
    } finally {
      setSaving(false)
    }
  }

  const handleClearCloud = async () => {
    if (disabled || saving) return
    if (!content && strokesRef.current.length === 0) return
    if (!window.confirm("清除云端保存的测试画面并清空画布？后续将恢复使用内置合成画面。")) return
    setSaving(true)
    setStatus(null)
    try {
      await api.deleteBenchmarkContent()
      strokesRef.current = []
      undoRef.current = []
      currentStrokeRef.current = null
      setDirty(false)
      redraw()
      onContentChange(null)
      setStatus({ text: "已清除云端画面，后续测试将使用内置合成画面", tone: "info" })
    } catch (error) {
      setStatus({ text: `清除失败：${error instanceof Error ? error.message : String(error)}`, tone: "error" })
    } finally {
      setSaving(false)
    }
  }

  const savedAt = content ? new Date(content.createdAt).toLocaleString("zh-CN") : null

  return (
    <div className="bench-draw">
      <div className="bench-draw-toolbar">
        <div className="tool-group">
          <button className={`tool ${tool === "pen" ? "active" : ""}`} disabled={disabled} onClick={() => setTool("pen")}>
            画笔
          </button>
          <button className={`tool ${tool === "eraser" ? "active" : ""}`} disabled={disabled} onClick={() => setTool("eraser")}>
            橡皮
          </button>
        </div>
        <span className="divider" />
        <div className="tool-group colors">
          {COLORS.map((value) => (
            <button
              key={value}
              className={`swatch ${color === value ? "active" : ""}`}
              style={{ backgroundColor: value }}
              disabled={disabled || tool === "eraser"}
              onClick={() => {
                setColor(value)
                setTool("pen")
              }}
              aria-label={`颜色 ${value}`}
            />
          ))}
        </div>
        <span className="divider" />
        <div className="tool-group">
          {SIZES.map((value) => (
            <button
              key={value}
              className={`tool ${size === value ? "active" : ""}`}
              disabled={disabled}
              onClick={() => setSize(value)}
            >
              {value === 3 ? "细" : value === 5 ? "中" : "粗"}
            </button>
          ))}
        </div>
        <span className="divider" />
        <div className="tool-group">
          <button className="tool" disabled={disabled} onClick={handleUndo}>
            撤销
          </button>
          <button className="tool" disabled={disabled || strokesRef.current.length === 0} onClick={handleClearCanvas}>
            清空画布
          </button>
        </div>
        <span className="divider" />
        <div className="tool-group">
          <button className="primary bench-save" disabled={disabled || saving} onClick={() => void handleSave()}>
            {saving ? "保存中…" : "保存到云端"}
          </button>
          <button className="ghost" disabled={disabled || saving || (!content && strokesRef.current.length === 0)} onClick={() => void handleClearCloud()}>
            清除云端画面
          </button>
        </div>
      </div>

      <div className={`bench-draw-stage ${disabled ? "disabled" : ""}`}>
        <canvas
          ref={canvasRef}
          width={WIDTH}
          height={HEIGHT}
          className="bench-draw-canvas"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onContextMenu={(event) => event.preventDefault()}
        />
      </div>

      <div className="bench-draw-status">
        <span>
          {content
            ? `云端画面：${content.strokeCount} 条笔迹 / ${content.pointCount} 点 · 保存于 ${savedAt}`
            : "云端暂无自定义画面，当前将使用内置合成画面"}
          {dirty ? " · 画布有未保存修改" : ""}
        </span>
        {status && <strong className={`bench-draw-message ${status.tone}`}>{status.text}</strong>}
      </div>
    </div>
  )
}
