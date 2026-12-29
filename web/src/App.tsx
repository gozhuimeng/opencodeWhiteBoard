import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import * as api from "./api"
import type { SessionInfo, UploadInfo } from "./api"
import { WhiteboardEngine } from "./canvas/engine"
import type { CanvasDoc, ExportFormat, Rect, Stroke, Tool } from "./canvas/types"
import { loadDraft, saveDraft } from "./storage"

const SESSION_KEY = "wb.sessionId"
const NO_PROJECT_KEY = "__no_project__"
const ALL_PROJECTS_KEY = "__all_projects__"
const PEN_SEEN_KEY = "wb.penSeen"
const TOUCH_PREF_KEY = "wb.touchDraw"
const EXPORT_SCALE_KEY = "wb.exportScale"
const EXPORT_FORMAT_KEY = "wb.exportFormat"
const COLORS = ["#111827", "#2563eb", "#dc2626", "#059669"]
const TOOLS: Array<{ id: Tool; label: string; hint: string }> = [
  { id: "pen", label: "画笔", hint: "手写（压感笔 / 鼠标）" },
  { id: "eraser", label: "橡皮", hint: "擦除整条笔迹" },
  { id: "select", label: "框选", hint: "框选要上传的区域" },
]

type ToastTone = "info" | "success" | "error"
interface ToastState {
  text: string
  tone: ToastTone
}

function newCanvasId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  return `canvas-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function sessionDirectoryName(directory?: string | null): string {
  if (!directory) return ""
  const trimmed = directory.replace(/[\\/]+$/, "")
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

function sessionProjectKey(session: SessionInfo): string {
  return session.directory || NO_PROJECT_KEY
}

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const engineRef = useRef<WhiteboardEngine | null>(null)
  const docIdRef = useRef<string>("")
  const docRef = useRef<CanvasDoc | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  const [ready, setReady] = useState(false)
  const [tool, setTool] = useState<Tool>("pen")
  const [color, setColor] = useState(COLORS[0])
  const [size, setSize] = useState(4.5)
  const [selection, setSelection] = useState<Rect | null>(null)
  const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false, strokeCount: 0 })
  const [note, setNote] = useState("")
  const [touchPref, setTouchPref] = useState<"auto" | "on" | "off">(() => {
    try {
      const saved = window.localStorage.getItem(TOUCH_PREF_KEY)
      return saved === "on" || saved === "off" ? saved : "auto"
    } catch {
      return "auto"
    }
  })
  const [penSeen, setPenSeen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(PEN_SEEN_KEY) === "1"
    } catch {
      return false
    }
  })
  const touchPrefRef = useRef(touchPref)
  touchPrefRef.current = touchPref
  const supportsTouch = useMemo(
    () => typeof navigator !== "undefined" && (navigator.maxTouchPoints > 0 || "ontouchstart" in window),
    [],
  )
  const touchDraw = touchPref === "on" ? true : touchPref === "off" ? false : !penSeen
  const [exportScale, setExportScale] = useState<1 | 2 | 3>(() => {
    try {
      const saved = Number(window.localStorage.getItem(EXPORT_SCALE_KEY))
      return saved === 2 || saved === 3 ? saved : 1
    } catch {
      return 1
    }
  })
  const [exportFormat, setExportFormat] = useState<ExportFormat>(() => {
    try {
      return window.localStorage.getItem(EXPORT_FORMAT_KEY) === "png" ? "png" : "jpeg"
    } catch {
      return "jpeg"
    }
  })
  const [uploadStage, setUploadStage] = useState<"idle" | "exporting" | "uploading">("idle")
  const [toast, setToast] = useState<ToastState | null>(null)

  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [sessionsSource, setSessionsSource] = useState<"opencode" | "local">("local")
  const [sessionsWarning, setSessionsWarning] = useState<string | null>(null)
  const [sessionsRefreshing, setSessionsRefreshing] = useState(false)
  const [sessionId, setSessionId] = useState("")
  const [projectFilter, setProjectFilter] = useState<string | null>(null)
  const [uploads, setUploads] = useState<UploadInfo[]>([])
  const [uploadsLoading, setUploadsLoading] = useState(false)
  const [uploadsVersion, setUploadsVersion] = useState(0)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [fatalError, setFatalError] = useState<string | null>(null)

  const sessionProjects = useMemo(() => {
    const groups = new Map<
      string,
      { key: string; directory: string | null; sessions: SessionInfo[]; updatedAt: number }
    >()
    for (const session of sessions) {
      const key = sessionProjectKey(session)
      let group = groups.get(key)
      if (!group) {
        group = { key, directory: session.directory ?? null, sessions: [], updatedAt: 0 }
        groups.set(key, group)
      }
      group.sessions.push(session)
      group.updatedAt = Math.max(group.updatedAt, session.updatedAt ?? 0)
    }
    return [...groups.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }, [sessions])

  const duplicateProjectNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const group of sessionProjects) {
      if (group.key === NO_PROJECT_KEY) continue
      const name = sessionDirectoryName(group.directory) || group.key
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name))
  }, [sessionProjects])

  const selectedSession = useMemo(
    () => sessions.find((session) => session.id === sessionId) ?? null,
    [sessions, sessionId],
  )
  const effectiveProjectKey =
    sessions.length === 0
      ? ALL_PROJECTS_KEY
      : projectFilter === ALL_PROJECTS_KEY
        ? ALL_PROJECTS_KEY
        : projectFilter && sessionProjects.some((group) => group.key === projectFilter)
          ? projectFilter
          : selectedSession
            ? sessionProjectKey(selectedSession)
            : (sessionProjects[0]?.key ?? ALL_PROJECTS_KEY)
  const showAllProjects = effectiveProjectKey === ALL_PROJECTS_KEY
  const visibleSessions = useMemo(
    () =>
      showAllProjects
        ? sessions
        : (sessionProjects.find((group) => group.key === effectiveProjectKey)?.sessions ?? []),
    [showAllProjects, sessions, sessionProjects, effectiveProjectKey],
  )

  const formatProjectLabel = (directory?: string | null): string => {
    if (!directory) return "未分组"
    const name = sessionDirectoryName(directory) || directory
    return duplicateProjectNames.has(name) ? directory : name
  }

  const handleProjectChange = (key: string) => {
    if (key === ALL_PROJECTS_KEY) {
      setProjectFilter(ALL_PROJECTS_KEY)
      if (!sessions.some((session) => session.id === sessionId)) {
        const next = sessions[0]
        if (next) setSessionId(next.id)
      }
      return
    }
    setProjectFilter(key)
    const group = sessionProjects.find((item) => item.key === key)
    const next = group?.sessions[0]
    if (next) setSessionId(next.id)
  }

  const showToast = useCallback((text: string, tone: ToastTone = "info") => {
    setToast({ text, tone })
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  // Engine lifecycle: create after mount, restore draft, persist changes.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let cancelled = false

    const persistStrokes = (strokes: Stroke[]) => {
      const doc: CanvasDoc = {
        version: 1,
        id: docIdRef.current,
        strokes,
        updatedAt: Date.now(),
      }
      docRef.current = doc
      void saveDraft(doc)
    }

    let engine: WhiteboardEngine
    engine = new WhiteboardEngine(canvas, {
      onDocChange: persistStrokes,
      onSelectionChange: (next) => setSelection(next),
      onStateChange: () => {
        setHistoryState({
          canUndo: engine.canUndo(),
          canRedo: engine.canRedo(),
          strokeCount: engine.getStrokes().length,
        })
      },
      onPenDetected: () => {
        try {
          window.localStorage.setItem(PEN_SEEN_KEY, "1")
        } catch {
          // Ignore storage failures.
        }
        setPenSeen(true)
        if (touchPrefRef.current === "auto") {
          showToast("检测到主动笔，已切换为仅笔防误触；需要时可在工具栏开启「手指绘制」", "info")
        }
      },
    })
    engineRef.current = engine
    engine.setColor(color)
    engine.setSize(size)
    engine.setTouchDraw(touchDraw)

    void (async () => {
      const draft = await loadDraft()
      if (cancelled) return
      const id = draft?.id || newCanvasId()
      docIdRef.current = id
      if (draft && Array.isArray(draft.strokes)) {
        engine.loadStrokes(draft.strokes)
      }
      setReady(true)
    })()

    return () => {
      cancelled = true
      if (docRef.current && docRef.current.strokes.length >= 0) {
        void saveDraft(docRef.current)
      }
      engine.destroy()
      if (engineRef.current === engine) engineRef.current = null
    }
    // Engine is created once; tool/color/size are pushed through handlers below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    engineRef.current?.setTouchDraw(touchDraw)
  }, [touchDraw])

  const handleToggleTouchDraw = () => {
    const next = !touchDraw
    setTouchPref(next ? "on" : "off")
    try {
      window.localStorage.setItem(TOUCH_PREF_KEY, next ? "on" : "off")
    } catch {
      // Ignore storage failures.
    }
  }

  const refreshSessions = useCallback(
    async (silent = false) => {
      setSessionsRefreshing(true)
      try {
        const result = await api.listSessions()
        setSessions(result.sessions)
        setSessionsSource(result.source)
        setSessionsWarning(result.warning ?? null)
        setSessionId((current) => {
          if (current && result.sessions.some((session) => session.id === current)) return current
          let saved = ""
          try {
            saved = window.localStorage.getItem(SESSION_KEY) ?? ""
          } catch {
            saved = ""
          }
          return result.sessions.find((session) => session.id === saved)?.id ?? result.sessions[0]?.id ?? ""
        })
      } catch (error) {
        if (error instanceof api.ApiError && error.status === 401) setFatalError(error.message)
        else if (!silent) showToast(error instanceof Error ? error.message : String(error), "error")
      } finally {
        setSessionsRefreshing(false)
      }
    },
    [showToast],
  )

  // Load sessions on mount, refresh periodically and when the page becomes visible again.
  useEffect(() => {
    void refreshSessions(true)
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshSessions(true)
    }, 8000)
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refreshSessions(true)
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      window.clearInterval(interval)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [refreshSessions])

  // Load uploads whenever the session or refresh counter changes, refresh silently
  // while visible (so pending tags clear after a prompt hook consumes them) and on focus.
  useEffect(() => {
    if (!sessionId) {
      setUploads([])
      return
    }
    try {
      window.localStorage.setItem(SESSION_KEY, sessionId)
    } catch {
      // Ignore storage failures.
    }
    let cancelled = false
    const load = async (silent: boolean) => {
      if (!silent) setUploadsLoading(true)
      try {
        const list = await api.listUploads(sessionId)
        if (!cancelled) setUploads(list)
      } catch (error) {
        if (!cancelled && !silent) showToast(error instanceof Error ? error.message : String(error), "error")
      } finally {
        if (!cancelled && !silent) setUploadsLoading(false)
      }
    }
    void load(false)
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(true)
    }, 4000)
    const onVisibility = () => {
      if (document.visibilityState === "visible") void load(true)
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      cancelled = true
      window.clearInterval(interval)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [sessionId, uploadsVersion, showToast])

  const handleTool = (next: Tool) => {
    setTool(next)
    engineRef.current?.setTool(next)
  }

  const handleColor = (next: string) => {
    setColor(next)
    engineRef.current?.setColor(next)
  }

  const handleSize = (next: number) => {
    setSize(next)
    engineRef.current?.setSize(next)
  }

  const handleExportScale = (next: 1 | 2 | 3) => {
    setExportScale(next)
    try {
      window.localStorage.setItem(EXPORT_SCALE_KEY, String(next))
    } catch {
      // Ignore storage failures.
    }
  }

  const handleExportFormat = (next: ExportFormat) => {
    setExportFormat(next)
    try {
      window.localStorage.setItem(EXPORT_FORMAT_KEY, next)
    } catch {
      // Ignore storage failures.
    }
  }

  const handleClear = () => {
    const engine = engineRef.current
    if (!engine || !engine.hasStrokes()) return
    if (!window.confirm("确定清空当前画布吗？清空后仍可通过撤销恢复。")) return
    engine.clear()
  }

  const handleUpload = async () => {
    const engine = engineRef.current
    if (!engine) return
    if (!sessionId) {
      showToast("请先选择目标会话", "error")
      return
    }
    const currentSelection = engine.getSelection()
    if (!currentSelection || currentSelection.w < 4 || currentSelection.h < 4) {
      showToast("请先切换到「框选」并框选要上传的区域", "error")
      return
    }
    setUploadStage("exporting")
    try {
      const exportStart = performance.now()
      const exported = await engine.exportSelection(exportScale, exportFormat)
      const uploadStart = performance.now()
      setUploadStage("uploading")
      const upload = await api.uploadSelection({
        sessionId,
        blob: exported.blob,
        annotations: note.trim() ? [note.trim()] : [],
        meta: {
          canvasId: docIdRef.current,
          selection: exported.selection,
        },
      })
      const uploadEnd = performance.now()
      setNote("")
      setUploadsVersion((value) => value + 1)
      const exportMs = Math.round(uploadStart - exportStart)
      const uploadMs = Math.round(uploadEnd - uploadStart)
      showToast(
        `已上传 ${upload.id.slice(-6)}（${exported.width}×${exported.height} ${exportFormat === "jpeg" ? "JPEG" : "PNG"} · 导出 ${exportMs} ms [绘制 ${Math.round(exported.drawMs)} / 编码 ${Math.round(exported.encodeMs)}] · 传输 ${uploadMs} ms），等待下一条消息附带`,
        "success",
      )
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), "error")
    } finally {
      setUploadStage("idle")
    }
  }

  const handleRequeue = async (upload: UploadInfo) => {
    try {
      await api.requeueUpload(sessionId, upload.id)
      setUploadsVersion((value) => value + 1)
      showToast("已重新加入待附队列", "success")
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), "error")
    }
  }

  const handleRemovePending = async (upload: UploadInfo) => {
    try {
      await api.removePending(sessionId, upload.id)
      setUploadsVersion((value) => value + 1)
      showToast("已取消待附", "success")
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), "error")
    }
  }

  const handleDelete = async (upload: UploadInfo) => {
    if (!window.confirm("删除这条上传记录？删除后无法恢复。")) return
    try {
      await api.deleteUpload(sessionId, upload.id)
      setUploadsVersion((value) => value + 1)
      showToast("已删除上传记录", "success")
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), "error")
    }
  }

  if (fatalError) {
    return (
      <div className="fatal-screen">
        <div className="fatal-card">
          <h1>OpenCodeWhiteBoard</h1>
          <p>{fatalError}</p>
          <p className="fatal-hint">请使用服务端启动时打印的带 <code>?k=</code> 的完整链接打开本页。</p>
        </div>
      </div>
    )
  }

  const pendingCount = uploads.filter((upload) => upload.pending).length
  const hasSelection = Boolean(selection && selection.w >= 4 && selection.h >= 4)

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" />
          <span className="brand-name">OpenCodeWhiteBoard</span>
        </div>
        <div className="topbar-actions">
          <div className="session-picker">
            <label className="session-picker-field">
              <span>项目{sessionsSource === "local" ? "（本地）" : ""}</span>
              <select
                value={effectiveProjectKey}
                onChange={(event) => handleProjectChange(event.target.value)}
                disabled={sessionProjects.length === 0}
                title="选择项目目录"
              >
                <option value={ALL_PROJECTS_KEY}>全部项目</option>
                {sessionProjects.map((group) => (
                  <option key={group.key} value={group.key} title={group.directory ?? undefined}>
                    {formatProjectLabel(group.directory)}
                  </option>
                ))}
              </select>
            </label>
            <label className="session-picker-field">
              <span>会话</span>
              <select
                value={
                  visibleSessions.some((session) => session.id === sessionId)
                    ? sessionId
                    : (visibleSessions[0]?.id ?? "")
                }
                onChange={(event) => setSessionId(event.target.value)}
                disabled={visibleSessions.length === 0}
                title="选择目标会话"
              >
                {visibleSessions.length === 0 && <option value="">暂无会话</option>}
                {visibleSessions.map((session) => (
                  <option key={session.id} value={session.id}>
                    {showAllProjects
                      ? `${session.title} · ${formatProjectLabel(session.directory)}`
                      : session.title}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="topbar-buttons">
            <a className="ghost" href="/bench" target="_blank" rel="noreferrer" title="测试当前设备性能">
              性能测试
            </a>
            <button className="ghost" onClick={() => void refreshSessions(false)} disabled={sessionsRefreshing} title="刷新会话列表">
              {sessionsRefreshing ? "刷新中" : "刷新"}
            </button>
            <button className="ghost history-toggle" onClick={() => setHistoryOpen((open) => !open)}>
              最近上传{uploads.length > 0 ? ` (${uploads.length})` : ""}
              {pendingCount > 0 && <span className="badge">{pendingCount} 待附</span>}
            </button>
          </div>
        </div>
      </header>

      {sessionsWarning && <div className="banner">{sessionsWarning}</div>}

      <main className="workspace">
        <canvas ref={canvasRef} className="board" />

        <aside className="toolbar" aria-label="白板工具">
          <div className="tool-group">
            {TOOLS.map((item) => (
              <button
                key={item.id}
                className={`tool ${tool === item.id ? "active" : ""}`}
                title={item.hint}
                onClick={() => handleTool(item.id)}
              >
                {item.label}
              </button>
            ))}
            {supportsTouch && (
              <button
                className={`tool touch-toggle ${touchDraw ? "active" : ""}`}
                title="开启后可用手指或普通电容笔绘制；关闭后仅主动笔/鼠标绘制，启用掌托防误触"
                onClick={handleToggleTouchDraw}
              >
                {touchDraw ? "手指绘制 开" : "手指绘制 关"}
              </button>
            )}
          </div>
          <span className="divider" />
          <div className="tool-group colors" aria-label="颜色">
            {COLORS.map((value) => (
              <button
                key={value}
                className={`swatch ${color === value ? "active" : ""}`}
                style={{ backgroundColor: value }}
                title={value}
                aria-label={`颜色 ${value}`}
                onClick={() => handleColor(value)}
              />
            ))}
          </div>
          <label className="size-control" title="笔迹粗细">
            <span>粗细</span>
            <input
              type="range"
              min="1.5"
              max="12"
              step="0.5"
              value={size}
              onChange={(event) => handleSize(Number(event.target.value))}
            />
          </label>
          <span className="divider" />
          <div className="tool-group">
            <button className="tool" disabled={!historyState.canUndo} onClick={() => engineRef.current?.undo()}>
              撤销
            </button>
            <button className="tool" disabled={!historyState.canRedo} onClick={() => engineRef.current?.redo()}>
              重做
            </button>
            <button className="tool" disabled={historyState.strokeCount === 0} onClick={handleClear}>
              清空
            </button>
          </div>
          <span className="divider" />
          <div className="tool-group">
            <button className="tool icon" title="缩小" onClick={() => engineRef.current?.zoomBy(1 / 1.25)}>
              −
            </button>
            <button className="tool" title="适应已写内容" onClick={() => engineRef.current?.fitContent()}>
              适应
            </button>
            <button className="tool icon" title="放大" onClick={() => engineRef.current?.zoomBy(1.25)}>
              ＋
            </button>
          </div>
        </aside>

        {tool === "select" && !hasSelection && <div className="hint">在画布上拖动，框选要上传的区域</div>}

        <section className="bottombar">
          <input
            className="note-input"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="简短备注（可选，随图片一起作为文字批注）"
            maxLength={500}
            enterKeyHint="done"
          />
          <div className="upload-area">
            <label className="scale-control" title="JPEG 编码快很多，适合移动端；PNG 无损但平板 PNG 压缩可能很慢">
              <span>格式</span>
              <select
                value={exportFormat}
                disabled={uploadStage !== "idle"}
                onChange={(event) => handleExportFormat(event.target.value === "png" ? "png" : "jpeg")}
              >
                <option value="jpeg">JPEG 快速</option>
                <option value="png">PNG 无损</option>
              </select>
            </label>
            <label className="scale-control" title="默认按原始像素导出；2×/3× 提升清晰度但导出更慢（长边上限 1800）">
              <span>输出</span>
              <select
                value={exportScale}
                disabled={uploadStage !== "idle"}
                onChange={(event) => handleExportScale(Number(event.target.value) as 1 | 2 | 3)}
              >
                <option value={1}>1× 默认</option>
                <option value={2}>2×</option>
                <option value={3}>3×</option>
              </select>
            </label>
            <span className="selection-info">
              {hasSelection && selection ? `选区 ${Math.round(selection.w)} × ${Math.round(selection.h)}` : "尚未框选"}
            </span>
            <button className="primary" onClick={handleUpload} disabled={uploadStage !== "idle" || !hasSelection || !sessionId}>
              {uploadStage === "exporting" ? "导出中…" : uploadStage === "uploading" ? "上传中…" : "上传选区"}
            </button>
          </div>
        </section>

        {historyOpen && (
          <aside className="history-drawer">
            <div className="history-header">
              <strong>最近上传</strong>
              <button className="ghost" onClick={() => setHistoryOpen(false)}>
                关闭
              </button>
            </div>
            <div className="history-body">
              {uploadsLoading && uploads.length === 0 && <p className="empty">加载中…</p>}
              {!uploadsLoading && uploads.length === 0 && <p className="empty">这个会话还没有上传记录</p>}
              {uploads.map((upload) => (
                <article key={upload.id} className="history-item">
                  <img
                    src={api.uploadImageUrl(sessionId, upload.id)}
                    alt="手写上传"
                    loading="lazy"
                    onClick={() => window.open(api.uploadImageUrl(sessionId, upload.id), "_blank", "noopener")}
                  />
                  <div className="history-meta">
                    <div className="history-row">
                      <span>{formatTime(upload.createdAt)}</span>
                      {upload.pending ? <span className="tag pending">待附</span> : <span className="tag">已存档</span>}
                    </div>
                    <div className="history-sub">
                      {upload.width && upload.height ? `${upload.width}×${upload.height} · ` : ""}
                      {formatBytes(upload.bytes)}
                    </div>
                    {upload.annotations.length > 0 && <p className="history-note">{upload.annotations.join("\n")}</p>}
                    <div className="history-actions">
                      {upload.pending ? (
                        <button onClick={() => handleRemovePending(upload)}>取消待附</button>
                      ) : (
                        <button onClick={() => handleRequeue(upload)}>重新待附</button>
                      )}
                      <button className="danger" onClick={() => handleDelete(upload)}>
                        删除
                      </button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          </aside>
        )}

        {!ready && <div className="loading">正在恢复草稿…</div>}
        {toast && <div className={`toast ${toast.tone}`}>{toast.text}</div>}
      </main>
    </div>
  )
}
