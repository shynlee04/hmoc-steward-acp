import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp } from "../src/acp"
import { isLocalWorkspaceCwd, normalizeWorkspaceCwd, sameWorkspaceCwd } from "../src/cross-os-platform"
import type { HarnessEngine } from "../src/engine-port"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { devinDialect } from "../src/wire-dialect"
import { asRecord } from "../src/wire-dialect-core"

const clients: Acp[] = []
const dirs: string[] = []

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "wave2-wire-"))
  dirs.push(dir)
  return dir
}

const scriptAgent = (dir: string, source: string): string => {
  const script = join(dir, "agent.mjs")
  writeFileSync(script, source)
  return script
}

const spawn = async (script: string, requestTimeoutMs = 10_000): Promise<Acp> => {
  const acp = await Acp.spawn({
    dialect: devinDialect,
    argv: [process.execPath, script],
    cwd: process.cwd(),
    autoApprove: false,
    requestTimeoutMs,
  })
  clients.push(acp)
  return acp
}

const eventually = async (predicate: () => boolean, timeoutMs = 5_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await Bun.sleep(10)
  }
  return predicate()
}

const baseEngine = (overrides: Partial<HarnessEngine>): HarnessEngine => ({
  alive: true,
  newSession: async () => ({ sessionId: "s-v1" }),
  loadSession: async () => ({}),
  listSessions: async () => ({ sessions: [] }),
  prompt: async () => ({ text: "", thoughts: "" }),
  cancel: async () => {},
  setMode: async () => ({}),
  setConfigOption: async () => ({}),
  close: async () => {},
  ...overrides,
})

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close().catch(() => {})
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("wave2: unverified JSON-RPC results are named boundary failures", () => {
  test("session/list and session/prompt reject null, array, and scalar results without a TypeError leak (CS-TYPE-01, CS-TYPE-02)", async () => {
    const dir = tempDir()
    const script = scriptAgent(
      dir,
      `import { createInterface } from "node:readline"
const rl = createInterface({ input: process.stdin })
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
let listCalls = 0
let promptCalls = 0
rl.on("line", (line) => {
  const msg = JSON.parse(line)
  if (msg.method === "initialize") return send(msg.id, { protocolVersion: 1 })
  if (msg.method === "session/new") return send(msg.id, { sessionId: "s-wave2" })
  if (msg.method === "session/list") {
    listCalls += 1
    const results = [null, [], "not-a-record", { sessions: [] }]
    return send(msg.id, listCalls <= results.length ? results[listCalls - 1] : { sessions: [] })
  }
  if (msg.method === "session/prompt") {
    promptCalls += 1
    const results = [null, [], 42, { stopReason: "end_turn" }]
    return send(msg.id, promptCalls <= results.length ? results[promptCalls - 1] : { stopReason: "end_turn" })
  }
})
`,
    )
    const acp = await spawn(script)
    const session = await acp.newSession(dir)
    await expect(acp.listSessions(dir)).rejects.toThrow("devin acp session/list returned invalid non-object result")
    await expect(acp.listSessions(dir)).rejects.toThrow("devin acp session/list returned invalid non-object result")
    await expect(acp.listSessions(dir)).rejects.toThrow("devin acp session/list returned invalid non-object result")
    await expect(acp.listSessions(dir)).resolves.toEqual({ sessions: [] })
    await expect(acp.prompt(session.sessionId, "one")).rejects.toThrow("devin acp session/prompt returned invalid non-object result")
    await expect(acp.prompt(session.sessionId, "two")).rejects.toThrow("devin acp session/prompt returned invalid non-object result")
    await expect(acp.prompt(session.sessionId, "three")).rejects.toThrow("devin acp session/prompt returned invalid non-object result")
    const outcome = await acp.prompt(session.sessionId, "four")
    expect(outcome.stopReason).toBe("end_turn")
  })
})

describe("wave2: ACP process transport hardening", () => {
  test("a synchronous stdin write failure rejects the request, clears its pending entry, and keeps the transport usable (CS-SEC-04)", async () => {
    const dir = tempDir()
    const script = scriptAgent(
      dir,
      `import { createInterface } from "node:readline"
const rl = createInterface({ input: process.stdin })
rl.on("line", (line) => {
  const msg = JSON.parse(line)
  const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n")
  if (msg.method === "initialize") send({ protocolVersion: 1 })
  else if (msg.method === "session/new") send({ sessionId: "s-wave2" })
})
`,
    )
    const acp = await spawn(script)
    const proc: unknown = Reflect.get(acp, "proc")
    if (proc === null || typeof proc !== "object") throw new Error("Acp did not expose its spawned process")
    const stdin: unknown = Reflect.get(proc, "stdin")
    if (stdin === null || typeof stdin !== "object") throw new Error("Acp spawned process has no stdin")
    const original = Reflect.getOwnPropertyDescriptor(stdin, "write")
    Object.defineProperty(stdin, "write", {
      configurable: true,
      writable: true,
      value: () => {
        throw new Error("stdin write failed synchronously")
      },
    })
    try {
      await expect(acp.newSession(dir)).rejects.toThrow("stdin write failed synchronously")
    } finally {
      if (original === undefined) Reflect.deleteProperty(stdin, "write")
      else Object.defineProperty(stdin, "write", original)
    }
    const pending: unknown = Reflect.get(acp, "pending")
    expect(pending instanceof Map ? pending.size : -1).toBe(0)
    const session = await acp.newSession(dir)
    expect(session.sessionId).toBe("s-wave2")
  })

  test("an unterminated stdout frame beyond the buffer cap fails the pending request and closes the transport (CS-SEC-04)", async () => {
    const dir = tempDir()
    const script = scriptAgent(
      dir,
      `import { createInterface } from "node:readline"
const rl = createInterface({ input: process.stdin })
rl.on("line", (line) => {
  const msg = JSON.parse(line)
  const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n")
  if (msg.method === "initialize") send({ protocolVersion: 1 })
  else if (msg.method === "session/new") send({ sessionId: "s-wave2" })
  else if (msg.method === "session/list") {
    const chunk = "x".repeat(1024 * 1024)
    for (let index = 0; index < 16; index += 1) process.stdout.write(chunk)
    process.stdout.write("x")
  }
})
`,
    )
    const acp = await spawn(script, 30_000)
    await expect(acp.listSessions(dir)).rejects.toThrow("devin acp stdout frame exceeded maximum buffer size")
    expect(acp.alive).toBe(false)
  }, 20_000)
})

describe("wave2: workspace cwd comparison folds Windows spellings only", () => {
  test("drive and UNC paths normalize slashes and case; POSIX paths stay case-sensitive (CS-SEAM-01)", () => {
    expect(normalizeWorkspaceCwd("C:\\Repo\\App\\")).toBe("c:/repo/app")
    expect(normalizeWorkspaceCwd("c:/repo/app")).toBe("c:/repo/app")
    expect(normalizeWorkspaceCwd("C:\\")).toBe("c:/")
    expect(normalizeWorkspaceCwd("C:\\\\")).toBe("c:/")
    expect(normalizeWorkspaceCwd("C://")).toBe("c:/")
    expect(normalizeWorkspaceCwd("c:/")).toBe("c:/")
    expect(normalizeWorkspaceCwd("\\\\Server\\Share\\Dir\\")).toBe("//server/share/dir")
    expect(normalizeWorkspaceCwd("/Repo/App/")).toBe("/Repo/App")
    expect(normalizeWorkspaceCwd("/")).toBe("/")
    expect(normalizeWorkspaceCwd("//")).toBe("/")
    expect(normalizeWorkspaceCwd("///")).toBe("/")
    expect(sameWorkspaceCwd("C://", "C:/")).toBe(true)
    expect(sameWorkspaceCwd("C:\\\\", "C:\\")).toBe(true)
    expect(sameWorkspaceCwd("//", "/")).toBe(true)
    expect(sameWorkspaceCwd("///", "/")).toBe(true)
    expect(sameWorkspaceCwd("C:\\Repo\\App\\", "c:/repo/app")).toBe(true)
    expect(sameWorkspaceCwd("\\\\Server\\Share\\Dir\\", "//server/share/dir")).toBe(true)
    expect(sameWorkspaceCwd("C:\\Repo\\App", "/repo/app")).toBe(false)
    expect(sameWorkspaceCwd("/Repo/App", "/repo/app")).toBe(false)
    expect(sameWorkspaceCwd("/repo/app/", "/repo/app")).toBe(true)
    expect(isLocalWorkspaceCwd("\\\\server\\share")).toBe(true)
    expect(isLocalWorkspaceCwd("C:\\repo")).toBe(true)
    expect(isLocalWorkspaceCwd("relative\\dir")).toBe(false)
    expect(isLocalWorkspaceCwd("")).toBe(false)
    expect(isLocalWorkspaceCwd(undefined)).toBe(false)
  })

  test("asRecord rejects arrays so array tool params never masquerade as records (CS-TYPE-02)", () => {
    expect(asRecord([])).toBeUndefined()
    expect(asRecord([{ kind: "read" }])).toBeUndefined()
    expect(asRecord({ kind: "read" })).toEqual({ kind: "read" })
    expect(asRecord(null)).toBeUndefined()
    expect(asRecord("read")).toBeUndefined()
  })
})

describe("wave2: v1 flight abort races", () => {
  test("an abort evicts the flight synchronously so a same-tick retry is admitted and settles (CS-SEC-04)", async () => {
    let calls = 0
    const engine = baseEngine({
      prompt: (_sessionId, _content, signal) => {
        calls += 1
        if (calls === 1) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("first prompt aborted")), { once: true })
          })
        }
        return Promise.resolve({ text: "", thoughts: "" })
      },
    })
    const client = createV1CanonicalClient(engine, "wave2")
    const first = new AbortController()
    await expect(
      client.prompt({ sessionId: "s-v1", prompt: [{ type: "text", text: "first" }] }, first.signal),
    ).resolves.toEqual({ kind: "dispatched" })
    first.abort(new Error("user cancelled"))
    const retried = client.prompt({ sessionId: "s-v1", prompt: [{ type: "text", text: "second" }] })
    await expect(retried).resolves.toEqual({ kind: "dispatched" })
    const settlement = await client.settleTurn("s-v1")
    expect(settlement.state).toBe("idle")
    expect(settlement.observation).toEqual({ text: "", thoughts: "" })
    await client.close()
  })

  test("an abort after settleTurn claimed the flight still rejects the claim and leaves nothing to settle (CS-SEC-04)", async () => {
    const engine = baseEngine({
      prompt: (_sessionId, _content, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("claimed prompt aborted")), { once: true })
        }),
    })
    const client = createV1CanonicalClient(engine, "wave2")
    const controller = new AbortController()
    await client.prompt({ sessionId: "s-v1", prompt: [{ type: "text", text: "first" }] }, controller.signal)
    const claimed = client.settleTurn("s-v1")
    controller.abort(new Error("user cancelled"))
    await expect(claimed).rejects.toThrow("claimed prompt aborted")
    await expect(client.settleTurn("s-v1")).rejects.toThrow(/has no dispatched prompt to settle/)
    await client.close()
  })
})
