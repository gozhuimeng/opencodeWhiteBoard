// Workaround for Chromium's canvas.toBlob() scheduling behaviour: the async
// encoding task can stall for seconds when the page has no UI activity until the
// user scrolls or touches the page. Keeping a tiny requestAnimationFrame pulse
// alive while awaiting toBlob() keeps rendering updates flowing.

let users = 0
let raf = 0
let frame = 0

function pulseElement(): HTMLElement | null {
  if (typeof document === "undefined" || !document.body) return null
  let element = document.getElementById("wb-ui-activity")
  if (!element) {
    element = document.createElement("div")
    element.id = "wb-ui-activity"
    element.setAttribute("aria-hidden", "true")
    element.style.cssText =
      "position:fixed;left:0;bottom:0;width:1px;height:1px;overflow:hidden;pointer-events:none;opacity:0.01;z-index:-1;contain:strict;"
    document.body.appendChild(element)
  }
  return element
}

function tick(): void {
  if (users <= 0) {
    raf = 0
    return
  }
  frame = (frame + 1) % 2
  const element = pulseElement()
  if (element) element.textContent = frame ? "." : ".."
  raf = requestAnimationFrame(tick)
}

export function startUiActivity(): () => void {
  users += 1
  if (!raf) raf = requestAnimationFrame(tick)
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    users = Math.max(0, users - 1)
    if (users === 0 && raf) {
      cancelAnimationFrame(raf)
      raf = 0
    }
  }
}

export async function withUiActivity<T>(task: () => Promise<T>): Promise<T> {
  const stop = startUiActivity()
  try {
    return await task()
  } finally {
    stop()
  }
}
