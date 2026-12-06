// Times session/load on a real session and counts replay volume.
// Usage: bun test/probes/probe-load-volume.ts <sessionId>
import { spawn } from "bun"

const TARGET = process.argv[2] ?? "mango-mangosteen"
const proc = spawn(["devin", "acp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
let buf = ""
let id = 0
const pending = new Map<number, (v: unknown) => void>()
const send = (method: string, params: unknown) => {
  const msg = { jsonrpc: "2.0", id: ++id, method, params }
  proc.stdin.write(JSON.stringify(msg) + "\n")
  return id
}
const waitFor = (rid: number) => new Promise<unknown>((res) => pending.set(rid, res))

const hist = new Map<string, number>()
let updates = 0
let bytes = 0
let firstUpdateAt = 0
let loadSentAt = 0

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
      bytes += line.length
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (msg.method === "session/update") {
        updates++
        if (!firstUpdateAt) firstUpdateAt = Date.now()
        const kind = (msg.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate ?? "?"
        hist.set(kind, (hist.get(kind) ?? 0) + 1)
      } else if (typeof msg.method === "string" && typeof msg.id === "number" && !pending.has(msg.id)) {
        // auto-answer any agent->client request so the probe never wedges
        if (msg.method === "session/request_permission") {
          const p = msg.params as { options?: Array<{ optionId: string; kind: string }> }
          const allow = p.options?.find((o) => o.kind === "allow_once") ?? p.options?.[0]
          proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } }) + "\n")
        } else if (msg.method === "fs/read_text_file") {
          const p = msg.params as { path?: string }
          try {
            const content = await Bun.file(p?.path ?? "").text()
            proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content } }) + "\n")
          } catch {
            proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "not found" } }) + "\n")
          }
        } else {
          proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unimplemented ${msg.method}` } }) + "\n")
        }
        continue
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        pending.get(msg.id)?.(msg)
        pending.delete(msg.id)
      }
    }
  }
}
void pump()

const initId = send("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } }, clientInfo: { name: "probe", version: "0" } })
await waitFor(initId)

loadSentAt = Date.now()
const loadId = send("session/load", { sessionId: TARGET, cwd: process.cwd(), mcpServers: [] })
const res = (await waitFor(loadId)) as { result?: unknown; error?: unknown }
const elapsed = Date.now() - loadSentAt
console.log(JSON.stringify({
  target: TARGET,
  elapsedMs: elapsed,
  firstUpdateMs: firstUpdateAt ? firstUpdateAt - loadSentAt : null,
  updates,
  bytes,
  hist: Object.fromEntries(hist),
  error: res.error ?? null,
}))
proc.kill()
await proc.exited
process.exit(0)
