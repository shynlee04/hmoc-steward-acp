// Dumps a real session/load transcript (all lines) to test/fixtures/.
// Usage: bun test/probes/probe-dump-replay.ts <sessionId> <outfile>
import { spawn } from "bun"

const TARGET = process.argv[2]!
const OUT = process.argv[3]!
const proc = spawn(["devin", "acp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
let buf = ""
let id = 0
const pending = new Map<number, (v: unknown) => void>()
const out = await Bun.file(OUT).writer()
const send = (method: string, params: unknown) => {
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n")
  return id
}
const waitFor = (rid: number) => new Promise<unknown>((res) => pending.set(rid, res))

const reader = proc.stdout.getReader()
const decoder = new TextDecoder()
let done = false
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
      let msg: Record<string, unknown>
      try { msg = JSON.parse(line) as Record<string, unknown> } catch { continue }
      if (msg.method === "session/update") {
        out.write(line + "\n")
      } else if (typeof msg.method === "string" && typeof msg.id === "number" && !pending.has(msg.id)) {
        if (msg.method === "session/request_permission") {
          const p = msg.params as { options?: Array<{ optionId: string; kind: string }> }
          const allow = p.options?.find((o) => o.kind === "allow_once") ?? p.options?.[0]
          proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } }) + "\n")
        } else {
          proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unimplemented ${msg.method}` } }) + "\n")
        }
        continue
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        out.write(line + "\n")
        pending.get(msg.id)?.(msg)
        pending.delete(msg.id)
      }
    }
  }
}
void pump()

await waitFor(send("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "dump", version: "0" } }))
const res = await waitFor(send("session/load", { sessionId: TARGET, cwd: process.cwd(), mcpServers: [] })) as { error?: unknown }
console.log("load done", JSON.stringify(res).slice(0, 200))
done = true
await out.end()
proc.kill()
await proc.exited
process.exit(0)
