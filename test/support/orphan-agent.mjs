#!/usr/bin/env bun
// MH-46 fixture: minimal ACP responder that spawns a non-detached `sleep`
// grandchild. Because the grandchild is non-detached it joins THIS process's
// group — the group `Acp.spawn` minted (detached) or shared (non-detached).
// ORPHAN_AGENT_PID_FILE receives "leaderPid grandchildPid"; ORPHAN_AGENT_EXIT=1
// exits the leader right after the initialize result flushes, leaving the
// grandchild orphaned inside the group — the measured Antigravity shape.
import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"

const pidFile = process.env.ORPHAN_AGENT_PID_FILE
const grandchild = spawn("sleep", ["60"], { stdio: "ignore" })
grandchild.unref()
if (pidFile !== undefined && pidFile !== "") {
  appendFileSync(pidFile, `${process.pid} ${grandchild.pid}\n`)
}

let buf = ""
process.stdin.on("data", (chunk) => {
  buf += chunk
  for (;;) {
    const nl = buf.indexOf("\n")
    if (nl < 0) return
    const line = buf.slice(0, nl)
    buf = buf.slice(nl + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.method === "initialize" && msg.id !== undefined) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {},
            agentInfo: { name: "orphan-agent", title: "Orphan Agent", version: "0.0.0" },
            authMethods: [],
          },
        })}\n`,
        () => {
          if (process.env.ORPHAN_AGENT_EXIT === "1") process.exit(0)
        },
      )
    }
  }
})
process.stdin.resume()
