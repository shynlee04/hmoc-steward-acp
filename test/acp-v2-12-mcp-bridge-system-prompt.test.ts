import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import plugin from "../index"
import {
  Acp,
  antigravityDialect,
  devinDialect,
  type AcpEvents,
} from "../src/acp"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { BRIDGE_FENCE } from "../src/opencode/bridge/directive"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  createNativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import type { CanonicalNewSessionRequest, CanonicalResumeSessionRequest } from "../src/protocol/canonical"
import {
  v1LoadSessionRequest,
  v1NewSessionRequest,
  v1ResumeSessionRequest,
} from "../src/protocol/v1-translator"
import { copilotDialect } from "../src/wire-dialect"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage, pluginHostDouble, setHostAppVersion } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix = "acp-v2-12-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const memoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const partErrorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    .join("\n")

const partText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const writeJsonRpcPeerScript = (dir: string, name: string, scriptBody: string): string => {
  const scriptPath = join(dir, name)
  writeFileSync(
    scriptPath,
    [
      "const lines = process.stdin;",
      "let buf = '';",
      "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
      scriptBody,
      "lines.setEncoding('utf8');",
      "lines.on('data', async (chunk) => {",
      "  buf += chunk;",
      "  for (;;) {",
      "    const nl = buf.indexOf('\\n');",
      "    if (nl < 0) break;",
      "    const raw = buf.slice(0, nl).trim();",
      "    buf = buf.slice(nl + 1);",
      "    if (!raw) continue;",
      "    await onFrame(JSON.parse(raw), send);",
      "  }",
      "});",
      "",
    ].join("\n"),
    "utf8",
  )
  return scriptPath
}

const extractHttpMcpEndpoint = (
  mcpServers: unknown,
): { readonly url: string; readonly token: string } | undefined => {
  if (!Array.isArray(mcpServers)) return undefined
  for (const raw of mcpServers) {
    if (!isRecord(raw)) continue
    if (raw["type"] !== "http" || typeof raw["url"] !== "string") continue
    const headers = raw["headers"]
    let auth: string | undefined
    if (Array.isArray(headers)) {
      for (const h of headers) {
        if (isRecord(h) && String(h["name"]).toLowerCase() === "authorization" && typeof h["value"] === "string") {
          auth = h["value"]
        }
      }
    } else if (isRecord(headers)) {
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === "authorization" && typeof v === "string") auth = v
      }
    }
    if (auth !== undefined && auth.startsWith("Bearer ")) {
      return { url: raw["url"], token: auth.slice("Bearer ".length) }
    }
  }
  return undefined
}

const postMcpJsonRpc = async (
  url: string,
  method: string,
  params: Record<string, unknown>,
  token?: string,
): Promise<{ readonly status: number; readonly body: unknown }> => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  }
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
  const text = await response.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: response.status, body }
}

interface BootedMcpHost {
  readonly host: ReturnType<typeof pluginHostDouble>
  readonly sessions: Map<string, Record<string, unknown>>
  readonly subagentCalls: Array<{
    readonly input: Record<string, unknown>
    readonly signal: AbortSignal
  }>
  readonly cleanup: () => Promise<void>
}

const bootMcpPluginHost = async (opts: {
  readonly dir: string
  readonly bin: string
  readonly storage?: ReturnType<typeof hostStorage>
  readonly harnessBridge?: boolean | "same-provider" | "same-provider-auto"
  readonly harnessId?: "devin" | "antigravity"
  readonly subagentBehavior?: (
    input: Record<string, unknown>,
    context: { readonly sessionID: string; readonly signal: AbortSignal; readonly agent?: string },
  ) => Promise<{ readonly content?: string; readonly metadata?: Record<string, unknown>; readonly output?: unknown }>
  readonly extraCrossAgents?: readonly Record<string, unknown>[]
}): Promise<BootedMcpHost> => {
  const storage = opts.storage ?? hostStorage()
  const harnessId = opts.harnessId ?? "devin"
  const host = pluginHostDouble({
    directory: opts.dir,
    storage,
    options: {
      harnesses: {
        [harnessId]: {
          bin: opts.bin,
          ...(opts.harnessBridge === undefined ? {} : { bridge: opts.harnessBridge }),
        },
      },
    },
  })
  setHostAppVersion(host.context, "2.4.5")
  const sessions = new Map<string, Record<string, unknown>>()
  Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
    const row = sessions.get(sessionID)
    if (row === undefined) throw new Error(`Session not found: ${sessionID}`)
    return row
  })
  Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
    const id = typeof input["id"] === "string" && input["id"] !== "" ? input["id"] : `ses_child_${sessions.size + 1}`
    const row = { id, parentID: input["parentID"], title: input["title"], agent: input["agent"] }
    sessions.set(id, row)
    return row
  })
  Reflect.set(host.context.agent, "list", async () => ({
    data: [
      { id: "build", mode: "primary", model: { providerID: harnessId, id: harnessId === "devin" ? "swe-2-high" : "gemini-4-carbon" } },
      { id: "reviewer", mode: "subagent", model: { providerID: "openai", id: "gpt-5" } },
      { id: "reviewer-2", mode: "subagent", model: { providerID: "anthropic", id: "claude-opus-4-6" } },
      { id: `${harnessId}-delegate`, mode: "subagent", model: { providerID: harnessId, id: harnessId === "devin" ? "swe-2-high" : "gemini-4-carbon" } },
      ...(opts.extraCrossAgents ?? []),
    ],
  }))

  const subagentCalls: BootedMcpHost["subagentCalls"] = []
  await host.context.tool.transform((editor) => {
    const existing = editor.get("subagent")
    if (existing === undefined) return
    const wrapped = {
      ...existing,
      execute: async (
        input: unknown,
        context: { readonly sessionID: string; readonly signal: AbortSignal; readonly agent?: string },
      ) => {
        const rec = isRecord(input) ? input : {}
        subagentCalls.push({ input: rec, signal: context.signal })
        if (opts.subagentBehavior !== undefined) return opts.subagentBehavior(rec, context)
        const childId = `ses_sub_${subagentCalls.length}`
        sessions.set(childId, {
          id: childId,
          parentID: context.sessionID,
          agent: typeof rec["agent"] === "string" ? rec["agent"] : "reviewer",
        })
        return {
          output: {
            sessionID: childId,
            status: rec["background"] === true ? "running" : "completed",
            output: rec["background"] === true ? `running:${childId}` : `done:${childId}`,
          },
        }
      },
    }
    Reflect.apply(editor.add, editor, [wrapped])
  })

  const rawCleanup = await plugin.setup(host.context)
  const cleanup = async (): Promise<void> => {
    if (typeof rawCleanup === "function") await rawCleanup()
  }
  cleanups.push(cleanup)
  return { host, sessions, subagentCalls, cleanup }
}

describe("ACP-V2-12: Scoped loopback MCP host-tool bridge & structured systemPrompt threading", () => {
  describe("1. Loopback HTTP MCP bridge (opencode_subagent), bearer auth & lifecycle", () => {
    test("peer receives scoped 127.0.0.1 HTTP mcpServers + Bearer token on session/new and rotated URL/token on session/load after restart", async () => {
      const dir = scratchDir("acp-v2-12-loopback-rotate-")
      const sessionLogPath = join(dir, "sessions.ndjson")
      const peer = writeJsonRpcPeerScript(
        dir,
        "mcp-peer.mjs",
        `const fs = await import('node:fs');
        const logPath = ${JSON.stringify(sessionLogPath)};
        const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false } },
              },
            });
            return;
          }
          if (msg.method === 'session/new' || msg.method === 'session/load') {
            fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
            const cfg = {
              modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits' }] },
              configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'swe-2-high', options: [{ value: 'swe-2-high', name: 'SWE-2' }] }],
            };
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: msg.method === 'session/new' ? { sessionId: 'devin-mcp-ses-1', ...cfg } : cfg,
            });
            return;
          }
          if (msg.method === 'session/prompt') {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        };`,
      )
      const bin = join(dir, "devin")
      writeFileSync(bin, `#!/usr/bin/env bun\nawait import(${JSON.stringify(peer)})\n`, { mode: 0o755 })

      const sharedStorage = hostStorage()
      const sessionID = "ses_mcp_rotate_1"
      const m1 = userMsg("turn 1")
      const stamp = simulatedNativeIds(devinProfile.provider)

      const boot1 = await bootMcpPluginHost({ dir, bin, storage: sharedStorage, harnessBridge: true })
      boot1.sessions.set(sessionID, { id: sessionID, permissions: [], model: { providerID: "devin", id: "swe-2-high" } })
      const driver1 = boot1.host.languages.get("devin")!
      const res1 = await collect(
        (
          await driver1.doStream(
            stamp.call(
              {
                prompt: [m1],
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(res1)).toBe("")
      await boot1.cleanup()

      const rows1 = readFileSync(sessionLogPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      const firstNew = rows1.find((r) => isRecord(r) && r["method"] === "session/new")
      expect(firstNew).toBeDefined()
      const ep1 = extractHttpMcpEndpoint(isRecord(firstNew) && isRecord(firstNew["params"]) ? firstNew["params"]["mcpServers"] : undefined)
      expect(ep1).toBeDefined()
      expect(ep1!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/)
      expect(ep1!.token.length).toBeGreaterThanOrEqual(32)

      // Old loopback server must be closed after cleanup (connection refused)
      await expect(postMcpJsonRpc(ep1!.url, "tools/list", {}, ep1!.token)).rejects.toThrow()

      // Cold restart / reload: session/load MUST receive fresh URL/token!
      const boot2 = await bootMcpPluginHost({ dir, bin, storage: sharedStorage, harnessBridge: true })
      boot2.sessions.set(sessionID, { id: sessionID, permissions: [], model: { providerID: "devin", id: "swe-2-high" } })
      const driver2 = boot2.host.languages.get("devin")!
      const res2 = await collect(
        (
          await driver2.doStream(
            stamp.call(
              {
                prompt: [m1, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("turn 2")],
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(res2)).toBe("")

      const rows2 = readFileSync(sessionLogPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      const secondLoad = rows2.find((r) => isRecord(r) && r["method"] === "session/load")
      expect(secondLoad).toBeDefined()
      const ep2 = extractHttpMcpEndpoint(isRecord(secondLoad) && isRecord(secondLoad["params"]) ? secondLoad["params"]["mcpServers"] : undefined)
      expect(ep2).toBeDefined()
      expect(ep2!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/)
      expect(ep2!.token).not.toBe(ep1!.token)
    })

    test("loopback MCP bridge enforces 401 bearer auth, launches parallel @reviewer & @reviewer-2 background=true, enforces same-provider & continuation identity, and aborts/closes cleanly", async () => {
      const dir = scratchDir("acp-v2-12-mcp-tools-")
      const capturedEndpointPath = join(dir, "endpoint.json")
      let releaseHoldTurn!: () => void
      const holdTurnGate = new Promise<void>((resolve) => {
        releaseHoldTurn = resolve
      })
      const peer = writeJsonRpcPeerScript(
        dir,
        "mcp-probe-peer.mjs",
        `const fs = await import('node:fs');
        const epPath = ${JSON.stringify(capturedEndpointPath)};
        const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            });
            return;
          }
          if (msg.method === 'session/new') {
            fs.writeFileSync(epPath, JSON.stringify(msg.params.mcpServers ?? []));
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'devin-mcp-tools-1',
                modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits' }] },
                configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'swe-2-high', options: [{ value: 'swe-2-high', name: 'SWE-2' }] }],
              },
            });
            return;
          }
          if (msg.method === 'session/prompt') {
            globalThis.__activePrompt = { id: msg.id, sessionId: msg.params.sessionId, send };
            return;
          }
          if (msg.method === 'session/cancel' && globalThis.__activePrompt) {
            const p = globalThis.__activePrompt;
            globalThis.__activePrompt = undefined;
            p.send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled' } });
          }
        };`,
      )
      const bin = join(dir, "devin")
      writeFileSync(bin, `#!/usr/bin/env bun\nawait import(${JSON.stringify(peer)})\n`, { mode: 0o755 })

      let inFlightBlockingAborted = false
      let releaseBlockingSubagent!: () => void
      const boot = await bootMcpPluginHost({
        dir,
        bin,
        harnessBridge: true,
        subagentBehavior: async (input, context) => {
          if (input["prompt"] === "Wait") {
            return new Promise((_resolve, reject) => {
              releaseBlockingSubagent = () => reject(new Error("aborted"))
              context.signal.addEventListener("abort", () => {
                inFlightBlockingAborted = true
                reject(new Error("aborted"))
              }, { once: true })
            })
          }
          const id = `ses_bg_${String(input["agent"])}`
          return {
            output: { sessionID: id, status: "running", output: `running:${id}` },
          }
        },
      })
      const sessionID = "ses_mcp_tools_1"
      boot.sessions.set(sessionID, { id: sessionID, permissions: [], model: { providerID: "devin", id: "swe-2-high" } })
      const driver = boot.host.languages.get("devin")!
      const stamp = simulatedNativeIds(devinProfile.provider)

      const streamRes = await driver.doStream(
        stamp.call(
          {
            prompt: [userMsg("hold open while probing MCP")],
            headers: {
              "x-opencode-session-id": sessionID,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const collecting = collect(streamRes.stream)

      const deadline = Date.now() + 2_500
      let ep: { readonly url: string; readonly token: string } | undefined
      while (Date.now() < deadline) {
        try {
          const parsed: unknown = JSON.parse(readFileSync(capturedEndpointPath, "utf8"))
          ep = extractHttpMcpEndpoint(parsed)
          if (ep !== undefined) break
        } catch {}
        await Bun.sleep(15)
      }
      expect(ep).toBeDefined()

      // 1. Missing/invalid bearer tokens fail with 401
      const noAuth = await postMcpJsonRpc(ep!.url, "tools/list", {})
      expect(noAuth.status).toBe(401)
      const wrongAuth = await postMcpJsonRpc(ep!.url, "tools/list", {}, "wrong-token")
      expect(wrongAuth.status).toBe(401)
      const shortAuth = await postMcpJsonRpc(ep!.url, "tools/list", {}, "x")
      expect(shortAuth.status).toBe(401)

      // 2. Valid bearer advertises opencode_subagent and launches parallel background=true cross-provider calls
      const toolsRes = await postMcpJsonRpc(ep!.url, "tools/list", {}, ep!.token)
      expect(toolsRes.status).toBe(200)
      const resultObj = isRecord(toolsRes.body) && isRecord(toolsRes.body["result"]) ? toolsRes.body["result"] : undefined
      const toolsList = resultObj !== undefined && Array.isArray(resultObj["tools"]) ? resultObj["tools"] : []
      expect(toolsList.some((t) => isRecord(t) && t["name"] === "opencode_subagent")).toBe(true)

      const [r1, r2] = await Promise.all([
        postMcpJsonRpc(ep!.url, "tools/call", {
          name: "opencode_subagent",
          arguments: { agent: "reviewer", description: "Standards review", prompt: "Audit standards", background: true },
        }, ep!.token),
        postMcpJsonRpc(ep!.url, "tools/call", {
          name: "opencode_subagent",
          arguments: { agent: "reviewer-2", description: "Spec review", prompt: "Audit spec", background: true },
        }, ep!.token),
      ])
      expect(r1.status).toBe(200)
      expect(r2.status).toBe(200)
      expect(boot.subagentCalls.map((c) => c.input["agent"]).sort()).toEqual(["reviewer", "reviewer-2"])

      // 3. In-flight pre-response call aborts when session.deleted triggers teardown, and HTTP port closes
      const blockingCall = postMcpJsonRpc(ep!.url, "tools/call", {
        name: "opencode_subagent",
        arguments: { agent: "reviewer", description: "Blocking check", prompt: "Wait", background: false },
      }, ep!.token).catch(() => ({ status: 0, body: "aborted" }))

      await Bun.sleep(30)
      boot.host.emitEvent({ type: "session.deleted", data: { sessionID, info: { id: sessionID } } })
      await blockingCall
      expect(inFlightBlockingAborted).toBe(true)
      await expect(postMcpJsonRpc(ep!.url, "tools/list", {}, ep!.token)).rejects.toThrow()
      releaseHoldTurn()
      releaseBlockingSubagent?.()
      await holdTurnGate
      await collecting
    })

    test("bridge='same-provider' admits OpenCode native @reviewer, refuses cross-harness @antigravity-delegate and cross-harness sessionID continuation, while bridge=false omits MCP server", async () => {
      const dir = scratchDir("acp-v2-12-scope-")
      const epPath = join(dir, "ep.json")
      const peer = writeJsonRpcPeerScript(
        dir,
        "scope-peer.mjs",
        `const fs = await import('node:fs');
        const epPath = ${JSON.stringify(epPath)};
        const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
            return;
          }
          if (msg.method === 'session/new') {
            fs.writeFileSync(epPath, JSON.stringify(msg.params.mcpServers ?? []));
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'devin-scope-1',
                modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits' }] },
                configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'swe-2-high', options: [{ value: 'swe-2-high', name: 'SWE-2' }] }],
              },
            });
            return;
          }
          if (msg.method === 'session/prompt') {
            globalThis.__hold = { id: msg.id, send };
            return;
          }
          if (msg.method === 'session/cancel' && globalThis.__hold) {
            globalThis.__hold.send({ jsonrpc: '2.0', id: globalThis.__hold.id, result: { stopReason: 'cancelled' } });
          }
        };`,
      )
      const bin = join(dir, "devin")
      writeFileSync(bin, `#!/usr/bin/env bun\nawait import(${JSON.stringify(peer)})\n`, { mode: 0o755 })

      // 1. bridge: "same-provider"
      const bootSame = await bootMcpPluginHost({
        dir,
        bin,
        harnessBridge: "same-provider",
        extraCrossAgents: [
          { id: "antigravity-delegate", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon" } },
        ],
      })
      const sesSame = "ses_same_scope"
      bootSame.sessions.set(sesSame, { id: sesSame, permissions: [], model: { providerID: "devin", id: "swe-2-high" } })
      // Foreign-harness existing child session that continuation must refuse under same-provider
      bootSame.sessions.set("ses_foreign_child_cont", {
        id: "ses_foreign_child_cont",
        parentID: sesSame,
        agent: "antigravity-delegate",
        model: { providerID: "antigravity", id: "gemini-4-neon" },
      })
      const stamp = simulatedNativeIds(devinProfile.provider)
      const streamSame = await bootSame.host.languages.get("devin")!.doStream(
        stamp.call(
          {
            prompt: [userMsg("check same-provider")],
            headers: {
              "x-opencode-session-id": sesSame,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const collectingSame = collect(streamSame.stream)

      const deadline = Date.now() + 2_500
      let ep: { readonly url: string; readonly token: string } | undefined
      while (Date.now() < deadline) {
        try {
          ep = extractHttpMcpEndpoint(JSON.parse(readFileSync(epPath, "utf8")))
          if (ep !== undefined) break
        } catch {}
        await Bun.sleep(15)
      }
      expect(ep).toBeDefined()

      // Admits OpenCode native @reviewer (openai/*) under bridge="same-provider" (ADR-15B)
      const nativeCall = await postMcpJsonRpc(ep!.url, "tools/call", {
        name: "opencode_subagent",
        arguments: { agent: "reviewer", description: "Native provider review", prompt: "Audit", background: true },
      }, ep!.token)
      expect(nativeCall.status).toBe(200)
      const nativeResult = isRecord(nativeCall.body) && isRecord(nativeCall.body["result"]) ? nativeCall.body["result"] : undefined
      expect(nativeResult?.["isError"]).not.toBe(true)
      expect(bootSame.subagentCalls).toHaveLength(1)
      expect(bootSame.subagentCalls[0]?.input["agent"]).toBe("reviewer")

      // Refuses different foreign ACP harness @antigravity-delegate under bridge="same-provider"
      const crossHarnessCall = await postMcpJsonRpc(ep!.url, "tools/call", {
        name: "opencode_subagent",
        arguments: { agent: "antigravity-delegate", description: "Cross harness", prompt: "Audit", background: true },
      }, ep!.token)
      const crossText = JSON.stringify(crossHarnessCall.body)
      expect(crossText.toLowerCase()).toMatch(/refus|cross-harness|same-provider|denied|error/)
      expect(bootSame.subagentCalls).toHaveLength(1)

      // Refuses continuation onto a different foreign ACP harness child sessionID
      const contCall = await postMcpJsonRpc(ep!.url, "tools/call", {
        name: "opencode_subagent",
        arguments: { agent: "devin-delegate", sessionID: "ses_foreign_child_cont", description: "Cont", prompt: "Continue" },
      }, ep!.token)
      expect(JSON.stringify(contCall.body).toLowerCase()).toMatch(/refus|continuation|mismatch|denied|error/)
      expect(bootSame.subagentCalls).toHaveLength(1)

      bootSame.host.emitEvent({ type: "session.deleted", data: { sessionID: sesSame } })
      await collectingSame
      await bootSame.cleanup()

      // 2. bridge: false omits opencode_subagent MCP server
      const dirOff = scratchDir("acp-v2-12-bridge-off-")
      const epOffPath = join(dirOff, "ep-off.json")
      const peerOff = writeJsonRpcPeerScript(
        dirOff,
        "off-peer.mjs",
        `const fs = await import('node:fs');
        const epPath = ${JSON.stringify(epOffPath)};
        const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
            return;
          }
          if (msg.method === 'session/new') {
            fs.writeFileSync(epPath, JSON.stringify(msg.params.mcpServers ?? []));
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'devin-off-1',
                modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits' }] },
                configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'swe-2-high', options: [{ value: 'swe-2-high', name: 'SWE-2' }] }],
              },
            });
            return;
          }
          if (msg.method === 'session/prompt') {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        };`,
      )
      const binOff = join(dirOff, "devin")
      writeFileSync(binOff, `#!/usr/bin/env bun\nawait import(${JSON.stringify(peerOff)})\n`, { mode: 0o755 })
      const bootOff = await bootMcpPluginHost({ dir: dirOff, bin: binOff, harnessBridge: false })
      bootOff.sessions.set("ses_bridge_off", { id: "ses_bridge_off", permissions: [], model: { providerID: "devin", id: "swe-2-high" } })
      await collect(
        (
          await bootOff.host.languages.get("devin")!.doStream(
            stamp.call(
              {
                prompt: [userMsg("bridge disabled")],
                headers: {
                  "x-opencode-session-id": "ses_bridge_off",
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      const serversOff: unknown = JSON.parse(readFileSync(epOffPath, "utf8"))
      expect(extractHttpMcpEndpoint(serversOff)).toBeUndefined()
    })
  })

  describe("2. Structured systemPrompt threading, Antigravity 1.5+, Copilot stdio & zero-MCP fallback", () => {
    test("Antigravity sends role instructions once, restores them on cold load, and reports Turn-1 telemetry", async () => {
      const dir = scratchDir("acp-v2-46-agy-")
      const log = join(dir, "wire.ndjson")
      const storage = memoryStore()
      const notices: Record<string, unknown>[] = []
      const peer = writeJsonRpcPeerScript(dir, "agy-peer.mjs", `
        const fs = await import('node:fs');
        const onFrame = (msg, send) => {
          const { id, method, params } = msg;
          const respond = (result) => send({ jsonrpc: '2.0', id, result });
          const update = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-session', update } });
          if (method === 'initialize') {
            respond({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: false } } });
          } else if (method === 'session/new' || method === 'session/load') {
            fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, params }) + '\\n');
            respond({ ...(method === 'session/new' ? { sessionId: 'agy-session' } : {}), modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } });
          } else if (method === 'session/prompt') {
            fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, params }) + '\\n');
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } });
            update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact' }] });
            update({ sessionUpdate: 'notice', severity: 'warning', title: 'Peer notice', description: 'Peer detail' });
            update({ sessionUpdate: 'usage_update', used: 9000, size: 16000, cost: { amount: 0.12, currency: 'USD' }, _meta: { antigravity: { inputTokens: 70, outputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 5, reasoningTokens: 3 } } });
            respond({ stopReason: 'end_turn', ...(JSON.stringify(params.prompt).includes('turn two') ? {
              usage: { totalTokens: 114, inputTokens: 100, outputTokens: 14, cachedReadTokens: 25 }
            } : {}) });
          }
        };
      `)
      const makeDriver = () => createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage,
        sessionParentage: rootParentage,
        bridgeJournal: (entry) => notices.push(entry),
        roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }),
        creationPolicy: { instructions: { global: "Frozen operator instructions." } },
        spawnEngine: (input) => Acp.spawn({ ...input, argv: [process.execPath, peer], dialect: antigravityDialect, autoApprove: false }),
      })
      const ids = simulatedNativeIds("antigravity")
      const role = { agent: "build", system: "Role baseline.", updates: ["Chronological role update."] }
      const send = async (driver: ReturnType<typeof makeDriver>, users: LanguageModelV3Message[]) => {
        const prompt: LanguageModelV3Message[] = [{ role: "system", content: role.system }, ...users]
        const res = await driver.doStream({
          prompt,
          headers: { "x-opencode-session-id": "ses_agy_usage", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          providerOptions: ids.providerOptions(prompt, { role }),
        })
        const parts = await collect(res.stream)
        expect(partErrorText(parts)).toBe("")
        expect(partText(parts)).toContain("answer")
        return parts.find((part) => part.type === "finish")
      }
      const warm = makeDriver()
      cleanups.push(() => warm.close())
      const first = await send(warm, [userMsg("turn one")])
      expect(storage.map.get("root-bindings/ses_agy_usage")).toMatchObject({
        turn: 1, supportsCompact: true, compactKind: "slash-command", roleSystemText: "Role baseline.\n\nChronological role update.",
      })
      await warm.close()
      const cold = makeDriver()
      cleanups.push(() => cold.close())
      const second = await send(cold, [userMsg("turn one"), userMsg("turn two")])
      const frames = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      expect(frames.map((frame) => frame.method)).toEqual(["session/new", "session/prompt", "session/load", "session/prompt"])
      const append = frames[0]?.params._meta.antigravity.systemPrompt.append
      expect(append).toContain("Role baseline.\n\nChronological role update.")
      expect(append).toContain("Frozen operator instructions.")
      expect(frames[2]?.params._meta.antigravity.systemPrompt.append).toBe(append)
      for (const i of [1, 3]) {
        const text = JSON.stringify(frames[i]?.params.prompt)
        expect(text).not.toContain("Role baseline.")
        expect(text).not.toContain("Chronological role update.")
      }
      expect(storage.map.get("root-bindings/ses_agy_usage")).toMatchObject({
        supportsCompact: true, compactKind: "slash-command", roleSystemText: "Role baseline.\n\nChronological role update.",
      })
      expect(first).toMatchObject({
        usage: {
          inputTokens: { total: 70, noCache: 45, cacheRead: 20, cacheWrite: 5 },
          outputTokens: { total: 10, text: 7, reasoning: 3 },
          raw: { cost: { amount: 0.12, currency: "USD" } },
        },
      })
      expect(second).toMatchObject({
        usage: {
          inputTokens: { total: 100, noCache: 75, cacheRead: 25, cacheWrite: undefined },
          outputTokens: { total: 14, text: 14, reasoning: undefined },
          raw: { cost: { amount: 0.12, currency: "USD" } },
        },
      })
      expect(notices).toContainEqual(
        expect.objectContaining({ event: "foreign-notice", title: "Peer notice", description: "Peer detail" }),
      )
    })

    test("CanonicalNewSessionRequest & CanonicalResumeSessionRequest thread systemPrompt + mcpServers through v1-translator and v1-session", async () => {
      const mcpServers = [{ type: "http" as const, name: "steward-host", url: "http://127.0.0.1:41234/mcp", headers: { authorization: "Bearer tok123" } }]
      const newReq: CanonicalNewSessionRequest = { cwd: "/tmp/proj" }
      Reflect.set(newReq, "mcpServers", mcpServers)
      Reflect.set(newReq, "systemPrompt", "Follow repository ADR-014.")
      const v1New = v1NewSessionRequest(newReq)
      expect(Reflect.get(v1New, "systemPrompt")).toBe("Follow repository ADR-014.")
      const rawNewServers: unknown = Reflect.get(v1New, "mcpServers")
      expect(rawNewServers).toEqual(mcpServers)

      const resReq: CanonicalResumeSessionRequest = { sessionId: "s-1", cwd: "/tmp/proj" }
      Reflect.set(resReq, "mcpServers", mcpServers)
      Reflect.set(resReq, "systemPrompt", "Follow repository ADR-014.")
      const v1Load = v1LoadSessionRequest(resReq)
      const v1Resume = v1ResumeSessionRequest(resReq)
      const rawLoadServers: unknown = Reflect.get(v1Load.params, "mcpServers")
      const rawResumeServers: unknown = Reflect.get(v1Resume.params, "mcpServers")
      expect(rawLoadServers).toEqual(mcpServers)
      expect(rawResumeServers).toEqual(mcpServers)
      expect(Reflect.get(v1Load.params, "systemPrompt")).toBe("Follow repository ADR-014.")

      const seenNewCalls: Array<{ readonly mcpServers?: unknown; readonly meta?: unknown }> = []
      const client = createV1CanonicalClient(
        {
          alive: true,
          newSession: async (_cwd, servers, meta) => {
            seenNewCalls.push({ mcpServers: servers, meta })
            return { sessionId: "f-ses-1" }
          },
          loadSession: async () => ({}),
          prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        },
        "devin",
      )
      await client.newSession(newReq)
      expect(seenNewCalls[0]?.mcpServers).toEqual(mcpServers)
    })

    test("Antigravity 1.5+ accepts unadvertised HTTP MCP registration (acceptsUnadvertisedHttpMcp) & forwards _meta.antigravity.systemPrompt.append", async () => {
      expect(Reflect.get(antigravityProfile.dialect, "acceptsUnadvertisedHttpMcp")).toBe(true)

      const dir = scratchDir("acp-v2-12-agy-meta-")
      const newParamsPath = join(dir, "agy-new.json")
      const peer = writeJsonRpcPeerScript(
        dir,
        "agy-peer.mjs",
        `const fs = await import('node:fs');
        const outPath = ${JSON.stringify(newParamsPath)};
        const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            // Deliberately omit mcpCapabilities.http to verify acceptsUnadvertisedHttpMcp
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
            return;
          }
          if (msg.method === 'session/new') {
            fs.writeFileSync(outPath, JSON.stringify(msg.params));
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-15-ses' } });
            return;
          }
        };`,
      )
      const acp = await Acp.spawn({
        argv: [process.execPath, peer],
        cwd: dir,
        dialect: antigravityDialect,
        autoApprove: false,
      })
      cleanups.push(() => acp.close())

      await acp.newSession(
        dir,
        [{ type: "http", name: "steward-host", url: "http://127.0.0.1:45555/mcp", headers: { authorization: "Bearer agy-tok" } }],
        { antigravity: { systemPrompt: { append: "Respect Steward guidelines." } } },
      )
      const recorded: unknown = JSON.parse(readFileSync(newParamsPath, "utf8"))
      const meta = isRecord(recorded) && isRecord(recorded["_meta"]) ? recorded["_meta"] : undefined
      const agyMeta = isRecord(meta?.["antigravity"]) ? meta["antigravity"] : undefined
      const sysPrompt = isRecord(agyMeta?.["systemPrompt"]) ? agyMeta["systemPrompt"] : undefined
      expect(sysPrompt?.["append"]).toBe("Respect Steward guidelines.")
      expect(extractHttpMcpEndpoint(isRecord(recorded) ? recorded["mcpServers"] : undefined)).toBeDefined()
    })

    test("Copilot passes standard stdio and HTTP MCP servers through on session/new", async () => {
      const dir = scratchDir("acp-v2-12-copilot-filter-")
      const paramsPath = join(dir, "copilot-new.json")
      const peer = writeJsonRpcPeerScript(
        dir,
        "copilot-filter.mjs",
        `const fs = await import('node:fs');
        const outPath = ${JSON.stringify(paramsPath)};
        const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
            return;
          }
          if (msg.method === 'session/new') {
            fs.writeFileSync(outPath, JSON.stringify(msg.params));
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'copilot-ses-1' } });
            return;
          }
        };`,
      )
      const acp = await Acp.spawn({
        argv: [process.execPath, peer],
        cwd: dir,
        dialect: copilotDialect,
        autoApprove: false,
      })
      cleanups.push(() => acp.close())

      await acp.newSession(dir, [
        { name: "local-stdio", command: "node", args: ["mcp.js"] },
        { type: "http", name: "steward-host", url: "http://127.0.0.1:45556/mcp", headers: { authorization: "Bearer cop-tok" } },
      ])
      const recorded: unknown = JSON.parse(readFileSync(paramsPath, "utf8"))
      const servers = isRecord(recorded) && Array.isArray(recorded["mcpServers"]) ? recorded["mcpServers"] : []
      expect(servers).toContainEqual({ name: "local-stdio", command: "node", args: ["mcp.js"], env: [] })
      expect(servers.some((s) => isRecord(s) && s["name"] === "steward-host" && s["type"] === "http")).toBe(true)
    })

    test("zero-MCP fallback retains hivemind-bridge text directives when peer lacks HTTP MCP capability", async () => {
      const dir = scratchDir("acp-v2-12-zero-mcp-fallback-")
      const promptTexts: string[] = []
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: dir,
        storage: memoryStore(),
        bridge: true,
        bridgeCatalog: async () => ({
          profiles: [devinProfile],
          agents: [{ id: "reviewer", mode: "subagent", model: { providerID: "openai", id: "gpt-5" } }],
          models: [{ providerID: "openai", id: "gpt-5", enabled: true }],
          tools: [{ name: "subagent", input: {} }],
        }),
        spawnEngine: async (input) => ({
          alive: true,
          newSession: async () => ({
            sessionId: "devin-nomcp-1",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-high", options: [{ value: "swe-2-high", name: "SWE-2" }] }],
          }),
          loadSession: async () => ({}),
          prompt: async (sessionId, content) => {
            const txt = typeof content === "string" ? content : content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")
            promptTexts.push(txt)
            input.events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
            return { stopReason: "end_turn", text: "ok", thoughts: "" }
          },
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }),
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver.close())

      const stamp = simulatedNativeIds(devinProfile.provider)
      await collect(
        (
          await driver.doStream(
            stamp.call(
              {
                prompt: [userMsg("delegate fallback")],
                headers: {
                  "x-opencode-session-id": "ses_zero_mcp",
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(promptTexts.length).toBeGreaterThan(0)
      expect(promptTexts[0]).toContain(BRIDGE_FENCE)
      expect(promptTexts[0]).toContain("reviewer")
    })
  })

  describe("3. Duplicate-config / shadowed bridge diagnostic", () => {
    test("emits structured diagnostic naming shadowed foreign-harness agents (@antigravity-delegate) without falsely flagging OpenCode native @reviewer under bridge='same-provider', while bridge=false shadows all configured subagents", async () => {
      const dir = scratchDir("acp-v2-12-shadow-diag-")
      const warnings: string[] = []
      const logEntries: string[] = []
      const origWarn = console.warn
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map((a) => String(a)).join(" "))
      }
      cleanups.push(async () => {
        console.warn = origWarn
      })

      const bin = FAKE_BIN
      const configuredAgents = [
        { id: "reviewer", mode: "subagent", model: { providerID: "openai", id: "gpt-5" } },
        { id: "reviewer-2", mode: "subagent", model: { providerID: "anthropic", id: "claude-opus-4-6" } },
        { id: "antigravity-delegate", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon" } },
      ]
      const host = pluginHostDouble({
        directory: dir,
        storage: hostStorage(),
        options: {
          harnesses: {
            devin: { bin, bridge: "same-provider" },
          },
        },
      })
      setHostAppVersion(host.context, "2.4.5")
      Reflect.set(host.context.agent, "list", async () => ({ data: configuredAgents }))
      if (isRecord(host.context.app) && typeof host.context.app["log"] === "function") {
        const origLog = host.context.app["log"]
        Reflect.set(host.context.app, "log", async (entry: unknown) => {
          logEntries.push(JSON.stringify(entry))
          return Reflect.apply(origLog, host.context.app, [entry])
        })
      }
      const cleanup = await plugin.setup(host.context)
      if (typeof cleanup === "function") cleanups.push(async () => { await cleanup() })

      const combined = [...warnings, ...logEntries].join("\n")
      expect(combined).toContain("@antigravity-delegate")
      expect(combined).toContain("same-provider")
      expect(combined).not.toContain("@reviewer")
      expect(combined).not.toContain("@reviewer-2")

      // bridge: false continues to shadow all configured subagents including OpenCode native @reviewer
      warnings.length = 0
      logEntries.length = 0
      const dirOff = scratchDir("acp-v2-12-shadow-off-")
      const hostOff = pluginHostDouble({
        directory: dirOff,
        storage: hostStorage(),
        options: {
          harnesses: {
            devin: { bin, bridge: false },
          },
        },
      })
      setHostAppVersion(hostOff.context, "2.4.5")
      Reflect.set(hostOff.context.agent, "list", async () => ({ data: configuredAgents }))
      const cleanupOff = await plugin.setup(hostOff.context)
      if (typeof cleanupOff === "function") cleanups.push(async () => { await cleanupOff() })

      const combinedOff = warnings.join("\n")
      expect(combinedOff).toContain("@reviewer")
      expect(combinedOff).toContain("@antigravity-delegate")
      expect(combinedOff).toContain("bridge=false")
    })

    test("loopback MCP server returns clean HTTP 413 JSON payload without ECONNRESET on >1 MiB bodies", async () => {
      const { startSessionMcpBridge } = await import("../src/opencode/mcp-bridge/server")
      const bridge = await startSessionMcpBridge({
        parentSessionID: "ses_413_parent",
        harnessProviderID: "devin",
        internalAgent: "devin-delegate",
        resolveBridge: () => true,
        subagentPort: {
          listAgents: async () => [],
          executeSubagent: async () => ({ sessionID: "ses_unused", status: "completed", output: "" }),
        },
      })
      cleanups.push(() => bridge.close())

      const oversized = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "a".repeat(1_200_000) } })
      const res = await fetch(bridge.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json",
        },
        body: oversized,
      })
      expect(res.status).toBe(413)
      const body: unknown = await res.json()
      expect(body).toEqual({ error: "payload_too_large" })
    }, 10_000)
  })
})
