#!/usr/bin/env node
import path from "node:path"
import { fileURLToPath } from "node:url"
import { defaultDataDir, buildUrls, loadOrCreateToken } from "./config.js"
import { createWhiteboardApp } from "./http.js"
import { resolveOpenCodeConfig } from "./sessions.js"

const here = path.dirname(fileURLToPath(import.meta.url))

function usage() {
  return `OpenCodeWhiteBoard prototype server

Usage: node src/server/main.js [options]

Options:
  --host <host>                 Listen host (default: 0.0.0.0)
  --port <port>                 Listen port (default: 5188)
  --data-dir <dir>              Data directory (default: ${defaultDataDir()})
  --web-dir <dir>               Built web assets (default: dist/web)
  --token <token>               Fixed access token (default: reuse/generate in data dir)
  --opencode-url <url>          OpenCode server URL for session list (default: env or service.json)
  --opencode-password <pass>    OpenCode server password (default: env or service.json)
  --help                        Show this help

Environment: HOST, PORT, WHITEBOARD_DATA_DIR, WHITEBOARD_TOKEN, OPENCODE_URL, OPENCODE_PASSWORD
`
}

function parseArgs(argv) {
  const args = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--help" || arg === "-h") {
      args.help = true
      continue
    }
    if (!arg.startsWith("--")) throw new Error(`Unknown argument: ${arg}`)
    const key = arg.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`)
    args[key] = value
    index += 1
  }
  return args
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    console.error(usage())
    process.exit(2)
  }
  if (args.help) {
    console.log(usage())
    return
  }

  const host = args.host || process.env.HOST || "0.0.0.0"
  const port = Number(args.port || process.env.PORT || 5188)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid port: ${args.port || process.env.PORT}`)
    process.exit(2)
  }
  const dataDir = path.resolve(args["data-dir"] || process.env.WHITEBOARD_DATA_DIR || defaultDataDir())
  const webDir = path.resolve(args["web-dir"] || path.join(here, "..", "..", "dist", "web"))
  const token = await loadOrCreateToken(dataDir, args.token || process.env.WHITEBOARD_TOKEN)
  const opencode = resolveOpenCodeConfig({
    url: args["opencode-url"],
    password: args["opencode-password"],
  })

  const { server, store } = createWhiteboardApp({
    dataDir,
    token,
    webDir,
    opencodeUrl: opencode.url,
    opencodePassword: opencode.password,
  })
  await store.init()

  server.on("error", (error) => {
    console.error(`[whiteboard] server error: ${error.message}`)
    process.exitCode = 1
  })

  server.listen(port, host, () => {
    const address = server.address()
    const actualPort = typeof address === "object" && address ? address.port : port
    console.log("OpenCodeWhiteBoard prototype server")
    console.log(`  data:  ${dataDir}`)
    console.log(`  web:   ${webDir}`)
    console.log(`  opencode sessions: ${opencode.url ? opencode.url : "not configured (local session only)"}`)
    console.log("  open on tablet / computer:")
    for (const url of buildUrls({ host, port: actualPort, token })) console.log(`    ${url}`)
  })

  const shutdown = () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 1000).unref()
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
