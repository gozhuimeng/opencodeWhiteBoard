export type Tool = "pen" | "eraser" | "select"
export type ExportFormat = "jpeg" | "png"

export interface Point {
  x: number
  y: number
  p: number
}

export interface Stroke {
  id: string
  color: string
  size: number
  points: Point[]
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface Viewport {
  x: number
  y: number
  zoom: number
}

export interface CanvasDoc {
  version: 1
  id: string
  strokes: Stroke[]
  updatedAt: number
}
