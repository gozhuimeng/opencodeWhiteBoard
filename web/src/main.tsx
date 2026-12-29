import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import App from "./App"
import BenchmarkPage from "./BenchmarkPage"
import "./styles.css"

const path = window.location.pathname.replace(/\/+$/, "")
const isBenchmark = path === "/bench" || path.startsWith("/bench/")

createRoot(document.getElementById("root")!).render(
  <StrictMode>{isBenchmark ? <BenchmarkPage /> : <App />}</StrictMode>,
)
