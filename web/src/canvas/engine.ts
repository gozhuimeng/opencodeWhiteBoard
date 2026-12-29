import { withUiActivity } from "./activity"
import type { ExportFormat, Point, Rect, Stroke, Tool, Viewport } from "./types"

export interface EngineOptions {
  onDocChange?: (strokes: Stroke[]) => void
  onSelectionChange?: (selection: Rect | null) => void
  onStateChange?: () => void
  onPenDetected?: () => void
}

const MIN_ZOOM = 0.08
const MAX_ZOOM = 12
const GRID_WORLD_SIZE = 48
const EXPORT_MAX_SIDE = 1800
const EXPORT_MAX_SCALE = 3

function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function pressureWidthFactor(pressure: number): number {
  return 0.38 + 0.62 * clamp(pressure, 0, 1)
}

export function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  const points = stroke.points
  if (points.length === 0) return
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  ctx.strokeStyle = stroke.color
  ctx.fillStyle = stroke.color
  if (points.length === 1) {
    const point = points[0]
    ctx.beginPath()
    ctx.arc(point.x, point.y, Math.max(0.55, (stroke.size * pressureWidthFactor(point.p)) / 2), 0, Math.PI * 2)
    ctx.fill()
    return
  }
  // Stylus events can produce thousands of points per stroke. One stroke() call per
  // segment is pathologically slow on tablets, so collect segments into a few
  // pressure-width buckets and stroke each bucket once as a Path2D.
  const minFactor = 0.38
  const maxFactor = 1
  const levels = 5
  const buckets = new Map<number, Path2D>()
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]
    const current = points[index]
    const factor = (pressureWidthFactor(previous.p) + pressureWidthFactor(current.p)) / 2
    const level = Math.max(0, Math.min(levels, Math.round(((factor - minFactor) / (maxFactor - minFactor)) * levels)))
    let path = buckets.get(level)
    if (!path) {
      path = new Path2D()
      buckets.set(level, path)
    }
    path.moveTo(previous.x, previous.y)
    path.lineTo(current.x, current.y)
  }
  for (const [level, path] of buckets) {
    const factor = minFactor + (level / levels) * (maxFactor - minFactor)
    ctx.lineWidth = Math.max(0.45, stroke.size * factor)
    ctx.stroke(path)
  }
}

function strokeBounds(stroke: Stroke): Rect {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const point of stroke.points) {
    if (point.x < minX) minX = point.x
    if (point.y < minY) minY = point.y
    if (point.x > maxX) maxX = point.x
    if (point.y > maxY) maxY = point.y
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

function strokeIntersectsRect(stroke: Stroke, rect: Rect): boolean {
  const bounds = strokeBounds(stroke)
  const pad = stroke.size
  return (
    bounds.x - pad <= rect.x + rect.w &&
    bounds.x + bounds.w + pad >= rect.x &&
    bounds.y - pad <= rect.y + rect.h &&
    bounds.y + bounds.h + pad >= rect.y
  )
}

function strokeHitByPoint(stroke: Stroke, x: number, y: number, radius: number): boolean {
  for (const point of stroke.points) {
    const dx = point.x - x
    const dy = point.y - y
    if (dx * dx + dy * dy <= radius * radius) return true
  }
  return false
}

function normalizeRect(a: { x: number; y: number }, b: { x: number; y: number }): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  }
}

export class WhiteboardEngine {
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D
  private options: EngineOptions
  private strokes: Stroke[] = []
  private undoStack: Stroke[][] = []
  private redoStack: Stroke[][] = []
  private currentStroke: Stroke | null = null
  private eraseSnapshot: Stroke[] | null = null
  private tool: Tool = "pen"
  private color = "#111827"
  private size = 4.5
  private viewport: Viewport = { x: 0, y: 0, zoom: 1 }
  private selection: Rect | null = null
  private selectionBeforeDrag: Rect | null = null
  private selectStart: Point | null = null
  private activePointerId: number | null = null
  private activePointerType: "pen" | "mouse" | "touch" | null = null
  private touchDraw = true
  private suppressTouchDraw = false
  private penReported = false
  private touches = new Map<number, { x: number; y: number }>()
  private pinch: { cx: number; cy: number; dist: number } | null = null
  private cssWidth = 0
  private cssHeight = 0
  private dpr = 1
  private raf = 0
  private destroyed = false
  private resizeObserver: ResizeObserver

  constructor(canvas: HTMLCanvasElement, options: EngineOptions = {}) {
    this.canvas = canvas
    this.options = options
    const context = canvas.getContext("2d")
    if (!context) throw new Error("Canvas 2D context is unavailable")
    this.ctx = context

    canvas.addEventListener("pointerdown", this.onPointerDown)
    canvas.addEventListener("pointermove", this.onPointerMove)
    canvas.addEventListener("pointerup", this.onPointerUp)
    canvas.addEventListener("pointercancel", this.onPointerUp)
    canvas.addEventListener("wheel", this.onWheel, { passive: false })
    canvas.addEventListener("contextmenu", this.onContextMenu)
    canvas.addEventListener("dragstart", this.onContextMenu)

    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(canvas)
    this.resize()
    this.updateCursor()
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    if (this.raf) cancelAnimationFrame(this.raf)
    this.resizeObserver.disconnect()
    this.canvas.removeEventListener("pointerdown", this.onPointerDown)
    this.canvas.removeEventListener("pointermove", this.onPointerMove)
    this.canvas.removeEventListener("pointerup", this.onPointerUp)
    this.canvas.removeEventListener("pointercancel", this.onPointerUp)
    this.canvas.removeEventListener("wheel", this.onWheel)
    this.canvas.removeEventListener("contextmenu", this.onContextMenu)
    this.canvas.removeEventListener("dragstart", this.onContextMenu)
  }

  loadStrokes(strokes: Stroke[]): void {
    this.strokes = strokes.map((stroke) => ({ ...stroke, points: stroke.points.map((point) => ({ ...point })) }))
    this.undoStack = []
    this.redoStack = []
    this.currentStroke = null
    this.selection = null
    this.options.onSelectionChange?.(null)
    this.emitHistory()
    this.requestRender()
  }

  getStrokes(): Stroke[] {
    return this.strokes
  }

  getSelection(): Rect | null {
    return this.selection
  }

  canUndo(): boolean {
    return this.undoStack.length > 0
  }

  canRedo(): boolean {
    return this.redoStack.length > 0
  }

  hasStrokes(): boolean {
    return this.strokes.length > 0
  }

  setTool(tool: Tool): void {
    if (this.tool === tool) return
    this.tool = tool
    this.cancelTransientDrawing()
    if (tool !== "select" && this.selection) {
      this.selection = null
      this.options.onSelectionChange?.(null)
    }
    this.updateCursor()
    this.requestRender()
  }

  setColor(color: string): void {
    this.color = color
  }

  setSize(size: number): void {
    this.size = clamp(size, 1, 24)
  }

  setTouchDraw(enabled: boolean): void {
    this.touchDraw = enabled
    if (!enabled && this.activePointerType === "touch") this.cancelActiveInteraction()
  }

  isTouchDrawEnabled(): boolean {
    return this.touchDraw
  }

  undo(): void {
    this.cancelTransientDrawing()
    const previous = this.undoStack.pop()
    if (!previous) return
    this.redoStack.push([...this.strokes])
    this.strokes = previous
    this.emitHistory()
  }

  redo(): void {
    this.cancelTransientDrawing()
    const next = this.redoStack.pop()
    if (!next) return
    this.undoStack.push([...this.strokes])
    this.strokes = next
    this.emitHistory()
  }

  clear(): void {
    this.cancelTransientDrawing()
    if (this.strokes.length === 0) return
    this.undoStack.push([...this.strokes])
    this.redoStack = []
    this.strokes = []
    if (this.selection) {
      this.selection = null
      this.options.onSelectionChange?.(null)
    }
    this.emitHistory()
  }

  zoomBy(factor: number): void {
    this.zoomAround(factor, this.cssWidth / 2, this.cssHeight / 2)
  }

  fitContent(): void {
    if (this.strokes.length === 0) {
      this.viewport = { x: 0, y: 0, zoom: 1 }
      this.requestRender()
      return
    }
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const stroke of this.strokes) {
      const bounds = strokeBounds(stroke)
      minX = Math.min(minX, bounds.x - stroke.size)
      minY = Math.min(minY, bounds.y - stroke.size)
      maxX = Math.max(maxX, bounds.x + bounds.w + stroke.size)
      maxY = Math.max(maxY, bounds.y + bounds.h + stroke.size)
    }
    const width = Math.max(1, maxX - minX)
    const height = Math.max(1, maxY - minY)
    const paddingX = Math.min(140, this.cssWidth * 0.15)
    const paddingY = Math.min(180, this.cssHeight * 0.2)
    const zoom = clamp(Math.min((this.cssWidth - paddingX * 2) / width, (this.cssHeight - paddingY * 2) / height), MIN_ZOOM, 3)
    this.viewport = {
      x: this.cssWidth / 2 - (minX + width / 2) * zoom,
      y: this.cssHeight / 2 - (minY + height / 2) * zoom,
      zoom,
    }
    this.requestRender()
  }

  async exportSelection(
    upscale = 1,
    format: ExportFormat = "jpeg",
  ): Promise<{ blob: Blob; width: number; height: number; selection: Rect; drawMs: number; encodeMs: number }> {
    const selection = this.selection
    if (!selection || selection.w < 4 || selection.h < 4) {
      throw new Error("请先在画布上框选要上传的区域")
    }
    const natural = Math.max(selection.w, selection.h)
    // Default is 1x (original pixels, no extra upsampling). Larger selections are
    // still downscaled to EXPORT_MAX_SIDE; explicit 2x/3x only upscales up to the cap.
    const requested = clamp(upscale, 1, EXPORT_MAX_SCALE)
    const scale = Math.min(requested, EXPORT_MAX_SIDE / natural)
    const width = Math.max(1, Math.round(selection.w * scale))
    const height = Math.max(1, Math.round(selection.h * scale))
    const offscreen = document.createElement("canvas")
    offscreen.width = width
    offscreen.height = height
    const context = offscreen.getContext("2d")
    if (!context) throw new Error("无法创建导出画布")
    const drawStart = performance.now()
    context.fillStyle = "#ffffff"
    context.fillRect(0, 0, width, height)
    context.save()
    context.beginPath()
    context.rect(0, 0, width, height)
    context.clip()
    context.setTransform(scale, 0, 0, scale, -selection.x * scale, -selection.y * scale)
    for (const stroke of this.strokes) {
      if (strokeIntersectsRect(stroke, selection)) drawStroke(context, stroke)
    }
    context.restore()
    const encodeStart = performance.now()
    const mime = format === "png" ? "image/png" : "image/jpeg"
    const blob = await withUiActivity(
      () =>
        new Promise<Blob>((resolve, reject) => {
          offscreen.toBlob(
            (result) => {
              if (result) resolve(result)
              else reject(new Error(`导出 ${format.toUpperCase()} 失败`))
            },
            mime,
            format === "png" ? undefined : 0.92,
          )
        }),
    )
    const encodeEnd = performance.now()
    return { blob, width, height, selection: { ...selection }, drawMs: encodeStart - drawStart, encodeMs: encodeEnd - encodeStart }
  }

  private emitHistory(): void {
    this.options.onDocChange?.(this.strokes)
    this.options.onStateChange?.()
    this.requestRender()
  }

  private cancelTransientDrawing(): void {
    if (this.activePointerId !== null) {
      try {
        this.canvas.releasePointerCapture(this.activePointerId)
      } catch {
        // Ignore if the pointer is already gone.
      }
    }
    if (this.tool === "eraser" && this.eraseSnapshot) {
      this.strokes = this.eraseSnapshot
    }
    this.activePointerId = null
    this.activePointerType = null
    this.currentStroke = null
    this.selectStart = null
    this.selectionBeforeDrag = null
    this.eraseSnapshot = null
    this.pinch = null
    this.suppressTouchDraw = false
    this.touches.clear()
  }

  private notifyPen(): void {
    if (this.penReported) return
    this.penReported = true
    this.options.onPenDetected?.()
  }

  private updateCursor(): void {
    if (this.tool === "select") this.canvas.style.cursor = "crosshair"
    else if (this.tool === "eraser") this.canvas.style.cursor = "cell"
    else this.canvas.style.cursor = "crosshair"
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect()
    const width = Math.max(1, Math.round(rect.width))
    const height = Math.max(1, Math.round(rect.height))
    const dpr = Math.min(window.devicePixelRatio || 1, 3)
    this.cssWidth = width
    this.cssHeight = height
    this.dpr = dpr
    this.canvas.width = Math.round(width * dpr)
    this.canvas.height = Math.round(height * dpr)
    this.requestRender()
  }

  private requestRender(): void {
    if (this.destroyed || this.raf) return
    this.raf = requestAnimationFrame(() => {
      this.raf = 0
      this.render()
    })
  }

  private screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect()
    return {
      x: (clientX - rect.left - this.viewport.x) / this.viewport.zoom,
      y: (clientY - rect.top - this.viewport.y) / this.viewport.zoom,
    }
  }

  private pressureOf(event: PointerEvent): number {
    if (event.pointerType === "pen" && event.pressure > 0) return clamp(event.pressure, 0.01, 1)
    if (event.pointerType === "mouse" && event.pressure > 0) return clamp(event.pressure, 0.01, 1)
    return 0.5
  }

  private appendPoint(event: PointerEvent): void {
    if (!this.currentStroke) return
    const world = this.screenToWorld(event.clientX, event.clientY)
    const pressure = this.pressureOf(event)
    const last = this.currentStroke.points[this.currentStroke.points.length - 1]
    if (last) {
      const dx = world.x - last.x
      const dy = world.y - last.y
      // Drop sub-pixel samples produced by high-frequency stylus events.
      if (dx * dx + dy * dy < 0.16 && Math.abs(pressure - last.p) < 0.05) return
    }
    this.currentStroke.points.push({ x: world.x, y: world.y, p: pressure })
  }

  private onContextMenu = (event: Event): void => {
    event.preventDefault()
  }

  private beginInteraction(event: PointerEvent, pointerType: "pen" | "mouse" | "touch"): void {
    this.activePointerId = event.pointerId
    this.activePointerType = pointerType
    try {
      this.canvas.setPointerCapture(event.pointerId)
    } catch {
      // Ignore pointers that cannot be captured.
    }
    const world = this.screenToWorld(event.clientX, event.clientY)
    if (this.tool === "select") {
      this.selectionBeforeDrag = this.selection ? { ...this.selection } : null
      this.selectStart = { x: world.x, y: world.y, p: 0 }
      this.selection = { x: world.x, y: world.y, w: 0, h: 0 }
      this.options.onSelectionChange?.(this.selection)
      this.requestRender()
      return
    }
    if (this.tool === "eraser") {
      this.eraseSnapshot = [...this.strokes]
      this.eraseAt(world.x, world.y)
      return
    }
    this.currentStroke = {
      id: newId(),
      color: this.color,
      size: this.size,
      points: [{ x: world.x, y: world.y, p: this.pressureOf(event) }],
    }
    this.requestRender()
  }

  private moveInteraction(event: PointerEvent): void {
    event.preventDefault()
    if (this.tool === "select" && this.selectStart) {
      const world = this.screenToWorld(event.clientX, event.clientY)
      this.selection = normalizeRect(this.selectStart, world)
      this.options.onSelectionChange?.(this.selection)
      this.requestRender()
      return
    }
    if (this.tool === "eraser") {
      const world = this.screenToWorld(event.clientX, event.clientY)
      this.eraseAt(world.x, world.y)
      return
    }
    if (this.currentStroke) {
      const coalesced = typeof event.getCoalescedEvents === "function" ? event.getCoalescedEvents() : []
      if (coalesced.length > 0) {
        for (const item of coalesced) this.appendPoint(item)
      } else {
        this.appendPoint(event)
      }
      this.requestRender()
    }
  }

  private cancelActiveInteraction(): void {
    if (this.activePointerId === null) return
    const pointerType = this.activePointerType
    if (pointerType !== "touch") {
      try {
        this.canvas.releasePointerCapture(this.activePointerId)
      } catch {
        // Ignore pointers that are already released.
      }
    }
    this.activePointerId = null
    this.activePointerType = null
    if (this.tool === "eraser" && this.eraseSnapshot) this.strokes = this.eraseSnapshot
    if (this.tool === "select") {
      this.selection = this.selectionBeforeDrag
      this.options.onSelectionChange?.(this.selection)
    }
    this.currentStroke = null
    this.selectStart = null
    this.selectionBeforeDrag = null
    this.eraseSnapshot = null
    this.requestRender()
  }

  private finishInteraction(event: PointerEvent, commit: boolean): void {
    const pointerId = this.activePointerId
    const pointerType = this.activePointerType
    if (pointerId === null) return
    try {
      this.canvas.releasePointerCapture(pointerId)
    } catch {
      // Ignore if the pointer is already released.
    }
    this.activePointerId = null
    this.activePointerType = null

    if (!commit) {
      if (this.tool === "eraser" && this.eraseSnapshot) this.strokes = this.eraseSnapshot
      if (this.tool === "select") {
        this.selection = this.selectionBeforeDrag
        this.options.onSelectionChange?.(this.selection)
      }
      this.currentStroke = null
      this.selectStart = null
      this.selectionBeforeDrag = null
      this.eraseSnapshot = null
      this.requestRender()
      return
    }

    if (this.tool === "select") {
      const selection = this.selection
      this.selectStart = null
      this.selectionBeforeDrag = null
      if (!selection || selection.w < 4 || selection.h < 4) {
        this.selection = null
        this.options.onSelectionChange?.(null)
      }
      this.requestRender()
      return
    }

    if (this.tool === "eraser") {
      const snapshot = this.eraseSnapshot
      this.eraseSnapshot = null
      if (snapshot && snapshot.length !== this.strokes.length) {
        this.undoStack.push(snapshot)
        this.redoStack = []
        this.emitHistory()
      } else {
        this.requestRender()
      }
      return
    }

    const stroke = this.currentStroke
    this.currentStroke = null
    if (stroke && stroke.points.length > 0) {
      this.appendPoint(event)
      this.undoStack.push([...this.strokes])
      this.redoStack = []
      this.strokes = [...this.strokes, stroke]
      this.emitHistory()
    } else {
      this.requestRender()
      void pointerType
    }
  }

  private onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "pen") this.notifyPen()
    if (event.pointerType === "mouse" && event.button !== 0) return
    if (event.pointerType === "touch") {
      // Ignore fingers/palms while an active pen or mouse stroke is in progress.
      if (this.activePointerId !== null && this.activePointerType !== "touch") return
      event.preventDefault()
      this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY })
      try {
        this.canvas.setPointerCapture(event.pointerId)
      } catch {
        // Ignore pointers that cannot be captured.
      }
      if (this.touches.size >= 2) {
        if (this.activePointerType === "touch") this.cancelActiveInteraction()
        this.suppressTouchDraw = true
        this.pinch = this.pinchState()
        this.requestRender()
        return
      }
      if (!this.touchDraw || this.suppressTouchDraw || this.activePointerId !== null) return
      this.beginInteraction(event, "touch")
      return
    }
    if (this.activePointerId !== null) {
      if (this.activePointerType !== "touch") return
      // Pen/mouse takes over from a single-finger touch stroke.
      this.cancelActiveInteraction()
      this.touches.clear()
      this.pinch = null
    }
    // A pen/mouse interaction ignores any resting fingers/palms.
    this.touches.clear()
    this.pinch = null
    this.suppressTouchDraw = false
    event.preventDefault()
    this.beginInteraction(event, event.pointerType === "pen" ? "pen" : "mouse")
  }

  private onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === "pen") this.notifyPen()
    if (event.pointerType === "touch") {
      if (!this.touches.has(event.pointerId)) return
      this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY })
      if (this.touches.size >= 2) {
        if (this.activePointerType === "touch") this.cancelActiveInteraction()
        this.suppressTouchDraw = true
        this.updatePinch(event)
        return
      }
      if (event.pointerId === this.activePointerId && this.activePointerType === "touch") {
        this.moveInteraction(event)
      }
      return
    }
    if (event.pointerId !== this.activePointerId) return
    this.moveInteraction(event)
  }

  private onPointerUp = (event: PointerEvent): void => {
    if (event.pointerType === "touch") {
      const wasActive = event.pointerId === this.activePointerId && this.activePointerType === "touch"
      this.touches.delete(event.pointerId)
      if (this.touches.size < 2) this.pinch = null
      if (this.touches.size === 0) this.suppressTouchDraw = false
      if (wasActive) {
        this.finishInteraction(event, event.type !== "pointercancel")
      } else {
        try {
          this.canvas.releasePointerCapture(event.pointerId)
        } catch {
          // Ignore pointers that are already released.
        }
      }
      return
    }
    if (event.pointerId !== this.activePointerId) return
    this.finishInteraction(event, event.type !== "pointercancel")
  }

  private eraseAt(x: number, y: number): void {
    const radius = Math.max(10 / this.viewport.zoom, 10)
    const next = this.strokes.filter((stroke) => !strokeHitByPoint(stroke, x, y, radius + stroke.size / 2))
    if (next.length !== this.strokes.length) {
      this.strokes = next
      this.requestRender()
    }
  }

  private pinchState(): { cx: number; cy: number; dist: number } | null {
    const points = [...this.touches.values()]
    if (points.length < 2) return null
    const [a, b] = points
    return {
      cx: (a.x + b.x) / 2,
      cy: (a.y + b.y) / 2,
      dist: Math.hypot(a.x - b.x, a.y - b.y),
    }
  }

  private updatePinch(event: PointerEvent): void {
    if (this.touches.size < 2) return
    event.preventDefault()
    const next = this.pinchState()
    const previous = this.pinch
    if (!next) return
    this.pinch = next
    if (!previous) return
    const rect = this.canvas.getBoundingClientRect()
    const cx0 = previous.cx - rect.left
    const cy0 = previous.cy - rect.top
    const cx1 = next.cx - rect.left
    const cy1 = next.cy - rect.top
    const worldX = (cx0 - this.viewport.x) / this.viewport.zoom
    const worldY = (cy0 - this.viewport.y) / this.viewport.zoom
    const factor = previous.dist > 0 ? next.dist / previous.dist : 1
    const zoom = clamp(this.viewport.zoom * factor, MIN_ZOOM, MAX_ZOOM)
    this.viewport = {
      zoom,
      x: cx1 - worldX * zoom,
      y: cy1 - worldY * zoom,
    }
    this.requestRender()
  }

  private onWheel = (event: WheelEvent): void => {
    event.preventDefault()
    const rect = this.canvas.getBoundingClientRect()
    const cx = event.clientX - rect.left
    const cy = event.clientY - rect.top
    const factor = Math.exp(-event.deltaY * 0.0015)
    this.zoomAround(factor, cx, cy)
  }

  private zoomAround(factor: number, cx: number, cy: number): void {
    const oldZoom = this.viewport.zoom
    const zoom = clamp(oldZoom * factor, MIN_ZOOM, MAX_ZOOM)
    if (zoom === oldZoom) return
    const worldX = (cx - this.viewport.x) / oldZoom
    const worldY = (cy - this.viewport.y) / oldZoom
    this.viewport = {
      zoom,
      x: cx - worldX * zoom,
      y: cy - worldY * zoom,
    }
    this.requestRender()
  }

  private render(): void {
    if (this.destroyed) return
    const { ctx, canvas, dpr } = this
    const width = this.cssWidth
    const height = this.cssHeight
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.fillStyle = "#ffffff"
    ctx.fillRect(0, 0, canvas.width, canvas.height)

    this.drawGrid(ctx, width, height)

    const { zoom, x, y } = this.viewport
    ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * x, dpr * y)
    for (const stroke of this.strokes) drawStroke(ctx, stroke)
    if (this.currentStroke) drawStroke(ctx, this.currentStroke)

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    if (this.selection) {
      const left = this.selection.x * zoom + x
      const top = this.selection.y * zoom + y
      const selectionWidth = this.selection.w * zoom
      const selectionHeight = this.selection.h * zoom
      ctx.save()
      ctx.fillStyle = "rgba(37, 99, 235, 0.10)"
      ctx.strokeStyle = "#2563eb"
      ctx.lineWidth = 1.5
      ctx.setLineDash([6, 4])
      ctx.fillRect(left, top, selectionWidth, selectionHeight)
      ctx.strokeRect(left, top, selectionWidth, selectionHeight)
      ctx.restore()
    }
  }

  private drawGrid(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const { zoom, x, y } = this.viewport
    let step = GRID_WORLD_SIZE * zoom
    while (step < 22) step *= 2
    while (step > 96) step /= 2
    const startX = ((x % step) + step) % step
    const startY = ((y % step) + step) % step
    ctx.save()
    ctx.fillStyle = "#dbe3ee"
    for (let gx = startX; gx < width; gx += step) {
      for (let gy = startY; gy < height; gy += step) {
        ctx.beginPath()
        ctx.arc(gx, gy, 1.1, 0, Math.PI * 2)
        ctx.fill()
      }
    }
    ctx.restore()
  }
}
