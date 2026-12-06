#!/usr/bin/env bun
// MH-25 dedicated spawn-env fixture: a minimal ACP-shaped spawn target
// that records the environment actually handed to the child process and
// answers the `initialize`/`session/new` handshake so the real
// Acp.spawn path completes. The capture line is the only evidence —
// `--capture=<path>` appends one {"env": {...}} JSON row at startup,
// before any wire traffic.
//
// Spawn this fixture through `bun --env-file=/dev/null` so the child's
// own Bun runtime never auto-loads a `.env` in its cwd: every key the
// capture reports then came from the parent's final subprocess env,
// never from the child sourcing workspace dotfiles. This fixture itself
// never reads `.env`, credential files or stores.
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const captureArg = process.argv.find((arg) => arg.startsWith("--capture="))
if (captureArg !== undefined) {
  appendFileSync(captureArg.slice("--capture=".length), JSON.stringify({ env: process.env }) + "\n")
}

const rl = createInterface({ input: process.stdin })
rl.on("line", (line) => {
  let msg: { id?: number | string; method?: string } | undefined
  try {
    msg = JSON.parse(line) as { id?: number | string; method?: string }
  } catch {
    return
  }
  if (typeof msg !== "object" || msg === null || msg.id === undefined || typeof msg.method !== "string") return
  if (msg.method === "initialize") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "spawn-env-capture", title: "Spawn Env Capture", version: "0.0.0" },
          agentCapabilities: {},
          authMethods: [],
        },
      }) + "\n",
    )
    return
  }
  if (msg.method === "session/new") {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `spawn-env-${process.pid}` } }) + "\n",
    )
    return
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n")
})
