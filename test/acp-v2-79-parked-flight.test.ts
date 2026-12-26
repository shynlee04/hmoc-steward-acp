import { afterEach, describe, expect, test } from "bun:test"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import { AcpError, type AcpEvents, type LoadSessionResult, type McpServerEntry, type NewSessionResult, type PromptOutcome } from "../src/acp"
import type { HarnessEngine } from "../src/engine-port"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { createDispatchCell } from "../src/delegation/dispatch-cell"
import { createInboxSteerState } from "../src/delegation/inbox-steering"
import { createMountedEventHandler } from "../src/delegation/mounted-events"
import { handleChildSteerPrompt } from "../src/delegation/native-registration"
import { createStewardExecutionTracker } from "../src/delegation/steward-execution-tracker"
import { devinProfile } from "../src/harnesses/devin"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import {
  createNativeDelegationDriver,
  createSessionOwnershipRegistry,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  readSessionBindingDocument,
  runSyncedCompaction,
} from "../src/opencode/provider-adapter"
import type { CanonicalHarnessSession, OpenCodeSubagentPort, OpenHarnessSession } from "../src/opencode/provider-types"
import { isDriverIdleForAuthRecycle } from "../src/opencode/runtime/lifecycle"
import { createParkedFlightRegistry } from "../src/opencode/runtime/parked-flight"
import { parseTrailingToolTurn } from "../src/opencode/runtime/parked-step-prompt"
import { hasActiveSlotWork } from "../src/opencode/runtime/slot-liveness"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { createNativeObservations } from "../src/opencode/native-observations"
import { classifyBridgeCall } from "../src/opencode/runtime/mcp-bridge-session"
import { ownerScopeForChild, ownerScopeForRoot } from "../src/opencode/tool-owner"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"
import {
  assistantMsg,
  collectStream,
  createGatedStorage,
  defaultConfigOptionsForRow,
  deferred,
  PLAN_16_PROVIDER_ROWS,
  userMsg,
} from "./support/acp-v2-71-barriers"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
})

const allowAllScope = async () => ({
  kind: "resolved" as const,
  agent: "build",
  rules: [{ action: "*", resource: "*", effect: "allow" as const }],
  complete: true,
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const fnTool = (name: string): LanguageModelV3FunctionTool => ({
  type: "function",
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
})

interface CapturedMcpBridge {
  readonly url: string
  readonly token: string
}

const extractHttpBridge = (mcpServers: readonly McpServerEntry[] | undefined): CapturedMcpBridge | undefined => {
  const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
  if (entry === undefined || entry.type !== "http") return undefined
  const auth = Array.isArray(entry.headers)
    ? entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
    : ""
  const token = auth.replace(/^Bearer\s+/i, "")
  return { url: entry.url, token }
}

const postBridgeRpc = async (
  bridge: CapturedMcpBridge,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ readonly status: number; readonly raw: string; readonly json?: unknown }> => {
  const res = await fetch(bridge.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bridge.token}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  })
  const raw = await res.text()
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    json = undefined
  }
  return { status: res.status, raw, json }
}

const parseBridgeToolResult = (rpcBody: unknown): { readonly isError: boolean; readonly text: string } => {
  if (!isRecord(rpcBody) || !isRecord(rpcBody["result"])) {
    return { isError: true, text: JSON.stringify(rpcBody) }
  }
  const result = rpcBody["result"]
  const content = Array.isArray(result["content"]) ? result["content"] : []
  const text = content
    .flatMap((part) => (isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : []))
    .join("\n")
  return { isError: result["isError"] === true, text }
}

interface FakeTimer {
  readonly id: number
  readonly dueAt: number
  readonly fn: () => void
  cleared: boolean
}

const createFakeClock = (startMs = 1_000) => {
  let currentMs = startMs
  let nextId = 1
  const timers = new Map<number, FakeTimer>()
  const schedule = (fn: () => void, ms: number): (() => void) => {
    const id = nextId++
    const entry: FakeTimer = { id, dueAt: currentMs + Math.max(0, ms), fn, cleared: false }
    timers.set(id, entry)
    return () => {
      entry.cleared = true
      timers.delete(id)
    }
  }
  const advance = async (ms: number): Promise<void> => {
    const target = currentMs + ms
    for (;;) {
      let earliest: FakeTimer | undefined
      for (const timer of timers.values()) {
        if (timer.cleared || timer.dueAt > target) continue
        if (earliest === undefined || timer.dueAt < earliest.dueAt) earliest = timer
      }
      if (earliest === undefined) break
      currentMs = earliest.dueAt
      timers.delete(earliest.id)
      earliest.fn()
      await Promise.resolve()
    }
    currentMs = target
  }
  return {
    now: () => currentMs,
    schedule,
    advance,
    pendingCount: () => timers.size,
  }
}

interface ScriptedPeerHandlers {
  readonly onNewSession?: (input: {
    readonly cwd: string
    readonly mcpServers?: readonly McpServerEntry[]
    readonly events: AcpEvents
    readonly seq: number
  }) => Promise<NewSessionResult> | NewSessionResult
  readonly onLoadSession?: (input: {
    readonly sessionId: string
    readonly cwd: string
    readonly mcpServers?: readonly McpServerEntry[]
    readonly events: AcpEvents
  }) => Promise<LoadSessionResult> | LoadSessionResult
  readonly onPrompt: (input: {
    readonly sessionId: string
    readonly content: string
    readonly signal?: AbortSignal
    readonly events: AcpEvents
    readonly bridge: CapturedMcpBridge | undefined
  }) => Promise<PromptOutcome> | PromptOutcome
  readonly onCancel?: (sessionId: string) => Promise<void> | void
  readonly onClose?: () => Promise<void> | void
}

const createHttpMcpPeerOpener = (handlers: ScriptedPeerHandlers): {
  readonly openSession: OpenHarnessSession
  readonly promptCount: () => number
  readonly cancelCount: () => number
  readonly closeCount: () => number
  readonly bridges: () => readonly CapturedMcpBridge[]
} => {
  const row = PLAN_16_PROVIDER_ROWS[0]!
  let sessionSeq = 0
  let prompts = 0
  let cancels = 0
  let closes = 0
  const sessionBridges = new Map<string, CapturedMcpBridge>()
  const allBridges: CapturedMcpBridge[] = []

  const openSession: OpenHarnessSession = async ({ events }): Promise<CanonicalHarnessSession> => {
    let alive = true
    const engine: HarnessEngine = {
      get alive() {
        return alive
      },
      newSession: async (cwd, mcpServers) => {
        sessionSeq += 1
        const bridge = extractHttpBridge(mcpServers)
        const res = handlers.onNewSession !== undefined
          ? await handlers.onNewSession({ cwd, mcpServers, events, seq: sessionSeq })
          : {
              sessionId: `fs_park_${sessionSeq}`,
              modes: {
                currentModeId: row.defaultMode,
                availableModes: [{ id: row.defaultMode, name: row.defaultMode }],
              },
              configOptions: defaultConfigOptionsForRow(row, row.defaultModel, row.defaultThinking),
            }
        if (bridge !== undefined) {
          sessionBridges.set(res.sessionId, bridge)
          allBridges.push(bridge)
        }
        return res
      },
      loadSession: async (sessionId, cwd, mcpServers) => {
        const bridge = extractHttpBridge(mcpServers)
        if (bridge !== undefined) {
          sessionBridges.set(sessionId, bridge)
          allBridges.push(bridge)
        }
        if (handlers.onLoadSession !== undefined) {
          return await handlers.onLoadSession({ sessionId, cwd, mcpServers, events })
        }
        return {
          modes: {
            currentModeId: row.defaultMode,
            availableModes: [{ id: row.defaultMode, name: row.defaultMode }],
          },
          configOptions: defaultConfigOptionsForRow(row, row.defaultModel, row.defaultThinking),
        }
      },
      setConfigOption: async () => ({
        configOptions: defaultConfigOptionsForRow(row, row.defaultModel, row.defaultThinking),
      }),
      setMode: async (_sid, modeId) => ({ currentModeId: modeId }),
      prompt: async (sessionId, content, signal) => {
        prompts += 1
        const text = typeof content === "string"
          ? content
          : content.map((block) => ("text" in block ? block.text : "")).join("")
        return await handlers.onPrompt({
          sessionId,
          content: text,
          signal,
          events,
          bridge: sessionBridges.get(sessionId),
        })
      },
      cancel: async (sessionId) => {
        cancels += 1
        await handlers.onCancel?.(sessionId)
      },
      close: async () => {
        alive = false
        closes += 1
        await handlers.onClose?.()
      },
    }
    const client = createV1CanonicalClient(engine, row.profile.id, row.profile.dialect.sessionSystemPromptMeta)
    return {
      client,
      get alive() {
        return alive
      },
      provenance: { path: row.provenancePath, version: "1.0.0" },
      capabilities: {
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        initialized: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true },
          },
        },
      },
      close: client.close,
    }
  }
  return {
    openSession,
    promptCount: () => prompts,
    cancelCount: () => cancels,
    closeCount: () => closes,
    bridges: () => allBridges,
  }
}

const buildPrimaryCall = (
  sessionID: string,
  prompt: readonly LanguageModelV3Message[],
  stamp = simulatedNativeIds(devinProfile.provider),
  options?: {
    readonly abortSignal?: AbortSignal
    readonly toolChoice?: LanguageModelV3CallOptions["toolChoice"]
    readonly model?: string
  },
): LanguageModelV3CallOptions => ({
  headers: {
    "x-opencode-session-id": sessionID,
    [NATIVE_DELEGATION_KIND_HEADER]: "primary",
    ...(options?.model === undefined ? {} : { [NATIVE_DELEGATION_MODEL_HEADER]: options.model }),
  },
  prompt: [...prompt],
  providerOptions: {
    [devinProfile.provider]: {
      [NATIVE_CONSUMED_KEY]: stamp.stamp(prompt),
    },
  },
  ...(options?.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
  ...(options?.toolChoice === undefined ? {} : { toolChoice: options.toolChoice }),
})

const toolCallParts = (parts: readonly LanguageModelV3StreamPart[]) =>
  parts.filter((p): p is Extract<LanguageModelV3StreamPart, { readonly type: "tool-call" }> => p.type === "tool-call")

const finishPart = (parts: readonly LanguageModelV3StreamPart[]) =>
  parts.find((p): p is Extract<LanguageModelV3StreamPart, { readonly type: "finish" }> => p.type === "finish")

const makeToolResultMessage = (
  calls: ReadonlyArray<{ readonly callId: string; readonly toolName: string; readonly text: string; readonly isError?: boolean }>,
): LanguageModelV3Message => ({
  role: "tool",
  content: calls.map((c) => ({
    type: "tool-result" as const,
    toolCallId: c.callId,
    toolName: c.toolName,
    output: c.isError === true
      ? { type: "error-text" as const, value: c.text }
      : { type: "text" as const, value: c.text },
  })),
})

const sampleParkedTools = () => [
  {
    name: "execute",
    description: "Execute Code Mode script",
    inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  },
  {
    name: "question",
    description: "Ask the user a question",
    inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
  },
] as const

describe("ACP-V2-79 Slice 1: 6-state ParkedFlight FSM, batch window, N-step re-entry & queuedCalls", () => {
  test("Step 1 parks with finishReason tool-calls, survives Step 1 abortSignal firing post-park, resumes on Step 2 delivering HTTP tool-result, and keeps wake-first opencode_subagent direct", async () => {
    const cwd = `/tmp/acp79-s1-basic-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s1_basic"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    const ownershipRegistry = createSessionOwnershipRegistry()
    const subagentLaunches: string[] = []
    let promptSignalAborted = false

    const subagentPort: OpenCodeSubagentPort = {
      listAgents: async () => [{ id: "researcher", mode: "subagent", hidden: false, description: "Research" }],
      executeSubagent: async (input) => {
        subagentLaunches.push(input.agent)
        return { sessionID: "ses_sub_direct_1", status: "running", output: "launched" }
      },
    }

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, signal, events, bridge }) => {
        signal?.addEventListener("abort", () => {
          promptSignalAborted = true
        })
        expect(bridge).toBeDefined()
        // Wake-first opencode_subagent MUST execute directly without parking!
        const subRes = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "opencode_subagent", arguments: { agent: "researcher", prompt: "check" } },
        })
        expect(subRes.status).toBe(200)
        expect(parseBridgeToolResult(subRes.json).isError).toBe(false)

        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before park " } }, {})
        const toolRes = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "execute", arguments: { code: "return 42" } },
        })
        const parsed = parseBridgeToolResult(toolRes.json)
        events.onUpdate?.(
          sessionId,
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `got:${parsed.text}` } },
          {},
        )
        return { stopReason: "end_turn", text: `got:${parsed.text}`, thoughts: "" }
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      subagentPort,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    }, { ownershipRegistry })
    cleanups.push(() => driver.close())

    const step1Abort = new AbortController()
    const step1Prompt = [userMsg("run code mode")]
    const step1 = await collectStream(
      (await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp, { abortSignal: step1Abort.signal }))).stream,
    )
    expect(step1.errorPart).toBeUndefined()
    expect(step1.text).toBe("before park ")
    expect(subagentLaunches).toEqual(["researcher"])
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(1)
    expect(calls1[0]!.toolName).toBe("execute")
    expect(calls1[0]!.providerExecuted).not.toBe(true)
    expect(JSON.parse(calls1[0]!.input)).toEqual({ code: "return 42" })
    expect(finishPart(step1.parts)?.finishReason).toEqual({ unified: "tool-calls", raw: "tool-calls" })

    // Aborting Step 1's AbortSignal after Step 1 handed off to parked MUST NOT abort Acp.prompt!
    step1Abort.abort(new Error("step 1 closed"))
    await Bun.sleep(10)
    expect(promptSignalAborted).toBe(false)
    expect(peer.cancelCount()).toBe(0)
    const runtime = runtimeForDriver(driver)!
    expect(runtime.parkedFlights.stateOf(sessionID).phase).toBe("parked")

    const step2Prompt: LanguageModelV3Message[] = [
      ...step1Prompt,
      {
        role: "assistant",
        content: [
          { type: "text", text: "before park " },
          { type: "tool-call", toolCallId: calls1[0]!.toolCallId, toolName: "execute", input: { code: "return 42" } },
        ],
      },
      makeToolResultMessage([{ callId: calls1[0]!.toolCallId, toolName: "execute", text: "result=42" }]),
    ]
    const step2 = await collectStream(
      (await driver.doStream(buildPrimaryCall(sessionID, step2Prompt, stamp))).stream,
    )
    expect(step2.errorPart).toBeUndefined()
    expect(step2.text).toBe("got:result=42")
    expect(finishPart(step2.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
    expect(peer.promptCount()).toBe(1)
    expect(peer.bridges()).toHaveLength(1)
    expect(runtime.parkedFlights.stateOf(sessionID).phase).toBe("idle")
  })

  test("N=3 sequential multi-step re-entry runs across 4 doStream steps on a single ACP session/prompt", async () => {
    const cwd = `/tmp/acp79-s1-n3-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s1_n3"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, events, bridge }) => {
        const answers: string[] = []
        for (let step = 1; step <= 3; step += 1) {
          const res = await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: step,
            method: "tools/call",
            params: { name: "execute", arguments: { step } },
          })
          answers.push(parseBridgeToolResult(res.json).text)
        }
        const finalText = `chain:${answers.join(",")}`
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: finalText } }, {})
        return { stopReason: "end_turn", text: finalText, thoughts: "" }
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    let messages: LanguageModelV3Message[] = [userMsg("run 3 sequential steps")]
    const stepTools = [fnTool("execute"), fnTool("question")]
    for (let step = 1; step <= 3; step += 1) {
      const out = await collectStream((await driver.doStream({ ...buildPrimaryCall(sessionID, messages, stamp), tools: stepTools })).stream)
      expect(out.errorPart).toBeUndefined()
      expect(finishPart(out.parts)?.finishReason).toEqual({ unified: "tool-calls", raw: "tool-calls" })
      const calls = toolCallParts(out.parts)
      expect(calls).toHaveLength(1)
      expect(JSON.parse(calls[0]!.input)).toEqual({ step })
      messages = [
        ...messages,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: calls[0]!.toolCallId, toolName: "execute", input: { step } }],
        },
        makeToolResultMessage([{ callId: calls[0]!.toolCallId, toolName: "execute", text: `v${step}` }]),
      ]
    }
    const finalOut = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, messages, stamp))).stream)
    expect(finalOut.errorPart).toBeUndefined()
    expect(finalOut.text).toBe("chain:v1,v2,v3")
    expect(finishPart(finalOut.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
    expect(peer.promptCount()).toBe(1)
    expect(peer.bridges()).toHaveLength(1)
  })

  test("bounded 15..25ms batch-collecting window coalesces concurrent calls into one Step 1 tool-calls response", async () => {
    const cwd = `/tmp/acp79-s1-batch-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s1_batch"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    const clock = createFakeClock(10_000)
    const bothPosted = deferred<void>()

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, events, bridge }) => {
        const p1 = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { which: "first" } },
        })
        const p2 = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "question", arguments: { prompt: "second?" } },
        })
        queueMicrotask(() => bothPosted.resolve())
        const [r1, r2] = await Promise.all([p1, p2])
        const summary = `${parseBridgeToolResult(r1.json).text}+${parseBridgeToolResult(r2.json).text}`
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: summary } }, {})
        return { stopReason: "end_turn", text: summary, thoughts: "" }
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      parkedFlightTiming: {
        batchWindowMs: 20,
        now: clock.now,
        schedule: clock.schedule,
      },
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    const step1Prompt = [userMsg("batch two calls")]
    const step1Promise = collectStream((await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
    await bothPosted.promise
    // Wait until both HTTP requests have hit the bridge and entered batch-collecting
    for (let i = 0; i < 40; i += 1) {
      const st = runtime.parkedFlights.stateOf(sessionID)
      if (st.phase === "batch-collecting" && st.calls.length === 2) break
      await Bun.sleep(5)
    }
    const batchState = runtime.parkedFlights.stateOf(sessionID)
    expect(batchState.phase).toBe("batch-collecting")
    if (batchState.phase === "batch-collecting") {
      expect(batchState.calls).toHaveLength(2)
      expect(batchState.windowEndsAtMs - clock.now()).toBeGreaterThanOrEqual(15)
      expect(batchState.windowEndsAtMs - clock.now()).toBeLessThanOrEqual(25)
    }

    await clock.advance(20)
    const step1 = await step1Promise
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(2)
    expect(calls1.map((c) => c.toolName).sort()).toEqual(["execute", "question"])
    expect(finishPart(step1.parts)?.finishReason).toEqual({ unified: "tool-calls", raw: "tool-calls" })

    const step2Prompt: LanguageModelV3Message[] = [
      ...step1Prompt,
      {
        role: "assistant",
        content: calls1.map((c) => ({
          type: "tool-call" as const,
          toolCallId: c.toolCallId,
          toolName: c.toolName,
          input: JSON.parse(c.input),
        })),
      },
      makeToolResultMessage(
        calls1.map((c) => ({
          callId: c.toolCallId,
          toolName: c.toolName,
          text: c.toolName === "execute" ? "A" : "B",
        })),
      ),
    ]
    const step2 = await collectStream((await driver.doStream({ ...buildPrimaryCall(sessionID, step2Prompt, stamp), tools: [fnTool("execute"), fnTool("question")] })).stream)
    expect(step2.errorPart).toBeUndefined()
    expect(step2.text).toBe("A+B")
    expect(finishPart(step2.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
  })

  test("late bridged tools/call arriving while already parked enters queuedCalls, drains on Step 2 re-park, and settles on Step 3", async () => {
    const cwd = `/tmp/acp79-s1-queued-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s1_queued"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    const sendLateCall = deferred<void>()
    let lateCallPromise: Promise<{ readonly status: number; readonly raw: string; readonly json?: unknown }> | undefined

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, events, bridge }) => {
        const firstPromise = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { n: 1 } },
        })
        await sendLateCall.promise
        lateCallPromise = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "question", arguments: { prompt: "late?" } },
        })
        const [firstRes, secondRes] = await Promise.all([firstPromise, lateCallPromise])
        const out = `${parseBridgeToolResult(firstRes.json).text}|${parseBridgeToolResult(secondRes.json).text}`
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } }, {})
        return { stopReason: "end_turn", text: out, thoughts: "" }
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    const step1Prompt = [userMsg("queued call test")]
    const step1 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(1)
    expect(runtime.parkedFlights.stateOf(sessionID).phase).toBe("parked")

    // Fire a second tools/call while already in `parked` phase!
    sendLateCall.resolve()
    for (let i = 0; i < 40; i += 1) {
      const st = runtime.parkedFlights.stateOf(sessionID)
      if (st.phase === "parked" && st.queuedCalls.length === 1) break
      await Bun.sleep(5)
    }
    const parkedWithQueued = runtime.parkedFlights.stateOf(sessionID)
    expect(parkedWithQueued.phase).toBe("parked")
    if (parkedWithQueued.phase === "parked") {
      expect(parkedWithQueued.queuedCalls).toHaveLength(1)
      expect(parkedWithQueued.queuedCalls[0]!.toolName).toBe("question")
    }

    // Step 2 delivers Step 1's tool-result -> drains queuedCalls and re-parks!
    const step2Prompt: LanguageModelV3Message[] = [
      ...step1Prompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: calls1[0]!.toolCallId, toolName: "execute", input: { n: 1 } }],
      },
      makeToolResultMessage([{ callId: calls1[0]!.toolCallId, toolName: "execute", text: "first_ok" }]),
    ]
    const step2 = await collectStream((await driver.doStream({ ...buildPrimaryCall(sessionID, step2Prompt, stamp), tools: [fnTool("execute"), fnTool("question")] })).stream)
    expect(step2.errorPart).toBeUndefined()
    expect(finishPart(step2.parts)?.finishReason).toEqual({ unified: "tool-calls", raw: "tool-calls" })
    const calls2 = toolCallParts(step2.parts)
    expect(calls2).toHaveLength(1)
    expect(calls2[0]!.toolName).toBe("question")
    expect(runtime.parkedFlights.stateOf(sessionID).phase).toBe("parked")

    // Step 3 delivers queued call's tool-result -> finishes cleanly!
    const step3Prompt: LanguageModelV3Message[] = [
      ...step2Prompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: calls2[0]!.toolCallId, toolName: "question", input: { prompt: "late?" } }],
      },
      makeToolResultMessage([{ callId: calls2[0]!.toolCallId, toolName: "question", text: "second_ok" }]),
    ]
    const step3 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, step3Prompt, stamp))).stream)
    expect(step3.errorPart).toBeUndefined()
    expect(step3.text).toBe("first_ok|second_ok")
    expect(finishPart(step3.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
    expect(peer.promptCount()).toBe(1)
  })
})

describe("ACP-V2-79 Slice 2: Inter-step holds, TurnAuthority reuse, pending-switch identity, 120s warning & ADR-008 crash honesty", () => {
  test("holds slot liveness, idle recycle, retirement hold, ownership/runtime leases, non-explicit steer queueing, and Step-1 TurnAuthority across inter-step gap, releasing cleanly on final settle", async () => {
    const cwd = `/tmp/acp79-s2-holds-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s2_holds"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    const ownershipRegistry = createSessionOwnershipRegistry()
    const cellJournal: Record<string, unknown>[] = []

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, events, bridge }) => {
        const res = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { check: "holds" } },
        })
        const out = parseBridgeToolResult(res.json).text
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } }, {})
        return { stopReason: "end_turn", text: out, thoughts: "" }
      },
    })

    const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    const token = { gen: 1 }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      onQuiescent: () => cell.noteQuiescence(),
      onClosed: () => cell.forget(token),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    }, { ownershipRegistry })
    cleanups.push(() => driver.close())
    cell.adopt({ driver }, token, {
      resolveEndpoint: async () => undefined,
      journal: (entry) => cellJournal.push(entry),
    })

    const runtime = runtimeForDriver(driver)!
    const step1Prompt = [userMsg("check holds")]
    const step1 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(1)
    expect(finishPart(step1.parts)?.finishReason).toEqual({ unified: "tool-calls", raw: "tool-calls" })

    // Verify all inter-step holds remain strictly active while parked!
    const parkedState = runtime.parkedFlights.stateOf(sessionID)
    expect(parkedState.phase).toBe("parked")
    const step1Authority = ownershipRegistry.currentTurnAuthority(sessionID)
    expect(step1Authority?.state).toBe("active")
    const step1Gen = step1Authority!.generation

    const slot = runtime.enginePool.liveSlots()[0]!
    expect(slot).toBeDefined()
    expect(hasActiveSlotWork(runtime, slot)).toBe(true)
    expect(isDriverIdleForAuthRecycle(runtime)).toBe(false)
    expect(driver.hasRetirementHold?.()).toBe(true)
    expect(ownershipRegistry.activeStateOf(sessionID)?.activeTurn?.harness).toBe(devinProfile.id)
    expect(runtime.inFlight.get(sessionID)?.phase).toBe("executing")
    expect(runtime.activeForeignTurns.size).toBe(1)
    expect(runtime.activeOwnershipTurns.size).toBe(1)
    expect(runtime.settlingTurns.has(sessionID)).toBe(true)
    expect(runtime.sinks.size).toBe(1)

    // Idle auth/env recycle MUST be blocked while parked!
    await driver.observeAuthEpoch?.(99)
    expect(peer.closeCount()).toBe(0)
    expect(slot.session?.alive).toBe(true)

    // Mid-park hot-reload retire MUST defer driver close!
    await cell.retire(token)
    expect(cellJournal.some((e) => e["event"] === "dispatch-cell.retire" && e["deferred"] === true)).toBe(true)
    expect(runtime.closeStarted).toBe(false)
    expect(peer.closeCount()).toBe(0)

    // Non-explicit user steer prompt via handleChildSteerPrompt MUST queue!
    const steerEvent = { sessionID, delivery: "steer", prompt: { text: "inter-step user input" } }
    const stubHost = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    await handleChildSteerPrompt(
      stubHost.context,
      steerEvent,
      [{ profile: devinProfile, cell, driver }],
      ownershipRegistry,
    )
    expect(steerEvent.delivery).toBe("queue")

    // Step 2 reuses Step 1's TurnAuthority generation without allocating a new one!
    const step2Prompt: LanguageModelV3Message[] = [
      ...step1Prompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: calls1[0]!.toolCallId, toolName: "execute", input: { check: "holds" } }],
      },
      makeToolResultMessage([{ callId: calls1[0]!.toolCallId, toolName: "execute", text: "holds_ok" }]),
    ]
    const step2 = await collectStream((await driver.doStream({ ...buildPrimaryCall(sessionID, step2Prompt, stamp), tools: [fnTool("execute"), fnTool("question")] })).stream)
    expect(step2.errorPart).toBeUndefined()
    expect(step2.text).toBe("holds_ok")
    expect(finishPart(step2.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
    expect(ownershipRegistry.currentTurnAuthority(sessionID)?.generation).toBe(step1Gen)

    // All holds released after final settlement, and deferred retirement now closes cleanly!
    expect(runtime.parkedFlights.stateOf(sessionID).phase).toBe("idle")
    expect(driver.hasRetirementHold?.()).toBe(false)
    expect(ownershipRegistry.activeStateOf(sessionID)?.activeTurn).toBeUndefined()
    expect(runtime.inFlight.has(sessionID)).toBe(false)
    expect(runtime.activeForeignTurns.size).toBe(0)
    expect(runtime.activeOwnershipTurns.size).toBe(0)
    expect(runtime.settlingTurns.has(sessionID)).toBe(false)
    expect(runtime.sinks.size).toBe(0)
    for (let i = 0; i < 40 && !runtime.closeStarted; i += 1) await Bun.sleep(5)
    expect(runtime.closeStarted).toBe(true)
    await runtime.closePromise
    expect(peer.closeCount()).toBe(1)
  })

  test("pending-switch/<childSessionID> identity parks, resumes collision-freely by childSessionID, and promotes cleanly", async () => {
    const cwd = `/tmp/acp79-s2-switch-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s2_switch"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    const ownershipRegistry = createSessionOwnershipRegistry()

    // Pre-seed a binding owned by another harness so Turn 1 runs under `pending-switch/<sessionID>`!
    storage.map.set(`root-bindings/${sessionID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "cursor",
      childSessionID: sessionID,
      foreignSessionID: "fs_old_cursor_1",
      turn: 1,
      phase: "acknowledged",
      digest: "d_old",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_prev_u1"],
    })

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, events, bridge }) => {
        const res = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { switched: true } },
        })
        const out = parseBridgeToolResult(res.json).text
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } }, {})
        return { stopReason: "end_turn", text: out, thoughts: "" }
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    }, { ownershipRegistry })
    cleanups.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    const step1Prompt = [userMsg("prior"), assistantMsg("prior reply"), userMsg("switch and park")]
    const baseStamp = stamp.stamp(step1Prompt, { ids: ["msg_prev_u1", "msg_prev_a1", "msg_sw_u2"] })
    const call1: LanguageModelV3CallOptions = {
      headers: {
        "x-opencode-session-id": sessionID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      prompt: step1Prompt,
      providerOptions: {
        [devinProfile.provider]: {
          [NATIVE_CONSUMED_KEY]: {
            ...baseStamp,
            history: [
              { id: "msg_prev_u1", kind: "user" as const, text: "prior" },
              { id: "msg_prev_a1", kind: "assistant" as const, text: "prior reply" },
            ],
          },
        },
      },
    }
    const step1 = await collectStream((await driver.doStream(call1)).stream)
    expect(step1.errorPart).toBeUndefined()
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(1)

    const parked = runtime.parkedFlights.stateOf(sessionID)
    expect(parked.phase).toBe("parked")
    if (parked.phase === "parked") {
      expect(parked.identity).toEqual({
        childSessionID: sessionID,
        hostSessionId: `pending-switch/${sessionID}`,
        normalizedAccountId: "default",
      })
    }
    const step1Gen = ownershipRegistry.currentTurnAuthority(sessionID)!.generation

    const step2Prompt: LanguageModelV3Message[] = [
      ...step1Prompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: calls1[0]!.toolCallId, toolName: "execute", input: { switched: true } }],
      },
      makeToolResultMessage([{ callId: calls1[0]!.toolCallId, toolName: "execute", text: "switch_ok" }]),
    ]
    const step2 = await collectStream((await driver.doStream({ ...buildPrimaryCall(sessionID, step2Prompt, stamp), tools: [fnTool("execute"), fnTool("question")] })).stream)
    expect(step2.errorPart).toBeUndefined()
    expect(step2.text).toContain("switch_ok")
    expect(ownershipRegistry.currentTurnAuthority(sessionID)?.generation).toBe(step1Gen)

    const promoted = readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))
    expect(promoted.kind).toBe("ok")
    if (promoted.kind === "ok") {
      expect(promoted.binding.harness).toBe("devin")
      expect(promoted.binding.phase).toBe("acknowledged")
    }
  })

  test("120s CS-DBG-01 diagnostic warning logs without aborting parked flight, and Step 2 still resumes after 120s+", async () => {
    const cwd = `/tmp/acp79-s2-120s-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s2_120s"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    const clock = createFakeClock(50_000)
    const journalEntries: Record<string, unknown>[] = []

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, events, bridge }) => {
        const res = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "question", arguments: { prompt: "slow human approval" } },
        })
        const out = parseBridgeToolResult(res.json).text
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `approved:${out}` } }, {})
        return { stopReason: "end_turn", text: `approved:${out}`, thoughts: "" }
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      parkedFlightTiming: {
        batchWindowMs: 20,
        warnAfterMs: 120_000,
        now: clock.now,
        schedule: clock.schedule,
      },
      bridgeJournal: (entry) => journalEntries.push(entry),
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    const step1Prompt = [userMsg("need slow human review")]
    const step1Promise = collectStream((await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
    for (let i = 0; i < 40; i += 1) {
      if (runtime.parkedFlights.stateOf(sessionID).phase === "batch-collecting") break
      await Bun.sleep(5)
    }
    await clock.advance(20)
    const step1 = await step1Promise
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(1)

    const beforeWarn = runtime.parkedFlights.stateOf(sessionID)
    expect(beforeWarn.phase).toBe("parked")
    if (beforeWarn.phase === "parked") expect(beforeWarn.warnedAt120s).toBe(false)

    // Advance 119.999s -> no warning yet
    await clock.advance(119_999)
    expect(journalEntries.some((e) => e["event"] === "parked-flight-long-wait")).toBe(false)

    // Cross 120s -> emits CS-DBG-01 warning (`warnedAt120s: true`), ZERO abort/cancel!
    await clock.advance(1)
    const afterWarn = runtime.parkedFlights.stateOf(sessionID)
    expect(afterWarn.phase).toBe("parked")
    if (afterWarn.phase === "parked") expect(afterWarn.warnedAt120s).toBe(true)
    expect(peer.cancelCount()).toBe(0)
    const warnEntry = journalEntries.find((e) => e["event"] === "parked-flight-long-wait")
    expect(warnEntry).toBeDefined()
    expect(warnEntry?.["childSession"]).toBe(sessionID)
    expect(warnEntry?.["toolNames"]).toEqual(["question"])

    // Advance another 5 minutes (still alive!) then resume on Step 2!
    await clock.advance(300_000)
    expect(peer.cancelCount()).toBe(0)
    const step2Prompt: LanguageModelV3Message[] = [
      ...step1Prompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: calls1[0]!.toolCallId, toolName: "question", input: { prompt: "slow human approval" } }],
      },
      makeToolResultMessage([{ callId: calls1[0]!.toolCallId, toolName: "question", text: "yes" }]),
    ]
    const step2 = await collectStream((await driver.doStream({ ...buildPrimaryCall(sessionID, step2Prompt, stamp), tools: [fnTool("execute"), fnTool("question")] })).stream)
    expect(step2.errorPart).toBeUndefined()
    expect(step2.text).toBe("approved:yes")
    expect(finishPart(step2.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
  })

  test("mid-park process crash keeps durable binding on 4-value phase enum (phase: sent, zero durable parked) and adjudicates via unchanged ADR-008 Decision 28 table", async () => {
    const cwd = `/tmp/acp79-s2-crash-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s2_crash"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)

    // Verify decodeBindingDocument / readSessionBindingDocument still rejects any 5th "parked" phase!
    expect(
      readSessionBindingDocument({
        kind: "owned-trajectory",
        version: 1,
        harness: "devin",
        childSessionID: sessionID,
        foreignSessionID: "fs_invalid",
        turn: 1,
        phase: "parked",
        digest: "d",
        foreignAck: null,
      }).kind,
    ).toBe("corrupt")

    let sentTextCaptured = ""
    const peer1 = createHttpMcpPeerOpener({
      onPrompt: async ({ content, bridge }) => {
        sentTextCaptured = content
        await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { crash: true } },
        })
        return { stopReason: "end_turn", text: "never reached", thoughts: "" }
      },
    })

    const driver1 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer1.openSession,
    })
    cleanups.push(() => driver1.close())

    const step1Prompt = [userMsg("crash mid-park")]
    const step1 = await collectStream((await driver1.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
    expect(toolCallParts(step1.parts)).toHaveLength(1)

    // Durable binding on disk MUST remain phase: "sent", foreignAck: null (never "parked")!
    const storedMidPark = readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))
    expect(storedMidPark.kind).toBe("ok")
    if (storedMidPark.kind === "ok") {
      expect(storedMidPark.binding.phase).toBe("sent")
      expect(storedMidPark.binding.foreignAck).toBeNull()
    }

    // Simulate process restart: brand-new driver over the SAME durable storage (driver1's in-memory ParkedFlight is gone).
    // Row 1 exact unique tail echo on session/load -> persists phase: "accepted", foreignAck: null, pauses visibly without fabricating tool output.
    const row = PLAN_16_PROVIDER_ROWS[0]!
    let promptsAfterCrash = 0
    const peer2 = createHttpMcpPeerOpener({
      onLoadSession: ({ sessionId, events }) => {
        events.onUpdate?.(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: sentTextCaptured } }, {})
        return {
          modes: { currentModeId: row.defaultMode, availableModes: [{ id: row.defaultMode, name: row.defaultMode }] },
          configOptions: defaultConfigOptionsForRow(row, row.defaultModel, row.defaultThinking),
        }
      },
      onPrompt: async () => {
        promptsAfterCrash += 1
        return { stopReason: "end_turn", text: "unexpected", thoughts: "" }
      },
    })

    const driver2 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: storage.cloneWrapper(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer2.openSession,
    })
    cleanups.push(() => driver2.close())

    const recoveryAttempt = await collectStream(
      (await driver2.doStream(buildPrimaryCall(sessionID, [...step1Prompt, assistantMsg("paused"), userMsg("continue")], stamp))).stream,
    )
    expect(recoveryAttempt.errorPart).toBeDefined()
    expect(recoveryAttempt.errorText).toContain('phase: "accepted"')
    expect(promptsAfterCrash).toBe(0)

    const afterReconcile = readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))
    expect(afterReconcile.kind).toBe("ok")
    if (afterReconcile.kind === "ok") {
      expect(afterReconcile.binding.phase).toBe("accepted")
      expect(afterReconcile.binding.foreignAck).toBeNull()
    }
  })
})

const createSseWorkFeed = () => {
  const encoder = new TextEncoder()
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
  const ready = deferred<void>()
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controllerRef = controller
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`))
      ready.resolve()
    },
  })
  const fakeFetch: typeof globalThis.fetch = Object.assign(
    async () =>
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    { preconnect: () => {} },
  )
  return {
    fetch: fakeFetch,
    ready: ready.promise,
    push: (event: Record<string, unknown>) => {
      controllerRef?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
    },
    close: () => {
      try {
        controllerRef?.close()
      } catch {}
    },
  }
}

describe("ACP-V2-79 Slice 3: HTTP ServerResponse teardown, cancel-timeout taint, REQ-HM-07 steer finish & Seat C N-1 guards", () => {
  test("mid-park interruptSession closes both active and queued HTTP responses, cancels ACP, and rejects late Step 2", async () => {
    const cwd = `/tmp/acp79-s3-int-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s3_int"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    const sendQueued = deferred<void>()
    const httpResponses: Array<{ readonly isError: boolean; readonly text: string }> = []
    let cancelled = false
    let finishPrompt: ((outcome: PromptOutcome) => void) | undefined

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ bridge }) => {
        const p1 = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { a: 1 } },
        }).then((r) => {
          httpResponses.push(parseBridgeToolResult(r.json))
        })
        await sendQueued.promise
        const p2 = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "question", arguments: { prompt: "q2" } },
        }).then((r) => {
          httpResponses.push(parseBridgeToolResult(r.json))
        })
        const outcome = cancelled
          ? { stopReason: "cancelled", text: "", thoughts: "" }
          : await new Promise<PromptOutcome>((resolve) => {
              finishPrompt = resolve
            })
        await Promise.all([p1, p2])
        return outcome
      },
      onCancel: () => {
        cancelled = true
        finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    const step1Prompt = [userMsg("interrupt while parked")]
    const step1 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(1)

    sendQueued.resolve()
    for (let i = 0; i < 40; i += 1) {
      const st = runtime.parkedFlights.stateOf(sessionID)
      if (st.phase === "parked" && st.queuedCalls.length === 1) break
      await Bun.sleep(5)
    }

    await driver.interruptSession?.(sessionID, 1)
    expect(peer.cancelCount()).toBe(1)
    expect(httpResponses).toHaveLength(2)
    expect(httpResponses.every((r) => r.isError && r.text.includes("[TOOL_ERROR]") && r.text.includes("cancelled"))).toBe(true)

    // Late Step 2 arriving after cancel MUST be rejected cleanly with zero fresh prompt!
    const lateStep2Prompt: LanguageModelV3Message[] = [
      ...step1Prompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: calls1[0]!.toolCallId, toolName: "execute", input: { a: 1 } }],
      },
      makeToolResultMessage([{ callId: calls1[0]!.toolCallId, toolName: "execute", text: "late" }]),
    ]
    const lateStep2 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, lateStep2Prompt, stamp))).stream)
    expect(lateStep2.errorPart).toBeDefined()
    expect(lateStep2.errorText).toContain("late Step 2 rejected")
    expect(peer.promptCount()).toBe(1)
  })

  test("mid-park preemptTurn (explicitSteer: true) tears down HTTP responses with steered reason and preserves REQ-HM-07 cancel finish sealing on streaming Step 2", async () => {
    const cwd = `/tmp/acp79-s3-steer-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s3_steer"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    let parkedHttpRes: { readonly isError: boolean; readonly text: string } | undefined
    let cancelled = false
    let finishPrompt: ((outcome: PromptOutcome) => void) | undefined

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ bridge }) => {
        const res = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { steer: 1 } },
        })
        parkedHttpRes = parseBridgeToolResult(res.json)
        if (cancelled) return { stopReason: "cancelled", text: "", thoughts: "" }
        return await new Promise<PromptOutcome>((resolve) => {
          finishPrompt = resolve
        })
      },
      onCancel: () => {
        cancelled = true
        finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const step1Prompt = [userMsg("steer mid-park")]
    const step1 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(1)

    await driver.preemptTurn?.(sessionID, { emitCancelFinish: true })
    expect(peer.cancelCount()).toBe(1)
    expect(parkedHttpRes?.isError).toBe(true)
    expect(parkedHttpRes?.text).toContain("steered")

    // Also verify REQ-HM-07 zero-visible-output vs visible-output cancel finish sealing on Step 2 streaming!
    for (const emitTextOnStep2 of [false, true] as const) {
      const sid = `ses_acp79_s3_hm07_${emitTextOnStep2 ? "vis" : "empty"}`
      const step2Started = deferred<void>()
      let cancelled2 = false
      let finish2: ((outcome: PromptOutcome) => void) | undefined
      const peer2 = createHttpMcpPeerOpener({
        onPrompt: async ({ sessionId, events, bridge }) => {
          await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "execute", arguments: { step: 1 } },
          })
          if (emitTextOnStep2) {
            events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } }, {})
          }
          step2Started.resolve()
          if (cancelled2) return { stopReason: "cancelled", text: "", thoughts: "" }
          return await new Promise<PromptOutcome>((resolve) => {
            finish2 = resolve
          })
        },
        onCancel: () => {
          cancelled2 = true
          finish2?.({ stopReason: "cancelled", text: "", thoughts: "" })
        },
      })
      const driver2 = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: `${cwd}-${emitTextOnStep2}`,
        storage: createGatedStorage(),
        bridge: true,
        parkedHostTools: sampleParkedTools,
        sessionParentage: rootParentage,
        roleScope: allowAllScope,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: peer2.openSession,
      })
      cleanups.push(() => driver2.close())
      const stamp2 = simulatedNativeIds(devinProfile.provider)
      const p1 = [userMsg("hm07 check")]
      const s1 = await collectStream((await driver2.doStream(buildPrimaryCall(sid, p1, stamp2))).stream)
      const c1 = toolCallParts(s1.parts)
      const p2: LanguageModelV3Message[] = [
        ...p1,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: c1[0]!.toolCallId, toolName: "execute", input: { step: 1 } }],
        },
        makeToolResultMessage([{ callId: c1[0]!.toolCallId, toolName: "execute", text: "ok" }]),
      ]
      const s2Promise = collectStream((await driver2.doStream(buildPrimaryCall(sid, p2, stamp2))).stream)
      await step2Started.promise
      await driver2.preemptTurn?.(sid, { emitCancelFinish: true })
      const s2 = await s2Promise
      expect(finishPart(s2.parts)?.finishReason).toEqual({
        unified: emitTextOnStep2 ? "stop" : "error",
        raw: "cancelled",
      })
    }
  })

  test("mid-park compaction preemption (runSyncedCompaction + compaction doStream), forgetSession, and closeDriver tear down waiting HTTP sockets and cancel ACP", async () => {
    for (const mode of ["runSyncedCompaction", "compactionDoStream", "forgetSession", "closeDriver"] as const) {
      const cwd = `/tmp/acp79-s3-${mode}-${Math.random().toString(36).slice(2)}`
      const sessionID = `ses_acp79_s3_${mode}`
      const storage = createGatedStorage()
      const stamp = simulatedNativeIds(devinProfile.provider)
      let httpResult: { readonly isError: boolean; readonly text: string } | undefined
      let cancelled = false
      let finishPrompt: ((outcome: PromptOutcome) => void) | undefined

      const peer = createHttpMcpPeerOpener({
        onPrompt: async ({ bridge }) => {
          const res = await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "execute", arguments: { mode } },
          })
          httpResult = parseBridgeToolResult(res.json)
          if (cancelled) return { stopReason: "cancelled", text: "", thoughts: "" }
          return await new Promise<PromptOutcome>((resolve) => {
            finishPrompt = resolve
          })
        },
        onCancel: () => {
          cancelled = true
          finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
        },
      })

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage,
        bridge: true,
        parkedHostTools: sampleParkedTools,
        sessionParentage: rootParentage,
        roleScope: allowAllScope,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: peer.openSession,
      })
      cleanups.push(() => driver.close())

      const step1Prompt = [userMsg(`teardown:${mode}`)]
      const step1 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
      const calls1 = toolCallParts(step1.parts)
      expect(calls1).toHaveLength(1)

      if (mode === "runSyncedCompaction") {
        const res = await runSyncedCompaction(driver, { sessionID, pendingInputs: [] })
        expect(res).toEqual({ kind: "fallback", reason: "busy" })
        expect(httpResult?.text).toContain("compacted")
      } else if (mode === "compactionDoStream") {
        const compactStream = await collectStream(
          (await driver.doStream({
            headers: {
              "x-opencode-session-id": sessionID,
              [NATIVE_DELEGATION_KIND_HEADER]: "compaction",
            },
            prompt: step1Prompt,
          })).stream,
        )
        expect(compactStream.errorPart).toBeDefined()
        expect(httpResult?.text).toContain("compacted")
      } else if (mode === "forgetSession") {
        await driver.forgetSession?.(sessionID)
        expect(httpResult?.text).toContain("closed")
      } else {
        await driver.close()
        expect(httpResult?.text).toContain("closed")
      }
      expect(httpResult?.isError).toBe(true)
      expect(peer.cancelCount()).toBeGreaterThanOrEqual(1)
    }
  })

  test("cancel settlement timeout transitions ParkedFlight to tainted, recycles engine slot, releases holds, and rejects late Step 2", async () => {
    const prevCancelMs = process.env["HMOC_CANCEL_SETTLE_MS"]
    process.env["HMOC_CANCEL_SETTLE_MS"] = "35"
    cleanups.push(async () => {
      if (prevCancelMs === undefined) delete process.env["HMOC_CANCEL_SETTLE_MS"]
      else process.env["HMOC_CANCEL_SETTLE_MS"] = prevCancelMs
    })

    const cwd = `/tmp/acp79-s3-taint-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp79_s3_taint"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    let httpResult: { readonly isError: boolean; readonly text: string } | undefined

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ bridge }) => {
        const res = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { hang: true } },
        })
        httpResult = parseBridgeToolResult(res.json)
        // Intentionally ignore session/cancel forever to force cancel-timeout taint!
        return await new Promise<PromptOutcome>(() => {})
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    const step1Prompt = [userMsg("hang on cancel")]
    const step1 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(1)

    await driver.interruptSession?.(sessionID, 1)
    expect(peer.cancelCount()).toBe(1)
    expect(httpResult?.isError).toBe(true)

    const taintedState = runtime.parkedFlights.stateOf(sessionID)
    expect(taintedState.phase).toBe("tainted")
    expect(peer.closeCount()).toBe(1)
    expect(driver.hasRetirementHold?.()).toBe(false)
    expect(isDriverIdleForAuthRecycle(runtime)).toBe(true)

    // Late Step 2 arriving on tainted flight MUST reject cleanly without fresh admission!
    const lateStep2Prompt: LanguageModelV3Message[] = [
      ...step1Prompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: calls1[0]!.toolCallId, toolName: "execute", input: { hang: true } }],
      },
      makeToolResultMessage([{ callId: calls1[0]!.toolCallId, toolName: "execute", text: "too late" }]),
    ]
    const lateStep2 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, lateStep2Prompt, stamp))).stream)
    expect(lateStep2.errorPart).toBeDefined()
    expect(lateStep2.errorText).toContain("tainted")
    expect(peer.promptCount()).toBe(1)
  })

  test("Seat C N-1: ALL 5 terminal session.execution.* events tear down parked flights in BOTH mounted-events.ts and dispatch-cell.ts standalone fallback", async () => {
    const terminalEvents = [
      "session.execution.interrupted",
      "session.execution.failed",
      "session.execution.cancelled",
      "session.execution.deleted",
      "session.execution.succeeded",
    ] as const

    for (const surface of ["mounted-events", "dispatch-cell-standalone"] as const) {
      for (const eventType of terminalEvents) {
        const cwd = `/tmp/acp79-n1-${surface}-${eventType}-${Math.random().toString(36).slice(2)}`
        const sessionID = `ses_n1_${surface}_${eventType.split(".").at(-1)}`
        const storage = createGatedStorage()
        const stamp = simulatedNativeIds(devinProfile.provider)
        const ownershipRegistry = createSessionOwnershipRegistry()
        let httpResult: { readonly isError: boolean; readonly text: string } | undefined
        let cancelled = false
        let finishPrompt: ((outcome: PromptOutcome) => void) | undefined

        const peer = createHttpMcpPeerOpener({
          onPrompt: async ({ bridge }) => {
            const res = await postBridgeRpc(bridge!, {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "question", arguments: { prompt: "declined or exhausted" } },
            })
            httpResult = parseBridgeToolResult(res.json)
            if (cancelled) return { stopReason: "cancelled", text: "", thoughts: "" }
            return await new Promise<PromptOutcome>((resolve) => {
              finishPrompt = resolve
            })
          },
          onCancel: () => {
            cancelled = true
            finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
        })

        const driver = createNativeDelegationDriver({
          profile: devinProfile,
          cwd,
          storage,
          bridge: true,
          parkedHostTools: sampleParkedTools,
          sessionParentage: rootParentage,
          roleScope: allowAllScope,
          spawnEngine: async () => { throw new Error("unused") },
          openSession: peer.openSession,
        }, { ownershipRegistry })
        cleanups.push(() => driver.close())

        const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
        const sse = surface === "dispatch-cell-standalone" ? createSseWorkFeed() : undefined
        if (sse !== undefined) cleanups.push(async () => sse.close())
        cell.adopt(
          { driver },
          {},
          {
            resolveEndpoint: async () => (sse === undefined ? undefined : { url: "http://127.0.0.1:1" }),
            ...(sse === undefined ? {} : { fetch: sse.fetch }),
          },
        )

        const step1Prompt = [userMsg(`seat c n1 ${surface} ${eventType}`)]
        const step1 = await collectStream((await driver.doStream(buildPrimaryCall(sessionID, step1Prompt, stamp))).stream)
        expect(toolCallParts(step1.parts)).toHaveLength(1)

        if (sse !== undefined) {
          await cell.ensureWorkEvents()
          await sse.ready
        }

        if (surface === "mounted-events") {
          const tracker = createStewardExecutionTracker(new Set([devinProfile.provider]))
          const stubHost = pluginHostDouble({ storage: hostStorage(), directory: cwd })
          const mounted = createMountedEventHandler({
            sessionApi: stubHost.context.session,
            stewardProviders: new Set([devinProfile.provider]),
            ownershipRegistry,
            executionTracker: tracker,
            inboxSteerState: createInboxSteerState(),
            dispatchCells: new Set([cell]),
            promptTargets: [],
            selectionEventObservers: [],
            forkParents: new Map(),
            permissionBridge: {
              observeAsked: () => {},
              observeReplied: () => {},
              reconcile: async () => {},
            },
            activeIntegrationBridge: { handleEvent: async () => false },
          })
          await mounted.handleEvent({ type: eventType, data: { sessionID } })
        } else {
          sse!.push({ type: eventType, data: { sessionID } })
        }

        for (let i = 0; i < 60 && httpResult === undefined; i += 1) await Bun.sleep(5)
        expect(httpResult, `${surface}:${eventType} must close waiting HTTP socket`).toBeDefined()
        expect(httpResult?.isError).toBe(true)
        expect(peer.cancelCount(), `${surface}:${eventType} must send ACP session/cancel`).toBe(1)
      }
    }
  })

  test("Seat C N-1: call.toolChoice.type === 'none' fails bridged tools/call inline with [TOOL_ERROR] instead of parking on both Step 1 and Step 2", async () => {
    // 1. Step 1 with toolChoice: none -> fails inline with [TOOL_ERROR], never parks!
    const cwd1 = `/tmp/acp79-n1-none-s1-${Math.random().toString(36).slice(2)}`
    const sid1 = "ses_acp79_n1_none_s1"
    let inlineRes1: { readonly isError: boolean; readonly text: string } | undefined

    const peer1 = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, events, bridge }) => {
        const res = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { code: "1+1" } },
        })
        inlineRes1 = parseBridgeToolResult(res.json)
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished without tool" } }, {})
        return { stopReason: "end_turn", text: "finished without tool", thoughts: "" }
      },
    })
    const driver1 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwd1,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer1.openSession,
    })
    cleanups.push(() => driver1.close())

    const out1 = await collectStream(
      (await driver1.doStream(
        buildPrimaryCall(sid1, [userMsg("final step no tools")], simulatedNativeIds(devinProfile.provider), {
          toolChoice: { type: "none" },
        }),
      )).stream,
    )
    expect(out1.errorPart).toBeUndefined()
    expect(toolCallParts(out1.parts)).toHaveLength(0)
    expect(out1.text).toBe("finished without tool")
    expect(finishPart(out1.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
    expect(inlineRes1?.isError).toBe(true)
    expect(inlineRes1?.text).toContain("[TOOL_ERROR]")

    // 2. Step 1 parks -> Step 2 arrives with toolChoice: none (Agent.Info.steps exhausted) ->
    // queued call AND new Step-2 call BOTH fail inline with [TOOL_ERROR], zero re-park!
    const cwd2 = `/tmp/acp79-n1-none-s2-${Math.random().toString(36).slice(2)}`
    const sid2 = "ses_acp79_n1_none_s2"
    const stamp2 = simulatedNativeIds(devinProfile.provider)
    const sendQueued2 = deferred<void>()
    let queuedRes2: { readonly isError: boolean; readonly text: string } | undefined
    let step2ExtraRes: { readonly isError: boolean; readonly text: string } | undefined

    const peer2 = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, events, bridge }) => {
        const p1 = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { step: 1 } },
        })
        await sendQueued2.promise
        const pQueued = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "question", arguments: { prompt: "queued" } },
        })
        await p1
        queuedRes2 = parseBridgeToolResult((await pQueued).json)
        const extra = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "execute", arguments: { step: 2 } },
        })
        step2ExtraRes = parseBridgeToolResult(extra.json)
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final summary" } }, {})
        return { stopReason: "end_turn", text: "final summary", thoughts: "" }
      },
    })
    const driver2 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwd2,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer2.openSession,
    })
    cleanups.push(() => driver2.close())
    const rt2 = runtimeForDriver(driver2)!

    const p1 = [userMsg("exhaust steps")]
    const s1 = await collectStream((await driver2.doStream(buildPrimaryCall(sid2, p1, stamp2))).stream)
    const c1 = toolCallParts(s1.parts)
    expect(c1).toHaveLength(1)

    sendQueued2.resolve()
    for (let i = 0; i < 40; i += 1) {
      const st = rt2.parkedFlights.stateOf(sid2)
      if (st.phase === "parked" && st.queuedCalls.length === 1) break
      await Bun.sleep(5)
    }

    const p2: LanguageModelV3Message[] = [
      ...p1,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: c1[0]!.toolCallId, toolName: "execute", input: { step: 1 } }],
      },
      makeToolResultMessage([{ callId: c1[0]!.toolCallId, toolName: "execute", text: "s1_done" }]),
    ]
    const s2 = await collectStream(
      (await driver2.doStream({
        ...buildPrimaryCall(sid2, p2, stamp2, { toolChoice: { type: "none" } }),
        tools: [fnTool("execute"), fnTool("question")],
      })).stream,
    )
    expect(s2.errorPart).toBeUndefined()
    expect(toolCallParts(s2.parts)).toHaveLength(0)
    expect(s2.text).toBe("final summary")
    expect(finishPart(s2.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
    expect(queuedRes2?.isError).toBe(true)
    expect(queuedRes2?.text).toContain("[TOOL_ERROR]")
    expect(step2ExtraRes?.isError).toBe(true)
    expect(step2ExtraRes?.text).toContain("[TOOL_ERROR]")
  })

  test("Seat A #1 & #2: single-call parked Step 2 with mismatched toolCallId resolves via [TOOL_ERROR], and late Step 2 after peer error preserves presented foreign diagnostic", async () => {
    // 1. Seat A #1: single-call parked Step 2 with mismatched toolCallId enters resume() instead of admitInFlightOrDedupe.
    const cwd1 = `/tmp/acp79-mismatch-id-${Math.random().toString(36).slice(2)}`
    const sid1 = "ses_acp79_mismatch_id"
    const stamp1 = simulatedNativeIds(devinProfile.provider)
    let parkedCallResult: { readonly isError: boolean; readonly text: string } | undefined

    const peer1 = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        const res = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { step: 1 } },
        })
        parkedCallResult = parseBridgeToolResult(res.json)
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered_missing_id" } }, {})
        return { stopReason: "end_turn", text: "recovered_missing_id", thoughts: "" }
      },
    })
    const driver1 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwd1,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer1.openSession,
    })
    cleanups.push(() => driver1.close())

    const p1 = [userMsg("run tool")]
    const s1 = await collectStream((await driver1.doStream(buildPrimaryCall(sid1, p1, stamp1))).stream)
    const c1 = toolCallParts(s1.parts)
    expect(c1).toHaveLength(1)

    const p2WrongId: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: c1[0]!.toolCallId, toolName: "execute", input: { step: 1 } }] },
      makeToolResultMessage([{ callId: "mismatched_call_id", toolName: "execute", text: "wrong" }]),
    ]
    const s2 = await collectStream((await driver1.doStream(buildPrimaryCall(sid1, p2WrongId, stamp1))).stream)
    expect(s2.errorPart).toBeUndefined()
    expect(s2.text).toBe("recovered_missing_id")
    expect(parkedCallResult?.isError).toBe(true)
    expect(parkedCallResult?.text).toContain("[TOOL_ERROR]")
    expect(parkedCallResult?.text).toContain("Missing host tool result")

    // 2. Seat A #2: peer fails while Step 1 is parked -> late Step 2 preserves presented foreign error diagnostic.
    const cwd2 = `/tmp/acp79-crash-err-${Math.random().toString(36).slice(2)}`
    const sid2 = "ses_acp79_crash_err"
    const stamp2 = simulatedNativeIds(devinProfile.provider)
    const crashPeer = deferred<void>()

    const peer2 = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning" } }, {})
        void postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { step: 1 } },
        }).catch(() => undefined)
        await crashPeer.promise
        throw new AcpError(
          -32000,
          "Quota exceeded: upgrade your plan to continue",
          undefined,
          "prompt",
          devinProfile.dialect,
        )
      },
    })
    const driver2 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwd2,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer2.openSession,
    })
    cleanups.push(() => driver2.close())
    const rt2 = runtimeForDriver(driver2)!

    const q1 = [userMsg("run and crash")]
    const r1 = await collectStream((await driver2.doStream(buildPrimaryCall(sid2, q1, stamp2))).stream)
    const rc1 = toolCallParts(r1.parts)
    expect(rc1).toHaveLength(1)

    crashPeer.resolve()
    for (let i = 0; i < 60 && rt2.parkedFlights.stateOf(sid2).phase !== "idle"; i += 1) await Bun.sleep(5)
    expect(rt2.parkedFlights.stateOf(sid2).phase).toBe("idle")

    const q2: LanguageModelV3Message[] = [
      ...q1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: rc1[0]!.toolCallId, toolName: "execute", input: { step: 1 } }] },
      makeToolResultMessage([{ callId: rc1[0]!.toolCallId, toolName: "execute", text: "late_ok" }]),
    ]
    const r2 = await collectStream((await driver2.doStream(buildPrimaryCall(sid2, q2, stamp2))).stream)
    expect(r2.errorPart).toBeDefined()
    const errText = r2.errorPart?.error instanceof Error ? r2.errorPart.error.message : String(r2.errorPart?.error ?? "")
    expect(errText).toContain("devin acp -32000")
    expect(errText).toContain("Quota exceeded: upgrade your plan to continue")

    // Pass 2 P-REGR-1a: fresh user prompt after an abandoned failed parked flight clears recentlyTerminated instead of bricking Turn 3+.
    const q3Abandoned: LanguageModelV3Message[] = [...q2, userMsg("fresh follow-up after crash")]
    expect(rt2.parkedFlights.inspectIncomingStep(sid2, q3Abandoned)).toEqual({ kind: "none" })

    // Pass 2 P-REGR-1b: post-resume Step 2 ACP error on a streaming flight never records recentlyTerminated or bricks Turn 3+.
    const cwd3 = `/tmp/acp79-step2-err-${Math.random().toString(36).slice(2)}`
    const sid3 = "ses_acp79_step2_err"
    const stamp3 = simulatedNativeIds(devinProfile.provider)
    let promptCount3 = 0
    const peer3 = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        promptCount3 += 1
        if (promptCount3 === 1) {
          events.onUpdate?.(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "starting" } }, {})
          const res = await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "execute", arguments: { step: 1 } },
          })
          expect(res.status).toBe(200)
          throw new AcpError(-32000, "Transient rate-limit during Step 2", undefined, "prompt", devinProfile.dialect)
        }
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 3 recovered!" } }, {})
        return { stopReason: "end_turn", text: "Turn 3 recovered!", thoughts: "" }
      },
    })
    const driver3 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwd3,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer3.openSession,
    })
    cleanups.push(() => driver3.close())
    const rt3 = runtimeForDriver(driver3)!
    const s3q1 = [userMsg("run step 1")]
    const s3r1 = await collectStream((await driver3.doStream(buildPrimaryCall(sid3, s3q1, stamp3))).stream)
    const s3c1 = toolCallParts(s3r1.parts)
    expect(s3c1).toHaveLength(1)
    const s3q2: LanguageModelV3Message[] = [
      ...s3q1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: s3c1[0]!.toolCallId, toolName: "execute", input: { step: 1 } }] },
      makeToolResultMessage([{ callId: s3c1[0]!.toolCallId, toolName: "execute", text: "step1_ok" }]),
    ]
    const s3r2 = await collectStream((await driver3.doStream(buildPrimaryCall(sid3, s3q2, stamp3))).stream)
    expect(s3r2.errorPart).toBeDefined()
    const s3q3: LanguageModelV3Message[] = [...s3q2, userMsg("please try again")]
    expect(rt3.parkedFlights.inspectIncomingStep(sid3, s3q3)).toEqual({ kind: "none" })
    const s3r3 = await collectStream((await driver3.doStream(buildPrimaryCall(sid3, s3q3, stamp3))).stream)
    // Turn 3 enters normal ADR-008 admission (never rejected by recentlyTerminated or repeating Step 2's transient error).
    const s3r3Err = s3r3.errorPart?.error instanceof Error ? s3r3.errorPart.error.message : String(s3r3.errorPart?.error ?? "")
    expect(s3r3Err).not.toMatch(/parked flight|Transient rate-limit/i)
  })
})

describe("Plan 18 Wave 1: Rule B cross-step sealing, guarded FSM, switch bridge isolation, ring + media, 1x usage, HTTP disconnect, and Step-2 tool filtering", () => {
  test("R-02 + N-01 (F-02 Rule B): cross-step run_command and held subagent spawn-ack close cleanly at park with non-error handoffs, emit nothing on re-park, and settle atomically via <id>::step<K>", async () => {
    // 1. Unit proof on createNativeObservations covering run_command, held subagent spawn-ack, re-park idempotence, settleHeldParts, and flushUnsettled.
    const obs = createNativeObservations({
      identity: { childSessionID: "ses_rb_1", foreignSessionID: "for_rb_1", turn: 1 },
      profile: devinProfile,
    })
    const cmdStart = obs.observe({
      event: "call",
      toolCallId: "cmd_1",
      name: "exec",
      status: "in_progress",
      data: { kind: "execute", status: "in_progress", rawInput: { command: "sleep 5" } },
    })
    expect(cmdStart.kind === "accepted" ? cmdStart.parts.map((p) => p.type) : []).toEqual(["tool-call"])

    const subSpawn = obs.observe(
      {
        event: "call",
        toolCallId: "sub_1",
        name: "subagent",
        status: "completed",
        data: { kind: "other", status: "completed", rawInput: { agent: "researcher" } },
      },
      true,
    )
    expect(subSpawn.kind === "accepted" ? subSpawn.parts.map((p) => p.type) : []).toEqual(["tool-call"])

    const unfinished = obs.observe({
      event: "call",
      toolCallId: "cmd_unsettled",
      name: "exec",
      status: "in_progress",
      data: { kind: "execute", status: "in_progress", rawInput: { command: "tail -f" } },
    })
    expect(unfinished.kind === "accepted" ? unfinished.parts.map((p) => p.type) : []).toEqual(["tool-call"])

    // First park boundary: emits non-error step-handoff tool-result for all 3 open calls (0 unmatched tool-calls left in Step 1).
    const handoffs1 = obs.sealForStepPark()
    expect(handoffs1).toHaveLength(3)
    for (const h of handoffs1) {
      expect(h.type).toBe("tool-result")
      expect(h.isError).toBe(false)
      expect(h.result).toEqual({ type: "text", value: "continued in next step" })
      const meta = Reflect.get(h.providerMetadata?.[devinProfile.provider] ?? {}, devinProfile.observation.metaKey)
      expect(isRecord(meta) ? meta["stepDetached"] : undefined).toBe(true)
    }

    // Second intermediate re-park: detached entries emit NOTHING!
    expect(obs.sealForStepPark()).toHaveLength(0)

    // Detached run_command settles on Step 3 -> emits atomic fresh paired [tool-call(steward:detached:1:cmd_1), tool-result(steward:detached:1:cmd_1)]!
    const cmdDone = obs.observe({
      event: "update",
      toolCallId: "cmd_1",
      status: "completed",
      data: { status: "completed", rawOutput: { stdout: "finished" } },
    })
    expect(cmdDone.kind).toBe("accepted")
    if (cmdDone.kind === "accepted") {
      expect(cmdDone.parts.map((p) => p.type)).toEqual(["tool-call", "tool-result"])
      expect(cmdDone.parts[0]!.toolCallId).toBe("steward:detached:1:cmd_1")
      expect(cmdDone.parts[1]!.toolCallId).toBe("steward:detached:1:cmd_1")
    }

    // Detached held subagent settles via settleHeldParts -> emits atomic paired [tool-call(steward:detached:2:sub_1), tool-result(steward:detached:2:sub_1)]!
    const subDone = obs.settleHeldParts("sub_1", { state: "completed", output: "subagent findings", childSessionIDs: ["ses_child_1"] })
    expect(subDone.map((p) => p.type)).toEqual(["tool-call", "tool-result"])
    expect(subDone[0]!.toolCallId).toBe("steward:detached:2:sub_1")
    expect(subDone[1]!.toolCallId).toBe("steward:detached:2:sub_1")

    // Remaining detached cmd_unsettled flushed at turn end -> emits atomic paired [tool-call(steward:detached:3:cmd_unsettled), tool-result(steward:detached:3:cmd_unsettled)]!
    const flushed = obs.flushUnsettled()
    expect(flushed.map((p) => p.type)).toEqual(["tool-call", "tool-result"])
    expect(flushed[0]!.toolCallId).toBe("steward:detached:3:cmd_unsettled")
    expect(flushed[1]!.toolCallId).toBe("steward:detached:3:cmd_unsettled")

    // 2. End-to-end driver proof: Step 1 closes open run_command before parked tool-call + finish, Step 2 emits paired ::step1 completion!
    const cwd = `/tmp/acp79-w1-ruleb-${Math.random().toString(36).slice(2)}`
    const sid = "ses_acp79_w1_ruleb"
    const stamp = simulatedNativeIds(devinProfile.provider)
    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        events.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "bg_cmd", name: "exec", kind: "execute", status: "in_progress", rawInput: { command: "echo hi" } }, {})
        const res = await postBridgeRpc(bridge!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { step: 1 } } })
        expect(res.status).toBe(200)
        events.onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "bg_cmd", status: "completed", rawOutput: { stdout: "hi" } }, {})
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all paired" } }, {})
        return { stopReason: "end_turn", text: "all paired", thoughts: "" }
      },
    })
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("cross-step cmd")]
    const s1 = await collectStream((await driver.doStream(buildPrimaryCall(sid, p1, stamp))).stream)
    const s1OpenCallIdx = s1.parts.findIndex((p) => p.type === "tool-call" && p.toolCallId === "bg_cmd")
    const s1HandoffIdx = s1.parts.findIndex((p) => p.type === "tool-result" && p.toolCallId === "bg_cmd")
    const s1ParkedCallIdx = s1.parts.findIndex((p) => p.type === "tool-call" && p.providerExecuted !== true)
    expect(s1OpenCallIdx).toBeGreaterThanOrEqual(0)
    expect(s1HandoffIdx).toBeGreaterThan(s1OpenCallIdx)
    expect(s1ParkedCallIdx).toBeGreaterThan(s1HandoffIdx)

    const parkedCall = toolCallParts(s1.parts)[0]!
    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: parkedCall.toolCallId, toolName: parkedCall.toolName, input: {} }] },
      makeToolResultMessage([{ callId: parkedCall.toolCallId, toolName: parkedCall.toolName, text: "ok" }]),
    ]
    const s2 = await collectStream((await driver.doStream(buildPrimaryCall(sid, p2, stamp))).stream)
    const s2CmdParts = s2.parts.filter(
      (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" | "tool-result" }> =>
        (p.type === "tool-call" || p.type === "tool-result") && p.toolCallId.startsWith("steward:detached:") && p.toolCallId.endsWith(":bg_cmd"),
    )
    expect(s2CmdParts.map((p) => p.type)).toEqual(["tool-call", "tool-result"])
    expect(s2CmdParts[0]!.toolCallId).toBe(s2CmdParts[1]!.toolCallId)
  })

  test("R-03 + N-06: already-aborted Step 2, synchronous re-entrant enqueueToolCall, and synchronous cancel during resolveHttpResponse obey monotonic FSM; flushBuffered accounts visible output", async () => {
    const clock = createFakeClock()
    const registry = createParkedFlightRegistry({ timing: { now: clock.now, schedule: clock.schedule, batchWindowMs: 10 } })

    // 1. Already-aborted Step 2 with queued call enters cancelling and never reverts to streaming/parked.
    const sid1 = "ses_r03_aborted"
    const flightAbort1 = new AbortController()
    const handle1 = registry.beginFlight({
      identity: { childSessionID: sid1, hostSessionId: sid1, normalizedAccountId: "default" },
      foreignSessionID: "for_r03_1",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: flightAbort1,
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    const closedReasons: string[] = []
    const step1Stream = handle1.createInitialStepStream(new AbortController().signal, () => {})
    const drain1 = collectStream(step1Stream)
    expect(registry.enqueueToolCall(sid1, sid1, { callId: "c1", toolName: "execute", resolveHttpResponse: () => {}, closeHttpResponse: (r) => closedReasons.push(r) })).toBe("accepted")
    await clock.advance(15)
    await drain1
    expect(registry.stateOf(sid1).phase).toBe("parked")
    expect(registry.enqueueToolCall(sid1, sid1, { callId: "q1", toolName: "question", resolveHttpResponse: () => {}, closeHttpResponse: (r) => closedReasons.push(r) })).toBe("accepted")

    const abortedStep2 = new AbortController()
    abortedStep2.abort(new Error("already aborted"))
    const step2Prompt: LanguageModelV3Message[] = [userMsg("hi"), makeToolResultMessage([{ callId: "c1", toolName: "execute", text: "ok" }])]
    const decision1 = registry.inspectIncomingStep(sid1, step2Prompt)
    expect(decision1.kind).toBe("resume")
    if (decision1.kind === "resume") {
      const out = await collectStream(decision1.resume({ call: { prompt: step2Prompt }, stepSignal: abortedStep2.signal }))
      expect(out.errorPart).toBeDefined()
    }
    expect(registry.stateOf(sid1).phase).toBe("cancelling")
    expect(closedReasons).toContain("cancelled")

    // 2. Synchronous re-entrant enqueueToolCall during priorCall.resolveHttpResponse is captured and re-parked; buffered visible parts call onVisibleOutput (N-06)!
    const sid2 = "ses_r03_reentrant"
    let visibleCalls = 0
    const handle2 = registry.beginFlight({
      identity: { childSessionID: sid2, hostSessionId: sid2, normalizedAccountId: "default" },
      foreignSessionID: "for_r03_2",
      authorityGen: 2,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => { visibleCalls += 1 },
      onStepAttached: () => { visibleCalls = 0 },
      cancelFromStep: async () => {},
    })
    const drain2 = collectStream(handle2.createInitialStepStream(new AbortController().signal, () => {}))
    expect(
      registry.enqueueToolCall(sid2, sid2, {
        callId: "c2",
        toolName: "execute",
        resolveHttpResponse: () => {
          registry.enqueueToolCall(sid2, sid2, {
            callId: "c2_sync_reentrant",
            toolName: "question",
            resolveHttpResponse: () => {},
            closeHttpResponse: () => {},
          })
        },
        closeHttpResponse: () => {},
      }),
    ).toBe("accepted")
    await clock.advance(15)
    await drain2
    // Buffer a visible text part while parked -> flushBuffered MUST invoke onVisibleOutput() on Step 2!
    handle2.enqueue({ type: "text-delta", id: "t1", delta: "buffered visible text" })
    const p2Prompt: LanguageModelV3Message[] = [userMsg("hi"), makeToolResultMessage([{ callId: "c2", toolName: "execute", text: "ok" }])]
    const decision2 = registry.inspectIncomingStep(sid2, p2Prompt)
    expect(decision2.kind).toBe("resume")
    if (decision2.kind === "resume") {
      const out2 = await collectStream(decision2.resume({ call: { prompt: p2Prompt }, stepSignal: new AbortController().signal }))
      expect(toolCallParts(out2.parts).map((c) => c.toolCallId)).toEqual(["c2_sync_reentrant"])
      expect(visibleCalls).toBeGreaterThan(0)
      expect(registry.stateOf(sid2).phase).toBe("parked")
    }

    // 2b. STD-07: buffered text visibility on Step 2 with ZERO re-parked tool calls accounts exact onVisibleOutput()!
    const sid2b = "ses_std07_buffered_only"
    let bufferedOnlyVisibleCalls = 0
    const handle2b = registry.beginFlight({
      identity: { childSessionID: sid2b, hostSessionId: sid2b, normalizedAccountId: "default" },
      foreignSessionID: "for_std07_2b",
      authorityGen: 20,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => { bufferedOnlyVisibleCalls += 1 },
      onStepAttached: () => { bufferedOnlyVisibleCalls = 0 },
      cancelFromStep: async () => {},
    })
    const drain2b = collectStream(handle2b.createInitialStepStream(new AbortController().signal, () => {}))
    expect(registry.enqueueToolCall(sid2b, sid2b, { callId: "c2b", toolName: "execute", resolveHttpResponse: () => {}, closeHttpResponse: () => {} })).toBe("accepted")
    await clock.advance(15)
    await drain2b
    // Buffer exactly 1 visible text-delta while parked, with zero queued calls on Step 2.
    handle2b.enqueue({ type: "text-delta", id: "t_only", delta: "only buffered text" })
    const p2bPrompt: LanguageModelV3Message[] = [userMsg("hi"), makeToolResultMessage([{ callId: "c2b", toolName: "execute", text: "ok" }])]
    const dec2b = registry.inspectIncomingStep(sid2b, p2bPrompt)
    expect(dec2b.kind).toBe("resume")
    if (dec2b.kind === "resume") {
      const s2b = dec2b.resume({ call: { prompt: p2bPrompt }, stepSignal: new AbortController().signal })
      expect(bufferedOnlyVisibleCalls).toBe(1)
      expect(registry.stateOf(sid2b).phase).toBe("streaming")
      handle2b.closeActiveStepStream()
      const out2b = await collectStream(s2b)
      expect(out2b.parts.filter((p) => p.type === "tool-call")).toHaveLength(0)
      expect(out2b.text).toBe("only buffered text")
      expect(bufferedOnlyVisibleCalls).toBe(1)
    }

    // 3. STD-07 + SPEC-05: synchronous beginCancel inside priorCall.resolveHttpResponse settles stream boundedly WITHOUT reader.cancel()!
    const sid3 = "ses_r03_sync_cancel"
    const handle3 = registry.beginFlight({
      identity: { childSessionID: sid3, hostSessionId: sid3, normalizedAccountId: "default" },
      foreignSessionID: "for_r03_3",
      authorityGen: 3,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    const drain3 = collectStream(handle3.createInitialStepStream(new AbortController().signal, () => {}))
    expect(
      registry.enqueueToolCall(sid3, sid3, {
        callId: "c3",
        toolName: "execute",
        resolveHttpResponse: () => {
          registry.beginCancel(sid3, "cancelled", 100)
        },
        closeHttpResponse: () => {},
      }),
    ).toBe("accepted")
    await clock.advance(15)
    await drain3
    const p3Prompt: LanguageModelV3Message[] = [userMsg("hi"), makeToolResultMessage([{ callId: "c3", toolName: "execute", text: "ok" }])]
    const decision3 = registry.inspectIncomingStep(sid3, p3Prompt)
    expect(decision3.kind).toBe("resume")
    if (decision3.kind === "resume") {
      const out3 = await collectStream(decision3.resume({ call: { prompt: p3Prompt }, stepSignal: new AbortController().signal }))
      expect(out3.errorPart).toBeDefined()
    }
    expect(registry.stateOf(sid3).phase).toBe("cancelling")
  })

  test("R-05: superseded canonical bridge is rejected during pending-switch/<child> without injecting into replacement flight", async () => {
    const cwd = `/tmp/acp79-w1-r05-${Math.random().toString(36).slice(2)}`
    const sid = "ses_acp79_w1_r05"
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    let turnNum = 0
    let canonicalBridge: CapturedMcpBridge | undefined
    let staleAttemptRes: { readonly isError: boolean; readonly text: string } | undefined

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        turnNum += 1
        if (turnNum === 1) {
          canonicalBridge = bridge
          events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "t1" } }, {})
          return { stopReason: "end_turn", text: "t1", thoughts: "" }
        }
        // During pending-switch flight, attempt a rogue tools/call on the superseded canonical bridge!
        const staleRpc = await postBridgeRpc(canonicalBridge!, {
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "execute", arguments: { stale: true } },
        })
        staleAttemptRes = parseBridgeToolResult(staleRpc.json)
        // Meanwhile the pending-switch bridge works cleanly!
        const liveRpc = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 100,
          method: "tools/call",
          params: { name: "execute", arguments: { switchLive: true } },
        })
        const liveParsed = parseBridgeToolResult(liveRpc.json)
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `sw:${liveParsed.text}` } }, {})
        return { stopReason: "end_turn", text: `sw:${liveParsed.text}`, thoughts: "" }
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("turn 1 canonical")]
    const out1 = await collectStream((await driver.doStream(buildPrimaryCall(sid, p1, stamp))).stream)
    expect(out1.text).toBe("t1")
    expect(canonicalBridge).toBeDefined()

    // Trigger a trajectory switch (`pending-switch/<sid>`) while the superseded canonical bridge is still live at `<sid>`!
    storage.map.set(`root-bindings/${sid}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "cursor",
      childSessionID: sid,
      foreignSessionID: "fs_old_cursor_r05",
      turn: 1,
      phase: "acknowledged",
      digest: "d_old_r05",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_r05_u1"],
    })
    const p2: LanguageModelV3Message[] = [...p1, assistantMsg("t1"), userMsg("turn 2 switch")]
    const baseStamp = stamp.stamp(p2, { ids: ["msg_r05_u1", "msg_r05_a1", "msg_r05_u2"] })
    const switchCall: LanguageModelV3CallOptions = {
      headers: {
        "x-opencode-session-id": sid,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      prompt: p2,
      providerOptions: {
        [devinProfile.provider]: {
          [NATIVE_CONSUMED_KEY]: {
            ...baseStamp,
            history: [
              { id: "msg_r05_u1", kind: "user" as const, text: "turn 1 canonical" },
              { id: "msg_r05_a1", kind: "assistant" as const, text: "t1" },
            ],
          },
        },
      },
    }
    const s2Step1 = await collectStream((await driver.doStream(switchCall)).stream)
    expect(s2Step1.errorPart).toBeUndefined()
    expect(staleAttemptRes?.isError).toBe(true)
    expect(staleAttemptRes?.text).toContain("no longer active")
    const calls = toolCallParts(s2Step1.parts)
    expect(calls).toHaveLength(1)

    const p2Step2: LanguageModelV3Message[] = [
      ...p2,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: calls[0]!.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: calls[0]!.toolCallId, toolName: "execute", text: "switch_ok" }]),
    ]
    const s2Step2 = await collectStream((await driver.doStream({ ...switchCall, prompt: p2Step2 })).stream)
    expect(s2Step2.text).toContain("sw:switch_ok")
  })

  test("R-06 + R-12 + N-12: bounded recentlyTerminated ring survives replacement beginFlight (A-success -> B-cancel -> C-park -> delayed B), skips trailing media attachments, and exhaustively decodes outputs", async () => {
    const clock = createFakeClock()
    const registry = createParkedFlightRegistry({ timing: { now: clock.now, schedule: clock.schedule, batchWindowMs: 10 } })
    const sid = "ses_r06_ring"

    // Flight B parks and gets cancelled -> callB enters recentlyTerminated ring.
    const hB = registry.beginFlight({
      identity: { childSessionID: sid, hostSessionId: sid, normalizedAccountId: "default" },
      foreignSessionID: "for_B",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    const drainB = collectStream(hB.createInitialStepStream(new AbortController().signal, () => {}))
    registry.enqueueToolCall(sid, sid, { callId: "callB", toolName: "execute", resolveHttpResponse: () => {}, closeHttpResponse: () => {} })
    await clock.advance(15)
    await drainB
    registry.beginCancel(sid, "cancelled", 100)
    registry.completeFlight(sid, 1)

    // Replacement Flight C starts and parks with callC -> ring MUST survive beginFlight!
    const hC = registry.beginFlight({
      identity: { childSessionID: sid, hostSessionId: sid, normalizedAccountId: "default" },
      foreignSessionID: "for_C",
      authorityGen: 2,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    const drainC = collectStream(hC.createInitialStepStream(new AbortController().signal, () => {}))
    let resolvedC = ""
    registry.enqueueToolCall(sid, sid, {
      callId: "callC",
      toolName: "execute",
      resolveHttpResponse: (r) => { resolvedC = r.text },
      closeHttpResponse: () => {},
    })
    await clock.advance(15)
    await drainC
    expect(registry.stateOf(sid).phase).toBe("parked")

    // Delayed Step 2 for cancelled callB (even with trailing OpenCode media attachment user message!) is REJECTED without disturbing Flight C!
    const delayedBWithMedia: LanguageModelV3Message[] = [
      userMsg("flight B"),
      makeToolResultMessage([{ callId: "callB", toolName: "execute", text: "late B" }]),
      {
        role: "user",
        content: [
          { type: "text", text: "Attached media from tool result:" },
          { type: "file", mediaType: "image/png", data: "Zm9v" },
        ],
      },
    ]
    expect(registry.inspectIncomingStep(sid, delayedBWithMedia)).toMatchObject({ kind: "reject", reason: "terminated" })
    expect(registry.stateOf(sid).phase).toBe("parked")

    // Fresh user turn carrying historical callA & callB results is NOT rejected!
    const freshAfterHistory: LanguageModelV3Message[] = [
      userMsg("turn A"),
      makeToolResultMessage([{ callId: "callA", toolName: "execute", text: "okA" }]),
      assistantMsg("done A"),
      userMsg("turn B"),
      makeToolResultMessage([{ callId: "callB", toolName: "execute", text: "late B" }]),
      assistantMsg("cancelled"),
      userMsg("brand new question"),
    ]
    expect(registry.inspectIncomingStep(sid, freshAfterHistory)).toEqual({ kind: "none" })

    // Step 2 for Flight C still resumes cleanly!
    const step2C: LanguageModelV3Message[] = [
      ...freshAfterHistory,
      makeToolResultMessage([{ callId: "callC", toolName: "execute", text: "okC" }]),
    ]
    const decisionC = registry.inspectIncomingStep(sid, step2C)
    expect(decisionC.kind).toBe("resume")
    if (decisionC.kind === "resume") {
      const s = decisionC.resume({ call: { prompt: step2C }, stepSignal: new AbortController().signal })
      const reader = s.getReader()
      await reader.read()
      await reader.cancel()
    }
    expect(resolvedC).toBe("okC")

    // N-12: exhaustive decodeToolResultOutput via parseTrailingToolTurn across content variants (file-id, image-file-id, custom).
    const parsed = parseTrailingToolTurn([
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "n12_content",
            toolName: "execute",
            output: {
              type: "content",
              value: [
                { type: "text", text: "hello" },
                { type: "file-id", fileId: "f_1" },
                { type: "image-file-id", fileId: "img_2" },
                { type: "custom" },
              ],
            },
          },
        ],
      },
    ])
    expect(parsed.trailingResultsById.get("n12_content")).toEqual({
      text: "hello\n[file-id:f_1]\n[image-file-id:img_2]\n[custom]",
      isError: false,
    })
  })

  test("R-11 (F-06): intermediate park finish emits emptyUsage() and cumulative usage lands once on final turn finish (1x sum)", async () => {
    const cwd = `/tmp/acp79-w1-r11-${Math.random().toString(36).slice(2)}`
    const sid = "ses_acp79_w1_r11"
    const stamp = simulatedNativeIds(devinProfile.provider)
    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        events.onUpdate?.(sessionId, { sessionUpdate: "usage_update" }, { inputTokens: 100, outputTokens: 40 })
        await postBridgeRpc(bridge!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { step: 1 } } })
        events.onUpdate?.(sessionId, { sessionUpdate: "usage_update" }, { inputTokens: 150, outputTokens: 60 })
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
        return { stopReason: "end_turn", text: "done", thoughts: "" }
      },
    })
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("check usage")]
    const s1 = await collectStream((await driver.doStream(buildPrimaryCall(sid, p1, stamp))).stream)
    const f1 = finishPart(s1.parts)
    expect(f1?.finishReason).toEqual({ unified: "tool-calls", raw: "tool-calls" })
    expect(f1?.usage.inputTokens.total).toBeUndefined()
    expect(f1?.usage.outputTokens.total).toBeUndefined()

    const c1 = toolCallParts(s1.parts)[0]!
    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: c1.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: c1.toolCallId, toolName: "execute", text: "ok" }]),
    ]
    const s2 = await collectStream((await driver.doStream(buildPrimaryCall(sid, p2, stamp))).stream)
    const f2 = finishPart(s2.parts)
    expect(f2?.finishReason.unified).toBe("stop")
    const totalInput = (f1?.usage.inputTokens.total ?? 0) + (f2?.usage.inputTokens.total ?? 0)
    const totalOutput = (f1?.usage.outputTokens.total ?? 0) + (f2?.usage.outputTokens.total ?? 0)
    expect(totalInput).toBe(150)
    expect(totalOutput).toBe(60)
  })

  test("R-13: HTTP peer abort mid-park settles server waitDone, journals parked-flight-client-disconnected, and fails Step 2 cleanly", async () => {
    const cwd = `/tmp/acp79-w1-r13-${Math.random().toString(36).slice(2)}`
    const sid = "ses_acp79_w1_r13"
    const stamp = simulatedNativeIds(devinProfile.provider)
    const httpAbort = new AbortController()
    const disconnectedJournaled = deferred<void>()
    let releasePrompt: (() => void) | undefined

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ bridge }) => {
        try {
          await postBridgeRpc(
            bridge!,
            { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { abortMe: true } } },
            httpAbort.signal,
          )
        } catch {
          // Expected abort on peer HTTP disconnect!
        }
        await new Promise<void>((resolve) => { releasePrompt = resolve })
        return { stopReason: "cancelled", text: "", thoughts: "" }
      },
      onCancel: () => { releasePrompt?.() },
    })

    const journalEvents: Array<Record<string, unknown>> = []
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      bridgeJournal: (entry) => {
        journalEvents.push(entry)
        if (entry["event"] === "parked-flight-client-disconnected") disconnectedJournaled.resolve()
      },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("peer disconnects")]
    const s1 = await collectStream((await driver.doStream(buildPrimaryCall(sid, p1, stamp))).stream)
    const c1 = toolCallParts(s1.parts)[0]!
    expect(c1).toBeDefined()

    // Abort the waiting HTTP client mid-park!
    httpAbort.abort(new Error("peer socket closed"))
    await Promise.race([
      disconnectedJournaled.promise,
      Bun.sleep(1000).then(() => { throw new Error("timed out waiting for parked-flight-client-disconnected") }),
    ])
    expect(journalEvents.some((e) => e["event"] === "parked-flight-client-disconnected" && e["callId"] === c1.toolCallId)).toBe(true)

    // Step 2 fails explicitly with disconnect error instead of silently discarding results and hanging!
    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: c1.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: c1.toolCallId, toolName: "execute", text: "nobody listening" }]),
    ]
    const s2 = await collectStream((await driver.doStream(buildPrimaryCall(sid, p2, stamp))).stream)
    expect(s2.errorPart).toBeDefined()
    const errMsg = s2.errorPart?.error instanceof Error ? s2.errorPart.error.message : String(s2.errorPart?.error ?? "")
    expect(errMsg).toContain("disconnected")
    releasePrompt?.()
  })

  test("R-17 (F-08): Step 2 re-filters queuedCalls against live call.tools, rejecting removed queued tool inline with [TOOL_ERROR] and updating bridge to -32601", async () => {
    const cwd = `/tmp/acp79-w1-r17-${Math.random().toString(36).slice(2)}`
    const sid = "ses_acp79_w1_r17"
    const stamp = simulatedNativeIds(devinProfile.provider)
    const step1Parked = deferred<void>()
    let queuedQuestionResult: { readonly isError: boolean; readonly text: string } | undefined
    let postRemovalRpc: unknown

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        const firstCall = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { step: 1 } },
        })
        await step1Parked.promise
        // Enqueue `question` into queuedCalls while Step 1 is already parked!
        const secondCall = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "question", arguments: { q: "removed on step 2" } },
        })
        await firstCall
        const secondRes = await secondCall
        queuedQuestionResult = parseBridgeToolResult(secondRes.json)
        // Subsequent call to removed `question` MUST return JSON-RPC -32601!
        const thirdRes = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "question", arguments: { q: "after removal" } },
        })
        postRemovalRpc = thirdRes.json
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "r17 ok" } }, {})
        return { stopReason: "end_turn", text: "r17 ok", thoughts: "" }
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createGatedStorage(),
      bridge: true,
      listHostTools: async () => [
        { id: "execute", codemode: false },
        { id: "question", codemode: false },
      ],
      listHostMcpServers: async () => [],
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("step 2 removes question")]
    const s1 = await collectStream(
      (await driver.doStream({ ...buildPrimaryCall(sid, p1, stamp), tools: [fnTool("execute"), fnTool("question")] })).stream,
    )
    const c1 = toolCallParts(s1.parts)
    expect(c1).toHaveLength(1)
    expect(c1[0]!.toolName).toBe("execute")

    step1Parked.resolve()
    const rt = runtimeForDriver(driver)!
    for (let i = 0; i < 40; i += 1) {
      const st = rt.parkedFlights.stateOf(sid)
      if (st.phase === "parked" && st.queuedCalls.length === 1) break
      await Bun.sleep(5)
    }

    // Step 2 drops `question` from call.tools (only `execute` remains)!
    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: c1[0]!.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: c1[0]!.toolCallId, toolName: "execute", text: "exec_ok" }]),
    ]
    const s2 = await collectStream(
      (await driver.doStream({ ...buildPrimaryCall(sid, p2, stamp), tools: [fnTool("execute")] })).stream,
    )
    // Removed `question` MUST NOT be emitted as a native Step-2 tool-call!
    expect(toolCallParts(s2.parts)).toHaveLength(0)
    expect(s2.text).toBe("r17 ok")
    expect(queuedQuestionResult?.isError).toBe(true)
    expect(queuedQuestionResult?.text).toContain("[TOOL_ERROR]")
    expect(queuedQuestionResult?.text).toContain("no longer available")
    expect(postRemovalRpc).toEqual({ jsonrpc: "2.0", id: 3, error: { code: -32601, message: "Unknown tool: question" } })
  })

  test("STD-03: exclusive park-generation reservation blocks concurrent Step 2, prevents stale epoch consumption of B, and never calls setParkedTools on replacement bridge", async () => {
    // 1. Registry-level: concurrent second Step 2 rejected as `reserved`, and stale epoch-1 reservation cannot consume epoch-2 call B.
    const clock = createFakeClock()
    const registry = createParkedFlightRegistry({ timing: { now: clock.now, schedule: clock.schedule, batchWindowMs: 10 } })
    const sid = "ses_std03_epoch"
    const handle = registry.beginFlight({
      identity: { childSessionID: sid, hostSessionId: sid, normalizedAccountId: "default" },
      foreignSessionID: "for_std03",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    let callAResolved: string | undefined
    let callBResolved: string | undefined
    const drain1 = collectStream(handle.createInitialStepStream(new AbortController().signal, () => {}))
    expect(registry.enqueueToolCall(sid, sid, {
      callId: "call_A",
      toolName: "execute",
      resolveHttpResponse: (res) => { callAResolved = res.text },
      closeHttpResponse: () => {},
    })).toBe("accepted")
    await clock.advance(15)
    await drain1
    expect(registry.enqueueToolCall(sid, sid, {
      callId: "call_B",
      toolName: "question",
      resolveHttpResponse: (res) => { callBResolved = res.text },
      closeHttpResponse: () => {},
    })).toBe("accepted")

    const promptA: LanguageModelV3Message[] = [userMsg("go"), makeToolResultMessage([{ callId: "call_A", toolName: "execute", text: "A_ok" }])]
    const first = registry.inspectIncomingStep(sid, promptA)
    expect(first.kind).toBe("resume")
    if (first.kind !== "resume") return

    // Concurrent second Step 2 while first holds reservation MUST be rejected cleanly!
    const concurrent = registry.inspectIncomingStep(sid, promptA)
    expect(concurrent).toMatchObject({ kind: "reject", reason: "reserved" })

    // If first fails pre-commit and releases reservation, second can deliver A and re-park B (epoch 2).
    first.releaseReservation()
    const second = registry.inspectIncomingStep(sid, promptA)
    expect(second.kind).toBe("resume")
    if (second.kind !== "resume") return
    const s2 = await collectStream(second.resume({ call: { prompt: promptA }, stepSignal: new AbortController().signal }))
    expect(callAResolved).toBe("A_ok")
    expect(toolCallParts(s2.parts).map((c) => c.toolCallId)).toEqual(["call_B"])
    expect(callBResolved).toBeUndefined()

    // Stale first reservation attempting to resume now MUST NOT consume B or fail B with missing result!
    expect(first.isReservationValid()).toBe(false)
    const staleOut = await collectStream(first.resume({ call: { prompt: promptA }, stepSignal: new AbortController().signal }))
    expect(staleOut.errorPart).toBeDefined()
    expect(callBResolved).toBeUndefined()
    expect(registry.stateOf(sid).phase).toBe("parked")

    // Genuine Step 3 for B still delivers cleanly!
    const promptB: LanguageModelV3Message[] = [userMsg("go"), makeToolResultMessage([{ callId: "call_B", toolName: "question", text: "B_ok" }])]
    const third = registry.inspectIncomingStep(sid, promptB)
    expect(third.kind).toBe("resume")
    if (third.kind === "resume") {
      const s3 = third.resume({ call: { prompt: promptB }, stepSignal: new AbortController().signal })
      expect(callBResolved).toBe("B_ok")
      handle.closeActiveStepStream()
      await collectStream(s3)
    }

    // 2. Driver-level replacement-flight variation: delayed first Step-2 metadata read MUST NOT call setParkedTools on replacement bridge!
    const cwd = `/tmp/acp79-std03-repl-${Math.random().toString(36).slice(2)}`
    const dSid = "ses_acp79_std03_repl"
    const stamp = simulatedNativeIds(devinProfile.provider)
    const gateStep2Meta = deferred<void>()
    let step2MetaEntered = false
    let promptTurn = 0
    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        promptTurn += 1
        const turnNo = promptTurn
        const rpc = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: turnNo,
          method: "tools/call",
          params: { name: "execute", arguments: { turnNo } },
        })
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `turn-${turnNo}:${rpc.status}` } }, {})
        return { stopReason: "end_turn", text: `turn-${turnNo}`, thoughts: "" }
      },
    })
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: async ({ call }) => {
        const isFirstFlightStep2 =
          !step2MetaEntered &&
          call?.prompt.some((msg) => msg.role === "tool") === true
        if (isFirstFlightStep2) {
          step2MetaEntered = true
          // Delay Step 2 of Flight 1 until Flight 2 has already replaced it!
          await gateStep2Meta.promise
          return []
        }
        return sampleParkedTools()
      },
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("flight 1")]
    const s1 = await collectStream((await driver.doStream({ ...buildPrimaryCall(dSid, p1, stamp), tools: [fnTool("execute")] })).stream)
    const f1Call = toolCallParts(s1.parts)[0]!

    // Launch delayed Step 2 for Flight 1 (reserves Flight 1, pauses on gateStep2Meta).
    const p1Step2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: f1Call.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: f1Call.toolCallId, toolName: "execute", text: "f1_res" }]),
    ]
    const delayedStep2Promise = driver.doStream({ ...buildPrimaryCall(dSid, p1Step2, stamp), tools: [fnTool("execute")] })
    for (let i = 0; i < 40 && !step2MetaEntered; i += 1) await Bun.sleep(5)
    expect(step2MetaEntered).toBe(true)

    // Cancel Flight 1 and start replacement Flight 2 on the same session!
    await driver.interruptSession?.(dSid)
    const rt = runtimeForDriver(driver)!
    for (let i = 0; i < 40 && rt.parkedFlights.isActiveFor(dSid); i += 1) await Bun.sleep(5)

    const p2 = [userMsg("flight 2 replacement")]
    const f2Step1 = await collectStream((await driver.doStream({ ...buildPrimaryCall(dSid, p2, stamp), tools: [fnTool("execute")] })).stream)
    const f2Call = toolCallParts(f2Step1.parts)[0]!
    expect(f2Call.toolName).toBe("execute")

    // Spy on replacement bridge's setParkedTools before waking stale Flight-1 Step 2!
    const f2Identity = rt.parkedFlights.identityOf(dSid)!
    const replacementBridge = rt.mcpBridges.get(f2Identity.hostSessionId)!
    let replacementMutated = false
    const origSetParked = replacementBridge.setParkedTools?.bind(replacementBridge)
    Reflect.set(replacementBridge, "setParkedTools", (tools: Parameters<NonNullable<typeof replacementBridge.setParkedTools>>[0]) => {
      replacementMutated = true
      origSetParked?.(tools)
    })

    // Release delayed Flight-1 Step 2: MUST reject stale reservation and NEVER call setParkedTools on replacement bridge!
    gateStep2Meta.resolve()
    const staleRes = await collectStream((await delayedStep2Promise).stream)
    expect(staleRes.errorPart).toBeDefined()
    expect(replacementMutated).toBe(false)
    expect(rt.parkedFlights.stateOf(dSid).phase).toBe("parked")

    // Cleanly conclude Flight 2!
    const p2Step2: LanguageModelV3Message[] = [
      ...p2,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: f2Call.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: f2Call.toolCallId, toolName: "execute", text: "f2_ok" }]),
    ]
    const f2Final = await collectStream((await driver.doStream({ ...buildPrimaryCall(dSid, p2Step2, stamp), tools: [fnTool("execute")] })).stream)
    expect(f2Final.errorPart).toBeUndefined()
  })

  test("STD-06 + SPEC-03: settleHeld is removed, emittedHostCallId persists across duplicate-ID child owners, and detached IDs never collide with foreign raw IDs", () => {
    const obs = createNativeObservations({
      identity: { childSessionID: "ses_spec03", foreignSessionID: "for_spec03", turn: 1 },
      profile: devinProfile,
    })
    // STD-06: legacy single-part settleHeld wrapper is completely deleted.
    expect("settleHeld" in obs).toBe(false)
    expect(typeof obs.settleHeldParts).toBe("function")

    // SPEC-03 (a): two unresolved child owners with identical raw ID `"same"` across park handoff.
    const childScope1 = ownerScopeForChild("default", "for_spec03", "unresolved:1", "child_1")
    const childScope2 = ownerScopeForChild("default", "for_spec03", "unresolved:2", "child_2")
    const c1 = obs.observe(
      {
        event: "call",
        toolCallId: "same",
        name: "exec",
        status: "in_progress",
        data: { kind: "execute", status: "in_progress", rawInput: { cmd: "one" } },
      },
      false,
      childScope1,
    )
    expect(c1.kind).toBe("accepted")
    const c1CallId = c1.kind === "accepted" ? c1.parts[0]!.toolCallId : ""
    expect(c1CallId).toBe("same")

    // Adding a second unresolved child owner with the SAME raw ID must NEVER mutate child-1's emittedHostCallId!
    const c2 = obs.observe(
      {
        event: "call",
        toolCallId: "same",
        name: "exec",
        status: "in_progress",
        data: { kind: "execute", status: "in_progress", rawInput: { cmd: "two" } },
      },
      false,
      childScope2,
    )
    expect(c2.kind).toBe("accepted")
    const c2CallId = c2.kind === "accepted" ? c2.parts[0]!.toolCallId : ""
    expect(c2CallId).not.toBe(c1CallId)

    const handoffs = obs.sealForStepPark()
    expect(handoffs.map((h) => h.toolCallId)).toEqual([c1CallId, c2CallId])

    // SPEC-03 (b): foreign raw IDs `"cmd::step1"` and `"steward:detached:1:cmd"` cannot collide with detached `"cmd"`.
    const obs2 = createNativeObservations({
      identity: { childSessionID: "ses_spec03_b", foreignSessionID: "for_spec03_b", turn: 1 },
      profile: devinProfile,
    })
    obs2.observe({ event: "call", toolCallId: "cmd", name: "exec", status: "in_progress", data: { kind: "execute", status: "in_progress", rawInput: { cmd: "a" } } })
    const rawStepLike = obs2.observe({ event: "call", toolCallId: "cmd::step1", name: "exec", status: "in_progress", data: { kind: "execute", status: "in_progress", rawInput: { cmd: "b" } } })
    const rawPrefixed = obs2.observe({ event: "call", toolCallId: "steward:detached:1:cmd", name: "exec", status: "in_progress", data: { kind: "execute", status: "in_progress", rawInput: { cmd: "c" } } })
    const stepLikeId = rawStepLike.kind === "accepted" ? rawStepLike.parts[0]!.toolCallId : ""
    const prefixedId = rawPrefixed.kind === "accepted" ? rawPrefixed.parts[0]!.toolCallId : ""
    expect(prefixedId).toBe("steward:wire:steward:detached:1:cmd")

    obs2.sealForStepPark()
    const cmdSettled = obs2.observe({ event: "update", toolCallId: "cmd", status: "completed", data: { status: "completed", rawOutput: "done" } })
    const detachedId = cmdSettled.kind === "accepted" ? cmdSettled.parts[0]!.toolCallId : ""
    expect(detachedId).toBe("steward:detached:1:cmd")
    expect(new Set([detachedId, stepLikeId, prefixedId]).size).toBe(3)
  })

  test("SPEC-04: real doStream Step 2 omitting call.tools (undefined) delivers A, refreshes bridge to [], and rejects queued B inline with [TOOL_ERROR]", async () => {
    const cwd = `/tmp/acp79-spec04-${Math.random().toString(36).slice(2)}`
    const sid = "ses_acp79_spec04"
    const stamp = simulatedNativeIds(devinProfile.provider)
    const step1Parked = deferred<void>()
    let queuedBResult: { readonly isError: boolean; readonly text: string } | undefined
    let postRefreshRpc: unknown

    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        const firstCall = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { step: 1 } },
        })
        await step1Parked.promise
        const secondCall = postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "question", arguments: { q: "step 2 omits tools" } },
        })
        await firstCall
        queuedBResult = parseBridgeToolResult((await secondCall).json)
        postRefreshRpc = (await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "question", arguments: { q: "post refresh" } },
        })).json
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "spec04 ok" } }, {})
        return { stopReason: "end_turn", text: "spec04 ok", thoughts: "" }
      },
    })

    // Real call.tools mode (parkedHostTools OMITTED / undefined)!
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createGatedStorage(),
      bridge: true,
      listHostTools: async () => [
        { id: "execute", codemode: false },
        { id: "question", codemode: false },
      ],
      listHostMcpServers: async () => [],
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("step 2 omits call.tools")]
    const s1 = await collectStream(
      (await driver.doStream({ ...buildPrimaryCall(sid, p1, stamp), tools: [fnTool("execute"), fnTool("question")] })).stream,
    )
    const c1 = toolCallParts(s1.parts)
    expect(c1).toHaveLength(1)

    step1Parked.resolve()
    const rt = runtimeForDriver(driver)!
    for (let i = 0; i < 40; i += 1) {
      const st = rt.parkedFlights.stateOf(sid)
      if (st.phase === "parked" && st.queuedCalls.length === 1) break
      await Bun.sleep(5)
    }

    // Step 2 OMITS `tools` completely (`call.tools === undefined`)!
    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: c1[0]!.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: c1[0]!.toolCallId, toolName: "execute", text: "A_delivered" }]),
    ]
    const s2 = await collectStream((await driver.doStream(buildPrimaryCall(sid, p2, stamp))).stream)
    expect(toolCallParts(s2.parts)).toHaveLength(0)
    expect(s2.text).toBe("spec04 ok")
    expect(queuedBResult?.isError).toBe(true)
    expect(queuedBResult?.text).toContain("[TOOL_ERROR]")
    expect(queuedBResult?.text).toContain("no longer available")
    expect(postRefreshRpc).toEqual({ jsonrpc: "2.0", id: 3, error: { code: -32601, message: "Unknown tool: question" } })
  })

  test("SPEC-05: monotonic cancellation holds across onClientDisconnect cancel, multi-call batch resolveHttpResponse cancel, and pre-aborted createInitialStepStream", async () => {
    const clock = createFakeClock()

    // (a) onClientDisconnect synchronously calling beginCancel MUST keep phase `cancelling` (never revert to `parked` or `batch-collecting`).
    let regA!: ReturnType<typeof createParkedFlightRegistry>
    regA = createParkedFlightRegistry({
      timing: { now: clock.now, schedule: clock.schedule, batchWindowMs: 10 },
      onClientDisconnect: ({ identity }) => {
        regA.beginCancel(identity.childSessionID, "cancelled", 0)
      },
    })
    const sidA = "ses_spec05_a"
    const handleA = regA.beginFlight({
      identity: { childSessionID: sidA, hostSessionId: sidA, normalizedAccountId: "default" },
      foreignSessionID: "for_spec05_a",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    const drainA = collectStream(handleA.createInitialStepStream(new AbortController().signal, () => {}))
    expect(regA.enqueueToolCall(sidA, sidA, { callId: "a1", toolName: "execute", resolveHttpResponse: () => {}, closeHttpResponse: () => {} })).toBe("accepted")
    await clock.advance(15)
    await drainA
    expect(regA.stateOf(sidA).phase).toBe("parked")
    expect(regA.markClientDisconnected(sidA, sidA, "a1")).toBe(true)
    expect(regA.stateOf(sidA).phase).toBe("cancelling")

    // (b) Multi-call batch [c1, c2]: if c1.resolveHttpResponse cancels flight, c2.resolveHttpResponse MUST NOT run!
    const regB = createParkedFlightRegistry({ timing: { now: clock.now, schedule: clock.schedule, batchWindowMs: 10 } })
    const sidB = "ses_spec05_b"
    const handleB = regB.beginFlight({
      identity: { childSessionID: sidB, hostSessionId: sidB, normalizedAccountId: "default" },
      foreignSessionID: "for_spec05_b",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    let c2Resolved = false
    const c2Closed: string[] = []
    const drainB = collectStream(handleB.createInitialStepStream(new AbortController().signal, () => {}))
    expect(regB.enqueueToolCall(sidB, sidB, {
      callId: "b1",
      toolName: "execute",
      resolveHttpResponse: () => { regB.beginCancel(sidB, "cancelled", 0) },
      closeHttpResponse: () => {},
    })).toBe("accepted")
    expect(regB.enqueueToolCall(sidB, sidB, {
      callId: "b2",
      toolName: "question",
      resolveHttpResponse: () => { c2Resolved = true },
      closeHttpResponse: (reason) => { c2Closed.push(reason) },
    })).toBe("accepted")
    await clock.advance(15)
    await drainB
    const promptB: LanguageModelV3Message[] = [
      userMsg("batch"),
      makeToolResultMessage([
        { callId: "b1", toolName: "execute", text: "ok1" },
        { callId: "b2", toolName: "question", text: "ok2" },
      ]),
    ]
    const decB = regB.inspectIncomingStep(sidB, promptB)
    expect(decB.kind).toBe("resume")
    if (decB.kind === "resume") {
      const outB = await collectStream(decB.resume({ call: { prompt: promptB }, stepSignal: new AbortController().signal }))
      expect(outB.errorPart).toBeDefined()
    }
    expect(c2Resolved).toBe(false)
    expect(c2Closed).toContain("cancelled")
    expect(regB.stateOf(sidB).phase).toBe("cancelling")

    // (c) Pre-aborted createInitialStepStream enters `cancelling`, skips onStepAttached, leaves hasLiveStepController() false, and closes cleanly.
    const regC = createParkedFlightRegistry({ timing: { now: clock.now, schedule: clock.schedule, batchWindowMs: 10 } })
    const sidC = "ses_spec05_c"
    const flightAbortC = new AbortController()
    let stepAttachedCalled = false
    let onStartCalled = false
    const handleC = regC.beginFlight({
      identity: { childSessionID: sidC, hostSessionId: sidC, normalizedAccountId: "default" },
      foreignSessionID: "for_spec05_c",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: flightAbortC,
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      onStepAttached: () => { stepAttachedCalled = true },
      cancelFromStep: async () => {},
    })
    const preAborted = new AbortController()
    preAborted.abort(new Error("already aborted step 1"))
    const sC = handleC.createInitialStepStream(preAborted.signal, () => { onStartCalled = true })
    expect(stepAttachedCalled).toBe(false)
    expect(onStartCalled).toBe(true)
    expect(flightAbortC.signal.aborted).toBe(true)
    expect(handleC.hasLiveStepController()).toBe(false)
    expect(handleC.canAcceptParts()).toBe(false)
    expect(regC.stateOf(sidC).phase).toBe("cancelling")
    const outC = await collectStream(sC)
    expect(outC.parts).toEqual([])
  })

  test("SPEC-06 + SPEC-07: mixed [stale, current] trailing tool results reject stale-first, and synthetic media skipping matches exact OpenCode 2.6.7 envelope only", async () => {
    const clock = createFakeClock()
    const registry = createParkedFlightRegistry({ timing: { now: clock.now, schedule: clock.schedule, batchWindowMs: 10 } })
    const sid = "ses_spec06_07"

    // Flight 1 cancelled with stale_id
    const h1 = registry.beginFlight({
      identity: { childSessionID: sid, hostSessionId: sid, normalizedAccountId: "default" },
      foreignSessionID: "for_1",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    const d1 = collectStream(h1.createInitialStepStream(new AbortController().signal, () => {}))
    registry.enqueueToolCall(sid, sid, { callId: "stale_id", toolName: "execute", resolveHttpResponse: () => {}, closeHttpResponse: () => {} })
    await clock.advance(15)
    await d1
    registry.beginCancel(sid, "cancelled", 0)
    registry.completeFlight(sid, 1)

    // Flight 2 parked with current_id
    const h2 = registry.beginFlight({
      identity: { childSessionID: sid, hostSessionId: sid, normalizedAccountId: "default" },
      foreignSessionID: "for_2",
      authorityGen: 2,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    const d2 = collectStream(h2.createInitialStepStream(new AbortController().signal, () => {}))
    registry.enqueueToolCall(sid, sid, { callId: "current_id", toolName: "execute", resolveHttpResponse: () => {}, closeHttpResponse: () => {} })
    await clock.advance(15)
    await d2

    // SPEC-06: mixed `[stale_id, current_id]` MUST reject as `terminated` without reserving or touching current_id!
    const mixedPrompt: LanguageModelV3Message[] = [
      userMsg("mixed"),
      makeToolResultMessage([
        { callId: "stale_id", toolName: "execute", text: "late" },
        { callId: "current_id", toolName: "execute", text: "fresh" },
      ]),
    ]
    expect(registry.inspectIncomingStep(sid, mixedPrompt)).toMatchObject({ kind: "reject", reason: "terminated" })
    expect(registry.stateOf(sid).phase).toBe("parked")

    // SPEC-07 negative controls: genuine file-only user turn and user prose starting with header phrase MUST NOT be skipped!
    const baseToolTurn: LanguageModelV3Message[] = [
      userMsg("hi"),
      makeToolResultMessage([{ callId: "current_id", toolName: "execute", text: "ok" }]),
    ]
    const fileOnlyUser: LanguageModelV3Message = {
      role: "user",
      content: [{ type: "file", mediaType: "image/png", data: "ZmFrZQ==" }],
    }
    const proseUser: LanguageModelV3Message = {
      role: "user",
      content: [{ type: "text", text: "Attached media from tool result is missing, try again" }],
    }
    const proseWithFileUser: LanguageModelV3Message = {
      role: "user",
      content: [
        { type: "text", text: "Attached media from tool result is missing, try again" },
        { type: "file", mediaType: "image/png", data: "ZmFrZQ==" },
      ],
    }
    const headerOnlyUser: LanguageModelV3Message = {
      role: "user",
      content: [{ type: "text", text: "Attached media from tool result:" }],
    }
    const exactMediaUser: LanguageModelV3Message = {
      role: "user",
      content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", mediaType: "image/png", data: "ZmFrZQ==" },
      ],
    }
    expect(parseTrailingToolTurn([...baseToolTurn, fileOnlyUser]).hasTrailingToolTurn).toBe(false)
    expect(parseTrailingToolTurn([...baseToolTurn, proseUser]).hasTrailingToolTurn).toBe(false)
    expect(parseTrailingToolTurn([...baseToolTurn, proseWithFileUser]).hasTrailingToolTurn).toBe(false)
    expect(parseTrailingToolTurn([...baseToolTurn, headerOnlyUser]).hasTrailingToolTurn).toBe(false)
    expect(registry.inspectIncomingStep(sid, [...baseToolTurn, fileOnlyUser]).kind).toBe("none")
    expect(registry.inspectIncomingStep(sid, [...baseToolTurn, proseUser]).kind).toBe("none")
    expect(parseTrailingToolTurn([...baseToolTurn, exactMediaUser]).hasTrailingToolTurn).toBe(true)
    const exactDecision = registry.inspectIncomingStep(sid, [...baseToolTurn, exactMediaUser])
    expect(exactDecision.kind).toBe("resume")
    if (exactDecision.kind === "resume") exactDecision.releaseReservation()
  })

  test("Pass 2 STD-03 + STD-03-reg: reentrant inspectIncomingStep rejected during resolveHttpResponse, replayed consumed A never fails re-parked B, and stale Step-2 MCP inventory cannot overwrite replacement collision state", async () => {
    // 1. STD-03 (a): synchronous re-entry calling inspectIncomingStep inside priorCall.resolveHttpResponse -> rejected as `reserved`.
    const clock = createFakeClock()
    const registry = createParkedFlightRegistry({ timing: { now: clock.now, schedule: clock.schedule, batchWindowMs: 10 } })
    const sid = "ses_p2_std03"
    const handle = registry.beginFlight({
      identity: { childSessionID: sid, hostSessionId: sid, normalizedAccountId: "default" },
      foreignSessionID: "for_p2_std03",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    let aCallbackCount = 0
    let reentrantDecision: ReturnType<typeof registry.inspectIncomingStep> | undefined
    let bResolved: string | undefined
    const promptA: LanguageModelV3Message[] = [userMsg("go"), makeToolResultMessage([{ callId: "call_A", toolName: "execute", text: "A_ok" }])]
    const drain1 = collectStream(handle.createInitialStepStream(new AbortController().signal, () => {}))
    registry.enqueueToolCall(sid, sid, {
      callId: "call_A",
      toolName: "execute",
      resolveHttpResponse: () => {
        aCallbackCount += 1
        reentrantDecision = registry.inspectIncomingStep(sid, promptA)
      },
      closeHttpResponse: () => {},
    })
    await clock.advance(15)
    await drain1
    // Queue B before Step 2 so Step 2 re-parks B at epoch 2.
    registry.enqueueToolCall(sid, sid, {
      callId: "call_B",
      toolName: "question",
      resolveHttpResponse: (res) => { bResolved = res.text },
      closeHttpResponse: () => {},
    })
    const dec2 = registry.inspectIncomingStep(sid, promptA)
    expect(dec2.kind).toBe("resume")
    if (dec2.kind !== "resume") return
    const out2 = await collectStream(dec2.resume({ call: { prompt: promptA }, stepSignal: new AbortController().signal }))
    expect(aCallbackCount).toBe(1)
    expect(reentrantDecision).toMatchObject({ kind: "reject", reason: "reserved" })
    expect(toolCallParts(out2.parts).map((c) => c.toolCallId)).toEqual(["call_B"])
    expect(bResolved).toBeUndefined()

    // 2. STD-03 (b): resubmitting already-consumed call_A after B re-parked MUST reject cleanly without touching or failing B!
    const replayDecision = registry.inspectIncomingStep(sid, promptA)
    expect(replayDecision).toMatchObject({ kind: "reject", reason: "consumed" })
    expect(bResolved).toBeUndefined()
    expect(registry.stateOf(sid).phase).toBe("parked")

    // Genuine Step 3 for B still delivers cleanly!
    const promptB: LanguageModelV3Message[] = [userMsg("go"), makeToolResultMessage([{ callId: "call_B", toolName: "question", text: "B_ok" }])]
    const dec3 = registry.inspectIncomingStep(sid, promptB)
    expect(dec3.kind).toBe("resume")
    if (dec3.kind === "resume") {
      const s3 = dec3.resume({ call: { prompt: promptB }, stepSignal: new AbortController().signal })
      expect(bResolved).toBe("B_ok")
      handle.closeActiveStepStream()
      await collectStream(s3)
    }

    // 3. STD-03-reg: delayed stale Step-2 MCP inventory read returning `[]` MUST NOT overwrite replacement flight's `["opencode-bridge"]` collision state!
    const cwd = `/tmp/acp79-p2-std03reg-${Math.random().toString(36).slice(2)}`
    const dSid = "ses_p2_std03reg"
    const stamp = simulatedNativeIds(devinProfile.provider)
    const gateStaleList = deferred<readonly string[]>()
    let step1Completed = false
    let staleGated = false
    let turnNum = 0
    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        turnNum += 1
        const t = turnNum
        await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: t,
          method: "tools/call",
          params: { name: "execute", arguments: { t } },
        })
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok-${t}` } }, {})
        return { stopReason: "end_turn", text: `ok-${t}`, thoughts: "" }
      },
    })
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      listHostMcpServers: async () => {
        if (!step1Completed) return []
        if (!staleGated) {
          staleGated = true
          return await gateStaleList.promise
        }
        return ["opencode-bridge"]
      },
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("turn 1")]
    const s1 = await collectStream((await driver.doStream({ ...buildPrimaryCall(dSid, p1, stamp), tools: [fnTool("execute")] })).stream)
    const f1Call = toolCallParts(s1.parts)[0]!
    step1Completed = true

    // Start delayed Step 2 for Flight 1 (paused on gateStaleList).
    const p1Step2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: f1Call.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: f1Call.toolCallId, toolName: "execute", text: "r1" }]),
    ]
    const delayedStep2 = driver.doStream({ ...buildPrimaryCall(dSid, p1Step2, stamp), tools: [fnTool("execute")] })
    for (let i = 0; i < 40 && !staleGated; i += 1) await Bun.sleep(5)
    expect(staleGated).toBe(true)

    // Cancel Flight 1 and start replacement Flight 2 which observes `["opencode-bridge"]`!
    await driver.interruptSession?.(dSid)
    const rt = runtimeForDriver(driver)!
    for (let i = 0; i < 40 && rt.parkedFlights.isActiveFor(dSid); i += 1) await Bun.sleep(5)

    const p2 = [userMsg("turn 2 replacement")]
    const s2 = await collectStream((await driver.doStream({ ...buildPrimaryCall(dSid, p2, stamp), tools: [fnTool("execute")] })).stream)
    const f2Call = toolCallParts(s2.parts)[0]!
    expect(rt.cachedHostMcpState).toEqual({ kind: "known", servers: ["opencode-bridge"] })

    // Release delayed stale Step-2 inventory read returning `[]` — MUST NOT overwrite `["opencode-bridge"]`!
    gateStaleList.resolve([])
    const staleOut = await collectStream((await delayedStep2).stream)
    expect(staleOut.errorPart).toBeDefined()
    expect(rt.cachedHostMcpState).toEqual({ kind: "known", servers: ["opencode-bridge"] })
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: [rt.parkedFlights.identityOf(dSid)!.hostSessionId],
        call: { name: "mcp__opencode-bridge__execute", rawInput: { code: "1" } },
      }),
    ).toMatchObject({ kind: "fail-closed", reason: "ambient-bridge-collision" })

    // Cleanly settle Flight 2.
    const p2Step2: LanguageModelV3Message[] = [
      ...p2,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: f2Call.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: f2Call.toolCallId, toolName: "execute", text: "r2" }]),
    ]
    const s2Done = await collectStream((await driver.doStream({ ...buildPrimaryCall(dSid, p2Step2, stamp), tools: [fnTool("execute")] })).stream)
    expect(s2Done.errorPart).toBeUndefined()
  })

  test("Pass 2 SPEC-03 + SPEC-04 + SPEC-05: child-first/root-second ID collision proof, parkedHostTools empty Step-2 snapshot fail-closed, remaining rejected queued calls closed on mid-loop cancel, and flightAbort guard blocks re-park", async () => {
    // 1. SPEC-03: unresolved child `"same"` arriving BEFORE root `"same"` across park handoff stays strictly distinct!
    const obs = createNativeObservations({
      identity: { childSessionID: "ses_p2_spec03", foreignSessionID: "for_p2_spec03", turn: 1 },
      profile: devinProfile,
    })
    const unresolvedChild = ownerScopeForChild("default", "for_p2_spec03", "unresolved:child-first", "child-first")
    const rootScope = ownerScopeForRoot("default", "for_p2_spec03")
    const childCall = obs.observe(
      { event: "call", toolCallId: "same", name: "exec", status: "in_progress", data: { kind: "execute", status: "in_progress", rawInput: { cmd: "child" } } },
      false,
      unresolvedChild,
    )
    const rootCall = obs.observe(
      { event: "call", toolCallId: "same", name: "exec", status: "in_progress", data: { kind: "execute", status: "in_progress", rawInput: { cmd: "root" } } },
      false,
      rootScope,
    )
    const childId = childCall.kind === "accepted" ? childCall.parts[0]!.toolCallId : ""
    const rootId = rootCall.kind === "accepted" ? rootCall.parts[0]!.toolCallId : ""
    expect(childId).toBe("same")
    expect(rootId).not.toBe(childId)
    expect(rootId.startsWith("same::")).toBe(true)
    const handoffs = obs.sealForStepPark()
    expect(handoffs.map((h) => h.toolCallId)).toEqual([childId, rootId])

    // 2. SPEC-04: even when `parkedHostTools` resolver IS configured, omitting `call.tools` on Step 2 sets bridge to `[]` and rejects queued B inline!
    const cwd = `/tmp/acp79-p2-spec04-${Math.random().toString(36).slice(2)}`
    const dSid = "ses_p2_spec04"
    const stamp = simulatedNativeIds(devinProfile.provider)
    const step1Parked = deferred<void>()
    let queuedBResult: { readonly isError: boolean; readonly text: string } | undefined
    let postRefreshRpc: unknown
    const peer = createHttpMcpPeerOpener({
      onPrompt: async ({ sessionId, bridge, events }) => {
        const callA = postBridgeRpc(bridge!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { step: 1 } } })
        await step1Parked.promise
        const callB = postBridgeRpc(bridge!, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "question", arguments: { q: "queued" } } })
        await callA
        queuedBResult = parseBridgeToolResult((await callB).json)
        postRefreshRpc = (await postBridgeRpc(bridge!, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "question", arguments: { q: "after" } } })).json
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "p2 spec04 ok" } }, {})
        return { stopReason: "end_turn", text: "p2 spec04 ok", thoughts: "" }
      },
    })
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createGatedStorage(),
      bridge: true,
      parkedHostTools: sampleParkedTools,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("parkedHostTools empty step 2")]
    const s1 = await collectStream((await driver.doStream({ ...buildPrimaryCall(dSid, p1, stamp), tools: [fnTool("execute"), fnTool("question")] })).stream)
    const c1 = toolCallParts(s1.parts)[0]!
    step1Parked.resolve()
    const rt = runtimeForDriver(driver)!
    for (let i = 0; i < 40; i += 1) {
      const st = rt.parkedFlights.stateOf(dSid)
      if (st.phase === "parked" && st.queuedCalls.length === 1) break
      await Bun.sleep(5)
    }
    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: c1.toolCallId, toolName: "execute", input: {} }] },
      makeToolResultMessage([{ callId: c1.toolCallId, toolName: "execute", text: "A_ok" }]),
    ]
    // Omit `tools` (`call.tools === undefined`) even with `parkedHostTools` configured!
    const s2 = await collectStream((await driver.doStream(buildPrimaryCall(dSid, p2, stamp))).stream)
    expect(toolCallParts(s2.parts)).toHaveLength(0)
    expect(s2.text).toBe("p2 spec04 ok")
    expect(queuedBResult?.isError).toBe(true)
    expect(queuedBResult?.text).toContain("[TOOL_ERROR]")
    expect(postRefreshRpc).toEqual({ jsonrpc: "2.0", id: 3, error: { code: -32601, message: "Unknown tool: question" } })

    // 3. SPEC-05 (a): two rejected queued calls [B, C]; B's resolveHttpResponse cancels flight -> C MUST receive closeHttpResponse (never stranded)!
    const clock = createFakeClock()
    const reg = createParkedFlightRegistry({ timing: { now: clock.now, schedule: clock.schedule, batchWindowMs: 10 } })
    const sidA = "ses_p2_spec05_a"
    const hA = reg.beginFlight({
      identity: { childSessionID: sidA, hostSessionId: sidA, normalizedAccountId: "default" },
      foreignSessionID: "for_p2_s05_a",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    let cResolved = false
    const cClosed: string[] = []
    const dA = collectStream(hA.createInitialStepStream(new AbortController().signal, () => {}))
    reg.enqueueToolCall(sidA, sidA, { callId: "pA", toolName: "execute", resolveHttpResponse: () => {}, closeHttpResponse: () => {} })
    await clock.advance(15)
    await dA
    reg.enqueueToolCall(sidA, sidA, {
      callId: "qB",
      toolName: "question",
      resolveHttpResponse: () => { reg.beginCancel(sidA, "cancelled", 0) },
      closeHttpResponse: () => {},
    })
    reg.enqueueToolCall(sidA, sidA, {
      callId: "qC",
      toolName: "skill",
      resolveHttpResponse: () => { cResolved = true },
      closeHttpResponse: (reason) => { cClosed.push(reason) },
    })
    const promptA: LanguageModelV3Message[] = [userMsg("reject"), makeToolResultMessage([{ callId: "pA", toolName: "execute", text: "ok" }])]
    const decA = reg.inspectIncomingStep(sidA, promptA)
    expect(decA.kind).toBe("resume")
    if (decA.kind === "resume") {
      const outA = await collectStream(decA.resume({
        call: { prompt: promptA, toolChoice: { type: "none" } },
        stepSignal: new AbortController().signal,
      }))
      expect(outA.errorPart).toBeDefined()
    }
    expect(cResolved).toBe(false)
    expect(cClosed).toContain("cancelled")
    expect(reg.stateOf(sidA).phase).toBe("cancelling")

    // 4. SPEC-05 (b): registry-only `flightAbort.abort()` during priorCall.resolveHttpResponse MUST NOT re-park queued B!
    const sidB = "ses_p2_spec05_b"
    const flightAbortB = new AbortController()
    const hB = reg.beginFlight({
      identity: { childSessionID: sidB, hostSessionId: sidB, normalizedAccountId: "default" },
      foreignSessionID: "for_p2_s05_b",
      authorityGen: 1,
      checkAuthority: () => true,
      flightAbort: flightAbortB,
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    const bClosed: string[] = []
    const dB = collectStream(hB.createInitialStepStream(new AbortController().signal, () => {}))
    reg.enqueueToolCall(sidB, sidB, {
      callId: "pB",
      toolName: "execute",
      resolveHttpResponse: () => { flightAbortB.abort(new Error("direct flightAbort")) },
      closeHttpResponse: () => {},
    })
    await clock.advance(15)
    await dB
    reg.enqueueToolCall(sidB, sidB, {
      callId: "qB2",
      toolName: "question",
      resolveHttpResponse: () => {},
      closeHttpResponse: (reason) => { bClosed.push(reason) },
    })
    const promptB: LanguageModelV3Message[] = [userMsg("abort"), makeToolResultMessage([{ callId: "pB", toolName: "execute", text: "ok" }])]
    const decB = reg.inspectIncomingStep(sidB, promptB)
    expect(decB.kind).toBe("resume")
    if (decB.kind === "resume") {
      const outB = await collectStream(decB.resume({ call: { prompt: promptB }, stepSignal: new AbortController().signal }))
      expect(outB.errorPart).toBeDefined()
      expect(toolCallParts(outB.parts)).toHaveLength(0)
    }
    expect(bClosed).toContain("cancelled")
    expect(reg.stateOf(sidB).phase).toBe("cancelling")
  })

  test("B2: cancelling Step 2 while awaiting resolveSessionParkedHostToolsPreview aborts preview, rejects Step-1 HTTP without delivering results, and leaves zero zombie parked flights", async () => {
    const runScenario = async (cancelMode: "stream-cancel" | "interrupt-session") => {
      const cwd = `/tmp/acp79-b2-${cancelMode}-${Math.random().toString(36).slice(2)}`
      const sid = `ses_acp79_b2_${cancelMode}`
      const stamp = simulatedNativeIds(devinProfile.provider)
      const sendQueued = deferred<void>()
      const listToolsGate = deferred<readonly { readonly id: string; readonly codemode: boolean }[]>()
      let step1Complete = false
      let step2ListToolsEntered = false
      let step1HttpResult: { readonly isError: boolean; readonly text: string } | undefined
      let queuedHttpResult: { readonly isError: boolean; readonly text: string } | undefined
      let cancelPrompt: (() => void) | undefined

      const peer = createHttpMcpPeerOpener({
        onPrompt: async ({ bridge }) => {
          const p1 = postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "execute", arguments: { step: 1 } },
          }).then((res) => {
            step1HttpResult = parseBridgeToolResult(res.json)
          })
          await sendQueued.promise
          const p2 = postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "question", arguments: { prompt: "queued?" } },
          }).then((res) => {
            queuedHttpResult = parseBridgeToolResult(res.json)
          })
          await new Promise<void>((resolve) => {
            cancelPrompt = resolve
          })
          await Promise.all([p1, p2])
          return { stopReason: "cancelled", text: "", thoughts: "" }
        },
        onCancel: () => {
          cancelPrompt?.()
        },
      })

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: createGatedStorage(),
        bridge: true,
        listHostMcpServers: async () => [],
        listHostTools: async () => {
          if (!step1Complete) {
            return [
              { id: "execute", codemode: false },
              { id: "question", codemode: false },
            ]
          }
          step2ListToolsEntered = true
          return await listToolsGate.promise
        },
        sessionParentage: rootParentage,
        roleScope: allowAllScope,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: peer.openSession,
      })
      cleanups.push(() => driver.close())

      const runtime = runtimeForDriver(driver)!
      const p1 = [userMsg("park step 1 then cancel step 2 during preview")]
      const s1 = await collectStream(
        (await driver.doStream({ ...buildPrimaryCall(sid, p1, stamp), tools: [fnTool("execute"), fnTool("question")] })).stream,
      )
      const calls1 = toolCallParts(s1.parts)
      expect(calls1).toHaveLength(1)
      expect(runtime.parkedFlights.stateOf(sid).phase).toBe("parked")
      step1Complete = true

      sendQueued.resolve()
      let queuedReached = false
      for (let i = 0; i < 40; i += 1) {
        const st = runtime.parkedFlights.stateOf(sid)
        if (st.phase === "parked" && st.queuedCalls.length === 1) {
          queuedReached = true
          break
        }
        await Bun.sleep(5)
      }
      expect(queuedReached).toBe(true)

      const p2: LanguageModelV3Message[] = [
        ...p1,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: calls1[0]!.toolCallId, toolName: "execute", input: { step: 1 } }] },
        makeToolResultMessage([{ callId: calls1[0]!.toolCallId, toolName: "execute", text: "MUST_NOT_DELIVER_RESULT" }]),
      ]
      const { stream: step2Stream } = await driver.doStream({
        ...buildPrimaryCall(sid, p2, stamp),
        tools: [fnTool("execute"), fnTool("question")],
      })
      for (let i = 0; i < 40 && !step2ListToolsEntered; i += 1) await Bun.sleep(5)
      expect(step2ListToolsEntered).toBe(true)

      if (cancelMode === "stream-cancel") {
        await step2Stream.cancel()
      } else {
        await driver.interruptSession?.(sid)
        await step2Stream.cancel().catch(() => {})
      }

      listToolsGate.resolve([
        { id: "execute", codemode: false },
        { id: "question", codemode: false },
      ])
      let settledCleanly = false
      for (let i = 0; i < 200; i += 1) {
        if (step1HttpResult !== undefined && queuedHttpResult !== undefined && !runtime.inFlight.has(sid)) {
          settledCleanly = true
          break
        }
        await Bun.sleep(5)
      }
      expect(settledCleanly).toBe(true)

      expect(step1HttpResult).toBeDefined()
      expect(step1HttpResult?.isError).toBe(true)
      expect(step1HttpResult?.text).not.toContain("MUST_NOT_DELIVER_RESULT")
      expect(queuedHttpResult?.isError).toBe(true)
      expect(runtime.parkedFlights.hasAnyActive()).toBe(false)
      expect(runtime.inFlight.has(sid)).toBe(false)
    }

    await runScenario("stream-cancel")
    await runScenario("interrupt-session")
  })

  test("SA-M5: signal-only abort or interruptSession during stalled Step 2 preview detaches activeStreams and reaches idle without calling stream.cancel(), while preserving terminal error chunk delivery", async () => {
    const runSignalOnlyScenario = async (abortMode: "abort-signal" | "interrupt-session") => {
      const cwd = `/tmp/acp79-sam5-${abortMode}-${Math.random().toString(36).slice(2)}`
      const sid = `ses_acp79_sam5_${abortMode}`
      const stamp = simulatedNativeIds(devinProfile.provider)
      const listToolsGate = deferred<readonly { readonly id: string; readonly codemode: boolean }[]>()
      let step1Complete = false
      let step2ListToolsEntered = false
      let step1HttpResult: { readonly isError: boolean; readonly text: string } | undefined
      let cancelPrompt: (() => void) | undefined

      const peer = createHttpMcpPeerOpener({
        onPrompt: async ({ bridge }) => {
          const p1 = postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "execute", arguments: { step: 1 } },
          }).then((res) => {
            step1HttpResult = parseBridgeToolResult(res.json)
          })
          await new Promise<void>((resolve) => {
            cancelPrompt = resolve
          })
          await p1
          return { stopReason: "cancelled", text: "", thoughts: "" }
        },
        onCancel: () => {
          cancelPrompt?.()
        },
      })

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: createGatedStorage(),
        bridge: true,
        listHostMcpServers: async () => [],
        listHostTools: async () => {
          if (!step1Complete) return [{ id: "execute", codemode: false }]
          step2ListToolsEntered = true
          return await listToolsGate.promise
        },
        sessionParentage: rootParentage,
        roleScope: allowAllScope,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: peer.openSession,
      })
      cleanups.push(() => driver.close())

      const runtime = runtimeForDriver(driver)!
      const p1 = [userMsg("park step 1 then signal-only abort step 2")]
      const s1 = await collectStream(
        (await driver.doStream({ ...buildPrimaryCall(sid, p1, stamp), tools: [fnTool("execute")] })).stream,
      )
      const calls1 = toolCallParts(s1.parts)
      expect(calls1).toHaveLength(1)
      step1Complete = true

      const p2: LanguageModelV3Message[] = [
        ...p1,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: calls1[0]!.toolCallId, toolName: "execute", input: { step: 1 } }] },
        makeToolResultMessage([{ callId: calls1[0]!.toolCallId, toolName: "execute", text: "SHOULD_NOT_DELIVER" }]),
      ]
      const ac = new AbortController()
      const res2 = await driver.doStream({
        ...buildPrimaryCall(sid, p2, stamp),
        tools: [fnTool("execute")],
        ...(abortMode === "abort-signal" ? { abortSignal: ac.signal } : {}),
      })
      for (let i = 0; i < 40 && !step2ListToolsEntered; i += 1) await Bun.sleep(5)
      expect(step2ListToolsEntered).toBe(true)

      // Do NOT call res2.stream.cancel() or pull res2.stream before asserting quiescence!
      if (abortMode === "abort-signal") {
        ac.abort(new Error("external abort during preview"))
      } else {
        await driver.interruptSession?.(sid)
      }

      listToolsGate.resolve([{ id: "execute", codemode: false }])

      let quiescent = false
      for (let i = 0; i < 200; i += 1) {
        if (
          step1HttpResult !== undefined &&
          runtime.activeStreams.size === 0 &&
          driver.isIdle() &&
          isDriverIdleForAuthRecycle(runtime)
        ) {
          quiescent = true
          break
        }
        await Bun.sleep(5)
      }
      expect(quiescent).toBe(true)
      expect(runtime.activeStreams.size).toBe(0)
      expect(driver.isIdle()).toBe(true)
      expect(step1HttpResult?.isError).toBe(true)
      expect(step1HttpResult?.text).not.toContain("SHOULD_NOT_DELIVER")

      // A consumer reading res2.stream afterward MUST still drain the terminal error chunk cleanly!
      const drained = await collectStream(res2.stream)
      expect(drained.errorPart).toBeDefined()
    }

    await runSignalOnlyScenario("abort-signal")
    await runSignalOnlyScenario("interrupt-session")
  })
})
