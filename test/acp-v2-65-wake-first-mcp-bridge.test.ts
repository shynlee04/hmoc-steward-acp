import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AcpJson, AcpJsonObject, LoadSessionResult, McpServerEntry, NewSessionResult } from "../src/acp"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../src/engine-launch"
import { cancelSubagentsOnHost } from "../src/delegation/subagent-activity"
import { createOpenCodeSubagentPort } from "../src/delegation/subagent-port"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile } from "../src/harness-profile"
import { canonicalSessionOpenerFor } from "../src/harnesses/registry"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { startSessionMcpBridge } from "../src/opencode/mcp-bridge/server"
import {
  createNativeDelegationDriver,
  createSessionOwnershipRegistry,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationEvents,
  type NativePermissionBridge,
  type OpenCodeSubagentCallInput,
  type OpenCodeSubagentPort,
} from "../src/opencode/provider-adapter"
import { openRuntimeSessionMcpBridge } from "../src/opencode/runtime/mcp-bridge-session"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { FAKE_BIN, fakeEngineSpawn } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
const savedEnv = new Map<string, string | undefined>()

const setTempEnv = (key: string, value: string | undefined): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  for (const [key, prior] of savedEnv.entries()) {
    if (prior === undefined) delete process.env[key]
    else process.env[key] = prior
  }
  savedEnv.clear()
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const scratchDir = (prefix = "acp-v2-65-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const sessionOpener = (
  id: string,
  prepare: (input: EngineLaunchInput) => PreparedEngineLaunch,
) => {
  const opener = canonicalSessionOpenerFor(id, prepare)
  if (opener === undefined) throw new Error(`missing session opener for ${id}`)
  return opener
}

const postMcp = async (
  url: string,
  token: string,
  body: Record<string, unknown>,
  options?: { readonly accept?: string; readonly signal?: AbortSignal },
): Promise<{
  readonly status: number
  readonly contentType: string
  readonly raw: string
  readonly json?: unknown
}> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: options?.accept ?? "application/json",
    },
    body: JSON.stringify(body),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  })
  const raw = await response.text()
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    json = undefined
  }
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    raw,
    json,
  }
}

const parseToolJson = (
  rpcBody: unknown,
): { readonly isError: boolean; readonly text: string; readonly parsed?: unknown } => {
  if (!isRecord(rpcBody) || !isRecord(rpcBody["result"])) {
    return { isError: true, text: JSON.stringify(rpcBody) }
  }
  const result = rpcBody["result"]
  const content = Array.isArray(result["content"]) ? result["content"] : []
  const text = content
    .flatMap((part) => (isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : []))
    .join("\n")
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  return { isError: result["isError"] === true, text, parsed }
}

const jsonRpcErrorCode = (rpcBody: unknown): number | undefined => {
  if (!isRecord(rpcBody) || !isRecord(rpcBody["error"])) return undefined
  const code = rpcBody["error"]["code"]
  return typeof code === "number" ? code : undefined
}

const jsonRpcErrorMessage = (rpcBody: unknown): string | undefined => {
  if (!isRecord(rpcBody) || !isRecord(rpcBody["error"])) return undefined
  const msg = rpcBody["error"]["message"]
  return typeof msg === "string" ? msg : undefined
}

const extractToolsList = (rpcBody: unknown): readonly Record<string, unknown>[] => {
  if (!isRecord(rpcBody) || !isRecord(rpcBody["result"]) || !Array.isArray(rpcBody["result"]["tools"])) {
    return []
  }
  return rpcBody["result"]["tools"].filter(isRecord)
}

const fakeSessionCaps = {
  capabilities: {
    initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
  },
}

describe("ACP-V2-65: Wake-first opencode-bridge MCP surface, opencode_subagent_cancel & eager-load _meta", () => {
  test("1. initialize emits wake-first instructions; tools/list advertises ONLY opencode_subagent + opencode_subagent_cancel with exact MCP annotations and profile-driven eager-load _meta", async () => {
    const cwd = scratchDir("mcp-meta-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false, description: "TDD implementer" }],
    }))
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      agent: "build",
      location: { directory: cwd },
    }))

    const port = createOpenCodeSubagentPort(host.context)
    const profiles = [
      { profile: antigravityProfile, expectedMeta: { "antigravity/alwaysLoad": true } },
      { profile: claudeAcpProfile, expectedMeta: { "anthropic/alwaysLoad": true } },
      { profile: devinProfile, expectedMeta: undefined },
    ] as const

    for (const { profile, expectedMeta } of profiles) {
      const runtime = new ProviderRuntime({
        profile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async () => {
          throw new Error("unused")
        },
        bridge: true,
        subagentPort: port,
      })
      const opened = await openRuntimeSessionMcpBridge(runtime, fakeSessionCaps, {
        bridgeKey: `ses_${profile.id}`,
        parentSessionID: `ses_${profile.id}`,
      })
      expect(opened.bridge).toBeDefined()
      if (opened.bridge === undefined) continue
      const bridge = opened.bridge
      cleanups.push(() => bridge.close())

      const initRes = await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      })
      expect(initRes.status).toBe(200)
      const initResult = isRecord(initRes.json) && isRecord(initRes.json["result"]) ? initRes.json["result"] : undefined
      const instructions = typeof initResult?.["instructions"] === "string" ? initResult["instructions"] : ""
      expect(instructions.length).toBeGreaterThan(20)
      expect(instructions).toContain("opencode_subagent")
      expect(instructions).toContain("opencode_subagent_cancel")
      expect(instructions).toContain("<background-result")
      expect(instructions).not.toContain("opencode_subagent_wait")

      const listRes = await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      })
      expect(listRes.status).toBe(200)
      const tools = extractToolsList(listRes.json)
      expect(tools.map((t) => t["name"])).toEqual(["opencode_subagent", "opencode_subagent_cancel"])

      const launchTool = tools[0]
      const cancelTool = tools[1]
      expect(launchTool?.["annotations"]).toEqual({
        title: "Launch OpenCode Subagent",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      })
      expect(cancelTool?.["annotations"]).toEqual({
        title: "Cancel OpenCode Subagent",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      })
      const launchDesc = typeof launchTool?.["description"] === "string" ? launchTool["description"] : ""
      expect(launchDesc).toContain("<background-result")
      expect(launchDesc).toContain("opencode_subagent_cancel")
      expect(launchDesc).not.toContain("opencode_subagent_wait")

      if (expectedMeta === undefined) {
        expect(launchTool?.["_meta"]).toBeUndefined()
        expect(cancelTool?.["_meta"]).toBeUndefined()
      } else {
        expect(launchTool?.["_meta"]).toEqual(expectedMeta)
        expect(cancelTool?.["_meta"]).toEqual(expectedMeta)
      }
    }
  })

  test("2. opencode_subagent always launches asynchronously with background=true (including legacy background=false) and serves SSE via writeSseJson for Accept: text/event-stream", async () => {
    const cwd = scratchDir("mcp-async-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const observedHostToolInputs: Array<Record<string, unknown>> = []
    let waitCalled = false

    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false }],
    }))
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      agent: "build",
      location: { directory: cwd },
    }))
    Reflect.set(host.context.session, "wait", async () => {
      waitCalled = true
      await new Promise<void>(() => {})
    })
    Reflect.set(host.context.tool, "list", async () => [
      {
        name: "subagent",
        execute: async (input: Record<string, unknown>) => {
          observedHostToolInputs.push(input)
          return {
            output: {
              sessionID: `ses_async_${observedHostToolInputs.length}`,
              status: "running",
              output: `running:ses_async_${observedHostToolInputs.length}`,
            },
          }
        },
      },
    ])

    const port = createOpenCodeSubagentPort(host.context)
    const receivedInputs: OpenCodeSubagentCallInput[] = []
    const wrappedPort: OpenCodeSubagentPort = {
      listAgents: port.listAgents,
      executeSubagent: async (input, signal) => {
        receivedInputs.push(input)
        return port.executeSubagent(input, signal)
      },
    }

    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent_async",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      subagentPort: wrappedPort,
      resolveBridge: () => true,
    })
    cleanups.push(() => bridge.close())

    const variants: ReadonlyArray<Record<string, unknown>> = [
      { agent: "executor", prompt: "omitted bg" },
      { agent: "executor", prompt: "explicit true", background: true },
      { agent: "executor", prompt: "legacy false", background: false },
    ]

    for (let i = 0; i < variants.length; i += 1) {
      const res = await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: i + 1,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: variants[i] },
      })
      expect(res.status).toBe(200)
      expect(res.contentType).toContain("application/json")
      const tool = parseToolJson(res.json)
      expect(tool.isError).toBe(false)
      expect(tool.parsed).toEqual({
        sessionID: `ses_async_${i + 1}`,
        status: "running",
        output: `running:ses_async_${i + 1}`,
      })
    }

    expect(receivedInputs.map((i) => i.background)).toEqual([true, true, true])
    expect(observedHostToolInputs.map((i) => i["background"])).toEqual([true, true, true])
    expect(waitCalled).toBe(false)

    // Streamable HTTP client sending Accept: text/event-stream gets 200 + text/event-stream; charset=utf-8 + event: message.
    const sseRes = await postMcp(
      bridge.url,
      bridge.token,
      {
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "executor", prompt: "sse launch", background: false } },
      },
      { accept: "text/event-stream" },
    )
    expect(sseRes.status).toBe(200)
    expect(sseRes.contentType).toBe("text/event-stream; charset=utf-8")
    expect(sseRes.raw).not.toContain(": keepalive")
    expect(sseRes.raw.startsWith("event: message\ndata: ")).toBe(true)
    expect(sseRes.raw.endsWith("\n\n")).toBe(true)
    const dataPayload: unknown = JSON.parse(sseRes.raw.slice("event: message\ndata: ".length).trim())
    expect(isRecord(dataPayload) && dataPayload["id"] === 99).toBe(true)
    const sseTool = parseToolJson(dataPayload)
    expect(sseTool.isError).toBe(false)
    expect(sseTool.parsed).toEqual({
      sessionID: "ses_async_4",
      status: "running",
      output: "running:ses_async_4",
    })
  })

  test("3. opencode_subagent_cancel enforces TOCTOU isEnabled/bridge=false, signal.aborted, pre-dedupe raw cap >128, atomic direct-child lineage + host defense-in-depth, 1..64/128 caps, interrupts ONLY running children, and aggregates status precedence", async () => {
    const cwd = scratchDir("mcp-cancel-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const now = Date.now()
    const interrupted: string[] = []
    let settleRunningOnInterrupt = true

    const childState = new Map<string, { readonly parentID: string; state: "running" | "completed" | "error" | "interrupted" }>([
      ["ses_c_run", { parentID: "ses_p_cancel", state: "running" }],
      ["ses_c_done", { parentID: "ses_p_cancel", state: "completed" }],
      ["ses_c_err", { parentID: "ses_p_cancel", state: "error" }],
      ["ses_c_stuck", { parentID: "ses_p_cancel", state: "running" }],
      ["ses_c_foreign", { parentID: "ses_other_parent", state: "running" }],
    ])

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === "ses_p_cancel") return { id: sessionID, agent: "build", location: { directory: cwd } }
      const entry = childState.get(sessionID)
      if (entry === undefined) return undefined
      if (entry.state === "running") {
        return { id: sessionID, parentID: entry.parentID, agent: "executor", time: { created: now - 5_000, busy: now - 1_000 }, location: { directory: cwd } }
      }
      const outcome = entry.state === "completed" ? "succeeded" : entry.state === "error" ? "failed" : "interrupted"
      return { id: sessionID, parentID: entry.parentID, agent: "executor", outcome, time: { created: now - 5_000, idle: now - 500 }, location: { directory: cwd } }
    })
    Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) => {
      const entry = childState.get(sessionID)
      if (entry === undefined) return []
      if (entry.state === "running") {
        return [
          { type: "user", text: "work", time: { created: now - 4_000 } },
          { type: "assistant", content: [{ type: "tool", id: "t1", name: "shell", state: { status: "running" }, time: { created: now - 3_000 } }], time: { created: now - 3_500 } },
        ]
      }
      if (entry.state === "completed") {
        return [
          { type: "user", text: "work", time: { created: now - 4_000 } },
          { type: "assistant", content: [{ type: "text", text: "already succeeded" }], time: { created: now - 3_000, completed: now - 600 } },
          { type: "idle", outcome: "succeeded", time: { created: now - 500 } },
        ]
      }
      if (entry.state === "error") {
        return [
          { type: "user", text: "work", time: { created: now - 4_000 } },
          { type: "idle", outcome: "failed", error: { message: "boom" }, time: { created: now - 500 } },
        ]
      }
      return [
        { type: "user", text: "work", time: { created: now - 4_000 } },
        { type: "idle", outcome: "interrupted", time: { created: now - 100 } },
      ]
    })
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interrupted.push(sessionID)
      const entry = childState.get(sessionID)
      if (entry !== undefined && settleRunningOnInterrupt && sessionID !== "ses_c_stuck") {
        entry.state = "interrupted"
      }
    })
    Reflect.set(host.context.session, "wait", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === "ses_c_stuck") {
        await Bun.sleep(15)
      }
    })

    let enabled = true
    let bridgeMode: boolean | "same-provider" = true
    let flipDisabledDuringRead = false
    let flipBridgeOffDuringRead = false
    let cancelInFlightDuringRead = false
    let readCount = 0

    const port = createOpenCodeSubagentPort(host.context)
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_p_cancel",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      subagentPort: port,
      isEnabled: () => enabled,
      resolveBridge: () => bridgeMode,
      readContinuation: async (sessionID) => {
        readCount += 1
        if (flipDisabledDuringRead) enabled = false
        if (flipBridgeOffDuringRead) bridgeMode = false
        if (cancelInFlightDuringRead) bridge.cancelInFlight?.(new Error("parent aborted"))
        const entry = childState.get(sessionID)
        if (entry !== undefined) {
          return { kind: "identified" as const, identity: { parentID: entry.parentID, agent: "executor" } }
        }
        if (sessionID.startsWith("ses_scale_")) {
          return { kind: "identified" as const, identity: { parentID: "ses_p_cancel", agent: "executor" } }
        }
        return { kind: "unreadable" as const, reason: "missing" }
      },
    })
    cleanups.push(() => bridge.close())

    // A0. Runtime additionalProperties: false enforcement rejects unknown keys closed before any reads or interrupts.
    readCount = 0
    const unknownKeyRes = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 100,
        method: "tools/call",
        params: {
          name: "opencode_subagent_cancel",
          arguments: { sessionID: "ses_c_run", cancel: false, waitSeconds: 60 },
        },
      })).json,
    )
    expect(unknownKeyRes.isError).toBe(true)
    expect(unknownKeyRes.text).toContain("unsupported parameter")
    expect(unknownKeyRes.text).toContain("cancel")
    expect(unknownKeyRes.text).toContain("waitSeconds")
    expect(readCount).toBe(0)
    expect(interrupted).toEqual([])

    // A. Pre-dedupe raw length cap > 128 rejects BEFORE iterating or calling readContinuation!
    readCount = 0
    const raw129Dups = Array.from({ length: 129 }, () => "ses_c_run")
    const overRawRes = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: raw129Dups } },
      })).json,
    )
    expect(overRawRes.isError).toBe(true)
    expect(readCount).toBe(0)
    expect(interrupted).toEqual([])

    // B. Default cap 64 rejects 65 unique IDs; HMOC_MAX_CANCEL_SESSION_IDS raises up to 128 (clamped).
    const ids65 = Array.from({ length: 65 }, (_, i) => `ses_scale_${i}`)
    const over64Res = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ids65 } },
      })).json,
    )
    expect(over64Res.isError).toBe(true)

    // C. Atomic all-or-nothing lineage check: valid + foreign ID cancels ZERO children.
    const mixedLineage = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ["ses_c_run", "ses_c_foreign"] } },
      })).json,
    )
    expect(mixedLineage.isError).toBe(true)
    expect(mixedLineage.text).toContain("continuation-lineage-mismatch")
    expect(interrupted).toEqual([])

    // D. Post-readContinuation TOCTOU: flipping isEnabled=false during readContinuation refuses without interrupting.
    flipDisabledDuringRead = true
    const toctouDisabled = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionID: "ses_c_run" } },
      })).json,
    )
    flipDisabledDuringRead = false
    enabled = true
    expect(toctouDisabled.isError).toBe(true)
    expect(interrupted).toEqual([])

    // E. Post-readContinuation TOCTOU: flipping bridge=false during readContinuation refuses without interrupting.
    flipBridgeOffDuringRead = true
    const toctouBridge = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionID: "ses_c_run" } },
      })).json,
    )
    flipBridgeOffDuringRead = false
    bridgeMode = true
    expect(toctouBridge.isError).toBe(true)
    expect(interrupted).toEqual([])

    // F. Pre-check disabled / bridge: false refuses immediately, and signal.aborted refuses before cancelling.
    enabled = false
    const preDisabled = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionID: "ses_c_run" } },
      })).json,
    )
    enabled = true
    expect(preDisabled.isError).toBe(true)

    cancelInFlightDuringRead = true
    const abortedCall = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 61,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionID: "ses_c_run" } },
      })).json,
    )
    cancelInFlightDuringRead = false
    expect(abortedCall.isError).toBe(true)
    expect(interrupted).toEqual([])

    // G. Host-side parentID defense-in-depth rejects even if readContinuation is bypassed/spoofed.
    const spoofBridge = await startSessionMcpBridge({
      parentSessionID: "ses_p_cancel",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      subagentPort: port,
      resolveBridge: () => true,
      readContinuation: async () => ({ kind: "identified" as const, identity: { parentID: "ses_p_cancel" } }),
    })
    cleanups.push(() => spoofBridge.close())
    const hostDefense = parseToolJson(
      (await postMcp(spoofBridge.url, spoofBridge.token, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ["ses_c_run", "ses_c_foreign"] } },
      })).json,
    )
    expect(hostDefense.isError).toBe(true)
    expect(hostDefense.text).toContain("continuation-lineage-mismatch")
    expect(interrupted).toEqual([])

    // H. Cancel ONLY running children; already-completed children stay untouched; precedence "cancelled" > "completed".
    const runAndDone = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ["ses_c_run", "ses_c_done"] } },
      })).json,
    )
    expect(runAndDone.isError).toBe(false)
    expect(interrupted).toEqual(["ses_c_run"])
    expect(isRecord(runAndDone.parsed) ? runAndDone.parsed["status"] : undefined).toBe("cancelled")
    const runAndDoneChildren = isRecord(runAndDone.parsed) && Array.isArray(runAndDone.parsed["children"])
      ? runAndDone.parsed["children"]
      : []
    expect(runAndDoneChildren.find((c) => isRecord(c) && c["sessionID"] === "ses_c_done")).toMatchObject({
      status: "completed",
      output: "already succeeded",
    })
    expect(runAndDoneChildren.find((c) => isRecord(c) && c["sessionID"] === "ses_c_run")).toMatchObject({
      status: "interrupted",
    })

    // I. Completed-only batch returns "completed" and calls zero interrupts.
    interrupted.length = 0
    const doneOnly = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionID: "ses_c_done" } },
      })).json,
    )
    expect(doneOnly.isError).toBe(false)
    expect(isRecord(doneOnly.parsed) ? doneOnly.parsed["status"] : undefined).toBe("completed")
    expect(interrupted).toEqual([])

    // J. Precedence "error" > "cancelled" > "completed".
    const errAndCancelled = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ["ses_c_run", "ses_c_err", "ses_c_done"] } },
      })).json,
    )
    expect(errAndCancelled.isError).toBe(false)
    expect(isRecord(errAndCancelled.parsed) ? errAndCancelled.parsed["status"] : undefined).toBe("error")

    // K. Precedence "running" > "error" > "cancelled" > "completed".
    settleRunningOnInterrupt = false
    const stuckRes = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ["ses_c_stuck", "ses_c_err", "ses_c_run", "ses_c_done"] } },
      })).json,
    )
    expect(stuckRes.isError).toBe(false)
    expect(isRecord(stuckRes.parsed) ? stuckRes.parsed["status"] : undefined).toBe("running")
    expect(interrupted).toEqual(["ses_c_stuck"])

    // L. HMOC_MAX_CANCEL_SESSION_IDS raises batch limit up to 128 (clamped from 200).
    setTempEnv("HMOC_MAX_CANCEL_SESSION_IDS", "200")
    const scaleIds = Array.from({ length: 128 }, (_, i) => `ses_scale_${i}`)
    for (const id of scaleIds) {
      childState.set(id, { parentID: "ses_p_cancel", state: "completed" })
    }
    const ok128 = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: scaleIds } },
      })).json,
    )
    expect(ok128.isError).toBe(false)
    expect(isRecord(ok128.parsed) ? ok128.parsed["status"] : undefined).toBe("completed")

    // M. cancelSubagentsOnHost honors signal.aborted during async host reads before invoking ctx.session.interrupt!
    const abortCwd = scratchDir("cancel-host-abort-")
    const abortHost = pluginHostDouble({ storage: hostStorage(), directory: abortCwd })
    const abortInterrupts: string[] = []
    let abortDuringGet: AbortController | undefined
    let abortDuringContext: AbortController | undefined
    Reflect.set(abortHost.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      abortDuringGet?.abort()
      return {
        id: sessionID,
        parentID: "ses_abort_parent",
        agent: "executor",
        time: { created: now - 5_000, busy: now - 1_000 },
        location: { directory: abortCwd },
      }
    })
    Reflect.set(abortHost.context.session, "context", async () => {
      abortDuringContext?.abort()
      return [
        { type: "user", text: "work", time: { created: now - 4_000 } },
        { type: "assistant", content: [{ type: "tool", id: "t1", name: "shell", state: { status: "running" }, time: { created: now - 3_000 } }], time: { created: now - 3_500 } },
      ]
    })
    Reflect.set(abortHost.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      abortInterrupts.push(sessionID)
    })

    abortDuringGet = new AbortController()
    await expect(
      cancelSubagentsOnHost(
        abortHost.context,
        { parentSessionID: "ses_abort_parent", sessionIDs: ["ses_abort_c1", "ses_abort_c2"] },
        abortDuringGet.signal,
      ),
    ).rejects.toThrow(/aborted before execution/i)
    abortDuringGet = undefined
    expect(abortInterrupts).toEqual([])

    abortDuringContext = new AbortController()
    await expect(
      cancelSubagentsOnHost(
        abortHost.context,
        { parentSessionID: "ses_abort_parent", sessionIDs: ["ses_abort_c1"] },
        abortDuringContext.signal,
      ),
    ).rejects.toThrow(/aborted before execution/i)
    abortDuringContext = undefined
    expect(abortInterrupts).toEqual([])
  })

  test("4. retired opencode_subagent_wait returns -32601 Unknown tool; activeSessionMcpBridgeNames exempts opencode_subagent_cancel ONLY when cancelSubagents is wired", async () => {
    const cwd = scratchDir("mcp-retire-wait-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })

    // A. tools/call opencode_subagent_wait returns JSON-RPC -32601 Unknown tool.
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_retire_wait",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      resolveBridge: () => true,
      subagentPort: createOpenCodeSubagentPort(host.context),
    })
    cleanups.push(() => bridge.close())

    const waitCall = await postMcp(bridge.url, bridge.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "opencode_subagent_wait", arguments: { sessionID: "ses_any" } },
    })
    expect(waitCall.status).toBe(200)
    expect(jsonRpcErrorCode(waitCall.json)).toBe(-32601)
    expect(jsonRpcErrorMessage(waitCall.json)).toContain("opencode_subagent_wait")

    // B. Permission gate exemption: WITHOUT cancelSubagents wired, opencode_subagent_cancel stays ambient + forceAsk.
    const runGateScenario = async (withCancel: boolean) => {
      let bridgeMode: boolean | "same-provider" = "same-provider"
      let capturedEvents: NativeDelegationEvents | undefined
      let finishPrompt: (() => void) | undefined
      let promptStarted = false
      const asks: Array<{ readonly metadata: Record<string, unknown> }> = []
      const staged: Array<{ readonly forceAsk?: boolean }> = []
      const permissionBridge: NativePermissionBridge = {
        stage: (entry) => {
          staged.push({ ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
          return "tok_gate"
        },
        unstage: () => {},
        ask: async (input) => {
          asks.push({ metadata: input.metadata })
          return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
        },
      }
      const subagentPort: OpenCodeSubagentPort = {
        listAgents: async () => [{ id: "executor", mode: "subagent", hidden: false }],
        executeSubagent: async () => ({ sessionID: "ses_1", status: "running", output: "running" }),
        ...(withCancel
          ? {
              cancelSubagents: async () => ({ status: "completed" as const, children: [] }),
            }
          : {}),
      }
      const driver = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (input) => {
          capturedEvents = input.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async () => ({
              sessionId: "cop-gate-1",
              modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
            }),
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async () => {
              promptStarted = true
              await new Promise<void>((resolve) => {
                finishPrompt = resolve
              })
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {
              finishPrompt?.()
            },
            close: async () => {
              finishPrompt?.()
            },
          }
        },
        subagentPort,
        permissionBridge,
        get bridge() {
          return bridgeMode
        },
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({
          kind: "resolved" as const,
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
        }),
      })
      cleanups.push(() => driver.close())

      const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "go" }] }]
      const { stream } = await driver.doStream({
        prompt,
        headers: {
          "x-opencode-session-id": withCancel ? "ses_gate_with_cancel" : "ses_gate_no_cancel",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(prompt, {
          role: { agent: "build", system: "", updates: [] },
        }),
      })
      const drain = (async () => {
        const reader = stream.getReader()
        while (!(await reader.read()).done) {}
      })()
      for (let i = 0; i < 40 && !promptStarted; i += 1) await Bun.sleep(10)
      expect(promptStarted).toBe(true)

      const sendAsk = async (id: string, mcpToolName: string) => {
        await capturedEvents?.onPermission?.({
          sessionId: "cop-gate-1",
          toolCall: {
            toolCallId: id,
            kind: "execute",
            rawInput: { sessionID: "ses_child_1" },
            _meta: { "github.com/copilot": { mcpServerName: "opencode-bridge", mcpToolName } },
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        })
        return {
          ambient: asks.at(-1)?.metadata["hmoc.ambientMcp"],
          forceAsk: staged.at(-1)?.forceAsk,
        }
      }

      const launchRes = await sendAsk("tc_launch", "opencode_subagent")
      const cancelRes = await sendAsk("tc_cancel", "opencode_subagent_cancel")
      const waitRes = await sendAsk("tc_wait", "opencode_subagent_wait")
      bridgeMode = false
      const cancelDisabledRes = await sendAsk("tc_cancel_off", "opencode_subagent_cancel")

      finishPrompt?.()
      await drain
      return { launchRes, cancelRes, waitRes, cancelDisabledRes }
    }

    const withCancel = await runGateScenario(true)
    expect(withCancel.launchRes).toEqual({ ambient: undefined, forceAsk: undefined })
    expect(withCancel.cancelRes).toEqual({ ambient: undefined, forceAsk: undefined })
    expect(withCancel.waitRes).toEqual({ ambient: true, forceAsk: true })
    expect(withCancel.cancelDisabledRes).toEqual({ ambient: true, forceAsk: true })

    const withoutCancel = await runGateScenario(false)
    expect(withoutCancel.launchRes).toEqual({ ambient: undefined, forceAsk: undefined })
    expect(withoutCancel.cancelRes).toEqual({ ambient: true, forceAsk: true })
    expect(withoutCancel.waitRes).toEqual({ ambient: true, forceAsk: true })
  })

  test("5. Antigravity session/{new,load,resume,fork} deep-merge systemPromptMeta -> sessionMcpMeta -> explicit input.meta without clobbering or prototype pollution; non-Antigravity dialects omit _meta.antigravity", async () => {
    const cwd = scratchDir("meta-merge-")
    const captured: Array<{ readonly op: string; readonly meta: AcpJsonObject | undefined }> = []
    const makeEngine = () => ({
      alive: true,
      newSession: async (_cwd: string, _mcp?: ReadonlyArray<McpServerEntry>, meta?: AcpJsonObject): Promise<NewSessionResult> => {
        captured.push({ op: "new", meta })
        return { sessionId: "agy_new_1" }
      },
      loadSession: async (_sid: string, _cwd: string, _mcp?: ReadonlyArray<McpServerEntry>, meta?: AcpJsonObject): Promise<LoadSessionResult> => {
        captured.push({ op: "load", meta })
        return {}
      },
      resumeSession: async (_sid: string, _cwd: string, _mcp?: ReadonlyArray<McpServerEntry>, meta?: AcpJsonObject): Promise<LoadSessionResult> => {
        captured.push({ op: "resume", meta })
        return {}
      },
      forkSession: async (_sid: string, _cwd: string, _mcp?: ReadonlyArray<McpServerEntry>, meta?: AcpJsonObject): Promise<NewSessionResult> => {
        captured.push({ op: "fork", meta })
        return { sessionId: "agy_fork_1" }
      },
      setMode: async () => {},
      setConfigOption: async () => {},
      prompt: async () => ({ stopReason: "end_turn" as const, text: "", thoughts: "" }),
      cancel: async () => {},
      close: async () => {},
    })

    const mcpServers: readonly McpServerEntry[] = [
      { type: "http", name: "opencode-bridge", url: "http://127.0.0.1:12345/mcp", headers: [] },
    ]
    const makeHostileMeta = (): AcpJsonObject => {
      const nested: AcpJsonObject = { extraFlag: true }
      Object.defineProperty(nested, "__proto__", { value: { nestedPolluted: true }, enumerable: true })
      const root: AcpJsonObject = { antigravity: nested }
      Object.defineProperty(root, "__proto__", { value: { polluted: true }, enumerable: true })
      Object.defineProperty(root, "constructor", { value: { prototype: { bad: 1 } }, enumerable: true })
      Object.defineProperty(root, "prototype", { value: { x: 1 }, enumerable: true })
      return root
    }

    // Part A: Deep merge, 3-way precedence, and prototype-pollution stripping across all 4 ACP session calls.
    const agySession = wrapV1HarnessEngine(
      "Antigravity",
      makeEngine(),
      antigravityProfile.dialect.sessionSystemPromptMeta,
      antigravityProfile.dialect.sessionMcpMeta,
    )
    const hostileInput = makeHostileMeta()
    const hostileInputSnapshot = JSON.stringify(hostileInput)

    // 1. session/new: merges systemPromptMeta -> sessionMcpMeta -> explicit input.meta without clobbering.
    await agySession.client.newSession(
      { cwd, mcpServers, systemPrompt: "role-prompt-new" },
      { meta: hostileInput },
    )
    // 2. session/load: same 3-way deep merge.
    await agySession.client.resumeSession(
      { sessionId: "agy_new_1", cwd, mcpServers, systemPrompt: "role-prompt-load" },
      { meta: makeHostileMeta() },
    )
    // 3. session/resume (preferResume: true): same 3-way deep merge.
    await agySession.client.resumeSession(
      { sessionId: "agy_new_1", cwd, mcpServers, systemPrompt: "role-prompt-resume" },
      { preferResume: true, meta: makeHostileMeta() },
    )
    // 4. session/fork (direct forkSession): explicit input.meta overrides sessionMcpMeta while preserving systemPrompt!
    await agySession.client.forkSession?.(
      { sessionId: "agy_new_1", cwd, mcpServers, systemPrompt: "role-prompt-fork" },
      { meta: { antigravity: { eagerMcpServers: ["custom-override"] } } },
    )
    // 5. session/fork via newSession(forkFromSessionId): same 3-way deep merge.
    await agySession.client.newSession(
      { cwd, mcpServers, systemPrompt: "role-prompt-fork2" },
      { forkFromSessionId: "agy_new_1", meta: { antigravity: { tag: "fork2" } } },
    )

    expect(captured.map((c) => c.op)).toEqual(["new", "load", "resume", "fork", "fork"])
    for (const [idx, expectedPrompt] of [
      [0, "role-prompt-new"],
      [1, "role-prompt-load"],
      [2, "role-prompt-resume"],
    ] as const) {
      const meta = captured[idx]?.meta
      expect(meta).toEqual({
        antigravity: {
          systemPrompt: { append: expectedPrompt },
          eagerMcpServers: ["opencode-bridge"],
          extraFlag: true,
        },
      })
      expect(Object.hasOwn(meta ?? {}, "__proto__")).toBe(false)
      expect(Object.hasOwn(meta ?? {}, "constructor")).toBe(false)
      expect(Object.hasOwn(meta ?? {}, "prototype")).toBe(false)
      const agy = isRecord(meta?.["antigravity"]) ? meta["antigravity"] : undefined
      expect(Object.hasOwn(agy ?? {}, "__proto__")).toBe(false)
    }
    // Precedence: explicit input.meta overrides sessionMcpMeta while preserving systemPromptMeta.
    expect(captured[3]?.meta).toEqual({
      antigravity: {
        systemPrompt: { append: "role-prompt-fork" },
        eagerMcpServers: ["custom-override"],
      },
    })
    expect(captured[4]?.meta).toEqual({
      antigravity: {
        systemPrompt: { append: "role-prompt-fork2" },
        eagerMcpServers: ["opencode-bridge"],
        tag: "fork2",
      },
    })
    // Neither Object.prototype nor caller input object was mutated.
    expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined()
    expect(Reflect.get(Object.prototype, "nestedPolluted")).toBeUndefined()
    expect(Reflect.get(Object.prototype, "bad")).toBeUndefined()
    expect(JSON.stringify(hostileInput)).toBe(hostileInputSnapshot)

    // Depth-17 __proto__ / mutable-alias containment, cyclic-object safety, and non-plain meta -> undefined.
    captured.length = 0
    const leaf17: AcpJsonObject = { scalarLeaf: "must-not-escape" }
    Object.defineProperty(leaf17, "__proto__", { value: { depth17Polluted: true }, enumerable: true })
    const level16: AcpJsonObject = { next: leaf17 }
    let deepMeta: AcpJsonObject = { keepScalar: "at-15", next: level16 }
    for (let d = 14; d >= 0; d -= 1) {
      deepMeta = { next: deepMeta }
    }
    await agySession.client.newSession({ cwd }, { meta: deepMeta })
    const mergedDeep = captured[0]?.meta
    expect(mergedDeep).toBeDefined()
    let cursor: unknown = mergedDeep
    for (let step = 0; step < 15; step += 1) {
      expect(isRecord(cursor)).toBe(true)
      cursor = isRecord(cursor) ? cursor["next"] : undefined
    }
    expect(cursor).toEqual({ keepScalar: "at-15" })
    expect(Reflect.get(Object.prototype, "depth17Polluted")).toBeUndefined()
    leaf17["scalarLeaf"] = "mutated-caller"
    expect(JSON.stringify(mergedDeep)).not.toContain("mutated-caller")
    expect(JSON.stringify(mergedDeep)).not.toContain("depth17Polluted")

    captured.length = 0
    const cyclicMeta: AcpJsonObject = { safe: "kept" }
    cyclicMeta["self"] = cyclicMeta
    const cyclicArr: AcpJson[] = ["item0"]
    cyclicArr.push(cyclicArr)
    cyclicMeta["arr"] = cyclicArr
    await agySession.client.newSession({ cwd, mcpServers, systemPrompt: "cyclic-ok" }, { meta: cyclicMeta })
    expect(captured[0]?.meta).toEqual({
      antigravity: {
        systemPrompt: { append: "cyclic-ok" },
        eagerMcpServers: ["opencode-bridge"],
      },
      safe: "kept",
      arr: ["item0"],
    })

    captured.length = 0
    const nonPlainMeta: AcpJsonObject = {}
    Object.setPrototypeOf(nonPlainMeta, Map.prototype)
    await agySession.client.newSession({ cwd }, { meta: nonPlainMeta })
    expect(captured[0]?.meta).toBeUndefined()

    // Non-Antigravity dialects omit _meta.antigravity across all 4 sibling profiles.
    for (const profile of [devinProfile, claudeAcpProfile, cursorProfile, githubCopilotProfile]) {
      captured.length = 0
      const sess = wrapV1HarnessEngine(
        profile.id,
        makeEngine(),
        profile.dialect.sessionSystemPromptMeta,
        profile.dialect.sessionMcpMeta,
      )
      await sess.client.newSession({ cwd, mcpServers, systemPrompt: `prompt-${profile.id}` })
      await sess.client.resumeSession({ sessionId: "s1", cwd, mcpServers, systemPrompt: `prompt-${profile.id}` })
      await sess.client.forkSession?.({ sessionId: "s1", cwd, mcpServers, systemPrompt: `prompt-${profile.id}` })
      for (const entry of captured) {
        const agy = isRecord(entry.meta) ? entry.meta["antigravity"] : undefined
        expect(agy).toBeUndefined()
      }
    }

    // Part B: Real JSON-RPC wire frames through all 5 session openers over fake-acp.
    const prepareFakeWithLog = (
      dialect: "antigravity" | "devin" | "claude-acp" | "cursor" | "github-copilot",
      logPath: string,
    ) =>
      (input: EngineLaunchInput): PreparedEngineLaunch => ({
        acpBinaryProvenance: { path: FAKE_BIN, version: null },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        foreignCoverage: { channels: [], notes: [] },
        spawn: () =>
          fakeEngineSpawn({
            dialect,
            env: {
              FAKE_ACP_LOG: logPath,
              FAKE_ACP_INIT_CAPS: JSON.stringify({ loadSession: true, mcpCapabilities: { http: true } }),
            },
          })(input),
      })

    const readWireFrame = (logPath: string, method: string): Record<string, unknown> | undefined => {
      const lines = readFileSync(logPath, "utf8").trim().split("\n").filter((l) => l.length > 0)
      for (const line of lines) {
        const parsed: unknown = JSON.parse(line)
        if (!isRecord(parsed) || parsed["direction"] !== "in") continue
        const msg = parsed["msg"]
        if (!isRecord(msg) || msg["method"] !== method) continue
        return isRecord(msg["params"]) ? msg["params"] : undefined
      }
      return undefined
    }

    const agyLog = join(cwd, "wire-antigravity.jsonl")
    const liveAgy = await sessionOpener("antigravity", prepareFakeWithLog("antigravity", agyLog))({ cwd, events: {} })
    cleanups.push(() => liveAgy.close())
    const created = await liveAgy.client.newSession({ cwd, mcpServers, systemPrompt: "live-agy-prompt" })
    await liveAgy.client.resumeSession({ sessionId: created.sessionId, cwd, mcpServers, systemPrompt: "live-agy-load" })
    await liveAgy.client.resumeSession(
      { sessionId: created.sessionId, cwd, mcpServers, systemPrompt: "live-agy-resume" },
      { preferResume: true },
    )
    expect(readWireFrame(agyLog, "session/new")?.["_meta"]).toEqual({
      antigravity: { systemPrompt: { append: "live-agy-prompt" }, eagerMcpServers: ["opencode-bridge"] },
    })
    expect(readWireFrame(agyLog, "session/load")?.["_meta"]).toEqual({
      antigravity: { systemPrompt: { append: "live-agy-load" }, eagerMcpServers: ["opencode-bridge"] },
    })
    expect(readWireFrame(agyLog, "session/resume")?.["_meta"]).toEqual({
      antigravity: { systemPrompt: { append: "live-agy-resume" }, eagerMcpServers: ["opencode-bridge"] },
    })

    const siblingHarnesses: ReadonlyArray<"devin" | "claude-acp" | "cursor" | "github-copilot"> = [
      "devin",
      "claude-acp",
      "cursor",
      "github-copilot",
    ]
    for (const label of siblingHarnesses) {
      const logPath = join(cwd, `wire-${label}.jsonl`)
      const sess = await sessionOpener(label, prepareFakeWithLog(label, logPath))({ cwd, events: {} })
      cleanups.push(() => sess.close())
      await sess.client.newSession({ cwd, mcpServers, systemPrompt: `live-${label}` })
      const wireParams = readWireFrame(logPath, "session/new")
      expect(wireParams).toBeDefined()
      const wireMeta = wireParams?.["_meta"]
      const agy = isRecord(wireMeta) ? wireMeta["antigravity"] : undefined
      expect(agy).toBeUndefined()
    }
  })

  test("6. Parent Esc (cancelInFlight / interruptSession) does NOT interrupt already-launched async opencode_subagent children", async () => {
    const cwd = scratchDir("esc-no-kill-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const interrupts: string[] = []
    let capturedBridgeUrl: string | undefined
    let capturedBridgeToken: string | undefined
    let capturedNewSessionMeta: AcpJsonObject | undefined
    let promptStarted = false
    let finishPrompt: (() => void) | undefined

    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false }],
    }))
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      parentID: sessionID === "ses_esc_parent" ? undefined : "ses_esc_parent",
      agent: "executor",
      location: { directory: cwd },
    }))
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interrupts.push(sessionID)
    })
    Reflect.set(host.context.session, "wait", async () => {
      await new Promise<void>(() => {})
    })
    Reflect.set(host.context.tool, "list", async () => [
      {
        name: "subagent",
        execute: async (
          input: Record<string, unknown>,
          ctxTool: { readonly signal: AbortSignal; readonly progress: (u: Record<string, unknown>) => Promise<void> },
        ) => {
          ctxTool.signal.addEventListener("abort", () => {
            interrupts.push("tool_signal_aborted")
          }, { once: true })
          await ctxTool.progress({ sessionID: "ses_async_survivor", status: "running" })
          return {
            output: {
              sessionID: "ses_async_survivor",
              status: "running",
              output: `launched:${String(input["background"])}`,
            },
          }
        },
      },
    ])

    const port = createOpenCodeSubagentPort(host.context)
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd,
      storage: hostStorage(),
      bridge: true,
      subagentPort: port,
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
      spawnEngine: async () => ({
        alive: true,
        initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
        newSession: async (_dir, mcpServers, meta) => {
          capturedNewSessionMeta = meta
          const entry = mcpServers?.[0]
          if (entry !== undefined && "url" in entry && typeof entry.url === "string") {
            capturedBridgeUrl = entry.url
            const authHeader = Array.isArray(entry.headers)
              ? entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value
              : undefined
            if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
              capturedBridgeToken = authHeader.slice("Bearer ".length)
            }
          }
          return {
            sessionId: "agy-esc-1",
            modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          }
        },
        loadSession: async () => ({}),
        setMode: async () => {},
        setConfigOption: async () => [],
        prompt: async () => {
          promptStarted = true
          await new Promise<void>((resolve) => {
            finishPrompt = resolve
          })
          return { stopReason: "cancelled" as const, text: "", thoughts: "" }
        },
        cancel: async () => {
          finishPrompt?.()
        },
        close: async () => {
          finishPrompt?.()
        },
      }),
    })
    cleanups.push(() => driver.close())

    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "launch child" }] }]
    const { stream } = await driver.doStream({
      prompt,
      headers: {
        "x-opencode-session-id": "ses_esc_parent",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(prompt, {
        role: { agent: "build", system: "", updates: [] },
      }),
    })
    const drain = (async () => {
      const reader = stream.getReader()
      while (!(await reader.read()).done) {}
    })()

    for (let i = 0; i < 40 && !promptStarted; i += 1) await Bun.sleep(10)
    expect(promptStarted).toBe(true)
    expect(capturedBridgeUrl).toBeDefined()
    expect(capturedBridgeToken).toBeDefined()
    // Engine-session wrapV1HarnessEngine also forwards dialect.sessionMcpMeta!
    expect(capturedNewSessionMeta).toEqual({
      antigravity: { eagerMcpServers: ["opencode-bridge"] },
    })

    // Launch child even with legacy background: false — returns immediately as async background=true.
    const launchRes = parseToolJson(
      (await postMcp(capturedBridgeUrl!, capturedBridgeToken!, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "opencode_subagent",
          arguments: { agent: "executor", prompt: "long running async task", background: false },
        },
      })).json,
    )
    expect(launchRes.isError).toBe(false)
    expect(launchRes.parsed).toEqual({
      sessionID: "ses_async_survivor",
      status: "running",
      output: "launched:true",
    })

    // User presses Esc on parent session -> interrupts parent turn, NEVER interrupts already-launched async child!
    await driver.interruptSession?.("ses_esc_parent")
    await drain
    await Bun.sleep(25)
    expect(interrupts).toEqual([])
  })

  test("7. Non-throwing { status: 'error' } from host subagent tool rolls back pre-launch markBackgroundSubagent pin", async () => {
    const cwd = scratchDir("subagent-err-rollback-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const ownershipRegistry = createSessionOwnershipRegistry()
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      agent: "build",
      location: { directory: cwd },
    }))
    Reflect.set(host.context.tool, "list", async () => [
      {
        name: "subagent",
        execute: async () => ({
          output: {
            status: "error",
            output: "host refused continuation",
          },
        }),
      },
    ])

    const port = createOpenCodeSubagentPort(host.context, { ownershipRegistry })
    // 1. Freshly resumed child that was NOT previously background MUST roll back to false.
    expect(ownershipRegistry.isBackgroundSubagent("ses_err_child_new")).toBe(false)
    const errRes1 = await port.executeSubagent(
      {
        parentSessionID: "ses_err_parent",
        agent: "executor",
        description: "resume",
        prompt: "continue",
        sessionID: "ses_err_child_new",
        background: true,
      },
      new AbortController().signal,
    )
    expect(errRes1.status).toBe("error")
    expect(ownershipRegistry.isBackgroundSubagent("ses_err_child_new")).toBe(false)

    // 2. Child that WAS already background before this call MUST retain its background pin.
    ownershipRegistry.markBackgroundSubagent("ses_err_child_existing")
    const errRes2 = await port.executeSubagent(
      {
        parentSessionID: "ses_err_parent",
        agent: "executor",
        description: "resume",
        prompt: "continue",
        sessionID: "ses_err_child_existing",
        background: true,
      },
      new AbortController().signal,
    )
    expect(errRes2.status).toBe("error")
    expect(ownershipRegistry.isBackgroundSubagent("ses_err_child_existing")).toBe(true)
  })
})
