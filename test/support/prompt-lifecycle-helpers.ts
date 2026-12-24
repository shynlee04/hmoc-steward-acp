import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type {
  AcpEvents,
  PermissionRequestParams,
  SessionUpdate,
  UpdateMeta,
} from "../../src/acp"
import { createDispatchCell, dispatchLocationKey } from "../../src/delegation/dispatch-cell"
import { handleChildSteerPrompt } from "../../src/delegation/native-registration"
import { antigravityProfile } from "../../src/harness-antigravity"
import { devinProfile } from "../../src/harness-profile"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  createNativeDelegationDriver,
  type NativeDelegationDriverOptions,
  type NativePermissionBridge,
  type NativeRoleScope,
  type OpenCodeSubagentPort,
  type OpenHarnessSession,
  type SessionOwnershipRegistry,
} from "../../src/opencode/provider-adapter"
import { simulatedNativeIds } from "./native-inputs"
import { rootParentage } from "./parentage"
import { hostStorage, pluginHostDouble } from "./plugin-host"

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

export const assistantMsg = (text: string): LanguageModelV3Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
})

export const collect = async (
  stream: ReadableStream<LanguageModelV3StreamPart>,
): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    parts.push(next.value)
  }
  return parts
}

export const flushAsync = async (turns = 4): Promise<void> => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
  await new Promise<void>((resolve) => setImmediate(resolve))
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

export const waitUntil = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5)
      timer.unref?.()
    })
  }
  throw new Error("waitUntil timed out")
}

export const settleOutcome = async <T>(
  promise: Promise<T>,
  timeoutMs = 5_000,
): Promise<{ readonly kind: "settled"; readonly value: T } | { readonly kind: "timed-out" }> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then((value) => ({ kind: "settled" as const, value })),
      new Promise<{ readonly kind: "timed-out" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timed-out" }), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export const cleanupScratchLocationKeys = (dirs: readonly string[]): void => {
  const dispatchCells: unknown = Reflect.get(globalThis, "__hmocStewardDispatchCellsV1")
  const ownershipRegistries: unknown = Reflect.get(globalThis, "__hmocStewardOwnershipRegistriesV1")
  const executionTrackers: unknown = Reflect.get(globalThis, "__hmocStewardExecutionTrackersV1")
  const inboxStates: unknown = Reflect.get(globalThis, "__hmocStewardInboxSteerStatesV1")
  const foreignAskRegistries: unknown = Reflect.get(globalThis, "__hmocStewardForeignAskRegistriesV1")

  for (const dir of dirs) {
    const locationKey = dispatchLocationKey({ directory: dir })
    if (dispatchCells instanceof Map) {
      for (const perProvider of dispatchCells.values()) {
        if (perProvider instanceof Map) perProvider.delete(locationKey)
      }
    }
    if (ownershipRegistries instanceof Map) ownershipRegistries.delete(locationKey)
    if (executionTrackers instanceof Map) executionTrackers.delete(locationKey)
    if (inboxStates instanceof Map) inboxStates.delete(locationKey)
    if (foreignAskRegistries instanceof Map) {
      foreignAskRegistries.delete(dir)
      try {
        const canonical = realpathSync(dir)
        foreignAskRegistries.delete(process.platform === "win32" ? canonical.toLowerCase() : canonical)
      } catch {}
    }
  }
}

export const createTestLifecycle = () => {
  const dirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []
  return {
    scratchDir: (prefix: string): string => {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
    addCleanup: (fn: () => Promise<void> | void): void => {
      cleanups.push(fn)
    },
    cleanupAll: async (): Promise<void> => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
      const removedDirs = dirs.splice(0)
      cleanupScratchLocationKeys(removedDirs)
      for (const dir of removedDirs) rmSync(dir, { recursive: true, force: true })
    },
  }
}

export const finishPartsOf = (parts: readonly LanguageModelV3StreamPart[]) =>
  parts.flatMap((part) => (part.type === "finish" ? [part.finishReason] : []))

export const partErrorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    .join("\n")

export const allowAllScope = (agent = "build"): NativeRoleScope => ({
  kind: "resolved",
  agent,
  rules: [{ action: "*", resource: "*", effect: "allow" }],
  complete: true,
})

export const makeDevinModelConfig = () => ({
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

export const extractHttpMcpEndpoint = (
  servers: readonly unknown[] | undefined,
): { readonly url: string; readonly token: string } | undefined => {
  if (!Array.isArray(servers)) return undefined
  for (const raw of servers) {
    if (!isRecord(raw) || raw["type"] !== "http" || typeof raw["url"] !== "string") continue
    const headers = raw["headers"]
    if (!Array.isArray(headers)) continue
    for (const header of headers) {
      if (!isRecord(header)) continue
      const name = header["name"]
      const value = header["value"]
      if (
        typeof name === "string" &&
        name.toLowerCase() === "authorization" &&
        typeof value === "string" &&
        value.startsWith("Bearer ")
      ) {
        return { url: raw["url"], token: value.slice("Bearer ".length) }
      }
    }
  }
  return undefined
}

export const postMcpJsonRpc = async (
  url: string,
  method: string,
  params: Record<string, unknown>,
  token: string,
  id: number,
): Promise<{ readonly status: number; readonly body: unknown }> => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  })
  const text = await res.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: res.status, body }
}

export const rpcResultText = (body: unknown): string => {
  if (!isRecord(body)) return ""
  const result = body["result"]
  if (!isRecord(result)) return ""
  const content = Array.isArray(result["content"]) ? result["content"] : []
  return content
    .flatMap((part) => (isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : []))
    .join("\n")
}

export const emitHostEvent = (
  host: ReturnType<typeof pluginHostDouble>,
  event: {
    readonly type: string
    readonly data: Record<string, unknown>
    readonly durable?: { readonly seq: number }
    readonly replay?: boolean
    readonly metadata?: Record<string, unknown>
  },
): void => {
  host.emitEvent(event)
}

export const installControlledSessionGet = (
  host: ReturnType<typeof pluginHostDouble>,
  rows: Map<string, Record<string, unknown>>,
) => {
  let getCount = 0
  let settledCount = 0
  let blockNext = false
  let pending: ReturnType<typeof Promise.withResolvers<Record<string, unknown>>> | undefined
  Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
    getCount += 1
    try {
      if (blockNext) {
        blockNext = false
        const deferred = Promise.withResolvers<Record<string, unknown>>()
        pending = deferred
        return await deferred.promise
      }
      const row = rows.get(sessionID)
      if (row === undefined) throw new Error(`Session not found: ${sessionID}`)
      return row
    } finally {
      settledCount += 1
    }
  })
  return {
    getCount: () => getCount,
    settledCount: () => settledCount,
    blockNextGet: () => { blockNext = true },
    hasPending: () => pending !== undefined,
    takePending: () => {
      const deferred = pending
      pending = undefined
      return deferred
    },
  }
}

export interface DevinHarnessInput {
  readonly dir: string
  readonly storage: ReturnType<typeof hostStorage>
  readonly ownershipRegistry: SessionOwnershipRegistry
  readonly parentSessionID: string
  readonly addCleanup: (fn: () => Promise<void> | void) => void
  readonly permissionBridge?: NativePermissionBridge
  readonly subagentPort?: OpenCodeSubagentPort
  readonly bridge?: boolean
  readonly holdTurn2?: boolean
  readonly holdAdmission?: boolean
  readonly ignoreAdmissionAbort?: boolean
  readonly admissionIds?: { readonly late: string; readonly retry: string }
  readonly ignoreCancel?: boolean
  readonly turn1CancelOutput?: "text" | "empty" | "reasoning" | "whitespace" | "tool-call"
  readonly turn1Usage?: { readonly used: number; readonly size: number; readonly outputTokens?: number }
  readonly consumePendingSteer?: NativeDelegationDriverOptions["consumePendingSteer"]
}

let foreignSidSeq = 0

export const startDevinHarness = async (input: DevinHarnessInput) => {
  const foreignSid = input.admissionIds?.retry ?? `devin-prompt-lifecycle-${++foreignSidSeq}`
  const createdChildren: Array<{ readonly id: string; readonly parentID: string }> = []
  const promptedChildren: Array<{ readonly sessionID: string; readonly id?: string; readonly text: string }> = []
  const journalEntries: Record<string, unknown>[] = []
  let capturedEvents: AcpEvents | undefined
  let capturedEndpoint: { readonly url: string; readonly token: string } | undefined
  const cancelledTurns = new Set<number>()
  let promptSeq = 0
  let cancelCount = 0
  let sessionCloseCount = 0
  let openCount = 0
  let resumeCount = 0
  let activeHold: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined
  let turn2Hold: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined
  let admissionHold: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined
  let enteredResolve: (() => void) | undefined
  const entered = new Promise<void>((resolve) => { enteredResolve = resolve })
  let turn2EnteredResolve: (() => void) | undefined
  const turn2Entered = new Promise<void>((resolve) => { turn2EnteredResolve = resolve })
  let admissionEnteredResolve: (() => void) | undefined
  const admissionEntered = new Promise<void>((resolve) => { admissionEnteredResolve = resolve })
  let turn1Entered = false

  const openSession: OpenHarnessSession = async (launchInput) => {
    openCount += 1
    let alive = true
    const cfg = makeDevinModelConfig()
    capturedEvents = launchInput.events
    return {
      get alive() { return alive },
      provenance: {
        path: "/devin",
        version: "3000.17.27",
        identity: { path: "/devin", realpath: "/devin", sha256: "1".repeat(64), dependencies: [] },
      },
      capabilities: {
        initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true },
      },
      client: {
        newSession: async (req, sessionInput) => {
          const sessionId = admissionHold === undefined ? input.admissionIds?.late ?? foreignSid : foreignSid
          if (input.holdAdmission === true && admissionHold === undefined) {
            const deferred = Promise.withResolvers<void>()
            admissionHold = deferred
            admissionEnteredResolve?.()
            if (input.ignoreAdmissionAbort === true) {
              await deferred.promise
            } else {
              await new Promise<void>((resolve, reject) => {
                const sig = sessionInput?.signal
                if (sig?.aborted) return reject(sig.reason ?? new Error("aborted"))
                const onAbort = (): void => reject(sig?.reason ?? new Error("aborted"))
                sig?.addEventListener("abort", onAbort, { once: true })
                void deferred.promise.then(() => {
                  sig?.removeEventListener("abort", onAbort)
                  resolve()
                })
              })
            }
          }
          capturedEndpoint = extractHttpMcpEndpoint(sessionInput?.mcpServers ?? req.mcpServers)
          return {
            sessionId,
            configOptions: cfg.canonical,
            observation: {
              configOptions: cfg.wire,
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            },
          }
        },
        resumeSession: async () => {
          resumeCount += 1
          return { configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }
        },
        setConfigOption: async () => cfg.canonical,
        prompt: async () => {
          promptSeq += 1
          return { kind: "dispatched" as const }
        },
        nextUpdate: async () => {
          throw new Error("unused")
        },
        settleTurn: async () => {
          const turn = promptSeq
          if (turn === 1) {
            if (input.turn1Usage !== undefined) {
              launchInput.events.onUpdate?.(
                foreignSid,
                { sessionUpdate: "usage_update", used: input.turn1Usage.used, size: input.turn1Usage.size },
                input.turn1Usage.outputTokens === undefined ? {} : { outputTokens: input.turn1Usage.outputTokens },
              )
            }
            if (!turn1Entered) {
              turn1Entered = true
              enteredResolve?.()
            }
            const deferred = Promise.withResolvers<void>()
            activeHold = deferred
            await deferred.promise
          } else if (turn === 2 && input.holdTurn2 === true) {
            const deferred = Promise.withResolvers<void>()
            turn2Hold = deferred
            turn2EnteredResolve?.()
            await deferred.promise
          }
          const cancelled = cancelledTurns.has(turn)
          const cancelMode = input.turn1CancelOutput ?? "text"
          if (cancelled && turn === 1) {
            if (cancelMode === "reasoning") {
              launchInput.events.onUpdate?.(
                foreignSid,
                { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "internal thinking..." } },
                {},
              )
              return { state: "idle" as const, stopReason: "cancelled", observation: { text: "", thoughts: "internal thinking..." } }
            }
            if (cancelMode === "whitespace") {
              launchInput.events.onUpdate?.(
                foreignSid,
                { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "   \n\t  " } },
                {},
              )
              return { state: "idle" as const, stopReason: "cancelled", observation: { text: "   \n\t  ", thoughts: "" } }
            }
            if (cancelMode === "tool-call") {
              launchInput.events.onUpdate?.(
                foreignSid,
                { sessionUpdate: "tool_call", toolCallId: "tc_vis_1", title: "read", kind: "read", status: "in_progress" },
                { toolName: "read" },
              )
              return { state: "idle" as const, stopReason: "cancelled", observation: { text: "", thoughts: "" } }
            }
            if (cancelMode === "empty") {
              return { state: "idle" as const, stopReason: "cancelled", observation: { text: "", thoughts: "" } }
            }
          }
          const text = cancelled ? "settled:cancelled" : `reply-${turn}`
          launchInput.events.onUpdate?.(
            foreignSid,
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
            {},
          )
          return {
            state: "idle" as const,
            stopReason: cancelled ? "cancelled" : "end_turn",
            observation: { text, thoughts: "" },
          }
        },
        cancelSession: async () => {
          cancelCount += 1
          cancelledTurns.add(promptSeq)
          if (input.ignoreCancel === true) return
          if (promptSeq === 1) activeHold?.resolve()
          else turn2Hold?.resolve()
        },
        close: async () => {
          alive = false
          sessionCloseCount += 1
        },
      },
      close: async () => {
        alive = false
        sessionCloseCount += 1
      },
    }
  }

  const host = pluginHostDouble({ storage: input.storage, directory: input.dir })
  Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
    id: sessionID,
    agent: "build",
    model: { providerID: "devin", id: "swe-2-high" },
  }))
  const driver = createNativeDelegationDriver(
    {
      profile: devinProfile,
      cwd: input.dir,
      storage: input.storage,
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession,
      roleScope: async ({ agentID }) => allowAllScope(agentID),
      sessionParentage: async (sessionID) => {
        const created = createdChildren.find((entry) => entry.id === sessionID)
        if (created !== undefined) return { kind: "child", parentID: created.parentID }
        return rootParentage()
      },
      foreignChildren: {
        create: async (childInput) => {
          createdChildren.push({ id: childInput.id, parentID: childInput.parentID })
          return {
            id: childInput.id,
            parentID: childInput.parentID,
            ...(childInput.agent === undefined ? {} : { agent: childInput.agent }),
            ...(childInput.metadata === undefined ? {} : { metadata: childInput.metadata }),
          }
        },
        prompt: async (childInput) => {
          promptedChildren.push({
            sessionID: childInput.sessionID,
            ...(childInput.id === undefined ? {} : { id: childInput.id }),
            text: childInput.text,
          })
          return { id: childInput.id ?? "msg_child_seed" }
        },
      },
      bridgeJournal: (entry) => journalEntries.push(entry),
      ...(input.permissionBridge === undefined ? {} : { permissionBridge: input.permissionBridge }),
      ...(input.subagentPort === undefined ? {} : { subagentPort: input.subagentPort }),
      ...(input.bridge === undefined ? {} : { bridge: input.bridge }),
      ...(input.consumePendingSteer === undefined ? {} : { consumePendingSteer: input.consumePendingSteer }),
    },
    { ownershipRegistry: input.ownershipRegistry },
  )

  const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
  cell.adopt({ driver }, {}, { resolveEndpoint: async () => undefined })
  const promptDisposable = await host.context.session.hook("prompt", (event) =>
    handleChildSteerPrompt(host.context, event, [{ profile: devinProfile, cell, driver }], input.ownershipRegistry),
  )
  const promptHook = host.sessionHooks.find((hook) => hook.name === "prompt")
  if (promptHook === undefined) throw new Error("prompt hook not registered")
  const releaseTurn = (): void => { activeHold?.resolve() }
  const releaseTurn2 = (): void => { turn2Hold?.resolve() }
  const releaseAdmission = (): void => { admissionHold?.resolve() }
  input.addCleanup(async () => {
    releaseAdmission()
    releaseTurn()
    releaseTurn2()
    await flushAsync()
    await promptDisposable.dispose().catch(() => {})
    await driver.close().catch(() => {})
  })

  return {
    host,
    driver,
    cell,
    stamp: simulatedNativeIds(devinProfile.provider),
    targets: [{ profile: devinProfile, cell, driver }],
    promptHook,
    parentSessionID: input.parentSessionID,
    foreignSid,
    entered,
    turn2Entered,
    admissionEntered,
    journalEntries,
    promptSeq: () => promptSeq,
    cancelCount: () => cancelCount,
    openCount: () => openCount,
    resumeCount: () => resumeCount,
    sessionCloseCount: () => sessionCloseCount,
    releaseTurn,
    releaseTurn2,
    releaseAdmission,
    emitUpdate: (update: SessionUpdate, meta: UpdateMeta) => {
      capturedEvents?.onUpdate?.(foreignSid, update, meta)
    },
    emitPermission: (params: PermissionRequestParams): Promise<unknown> => {
      if (capturedEvents?.onPermission === undefined) throw new Error("onPermission is not wired")
      return capturedEvents.onPermission(params)
    },
    capturedEndpoint: () => capturedEndpoint,
    createdChildren,
    promptedChildren,
  }
}

export const startTurn1 = async (
  harness: Awaited<ReturnType<typeof startDevinHarness>>,
  text: string,
  options?: { readonly ids?: readonly string[]; readonly abortSignal?: AbortSignal },
): Promise<{ readonly collecting: Promise<LanguageModelV3StreamPart[]> }> => {
  const call = harness.stamp.call(
    {
      headers: {
        "x-opencode-session-id": harness.parentSessionID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
      },
      prompt: [userMsg(text)],
      ...(options?.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    },
    {
      ...(options?.ids === undefined ? {} : { ids: options.ids }),
      role: { agent: "build", system: "" },
    },
  )
  const collecting = collect((await harness.driver.doStream(call)).stream)
  await harness.entered
  return { collecting }
}

// Models OpenCode v2.6.7 (e78283a2217c8c7501c5b45a4687ab1781f8e8c2) end-to-end:
// `requireTerminalEvent` -> `publish-stream-event` -> `SessionStep` `EmptyResponse` -> `inbox.promote`.
export const evaluateOpenCodeV267Stream = (parts: readonly LanguageModelV3StreamPart[]) => {
  let terminal = false
  let postTerminalError = false
  let hasText = false
  let toolCount = 0
  let providerFailed = false
  let finishPart: Extract<LanguageModelV3StreamPart, { type: "finish" }> | undefined
  for (const part of parts) {
    if (terminal) {
      postTerminalError = true
      break
    }
    if (part.type === "text-delta" && part.delta.trim().length > 0) hasText = true
    if (part.type === "tool-input-start" || part.type === "tool-call" || part.type === "tool-result") toolCount += 1
    if (part.type === "finish") {
      terminal = true
      finishPart = part
    } else if (part.type === "error") {
      terminal = true
      providerFailed = true
    }
  }
  const requireTerminalEventOk = terminal && !postTerminalError
  const hasVisibleOutput = hasText || toolCount > 0
  if (!requireTerminalEventOk) {
    return { requireTerminalEventOk: false, outcome: "incomplete-stream" as const, emptyResponseRetry: false, promotedSteeredTurn2: false, droppedEmptyAssistant: false, billedUsage: false, hasVisibleOutput }
  }
  if (providerFailed || finishPart === undefined) {
    return { requireTerminalEventOk: true, outcome: "provider-error" as const, emptyResponseRetry: false, promotedSteeredTurn2: false, droppedEmptyAssistant: false, billedUsage: false, hasVisibleOutput }
  }
  if (finishPart.finishReason.unified === "stop" && !hasVisibleOutput) {
    return { requireTerminalEventOk: true, outcome: "empty-response-retry" as const, emptyResponseRetry: true, promotedSteeredTurn2: false, droppedEmptyAssistant: false, billedUsage: false, hasVisibleOutput }
  }
  return {
    requireTerminalEventOk: true,
    outcome: "completed" as const,
    emptyResponseRetry: false,
    promotedSteeredTurn2: true,
    droppedEmptyAssistant: !hasVisibleOutput,
    billedUsage: [finishPart.usage.inputTokens.total, finishPart.usage.outputTokens.total]
      .every((total) => total !== undefined && Number.isSafeInteger(total) && total >= 0),
    hasVisibleOutput,
    finishReason: finishPart.finishReason,
    usage: finishPart.usage,
  }
}

export const startSiblingSharedDevinDriver = (input: {
  readonly dir: string
  readonly storage: ReturnType<typeof hostStorage>
  readonly ownershipRegistry: SessionOwnershipRegistry
  readonly addCleanup: (fn: () => Promise<void> | void) => void
}) => {
  let slotCloseCount = 0
  let loadCalls = 0
  let promptCalls = 0
  let newSessionCount = 0
  const holdByFid = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const enteredByFid = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  for (const fid of ["fid-1", "fid-2"]) enteredByFid.set(fid, Promise.withResolvers<void>())
  const cfg = makeDevinModelConfig()
  const driver = createNativeDelegationDriver(
    {
      profile: devinProfile,
      cwd: input.dir,
      storage: input.storage,
      roleScope: async ({ agentID }) => allowAllScope(agentID),
      sessionParentage: rootParentage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (launchInput) => {
        let alive = true
        let lastPromptSid = ""
        return {
          get alive() { return alive },
          provenance: { path: "/devin", version: "3000.17.27", identity: { path: "/devin", realpath: "/devin", sha256: "3".repeat(64), dependencies: [] } },
          capabilities: {
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          },
          client: {
            newSession: async () => {
              newSessionCount += 1
              return {
                sessionId: `fid-${newSessionCount}`,
                configOptions: cfg.canonical,
                observation: { configOptions: cfg.wire, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } },
              }
            },
            resumeSession: async () => {
              loadCalls += 1
              return { configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }
            },
            setConfigOption: async () => cfg.canonical,
            prompt: async (req) => {
              promptCalls += 1
              lastPromptSid = req.sessionId
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => {
              const fid = lastPromptSid
              const deferred = Promise.withResolvers<void>()
              holdByFid.set(fid, deferred)
              enteredByFid.get(fid)?.resolve()
              await deferred.promise
              launchInput.events.onUpdate?.(fid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `done-${fid}` } }, {})
              return { state: "idle" as const, stopReason: "end_turn", observation: { text: `done-${fid}`, thoughts: "" } }
            },
            cancelSession: async () => {},
            close: async () => {
              alive = false
              slotCloseCount += 1
            },
          },
          close: async () => {
            alive = false
            slotCloseCount += 1
          },
        }
      },
    },
    { ownershipRegistry: input.ownershipRegistry },
  )
  input.addCleanup(async () => {
    for (const h of holdByFid.values()) h.resolve()
    await driver.close()
  })
  return {
    driver,
    stamp: simulatedNativeIds("devin"),
    entered: (fid: string) => enteredByFid.get(fid)!.promise,
    release: (fid: string) => holdByFid.get(fid)?.resolve(),
    slotCloseCount: () => slotCloseCount,
    loadCalls: () => loadCalls,
    promptCalls: () => promptCalls,
  }
}

export const startCrossHarnessSwitchDrivers = (input: {
  readonly capacityOnly?: boolean
  readonly dir: string
  readonly storage: ReturnType<typeof hostStorage>
  readonly ownershipRegistry: SessionOwnershipRegistry
  readonly addCleanup: (fn: () => Promise<void> | void) => void
}) => {
  let agyCancelCount = 0
  let agyHold: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined
  const agyEntered = Promise.withResolvers<void>()
  const devinDriver = createNativeDelegationDriver(
    { profile: devinProfile, cwd: input.dir, storage: input.storage, sessionParentage: rootParentage, spawnEngine: async () => { throw new Error("unused") } },
    { ownershipRegistry: input.ownershipRegistry },
  )
  const agyDriver = createNativeDelegationDriver(
    {
      profile: antigravityProfile,
      cwd: input.dir,
      storage: input.storage,
      roleScope: async ({ agentID }) => allowAllScope(agentID),
      sessionParentage: rootParentage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (launchInput) => ({
        alive: true,
        provenance: { path: "/agy", version: "1.6.3", identity: { path: "/agy", realpath: "/agy", sha256: "2".repeat(64), dependencies: [] } },
        capabilities: {
          initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        },
        client: {
          newSession: async () => ({
            sessionId: "agy-switch-1",
            configOptions: [
              { configId: "mode", name: "Mode", category: "mode", type: "select" as const, currentValue: antigravityProfile.delegatedMode, options: [{ value: antigravityProfile.delegatedMode, name: "Default" }] },
              { configId: "model", name: "Model", category: "model", type: "select" as const, currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
            ],
            observation: {
              configOptions: [
                { id: "mode", name: "Mode", category: "mode", type: "select" as const, currentValue: antigravityProfile.delegatedMode, options: [{ value: antigravityProfile.delegatedMode, name: "Default" }] },
                { id: "model", name: "Model", category: "model", type: "select" as const, currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
              ],
              modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
            },
          }),
          resumeSession: async () => ({ configOptions: [], observation: {} }),
          setConfigOption: async () => [],
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => {
            agyHold = Promise.withResolvers<void>()
            if (input.capacityOnly) {
              launchInput.events.onUpdate?.("agy-switch-1", { sessionUpdate: "tool_call", toolCallId: "cap", title: "view_file", kind: "read", status: "pending" }, { toolName: "view_file" })
              launchInput.events.onUpdate?.("agy-switch-1", { sessionUpdate: "tool_call_update", toolCallId: "cap", status: "failed", rawOutput: "MODEL_CAPACITY_EXHAUSTED" }, {})
            }
            agyEntered.resolve()
            await agyHold.promise
            if (input.capacityOnly) {
              return { state: "idle" as const, stopReason: agyCancelCount ? "cancelled" : "end_turn", observation: { text: "", thoughts: "" } }
            }
            launchInput.events.onUpdate?.("agy-switch-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agy-cancelled" } }, {})
            return { state: "idle" as const, stopReason: "cancelled", observation: { text: "agy-cancelled", thoughts: "" } }
          },
          cancelSession: async () => {
            agyCancelCount += 1
            agyHold?.resolve()
          },
          close: async () => {},
        },
        close: async () => {},
      }),
    },
    { ownershipRegistry: input.ownershipRegistry },
  )
  input.addCleanup(async () => {
    agyHold?.resolve()
    await devinDriver.close()
    await agyDriver.close()
  })
  const devinCell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
  devinCell.adopt({ driver: devinDriver }, {}, { resolveEndpoint: async () => undefined })
  const agyCell = createDispatchCell(antigravityProfile.provider, antigravityProfile.sentinelModel)
  agyCell.adopt({ driver: agyDriver }, {}, { resolveEndpoint: async () => undefined })
  return {
    devinDriver,
    agyDriver,
    agyEntered: agyEntered.promise,
    releaseAgy: () => agyHold?.resolve(),
    agyCancelCount: () => agyCancelCount,
    targets: [
      { profile: devinProfile, cell: devinCell, driver: devinDriver },
      { profile: antigravityProfile, cell: agyCell, driver: agyDriver },
    ],
  }
}

export const inboxEnqueued = (sessionID: string, inboxID: string, seq: number, text = inboxID, extra?: Record<string, unknown>) => ({
  type: "session.inbox.enqueued",
  durable: { seq },
  data: { sessionID, inboxID, item: { type: "user", delivery: "queue", payload: { text, ...(extra ?? {}) } } },
})

export const inboxChanged = (sessionID: string, inboxID: string, delivery: "queue" | "steer", seq: number) => ({
  type: "session.inbox.delivery.changed",
  durable: { seq },
  data: { sessionID, inboxID, delivery },
})

export const makeMockSseFetch = (chunks: readonly string[]) => {
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
  const encoder = new TextEncoder()
  const fetchImpl: typeof globalThis.fetch = Object.assign(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller
            controller.enqueue(encoder.encode('data: {"type":"server.connected","data":{}}\n\n'))
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    { preconnect: globalThis.fetch.preconnect },
  )
  return { fetch: fetchImpl, close: () => controllerRef?.close() }
}
