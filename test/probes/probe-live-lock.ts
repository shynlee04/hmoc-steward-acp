// Repro: two devin acp processes contend for one session.
// proc1 loads TARGET and stays alive (becomes lock holder).
// proc2 then attempts session/load on the same session — observe hang/error/success.
import { spawn, type Subprocess } from "bun"

const TARGET = process.argv[2] ?? "mango-mangosteen"

function client(): { proc: Subprocess; send: (m: string, p: unknown) => number; waitFor: (rid: number, ms: number) => Promise<unknown> } {
  const proc = spawn(["devin", "acp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  let buf = ""
  let id = 0
  const pending = new Map<number, (v: unknown) => void>()
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  void (async () => {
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
          if (typeof msg.id === "number" && pending.has(msg.id)) {
            pending.get(msg.id)?.(msg)
            pending.delete(msg.id)
          }
        } catch { /* noise */ }
      }
    }
  })()
  return {
    proc,
    send: (method, params) => {
      const msg = { jsonrpc: "2.0", id: ++id, method, params }
      proc.stdin.write(JSON.stringify(msg) + "\n")
      return id
    },
    waitFor: (rid, ms) =>
      new Promise((res) => {
        pending.set(rid, res)
        setTimeout(() => res({ __timeout: true }), ms)
      }),
  }
}

const c1 = client()
const i1 = c1.send("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "holder", version: "0" } })
await c1.waitFor(i1, 30000)
const l1 = c1.send("session/load", { sessionId: TARGET, cwd: process.cwd(), mcpServers: [] })
const r1 = await c1.waitFor(l1, 60000)
console.log("holder load:", JSON.stringify(r1).slice(0, 160))

// list now — is TARGET locked by c1's pid?
const ls = c1.send("session/list", {})
const lr = (await c1.waitFor(ls, 30000)) as { result?: { sessions?: Array<{ sessionId: string; _meta?: Record<string, unknown> }> } }
const mine = lr.result?.sessions?.find((s) => s.sessionId === TARGET)
console.log("target lock state while held:", JSON.stringify(mine?._meta ?? {}))

const c2 = client()
const i2 = c2.send("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "contender", version: "0" } })
await c2.waitFor(i2, 30000)
const t0 = Date.now()
const l2 = c2.send("session/load", { sessionId: TARGET, cwd: process.cwd(), mcpServers: [] })
const r2 = await c2.waitFor(l2, 45000)
console.log(`contender load after ${Date.now() - t0}ms:`, JSON.stringify(r2).slice(0, 300))

c1.proc.kill(); c2.proc.kill()
await Promise.all([c1.proc.exited, c2.proc.exited])
process.exit(0)
