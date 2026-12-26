import { describe, expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { join, sep } from "node:path"
import type { SubprocessHandle } from "../src/cross-os-platform"
import { githubCopilotProfile } from "../src/harnesses/github-copilot/profile"
import { copilotSessionEventAdapter } from "../src/harnesses/github-copilot/session-events"
import type { SessionMcpBridge } from "../src/opencode/provider-types"
import { classifyBridgeCall } from "../src/opencode/runtime/mcp-bridge-session"
import { handleSessionFacts, readToolHint } from "../src/opencode/runtime/session-events"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { ownerScopeForRoot } from "../src/opencode/tool-owner"
import {
  antigravityDialect,
  claudeAcpDialect,
  copilotDialect,
  cursorDialect,
  devinDialect,
} from "../src/wire-dialect"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { testToken } from "./support/test-tokens"
import {
  ALLOWED_UAT_BASE_ENV_KEYS, UAT_EVIDENCE_ENV, apiJson, apiRequest, buildIsolatedUatEnv, callStewardRpc,
  createIsolatedUatLayout, createSession, dataRows, encodeBase64Json, locationQuery, peerEvent, promptCount,
  provisionAllPeers, provisionTier1Peers, readSessionInboxSynthetics, readSessionMessages, rec, recordUatEvidence,
  redactUatErrorText, replyAllPendingPermissions, resolveUatScratchRoot, sendAndWait, startUatOpenCodeServer, str,
  verifyUatCandidateSnapshot, waitForFile, waitForPendingForms, waitForPermissionRequests, waitForProviderInactive,
  waitForProviderModel, waitForSessionIdle, withIsolatedHost, writeUatConfig, type UatHostServer,
} from "./support/uat-installed-host"
import {
  LIVE_AGY_GATE_ENV, LIVE_ALLOWED_OUTBOUND_METHODS, assertDirectAgyCliLaunch, assertLiveAllowedMethod,
  executeZeroPromptHandshakeProtocol, liveAntigravityGateEnabled, liveRequest, pumpLiveStdout,
  resolveOwnedTarget, runLiveAntigravityZeroPromptHandshake, sendLiveOutbound, sessionClosesAdvertised,
  verifyOwnedProcessGroup, waitForLiveResponse, type LiveOutboundState, type LivePendingMap, type LiveRequestChannel,
} from "./support/uat-live-antigravity"
import { UAT_PROVIDER_ROWS, readUatPeerLog, writeUatPeerScript } from "./support/uat-scripted-peer"

const UAT_CANDIDATE = process.env["HMOC_UAT_CANDIDATE"]?.trim() ?? ""
const UAT_OPTED_IN = UAT_CANDIDATE.length > 0
const LIVE_AGY_OPTED_IN = liveAntigravityGateEnabled(process.env)
const STEWARD_PROVIDER_IDS = ["devin", "antigravity", "claude-acp", "cursor", "github-copilot-acp"] as const
const STEWARD_PROVIDER_ID_SET: ReadonlySet<string> = new Set(STEWARD_PROVIDER_IDS)
const STRICT_EFFORT_REFUSAL_RE = /(?:effort|variant|thinking_level|strict-facet|advertised).*(?:low|unadvertised|unsupported|not advertised|refus|invalid)|(?:unadvertised|unsupported|invalid).*(?:effort|variant|thinking_level|facet)|\blow\b.*(?:effort|variant|advertised|supported)/i

const sha256File = (filePath: string): string => createHash("sha256").update(readFileSync(filePath)).digest("hex")
const nonce = (label: string): string => `${label}-${randomBytes(4).toString("hex")}`
const errorMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const textStream = (chunks: readonly string[]): ReadableStream<Uint8Array> => {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({ start(c) { for (const s of chunks) c.enqueue(enc.encode(s)); c.close() } })
}
const compareSemverGte = (version: string, min: readonly [number, number, number]): boolean => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (m === null) return false
  const parts: readonly [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])]
  for (let i = 0; i < 3; i += 1) if (parts[i]! !== min[i]!) return parts[i]! > min[i]!
  return true
}

describe("UAT installed-host harness — unit guards", () => {
  test("buildIsolatedUatEnv redirects paths inside isolated root and strips ambient secrets", () => {
    const layout = createIsolatedUatLayout("hmoc-uat-unit-env-")
    try {
      const strippedKeys = ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_PASSWORD", "HMOC_UAT_CANDIDATE", "HMOC_LIVE_ANTIGRAVITY_HANDSHAKE", "DEVIN_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "CURSOR_API_KEY", "GITHUB_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN"] as const
      const ambient: Record<string, string> = {
        PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: "/var/tmp/uat-allowed", LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8", TERM: "xterm-256color", HOME: "/ambient/home", USERPROFILE: "/ambient/home",
        XDG_CONFIG_HOME: "/ambient/.config", XDG_DATA_HOME: "/ambient/.local/share", XDG_CACHE_HOME: "/ambient/.cache",
        XDG_STATE_HOME: "/ambient/.local/state", OPENCODE_CONFIG_DIR: "/ambient/.config/opencode", ND_BRIDGE_LOG: "/ambient/bridge.jsonl",
      }
      for (const key of strippedKeys) ambient[key] = testToken("uat_", key.toLowerCase(), "_secret")
      const isolated = buildIsolatedUatEnv(layout, ambient)
      for (const key of ALLOWED_UAT_BASE_ENV_KEYS) expect(isolated[key]).toBe(ambient[key])
      const rootPrefix = `${layout.isolatedRoot}${sep}`
      for (const key of ["HOME", "USERPROFILE", "OPENCODE_TEST_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "APPDATA", "LOCALAPPDATA", "OPENCODE_CONFIG_DIR", "ND_BRIDGE_LOG"] as const) {
        expect(isolated[key]?.startsWith(rootPrefix)).toBe(true)
        expect(isolated[key]).not.toBe(ambient[key])
      }
      expect(isolated["OPENCODE_DISABLE_PROJECT_CONFIG"]).toBe("1")
      expect(isolated["OPENCODE_CONFIG_PROJECT_DISABLE"]).toBe("1")
      for (const key of strippedKeys) expect(Object.hasOwn(isolated, key)).toBe(false)
    } finally { rmSync(layout.isolatedRoot, { recursive: true, force: true }) }
  }, 15_000)

  test("verifyUatCandidateSnapshot, resolveUatScratchRoot, dataRows, redactUatErrorText, and recordUatEvidence enforce strict validation", () => {
    const layout = createIsolatedUatLayout("hmoc-uat-unit-val-")
    try {
      const noPkg = join(layout.isolatedRoot, "no-pkg"), valid = join(layout.isolatedRoot, "valid-snap"), fileNotDir = join(layout.isolatedRoot, "not-a-dir.txt")
      mkdirSync(noPkg, { recursive: true }); mkdirSync(valid, { recursive: true })
      writeFileSync(join(valid, "package.json"), JSON.stringify({ name: "hmoc-steward-acp" }), "utf8")
      writeFileSync(fileNotDir, "file", "utf8")

      expect(() => verifyUatCandidateSnapshot("relative/path")).toThrow(/absolute snapshot path/)
      expect(() => verifyUatCandidateSnapshot(join(layout.isolatedRoot, "missing"))).toThrow(/does not exist/)
      expect(() => verifyUatCandidateSnapshot(noPkg)).toThrow(/missing package\.json/)
      expect(verifyUatCandidateSnapshot(valid)).toBe(realpathSync(valid))

      expect(() => resolveUatScratchRoot({ HMOC_UAT_SCRATCH_ROOT: "relative/scratch" })).toThrow(/absolute path/)
      expect(() => resolveUatScratchRoot({ HMOC_UAT_SCRATCH_ROOT: `${layout.isolatedRoot}\n/evil` })).toThrow(/control characters/)
      expect(() => resolveUatScratchRoot({ HMOC_UAT_SCRATCH_ROOT: fileNotDir })).toThrow(/not a directory/)
      expect(resolveUatScratchRoot({ HMOC_UAT_SCRATCH_ROOT: layout.workspaceDir })).toBe(layout.workspaceDir)

      expect(() => dataRows(undefined)).toThrow(/Malformed OpenCode response envelope/)
      expect(() => dataRows({ data: "not-array" })).toThrow(/Malformed OpenCode response envelope/)
      expect(() => dataRows({ data: [42] })).toThrow(/non-object item/)
      expect(dataRows({ data: [{ id: "ok" }] })).toEqual([{ id: "ok" }])

      const redacted = redactUatErrorText(`${testToken("Bearer", " ", "abc123SECRET")} /Users/example-op/secret`)
      expect(redacted).not.toContain("abc123SECRET")
      expect(redacted).not.toContain("example-op")

      const evPath = join(layout.isolatedRoot, "ev.json")
      expect(() => recordUatEvidence({ candidate: null }, { [UAT_EVIDENCE_ENV]: "relative.json" })).toThrow(/absolute path/)
      expect(() => recordUatEvidence({ candidate: null }, { [UAT_EVIDENCE_ENV]: `${evPath}\0` })).toThrow(/control characters/)
      recordUatEvidence({ candidate: valid, journeys: { "VJ-1": { passed: true, assertions: ["a"] } } }, { [UAT_EVIDENCE_ENV]: evPath })
      const merged = recordUatEvidence({ journeys: { "VJ-1": { passed: true, assertions: ["b"] } } }, { [UAT_EVIDENCE_ENV]: evPath })
      expect(merged).toEqual({ schemaVersion: 1, candidate: valid, journeys: { "VJ-1": { passed: true, assertions: ["a", "b"] } } })
    } finally { rmSync(layout.isolatedRoot, { recursive: true, force: true }) }
  }, 15_000)

  test("live Antigravity guards: gate, allowlist, direct-cli classifier, JSON-RPC redaction, write-failure, close semantics, and PGID retention", async () => {
    expect(liveAntigravityGateEnabled({})).toBe(false)
    expect(liveAntigravityGateEnabled({ [LIVE_AGY_GATE_ENV]: "0" })).toBe(false)
    expect(liveAntigravityGateEnabled({ [LIVE_AGY_GATE_ENV]: "true" })).toBe(false)
    expect(liveAntigravityGateEnabled({ [LIVE_AGY_GATE_ENV]: "1" })).toBe(true)
    expect([...LIVE_ALLOWED_OUTBOUND_METHODS].sort()).toEqual(["initialize", "session/close", "session/new"])
    expect(() => assertLiveAllowedMethod("session/prompt")).toThrow(/refused before write/)
    expect(() => assertLiveAllowedMethod("session/load")).toThrow(/refused before write/)
    expect(() => assertDirectAgyCliLaunch({ executable: "/opt/agy_acp_server.par", argv: ["/opt/agy_acp_server.par"], source: "managed" }, "darwin")).toThrow(/managed server fallback refused/)
    expect(() => assertDirectAgyCliLaunch({ executable: "/opt/agy", argv: ["/opt/agy"], source: "path" }, "darwin")).toThrow(/direct agy acp CLI launch required/)
    expect(assertDirectAgyCliLaunch({ executable: "/usr/local/bin/agy", argv: ["/usr/local/bin/agy", "acp"], source: "path" }, "darwin").launchKind).toBe("direct-cli")

    let bytesWritten = 0
    const state: LiveOutboundState = { methodsSent: [], promptFramesSent: 0 }
    const transport = { write: (line: string) => { bytesWritten += Buffer.byteLength(line) } }
    await expect(sendLiveOutbound("session/prompt", { sessionId: "s1", prompt: [] }, 1, transport, state)).rejects.toThrow(/refused before write/)
    await expect(sendLiveOutbound("session/load", { sessionId: "s1" }, 2, transport, state)).rejects.toThrow(/refused before write/)
    expect(bytesWritten).toBe(0)
    await sendLiveOutbound("initialize", { protocolVersion: 1 }, 3, transport, state)
    expect(bytesWritten).toBeGreaterThan(0)
    expect(state).toEqual({ methodsSent: ["initialize"], promptFramesSent: 0 })

    const rawTok = testToken("Bearer", " ", "s".repeat(28))
    const p1: LivePendingMap = new Map()
    const e1 = waitForLiveResponse(p1, 1, "antigravity").then(() => "", errorMsg)
    await pumpLiveStdout(textStream([`{bad-json ${rawTok}\n`]), p1, "antigravity")
    expect(await e1).toBe("antigravity: live handshake received malformed JSON-RPC output")
    const p2: LivePendingMap = new Map()
    const e2 = waitForLiveResponse(p2, 2, "antigravity").then(() => "", errorMsg)
    await pumpLiveStdout(textStream([`{"jsonrpc":"2.0","id":2,"error":{"code":1.5,"message":"${rawTok}"}}\n`]), p2, "antigravity")
    expect(await e2).toBe("antigravity: live handshake received malformed JSON-RPC output")

    const unhandled: unknown[] = []
    const onUnhandled = (r: unknown): void => { unhandled.push(r) }
    process.on("unhandledRejection", onUnhandled)
    try {
      const pWrite: LivePendingMap = new Map()
      const other = waitForLiveResponse(pWrite, 99, "antigravity").then(() => "", errorMsg)
      let seq = 0
      const ch: LiveRequestChannel = { harness: "antigravity", state: { methodsSent: [], promptFramesSent: 0 }, pending: pWrite, nextId: () => ++seq, transport: { write: async () => { throw new Error(`disk fail ${rawTok}`) } } }
      expect(await liveRequest("initialize", { protocolVersion: 1 }, ch).then(() => "", errorMsg)).toBe("antigravity: live handshake write failed")
      expect(await other).toBe("antigravity: live handshake write failed")
      await Bun.sleep(20)
    } finally { process.off("unhandledRejection", onUnhandled) }
    expect(unhandled).toEqual([])

    expect(sessionClosesAdvertised({ agentCapabilities: { sessionCapabilities: { close: {} } } })).toBe(true)
    expect(sessionClosesAdvertised({ agentCapabilities: {} })).toBe(false)
    const runMockProtocol = (advertiseClose: boolean, failClose: boolean) => {
      const pending: LivePendingMap = new Map()
      let seq = 0
      const transport = {
        write: (line: string) => {
          const msg = rec(JSON.parse(line)), id = typeof msg?.["id"] === "number" ? msg["id"] : -1, m = str(msg, "method"), w = pending.get(id)
          if (w === undefined) return
          pending.delete(id)
          if (m === "initialize") w.resolve({ protocolVersion: 1, agentCapabilities: { loadSession: true, ...(advertiseClose ? { sessionCapabilities: { close: {} } } : {}) } })
          else if (m === "session/new") w.resolve({ sessionId: "s_mock_1", configOptions: [{ id: "model", category: "model", options: [{ value: "gemini-4-neon" }] }] })
          else if (m === "session/close") { if (failClose) w.reject(new Error("antigravity: JSON-RPC error (-32603)")); else w.resolve({}) }
        },
      }
      return executeZeroPromptHandshakeProtocol({ harness: "antigravity", state: { methodsSent: [], promptFramesSent: 0 }, pending, nextId: () => ++seq, transport }, "/tmp/sterile")
    }
    const unadv = await runMockProtocol(false, true)
    expect(unadv.advertisedClose).toBe(false)
    expect(unadv.sessionClosed).toBe(false)
    expect(unadv.methodsSent).toEqual(["initialize", "session/new"])
    await expect(runMockProtocol(true, true)).rejects.toThrow(/JSON-RPC error \(-32603\)/)

    const exitedLeader: SubprocessHandle = { pid: 4242, exited: Promise.resolve(0), kill: () => {} }
    expect(await verifyOwnedProcessGroup(exitedLeader, resolveOwnedTarget(true, 4242, 4242, 9999, "darwin"), { listGroupMembers: async () => [], selfPid: 9999 })).toEqual({ kind: "group", processGroupId: 4242 })
  }, 15_000)

  test("R-21 & N-04: scripted peer reports independent httpClosedByServer provenance (negative + positive control) and emits authentic 5-dialect MCP wire frames", async () => {
    const layout = createIsolatedUatLayout("hmoc-uat-unit-peer-")
    const openResponses: ServerResponse[] = []
    let serverMode: "hang" | "close" | "socket-reset" | "bad-json" | "http-500-immediate" | "http-500-delayed" | "http-503-delayed" | "ok" = "hang"
    const mcpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => {
        const body = rec(JSON.parse(Buffer.concat(chunks).toString("utf8")))
        const rpcId = body?.["id"] ?? 1
        const method = str(body, "method")
        if (method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: { tools: [{ name: "skill" }] } }))
          return
        }
        if (serverMode === "ok") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: { isError: false, content: [{ type: "text", text: "mock-ok" }] } }))
          return
        }
        if (serverMode === "close") {
          setTimeout(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { "content-type": "application/json", connection: "close" })
              res.end(JSON.stringify({
                jsonrpc: "2.0",
                id: rpcId,
                result: { isError: true, content: [{ type: "text", text: "[TOOL_ERROR] Parked host tool call terminated (cancelled)." }] },
              }))
            }
          }, 30)
          return
        }
        if (serverMode === "socket-reset") {
          setTimeout(() => {
            if (!res.destroyed) res.socket?.destroy()
          }, 30)
          return
        }
        if (serverMode === "bad-json") {
          setTimeout(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { "content-type": "application/json", connection: "close" })
              res.end("{not-valid-json")
            }
          }, 30)
          return
        }
        if (serverMode === "http-500-immediate") {
          res.writeHead(500, { "content-type": "application/json", connection: "close" })
          res.end(JSON.stringify({ error: { code: -32000, message: "unrelated internal server error" } }))
          return
        }
        if (serverMode === "http-500-delayed") {
          setTimeout(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(500, { "content-type": "application/json", connection: "close" })
              res.end(JSON.stringify({ error: { code: -32000, message: "unrelated internal server error" } }))
            }
          }, 30)
          return
        }
        if (serverMode === "http-503-delayed") {
          setTimeout(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(503, { "content-type": "application/json", connection: "close" })
              res.end(JSON.stringify({ error: { code: -32000, message: "service unavailable" } }))
            }
          }, 30)
          return
        }
        openResponses.push(res)
      })
    })
    await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", () => resolve()))
    const addr = mcpServer.address()
    if (addr === null || typeof addr === "string") throw new Error("Failed to bind mock MCP server")
    const bridgeUrl = `http://127.0.0.1:${addr.port}/mcp`

    const runPeerExchange = async (
      harnessId: (typeof UAT_PROVIDER_ROWS)[number]["harnessId"],
      promptText: string,
      opts: { readonly cancelOnReady?: boolean; readonly cancelImmediately?: boolean; readonly waitMs?: number; readonly overrideBridgeUrl?: string } = {},
    ): Promise<{ readonly frames: readonly Record<string, unknown>[]; readonly logs: readonly Record<string, unknown>[] }> => {
      const row = UAT_PROVIDER_ROWS.find((r) => r.harnessId === harnessId)
      if (row === undefined) throw new Error(`Missing row ${harnessId}`)
      const runDir = join(layout.isolatedRoot, `${harnessId}-${randomBytes(4).toString("hex")}`)
      mkdirSync(runDir, { recursive: true })
      const logPath = join(runDir, "peer.jsonl")
      const readyPath = join(runDir, "ready.marker")
      const scriptPath = writeUatPeerScript(runDir, {
        row,
        logPath,
        slowReadyPath: readyPath,
        ...(opts.waitMs === undefined ? {} : { cancelServerCloseWaitMs: opts.waitMs }),
      })
      const proc = Bun.spawn([scriptPath], { cwd: runDir, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
      const frames: Record<string, unknown>[] = []
      const sendFrame = (frame: Record<string, unknown>): void => {
        proc.stdin.write(`${JSON.stringify(frame)}\n`)
      }
      const reader = proc.stdout.getReader()
      const dec = new TextDecoder()
      let buf = ""
      let resolvePromptDone!: () => void
      const promptDone = new Promise<void>((resolve) => { resolvePromptDone = resolve })
      let sessionId = ""
      let resolveSessionNew!: () => void
      const sessionNewDone = new Promise<void>((resolve) => { resolveSessionNew = resolve })
      const pump = (async () => {
        for (;;) {
          const next = await reader.read()
          if (next.done || next.value === undefined) break
          buf += dec.decode(next.value, { stream: true })
          for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (line === "") continue
            const parsed = rec(JSON.parse(line))
            if (parsed === undefined) continue
            frames.push(parsed)
            if (parsed["id"] === 2 && rec(parsed["result"]) !== undefined) {
              sessionId = str(rec(parsed["result"]), "sessionId") ?? ""
              resolveSessionNew()
            } else if (parsed["id"] === 3) {
              resolvePromptDone()
            }
          }
        }
      })()
      try {
        sendFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })
        sendFrame({
          jsonrpc: "2.0",
          id: 2,
          method: "session/new",
          params: { cwd: runDir, mcpServers: [{ type: "http", name: "opencode-bridge", url: opts.overrideBridgeUrl ?? bridgeUrl, headers: [] }] },
        })
        await sessionNewDone
        sendFrame({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: promptText }] } })
        if (opts.cancelImmediately === true) {
          sendFrame({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })
        } else if (opts.cancelOnReady === true) {
          await waitForFile(readyPath, 5_000)
          sendFrame({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })
        }
        await promptDone
      } finally {
        try { proc.stdin.end() } catch {}
        proc.kill()
        await proc.exited.catch(() => {})
        await pump.catch(() => {})
      }
      return { frames, logs: readUatPeerLog(logPath) }
    }

    try {
      // R-21 & M8 negative control (c): hanging server leaves HTTP response open -> httpClosedByServer MUST be false, httpAbortedByPeer MUST be true!
      serverMode = "hang"
      const hangNonce = nonce("r21-hang")
      const hangRes = await runPeerExchange("antigravity", `UAT_PARK_HOLD:${hangNonce}:question:${encodeBase64Json({ questions: [] })}`, {
        cancelOnReady: true,
        waitMs: 180,
      })
      const hangLog = hangRes.logs.find((e) => str(e, "event") === "mcp_park_cancelled" && str(e, "nonce") === hangNonce)
      expect(hangLog).toBeDefined()
      expect(hangLog?.["cancelReceived"]).toBe(true)
      expect(hangLog?.["httpClosedByServer"]).toBe(false)
      expect(hangLog?.["httpAbortedByPeer"]).toBe(true)

      // M8 negative control (a): mock server returns malformed JSON -> httpClosedByServer === false AND httpParseError recorded!
      serverMode = "bad-json"
      const badJsonNonce = nonce("m8-bad-json")
      const badJsonRes = await runPeerExchange("antigravity", `UAT_PARK_HOLD:${badJsonNonce}:question:${encodeBase64Json({ questions: [] })}`, {
        cancelOnReady: true,
        waitMs: 500,
      })
      const badJsonLog = badJsonRes.logs.find((e) => str(e, "event") === "mcp_park_cancelled" && str(e, "nonce") === badJsonNonce)
      expect(badJsonLog).toBeDefined()
      expect(badJsonLog?.["cancelReceived"]).toBe(true)
      expect(badJsonLog?.["httpResponseStatus"]).toBe(200)
      expect(typeof badJsonLog?.["httpParseError"]).toBe("string")
      expect((str(badJsonLog, "httpParseError") ?? "").length).toBeGreaterThan(0)
      expect(badJsonLog?.["httpClosedByServer"]).toBe(false)
      expect(badJsonLog?.["httpAbortedByPeer"]).toBe(false)

      // M8 negative control (b): mock server returns unrelated HTTP 500 WITHOUT session/cancel -> no fake cancel, httpClosedByServer === false!
      serverMode = "http-500-immediate"
      const http500NoCancelNonce = nonce("m8-500-nocancel")
      const http500NoCancelRes = await runPeerExchange("antigravity", `UAT_PARK_HOLD:${http500NoCancelNonce}:question:${encodeBase64Json({ questions: [] })}`, {
        cancelOnReady: false,
        waitMs: 180,
      })
      expect(http500NoCancelRes.logs.find((e) => str(e, "event") === "mcp_park_cancelled" && str(e, "nonce") === http500NoCancelNonce)).toBeUndefined()
      const http500CallLog = http500NoCancelRes.logs.find((e) => str(e, "event") === "mcp_tool_call" && str(e, "nonce") === http500NoCancelNonce)
      expect(http500CallLog).toBeDefined()
      expect(http500CallLog?.["cancelReceived"]).toBe(false)
      expect(http500CallLog?.["httpResponseStatus"]).toBe(500)
      expect(http500CallLog?.["httpClosedByServer"]).toBe(false)

      // M8 negative control (b2): unrelated HTTP 500 even WITH session/cancel -> httpClosedByServer === false!
      serverMode = "http-500-delayed"
      const http500CancelNonce = nonce("m8-500-cancel")
      const http500CancelRes = await runPeerExchange("antigravity", `UAT_PARK_HOLD:${http500CancelNonce}:question:${encodeBase64Json({ questions: [] })}`, {
        cancelOnReady: true,
        waitMs: 500,
      })
      const http500CancelLog = http500CancelRes.logs.find((e) => str(e, "event") === "mcp_park_cancelled" && str(e, "nonce") === http500CancelNonce)
      expect(http500CancelLog).toBeDefined()
      expect(http500CancelLog?.["cancelReceived"]).toBe(true)
      expect(http500CancelLog?.["httpResponseStatus"]).toBe(500)
      expect(http500CancelLog?.["httpClosedByServer"]).toBe(false)
      expect(http500CancelLog?.["httpAbortedByPeer"]).toBe(false)

      // Pass-2 Medium #9 (M8) negative control (b3): unrelated HTTP 503 + session/cancel -> httpClosedByServer === false!
      serverMode = "http-503-delayed"
      const http503CancelNonce = nonce("m8-503-cancel")
      const http503CancelRes = await runPeerExchange("antigravity", `UAT_PARK_HOLD:${http503CancelNonce}:question:${encodeBase64Json({ questions: [] })}`, {
        cancelOnReady: true,
        waitMs: 500,
      })
      const http503CancelLog = http503CancelRes.logs.find((e) => str(e, "event") === "mcp_park_cancelled" && str(e, "nonce") === http503CancelNonce)
      expect(http503CancelLog).toBeDefined()
      expect(http503CancelLog?.["cancelReceived"]).toBe(true)
      expect(http503CancelLog?.["httpResponseStatus"]).toBe(503)
      expect(http503CancelLog?.["httpClosedByServer"]).toBe(false)
      expect(http503CancelLog?.["httpAbortedByPeer"]).toBe(false)

      // Pass-2 Medium #9 (M8) negative control (b4): ECONNREFUSED on closed port + session/cancel -> httpClosedByServer === false!
      const closedSrv = createServer()
      await new Promise<void>((resolve) => closedSrv.listen(0, "127.0.0.1", () => resolve()))
      const closedAddr = closedSrv.address()
      if (closedAddr === null || typeof closedAddr === "string") throw new Error("Failed to bind ephemeral closed port")
      const closedPort = closedAddr.port
      await new Promise<void>((resolve) => closedSrv.close(() => resolve()))
      const refusedUrl = `http://127.0.0.1:${closedPort}/mcp`

      const refusedReadyNonce = nonce("m8-econnrefused-ready")
      const refusedReadyRes = await runPeerExchange("antigravity", `UAT_PARK_HOLD:${refusedReadyNonce}:question:${encodeBase64Json({ questions: [] })}`, {
        cancelOnReady: true,
        waitMs: 300,
        overrideBridgeUrl: refusedUrl,
      })
      const refusedReadyEvents = refusedReadyRes.logs.filter(
        (e) =>
          str(e, "nonce") === refusedReadyNonce &&
          (str(e, "event") === "mcp_tool_call" || str(e, "event") === "mcp_park_cancelled"),
      )
      expect(refusedReadyEvents.length).toBeGreaterThan(0)
      for (const ev of refusedReadyEvents) expect(ev["httpClosedByServer"]).toBe(false)

      const refusedImmNonce = nonce("m8-econnrefused-imm")
      const refusedImmRes = await runPeerExchange("antigravity", `UAT_PARK_HOLD:${refusedImmNonce}:question:${encodeBase64Json({ questions: [] })}`, {
        cancelImmediately: true,
        waitMs: 300,
        overrideBridgeUrl: refusedUrl,
      })
      const refusedImmLog = refusedImmRes.logs.find((e) => str(e, "event") === "mcp_park_cancelled" && str(e, "nonce") === refusedImmNonce)
      expect(refusedImmLog).toBeDefined()
      expect(refusedImmLog?.["cancelReceived"]).toBe(true)
      expect(refusedImmLog?.["httpClosedByServer"]).toBe(false)
      expect(refusedImmLog?.["httpAbortedByPeer"]).toBe(false)

      // R-21 & M8 positive control (d): genuine session/cancel + server-side JSON-RPC cancel response -> httpClosedByServer === true, httpAbortedByPeer === false!
      serverMode = "close"
      const closeNonce = nonce("r21-close")
      const closeRes = await runPeerExchange("antigravity", `UAT_PARK_HOLD:${closeNonce}:question:${encodeBase64Json({ questions: [] })}`, {
        cancelOnReady: true,
        waitMs: 500,
      })
      const closeLog = closeRes.logs.find((e) => str(e, "event") === "mcp_park_cancelled" && str(e, "nonce") === closeNonce)
      expect(closeLog).toBeDefined()
      expect(closeLog?.["cancelReceived"]).toBe(true)
      expect(closeLog?.["httpClosedByServer"]).toBe(true)
      expect(closeLog?.["httpAbortedByPeer"]).toBe(false)

      // M8 positive control (d2): genuine session/cancel + server-side socket reset -> httpClosedByServer === true, httpTransportError recorded!
      serverMode = "socket-reset"
      const resetNonce = nonce("m8-reset")
      const resetRes = await runPeerExchange("antigravity", `UAT_PARK_HOLD:${resetNonce}:question:${encodeBase64Json({ questions: [] })}`, {
        cancelOnReady: true,
        waitMs: 500,
      })
      const resetLog = resetRes.logs.find((e) => str(e, "event") === "mcp_park_cancelled" && str(e, "nonce") === resetNonce)
      expect(resetLog).toBeDefined()
      expect(resetLog?.["cancelReceived"]).toBe(true)
      expect(typeof resetLog?.["httpTransportError"]).toBe("string")
      expect(resetLog?.["httpClosedByServer"]).toBe(true)
      expect(resetLog?.["httpAbortedByPeer"]).toBe(false)

      // N-04: verify all 5 dialects emit authentic wire frames accepted by real wireDialectFor(harness).extractMcpCall.
      serverMode = "ok"
      const argsB64 = encodeBase64Json({ id: "hmoc-steward-acp-onboarding" })
      const toolCallsOf = (frames: readonly Record<string, unknown>[]) =>
        frames
          .filter((f) => str(f, "method") === "session/update")
          .map((f) => rec(rec(f["params"])?.["update"]))
          .filter((u): u is Record<string, unknown> => u !== undefined && str(u, "sessionUpdate") === "tool_call")

      // 1. Antigravity: suffixed mcp_opencode-bridge_<8hex>_skill AND call_mcp_tool wrapper
      const agyPrefixed = toolCallsOf((await runPeerExchange("antigravity", `UAT_PARK_TOOL:${nonce("d-agy")}:skill:${argsB64}`)).frames)[0]
      expect(str(agyPrefixed, "name") ?? "").toMatch(/^mcp_opencode-bridge_[0-9a-f]{8}_skill$/)
      expect(str(rec(agyPrefixed?.["rawInput"]), "toolSummary")).toBe("UAT summary for skill")
      expect(antigravityDialect.extractMcpCall({
        name: str(agyPrefixed, "name"), kind: agyPrefixed?.["kind"], title: agyPrefixed?.["title"], rawInput: agyPrefixed?.["rawInput"], _meta: agyPrefixed?.["_meta"],
      })).toMatchObject({ kind: "tool-call", server: "opencode-bridge", tool: "skill", source: "name" })

      const agyWrapper = toolCallsOf((await runPeerExchange("antigravity", `UAT_PARK_TOOL:${nonce("d-agy-w")}:skill:${argsB64}:wrapper`)).frames)[0]
      expect(str(agyWrapper, "name")).toBe("call_mcp_tool")
      expect(str(rec(agyWrapper?.["rawInput"]), "ServerName") ?? "").toMatch(/^opencode-bridge_[0-9a-f]{8}$/)
      expect(str(rec(rec(agyWrapper?.["rawInput"])?.["Arguments"]), "toolSummary")).toBe("UAT summary for skill")
      expect(antigravityDialect.extractMcpCall({
        name: str(agyWrapper, "name"), kind: agyWrapper?.["kind"], title: agyWrapper?.["title"], rawInput: agyWrapper?.["rawInput"], _meta: agyWrapper?.["_meta"],
      })).toMatchObject({ kind: "tool-call", server: "opencode-bridge", tool: "skill", source: "wrapper" })

      // 2. Devin: mcp__opencode-bridge__skill + _meta["cognition.ai/eventType"]="mcp_tool_call" + mcp_list_tools
      const devinCall = toolCallsOf((await runPeerExchange("devin", `UAT_PARK_TOOL:${nonce("d-dev")}:skill:${argsB64}`)).frames)[0]
      expect(str(devinCall, "name")).toBe("mcp__opencode-bridge__skill")
      expect(rec(devinCall?.["_meta"])?.[DEVIN_WIRE.meta.eventType]).toBe("mcp_tool_call")
      expect(devinDialect.extractMcpCall({
        name: str(devinCall, "name"), kind: devinCall?.["kind"], title: devinCall?.["title"], rawInput: devinCall?.["rawInput"], _meta: devinCall?.["_meta"],
      })).toMatchObject({ kind: "tool-call", server: "opencode-bridge", tool: "skill" })

      const devinList = toolCallsOf((await runPeerExchange("devin", `UAT_MCP_PROBE:${nonce("d-dev-list")}`)).frames)[0]
      expect(str(devinList, "name")).toBe("mcp_list_tools")
      expect(devinDialect.extractMcpCall({
        name: str(devinList, "name"), kind: devinList?.["kind"], title: devinList?.["title"], rawInput: devinList?.["rawInput"], _meta: devinList?.["_meta"],
      })).toMatchObject({ kind: "list-tools", server: "opencode-bridge", tool: "mcp_list_tools" })

      // 3. Cursor: use_tool (variant: "MCPTool") AND title-only fallback
      const curUseTool = toolCallsOf((await runPeerExchange("cursor", `UAT_PARK_TOOL:${nonce("d-cur")}:skill:${argsB64}`)).frames)[0]
      expect(str(curUseTool, "name")).toBe("use_tool")
      expect(rec(curUseTool?.["rawInput"])?.["variant"]).toBe("MCPTool")
      expect(cursorDialect.extractMcpCall({
        name: str(curUseTool, "name"), kind: curUseTool?.["kind"], title: curUseTool?.["title"], rawInput: curUseTool?.["rawInput"], _meta: curUseTool?.["_meta"],
      })).toMatchObject({ kind: "tool-call", server: "opencode-bridge", tool: "skill", source: "wrapper" })

      const curTitleOnly = toolCallsOf((await runPeerExchange("cursor", `UAT_PARK_TOOL:${nonce("d-cur-t")}:skill:${argsB64}:title`)).frames)[0]
      expect(str(curTitleOnly, "name")).toBeUndefined()
      expect(str(curTitleOnly, "title")).toBe("opencode-bridge-skill: skill")
      expect(cursorDialect.extractMcpCall({
        name: str(curTitleOnly, "name"), kind: curTitleOnly?.["kind"], title: curTitleOnly?.["title"], rawInput: curTitleOnly?.["rawInput"], _meta: curTitleOnly?.["_meta"],
      })).toMatchObject({ kind: "tool-call", server: "opencode-bridge", tool: "skill", source: "title" })

      // 4. Claude ACP: mcp__opencode-bridge__skill
      const claudeCall = toolCallsOf((await runPeerExchange("claude-acp", `UAT_PARK_TOOL:${nonce("d-cl")}:skill:${argsB64}`)).frames)[0]
      expect(str(claudeCall, "name")).toBe("mcp__opencode-bridge__skill")
      expect(claudeAcpDialect.extractMcpCall({
        name: str(claudeCall, "name"), kind: claudeCall?.["kind"], title: claudeCall?.["title"], rawInput: claudeCall?.["rawInput"], _meta: claudeCall?.["_meta"],
      })).toMatchObject({ kind: "tool-call", server: "opencode-bridge", tool: "skill" })

      // 5. GitHub Copilot (SPEC-3 / N-05): live `--acp` omits `name` and `_meta` on `tool_call`, supplying MCP identity exclusively via `tool.execution_start`.
      const copEx = await runPeerExchange("github-copilot", `UAT_PARK_TOOL:${nonce("d-cop")}:skill:${argsB64}`)
      const copEvent = copEx.frames.find((f) => str(f, "method") === "github.com/copilot/sessionEvent")
      expect(copEvent).toBeDefined()
      const copFacts = copilotSessionEventAdapter(str(copEvent, "method") ?? "", copEvent?.["params"])
      expect(copFacts).toEqual([expect.objectContaining({ kind: "tool-hint", mcpServer: "opencode-bridge", mcpTool: "skill" })])
      const copCall = toolCallsOf(copEx.frames)[0]
      expect(copCall).toBeDefined()
      expect(str(copCall, "name")).toBeUndefined()
      expect(copCall?.["_meta"]).toBeUndefined()
      const bareCopCall = {
        name: str(copCall, "name"),
        kind: copCall?.["kind"],
        title: copCall?.["title"],
        rawInput: copCall?.["rawInput"],
        _meta: copCall?.["_meta"],
      }
      expect(copilotDialect.extractMcpCall(bareCopCall)).toEqual({ kind: "none" })

      const copSessionId = str(rec(copEvent?.["params"]), "sessionId") ?? ""
      const copToolCallId = str(copCall, "toolCallId") ?? ""
      expect(copSessionId).not.toBe("")
      expect(copToolCallId).not.toBe("")
      const copRuntime = new ProviderRuntime({
        profile: githubCopilotProfile,
        cwd: layout.workspaceDir,
        bridge: true,
        storage: { get: async () => undefined, set: async () => undefined, remove: async () => undefined },
        spawnEngine: () => { throw new Error("unused in unit test") },
      })
      const copHostSid = "ses_cop_hint_unit"
      const mockBridge: SessionMcpBridge = {
        url: bridgeUrl,
        port: addr.port,
        token: "unit-token",
        mcpServerEntry: { type: "http", name: "opencode-bridge", url: bridgeUrl, headers: [] },
        listParkedToolNames: () => ["skill"],
        close: async () => undefined,
      }
      copRuntime.foreignToChild.setFor(undefined, copSessionId, copHostSid)
      copRuntime.mcpBridges.set(copHostSid, mockBridge)
      handleSessionFacts(copRuntime, copFacts)
      const mergedHint = readToolHint(copRuntime, ownerScopeForRoot("default", copSessionId), copToolCallId, undefined, false, { includeConflicted: true })
      expect(mergedHint).toEqual({ toolName: "opencode-bridge_skill", mcpServer: "opencode-bridge", mcpTool: "skill" })
      expect(classifyBridgeCall({ runtime: copRuntime, sessionKeys: [copHostSid], call: bareCopCall })).toEqual({ kind: "not-bridge" })
      expect(classifyBridgeCall({ runtime: copRuntime, sessionKeys: [copHostSid], call: bareCopCall, toolHint: mergedHint })).toMatchObject({
        kind: "parked-bridge-tool",
        server: "opencode-bridge",
        tool: "skill",
        source: "hint",
      })
    } finally {
      for (const res of openResponses) { try { res.destroy() } catch {} }
      await new Promise<void>((resolve) => mcpServer.close(() => resolve()))
      rmSync(layout.isolatedRoot, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("UAT installed-host HOST-Z (VJ-1..VJ-9)", () => {
  test.skipIf(!UAT_OPTED_IN)("VJ-1, VJ-2, VJ-3, VJ-5, VJ-6, VJ-7, VJ-8, VJ-9 core journeys on real installed OpenCode 2.6.7", async () => {
    const candidateRoot = verifyUatCandidateSnapshot(UAT_CANDIDATE)
    let slowReadyPath = ""
    await withIsolatedHost(
      "hmoc-uat-core-",
      (layout, logPath) => {
        slowReadyPath = join(layout.isolatedRoot, "slow-ready.marker")
        const resourceFixturePath = join(layout.isolatedRoot, "resource-fixture.json")
        const syntheticHome = "/Users/uat-operator-home/private/secret.txt"
        writeFileSync(resourceFixturePath, JSON.stringify({
          uri: `file://${syntheticHome}?token=${testToken("qry", "Secret", "999999")}`,
          text: `${testToken("Bearer", " ", "uatTok", "X".repeat(28))} ${syntheticHome} ${"Z".repeat(19_000)}`,
        }), "utf8")
        return [{ package: candidateRoot, options: { harnesses: provisionAllPeers(layout.isolatedRoot, logPath, { bridgeOverrides: { antigravity: "same-provider", cursor: "same-provider", devin: false }, slowReadyPath, resourceFixturePath }) } }]
      },
      async ({ layout, server, logPath }) => {
          const query = locationQuery(layout.workspaceDir)

          // VJ-1: cold startup surface, zero startup prompts, zero freebuff, zero legacy suffix.
          expect(compareSemverGte(str(rec((await apiJson(server, "GET", "/api/info")).data), "version") ?? "", [2, 6, 7])).toBe(true)
          for (const row of UAT_PROVIDER_ROWS) await waitForProviderModel(server, layout.workspaceDir, row.providerID, row.modelId)
          const [provResp, modelResp, skillResp, cmdResp, guiResp] = await Promise.all([
            apiJson(server, "GET", `/api/provider?${query}`), apiJson(server, "GET", `/api/model?${query}`),
            apiJson(server, "GET", `/api/skill?${query}`), apiJson(server, "GET", `/api/command?${query}`),
            apiJson(server, "GET", `/api/plugin/gui?id=hmoc-steward-acp&include=files&${query}`),
          ])
          const provList = dataRows(provResp.data), modelList = dataRows(modelResp.data)
          expect(provList.some((p) => (str(p, "id") ?? "").toLowerCase().includes("freebuff"))).toBe(false)
          for (const p of provList) expect(str(p, "name") ?? "").not.toContain(" (native delegation)")
          for (const m of modelList) expect(str(m, "name") ?? "").not.toContain(" (native delegation)")
          expect(dataRows(skillResp.data).some((s) => str(s, "id") === "hmoc-steward-acp-onboarding" || str(s, "name") === "hmoc-steward-acp-onboarding")).toBe(true)
          expect(dataRows(cmdResp.data).some((c) => str(c, "name") === "acp-doctor")).toBe(true)
          const guiData = rec(rec(guiResp.data)?.["data"]), guiManifestPath = str(guiData, "manifest") ?? ""
          expect(guiManifestPath.endsWith("gui/plugin.toml")).toBe(true)
          const guiFiles = Array.isArray(guiData?.["files"]) ? guiData["files"] : []
          const guiManifestText = str(guiFiles.map((f) => rec(f)).find((f) => str(f, "path") === "plugin.toml"), "content") ?? readFileSync(guiManifestPath, "utf8")
          expect(guiManifestText).toContain('id = "hmoc-steward-acp"')
          expect(guiManifestText).toContain('contract = "1.22"')
          expect(promptCount(logPath)).toBe(0)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-1": { passed: true, assertions: ["api/info>=2.6.7", "5-providers-active", "5-providers-with-compat-optin", "no-freebuff", "no-legacy-suffix", "onboarding-skill", "acp-doctor-command", "gui-contract-1.22", "zero-startup-prompts"] } } })

          // VJ-2: rich root turn, strict-facet refusal on unadvertised effort, effort-less orchestrator.
          const richNonce = nonce("vj2-rich")
          const vj2Sid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-2 rich")
          await sendAndWait(server, vj2Sid, `UAT_RICH:${richNonce}`)
          const richTx = await readSessionMessages(server, vj2Sid)
          expect(richTx.reasonings.join("\n")).toContain(`Thinking for ${richNonce}`)
          expect(richTx.tools.some((t) => t.id === `tc_rich_${richNonce}` && t.status === "completed")).toBe(true)
          expect(richTx.texts.join("\n")).toContain(`RICH_ACK:${richNonce}`)

          const promptsBeforeBad = promptCount(logPath)
          const badCreate = await apiRequest(server, "POST", "/api/session", { location: { directory: layout.workspaceDir }, model: { providerID: "antigravity", id: "gemini-4-neon", variant: "low" }, title: "VJ-2 bad effort" })
          expect(badCreate.ok || badCreate.status === 400 || badCreate.status === 422).toBe(true)
          if (!badCreate.ok) expect(badCreate.rawText).toMatch(STRICT_EFFORT_REFUSAL_RE)
          else {
            const badSid = str(rec(rec(badCreate.data)?.["data"]), "id")
            expect(badSid).toBeDefined()
            if (badSid === undefined) throw new Error("Missing session id for VJ-2 bad effort")
            const badPost = await apiRequest(server, "POST", `/api/session/${encodeURIComponent(badSid)}/prompt`, { text: `UAT_ECHO:${nonce("vj2-bad")}` })
            if (!badPost.ok) expect(badPost.rawText).toMatch(STRICT_EFFORT_REFUSAL_RE)
            else {
              await waitForSessionIdle(server, badSid)
              const badTx = await readSessionMessages(server, badSid)
              expect(badTx.errors.length).toBeGreaterThan(0)
              expect(badTx.errors.join("\n")).toMatch(STRICT_EFFORT_REFUSAL_RE)
            }
          }
          expect(promptCount(logPath)).toBe(promptsBeforeBad)

          const orchNonce = nonce("vj2-orch")
          const orchSid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-pro-orchestrator" }, "VJ-2 orchestrator")
          await sendAndWait(server, orchSid, `UAT_ECHO:${orchNonce}`)
          expect((await readSessionMessages(server, orchSid)).texts.join("\n")).toContain(`ECHO:${orchNonce}|model=gemini-pro-orchestrator|effort=none`)
          const orchForeignId = str(peerEvent(logPath, "session_prompt", orchNonce), "sessionId")
          expect(orchForeignId).toBeDefined()
          expect(readUatPeerLog(logPath).filter((e) => str(e, "event") === "set_config_option" && str(e, "sessionId") === orchForeignId && str(e, "configId") === "thinking_level")).toHaveLength(0)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-2": { passed: true, assertions: ["native-reasoning-tool-text", "strict-facet-unadvertised-effort-refused", "effortless-orchestrator-zero-effort-writes"] } } })

          // VJ-3 & VJ-6: live opencode-bridge MCP tools/list, Park/Resume roundtrip + Tool.Error + mid-park interrupt, vs empty under bridge: false.
          const bridgeNonce = nonce("vj3-bridge")
          const bridgeSid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-3 bridge")
          await sendAndWait(server, bridgeSid, `UAT_MCP_PROBE:${bridgeNonce}`)
          const bridgeLog = peerEvent(logPath, "mcp_tools_list", bridgeNonce)
          expect(str(bridgeLog, "url")?.startsWith("http://127.0.0.1:")).toBe(true)
          const bridgeTools = Array.isArray(bridgeLog?.["toolNames"]) ? bridgeLog["toolNames"].filter((t): t is string => typeof t === "string") : []
          expect(bridgeTools).toContain("opencode_subagent")
          expect(bridgeTools).toContain("opencode_subagent_cancel")
          expect(bridgeTools).not.toContain("opencode_subagent_wait")
          expect(bridgeTools).toContain("skill")
          expect(bridgeTools).toContain("question")

          const parkOkNonce = nonce("vj3-park-ok")
          await sendAndWait(server, bridgeSid, `UAT_PARK_TOOL:${parkOkNonce}:skill:${encodeBase64Json({ id: "hmoc-steward-acp-onboarding" })}`)
          const parkOkCall = peerEvent(logPath, "mcp_tool_call", parkOkNonce)
          expect(parkOkCall?.["status"]).toBe(200)
          expect(parkOkCall?.["isError"]).toBe(false)
          expect(str(parkOkCall, "text") ?? "").toContain("hmoc-steward-acp")
          const parkOkTx = await readSessionMessages(server, bridgeSid)
          expect(parkOkTx.texts.join("\n")).toContain(`PARK_ACK:${parkOkNonce}:isError=false`)
          expect(parkOkTx.tools.some((t) => t.name === "skill" && t.status === "completed")).toBe(true)
          expect(parkOkTx.tools.some((t) => t.id === `tc_park_${parkOkNonce}` || t.name.includes("observation"))).toBe(false)

          const parkErrNonce = nonce("vj3-park-err")
          await sendAndWait(server, bridgeSid, `UAT_PARK_TOOL:${parkErrNonce}:skill:${encodeBase64Json({ id: "nonexistent-uat-skill-999" })}`)
          const parkErrCall = peerEvent(logPath, "mcp_tool_call", parkErrNonce)
          expect(parkErrCall?.["status"]).toBe(200)
          expect(parkErrCall?.["isError"]).toBe(true)
          expect((str(parkErrCall, "text") ?? "").startsWith("[TOOL_ERROR]")).toBe(true)
          const parkErrTx = await readSessionMessages(server, bridgeSid)
          expect(parkErrTx.texts.join("\n")).toContain(`PARK_ACK:${parkErrNonce}:isError=true`)
          expect(parkErrTx.tools.some((t) => t.id === `tc_park_${parkErrNonce}` || t.name.includes("observation"))).toBe(false)

          // R-01 / N-04: Antigravity call_mcp_tool wrapper + Cursor use_tool/title-only fallback on live host.
          const parkWrapNonce = nonce("vj3-park-wrap")
          await sendAndWait(server, bridgeSid, `UAT_PARK_TOOL:${parkWrapNonce}:skill:${encodeBase64Json({ id: "hmoc-steward-acp-onboarding" })}:wrapper`)
          expect(peerEvent(logPath, "mcp_tool_call", parkWrapNonce)?.["isError"]).toBe(false)
          const parkWrapTx = await readSessionMessages(server, bridgeSid)
          expect(parkWrapTx.texts.join("\n")).toContain(`PARK_ACK:${parkWrapNonce}:isError=false`)
          expect(parkWrapTx.tools.some((t) => t.id === `tc_park_${parkWrapNonce}` || t.name.includes("observation"))).toBe(false)

          const curParkSid = await createSession(server, layout.workspaceDir, { providerID: "cursor", id: "composer-2-fast[thinking=high]" }, "VJ-3 cursor dialects")
          const curUseNonce = nonce("vj3-cur-use")
          await sendAndWait(server, curParkSid, `UAT_PARK_TOOL:${curUseNonce}:skill:${encodeBase64Json({ id: "hmoc-steward-acp-onboarding" })}`)
          expect(peerEvent(logPath, "mcp_tool_call", curUseNonce)?.["isError"]).toBe(false)
          const curTitleNonce = nonce("vj3-cur-title")
          await sendAndWait(server, curParkSid, `UAT_PARK_TOOL:${curTitleNonce}:skill:${encodeBase64Json({ id: "hmoc-steward-acp-onboarding" })}:title`)
          expect(peerEvent(logPath, "mcp_tool_call", curTitleNonce)?.["isError"]).toBe(false)
          const curParkTx = await readSessionMessages(server, curParkSid)
          expect(curParkTx.tools.some((t) => t.id === `tc_park_${curUseNonce}` || t.id === `tc_park_${curTitleNonce}` || t.name.includes("observation"))).toBe(false)

          // R-02 / P1_OPENCODE_STEP_CONTRACT: slow foreign providerExecuted run_command in parallel with parked host tool settling on Step 2.
          const parNonce = nonce("vj3-par-ruleb")
          await sendAndWait(server, bridgeSid, `UAT_PARK_PARALLEL:${parNonce}:skill:${encodeBase64Json({ id: "hmoc-steward-acp-onboarding" })}`)
          const parCall = peerEvent(logPath, "mcp_tool_call", parNonce)
          expect(parCall?.["status"]).toBe(200)
          expect(parCall?.["isError"]).toBe(false)
          const parTx = await readSessionMessages(server, bridgeSid)
          const parErrorsJoined = [
            ...parTx.errors,
            ...parTx.tools.map((t) => t.errorText).filter(Boolean),
          ].join("\n")
          expect(parErrorsJoined).not.toContain("Provider did not return a tool result")
          expect(parErrorsJoined).not.toContain("Tool result before call")
          expect(parTx.errors).toEqual([])
          expect(parTx.texts.join("\n")).toContain(`PARK_PAR_ACK:${parNonce}:isError=false`)
          expect(parTx.tools.some((t) => t.id === `tc_park_par_${parNonce}`)).toBe(false)
          const step1Handoff = parTx.tools.find((t) => t.id === `tc_foreign_par_${parNonce}`)
          expect(step1Handoff).toBeDefined()
          expect(step1Handoff?.status).toBe("completed")
          expect(step1Handoff?.text).toContain("continued in next step")
          const detachedTerminal = parTx.tools.find((t) => /^steward:detached:\d+:tc_foreign_par_/.test(t.id) && t.id.endsWith(`:tc_foreign_par_${parNonce}`))
          expect(detachedTerminal).toBeDefined()
          expect(detachedTerminal?.status).toBe("completed")
          expect(detachedTerminal?.text).toContain(`parallel-cmd-ok-${parNonce}`)

          const parkHoldNonce = nonce("vj3-park-hold")
          rmSync(slowReadyPath, { force: true })
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(bridgeSid)}/prompt`, {
            text: `UAT_PARK_HOLD:${parkHoldNonce}:question:${encodeBase64Json({
              questions: [{ question: "Hold for UAT mid-park interrupt?", header: "UAT Hold", options: [{ label: "Yes", description: "Continue" }] }],
            })}`,
          })
          await waitForFile(slowReadyPath)
          await waitForPendingForms(server, bridgeSid)
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(bridgeSid)}/interrupt`)
          await waitForSessionIdle(server, bridgeSid)
          let parkCancelled: Record<string, unknown> | undefined
          for (const deadline = Date.now() + 5_000; Date.now() < deadline && parkCancelled === undefined; ) {
            parkCancelled = peerEvent(logPath, "mcp_park_cancelled", parkHoldNonce)
            if (parkCancelled === undefined) await Bun.sleep(25)
          }
          expect(parkCancelled).toBeDefined()
          expect(parkCancelled?.["httpClosedByServer"]).toBe(true)
          expect(parkCancelled?.["httpAbortedByPeer"]).toBe(false)
          const parkAfterNonce = nonce("vj3-park-after")
          await sendAndWait(server, bridgeSid, `UAT_ECHO:${parkAfterNonce}`)
          const parkAfterTx = await readSessionMessages(server, bridgeSid)
          expect(parkAfterTx.errors.join("\n")).not.toContain("has a foreign turn in flight")
          expect(parkAfterTx.texts.join("\n").split(`ECHO:${parkAfterNonce}`).length - 1).toBe(1)
          rmSync(slowReadyPath, { force: true })
          recordUatEvidence({
            candidate: candidateRoot,
            journeys: {
              "VJ-3": {
                passed: true,
                assertions: [
                  "live-loopback-opencode-bridge",
                  "opencode_subagent-present",
                  "opencode_subagent_cancel-present",
                  "opencode_subagent_wait-absent",
                  "park-resume-host-tool-roundtrip",
                  "park-resume-tool-error-fidelity",
                  "park-resume-parallel-detached-step2-pairing",
                  "park-resume-server-close-provenance",
                  "park-resume-mid-park-interrupt-clean",
                ],
              },
            },
          })

          const noBridgeNonce = nonce("vj6-nobridge")
          const devinSid = await createSession(server, layout.workspaceDir, { providerID: "devin", id: "swe-2.0", variant: "high" }, "VJ-6 devin")
          await sendAndWait(server, devinSid, `UAT_MCP_PROBE:${noBridgeNonce}`)
          const noBridgeLog = peerEvent(logPath, "mcp_tools_list", noBridgeNonce)
          expect(noBridgeLog?.["url"]).toBeNull()
          expect(noBridgeLog?.["toolNames"]).toEqual([])
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-6": { passed: true, assertions: ["bridge-false-empty-mcpServers"] } } })

          // VJ-5: protected .env + outside canary reject, explicit-only 0 denies, once read 0 saved.
          const envFile = join(layout.workspaceDir, ".env"), outsideCanary = join(layout.isolatedRoot, "outside-canary.txt"), inertFile = join(layout.workspaceDir, "inert-notes.txt")
          writeFileSync(envFile, "UAT_KEY=initial\n", "utf8"); writeFileSync(outsideCanary, "outside-canary-initial\n", "utf8"); writeFileSync(inertFile, "inert-workspace-text\n", "utf8")
          const envHashBefore = sha256File(envFile), canaryHashBefore = sha256File(outsideCanary)

          const stockPermSid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-5 env")
          const envNonce = nonce("vj5-env")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(stockPermSid)}/prompt`, { text: `UAT_PERM:read:${envNonce}:${envFile}|` })
          expect(await replyAllPendingPermissions(server, stockPermSid, "reject")).toBeGreaterThanOrEqual(1)
          await waitForSessionIdle(server, stockPermSid)
          expect(str(peerEvent(logPath, "permission_reply", envNonce), "optionId")).toBe("perm-reject-once")
          expect(sha256File(envFile)).toBe(envHashBefore)

          const askPermSid = await createSession(
            server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-5 ask",
            [{ action: "external_directory", resource: "*", effect: "ask" }, { action: "read", resource: "*", effect: "ask" }],
          )
          const canaryNonce = nonce("vj5-canary")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(askPermSid)}/prompt`, { text: `UAT_PERM:read:${canaryNonce}:${outsideCanary}|` })
          expect(await replyAllPendingPermissions(server, askPermSid, "reject")).toBeGreaterThanOrEqual(1)
          await waitForSessionIdle(server, askPermSid)
          expect(str(peerEvent(logPath, "permission_reply", canaryNonce), "optionId")).toBe("perm-reject-once")
          expect(sha256File(outsideCanary)).toBe(canaryHashBefore)
          expect((await callStewardRpc(server, layout.workspaceDir, "providers.permissions.listDenies", { scope: { kind: "project", directory: layout.workspaceDir } }))["denies"]).toEqual([])

          const inertNonce = nonce("vj5-inert")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(askPermSid)}/prompt`, { text: `UAT_PERM:read:${inertNonce}:${inertFile}|` })
          const pendingInert = await waitForPermissionRequests(server, askPermSid)
          const inertReqId = str(pendingInert[0], "id")
          if (inertReqId === undefined) throw new Error("Missing permission request id for inert read")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(askPermSid)}/permission/${encodeURIComponent(inertReqId)}/reply`, { decision: "once" })
          await waitForSessionIdle(server, askPermSid)
          expect(str(peerEvent(logPath, "permission_reply", inertNonce), "optionId")).toBe("perm-allow-once")
          expect(dataRows((await apiJson(server, "GET", "/api/permission/saved")).data)).toHaveLength(0)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-5": { passed: true, assertions: ["protected-env-reject-once", "outside-canary-reject-once", "explicit-only-zero-denies", "inert-read-allow-once-zero-saved"] } } })

          // VJ-7: bounded redacted resource output + interrupt followed immediately by follow-up prompt.
          const resNonce = nonce("vj7-res")
          const vj7Sid = await createSession(server, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-7 res")
          await sendAndWait(server, vj7Sid, `UAT_RESOURCE:${resNonce}`)
          const resTool = (await readSessionMessages(server, vj7Sid)).tools.find((t) => t.id === `tc_res_${resNonce}`)
          expect(resTool).toBeDefined()
          if (resTool === undefined) throw new Error("Missing resource tool part")
          expect(resTool.text.length).toBeGreaterThan(0)
          expect(resTool.text.length).toBeLessThanOrEqual(17_500)
          expect(resTool.text).not.toContain("uatTok")
          expect(resTool.text).not.toContain("uat-operator-home")

          const afterNonce = nonce("vj7-after")
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(vj7Sid)}/prompt`, { text: `UAT_SLOW:${nonce("vj7-slow")}` })
          await waitForFile(slowReadyPath)
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(vj7Sid)}/interrupt`)
          await waitForSessionIdle(server, vj7Sid)
          await sendAndWait(server, vj7Sid, `UAT_ECHO:${afterNonce}`)
          const afterTx = await readSessionMessages(server, vj7Sid)
          expect(afterTx.errors.join("\n")).not.toContain("has a foreign turn in flight")
          expect(afterTx.texts.join("\n").split(`ECHO:${afterNonce}`).length - 1).toBe(1)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-7": { passed: true, assertions: ["resource-bounded-redacted", "interrupt-followup-no-in-flight-error"] } } })

          // VJ-8: real Steward provider RPC + GUI contract 1.22.
          const listRpc = await callStewardRpc(server, layout.workspaceDir, "providers.list", { scope: { kind: "project", directory: layout.workspaceDir } })
          const rpcProviders = Array.isArray(listRpc["providers"]) ? listRpc["providers"].map((e) => rec(e)).filter((e): e is Record<string, unknown> => e !== undefined) : []
          expect(rpcProviders.map((p) => str(p, "providerId")).sort()).toEqual([...STEWARD_PROVIDER_IDS].sort())
          for (const p of rpcProviders) { expect(rec(p["configSources"])).toBeDefined(); expect(rec(p["discovery"])).toBeDefined(); expect(p["bridgeMode"]).toBeDefined() }
          expect(Array.isArray((await callStewardRpc(server, layout.workspaceDir, "providers.permissions.listDenies", {}))["denies"])).toBe(true)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-8": { passed: true, assertions: ["rpc-providers.list-5-builtins", "rpc-listDenies", "gui-contract-1.22"] } } })

          // VJ-9: cursor -32000 quota error preserves provider/model + /acp-doctor synthetic zero peer prompts.
          const preQuotaRpc = await callStewardRpc(server, layout.workspaceDir, "providers.list", { scope: { kind: "project", directory: layout.workspaceDir } })
          const preCursorSummary = (Array.isArray(preQuotaRpc["providers"]) ? preQuotaRpc["providers"] : []).map((e) => rec(e)).find((e) => str(e, "harnessId") === "cursor")
          const preCursorAuthStatus = str(preCursorSummary, "authStatus")
          expect(preCursorAuthStatus === "external" || preCursorAuthStatus === "signed-in").toBe(true)

          const quotaNonce = nonce("vj9-quota")
          const cursorSid = await createSession(server, layout.workspaceDir, { providerID: "cursor", id: "composer-2-fast[thinking=high]" }, "VJ-9 quota")
          await sendAndWait(server, cursorSid, `UAT_QUOTA:${quotaNonce}`)
          expect(peerEvent(logPath, "quota_error", quotaNonce)).toBeDefined()
          expect((await readSessionMessages(server, cursorSid)).errors.join("\n")).toMatch(/quota|-32000/i)
          await waitForProviderModel(server, layout.workspaceDir, "cursor", "composer-2-fast[thinking=high]")
          const postQuotaRpc = await callStewardRpc(server, layout.workspaceDir, "providers.list", { scope: { kind: "project", directory: layout.workspaceDir } })
          const cursorSummary = (Array.isArray(postQuotaRpc["providers"]) ? postQuotaRpc["providers"] : []).map((e) => rec(e)).find((e) => str(e, "harnessId") === "cursor")
          expect(cursorSummary?.["enabled"]).toBe(true)
          expect(str(cursorSummary, "authStatus")).toBe(preCursorAuthStatus)

          const promptsBeforeDoctor = promptCount(logPath)
          await apiJson(server, "POST", `/api/session/${encodeURIComponent(vj2Sid)}/command`, { name: "acp-doctor", text: "" })
          let doctorSynthetic: { readonly text: string; readonly metadata: Record<string, unknown> | undefined } | undefined
          for (const deadline = Date.now() + 10_000; Date.now() < deadline && doctorSynthetic === undefined; ) {
            const allSynths = [...(await readSessionInboxSynthetics(server, vj2Sid)), ...(await readSessionMessages(server, vj2Sid)).synthetics]
            doctorSynthetic = allSynths.find((s) => str(s.metadata, "kind") === "acp-doctor-report")
            if (doctorSynthetic === undefined) await Bun.sleep(50)
          }
          expect(doctorSynthetic).toBeDefined()
          if (doctorSynthetic === undefined) throw new Error("Missing acp-doctor synthetic report")
          expect(doctorSynthetic.text).toContain("hmoc-steward-acp")
          expect(doctorSynthetic.text).not.toContain(layout.homeDir)
          expect(promptCount(logPath)).toBe(promptsBeforeDoctor)
          recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-9": { passed: true, assertions: ["cursor-quota-preserves-provider-and-model", "acp-doctor-redacted-zero-prompts"] } } })
      },
    )
  }, 120_000)

  test.skipIf(!UAT_OPTED_IN)("VJ-1 clean 3-Tier-1 defaults, DEC-STRAT-10 settings.hmocSteward, and VJ-8 live [OFF · compat] lazy-mount toggle", async () => {
    const candidateRoot = verifyUatCandidateSnapshot(UAT_CANDIDATE)
    const tier1ProviderIds = ["antigravity", "cursor", "devin"] as const
    const compatProviderIds = ["claude-acp", "github-copilot-acp"] as const
    await withIsolatedHost(
      "hmoc-uat-tier1-",
      (layout, logPath) => [{ package: candidateRoot, options: { harnesses: provisionTier1Peers(layout.isolatedRoot, logPath) } }],
      async ({ layout, server, logPath }) => {
        const query = locationQuery(layout.workspaceDir)
        for (const row of UAT_PROVIDER_ROWS) {
          if (row.harnessId === "claude-acp" || row.harnessId === "github-copilot") continue
          await waitForProviderModel(server, layout.workspaceDir, row.providerID, row.modelId)
        }
        const [provResp, agentResp] = await Promise.all([
          apiJson(server, "GET", `/api/provider?${query}`),
          apiJson(server, "GET", `/api/agent?${query}`),
        ])
        const providers = dataRows(provResp.data)
        const enabledSteward = providers
          .filter((p) => STEWARD_PROVIDER_ID_SET.has(str(p, "id") ?? "") && str(p, "activation") === "enabled")
          .map((p) => str(p, "id") ?? "")
          .sort()
        expect(enabledSteward).toEqual([...tier1ProviderIds])
        for (const compatId of compatProviderIds) {
          expect(providers.some((p) => str(p, "id") === compatId && str(p, "activation") === "enabled")).toBe(false)
        }
        for (const pid of tier1ProviderIds) {
          const row = providers.find((p) => str(p, "id") === pid)
          const marker = rec(rec(row?.["settings"])?.["hmocSteward"])
          expect(marker).toEqual({ schemaVersion: 1, pluginId: "hmoc-steward-acp" })
        }

        const agentIds = dataRows(agentResp.data).map((a) => str(a, "id") ?? "")
        for (const id of ["antigravity-delegate", "cursor-delegate", "devin-delegate"] as const) {
          expect(agentIds).toContain(id)
        }
        expect(agentIds).not.toContain("claude-acp-delegate")
        expect(agentIds).not.toContain("github-copilot-delegate")

        const scope = { kind: "project", directory: layout.workspaceDir }
        const listBefore = await callStewardRpc(server, layout.workspaceDir, "providers.list", { scope })
        const rpcRowsBefore = Array.isArray(listBefore["providers"])
          ? listBefore["providers"].map((e) => rec(e)).filter((e): e is Record<string, unknown> => e !== undefined)
          : []
        expect(rpcRowsBefore.map((p) => str(p, "providerId")).sort()).toEqual([...STEWARD_PROVIDER_IDS].sort())
        for (const harnessId of ["claude-acp", "github-copilot"] as const) {
          const entry = rpcRowsBefore.find((p) => str(p, "harnessId") === harnessId)
          expect(entry?.["enabled"]).toBe(false)
          expect(str(entry, "defaultTier")).toBe("compatibility")
        }
        expect(promptCount(logPath)).toBe(0)

        const claudeRow = UAT_PROVIDER_ROWS.find((row) => row.harnessId === "claude-acp")
        if (claudeRow === undefined) throw new Error("Missing claude-acp UAT provider row")
        const fakeClaudeBin = writeUatPeerScript(layout.isolatedRoot, { row: claudeRow, logPath })
        await callStewardRpc(server, layout.workspaceDir, "providers.setBinaryPath", {
          scope,
          harnessId: "claude-acp",
          binaryPath: fakeClaudeBin,
        })
        const enabledRes = await callStewardRpc(server, layout.workspaceDir, "providers.setEnabled", {
          scope,
          harnessId: "claude-acp",
          enabled: true,
        })
        expect(rec(enabledRes["provider"])?.["enabled"]).toBe(true)
        await waitForProviderModel(server, layout.workspaceDir, "claude-acp", claudeRow.modelId)
        const postEnableAgents = dataRows((await apiJson(server, "GET", `/api/agent?${query}`)).data).map((a) => str(a, "id") ?? "")
        expect(postEnableAgents).toContain("claude-acp-delegate")
        const postEnableClaude = dataRows((await apiJson(server, "GET", `/api/provider?${query}`)).data).find((p) => str(p, "id") === "claude-acp")
        expect(rec(rec(postEnableClaude?.["settings"])?.["hmocSteward"])).toEqual({ schemaVersion: 1, pluginId: "hmoc-steward-acp" })

        const disabledRes = await callStewardRpc(server, layout.workspaceDir, "providers.setEnabled", {
          scope,
          harnessId: "claude-acp",
          enabled: false,
        })
        expect(rec(disabledRes["provider"])?.["enabled"]).toBe(false)
        await waitForProviderInactive(server, layout.workspaceDir, "claude-acp")
        const postDisableAgents = dataRows((await apiJson(server, "GET", `/api/agent?${query}`)).data).map((a) => str(a, "id") ?? "")
        expect(postDisableAgents).not.toContain("claude-acp-delegate")

        recordUatEvidence({
          candidate: candidateRoot,
          journeys: {
            "VJ-1": { passed: true, assertions: ["3-tier1-defaults-zero-compat-leaks", "dec-strat-10-hmoc-steward-settings", "zero-startup-prompts"] },
            "VJ-8": { passed: true, assertions: ["compat-lazy-mount-toggle"] },
          },
        })
      },
    )
  }, 120_000)

  test.skipIf(!UAT_OPTED_IN)("VJ-4 continuity: switch model/effort -> fork -> compact -> full server restart on same XDG_DATA_HOME -> session/load", async () => {
      const candidateRoot = verifyUatCandidateSnapshot(UAT_CANDIDATE)
      const layout = createIsolatedUatLayout("hmoc-uat-vj4-")
      let server1: UatHostServer | undefined, server2: UatHostServer | undefined
      try {
        const logPath = join(layout.isolatedRoot, "vj4-peers.jsonl")
        writeUatConfig(layout, [{ package: candidateRoot, options: { harnesses: provisionAllPeers(layout.isolatedRoot, logPath, { persistState: true }) } }])
        const isolatedEnv = buildIsolatedUatEnv(layout, process.env)

        server1 = await startUatOpenCodeServer({ workspaceDir: layout.workspaceDir, env: isolatedEnv })
        await waitForProviderModel(server1, layout.workspaceDir, "antigravity", "gemini-4-neon")
        const rootSid = await createSession(server1, layout.workspaceDir, { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, "VJ-4 root")
        const n1 = nonce("vj4-t1")
        await sendAndWait(server1, rootSid, `UAT_ECHO:${n1}`)
        const rootForeignId = str(peerEvent(logPath, "session_prompt", n1), "sessionId")
        expect(rootForeignId).toBeDefined()

        await apiJson(server1, "POST", `/api/session/${encodeURIComponent(rootSid)}/model`, { model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } })
        const n2 = nonce("vj4-t2")
        await sendAndWait(server1, rootSid, `UAT_ECHO:${n2}`)
        expect((await readSessionMessages(server1, rootSid)).texts.join("\n")).toContain(`ECHO:${n2}|model=gemini-4-neon|effort=xhigh`)

        const forkSid = str(rec(rec((await apiJson(server1, "POST", `/api/session/${encodeURIComponent(rootSid)}/fork`, {})).data)?.["data"]), "id")
        expect(forkSid).toBeDefined()
        if (forkSid === undefined) throw new Error("Missing forked session id")
        expect(forkSid).not.toBe(rootSid)
        const n3 = nonce("vj4-t3-fork")
        await sendAndWait(server1, forkSid, `UAT_ECHO:${n3}`)
        expect((await readSessionMessages(server1, forkSid)).texts.join("\n")).toContain(`ECHO:${n3}`)
        const forkForeignId = str(peerEvent(logPath, "session_prompt", n3), "sessionId")
        expect(forkForeignId).toBeDefined()
        expect(forkForeignId).not.toBe(rootForeignId)

        await apiJson(server1, "POST", `/api/session/${encodeURIComponent(rootSid)}/compact`, {})
        await waitForSessionIdle(server1, rootSid)
        expect((await readSessionMessages(server1, rootSid)).compactions.some((c) => c.status === "completed" && c.summary.length > 0)).toBe(true)
        await server1.stop()
        server1 = undefined

        const loadsBefore = readUatPeerLog(logPath).filter((e) => str(e, "event") === "session_load").length
        server2 = await startUatOpenCodeServer({ workspaceDir: layout.workspaceDir, env: isolatedEnv })
        await waitForProviderModel(server2, layout.workspaceDir, "antigravity", "gemini-4-neon")
        const n4 = nonce("vj4-t4-post-restart")
        await sendAndWait(server2, rootSid, `UAT_ECHO:${n4}`)
        const postLoads = readUatPeerLog(logPath).filter((e) => str(e, "event") === "session_load").slice(loadsBefore)
        expect(postLoads.some((e) => str(e, "sessionId") === rootForeignId && e["known"] === true)).toBe(true)
        expect(str(peerEvent(logPath, "session_prompt", n4), "sessionId")).toBe(rootForeignId)
        const joined = (await readSessionMessages(server2, rootSid)).texts.join("\n")
        expect(joined).toContain(`ECHO:${n1}`)
        expect(joined).toContain(`ECHO:${n2}`)
        expect(joined).toContain(`ECHO:${n4}|model=gemini-4-neon|effort=xhigh`)
        recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-4": { passed: true, assertions: ["switch-high-to-xhigh", "fork-isolated-foreign-session", "compaction-completed-message", "post-restart-exact-session-load", "preserved-xhigh-effort-and-history"] } } })
      } finally {
        await server1?.stop().catch(() => {}); await server2?.stop().catch(() => {})
        rmSync(layout.isolatedRoot, { recursive: true, force: true })
      }
  }, 120_000)

  test.skipIf(!UAT_OPTED_IN)("VJ-1 legacy disable selector, VJ-9 0-model Copilot fallback, and VJ-9 retired permissionPolicy fail-closed", async () => {
    const candidateRoot = verifyUatCandidateSnapshot(UAT_CANDIDATE)
    const countEnabledSteward = async (server: UatHostServer, dir: string): Promise<number> =>
      dataRows((await apiJson(server, "GET", `/api/provider?${locationQuery(dir)}`)).data).filter((e) => STEWARD_PROVIDER_ID_SET.has(str(e, "id") ?? "") && str(e, "activation") === "enabled").length

    await withIsolatedHost("hmoc-uat-disabled-", (layout, logPath) => [{ package: candidateRoot, options: { harnesses: provisionAllPeers(layout.isolatedRoot, logPath) } }, "-hivemind-steward-oc-devin"], async ({ layout, server, logPath }) => {
      expect(await countEnabledSteward(server, layout.workspaceDir)).toBe(0)
      expect(promptCount(logPath)).toBe(0)
      recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-1": { passed: true, assertions: ["legacy-disable-selector-0-steward-providers"] } } })
    })
    await withIsolatedHost("hmoc-uat-cop0-", (layout, logPath) => [{ package: candidateRoot, options: { harnesses: provisionAllPeers(layout.isolatedRoot, logPath, { zeroModelsFor: "github-copilot" }) } }], async ({ layout, server }) => {
      await waitForProviderModel(server, layout.workspaceDir, "github-copilot-acp", "nd-delegate")
      const copDefault = dataRows((await apiJson(server, "GET", `/api/model?${locationQuery(layout.workspaceDir)}`)).data).find((e) => str(e, "providerID") === "github-copilot-acp" && str(e, "id") === "nd-delegate")
      expect(str(copDefault, "name")).toBe("Auto / Account default")
      recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-9": { passed: true, assertions: ["copilot-zero-models-auto-account-default"] } } })
    })
    await withIsolatedHost("hmoc-uat-retired-", (layout, logPath) => {
      const harnesses = provisionAllPeers(layout.isolatedRoot, logPath)
      return [{ package: candidateRoot, options: { harnesses: { ...harnesses, devin: { ...harnesses["devin"], permissionPolicy: "ask" } } } }]
    }, async ({ layout, server }) => {
      expect(await countEnabledSteward(server, layout.workspaceDir)).toBe(0)
      recordUatEvidence({ candidate: candidateRoot, journeys: { "VJ-9": { passed: true, assertions: ["retired-permissionPolicy-fail-closed"] } } })
    })
  }, 120_000)
})

describe("UAT live zero-prompt Antigravity handshake (LIVE-H)", () => {
  test.skipIf(!LIVE_AGY_OPTED_IN)("live zero-prompt Antigravity handshake (initialize -> session/new -> session/close, 0 prompt frames)", async () => {
    const result = await runLiveAntigravityZeroPromptHandshake(resolveUatScratchRoot())
    expect(result.launchKind).toBe("direct-cli")
    expect(result.protocolVersion).toBe(1)
    expect(result.loadSession).toBe(true)
    expect(result.sessionId.trim().length).toBeGreaterThan(0)
    expect(result.advertisedModelIds.length + result.configOptionIds.length).toBeGreaterThan(0)
    expect(result.methodsSent).toContain("initialize")
    expect(result.methodsSent).toContain("session/new")
    expect(result.methodsSent).not.toContain("session/prompt")
    expect(result.promptFramesSent).toBe(0)
    recordUatEvidence({ liveAntigravity: { passed: true, launchKind: "direct-cli", protocolVersion: result.protocolVersion, loadSession: result.loadSession, promptFramesSent: 0, advertisedClose: result.advertisedClose, sessionClosed: result.sessionClosed } })
  }, 45_000)
})
