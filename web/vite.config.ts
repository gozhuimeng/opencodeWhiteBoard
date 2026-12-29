import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  root: here,
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:5188",
    },
  },
  build: {
    outDir: path.resolve(here, "..", "dist", "web"),
    emptyOutDir: true,
  },
})
