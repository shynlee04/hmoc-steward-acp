// Probe: does session/load succeed on a session whose lock holder is dead?
// Uses uneven-hotel (isLocked:true, lockHolderPid:52824 — pid not running).
import { spawn } from "bun"

const TARGET = process.argv[2] ?? "uneven-hotel"
const outfile = process.argv[3] ?? "test/fixtures/probe-locked-load.ndjson"

const proc = spawn(["devin", "acp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
let buf = ""
const lines: string[] = []
const record = (direction: string, msg: unknown) => lines.push(JSON.stringify({ direction, msg }))

let id = 0
function send(method: string, params: unknown) {
  const msg = { jsonrpc: "2.0", id: ++id, method, params }
  proc.stdin.write(JSON.stringify(msg) + "\n")
  record("send", msg)
  return id
}
const pending = new Map<number, (v: unknown) => void>()
const waitFor = (rid: number) => new Promise<unknown>((res) => pending.set(rid, res))

const reader = proc.stdout.getReader()
const decoder = new TextDecoder()
async function pump() {
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line) as Record<string, unknown>
        record("recv", msg)
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          pending.get(msg.id)?.(msg)
          pending.delete(msg.id)
        }
      } catch { /* non-json noise */ }
    }
  }
}
void pump()

const initId = send("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "probe", version: "0" } })
await waitFor(initId)
const loadId = send("session/load", { sessionId: TARGET, cwd: process.cwd(), mcpServers: [] })
const loadRes = (await waitFor(loadId)) as { result?: unknown; error?: unknown }
record("note", { lockedLoadResult: loadRes })
await Bun.write(outfile, lines.join("\n") + "\n")
console.log(loadRes.error ? `ERROR: ${JSON.stringify(loadRes.error)}` : `LOAD OK: ${JSON.stringify(loadRes.result).slice(0, 200)}`)
proc.kill()
await proc.exited
process.exit(0)
