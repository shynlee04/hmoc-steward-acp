import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JSONValue, LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { AcpEvents, LoadSessionResult, NewSessionResult, SessionUpdate, UpdateMeta } from "../src/acp"
import type { DetachedSubagentWatcherEvent } from "../src/core/detached-subagent-watcher"
import { normalizeForeignPermissionCall, type NativeRoleScope } from "../src/core/permission-policy"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { createDispatchCell } from "../src/delegation/dispatch-cell"
import {
  handleChildSteerPrompt,
  registerHarnessDelegation,
  type ChildSteerPromptEvent,
} from "../src/delegation/native-registration"
import { createOpenCodeSubagentPort } from "../src/delegation/subagent-port"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { admit, translateDelegate } from "../src/opencode/bridge/request"
import { createForeignSubagentReplayChannel } from "../src/opencode/foreign-subagent-replay"
import { startSessionMcpBridge } from "../src/opencode/mcp-bridge/server"
import { createOpenCodeSubagentHandler } from "../src/opencode/mcp-bridge/subagent-tool"
import { authorizeLexicalAndCanonical } from "../src/opencode/native-fs-paths"
import {
  consumedStamp,
  NATIVE_CONSUMED_KEY,
  planDelivery,
  planSeed,
  projectHistory,
  readConsumedStamp,
} from "../src/opencode/native-inputs"
import {
  BINDING_PREFIX,
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  PENDING_SWITCH_PREFIX,
  readSessionBindingDocument,
  ROOT_BINDING_PREFIX,
  serializeChildSteer,
  type NativeDelegationStore,
  type OpenCodeSubagentAgentInfo,
  type OpenCodeSubagentCallInput,
  type OpenCodeSubagentPort,
  type OpenHarnessSession,
} from "../src/opencode/provider-adapter"
import { openRuntimeSessionMcpBridge, promoteSessionMcpBridge } from "../src/opencode/runtime/mcp-bridge-session"
import { mapOutcome } from "../src/opencode/runtime/permission-outcomes"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { createWorkspaceGuard, type WorkspaceGuardIo } from "../src/opencode/workspace-guard"
import { antigravityDialect } from "../src/wire-dialect"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix = "adr-015-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const asJsonValue = (value: unknown): JSONValue => JSON.parse(JSON.stringify(value))

const waitUntil = async (predicate: () => boolean, timeoutMs = 2_500): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error("timed out waiting for expected ADR-015 test condition")
}

const memoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => { map.set(key, value) },
    remove: async (key) => { map.delete(key) },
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

const partText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

const partError = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    .join("\n")

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const allowAllScope = (agent = "build"): NativeRoleScope => ({
  kind: "resolved",
  agent,
  rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
  complete: true,
})

const postMcpJsonRpc = async (
  url: string,
  method: string,
  params: Record<string, unknown>,
  token: string,
  id: number | string = 1,
): Promise<{ readonly status: number; readonly body: unknown }> => {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  })
  const text = await res.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: res.status, body }
}

const extractHttpMcpEndpoint = (
  mcpServers: unknown,
): { readonly url: string; readonly token: string } | undefined => {
  if (!Array.isArray(mcpServers)) return undefined
  for (const raw of mcpServers) {
    if (!isRecord(raw) || raw["type"] !== "http" || typeof raw["url"] !== "string") continue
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

const makeDevinModelConfig = () => ({
  canonical: [
    {
      configId: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select" as const,
      currentValue: "accept-edits",
      options: [{ value: "accept-edits", name: "Accept Edits" }],
    },
    {
      configId: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: "swe-2-high",
      options: [{ value: "swe-2-high", name: "SWE-2 High" }],
    },
  ],
  wire: [
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select" as const,
      currentValue: "accept-edits",
      options: [{ value: "accept-edits", name: "Accept Edits" }],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: "swe-2-high",
      options: [{ value: "swe-2-high", name: "SWE-2 High" }],
    },
  ],
})

const replayCall = (input: {
  readonly provider: string
  readonly sessionID: string
  readonly agent: string
  readonly promptId: string
  readonly promptText: string
  readonly abortSignal?: AbortSignal
}): LanguageModelV3CallOptions => {
  const rows = [{ id: input.promptId, kind: "user" as const, text: input.promptText }]
  const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: input.promptText }] }]
  const stamp = consumedStamp({
    rows,
    role: { agent: input.agent, system: "", updates: [] },
  })
  return {
    prompt,
    headers: {
      "x-opencode-session-id": input.sessionID,
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
    },
    providerOptions: {
      [input.provider]: {
        [NATIVE_CONSUMED_KEY]: asJsonValue(stamp),
      },
    },
    ...(input.abortSignal === undefined ? {} : { abortSignal: input.abortSignal }),
  }
}

describe("ADR-015: Foreground-subagent prompt lifecycle, OpenCode native-provider bridge, and Act On hardening", () => {
  describe("ADR-15A: Foreground-subagent queueing, background non-downgrade, child abort, and fork projection", () => {
    test("active foreground ses_fsub* child downgrades handleChildSteerPrompt to delivery='queue' and causes serializeChildSteer to return 'skipped' without cancelling parent", async () => {
      const cwd = scratchDir("adr-15a-fg-fsub-")
      const store = memoryStore()
      const createdChildren: Array<{ readonly id: string; readonly parentID: string }> = []
      const promptedChildren: Array<{ readonly sessionID: string; readonly id?: string; readonly text: string }> = []
      let cancelCount = 0
      let emitUpdate: ((update: SessionUpdate, meta: UpdateMeta) => void) | undefined
      const turnHold = Promise.withResolvers<void>()
      const turnStarted = Promise.withResolvers<void>()
      const foreignSid = "devin-fg-fsub-1"

      const openSession: OpenHarnessSession = async (input) => {
        const cfg = makeDevinModelConfig()
        emitUpdate = (update, meta) => {
          input.events.onUpdate?.(foreignSid, update, meta)
        }
        return {
          alive: true,
          provenance: {
            path: "/devin",
            version: "3000.16.16",
            identity: { path: "/devin", realpath: "/devin", sha256: "1".repeat(64), dependencies: [] },
          },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
          client: {
            newSession: async () => ({
              sessionId: foreignSid,
              configOptions: cfg.canonical,
              observation: { configOptions: cfg.wire, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } },
            }),
            resumeSession: async () => ({ configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }),
            setConfigOption: async () => cfg.canonical,
            prompt: async () => ({ kind: "dispatched" as const }),
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => {
              turnStarted.resolve()
              await turnHold.promise
              emitUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parent done" } }, {})
              return { state: "idle" as const, stopReason: "end_turn", observation: { text: "parent done", thoughts: "" } }
            },
            cancelSession: async () => {
              cancelCount += 1
              turnHold.resolve()
            },
            close: async () => {},
          },
          close: async () => {},
        }
      }

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: store,
        spawnEngine: async () => { throw new Error("unused") },
        openSession,
        roleScope: async ({ agentID }) => allowAllScope(agentID),
        sessionParentage: rootParentage,
        foreignChildren: {
          create: async (input) => {
            createdChildren.push({ id: input.id, parentID: input.parentID })
            return { id: input.id, parentID: input.parentID, agent: input.agent, metadata: input.metadata }
          },
          prompt: async (input) => {
            promptedChildren.push({ sessionID: input.sessionID, ...(input.id === undefined ? {} : { id: input.id }), text: input.text })
            return { id: input.id ?? "msg_seed" }
          },
        },
      })
      cleanups.push(() => driver.close())

      const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
      const token = {}
      cell.adopt({ driver }, token, { resolveEndpoint: async () => undefined })

      const parentSessionID = "ses_adr15a_fg_fsub"
      const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high" },
      }))

      const seq = simulatedNativeIds(devinProfile.provider)
      const streamRes = await driver.doStream(
        seq.call(
          {
            prompt: [userMsg("delegate foreground work")],
            headers: {
              "x-opencode-session-id": parentSessionID,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const parentPartsPromise = collect(streamRes.stream)
      await turnStarted.promise

      // Launch foreground foreign subagent (isBackground: false).
      emitUpdate?.(
        {
          sessionUpdate: "tool_call",
          toolCallId: "tc_fg_child_1",
          title: "run_subagent",
          kind: "other",
          status: "in_progress",
          rawInput: { profile: "researcher", title: "Foreground child", task: "Inspect tree", is_background: false },
        },
        {
          toolName: "run_subagent",
          subagentStarted: {
            agentId: "ag_fg_1",
            title: "Foreground child",
            task: "Inspect tree",
            isBackground: false,
          },
        },
      )
      await waitUntil(() => createdChildren.length === 1)

      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(true)
      expect(cell.language.hasActiveForegroundSubagents?.(parentSessionID)).toBe(true)

      // Enter-submitted prompt ("steer") MUST downgrade to "queue" while foreground child is active.
      const steerEvent: ChildSteerPromptEvent = {
        sessionID: parentSessionID,
        delivery: "steer",
        prompt: { text: "Please wait for child then summarize" },
      }
      await handleChildSteerPrompt(host.context, steerEvent, [{ profile: devinProfile, cell, driver }])
      expect(steerEvent.delivery).toBe("queue")

      // Defense-in-depth: serializeChildSteer MUST return "skipped" without cancelling parent turn.
      const steerOutcome = await serializeChildSteer(driver, { childSessionID: parentSessionID })
      expect(steerOutcome).toBe("skipped")
      expect(cancelCount).toBe(0)

      // Once foreground child settles, the still-active parent turn keeps steer queued.
      emitUpdate?.(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_fg_child_1",
          status: "completed",
        },
        {
          toolName: "run_subagent",
          subagentCompleted: { agentId: "ag_fg_1", success: true, summary: "Child done" },
        },
      )
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(false)

      const postChildSteer: ChildSteerPromptEvent = {
        sessionID: parentSessionID,
        delivery: "steer",
        prompt: { text: "Now you can steer after turn settles" },
      }
      await handleChildSteerPrompt(host.context, postChildSteer, [{ profile: devinProfile, cell, driver }])
      expect(postChildSteer.delivery).toBe("queue")

      turnHold.resolve()
      const parts = await parentPartsPromise
      expect(partError(parts)).toBe("")
      expect(partText(parts)).toContain("parent done")

      const idleSteer: ChildSteerPromptEvent = {
        sessionID: parentSessionID,
        delivery: "steer",
        prompt: { text: "Now you can steer" },
      }
      await handleChildSteerPrompt(host.context, idleSteer, [{ profile: devinProfile, cell, driver }])
      expect(idleSteer.delivery).toBe("steer")
    })

    test("active parent turn queues steer while background opencode_subagent and launch-acknowledged background ses_fsub* never count as foreground and still permit preemption", async () => {
      const cwd = scratchDir("adr-15a-mcp-bg-")
      const store = memoryStore()
      let cancelCount = 0
      let capturedEndpoint: { readonly url: string; readonly token: string } | undefined
      let emitUpdate: ((update: SessionUpdate, meta: UpdateMeta) => void) | undefined
      const turnStarted = Promise.withResolvers<void>()
      const turnHold = Promise.withResolvers<void>()
      const bgEntered = Promise.withResolvers<void>()
      const bgRelease = Promise.withResolvers<void>()
      const legacyEntered = Promise.withResolvers<void>()
      const legacyRelease = Promise.withResolvers<void>()
      let launchCallCount = 0
      const observedBackgrounds: Array<boolean | undefined> = []
      const foreignSid = "devin-mcp-fg-1"

      const subagentPort: OpenCodeSubagentPort = {
        listAgents: async () => [
          { id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol", variant: "xhigh" },
        ],
        executeSubagent: async (input) => {
          launchCallCount += 1
          observedBackgrounds.push(input.background)
          if (launchCallCount === 1) {
            bgEntered.resolve()
            await bgRelease.promise
            return { sessionID: "ses_mcp_bg_child", status: "running", output: "running:ses_mcp_bg_child" }
          }
          legacyEntered.resolve()
          await legacyRelease.promise
          return { sessionID: "ses_mcp_legacy_child", status: "running", output: "running:ses_mcp_legacy_child" }
        },
      }

      const openSession: OpenHarnessSession = async (input) => {
        const cfg = makeDevinModelConfig()
        emitUpdate = (update, meta) => {
          input.events.onUpdate?.(foreignSid, update, meta)
        }
        return {
          alive: true,
          provenance: {
            path: "/devin",
            version: "3000.16.16",
            identity: { path: "/devin", realpath: "/devin", sha256: "2".repeat(64), dependencies: [] },
          },
          capabilities: {
            initialized: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
            },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true },
          },
          client: {
            newSession: async (req, sessionInput) => {
              capturedEndpoint = extractHttpMcpEndpoint(sessionInput?.mcpServers ?? req.mcpServers)
              return {
                sessionId: foreignSid,
                configOptions: cfg.canonical,
                observation: { configOptions: cfg.wire, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } },
              }
            },
            resumeSession: async () => ({ configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }),
            setConfigOption: async () => cfg.canonical,
            prompt: async () => ({ kind: "dispatched" as const }),
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => {
              turnStarted.resolve()
              await turnHold.promise
              return { state: "idle" as const, stopReason: cancelCount > 0 ? "cancelled" : "end_turn", observation: { text: "ok", thoughts: "" } }
            },
            cancelSession: async () => {
              cancelCount += 1
              turnHold.resolve()
            },
            close: async () => {},
          },
          close: async () => {},
        }
      }

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: store,
        spawnEngine: async () => { throw new Error("unused") },
        openSession,
        bridge: true,
        subagentPort,
        roleScope: async ({ agentID }) => allowAllScope(agentID),
        sessionParentage: rootParentage,
        foreignChildren: {
          create: async (input) => ({ id: input.id, parentID: input.parentID, agent: input.agent, metadata: input.metadata }),
          prompt: async (input) => ({ id: input.id ?? "msg_seed" }),
        },
      })
      cleanups.push(() => driver.close())

      const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
      cell.adopt({ driver }, {}, { resolveEndpoint: async () => undefined })

      const parentSessionID = "ses_adr15a_mcp_parent"
      const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high" },
      }))

      const seq = simulatedNativeIds(devinProfile.provider)
      const streamRes = await driver.doStream(
        seq.call(
          {
            prompt: [userMsg("run mcp subagent checks")],
            headers: {
              "x-opencode-session-id": parentSessionID,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const parentParts = collect(streamRes.stream)
      await turnStarted.promise
      expect(capturedEndpoint).toBeDefined()

      // 1. Background opencode_subagent (background: true) is not a foreground child; the active parent turn still queues steer.
      const bgRpc = postMcpJsonRpc(
        capturedEndpoint!.url,
        "tools/call",
        {
          name: "opencode_subagent",
          arguments: { agent: "general", description: "bg check", prompt: "run in bg", background: true },
        },
        capturedEndpoint!.token,
        10,
      )
      await bgEntered.promise
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(false)
      const steerDuringBg: ChildSteerPromptEvent = { sessionID: parentSessionID, delivery: "steer" }
      await handleChildSteerPrompt(host.context, steerDuringBg, [{ profile: devinProfile, cell, driver }])
      expect(steerDuringBg.delivery).toBe("queue")
      bgRelease.resolve()
      expect((await bgRpc).status).toBe(200)

      // 2. Legacy background: false also launches asynchronously (background: true) and does not count as foreground.
      const legacyRpc = postMcpJsonRpc(
        capturedEndpoint!.url,
        "tools/call",
        {
          name: "opencode_subagent",
          arguments: { agent: "general", description: "legacy check", prompt: "run async", background: false },
        },
        capturedEndpoint!.token,
        11,
      )
      await legacyEntered.promise
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(false)
      const steerDuringLegacy: ChildSteerPromptEvent = { sessionID: parentSessionID, delivery: "steer" }
      await handleChildSteerPrompt(host.context, steerDuringLegacy, [{ profile: devinProfile, cell, driver }])
      expect(steerDuringLegacy.delivery).toBe("queue")
      legacyRelease.resolve()
      expect((await legacyRpc).status).toBe(200)
      expect(observedBackgrounds).toEqual([true, true])
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(false)

      // 3. Launch-acknowledged background ses_fsub* is not foreground and still permits preemption.
      emitUpdate?.(
        {
          sessionUpdate: "tool_call",
          toolCallId: "tc_bg_fsub_1",
          title: "run_subagent",
          kind: "other",
          status: "in_progress",
          rawInput: { profile: "researcher", title: "Background child", task: "Async scan", is_background: true },
        },
        {
          toolName: "run_subagent",
          subagentStarted: {
            agentId: "ag_bg_1",
            title: "Background child",
            task: "Async scan",
            isBackground: true,
          },
        },
      )
      emitUpdate?.(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_bg_fsub_1",
          status: "completed",
          rawOutput: "Spawned background agent ag_bg_1",
        },
        { toolName: "run_subagent" },
      )
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(false)
      const steerDuringLaunchAck: ChildSteerPromptEvent = { sessionID: parentSessionID, delivery: "steer" }
      await handleChildSteerPrompt(host.context, steerDuringLaunchAck, [{ profile: devinProfile, cell, driver }])
      expect(steerDuringLaunchAck.delivery).toBe("queue")

      expect(await serializeChildSteer(driver, { childSessionID: parentSessionID })).toBe("preempted")
      expect(cancelCount).toBe(1)
      await parentParts

      const idleSteer: ChildSteerPromptEvent = { sessionID: parentSessionID, delivery: "steer" }
      await handleChildSteerPrompt(host.context, idleSteer, [{ profile: devinProfile, cell, driver }])
      expect(idleSteer.delivery).toBe("steer")
    })

    test("individual ses_fsub* child abort invokes onUserAbort and settles child as cancelled / persisted failed without tearing down parent", async () => {
      // 1. Direct ForeignSubagentReplayChannel abort contract
      let abortCallbackCalls = 0
      const channel = createForeignSubagentReplayChannel({
        childSessionID: "ses_fsub00000000000000000001",
        foreignSessionID: "foreign-1",
        toolCallId: "tc_1",
        promptId: "msg_fsub_1",
        profile: devinProfile,
        onUserAbort: () => {
          abortCallbackCalls += 1
          channel.settle({ kind: "cancelled", summary: "Interrupted by user" })
        },
      })
      const directAbort = new AbortController()
      let directDrained = false
      const directStream = channel.attach(directAbort.signal, { onDrained: () => { directDrained = true } })
      const directCollecting = collect(directStream)
      directAbort.abort()
      await directCollecting
      expect(abortCallbackCalls).toBe(1)
      expect(directDrained).toBe(true)
      expect(channel.terminalOutcome()).toEqual({ kind: "cancelled", summary: "Interrupted by user" })

      // 2. End-to-end driver test: aborting individual ses_fsub* persists status='failed' while parent completes intact.
      const cwd = scratchDir("adr-15a-child-abort-")
      const store = memoryStore()
      const prompts: Array<{ readonly sessionID: string; readonly id?: string; readonly text: string }> = []
      let parentCancelCount = 0
      let emitUpdate: ((update: SessionUpdate, meta: UpdateMeta) => void) | undefined
      const parentStarted = Promise.withResolvers<void>()
      const parentHold = Promise.withResolvers<void>()
      const foreignSid = "devin-child-abort-1"

      const openSession: OpenHarnessSession = async (input) => {
        const cfg = makeDevinModelConfig()
        emitUpdate = (update, meta) => {
          input.events.onUpdate?.(foreignSid, update, meta)
        }
        return {
          alive: true,
          provenance: {
            path: "/devin",
            version: "3000.16.16",
            identity: { path: "/devin", realpath: "/devin", sha256: "3".repeat(64), dependencies: [] },
          },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
          client: {
            newSession: async () => ({
              sessionId: foreignSid,
              configOptions: cfg.canonical,
              observation: { configOptions: cfg.wire, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } },
            }),
            resumeSession: async () => ({ configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }),
            setConfigOption: async () => cfg.canonical,
            prompt: async () => ({ kind: "dispatched" as const }),
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => {
              parentStarted.resolve()
              await parentHold.promise
              emitUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parent survived child abort" } }, {})
              return { state: "idle" as const, stopReason: "end_turn", observation: { text: "parent survived child abort", thoughts: "" } }
            },
            cancelSession: async () => {
              parentCancelCount += 1
              parentHold.resolve()
            },
            close: async () => {},
          },
          close: async () => {},
        }
      }

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: store,
        spawnEngine: async () => { throw new Error("unused") },
        openSession,
        roleScope: async ({ agentID }) => allowAllScope(agentID),
        sessionParentage: rootParentage,
        foreignChildren: {
          create: async (input) => ({ id: input.id, parentID: input.parentID, agent: input.agent, metadata: input.metadata }),
          prompt: async (input) => {
            prompts.push({ sessionID: input.sessionID, ...(input.id === undefined ? {} : { id: input.id }), text: input.text })
            return { id: input.id ?? "msg_seed" }
          },
        },
      })
      cleanups.push(() => driver.close())

      const parentSessionID = "ses_adr15a_parent_survives"
      const seq = simulatedNativeIds(devinProfile.provider)
      const parentStream = await driver.doStream(
        seq.call(
          {
            prompt: [userMsg("spawn child to abort individually")],
            headers: {
              "x-opencode-session-id": parentSessionID,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const parentDone = collect(parentStream.stream)
      await parentStarted.promise

      emitUpdate?.(
        {
          sessionUpdate: "tool_call",
          toolCallId: "tc_abort_child_1",
          title: "run_subagent",
          kind: "other",
          status: "in_progress",
          rawInput: { profile: "researcher", title: "Abortable child", task: "Work", is_background: false },
        },
        {
          toolName: "run_subagent",
          subagentStarted: { agentId: "ag_abort_1", title: "Abortable child", task: "Work", isBackground: false },
        },
      )
      await waitUntil(() => prompts.length === 1)
      const childPrompt = prompts[0]!
      const childID = childPrompt.sessionID
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(true)

      const childAbort = new AbortController()
      const childStream = await driver.doStream(
        replayCall({
          provider: devinProfile.provider,
          sessionID: childID,
          agent: devinProfile.internalAgent,
          promptId: childPrompt.id ?? "msg_seed",
          promptText: childPrompt.text,
          abortSignal: childAbort.signal,
        }),
      )
      const childDone = collect(childStream.stream)

      // Abort ONLY the child session (e.g. Esc inside child view), leaving parent untouched.
      childAbort.abort()
      await childDone

      await waitUntil(() => {
        const read = readSessionBindingDocument(store.map.get(`${BINDING_PREFIX}${childID}`))
        return read.kind === "ok" && read.binding.kind === "foreign-observed-child" && read.binding.foreignSubagent.status === "failed"
      })
      const persisted = readSessionBindingDocument(store.map.get(`${BINDING_PREFIX}${childID}`))
      expect(persisted.kind).toBe("ok")
      if (persisted.kind === "ok" && persisted.binding.kind === "foreign-observed-child") {
        expect(persisted.binding.foreignSubagent.status).toBe("failed")
      }
      expect(parentCancelCount).toBe(0)
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(false)

      parentHold.resolve()
      const parentParts = await parentDone
      expect(partError(parentParts)).toBe("")
      expect(partText(parentParts)).toContain("parent survived child abort")
    })

    test("child-to-root session.fork transcript carrying foreign-subagent-task synthetic seed + assistant rows projects cleanly via projectHistory and planSeed", () => {
      const forkedListing = [
        {
          id: "msg_fsub_seed_1",
          type: "synthetic",
          text: "Task: audit auth flow and return findings",
          metadata: { source: "native-delegation", kind: "foreign-subagent-task" },
          time: { created: 1_750_000_000_000 },
        },
        {
          id: "msg_a1",
          type: "assistant",
          agent: "devin-delegate",
          model: { providerID: "devin", id: "swe-2-high" },
          content: [{ type: "text", text: "Found two issues in token refresh." }],
          time: { created: 1_750_000_000_001 },
        },
        {
          id: "msg_u2",
          type: "user",
          text: "Continue fixing those issues in this forked root session",
          time: { created: 1_750_000_000_002 },
        },
      ]

      const projected = projectHistory(forkedListing)
      expect(projected).toEqual([
        { id: "msg_fsub_seed_1", kind: "user", text: "Task: audit auth flow and return findings" },
        { id: "msg_a1", kind: "assistant", text: "Found two issues in token refresh." },
        { id: "msg_u2", kind: "user", text: "Continue fixing those issues in this forked root session" },
      ])

      const plan = planSeed({
        stamp: consumedStamp({
          rows: [{ id: "msg_u2", kind: "user", text: "Continue fixing those issues in this forked root session" }],
          role: { agent: "build", system: "", updates: [] },
          history: projected,
        }),
        prompt: [
          { role: "system", text: "" },
          { role: "user", text: "Continue fixing those issues in this forked root session" },
        ],
        priorCursor: [],
        requireHistory: true,
      })
      expect(plan.kind).toBe("deliver")
      if (plan.kind === "deliver") {
        expect(plan.text).toContain("Task: audit auth flow and return findings")
        expect(plan.text).toContain("Found two issues in token refresh.")
        expect(plan.consumedInputs).toEqual(["msg_fsub_seed_1", "msg_a1", "msg_u2"])
      }
    })

    test("detached Antigravity child in post-spawn-ack / pre-disk-correlation window keeps hasActiveForegroundSubagents() true and downgrades steer to queue", async () => {
      const cwd = scratchDir("adr-15a-detached-window-")
      const store = memoryStore()
      let cancelCount = 0
      let emitUpdate: ((update: SessionUpdate, meta: UpdateMeta) => void) | undefined
      let emitWatcherEvent: ((event: DetachedSubagentWatcherEvent) => void) | undefined
      const pendingWatcherIds = new Set<string>()
      const turnStarted = Promise.withResolvers<void>()
      const turnHold = Promise.withResolvers<void>()
      const foreignSid = "agy-detached-window-1"

      const agyConfig = {
        canonical: [
          {
            configId: "mode",
            name: "Session Mode",
            category: "mode",
            type: "select" as const,
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
          {
            configId: "model",
            name: "Model",
            category: "model",
            type: "select" as const,
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
        ],
        wire: [
          {
            id: "mode",
            name: "Session Mode",
            category: "mode",
            type: "select" as const,
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select" as const,
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
        ],
      }

      const openSession: OpenHarnessSession = async (input) => {
        emitUpdate = (update, meta) => {
          input.events.onUpdate?.(foreignSid, update, meta)
        }
        return {
          alive: true,
          provenance: {
            path: "/agy",
            version: "1.5.24",
            identity: { path: "/agy", realpath: "/agy", sha256: "4".repeat(64), dependencies: [] },
          },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
          client: {
            newSession: async () => ({
              sessionId: foreignSid,
              configOptions: agyConfig.canonical,
              observation: {
                configOptions: agyConfig.wire,
                modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
              },
            }),
            resumeSession: async () => ({ configOptions: agyConfig.canonical, observation: { configOptions: agyConfig.wire } }),
            setConfigOption: async () => agyConfig.canonical,
            prompt: async () => ({ kind: "dispatched" as const }),
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => {
              turnStarted.resolve()
              await turnHold.promise
              emitUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agy parent done" } }, {})
              return { state: "idle" as const, stopReason: "end_turn", observation: { text: "agy parent done", thoughts: "" } }
            },
            cancelSession: async () => {
              cancelCount += 1
              turnHold.resolve()
            },
            close: async () => {},
          },
          close: async () => {},
        }
      }

      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage: store,
        spawnEngine: async () => { throw new Error("unused") },
        openSession,
        roleScope: async ({ agentID }) => allowAllScope(agentID),
        sessionParentage: rootParentage,
        detachedChildWatcher: (opts) => {
          emitWatcherEvent = opts.onEvent
          return {
            track: (toolCallId) => { pendingWatcherIds.add(toolCallId) },
            untrack: (toolCallId) => { pendingWatcherIds.delete(toolCallId) },
            hasPending: (toolCallId) => pendingWatcherIds.has(toolCallId),
            notifyTurnEnded: () => {},
            pollNow: async () => {},
            stop: () => { pendingWatcherIds.clear() },
          }
        },
        foreignChildren: {
          create: async (input) => ({ id: input.id, parentID: input.parentID, agent: input.agent, metadata: input.metadata }),
          prompt: async (input) => ({ id: input.id ?? "msg_seed" }),
        },
      })
      cleanups.push(() => driver.close())

      const cell = createDispatchCell(antigravityProfile.provider, antigravityProfile.sentinelModel)
      cell.adopt({ driver }, {}, { resolveEndpoint: async () => undefined })

      const parentSessionID = "ses_adr15a_agy_detached"
      const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        model: { providerID: "antigravity", id: "gemini-4-neon" },
      }))

      const seq = simulatedNativeIds(antigravityProfile.provider)
      const streamRes = await driver.doStream(
        seq.call(
          {
            prompt: [userMsg("spawn detached antigravity subagent")],
            headers: {
              "x-opencode-session-id": parentSessionID,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const parentParts = collect(streamRes.stream)
      await turnStarted.promise

      // 1. Emit uncorrelated invoke_subagent call, then completed spawn-ack BEFORE disk correlation.
      // After completed spawn-ack, pendingCorrelated is cleared AND tracked is still empty,
      // while detachedWatcher.hasPending("tc_agy_detached_1") === true.
      emitUpdate?.(
        {
          sessionUpdate: "tool_call",
          toolCallId: "tc_agy_detached_1",
          title: "invoke_subagent",
          kind: "other",
          status: "in_progress",
          rawInput: { Role: "Researcher", Prompt: "Inspect repo" },
        },
        { toolName: "invoke_subagent" },
      )
      emitUpdate?.(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_agy_detached_1",
          status: "completed",
          rawOutput: "Subagent launched",
        },
        { toolName: "invoke_subagent" },
      )

      expect(pendingWatcherIds.has("tc_agy_detached_1")).toBe(true)
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(true)
      expect(cell.language.hasActiveForegroundSubagents?.(parentSessionID)).toBe(true)

      const steerDuringWindow: ChildSteerPromptEvent = { sessionID: parentSessionID, delivery: "steer" }
      await handleChildSteerPrompt(host.context, steerDuringWindow, [{ profile: antigravityProfile, cell, driver }])
      expect(steerDuringWindow.delivery).toBe("queue")
      expect(await serializeChildSteer(driver, { childSessionID: parentSessionID })).toBe("skipped")
      expect(cancelCount).toBe(0)

      // 2. Correlate child from disk watcher (clears pendingWatcherIds), then settle child.
      pendingWatcherIds.delete("tc_agy_detached_1")
      emitWatcherEvent?.({
        kind: "correlated",
        effectiveToolCallId: "tc_agy_detached_1",
        sourceToolCallId: "tc_agy_detached_1",
        childId: "agy_child_disk_1",
        title: "Researcher",
        task: "Inspect repo",
      })
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(true)

      emitWatcherEvent?.({
        kind: "completed",
        childId: "agy_child_disk_1",
        state: "completed",
        summary: "Finished inspection",
      })
      expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(false)

      const steerAfterSettle: ChildSteerPromptEvent = { sessionID: parentSessionID, delivery: "steer" }
      await handleChildSteerPrompt(host.context, steerAfterSettle, [{ profile: antigravityProfile, cell, driver }])
      expect(steerAfterSettle.delivery).toBe("queue")

      turnHold.resolve()
      const parts = await parentParts
      expect(partError(parts)).toBe("")
      expect(partText(parts)).toContain("agy parent done")

      const idleSteer: ChildSteerPromptEvent = { sessionID: parentSessionID, delivery: "steer" }
      await handleChildSteerPrompt(host.context, idleSteer, [{ profile: antigravityProfile, cell, driver }])
      expect(idleSteer.delivery).toBe("steer")
    })

    test("wake-first opencode_subagent during a pending-switch/ turn launches asynchronously and keeps hasActiveForegroundSubagents(sessionID) false", async () => {
      const cwd = scratchDir("adr-15a-pending-switch-mcp-")
      const store = memoryStore()
      const switchSessionID = "ses_adr15a_pending_switch_mcp"
      // Seed an existing settled root binding owned by another harness so the Devin turn executes under pending-switch/.
      store.map.set(`${ROOT_BINDING_PREFIX}${switchSessionID}`, {
        version: 1,
        harness: "antigravity",
        childSessionID: switchSessionID,
        foreignSessionID: "agy-prior-1",
        turn: 1,
        phase: "acknowledged",
        digest: "a".repeat(64),
        foreignAck: { turn: 1, stopReason: "end_turn" },
        sentText: "prior antigravity turn",
        consumedInputs: ["msg_prior_1"],
      })

      let capturedEndpoint: { readonly url: string; readonly token: string } | undefined
      const turnStarted = Promise.withResolvers<void>()
      const turnHold = Promise.withResolvers<void>()
      const fgEntered = Promise.withResolvers<void>()
      const fgRelease = Promise.withResolvers<void>()
      const foreignSid = "devin-pending-switch-1"

      const openSession: OpenHarnessSession = async () => {
        const cfg = makeDevinModelConfig()
        return {
          alive: true,
          provenance: {
            path: "/devin",
            version: "3000.16.16",
            identity: { path: "/devin", realpath: "/devin", sha256: "5".repeat(64), dependencies: [] },
          },
          capabilities: {
            initialized: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
            },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true },
          },
          client: {
            newSession: async (req, sessionInput) => {
              capturedEndpoint = extractHttpMcpEndpoint(sessionInput?.mcpServers ?? req.mcpServers)
              return {
                sessionId: foreignSid,
                configOptions: cfg.canonical,
                observation: {
                  configOptions: cfg.wire,
                  modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
                },
              }
            },
            resumeSession: async () => ({ configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }),
            setConfigOption: async () => cfg.canonical,
            prompt: async () => ({ kind: "dispatched" as const }),
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => {
              turnStarted.resolve()
              await turnHold.promise
              return { state: "idle" as const, stopReason: "end_turn", observation: { text: "switched ok", thoughts: "" } }
            },
            cancelSession: async () => {
              turnHold.resolve()
            },
            close: async () => {},
          },
          close: async () => {},
        }
      }

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: store,
        spawnEngine: async () => { throw new Error("unused") },
        openSession,
        bridge: true,
        subagentPort: {
          listAgents: async () => [
            { id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol", variant: "xhigh" },
          ],
          executeSubagent: async () => {
            fgEntered.resolve()
            await fgRelease.promise
            return { sessionID: "ses_ps_fg_child", status: "completed", output: "done" }
          },
        },
        roleScope: async ({ agentID }) => allowAllScope(agentID),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver.close())

      const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
      cell.adopt({ driver }, {}, { resolveEndpoint: async () => undefined })

      const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high" },
      }))

      const history = [
        { id: "msg_prior_1", kind: "user" as const, text: "prior antigravity turn" },
        { id: "msg_prior_a1", kind: "assistant" as const, text: "prior reply" },
      ]
      const switchStamp = consumedStamp({
        rows: [
          { id: "msg_prior_1", kind: "user", text: "prior antigravity turn" },
          { id: "msg_prior_a1", kind: "other", text: "prior reply" },
          { id: "msg_switch_2", kind: "user", text: "switch to devin and wait for subagent" },
        ],
        role: { agent: "build", system: "", updates: [] },
        history,
      })
      const switchRes = await driver.doStream({
        prompt: [
          userMsg("prior antigravity turn"),
          { role: "assistant", content: [{ type: "text", text: "prior reply" }] },
          userMsg("switch to devin and wait for subagent"),
        ],
        headers: {
          "x-opencode-session-id": switchSessionID,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
        },
        providerOptions: {
          [devinProfile.provider]: {
            [NATIVE_CONSUMED_KEY]: asJsonValue(switchStamp),
          },
        },
      })
      const switchParts = collect(switchRes.stream)
      await Promise.race([
        turnStarted.promise,
        switchParts.then((parts) => {
          throw new Error(`pending-switch turn ended before starting: ${partError(parts) || JSON.stringify(parts)}`)
        }),
      ])
      expect(store.map.has(`${PENDING_SWITCH_PREFIX}${switchSessionID}`)).toBe(true)
      expect(capturedEndpoint).toBeDefined()

      const fgRpc = postMcpJsonRpc(
        capturedEndpoint!.url,
        "tools/call",
        {
          name: "opencode_subagent",
          arguments: { agent: "general", description: "fg during switch", prompt: "block", background: false },
        },
        capturedEndpoint!.token,
        21,
      )
      await fgEntered.promise
      expect(driver.hasActiveForegroundSubagents?.(switchSessionID)).toBe(false)
      expect(cell.language.hasActiveForegroundSubagents?.(switchSessionID)).toBe(false)

      const steerDuringSwitchAsync: ChildSteerPromptEvent = { sessionID: switchSessionID, delivery: "steer" }
      await handleChildSteerPrompt(host.context, steerDuringSwitchAsync, [{ profile: devinProfile, cell, driver }])
      expect(steerDuringSwitchAsync.delivery).toBe("queue")

      fgRelease.resolve()
      expect((await fgRpc).status).toBe(200)
      expect(driver.hasActiveForegroundSubagents?.(switchSessionID)).toBe(false)

      turnHold.resolve()
      const parts = await switchParts
      expect(partError(parts)).toBe("")

      const idleSteer: ChildSteerPromptEvent = { sessionID: switchSessionID, delivery: "steer" }
      await handleChildSteerPrompt(host.context, idleSteer, [{ profile: devinProfile, cell, driver }])
      expect(idleSteer.delivery).toBe("steer")
    })
  })

  describe("ADR-15B & ADR-15C: opencode_subagent parity, MCP server, runtime bridge races, and session fallback", () => {
    const sampleAgents: readonly OpenCodeSubagentAgentInfo[] = [
      { id: "build", mode: "primary", providerID: "antigravity", modelID: "gemini-4-neon", variant: "xhigh" },
      { id: "compaction", mode: "subagent", hidden: true, providerID: "openai", modelID: "gpt-6.2-sol" },
      { id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol", variant: "xhigh", description: "General native helper" },
      { id: "executor", mode: "subagent", providerID: "opencode-go", modelID: "deepseek-v4.1-flash", variant: "max", description: "TDD implementer" },
      { id: "reviewer-2", mode: "subagent", providerID: "antigravity", modelID: "gemini-4-neon", variant: "xhigh", description: "Same-harness reviewer" },
      { id: "devin-delegate", mode: "subagent", providerID: "devin", modelID: "swe-2-high", description: "Foreign Devin delegate" },
    ]

    test("opencode_subagent defaults background=true, rejects blank/malformed model, and rejects primary/hidden/unknown agents even under bridge=true", async () => {
      const calls: OpenCodeSubagentCallInput[] = []
      const handler = createOpenCodeSubagentHandler({
        parentSessionID: "ses_parent_parity",
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => true,
        subagentPort: {
          listAgents: async () => sampleAgents,
          executeSubagent: async (input) => {
            calls.push(input)
            return { sessionID: `ses_c_${calls.length}`, status: input.background === false ? "completed" : "running", output: "ok" }
          },
        },
      })
      const sig = new AbortController().signal

      // Defaults background=true when omitted.
      const defaultBg = await handler({ agent: "@general", prompt: "Inspect" }, sig)
      expect(defaultBg.isError).not.toBe(true)
      expect(calls[0]).toMatchObject({ agent: "general", background: true })

      // Accepts legacy background=false as a compatibility no-op and always launches with background=true.
      const legacyFalse = await handler({ agent: "general", prompt: "Wait", background: false }, sig)
      expect(legacyFalse.isError).not.toBe(true)
      expect(calls[1]).toMatchObject({ agent: "general", background: true })

      // Rejects blank "" / whitespace and malformed "gpt-5" model.
      for (const badModel of ["", "   ", "gpt-5", "/gpt-5", "openai/"]) {
        const res = await handler({ agent: "general", prompt: "Run", model: badModel }, sig)
        expect(res.isError).toBe(true)
      }

      // Rejects primary, hidden, and unknown agents even under bridge=true.
      for (const badAgent of ["build", "compaction", "nonexistent-agent"]) {
        const res = await handler({ agent: badAgent, prompt: "Run" }, sig)
        expect(res.isError).toBe(true)
      }
      expect(calls).toHaveLength(2)
    })

    test("opencode_subagent admits openai/gpt-6.2-sol#xhigh (@general) and opencode-go/deepseek-v4.1-flash#max (@executor) under bridge='same-provider' while refusing devin/swe-2-high and @devin-delegate from antigravity", async () => {
      const calls: OpenCodeSubagentCallInput[] = []
      const handler = createOpenCodeSubagentHandler({
        parentSessionID: "ses_agy_parent",
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => "same-provider",
        subagentPort: {
          listAgents: async () => sampleAgents,
          executeSubagent: async (input) => {
            calls.push(input)
            return { sessionID: `ses_sp_${calls.length}`, status: "running", output: "ok" }
          },
        },
      })
      const sig = new AbortController().signal

      const okGeneral = await handler(
        { agent: "general", model: "openai/gpt-6.2-sol#xhigh", prompt: "Audit architecture" },
        sig,
      )
      expect(okGeneral.isError).not.toBe(true)

      const okExecutor = await handler(
        { agent: "executor", model: "opencode-go/deepseek-v4.1-flash#max", prompt: "Implement slice" },
        sig,
      )
      expect(okExecutor.isError).not.toBe(true)

      const okSameHarness = await handler({ agent: "reviewer-2", prompt: "Review diff" }, sig)
      expect(okSameHarness.isError).not.toBe(true)

      expect(calls.map((c) => [c.agent, c.model])).toEqual([
        ["general", "openai/gpt-6.2-sol#xhigh"],
        ["executor", "opencode-go/deepseek-v4.1-flash#max"],
        ["reviewer-2", undefined],
      ])

      const refusedAgent = await handler({ agent: "devin-delegate", prompt: "Run Devin" }, sig)
      expect(refusedAgent.isError).toBe(true)
      expect(refusedAgent.content[0]?.text).toContain("cross-harness")

      const refusedModel = await handler({ agent: "general", model: "devin/swe-2-high", prompt: "Run Devin model" }, sig)
      expect(refusedModel.isError).toBe(true)
      expect(refusedModel.content[0]?.text).toContain("cross-harness")
      expect(calls).toHaveLength(3)
    })

    test("opencode_subagent sessionID continuation enforces parentID === parentSessionID (continuation-lineage-mismatch) and permits authorized agent replacement + #variant model override", async () => {
      const calls: OpenCodeSubagentCallInput[] = []
      const continuations = new Map<string, { readonly agent?: string; readonly parentID?: string; readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string } }>([
        ["ses_no_parent", { agent: "general", model: { providerID: "openai", id: "gpt-6.2-sol" } }],
        ["ses_wrong_parent", { agent: "general", parentID: "ses_other_parent", model: { providerID: "openai", id: "gpt-6.2-sol" } }],
        ["ses_same_lineage", { agent: "general", parentID: "ses_parent_lineage", model: { providerID: "openai", id: "gpt-6.2-sol" } }],
      ])
      const handler = createOpenCodeSubagentHandler({
        parentSessionID: "ses_parent_lineage",
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => "same-provider",
        readContinuation: async (sessionID) => {
          const hit = continuations.get(sessionID)
          return hit === undefined ? { kind: "unreadable", reason: "missing" } : { kind: "identified", identity: hit }
        },
        subagentPort: {
          listAgents: async () => sampleAgents,
          executeSubagent: async (input) => {
            calls.push(input)
            return { sessionID: input.sessionID ?? "ses_new", status: "running", output: "ok" }
          },
        },
      })
      const sig = new AbortController().signal

      const missingParent = await handler({ agent: "general", sessionID: "ses_no_parent", prompt: "Continue" }, sig)
      expect(missingParent.isError).toBe(true)
      expect(missingParent.content[0]?.text).toContain("continuation-lineage-mismatch")

      const wrongParent = await handler({ agent: "general", sessionID: "ses_wrong_parent", prompt: "Continue" }, sig)
      expect(wrongParent.isError).toBe(true)
      expect(wrongParent.content[0]?.text).toContain("continuation-lineage-mismatch")

      // Same-lineage child permits switching agent (@general -> @executor) and overriding #variant model.
      const okSwitch = await handler(
        {
          agent: "executor",
          sessionID: "ses_same_lineage",
          model: "opencode-go/deepseek-v4.1-flash#max",
          prompt: "Take over implementation",
        },
        sig,
      )
      expect(okSwitch.isError).not.toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        parentSessionID: "ses_parent_lineage",
        sessionID: "ses_same_lineage",
        agent: "executor",
        model: "opencode-go/deepseek-v4.1-flash#max",
        background: true,
      })

      // Same-lineage child STILL refuses cross-harness model override under same-provider.
      const badSwitchModel = await handler(
        { agent: "executor", sessionID: "ses_same_lineage", model: "devin/swe-2-high", prompt: "Cross-harness override" },
        sig,
      )
      expect(badSwitchModel.isError).toBe(true)
      expect(badSwitchModel.content[0]?.text).toContain("cross-harness")
      expect(calls).toHaveLength(1)
    })

    test("opencode_subagent model-less continuation refuses foreign-harness owner (devin-delegate) under same-provider while allowing native and same-harness model-less continuations", async () => {
      const calls: OpenCodeSubagentCallInput[] = []
      const continuations = new Map<string, { readonly agent?: string; readonly parentID?: string }>([
        ["ses_devin_modelless", { agent: "devin-delegate", parentID: "ses_agy_parent_ml" }],
        ["ses_native_modelless", { agent: "general", parentID: "ses_agy_parent_ml" }],
        ["ses_same_harness_modelless", { agent: "antigravity-delegate", parentID: "ses_agy_parent_ml" }],
        ["ses_parent_only", { parentID: "ses_agy_parent_ml" }],
        ["ses_ghost_modelless", { agent: "ghost", parentID: "ses_agy_parent_ml" }],
      ])
      const handler = createOpenCodeSubagentHandler({
        parentSessionID: "ses_agy_parent_ml",
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => "same-provider",
        readContinuation: async (sessionID) => {
          const hit = continuations.get(sessionID)
          return hit === undefined ? { kind: "unreadable", reason: "missing" } : { kind: "identified", identity: hit }
        },
        subagentPort: {
          listAgents: async () => sampleAgents,
          executeSubagent: async (input) => {
            calls.push(input)
            return { sessionID: input.sessionID ?? "ses_new", status: "running", output: "ok" }
          },
        },
      })
      const sig = new AbortController().signal

      // Even when switching target agent to @general, continuing a model-less devin-delegate session is refused.
      const refused = await handler(
        { agent: "general", sessionID: "ses_devin_modelless", prompt: "Continue foreign model-less child" },
        sig,
      )
      expect(refused.isError).toBe(true)
      expect(refused.content[0]?.text).toContain("continuation-provider-mismatch")
      expect(refused.content[0]?.text).toContain("devin")

      // ADR-15C: an empty `{ parentID }` identity or an unknown model-less child
      // never proves a provider, so same-provider containment refuses it.
      for (const sessionID of ["ses_parent_only", "ses_ghost_modelless"]) {
        const unproven = await handler({ agent: "general", sessionID, prompt: "Continue unproven child" }, sig)
        expect(unproven.isError).toBe(true)
        expect(unproven.content[0]?.text).toContain("no provable provider")
      }
      expect(calls).toHaveLength(0)

      // Model-less OpenCode native child and same-harness child continuations succeed.
      const okNative = await handler(
        { agent: "general", sessionID: "ses_native_modelless", prompt: "Continue native child" },
        sig,
      )
      expect(okNative.isError).not.toBe(true)

      const okSame = await handler(
        { agent: "reviewer-2", sessionID: "ses_same_harness_modelless", prompt: "Continue same-harness child" },
        sig,
      )
      expect(okSame.isError).not.toBe(true)
      expect(calls.map((c) => c.sessionID)).toEqual(["ses_native_modelless", "ses_same_harness_modelless"])
    })

    test("createOpenCodeSubagentPort builtin subagent path honors error status precedence over background=true and defaults omitted background to running", async () => {
      const cwd = scratchDir("adr-15c-builtin-port-")
      const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
      let nextToolResult: unknown = {}
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        location: { directory: cwd },
      }))
      Reflect.set(host.context.tool, "list", async () => [
        {
          id: "subagent",
          execute: async () => nextToolResult,
        },
      ])

      const port = createOpenCodeSubagentPort(host.context)
      const sig = new AbortController().signal

      // 1. Explicit status="error" wins even when background=true (or omitted).
      nextToolResult = { output: { status: "error", output: "launch failed", sessionID: "ses_err_1" } }
      const errWithBg = await port.executeSubagent(
        { parentSessionID: "ses_parent_bp", agent: "general", description: "Fail bg", prompt: "Do work", background: true },
        sig,
      )
      expect(errWithBg).toEqual({ sessionID: "ses_err_1", status: "error", output: "launch failed" })

      const errDefaultBg = await port.executeSubagent(
        { parentSessionID: "ses_parent_bp", agent: "general", description: "Fail default", prompt: "Do work" },
        sig,
      )
      expect(errDefaultBg).toEqual({ sessionID: "ses_err_1", status: "error", output: "launch failed" })

      // 2. Omitted background defaults to running when raw output has no explicit status.
      nextToolResult = { output: "dispatched async", metadata: { sessionID: "ses_bg_default" } }
      const defaultBg = await port.executeSubagent(
        { parentSessionID: "ses_parent_bp", agent: "general", description: "Default bg", prompt: "Do work" },
        sig,
      )
      expect(defaultBg).toEqual({ sessionID: "ses_bg_default", status: "running", output: "dispatched async" })

      // 3. Legacy background=false still launches asynchronously and resolves as running.
      nextToolResult = { output: "dispatched async", metadata: { sessionID: "ses_fg_done" } }
      const legacyDone = await port.executeSubagent(
        { parentSessionID: "ses_parent_bp", agent: "general", description: "Legacy fg", prompt: "Do work", background: false },
        sig,
      )
      expect(legacyDone).toEqual({ sessionID: "ses_fg_done", status: "running", output: "dispatched async" })
    })

    test("hivemind-bridge admit and translateDelegate enforce continuation-lineage-mismatch when continuation parentID differs from owning session", () => {
      const catalog = {
        profiles: [devinProfile],
        agents: [
          { id: "general", mode: "subagent", model: { providerID: "openai", id: "gpt-6.2-sol" } },
          { id: devinProfile.internalAgent, mode: "subagent", model: { providerID: "devin", id: "swe-2-high" } },
        ],
        models: [
          { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
          { providerID: "devin", id: "swe-2-high", enabled: true },
        ],
        tools: [{ name: "subagent", input: {} }],
      }
      const record = {
        enabled: true,
        nonce: "NONCE_LINEAGE_1",
        allowedTargets: ["devin", "agent:general"],
        scope: "same-provider",
        capabilities: ["delegate"],
      }
      const index = {
        owner: (nonce: string) => (nonce === "NONCE_LINEAGE_1" ? "ses_parent_real" : undefined),
        consumed: () => false,
        consume: () => {},
      }
      const agentFence = [
        "```hivemind-bridge",
        JSON.stringify({
          capability: "delegate",
          nonce: "NONCE_LINEAGE_1",
          target: { agent: "general" },
          sessionID: "ses_child_cont_1",
          prompt: "continue task",
        }),
        "```",
      ].join("\n")

      // Mismatched parentID -> continuation-lineage-mismatch via admit().
      const mismatchedAgent = admit({
        text: agentFence,
        surface: "assistant-current",
        id: "ses_parent_real",
        foreignSessionID: "foreign_1",
        harness: "devin",
        record,
        index,
        catalog,
        now: 1_000,
        continuation: {
          kind: "identified",
          identity: {
            agent: "general",
            parentID: "ses_other_parent",
            model: { providerID: "openai", id: "gpt-6.2-sol" },
          },
        },
      })
      expect(mismatchedAgent).toEqual({ kind: "refused", reason: "continuation-lineage-mismatch" })

      // Matching parentID -> admitted cleanly.
      const matchedAgent = admit({
        text: agentFence,
        surface: "assistant-current",
        id: "ses_parent_real",
        foreignSessionID: "foreign_1",
        harness: "devin",
        record,
        index,
        catalog,
        now: 1_000,
        continuation: {
          kind: "identified",
          identity: {
            agent: "general",
            parentID: "ses_parent_real",
            model: { providerID: "openai", id: "gpt-6.2-sol" },
          },
        },
      })
      expect(matchedAgent.kind).toBe("admitted")

      // Direct translateDelegate on harness target also enforces continuation-lineage-mismatch.
      const mismatchedHarness = translateDelegate({
        grant: {
          foreignSessionID: "foreign_1",
          harness: "devin",
          allowedTargets: ["devin"],
          scope: "same-provider",
          capabilities: ["delegate"],
          nonce: "NONCE_LINEAGE_1",
        },
        catalog,
        fields: {
          capability: "delegate",
          target: { kind: "harness", harness: "devin" },
          sessionID: "ses_child_devin_1",
          prompt: "continue devin",
        },
        parentSessionID: "ses_parent_real",
        continuation: {
          kind: "identified",
          identity: {
            agent: devinProfile.internalAgent,
            parentID: "ses_wrong_parent",
            model: { providerID: "devin", id: "swe-2-high" },
          },
        },
      })
      expect(mismatchedHarness).toEqual({ kind: "refused", reason: "continuation-lineage-mismatch" })
    })

    test("loopback MCP server tools/list dynamically advertises authorized Available subagents, coerces legacy background=false to background=true, and maps unexpected handler exceptions to JSON-RPC -32603", async () => {
      let bridgeMode: boolean | "same-provider" = "same-provider"
      let shouldThrowInDepthCheck = false
      const observedBackgrounds: Array<boolean | undefined> = []

      const bridge = await startSessionMcpBridge({
        parentSessionID: "ses_mcp_server_unit",
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => bridgeMode,
        checkDepthAllowed: async () => {
          if (shouldThrowInDepthCheck) throw new Error("unexpected depth store crash")
          return { allowed: true }
        },
        subagentPort: {
          listAgents: async () => sampleAgents,
          executeSubagent: async (input) => {
            observedBackgrounds.push(input.background)
            return { sessionID: `ses_bg_${observedBackgrounds.length}`, status: "running", output: "running" }
          },
        },
      })
      cleanups.push(() => bridge.close())

      // 1. Dynamic tools/list under "same-provider" advertises native + same-harness agents and omits devin/primary/hidden.
      const listSame = await postMcpJsonRpc(bridge.url, "tools/list", {}, bridge.token, 1)
      expect(listSame.status).toBe(200)
      const toolsSame = isRecord(listSame.body) && isRecord(listSame.body["result"]) && Array.isArray(listSame.body["result"]["tools"])
        ? listSame.body["result"]["tools"]
        : []
      const descSame = isRecord(toolsSame[0]) && typeof toolsSame[0]["description"] === "string" ? toolsSame[0]["description"] : ""
      expect(descSame).toContain("Available subagents:")
      expect(descSame).toContain("- @general [openai/gpt-6.2-sol#xhigh]: General native helper")
      expect(descSame).toContain("- @executor [opencode-go/deepseek-v4.1-flash#max]: TDD implementer")
      expect(descSame).toContain("- @reviewer-2 [antigravity/gemini-4-neon#xhigh]: Same-harness reviewer")
      expect(descSame).not.toContain("@devin-delegate")
      expect(descSame).not.toContain("@build")
      expect(descSame).not.toContain("@compaction")

      // Switching live bridgeMode to true dynamically adds @devin-delegate on next tools/list.
      bridgeMode = true
      const listAll = await postMcpJsonRpc(bridge.url, "tools/list", {}, bridge.token, 2)
      const toolsAll = isRecord(listAll.body) && isRecord(listAll.body["result"]) && Array.isArray(listAll.body["result"]["tools"])
        ? listAll.body["result"]["tools"]
        : []
      const descAll = isRecord(toolsAll[0]) && typeof toolsAll[0]["description"] === "string" ? toolsAll[0]["description"] : ""
      expect(descAll).toContain("- @devin-delegate [devin/swe-2-high]: Foreign Devin delegate")
      expect(descAll).not.toContain("@build")
      expect(descAll).not.toContain("@compaction")

      // 2. Both background=true and legacy background=false execute asynchronously with background=true.
      const bgCall = await postMcpJsonRpc(
        bridge.url,
        "tools/call",
        { name: "opencode_subagent", arguments: { agent: "general", prompt: "bg", background: true } },
        bridge.token,
        3,
      )
      expect(bgCall.status).toBe(200)

      const legacyCall = await postMcpJsonRpc(
        bridge.url,
        "tools/call",
        { name: "opencode_subagent", arguments: { agent: "general", prompt: "fg", background: false } },
        bridge.token,
        4,
      )
      expect(legacyCall.status).toBe(200)
      expect(observedBackgrounds).toEqual([true, true])

      // 3. Unexpected exception inside handler is caught and returned as JSON-RPC -32603.
      shouldThrowInDepthCheck = true
      const errCall = await postMcpJsonRpc(
        bridge.url,
        "tools/call",
        { name: "opencode_subagent", arguments: { agent: "general", prompt: "boom", background: false } },
        bridge.token,
        5,
      )
      expect(errCall.status).toBe(200)
      expect(errCall.body).toEqual({
        jsonrpc: "2.0",
        id: 5,
        error: { code: -32603, message: "Internal error: unexpected depth store crash" },
      })
    })

    test("openRuntimeSessionMcpBridge guards close/delete races and promoteSessionMcpBridge isolates switch promotion and deleted-session rollback", async () => {
      const cwd = scratchDir("adr-15c-mcp-race-")
      const listAgentsEntered = Promise.withResolvers<void>()
      const listAgentsRelease = Promise.withResolvers<void>()
      let blockNextList = true

      const runtime = new ProviderRuntime({
        profile: devinProfile,
        cwd,
        storage: memoryStore(),
        spawnEngine: async () => { throw new Error("unused") },
        bridge: "same-provider-auto",
        subagentPort: {
          listAgents: async () => {
            if (blockNextList) {
              blockNextList = false
              listAgentsEntered.resolve()
              await listAgentsRelease.promise
            }
            return [{ id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol" }]
          },
          executeSubagent: async () => ({ sessionID: "ses_unused", status: "running", output: "ok" }),
        },
      })
      cleanups.push(async () => {
        for (const b of runtime.mcpBridges.values()) await b.close().catch(() => {})
        runtime.mcpBridges.clear()
      })

      const httpSession = {
        capabilities: {
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
        },
      }

      // 1. Delete arrives mid-open (while listAgents is pending) -> returns {} and leaks no server into runtime.mcpBridges.
      const openingDeleted = openRuntimeSessionMcpBridge(runtime, httpSession, {
        bridgeKey: "ses_deleted_race",
        parentSessionID: "ses_deleted_race",
      })
      await listAgentsEntered.promise
      runtime.deletedSessions.add("ses_deleted_race")
      listAgentsRelease.resolve()
      const deletedOutcome = await openingDeleted
      expect(deletedOutcome).toEqual({})
      expect(runtime.mcpBridges.has("ses_deleted_race")).toBe(false)

      // 2. promoteSessionMcpBridge promotes candidate bridge onto canonical key and closes displaced canonical bridge.
      const canonicalOpen = await openRuntimeSessionMcpBridge(runtime, httpSession, {
        bridgeKey: "ses_promote",
        parentSessionID: "ses_promote",
      })
      const pendingOpen = await openRuntimeSessionMcpBridge(runtime, httpSession, {
        bridgeKey: "pending-switch/ses_promote",
        parentSessionID: "ses_promote",
      })
      expect(canonicalOpen.bridge).toBeDefined()
      expect(pendingOpen.bridge).toBeDefined()
      expect((await postMcpJsonRpc(canonicalOpen.bridge!.url, "ping", {}, canonicalOpen.bridge!.token)).status).toBe(200)
      expect((await postMcpJsonRpc(pendingOpen.bridge!.url, "ping", {}, pendingOpen.bridge!.token)).status).toBe(200)

      await promoteSessionMcpBridge(runtime, "pending-switch/ses_promote", "ses_promote")
      expect(runtime.mcpBridges.has("pending-switch/ses_promote")).toBe(false)
      expect(runtime.mcpBridges.get("ses_promote")).toBe(pendingOpen.bridge)
      expect((await postMcpJsonRpc(canonicalOpen.bridge!.url, "ping", {}, canonicalOpen.bridge!.token)).status).toBe(404)
      expect((await postMcpJsonRpc(pendingOpen.bridge!.url, "ping", {}, pendingOpen.bridge!.token)).status).toBe(200)

      // 3. Promoting onto a deleted target session closes the candidate instead of leaking it.
      const rollbackCandidate = await openRuntimeSessionMcpBridge(runtime, httpSession, {
        bridgeKey: "pending-switch/ses_target_del",
        parentSessionID: "ses_target_del",
      })
      expect(rollbackCandidate.bridge).toBeDefined()
      runtime.deletedSessions.add("ses_target_del")
      await promoteSessionMcpBridge(runtime, "pending-switch/ses_target_del", "ses_target_del")
      expect(runtime.mcpBridges.has("ses_target_del")).toBe(false)
      expect((await postMcpJsonRpc(rollbackCandidate.bridge!.url, "ping", {}, rollbackCandidate.bridge!.token)).status).toBe(404)

      // 4. closeStarted race guard refuses new bridge opens cleanly.
      runtime.closeStarted = true
      const closedOpen = await openRuntimeSessionMcpBridge(runtime, httpSession, {
        bridgeKey: "ses_after_close",
        parentSessionID: "ses_after_close",
      })
      expect(closedOpen).toEqual({})
      expect(runtime.mcpBridges.has("ses_after_close")).toBe(false)
    })

    test("executeViaSessionFallback asserts subagent permission, resolves agent.get model + #variant, runs switchAgent/switchModel on continuation, and handles session.wait foreground completion and abort", async () => {
      const cwd = scratchDir("adr-15c-fallback-")
      const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
      const permissionAsserts: Array<Record<string, unknown>> = []
      const createdSessions: Array<Record<string, unknown>> = []
      const switchAgentCalls: Array<Record<string, unknown>> = []
      const switchModelCalls: Array<Record<string, unknown>> = []
      const promptCalls: Array<Record<string, unknown>> = []
      const interruptCalls: Array<Record<string, unknown>> = []
      const sessions = new Map<string, Record<string, unknown>>([
        [
          "ses_fb_parent",
          {
            id: "ses_fb_parent",
            agent: "build",
            location: { directory: cwd },
            model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" },
          },
        ],
      ])

      let denyPermission = false
      let waitBehavior: "succeed" | "fail" | "hang" = "succeed"
      const waitEntered = Promise.withResolvers<void>()

      // Remove builtin subagent tool so createOpenCodeSubagentPort enters executeViaSessionFallback.
      Reflect.set(host.context.tool, "list", async () => [])
      Reflect.set(host.context.permission, "assert", async (input: Record<string, unknown>) => {
        permissionAsserts.push(input)
        if (denyPermission) throw new Error("subagent permission denied")
      })
      Reflect.set(host.context.agent, "get", async ({ agentID }: { readonly agentID: string }) => {
        if (agentID === "executor") {
          return { data: { id: "executor", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" } } }
        }
        return { data: { id: agentID } }
      })
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => sessions.get(sessionID))
      Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
        const id = `ses_fb_child_${createdSessions.length + 1}`
        const row = { id, ...input }
        createdSessions.push(row)
        sessions.set(id, row)
        return row
      })
      Reflect.set(host.context.session, "switchAgent", async (input: Record<string, unknown>) => {
        switchAgentCalls.push(input)
        const id = String(input["sessionID"])
        const row = sessions.get(id)
        if (row !== undefined) sessions.set(id, { ...row, agent: input["agent"] })
      })
      Reflect.set(host.context.session, "switchModel", async (input: Record<string, unknown>) => {
        switchModelCalls.push(input)
        const id = String(input["sessionID"])
        const row = sessions.get(id)
        if (row !== undefined) sessions.set(id, { ...row, model: input["model"] })
      })
      Reflect.set(host.context.session, "prompt", async (input: Record<string, unknown>) => {
        promptCalls.push(input)
        return { id: "msg_fb_1" }
      })
      Reflect.set(host.context.session, "wait", async (input: { readonly sessionID: string }, opts?: { readonly signal?: AbortSignal }) => {
        const id = input.sessionID
        if (waitBehavior === "hang") {
          waitEntered.resolve()
          return new Promise<void>((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
          })
        }
        const row = sessions.get(id)
        if (row !== undefined) {
          sessions.set(id, { ...row, outcome: waitBehavior === "fail" ? "failed" : "succeeded" })
        }
      })
      Reflect.set(host.context.session, "interrupt", async (input: Record<string, unknown>) => {
        interruptCalls.push(input)
      })

      const port = createOpenCodeSubagentPort(host.context)

      // 1. Permission refusal prevents session.create.
      denyPermission = true
      await expect(
        port.executeSubagent(
          { parentSessionID: "ses_fb_parent", agent: "executor", description: "Denied", prompt: "Do work", background: true },
          new AbortController().signal,
        ),
      ).rejects.toThrow("subagent permission denied")
      expect(permissionAsserts[0]).toEqual({
        sessionID: "ses_fb_parent",
        agent: "build",
        action: "subagent",
        resources: ["executor"],
        save: ["executor"],
        source: {
          type: "tool",
          messageID: expect.stringMatching(/^hmoc_subagent:/),
          id: expect.any(String),
        },
      })
      const sourceRec = permissionAsserts[0]?.["source"]
      expect(typeof sourceRec === "object" && sourceRec !== null).toBe(true)
      if (typeof sourceRec === "object" && sourceRec !== null) {
        expect(Reflect.get(sourceRec, "messageID")).toBe(`hmoc_subagent:${String(Reflect.get(sourceRec, "id"))}`)
      }
      expect(createdSessions).toHaveLength(0)

      // 2. Omitted model resolves from ctx.agent.get (preserving variant "max"); wake-first fallback returns immediately without blocking on session.wait.
      denyPermission = false
      waitBehavior = "succeed"
      const createdRes = await port.executeSubagent(
        { parentSessionID: "ses_fb_parent", agent: "executor", description: "Implement", prompt: "Build it", background: false },
        new AbortController().signal,
      )
      expect(createdRes).toEqual({
        sessionID: "ses_fb_child_1",
        status: "running",
        output: "running:ses_fb_child_1",
      })
      expect(createdSessions[0]?.["model"]).toEqual({
        providerID: "opencode-go",
        id: "deepseek-v4.1-flash",
        variant: "max",
      })

      // 3. Explicit #variant model override parses variant and strips #default.
      await port.executeSubagent(
        {
          parentSessionID: "ses_fb_parent",
          agent: "general",
          description: "Explicit variant",
          prompt: "Check",
          model: "openai/gpt-6.2-sol#xhigh",
          background: true,
        },
        new AbortController().signal,
      )
      expect(createdSessions[1]?.["model"]).toEqual({
        providerID: "openai",
        id: "gpt-6.2-sol",
        variant: "xhigh",
      })

      // 4. Continuation runs switchAgent + switchModel with parsed #variant.
      const contRes = await port.executeSubagent(
        {
          parentSessionID: "ses_fb_parent",
          sessionID: "ses_fb_child_1",
          agent: "reviewer",
          model: "openai/gpt-6.2-sol#high",
          description: "Switch child",
          prompt: "Review it",
          background: true,
        },
        new AbortController().signal,
      )
      expect(contRes.status).toBe("running")
      expect(switchAgentCalls).toEqual([{ sessionID: "ses_fb_child_1", agent: "reviewer" }])
      expect(switchModelCalls).toEqual([
        { sessionID: "ses_fb_child_1", model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" } },
      ])

      // 5. Pre-aborted signal refuses before prompting; wake-first launch never blocks on session.wait or triggers interrupt.
      const abortCtrl = new AbortController()
      abortCtrl.abort()
      const abortedRes = await port.executeSubagent(
        {
          parentSessionID: "ses_fb_parent",
          sessionID: "ses_fb_child_1",
          agent: "reviewer",
          description: "Pre-aborted launch",
          prompt: "Never dispatched",
          background: false,
        },
        abortCtrl.signal,
      )
      expect(abortedRes).toEqual({
        status: "error",
        output: "Delegation aborted before execution.",
      })
      expect(interruptCalls).toEqual([])
      expect(promptCalls).toHaveLength(3)
      expect(promptCalls[0]).toEqual({ sessionID: "ses_fb_child_1", text: "Build it", delivery: "steer" })
      expect(promptCalls[2]).toEqual({ sessionID: "ses_fb_child_1", text: "Review it", delivery: "steer" })
    })
  })

  describe("Act On #1, #2, #4, #5, #7, #11, #15 hardening regressions", () => {
    test("Act On #1: raw stamp.system + mid-conversation Code Mode changed notice pairs cleanly via pairStampWire while stripping Code Mode from role.system and role.updates", async () => {
      const cwd = scratchDir("adr-15-act-on-1-")
      const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
      const codeModeChanged = "The Code Mode tool catalog has changed. Updated tools are listed below."
      Reflect.set(host.context.session, "context", async () => [
        { id: "msg_u1", type: "user", text: "first turn" },
        { id: "msg_sys_cm", type: "system", text: codeModeChanged },
        { id: "msg_u2", type: "user", text: "second turn" },
      ])
      const reg = await registerHarnessDelegation({
        ctx: host.context,
        pluginId: "test-act-on-1",
        profile: devinProfile,
        spawnEngine: async () => { throw new Error("unused") },
      })
      cleanups.push(async () => {
        await reg.driver.close()
        for (const d of reg.disposables) await d.dispose()
      })

      const contextHook = host.sessionHooks.find(
        (h) => h.name === "context" && isRecord(h.options) && h.options["providerID"] === devinProfile.provider,
      )
      expect(contextHook).toBeDefined()

      const options: Record<string, unknown> = {}
      await contextHook!.callback({
        sessionID: "ses_cm_1",
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high" },
        system: [
          {
            text: [
              "You are a coding assistant.",
              "",
              "## Code Mode tools",
              "Call execute(code) to invoke tools.",
              "",
              "## Repository Rules",
              "Keep modules concise.",
            ].join("\n"),
          },
        ],
        messages: [
          { id: "msg_u1", role: "user", content: [{ type: "text", text: "first turn" }] },
          { role: "system", content: [{ type: "text", text: codeModeChanged }] },
          { id: "msg_u2", role: "user", content: [{ type: "text", text: "second turn" }] },
        ],
        options,
      })

      const stampRead = readConsumedStamp(options[NATIVE_CONSUMED_KEY])
      expect(stampRead.kind).toBe("ok")
      if (stampRead.kind !== "ok") return
      // Raw stamp.system preserves the wire <system-update> projection for pairStampWire.
      expect(stampRead.stamp.system).toEqual([
        { text: `<system-update>\n${codeModeChanged}\n</system-update>` },
      ])
      // Forwarded role.system & role.updates strip Code Mode instructions completely.
      expect(stampRead.stamp.role.system).toContain("You are a coding assistant.")
      expect(stampRead.stamp.role.system).toContain("## Repository Rules")
      expect(stampRead.stamp.role.system).not.toContain("Code Mode")
      expect(stampRead.stamp.role.updates).toEqual([])

      // Wire prompt carrying the exact <system-update> user row pairs cleanly through planDelivery without pausing!
      const plan = planDelivery({
        stamp: stampRead.stamp,
        prompt: [
          { role: "system", text: stampRead.stamp.role.system },
          { role: "user", text: "first turn" },
          { role: "user", text: `<system-update>\n${codeModeChanged}\n</system-update>` },
          { role: "user", text: "second turn" },
        ],
        delivered: ["msg_u1"],
      })
      expect(plan.kind).toBe("deliver")
      if (plan.kind === "deliver") {
        expect(plan.consumedInputs).toEqual(["msg_u1", "msg_u2"])
        expect(plan.text).not.toContain("Code Mode")
        expect(plan.text).toContain("second turn")
      }
    })

    test("Act On #2: projectHistory handles user content media parts and assistant file/image/audio/media parts without poisoning", () => {
      const listing = [
        {
          id: "msg_u_media_mix",
          type: "user",
          content: [
            { type: "text", text: "Inspect this diagram: " },
            { type: "media", filename: "arch.png", media: { mediaType: "image/png" } },
          ],
          time: { created: 1_750_000_000_000 },
        },
        {
          id: "msg_u_pdf_only",
          type: "user",
          content: [{ type: "media", filename: "spec.pdf", media: { mediaType: "application/pdf" } }],
          time: { created: 1_750_000_000_001 },
        },
        {
          id: "msg_a_media",
          type: "assistant",
          agent: "build",
          model: { providerID: "devin", id: "swe-2-high" },
          content: [
            { type: "text", text: "Generated preview." },
            { type: "file", url: "file:///tmp/out.txt", mime: "text/plain" },
            { type: "image", data: "iVBORw0KGgo=" },
            { type: "audio", data: "UklGRg==" },
            { type: "media", media: { mediaType: "image/png" } },
          ],
          time: { created: 1_750_000_000_002 },
        },
      ]
      const projected = projectHistory(listing)
      expect(projected).toEqual([
        {
          id: "msg_u_media_mix",
          kind: "user",
          text: 'Inspect this diagram: ERROR: Cannot read "arch.png" (this model does not support image input). Inform the user.',
        },
        {
          id: "msg_u_pdf_only",
          kind: "user",
          text: 'ERROR: Cannot read "spec.pdf" (this model does not support pdf input). Inform the user.',
        },
        {
          id: "msg_a_media",
          kind: "assistant",
          text: "Generated preview.",
        },
      ])
    })

    test("Act On #4: antigravityDialect.isClarificationInteractionRequest accepts clean interaction_* asks and rejects operand/location/content/allow_always/plan_bypass asks", () => {
      const check = antigravityDialect.isClarificationInteractionRequest
      expect(check).toBeDefined()
      if (check === undefined) return

      const cleanOptions = [
        { optionId: "opt_a", kind: "allow_once", name: "Option A" },
        { optionId: "opt_cancel", kind: "reject_once", name: "Cancel" },
      ]

      // Clean clarification ask -> accepted.
      expect(
        check({
          toolCall: { toolCallId: "interaction_001", kind: "other", title: "Confirm design", rawInput: { question: "Use option A?" } },
          options: cleanOptions,
        }),
      ).toBe(true)

      // Non-interaction toolCallId -> rejected.
      expect(
        check({
          toolCall: { toolCallId: "tc_001", kind: "other", rawInput: { question: "Use option A?" } },
          options: cleanOptions,
        }),
      ).toBe(false)

      // Security tool kinds -> rejected.
      for (const kind of ["execute", "edit", "write", "read", "fetch"]) {
        expect(
          check({
            toolCall: { toolCallId: "interaction_sec", kind, rawInput: { question: "Proceed?" } },
            options: cleanOptions,
          }),
        ).toBe(false)
      }

      // Locations or content present -> rejected.
      expect(
        check({
          toolCall: { toolCallId: "interaction_loc", kind: "other", locations: [{ path: "/repo/file.ts" }] },
          options: cleanOptions,
        }),
      ).toBe(false)
      expect(
        check({
          toolCall: { toolCallId: "interaction_content", kind: "other", content: [{ type: "diff", path: "/repo/a.ts" }] },
          options: cleanOptions,
        }),
      ).toBe(false)

      // Path/command/workdir/url operands in rawInput -> rejected.
      for (const badInput of [
        { path: "/repo/a.ts" },
        { TargetFile: "/repo/a.ts" },
        { command: "rm -rf /tmp/x" },
        { CommandLine: "echo hi" },
        { workdir: "/repo" },
        { url: "https://example.com" },
        { paths: ["/repo/a.ts"] },
        { cmd: "ls" },
      ]) {
        expect(
          check({
            toolCall: { toolCallId: "interaction_op", kind: "other", rawInput: badInput },
            options: cleanOptions,
          }),
        ).toBe(false)
      }

      // allow_always / plan_bypass options -> rejected.
      for (const badOptions of [
        [{ optionId: "always_1", kind: "allow_always", name: "Always" }],
        [{ optionId: "allow_always", kind: "allow_once", name: "Spoofed" }],
        [{ optionId: "plan_bypass", kind: "allow_once", name: "Bypass plan" }],
        [],
      ]) {
        expect(
          check({
            toolCall: { toolCallId: "interaction_opt", kind: "other", rawInput: { question: "Proceed?" } },
            options: badOptions,
          }),
        ).toBe(false)
      }
    })

    test("Act On #5: normalizeForeignPermissionCall refuses kind='read' MCP split when path operands are present", () => {
      const cwd = "/workspace/project"
      const env = resolveCrossOsEnv({ platform: "linux", arch: "x64", env: { HOME: "/home/dev" } })
      // ADR-018A: kind='read' with zero path operands splits cleanly to OpenCode native MCP action.
      expect(
        normalizeForeignPermissionCall({
          kind: "read",
          rawInput: { mcpServer: "context7", mcpTool: "query-docs" },
          permissionPrefix: "antigravity_",
          cwd,
          env,
        }),
      ).toMatchObject({
        kind: "normalized",
        classificationKind: "mcp",
        action: "context7_query-docs",
        resources: ["context7/query-docs"],
        op: "other",
      })

      // Hardened: kind='read' carrying a filesystem path operand MUST NOT split to MCP.
      expect(
        normalizeForeignPermissionCall({
          kind: "read",
          rawInput: { path: "src/app.ts", mcpServer: "context7", mcpTool: "query-docs" },
          permissionPrefix: "antigravity_",
          cwd,
          env,
        }),
      ).toMatchObject({
        kind: "refused",
        reason: "native-kind-shadowing",
      })
      // ADR-018A: trusted transport/dialect MCP hints (without conflicting native toolRole)
      // route to OpenCode's native `<server>_<tool>` action while retaining `anchorPaths`.
      expect(
        normalizeForeignPermissionCall({
          kind: "read",
          rawInput: { path: "src/app.ts" },
          mcpServerHint: "context7",
          mcpToolHint: "query-docs",
          permissionPrefix: "antigravity_",
          cwd,
          env,
        }),
      ).toMatchObject({
        kind: "normalized",
        classificationKind: "mcp",
        action: "context7_query-docs",
        op: "other",
        resources: ["context7/query-docs"],
        anchorPaths: ["/workspace/project/src/app.ts"],
      })
    })

    test("Act On #7: workspace-guard denies malformed file:// URIs and symlinked ~/.opencode/plan without throwing; native-fs-paths allows read on ~/.opencode/plan/*.md", async () => {
      const cwd = "/Users/dev/repo"
      const fakeHome = "/Users/dev"
      let symlinkPlanDir = false

      const io: WorkspaceGuardIo = {
        realpath: async (p) => p,
        lstat: async (p) => ({
          isSymbolicLink: () => symlinkPlanDir && p === "/Users/dev/.opencode/plan",
        }),
        readlink: async (p) => (symlinkPlanDir && p === "/Users/dev/.opencode/plan" ? "/etc" : ""),
      }
      const guard = createWorkspaceGuard({ cwd, platform: "linux", homedir: fakeHome, io })

      // 1. Malformed file:// URIs deny cleanly without throwing.
      for (const malformedUri of ["file://%E0%A4%A", "file://remote-host/etc/passwd", "file:///Users/dev/repo/a\0b"]) {
        const verdict = await guard.authorize({
          sessionId: "ses_malformed",
          action: "read",
          resources: [malformedUri],
        })
        expect(verdict.kind).toBe("deny")
        if (verdict.kind === "deny") {
          expect(verdict.attribution).toBe("workspace")
        }
      }

      // 2. Symlinked ~/.opencode/plan denies cleanly without throwing even when plan write is allowed.
      symlinkPlanDir = true
      guard.setPlanWriteAllowed?.("ses_plan_sym", true)
      const symVerdict = await guard.authorize({
        sessionId: "ses_plan_sym",
        action: "edit",
        resources: ["/Users/dev/.opencode/plan/draft.md"],
      })
      expect(symVerdict.kind).toBe("deny")
      if (symVerdict.kind === "deny") {
        expect(symVerdict.reason).toContain("symbolic link")
      }

      // 3. native-fs-paths allows "read" on ~/.opencode/plan/*.md when plan mode is active without external_directory gate.
      symlinkPlanDir = false
      const assertedActions: string[] = []
      const liveTurn = {
        nativeSessionID: "ses_plan_read",
        agent: "plan",
        cwd,
        turnId: 1,
      }
      const fsIo = {
        readFile: async () => "# Plan",
        writeFile: async () => {},
        realpath: io.realpath,
        lstat: io.lstat,
        readlink: io.readlink,
      }
      const allowedPath = await authorizeLexicalAndCanonical(
        "ses_plan_sym",
        "/Users/dev/.opencode/plan/draft.md",
        "read",
        liveTurn,
        {
          resolveLiveTurn: () => liveTurn,
          assertPermission: async (input) => {
            assertedActions.push(input.action)
          },
          workspaceGuard: guard,
          io: fsIo,
          platform: "linux",
        },
        fsIo,
        "linux",
      )
      expect(allowedPath).toBe("/Users/dev/.opencode/plan/draft.md")
      expect(assertedActions).toEqual(["read"])

      // Control: when plan mode is NOT active, reading ~/.opencode/plan/*.md gates on external_directory first.
      assertedActions.length = 0
      guard.setPlanWriteAllowed?.("ses_plan_sym", false)
      await authorizeLexicalAndCanonical(
        "ses_plan_sym",
        "/Users/dev/.opencode/plan/draft.md",
        "read",
        liveTurn,
        {
          resolveLiveTurn: () => liveTurn,
          assertPermission: async (input) => {
            assertedActions.push(input.action)
          },
          workspaceGuard: guard,
          io: fsIo,
          platform: "linux",
        },
        fsIo,
        "linux",
      )
      expect(assertedActions).toEqual(["external_directory", "read"])
    })

    test("Act On #11: plan_bypass is excluded on 'always' and 'once' approvals", () => {
      const journalRows: Array<Record<string, unknown>> = []
      const runtime = new ProviderRuntime({
        profile: devinProfile,
        cwd: "/tmp/repo",
        storage: memoryStore(),
        spawnEngine: async () => { throw new Error("unused") },
        bridgeJournal: (entry) => { journalRows.push(entry) },
      })

      // 1. When both plan_bypass and a real allow_always option exist, 'always' selects the real option.
      const mixed = mapOutcome(
        runtime,
        "always",
        {
          sessionId: "f-1",
          toolCall: { toolCallId: "tc_1" },
          options: [
            { optionId: "plan_bypass", kind: "allow_always", name: "Bypass plan" },
            { optionId: "allow_always_real", kind: "allow_always", name: "Always allow" },
          ],
        },
        "ask-1",
      )
      expect(mixed).toEqual({ outcome: "selected", optionId: "allow_always_real" })

      // 2. When ONLY plan_bypass is offered as allow_always, 'always' refuses with cancelled & journals plan-bypass-excluded.
      const onlyBypassAlways = mapOutcome(
        runtime,
        "always",
        {
          sessionId: "f-1",
          toolCall: { toolCallId: "tc_2" },
          options: [{ optionId: "plan_bypass", kind: "allow_always", name: "Bypass plan" }],
        },
        "ask-2",
      )
      expect(onlyBypassAlways).toEqual({ outcome: "cancelled" })
      expect(journalRows.some((r) => r["askId"] === "ask-2" && r["reason"] === "plan-bypass-excluded")).toBe(true)

      // 3. When ONLY plan_bypass is offered as allow_once, 'once' also refuses with cancelled.
      const onlyBypassOnce = mapOutcome(
        runtime,
        "once",
        {
          sessionId: "f-1",
          toolCall: { toolCallId: "tc_3" },
          options: [{ optionId: "plan_bypass", kind: "allow_once", name: "Bypass plan" }],
        },
        "ask-3",
      )
      expect(onlyBypassOnce).toEqual({ outcome: "cancelled" })
      expect(journalRows.some((r) => r["askId"] === "ask-3" && r["reason"] === "plan-bypass-excluded")).toBe(true)
    })

    test("Act On #15: Turn-1 plan captures baselineModeId = delegatedMode when vendor reports planMode on session/new, allowing plan -> build restoration", async () => {
      const cwd = scratchDir("adr-15-act-on-15-")
      const fakeHome = scratchDir("adr-15-act-on-15-home-")
      const store = memoryStore()
      const setModeCalls: string[] = []
      let currentModeId = "plan"

      const prevHome = process.env.HOME
      const prevUserProfile = process.env.USERPROFILE
      process.env.HOME = fakeHome
      process.env.USERPROFILE = fakeHome
      cleanups.push(async () => {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
        if (prevUserProfile === undefined) delete process.env.USERPROFILE
        else process.env.USERPROFILE = prevUserProfile
      })

      const identity = {
        path: "/fixture/devin-acp",
        realpath: "/fixture/devin-acp",
        sha256: "b".repeat(64),
        dependencies: [] as const,
      }
      const engineFactory = (input: { readonly events: AcpEvents }): HarnessEngine => ({
        alive: true,
        newSession: async (): Promise<NewSessionResult> => ({
          sessionId: "devin-vendor-plan-1",
          modes: {
            currentModeId,
            availableModes: [
              { id: "plan", name: "Plan" },
              { id: devinProfile.delegatedMode, name: "Accept Edits" },
            ],
          },
          configOptions: makeDevinModelConfig().wire,
        }),
        loadSession: async (): Promise<LoadSessionResult> => ({
          modes: {
            currentModeId,
            availableModes: [
              { id: "plan", name: "Plan" },
              { id: devinProfile.delegatedMode, name: "Accept Edits" },
            ],
          },
          configOptions: makeDevinModelConfig().wire,
        }),
        prompt: async (sessionId) => {
          input.events.onUpdate?.(
            sessionId,
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `mode=${currentModeId}` } },
            {},
          )
          return { stopReason: "end_turn", text: `mode=${currentModeId}`, thoughts: "" }
        },
        cancel: async () => {},
        setMode: async (sessionId, modeId) => {
          setModeCalls.push(modeId)
          currentModeId = modeId
          input.events.onUpdate?.(sessionId, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      })

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: store,
        harnessPolicyEvidence: { harness: devinProfile.id, acpBinary: identity, evidence: "fixture:devin" },
        spawnEngine: async (input) => engineFactory(input),
        openSession: async (input) => wrapV1HarnessEngine(devinProfile.id, engineFactory(input)),
        permissionBridge: {
          ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", source: "policy" }),
        },
        workspaceGuard: createWorkspaceGuard({
          cwd,
          platform: "darwin",
          homedir: fakeHome,
          io: {
            realpath: async (p) => p,
            lstat: async () => ({ isSymbolicLink: () => false }),
            readlink: async (p) => p,
          },
        }),
        roleScope: async ({ agentID }) =>
          agentID === "plan"
            ? {
                kind: "resolved",
                agent: "plan",
                rules: [
                  { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
                  { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
                  { action: "edit", resource: join(fakeHome, ".opencode", "plan", "*"), effect: "allow", provenance: "role-or-operator" },
                ],
                complete: true,
              }
            : allowAllScope(agentID),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver.close())

      const seq = simulatedNativeIds(devinProfile.provider)
      const sessionID = "ses_t1_vendor_plan_mode"
      const m1 = userMsg("Start directly in plan mode")
      const t1Parts = await collect(
        (
          await driver.doStream(
            seq.call(
              {
                prompt: [m1],
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "plan", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partError(t1Parts)).toBe("")

      const b1 = readSessionBindingDocument(store.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
      expect(b1.kind).toBe("ok")
      if (b1.kind === "ok" && b1.binding.kind === "owned-trajectory") {
        expect(b1.binding.baselineModeId).toBe(devinProfile.delegatedMode)
      }

      // Switching plan -> build restores delegatedMode rather than remaining stuck in "plan".
      setModeCalls.length = 0
      const t2Parts = await collect(
        (
          await driver.doStream(
            seq.call(
              {
                prompt: [m1, { role: "assistant", content: [{ type: "text", text: partText(t1Parts) }] }, userMsg("Now build")],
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
      expect(partError(t2Parts)).toBe("")
      expect(setModeCalls).toEqual([devinProfile.delegatedMode])
      expect(currentModeId).toBe(devinProfile.delegatedMode)
    })
  })
})
