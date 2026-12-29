import { execFileSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const viteBin = path.join(root, "node_modules", "vite", "bin", "vite.js")

execFileSync(process.execPath, [viteBin, "build", "--config", path.join(root, "web", "vite.config.ts")], {
  cwd: root,
  stdio: "inherit",
})

await build({
  entryPoints: [path.join(root, "src", "plugin.js")],
  outfile: path.join(root, "dist", "index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["@opencode/plugin", "@opencode/plugin/*"],
  legalComments: "none",
  logLevel: "info",
})
