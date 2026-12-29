import { randomBytes } from "node:crypto"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

export function defaultDataDir() {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode", "whiteboard")
}

export async function loadOrCreateToken(dataDir, explicitToken) {
  if (explicitToken) return explicitToken
  const configPath = path.join(dataDir, "config.json")
  try {
    const config = JSON.parse(await fs.readFile(configPath, "utf8"))
    if (typeof config.token === "string" && config.token.length >= 16) return config.token
  } catch {
    // First run or unreadable config: create a new token below.
  }
  const token = randomBytes(24).toString("base64url")
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(configPath, `${JSON.stringify({ token }, null, 2)}\n`, { mode: 0o600 })
  return token
}

export function getLanAddresses() {
  const addresses = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address)
    }
  }
  return addresses
}

export function buildUrls({ host, port, token }) {
  const urls = []
  const add = (hostname) => {
    const url = `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}/?k=${encodeURIComponent(token)}`
    if (!urls.includes(url)) urls.push(url)
  }
  if (!host || host === "0.0.0.0" || host === "::") {
    add("127.0.0.1")
    for (const address of getLanAddresses()) add(address)
  } else {
    add(host)
  }
  return urls
}
