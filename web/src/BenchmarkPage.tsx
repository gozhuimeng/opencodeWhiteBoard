import { useCallback, useEffect, useMemo, useState } from "react"
import * as api from "./api"
import type { BenchmarkAnalysis, BenchmarkContent, BenchmarkFinding, BenchmarkRun, BenchmarkSummary } from "./api"
import { createBenchmarkCases } from "./bench/cases"
import type { BenchmarkCase } from "./bench/cases"
import BenchmarkContentCanvas from "./bench/BenchmarkContentCanvas"

const DEVICE_KEY = "wb.benchDevice"

const DEVICE_PRESETS = [
  {
    id: "tablet",
    name: "平板",
    device: {
      soc: "骁龙8+ gen1",
      label: "平板",
      platform: "Windows",
      browser: "Chrome",
      cores: 8,
      memory: null as number | null,
    },
  },
  {
    id: "desktop",
    name: "主机",
    device: {
      soc: "Intel(R) Core(TM) Ultra 7 265K",
      label: "Windows主机",
      platform: "Windows",
      browser: "Chrome",
      cores: 20,
      memory: null as number | null,
    },
  },
] as const

type DevicePresetId = (typeof DEVICE_PRESETS)[number]["id"]

function defaultDevicePreset(): DevicePresetId {
  try {
    const saved = window.localStorage.getItem(DEVICE_KEY)
    if (saved === "tablet" || saved === "desktop") return saved
  } catch {
    // Ignore storage failures.
  }
  const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 0
  return cores >= 16 ? "desktop" : "tablet"
}

interface RoundResult {
  ms: number
  details: Record<string, number>
}

interface PendingTest {
  id: string
  name: string
  category: string
  rounds: RoundResult[]
}

interface BenchmarkPayload {
  version: number
  device: {
    soc: string | null
    label: string | null
    platform: string | null
    browser: string | null
    cores: number | null
    memory: number | null
  }
  startedAt: number
  durationMs: number
  tests: PendingTest[]
}

function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—"
  if (value >= 1000) return `${(value / 1000).toFixed(2)} s`
  if (value >= 100) return `${Math.round(value)} ms`
  return `${value.toFixed(1)} ms`
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function roundText(details: Record<string, number>): string {
  const parts: string[] = []
  if (typeof details.avgFrameMs === "number") parts.push(`均帧 ${formatMs(details.avgFrameMs)}`)
  if (typeof details.drawMs === "number") parts.push(`绘制 ${formatMs(details.drawMs)}`)
  if (typeof details.encodeMs === "number") parts.push(`编码 ${formatMs(details.encodeMs)}`)
  if (typeof details.bytes === "number") parts.push(`${(details.bytes / 1024).toFixed(1)} KB`)
  return parts.length > 0 ? parts.join(" · ") : ""
}

const CATEGORY_LABEL: Record<string, string> = {
  render: "重绘",
  export: "导出",
  network: "网络",
}

export default function BenchmarkPage() {
  const [deviceId, setDeviceId] = useState<DevicePresetId>(() => defaultDevicePreset())
  const [rounds, setRounds] = useState(3)
  const [content, setContent] = useState<BenchmarkContent | null>(null)
  const [contentLoading, setContentLoading] = useState(true)
  const [contentError, setContentError] = useState<string | null>(null)
  const cases = useMemo<BenchmarkCase[]>(() => createBenchmarkCases(content), [content])
  const selectedDevice = DEVICE_PRESETS.find((preset) => preset.id === deviceId) ?? DEVICE_PRESETS[0]

  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<{ caseIndex: number; round: number } | null>(null)
  const [results, setResults] = useState<Record<string, RoundResult[]>>({})
  const [elapsedMs, setElapsedMs] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [pendingPayload, setPendingPayload] = useState<BenchmarkPayload | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [serverResult, setServerResult] = useState<{ run: BenchmarkRun; analysis: BenchmarkAnalysis } | null>(null)

  const [history, setHistory] = useState<BenchmarkSummary[]>([])
  const [historyError, setHistoryError] = useState<string | null>(null)

  const loadHistory = useCallback(async () => {
    try {
      const runs = await api.listBenchmarks(12)
      setHistory(runs)
      setHistoryError(null)
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const loaded = await api.getBenchmarkContent()
        if (!cancelled) {
          setContent(loaded)
          setContentError(null)
        }
      } catch (error) {
        if (!cancelled) setContentError(error instanceof Error ? error.message : String(error))
      } finally {
        if (!cancelled) setContentLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const handleContentChange = useCallback((next: BenchmarkContent | null) => {
    setContent(next)
    setContentError(null)
  }, [])

  const handleDeviceChange = (next: DevicePresetId) => {
    setDeviceId(next)
    try {
      window.localStorage.setItem(DEVICE_KEY, next)
    } catch {
      // Ignore storage failures.
    }
  }

  const totalRounds = cases.length * rounds
  const completedRounds = Object.values(results).reduce((sum, list) => sum + list.length, 0)
  const progressPercent = totalRounds > 0 ? Math.min(100, Math.round((completedRounds / totalRounds) * 100)) : 0

  const submitPayload = useCallback(
    async (payload: BenchmarkPayload) => {
      setSubmitting(true)
      setSubmitError(null)
      try {
        const response = await api.submitBenchmark(payload)
        setServerResult(response)
        setPendingPayload(null)
        void loadHistory()
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err))
      } finally {
        setSubmitting(false)
      }
    },
    [loadHistory],
  )

  const handleStart = async () => {
    if (running) return
    setRunning(true)
    setError(null)
    setResults({})
    setServerResult(null)
    setSubmitError(null)
    setPendingPayload(null)
    setElapsedMs(null)
    const allResults: Record<string, RoundResult[]> = {}
    const startedAt = performance.now()
    let wakeLock: { release: () => Promise<void> } | null = null
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> }
      }
      wakeLock = (await nav.wakeLock?.request("screen")) ?? null
    } catch {
      wakeLock = null
    }
    try {
      for (let caseIndex = 0; caseIndex < cases.length; caseIndex += 1) {
        const testCase = cases[caseIndex]
        allResults[testCase.id] = []
        for (let round = 0; round < rounds; round += 1) {
          setProgress({ caseIndex, round: round + 1 })
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          const result = await testCase.run(round)
          allResults[testCase.id] = [...allResults[testCase.id], result]
          setResults({ ...allResults })
          // Give the browser a short idle slice between rounds so the UI can repaint and caches can settle.
          await new Promise<void>((resolve) => setTimeout(resolve, 30))
        }
      }
      const durationMs = performance.now() - startedAt
      setElapsedMs(durationMs)
      const payload: BenchmarkPayload = {
        version: 1,
        device: { ...selectedDevice.device },
        startedAt: Math.round(Date.now() - durationMs),
        durationMs: Math.round(durationMs),
        tests: cases.map((testCase) => ({
          id: testCase.id,
          name: testCase.name,
          category: testCase.category,
          rounds: allResults[testCase.id],
        })),
      }
      setPendingPayload(payload)
      setProgress(null)
      setRunning(false)
      await submitPayload(payload)
      return
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (wakeLock) {
        try {
          await wakeLock.release()
        } catch {
          // Wake lock may already be released when the page becomes hidden.
        }
      }
    }
    setRunning(false)
    setProgress(null)
  }

  const activeCase = progress ? cases[progress.caseIndex] : null
  const findings: BenchmarkFinding[] = serverResult?.analysis.findings ?? []
  const runTests = serverResult?.run.tests ?? []

  return (
    <div className="bench-page">
      <div className="bench-container">
        <header className="bench-header">
          <div>
            <h1>OpenCodeWhiteBoard 设备性能测试</h1>
            <p>依次运行多项白板典型负载，每项多轮取中位数，并上传到服务端进行分析。</p>
          </div>
          <a className="ghost" href="/">
            返回白板
          </a>
        </header>

        <section className="bench-card">
          <h2>测试设备</h2>
          <div className="bench-device-options" role="group" aria-label="测试设备">
            {DEVICE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`bench-device-option ${deviceId === preset.id ? "active" : ""}`}
                disabled={running}
                onClick={() => handleDeviceChange(preset.id)}
              >
                <strong>{preset.name}</strong>
                <span>{preset.device.soc}</span>
              </button>
            ))}
          </div>
          <div className="bench-detected">
            <span>SoC：{selectedDevice.device.soc}</span>
            <span>平台：{selectedDevice.device.platform}</span>
            <span>浏览器：{selectedDevice.device.browser}</span>
            <span>CPU 线程：{selectedDevice.device.cores ?? "未提供"}</span>
          </div>
          <div className="bench-form bench-form-single">
            <label className="bench-rounds">
              <span>每项轮数</span>
              <select value={rounds} onChange={(event) => setRounds(Number(event.target.value))} disabled={running}>
                <option value={2}>2 轮</option>
                <option value={3}>3 轮（默认）</option>
                <option value={5}>5 轮</option>
              </select>
            </label>
          </div>
          <p className="bench-privacy">
            仅上传：所选测试设备对应的预置信息（平板：骁龙8+ gen1 / 8 线程；主机：Ultra 7 265K / 20 线程；平台 Windows、Chrome）、测试耗时与输出体积。
            不收集或保存完整 UA、IP、设备标识、账号信息或屏幕内容。
          </p>
        </section>

        <section className="bench-card">
          <h2>测试画面（可选）</h2>
          <p className="bench-draw-help">
            可以用触控笔、手指或鼠标在下方画布上书写或绘制，点击「保存到云端」后，后续基准测试会用这张画面替代内置合成画面（密集测试会将画面复制 3 层）。
            不保存或不绘制时，继续使用原来的内置合成画面。
          </p>
          {contentLoading ? (
            <p className="bench-empty">正在加载云端画面…</p>
          ) : (
            <BenchmarkContentCanvas
              content={content}
              onContentChange={handleContentChange}
              disabled={running || submitting}
            />
          )}
          {contentError && <div className="bench-error">加载云端画面失败：{contentError}</div>}
        </section>

        <section className="bench-card">
          <div className="bench-run-header">
            <h2>测试项目</h2>
            <button className="primary" onClick={() => void handleStart()} disabled={running || submitting || contentLoading}>
              {running ? "测试中…" : "开始测试"}
            </button>
          </div>
          {running && progress && (
            <div className="bench-progress">
              <div className="bench-progress-track">
                <div className="bench-progress-fill" style={{ width: `${progressPercent}%` }} />
              </div>
              <div className="bench-progress-text">
                正在测试：{activeCase?.name}（第 {progress.round}/{rounds} 轮） · 已完成 {completedRounds}/{totalRounds}
              </div>
            </div>
          )}
          {elapsedMs !== null && !running && <p className="bench-elapsed">本次测试总耗时 {formatMs(elapsedMs)}</p>}
          {error && <div className="bench-error">测试失败：{error}</div>}

          <div className="bench-tests">
            {cases.map((testCase, index) => {
              const list = results[testCase.id] ?? []
              const isActive = running && progress?.caseIndex === index
              const done = list.length === rounds
              const med = median(list.map((item) => item.ms))
              return (
                <article key={testCase.id} className={`bench-test ${isActive ? "active" : ""} ${done ? "done" : ""}`}>
                  <div className="bench-test-head">
                    <div>
                      <strong>{testCase.name}</strong>
                      <span className={`bench-tag ${testCase.category}`}>{CATEGORY_LABEL[testCase.category] ?? testCase.category}</span>
                    </div>
                    <span className="bench-test-status">
                      {isActive ? `第 ${progress?.round}/${rounds} 轮` : done ? `中位 ${formatMs(med)}` : running ? "等待" : "未测试"}
                    </span>
                  </div>
                  <p className="bench-test-desc">{testCase.description}</p>
                  {list.length > 0 && (
                    <div className="bench-rounds-list">
                      {list.map((item, roundIndex) => (
                        <span key={roundIndex} className="bench-round">
                          R{roundIndex + 1}: {formatMs(item.ms)}
                          {roundText(item.details) ? `（${roundText(item.details)}）` : ""}
                        </span>
                      ))}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        </section>

        {submitting && <div className="bench-card bench-status">正在上传结果并分析…</div>}
        {submitError && (
          <div className="bench-card bench-error-card">
            <div>结果上报失败：{submitError}</div>
            {pendingPayload && (
              <button className="ghost" onClick={() => void submitPayload(pendingPayload)} disabled={submitting}>
                重试上报
              </button>
            )}
          </div>
        )}

        {serverResult && (
          <section className="bench-card">
            <h2>分析结果</h2>
            <div className="bench-summary">
              <div>
                <span>各项中位耗时总和</span>
                <strong>{formatMs(serverResult.analysis.summary.totalMedianMs)}</strong>
              </div>
              <div>
                <span>最耗时测试</span>
                <strong>
                  {serverResult.analysis.summary.slowestTest
                    ? `${serverResult.analysis.summary.slowestTest.name}（${formatMs(serverResult.analysis.summary.slowestTest.medianMs)}）`
                    : "—"}
                </strong>
              </div>
              <div>
                <span>设备</span>
                <strong>
                  {[serverResult.run.device.soc, serverResult.run.device.label, serverResult.run.device.platform, serverResult.run.device.browser]
                    .filter(Boolean)
                    .join(" · ") || "未填写"}
                </strong>
              </div>
            </div>

            {findings.length > 0 && (
              <div className="bench-findings">
                {findings.map((finding, index) => (
                  <div key={index} className={`bench-finding ${finding.level}`}>
                    <strong>{finding.title}</strong>
                    <p>{finding.detail}</p>
                  </div>
                ))}
              </div>
            )}

            <div className="bench-table-wrap">
              <table className="bench-table">
                <thead>
                  <tr>
                    <th>测试项</th>
                    <th>中位</th>
                    <th>最快</th>
                    <th>最慢</th>
                    <th>轮次</th>
                  </tr>
                </thead>
                <tbody>
                  {runTests.map((test) => (
                    <tr key={test.id}>
                      <td>{test.name}</td>
                      <td>{formatMs(test.medianMs)}</td>
                      <td>{formatMs(test.minMs)}</td>
                      <td>{formatMs(test.maxMs)}</td>
                      <td className="bench-rounds-cell">
                        {test.rounds
                          .map((round) => `${formatMs(round.ms)}${roundText(round) ? `（${roundText(round)}）` : ""}`)
                          .join(" / ")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        <section className="bench-card">
          <h2>历史记录（最近 12 次）</h2>
          {historyError && <div className="bench-error">历史记录加载失败：{historyError}</div>}
          {history.length === 0 && !historyError && <p className="bench-empty">还没有历史测试记录</p>}
          {history.length > 0 && (
            <div className="bench-history">
              {history.map((run) => (
                <div key={run.id} className="bench-history-row">
                  <span>{formatTime(run.createdAt)}</span>
                  <span>{[run.device.soc, run.device.label, run.device.platform, run.device.browser].filter(Boolean).join(" · ") || "未填写设备"}</span>
                  <span>总和 {formatMs(run.totalMedianMs)}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
