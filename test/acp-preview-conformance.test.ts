import { afterEach, describe, expect, test } from "bun:test"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { Acp, standardDialect } from "../src/acp"
import { createProcessOwnership } from "../src/process-ownership"

const PEER = new URL("./fixtures/acp-sdk-peer.ts", import.meta.url).pathname
const dirs: string[] = []
const clients: Acp[] = []

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "acp-preview-"))
  dirs.push(dir)
  return dir
}

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

const stringField = (record: Record<string, unknown> | undefined, key: string): string | undefined => {
  const value = record?.[key]
  return typeof value === "string" ? value : undefined
}

const readPeerLog = (path: string): ReadonlyArray<Record<string, unknown>> =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const decoded: unknown = JSON.parse(line)
      const record = recordOf(decoded)
      if (record === undefined) throw new Error("SDK peer log contains a non-object row")
      return record
    })

const peerMethods = (path: string): readonly string[] =>
  readPeerLog(path).map((row) => stringField(row, "method")).filter((method): method is string => method !== undefined)

class PreviewPeer {
  private nextId = 1
  private readonly lines: ReturnType<typeof createInterface>
  private readonly iterator: AsyncIterator<string>

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    logPath: string,
  ) {
    this.lines = createInterface({ input: child.stdout })
    this.iterator = this.lines[Symbol.asyncIterator]()
    void child.stderr.resume()
    if (logPath.trim() === "") throw new Error("SDK peer log path is empty")
  }

  async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    const timer = setTimeout(() => {
      this.child.kill("SIGKILL")
    }, 8_000)
    try {
      const next = await this.iterator.next()
      if (next.done === true) throw new Error(`SDK peer closed before answering ${method}`)
      const decoded: unknown = JSON.parse(next.value)
      const message = recordOf(decoded)
      if (message === undefined || message["id"] !== id) throw new Error(`SDK peer returned an invalid ${method} response`)
      if (message["error"] !== undefined) throw new Error(`SDK peer refused ${method}: ${JSON.stringify(message["error"])}`)
      const result = recordOf(message["result"])
      if (result === undefined) throw new Error(`SDK peer returned a non-object ${method} result`)
      return result
    } finally {
      clearTimeout(timer)
    }
  }

  async close(): Promise<void> {
    this.lines.close()
    this.child.stdin.end()
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 3_000)
    try {
      await once(this.child, "exit")
    } finally {
      clearTimeout(timer)
    }
  }
}

const startPreviewPeer = async (mode: string): Promise<{ readonly peer: PreviewPeer; readonly logPath: string }> => {
  const dir = tempDir()
  const logPath = join(dir, "peer.ndjson")
  const child = spawn(process.execPath, [PEER, mode], {
    cwd: dir,
    env: { ...process.env, ACP_SDK_PEER_LOG: logPath },
    stdio: ["pipe", "pipe", "pipe"],
  })
  return { peer: new PreviewPeer(child, logPath), logPath }
}

type HandshakeVerdict =
  | { readonly kind: "v2-session" }
  | { readonly kind: "v2-no-session" }
  | { readonly kind: "v1-downgrade" }
  | { readonly kind: "malformed" }

const classifyHandshake = (result: Record<string, unknown>): HandshakeVerdict => {
  if (result["protocolVersion"] === 1 && recordOf(result["agentCapabilities"]) !== undefined) {
    return { kind: "v1-downgrade" }
  }
  if (result["protocolVersion"] !== 2) return { kind: "malformed" }
  const info = recordOf(result["info"])
  if (stringField(info, "name") === undefined || stringField(info, "version") === undefined) {
    return { kind: "malformed" }
  }
  const capabilities = recordOf(result["capabilities"])
  return recordOf(capabilities?.["session"]) === undefined
    ? { kind: "v2-no-session" }
    : { kind: "v2-session" }
}

const initializeV2 = (peer: PreviewPeer): Promise<Record<string, unknown>> => peer.request("initialize", {
  protocolVersion: 2,
  info: { name: "steward-preview-conformance", version: "0.0.1" },
  capabilities: {},
})

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP Preview wire conformance", () => {
  test("a real SDK v2 peer admits session/new only after info plus capabilities.session", async () => {
    const { peer, logPath } = await startPreviewPeer("v2")
    try {
      const handshake = await initializeV2(peer)
      expect(classifyHandshake(handshake)).toEqual({ kind: "v2-session" })
      const session = await peer.request("session/new", { cwd: tempDir(), mcpServers: [] })
      expect(session["sessionId"]).toBe("sdk-v2-session")
      expect(peerMethods(logPath)).toEqual(["initialize", "session/new"])
      const initialize = readPeerLog(logPath)[0]
      expect(initialize?.["params"]).toMatchObject({
        protocolVersion: 2,
        info: { name: "steward-preview-conformance", version: "0.0.1" },
        capabilities: {},
      })
    } finally {
      await peer.close()
    }
  }, 15_000)

  test("missing capabilities.session sends no Preview session operation", async () => {
    const { peer, logPath } = await startPreviewPeer("v2-no-session")
    try {
      expect(classifyHandshake(await initializeV2(peer))).toEqual({ kind: "v2-no-session" })
      expect(peerMethods(logPath)).toEqual(["initialize"])
    } finally {
      await peer.close()
    }
  }, 15_000)

  test("a valid v1 reply and a v1-shaped version-2 echo stay distinct and are never retried", async () => {
    for (const [mode, expected] of [
      ["raw-v1", "v1-downgrade"],
      ["raw-malformed-v2", "malformed"],
    ] as const) {
      const { peer, logPath } = await startPreviewPeer(mode)
      try {
        expect(classifyHandshake(await initializeV2(peer))).toEqual({ kind: expected })
        expect(peerMethods(logPath)).toEqual(["initialize"])
      } finally {
        await peer.close()
      }
    }
  }, 20_000)

  test("the existing Acp.spawn v1 path preserves its wire shape against a real SDK v1 peer", async () => {
    const dir = tempDir()
    const logPath = join(dir, "v1-peer.ndjson")
    const client = await Acp.spawn({
      argv: [process.execPath, PEER, "v1"],
      cwd: dir,
      env: { ACP_SDK_PEER_LOG: logPath },
      autoApprove: false,
      requestTimeoutMs: 8_000,
      dialect: standardDialect,
      ownership: createProcessOwnership({ dataDir: join(dir, "ownership") }),
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      events: {
        onReadTextFile: async () => ({ content: "" }),
        onWriteTextFile: async () => ({}),
      },
    })
    clients.push(client)
    try {
      const session = await client.newSession(dir)
      expect(session.sessionId).toBe("sdk-v1-session")
      expect(peerMethods(logPath)).toEqual(["initialize", "session/new"])
      const params = recordOf(readPeerLog(logPath)[0]?.["params"])
      expect(params?.["protocolVersion"]).toBe(1)
      expect(params?.["clientInfo"]).toEqual({ name: "hivemind-steward-oc-devin", version: "0.1.0" })
      expect(params?.["clientCapabilities"]).toEqual({
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
      })
      expect(params?.["info"]).toBeUndefined()
      expect(params?.["capabilities"]).toBeUndefined()
    } finally {
      await client.close()
    }
  }, 15_000)

  test("the v1 client refuses a peer that selects protocol 2 before any session request", async () => {
    const dir = tempDir()
    const logPath = join(dir, "misnegotiated-peer.ndjson")
    const pending = Acp.spawn({
      argv: [process.execPath, PEER, "raw-malformed-v2"],
      cwd: dir,
      env: { ACP_SDK_PEER_LOG: logPath },
      autoApprove: false,
      requestTimeoutMs: 8_000,
      dialect: standardDialect,
      ownership: createProcessOwnership({ dataDir: join(dir, "ownership") }),
    }).then((client) => {
      clients.push(client)
      return client
    })
    await expect(pending).rejects.toThrow("ACP initialize selected protocol 2; this connection offered protocol 1")
    expect(peerMethods(logPath)).toEqual(["initialize"])
  }, 15_000)
})
