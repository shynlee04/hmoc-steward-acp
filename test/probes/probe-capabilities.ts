// Probes real devin acp capability surface: session/list, session/load,
// resource_link prompt content, fs/terminal client caps.
// Usage: bun test/probes/probe-capabilities.ts [outfile]
import { spawn } from "bun"

const outfile = process.argv[2] ?? "test/fixtures/probe-capabilities.ndjson"

const proc = spawn(["devin", "acp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
let buf = ""
const lines: string[] = []

function record(direction: string, msg: unknown) {
  lines.push(JSON.stringify({ direction, msg }))
}

let id = 0
function send(method: string, params: unknown) {
  const msg = { jsonrpc: "2.0", id: ++id, method, params }
  proc.stdin.write(JSON.stringify(msg) + "\n")
  void record("send", msg)
  return id
}

const pending = new Map<number, (v: unknown) => void>()
function waitFor(rid: number) {
  return new Promise<unknown>((res) => pending.set(rid, res))
}

const decoder = new TextDecoder()
const reader = proc.stdout.getReader()

async function pump() {
  for (; ;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      void record("recv", msg)
      // Client-side methods devin may call on us (fs/*, terminal/*): respond
      // with a JSON-RPC error so the probe never wedges awaiting an answer.
      if (typeof msg.method === "string" && typeof msg.id === "number" && !pending.has(msg.id)) {
        if (msg.method === "session/request_permission") {
          const params = msg.params as { options?: Array<{ optionId: string; kind: string }> }
          const allow = params.options?.find((o) => o.kind === "allow_once") ?? params.options?.[0]
          proc.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } }) + "\n",
          )
        } else {
          proc.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `probe does not implement ${msg.method}` } }) + "\n",
          )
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

const initId = send("initialize", {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: true, writeTextFile: true },
    terminal: true,
  },
  clientInfo: { name: "hivemind-steward-oc-devin", version: "0.1.0" },
})
const initRes = (await waitFor(initId)) as { result?: Record<string, unknown> }
const agentCaps = initRes.result?.agentCapabilities

// session/list — may or may not exist
const listId = send("session/list", {})
const listRes = await waitFor(listId)
void record("note", { sessionListResponse: listRes })

// session/load against the known prior session
const loadId = send("session/load", {
  sessionId: "mango-mangosteen",
  cwd: process.cwd(),
  mcpServers: [],
})
const loadRes = await waitFor(loadId)
void record("note", { sessionLoadResponse: loadRes })

// fresh session for the resource_link prompt probe
const newId = send("session/new", { cwd: process.cwd(), mcpServers: [] })
const newRes = (await waitFor(newId)) as { result?: { sessionId?: string } }
const sessionId = newRes.result?.sessionId
if (sessionId) {
  const promptId = send("session/prompt", {
    sessionId,
    prompt: [
      { type: "text", text: "Acknowledge the linked file by name only, one line." },
      {
        type: "resource_link",
        uri: `file://${process.cwd()}/package.json`,
        name: "package.json",
        mimeType: "application/json",
      },
    ],
  })
  const promptRes = await waitFor(promptId)
  void record("note", { resourceLinkPromptResponse: promptRes })
}

await Bun.write(outfile, lines.join("\n") + "\n")
console.log(`captured ${lines.length} frames -> ${outfile}`)
console.log(`agentCapabilities: ${JSON.stringify(agentCaps)}`)
proc.kill()
await proc.exited
process.exit(0)
