import { type SessionUpdate, type UpdateMeta, foreignToolUpdate } from "../../acp"
import type { ToolProjection } from "../../core/tool-bridge"
import { asPlainRecord } from "../../protocol/plain-record"
import { parseMcpRouteUriEvidence, type McpCallEvidenceSource, type RouteUriEvidence } from "../../wire-dialect-mcp"
import { asInputRecord } from "../../wire-dialect-output"
import type { FenceHold } from "../bridge/directive"
import type { createNativeObservations } from "../native-observations"
import type { ForeignSubagentTracker } from "../native-subagent-children"
import type { SessionMcpBridge } from "../provider-types"
import type { TurnSideEffects } from "./quota-failover"
import { shouldHoldEmptySubagentSpawnAck } from "./foreign-subagents"
import { journal } from "./journal"
import { extractCanonicalAcpArgsKey } from "./mcp-bridge-classify"
import {
  classifyBridgeCall,
  clearBridgeToolCallCorroborations,
  consumeBridgeHttpCallRecord,
  hasUnconsumedBridgeHttpCall,
  subscribeBridgeListTools,
} from "./mcp-bridge-session"
import { accountKeyOf } from "./runtime-account-maps"
import { readToolHint, resolveHintOwnerScope } from "./session-events"
import type { ProviderRuntime } from "./state"
import { ownerScopeForChild, ownerScopeForRoot, toolKey, type OwnerScope } from "../tool-owner"
import type { TurnStreamState } from "./turn-settlement"
import type { Turn } from "./turn-stream"
import type { createUsageBoundTracker } from "./turn-stream-usage"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"

export interface TurnUpdateEmitterInput {
  readonly runtime: ProviderRuntime
  readonly turn: Turn
  readonly sideEffects: TurnSideEffects
  readonly streamState: TurnStreamState
  readonly observations: ReturnType<typeof createNativeObservations>
  readonly foreignSubagents: ForeignSubagentTracker | undefined
  readonly usageTracker: ReturnType<typeof createUsageBoundTracker>
  readonly activeTurn: () => Turn
  readonly holdsFence: boolean
  readonly fenceHold: FenceHold
  readonly enqueue: (part: LanguageModelV3StreamPart) => void
  readonly closeBlocks: () => void
  readonly streamText: (delta: string) => void
  readonly streamReasoning: (delta: string) => void
  // Mutable: a failed attempt writes `settled` before the next retry flips it
  // back, so the router always reads the live flag through this probe.
  readonly attemptSettled: () => boolean
}

export type TurnUpdateEmit = (update: SessionUpdate, meta: UpdateMeta, projection?: ToolProjection) => void

export interface TurnUpdateEmitter {
  readonly emit: TurnUpdateEmit
  readonly dispose: () => void
}

const FOREIGN_TERMINAL_STATUSES = new Set<string>(["completed", "failed", "cancelled"])

const isForeignTerminalStatus = (status: unknown): boolean =>
  typeof status === "string" && FOREIGN_TERMINAL_STATUSES.has(status)

const TOOL_ERROR_PREFIX_RE = /^\s*\[TOOL_ERROR\](?:\s|$|:)/
const hasToolErrorMarker = (text: string): boolean => TOOL_ERROR_PREFIX_RE.test(text)

const isAcpObservationFailure = (
  observation: NonNullable<ReturnType<typeof foreignToolUpdate>>,
  meta: UpdateMeta,
): boolean => {
  if (observation.status === "failed" || observation.status === "cancelled") return true
  if (meta.canceled === true || observation.data.canceled === true) return true
  const rawOutput = observation.data.rawOutput
  if (typeof rawOutput === "string") {
    if (hasToolErrorMarker(rawOutput)) return true
  } else {
    const rawOut = asPlainRecord(rawOutput)
    if (rawOut !== undefined) {
      if (rawOut["isError"] === true || typeof rawOut["error"] === "string") return true
      if (asPlainRecord(rawOut["result"])?.["isError"] === true) return true
      for (const field of ["text", "output", "message"] as const) {
        const value = rawOut[field]
        if (typeof value === "string" && hasToolErrorMarker(value)) return true
      }
      if (Array.isArray(rawOut["content"])) {
        for (const item of rawOut["content"]) {
          const itemRec = asPlainRecord(item)
          if (itemRec !== undefined && typeof itemRec["text"] === "string" && hasToolErrorMarker(itemRec["text"])) {
            return true
          }
        }
      }
    }
  }
  if (Array.isArray(observation.data.blocks)) {
    for (const block of observation.data.blocks) {
      const blockRec = asPlainRecord(block)
      if (
        blockRec !== undefined &&
        blockRec["type"] === "text" &&
        typeof blockRec["text"] === "string" &&
        hasToolErrorMarker(blockRec["text"])
      ) {
        return true
      }
    }
  }
  return false
}

const mergeMetaRecords = (prior: unknown, incoming: unknown): unknown => {
  if (incoming === undefined) return prior
  if (prior === undefined) return incoming
  const priorRec = asPlainRecord(prior)
  const incomingRec = asPlainRecord(incoming)
  if (priorRec === undefined || incomingRec === undefined) return incoming
  const merged: Record<string, unknown> = { ...priorRec }
  for (const [k, v] of Object.entries(incomingRec)) {
    const priorChild = asPlainRecord(merged[k])
    const nextChild = asPlainRecord(v)
    merged[k] = priorChild !== undefined && nextChild !== undefined ? { ...priorChild, ...nextChild } : v
  }
  return merged
}

const mergeRawInputs = (prior: unknown, incoming: unknown): unknown => {
  if (incoming === undefined) return prior
  if (prior === undefined) return incoming
  const priorRec = asInputRecord(prior)
  const incomingRec = asInputRecord(incoming)
  if (priorRec === undefined || incomingRec === undefined) return incoming
  const merged: Record<string, unknown> = { ...priorRec }
  for (const [k, v] of Object.entries(incomingRec)) {
    const priorChild = asPlainRecord(merged[k])
    const nextChild = asPlainRecord(v)
    merged[k] = priorChild !== undefined && nextChild !== undefined ? { ...priorChild, ...nextChild } : v
  }
  return merged
}

const mergeRouteEvidence = (a: RouteUriEvidence, b: RouteUriEvidence): RouteUriEvidence => {
  if (a.kind === "invalid") return a
  if (b.kind === "invalid") return b
  if (a.kind === "valid" && b.kind === "valid") {
    return a.uri === b.uri ? a : { kind: "invalid", reason: "conflicting-route-uris" }
  }
  return a.kind === "valid" ? a : b
}

interface WaitingCallEnvelope {
  readonly name?: string
  readonly kind?: unknown
  readonly title?: unknown
  readonly rawInput?: unknown
  readonly content?: readonly unknown[]
  readonly _meta?: unknown
  readonly metaToolName?: string
  readonly metaMcpServer?: string
  readonly metaMcpTool?: string
  readonly routeUri: RouteUriEvidence
  readonly conflicted: boolean
}

interface WaitingBridgeCandidate {
  readonly ownerScope: OwnerScope
  readonly toolCallId: string
  readonly bridge: SessionMcpBridge
  readonly kind: "parked-bridge-tool" | "bridge-list-tools"
  readonly server: string
  readonly toolName: string
  readonly source: McpCallEvidenceSource
  readonly argsKey: string
  readonly alternateArgsKey?: string
  readonly argsPresent: boolean
}

const rawWireToolName = (update: SessionUpdate): string | undefined => {
  const raw = "name" in update ? update.name : undefined
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  return trimmed === "" ? undefined : trimmed
}

const extractFrameRouteUri = (rawInput: unknown, metaValue: unknown, content: unknown): RouteUriEvidence => {
  const inputRec = asInputRecord(rawInput)
  const metaRec = asPlainRecord(metaValue)
  const extra: Readonly<Record<string, unknown>>[] = []
  const nestedMcp = asPlainRecord(inputRec?.["mcpTool"])
  if (nestedMcp !== undefined) extra.push(nestedMcp)
  if (metaRec !== undefined) {
    for (const val of Object.values(metaRec)) {
      const rec = asPlainRecord(val)
      if (rec !== undefined) extra.push(rec)
    }
  }
  if (Array.isArray(content)) {
    for (const item of content) {
      const rec = asPlainRecord(item)
      if (rec !== undefined) extra.push(rec)
    }
  }
  return parseMcpRouteUriEvidence(inputRec, metaRec, ...extra)
}

// Foreign `session/update` → model stream parts. Agent text and thoughts
// stream incrementally before the turn settles; foreign tool calls and results
// land once each as providerExecuted parts so the native child records them
// without requesting local execution (REQ-NDEL-01, REQ-NDEL-02). Plan updates
// project as observation cards; other lane-surface kinds (config, session
// info, user echoes, unknown) carry no history content.
export const createTurnUpdateEmitter = (input: TurnUpdateEmitterInput): TurnUpdateEmitter => {
  const { runtime, turn, sideEffects, streamState, observations, foreignSubagents, usageTracker } = input
  const parentToolCalls = new Set<string>()
  const deferredParentToolCalls = new Set<string>()
  const suppressedBridgeToolCalls = new Set<string>()
  const invalidatedBridgeToolCalls = new Set<string>()
  const waitingBridgeCandidates = new Map<string, WaitingBridgeCandidate>()
  const waitingEnvelopes = new Map<string, WaitingCallEnvelope>()
  const liveListToolsCredits = new Map<SessionMcpBridge, number>()
  const listToolsUnsubscribers = new Map<SessionMcpBridge, () => void>()
  let disposed = false

  const hasWaitingListTools = (bridge: SessionMcpBridge): boolean => {
    for (const candidate of waitingBridgeCandidates.values()) {
      if (candidate.bridge === bridge && candidate.kind === "bridge-list-tools") return true
    }
    return false
  }

  const suppressBridgeKey = (
    scopedKey: string,
    ownerScope: OwnerScope,
    toolCallId: string,
    kind: "parked-bridge-tool" | "bridge-list-tools",
  ): void => {
    observations.discardWaiting(ownerScope, toolCallId)
    waitingBridgeCandidates.delete(scopedKey)
    waitingEnvelopes.delete(scopedKey)
    deferredParentToolCalls.delete(scopedKey)
    suppressedBridgeToolCalls.add(scopedKey)
    if (kind === "parked-bridge-tool") sideEffects.toolCalls += 1
  }

  const invalidateBridgeCandidate = (scopedKey: string): void => {
    waitingBridgeCandidates.delete(scopedKey)
    waitingEnvelopes.delete(scopedKey)
    invalidatedBridgeToolCalls.add(scopedKey)
  }

  const ensureListToolsSubscription = (bridge: SessionMcpBridge): void => {
    if (listToolsUnsubscribers.has(bridge) || disposed) return
    const unsubscribe = subscribeBridgeListTools(runtime, bridge, () => {
      if (disposed || !hasWaitingListTools(bridge)) return
      liveListToolsCredits.set(bridge, (liveListToolsCredits.get(bridge) ?? 0) + 1)
    })
    listToolsUnsubscribers.set(bridge, unsubscribe)
  }

  const consumeLiveListToolsCredit = (bridge: SessionMcpBridge): boolean => {
    const available = liveListToolsCredits.get(bridge) ?? 0
    if (available <= 0) return false
    if (available === 1) liveListToolsCredits.delete(bridge)
    else liveListToolsCredits.set(bridge, available - 1)
    return true
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    // Settle any non-terminal waiting bridge candidates that completed on HTTP without
    // a trailing ACP terminal `tool_call_update` before `flushUnsettled()` runs.
    for (const [scopedKey, candidate] of waitingBridgeCandidates) {
      if (candidate.kind === "parked-bridge-tool") {
        if (
          consumeBridgeHttpCallRecord(runtime, candidate.bridge, {
            toolName: candidate.toolName,
            argsKey: candidate.argsKey,
            ...(candidate.alternateArgsKey === undefined ? {} : { alternateArgsKey: candidate.alternateArgsKey }),
            acpFailed: false,
          })
        ) {
          observations.discardWaiting(candidate.ownerScope, candidate.toolCallId)
          suppressedBridgeToolCalls.add(scopedKey)
        }
      } else if (consumeLiveListToolsCredit(candidate.bridge)) {
        observations.discardWaiting(candidate.ownerScope, candidate.toolCallId)
        suppressedBridgeToolCalls.add(scopedKey)
      }
    }
    for (const unsubscribe of listToolsUnsubscribers.values()) unsubscribe()
    listToolsUnsubscribers.clear()
    waitingBridgeCandidates.clear()
    waitingEnvelopes.clear()
    liveListToolsCredits.clear()
    clearBridgeToolCallCorroborations(runtime, [input.activeTurn().hostSessionId, turn.childSessionID])
  }

  const observationOwnerScope = (meta: UpdateMeta): OwnerScope => {
    const current = input.activeTurn()
    const accountId = current.sent.accountId
    const foreignId = current.sent.foreignSessionID
    if (meta.subagentParent === undefined) return ownerScopeForRoot(accountKeyOf(accountId), foreignId)
    const resolved = resolveHintOwnerScope(runtime, {
      routedSessionId: foreignId,
      subRoute: undefined,
      agentId: meta.subagentParent,
      accountId,
    })
    return resolved ?? ownerScopeForChild(accountKeyOf(accountId), foreignId, `unresolved:${meta.subagentParent}`, meta.subagentParent)
  }

  const accumulateEnvelope = (
    prior: WaitingCallEnvelope | undefined,
    directName: string | undefined,
    meta: UpdateMeta,
    toolUpdate: SessionUpdate,
    observation: NonNullable<ReturnType<typeof foreignToolUpdate>>,
  ): WaitingCallEnvelope => {
    const incomingContent = "content" in toolUpdate && Array.isArray(toolUpdate.content) ? toolUpdate.content : undefined
    const incomingMeta = "_meta" in toolUpdate ? toolUpdate._meta : undefined
    const incomingRoute = extractFrameRouteUri(observation.data.rawInput, incomingMeta, incomingContent)
    const mergedRoute = mergeRouteEvidence(prior?.routeUri ?? { kind: "absent" }, incomingRoute)
    const nameConflict = directName !== undefined && prior?.name !== undefined && directName !== prior.name
    const metaNameConflict =
      meta.toolName !== undefined && prior?.metaToolName !== undefined && meta.toolName !== prior.metaToolName
    const metaServerConflict =
      meta.mcpServer !== undefined && prior?.metaMcpServer !== undefined && meta.mcpServer !== prior.metaMcpServer
    const metaToolConflict =
      meta.mcpTool !== undefined && prior?.metaMcpTool !== undefined && meta.mcpTool !== prior.metaMcpTool
    const mergedContent =
      incomingContent === undefined
        ? prior?.content
        : prior?.content === undefined
          ? incomingContent
          : [...prior.content, ...incomingContent]
    const mergedName = directName ?? prior?.name
    const mergedKind = observation.data.kind ?? prior?.kind
    const mergedTitle =
      typeof observation.data.title === "string" && observation.data.title.trim() !== ""
        ? observation.data.title
        : prior?.title
    const mergedRawInput = mergeRawInputs(prior?.rawInput, observation.data.rawInput)
    const mergedMeta = mergeMetaRecords(prior?._meta, incomingMeta)
    const mergedMetaToolName = meta.toolName ?? prior?.metaToolName
    const mergedMetaMcpServer = meta.mcpServer ?? prior?.metaMcpServer
    const mergedMetaMcpTool = meta.mcpTool ?? prior?.metaMcpTool
    return {
      ...(mergedName === undefined ? {} : { name: mergedName }),
      ...(mergedKind === undefined ? {} : { kind: mergedKind }),
      ...(mergedTitle === undefined ? {} : { title: mergedTitle }),
      ...(mergedRawInput === undefined ? {} : { rawInput: mergedRawInput }),
      ...(mergedContent === undefined ? {} : { content: mergedContent }),
      ...(mergedMeta === undefined ? {} : { _meta: mergedMeta }),
      ...(mergedMetaToolName === undefined ? {} : { metaToolName: mergedMetaToolName }),
      ...(mergedMetaMcpServer === undefined ? {} : { metaMcpServer: mergedMetaMcpServer }),
      ...(mergedMetaMcpTool === undefined ? {} : { metaMcpTool: mergedMetaMcpTool }),
      routeUri: mergedRoute,
      conflicted:
        prior?.conflicted === true ||
        mergedRoute.kind === "invalid" ||
        nameConflict ||
        metaNameConflict ||
        metaServerConflict ||
        metaToolConflict,
    }
  }

  const emit: TurnUpdateEmit = (update, meta, projection) => {
    if (input.attemptSettled()) return
    const projectedText = projection?.parts.find((part) => part.kind === "text")?.text
    if (update.sessionUpdate === "agent_message_chunk") {
      const text = projectedText ?? (typeof update.content?.text === "string" ? update.content.text : undefined)
      if (text === undefined) return
      if (meta.subagentParent !== undefined && foreignSubagents?.progress(meta, text, { channel: "text", mode: "delta" }) === true) {
        if (text !== "") turn.retry.observeAcceptance()
        sideEffects.subagentEvents += 1
        return
      }
      if (text !== "") {
        turn.retry.observeAcceptance()
        sideEffects.producedText = streamState.producedText = true
      }
      streamState.turnText += text
      if (!input.holdsFence) {
        input.streamText(text)
        return
      }
      const visible = input.fenceHold.push(text)
      if (visible !== "") input.streamText(visible)
      return
    }
    if (update.sessionUpdate === "agent_thought_chunk") {
      const text = projectedText ?? (typeof update.content?.text === "string" ? update.content.text : undefined)
      if (text === undefined) return
      if (meta.subagentParent !== undefined && foreignSubagents?.progress(meta, text, { channel: "reasoning", mode: "delta" }) === true) {
        if (text !== "") turn.retry.observeAcceptance()
        sideEffects.subagentEvents += 1
        return
      }
      if (text === "") return
      turn.retry.observeAcceptance()
      sideEffects.thoughtChars += text.length
      streamState.thoughtChunks += 1
      streamState.thoughtChars += text.length
      input.streamReasoning(text)
      return
    }
    if (update.sessionUpdate === "user_message_chunk") {
      const content = update.content
      const hasUserContent =
        content !== undefined &&
        (typeof content.text === "string"
          ? content.text !== ""
          : content.type !== undefined || content.uri !== undefined || content.name !== undefined)
      if (hasUserContent) turn.retry.observeAcceptance()
      return
    }
    const projectedPlan = projection?.parts.find((part) => part.kind === "plan")
    if (projectedPlan !== undefined) {
      const effect = observations.observePlan(projectedPlan)
      if (effect.kind === "accepted") {
        turn.retry.observeAcceptance()
        sideEffects.plans += 1
        input.closeBlocks()
        for (const part of effect.parts) input.enqueue(part)
      }
      return
    }
    const projectedPlanRemoved = projection?.parts.find((part) => part.kind === "plan-removed")
    if (projectedPlanRemoved !== undefined) {
      const effect = observations.observePlanRemoved(projectedPlanRemoved.planId)
      if (effect.kind === "accepted") {
        turn.retry.observeAcceptance()
        sideEffects.plans += 1
        input.closeBlocks()
        for (const part of effect.parts) input.enqueue(part)
      }
      return
    }
    const projectedTool = projection?.parts.find((part) => part.kind === "tool")?.tool
    const toolUpdate = projectedTool !== undefined && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
      ? {
          ...update,
          ...(!("title" in update) && typeof projectedTool.title === "string" ? { title: projectedTool.title } : {}),
          ...(!("kind" in update) && typeof projectedTool.kind === "string" ? { kind: projectedTool.kind } : {}),
          ...(!("locations" in update) && Array.isArray(projectedTool.locations) ? { locations: projectedTool.locations } : {}),
          ...(!("rawInput" in update) && projectedTool.rawInput !== undefined ? { rawInput: projectedTool.rawInput } : {}),
          ...(!("rawOutput" in update) && projectedTool.rawOutput !== undefined ? { rawOutput: projectedTool.rawOutput } : {}),
        }
      : update
    const observation = foreignToolUpdate(toolUpdate, meta)
    if (observation !== undefined) {
      turn.retry.observeAcceptance()
      const ownerScope = observationOwnerScope(meta)
      const scopedKey = toolKey(ownerScope, observation.toolCallId)
      if (suppressedBridgeToolCalls.has(scopedKey)) {
        return
      }
      const activeTurn = input.activeTurn()
      const toolChoiceNone = activeTurn.toolChoiceNone === true || runtime.parkedFlights.isToolChoiceNone(turn.childSessionID)
      const existingCandidate = waitingBridgeCandidates.get(scopedKey)
      const isInvalidated = invalidatedBridgeToolCalls.has(scopedKey)
      const directName = rawWireToolName(toolUpdate)
      const envelope = !parentToolCalls.has(scopedKey)
        ? accumulateEnvelope(waitingEnvelopes.get(scopedKey), directName, meta, toolUpdate, observation)
        : undefined
      const toolHint = readToolHint(runtime, ownerScope, observation.toolCallId, activeTurn.sent.accountId, true, {
        includeConflicted: true,
      })
      const classified =
        envelope !== undefined &&
        !envelope.conflicted &&
        !parentToolCalls.has(scopedKey) &&
        !isInvalidated &&
        (!toolChoiceNone || existingCandidate !== undefined)
          ? classifyBridgeCall({
              runtime,
              sessionKeys: [activeTurn.hostSessionId],
              call: {
                ...(envelope.name === undefined ? {} : { name: envelope.name }),
                ...(envelope.kind === undefined ? {} : { kind: envelope.kind }),
                ...(envelope.title === undefined ? {} : { title: envelope.title }),
                ...(envelope.rawInput === undefined ? {} : { rawInput: envelope.rawInput }),
                ...(envelope.content === undefined ? {} : { content: envelope.content }),
                ...(envelope._meta === undefined ? {} : { _meta: envelope._meta }),
              },
              ...(envelope.metaToolName === undefined ? {} : { metaToolName: envelope.metaToolName }),
              ...(toolHint === undefined ? {} : { toolHint }),
              ...(envelope.metaMcpServer === undefined ? {} : { metaMcpServer: envelope.metaMcpServer }),
              ...(envelope.metaMcpTool === undefined ? {} : { metaMcpTool: envelope.metaMcpTool }),
              ...(existingCandidate !== undefined && existingCandidate.kind === "parked-bridge-tool"
                ? {
                    allowPreviouslyAdvertisedTool: {
                      bridge: existingCandidate.bridge,
                      server: existingCandidate.server,
                      tool: existingCandidate.toolName,
                    },
                  }
                : {}),
              isPreviouslyExecutedTool: (bridge, tool) => hasUnconsumedBridgeHttpCall(runtime, bridge, tool),
              trustLowConfidenceSources: true,
            })
          : undefined

      let bridgeCandidate: WaitingBridgeCandidate | undefined
      let materializeBridgeTerminal = false

      const positiveBridge =
        classified !== undefined && (classified.kind === "parked-bridge-tool" || classified.kind === "bridge-list-tools")
          ? classified
          : undefined

      const syntheticInputKeys = runtime.options.profile.dialect.syntheticMcpInputKeys
      if (existingCandidate !== undefined) {
        // SPEC-02: any conflict, invalid routeUri, tool/server switch, or loss of bridge
        // classification on the accumulated envelope is an irreversible affirmative invalidation.
        // Step-2 tool removal / toolChoice:none governs future calls and never retroactively
        // invalidates an already-admitted Step-1 parked call completing on Step 2.
        const switchedTarget =
          positiveBridge === undefined ||
          positiveBridge.kind !== existingCandidate.kind ||
          positiveBridge.server !== existingCandidate.server ||
          positiveBridge.tool !== existingCandidate.toolName
        if (isInvalidated || envelope?.conflicted === true || switchedTarget) {
          invalidateBridgeCandidate(scopedKey)
          materializeBridgeTerminal = isForeignTerminalStatus(observation.status)
        } else {
          const acpArgs = extractCanonicalAcpArgsKey(envelope?.rawInput, positiveBridge.source, syntheticInputKeys)
          const nextArgsKey = acpArgs.present ? acpArgs.key : existingCandidate.argsKey
          const nextAlternateArgsKey = acpArgs.present ? acpArgs.alternateKey : existingCandidate.alternateArgsKey
          bridgeCandidate = {
            ownerScope: existingCandidate.ownerScope,
            toolCallId: existingCandidate.toolCallId,
            bridge: positiveBridge.bridge,
            kind: existingCandidate.kind,
            server: existingCandidate.server,
            toolName: existingCandidate.toolName,
            source: positiveBridge.source,
            argsKey: nextArgsKey,
            ...(nextAlternateArgsKey === undefined ? {} : { alternateArgsKey: nextAlternateArgsKey }),
            argsPresent: acpArgs.present || existingCandidate.argsPresent,
          }
        }
      } else if (positiveBridge !== undefined) {
        const acpArgs = extractCanonicalAcpArgsKey(envelope?.rawInput, positiveBridge.source, syntheticInputKeys)
        bridgeCandidate = {
          ownerScope,
          toolCallId: observation.toolCallId,
          bridge: positiveBridge.bridge,
          kind: positiveBridge.kind,
          server: positiveBridge.server,
          toolName: positiveBridge.tool,
          source: positiveBridge.source,
          argsKey: acpArgs.key,
          ...(acpArgs.alternateKey === undefined ? {} : { alternateArgsKey: acpArgs.alternateKey }),
          argsPresent: acpArgs.present,
        }
      }

      // F-02 Rule A (`R-02`, `R-19`, `SPEC-01`, `SPEC-08`): hold non-terminal bridge candidates in
      // `waiting` without eagerly consuming HTTP credits; reconcile against HTTP outcomes ONLY at
      // terminal settlement (or turn dispose) with failure-polarity matching.
      if (bridgeCandidate !== undefined) {
        if (!isForeignTerminalStatus(observation.status)) {
          observations.observe(observation, false, ownerScope, { deferCall: true })
          waitingBridgeCandidates.set(scopedKey, bridgeCandidate)
          if (envelope !== undefined) waitingEnvelopes.set(scopedKey, envelope)
          if (ownerScope.childId === null && ownerScope.launchId === "root" && observation.event === "call") {
            deferredParentToolCalls.add(scopedKey)
          }
          if (bridgeCandidate.kind === "bridge-list-tools") {
            ensureListToolsSubscription(bridgeCandidate.bridge)
          }
          return
        }
        const acpFailed = isAcpObservationFailure(observation, meta)
        const corroborated =
          bridgeCandidate.kind === "parked-bridge-tool"
            ? consumeBridgeHttpCallRecord(runtime, bridgeCandidate.bridge, {
                toolName: bridgeCandidate.toolName,
                argsKey: bridgeCandidate.argsKey,
                ...(bridgeCandidate.alternateArgsKey === undefined
                  ? {}
                  : { alternateArgsKey: bridgeCandidate.alternateArgsKey }),
                acpFailed,
              })
            : !acpFailed && consumeLiveListToolsCredit(bridgeCandidate.bridge)
        if (corroborated) {
          suppressBridgeKey(scopedKey, ownerScope, observation.toolCallId, bridgeCandidate.kind)
          return
        }
        waitingBridgeCandidates.delete(scopedKey)
        waitingEnvelopes.delete(scopedKey)
        materializeBridgeTerminal = true
      }

      if (
        !parentToolCalls.has(scopedKey) &&
        !deferredParentToolCalls.has(scopedKey) &&
        foreignSubagents?.observeTool(observation, ownerScope) === true
      ) {
        sideEffects.subagentEvents += 1
        return
      }
      sideEffects.toolCalls += 1
      const effect = observations.observe(
        observation,
        shouldHoldEmptySubagentSpawnAck(runtime, foreignSubagents, observation, meta),
        ownerScope,
        materializeBridgeTerminal ? { materializeIfMissingCall: true } : undefined,
      )
      foreignSubagents?.observe(observation, meta)
      if (effect.kind === "accepted") {
        if (effect.parts.length === 0) {
          if (ownerScope.childId === null && ownerScope.launchId === "root" && observation.event === "call") {
            deferredParentToolCalls.add(scopedKey)
          }
          if (envelope !== undefined && !isInvalidated) waitingEnvelopes.set(scopedKey, envelope)
        } else {
          deferredParentToolCalls.delete(scopedKey)
          waitingEnvelopes.delete(scopedKey)
          input.closeBlocks()
          for (const part of effect.parts) {
            if (part.type === "tool-call") parentToolCalls.add(scopedKey)
            input.enqueue(part)
          }
        }
      }
      return
    }
    if (
      update.sessionUpdate === "subagent_update" ||
      update.sessionUpdate === "subagent_spawned" ||
      update.sessionUpdate === "subagent_state_update"
    ) {
      if (meta.subagentStarted !== undefined || meta.subagentCompleted !== undefined || meta.subagentId !== undefined) {
        turn.retry.observeAcceptance()
        sideEffects.subagentEvents += 1
        foreignSubagents?.observeLifecycleEvent?.(meta)
      }
      return
    }
    if (update.sessionUpdate === "usage_update") {
      usageTracker.observe(update, meta, input.activeTurn())
      return
    }
    if (update.sessionUpdate === "notice") {
      journal(runtime, {
        event: "foreign-notice",
        session: turn.childSessionID,
        foreignSession: input.activeTurn().sent.foreignSessionID,
        ...(typeof update.severity === "string" ? { severity: update.severity } : {}),
        ...(typeof update.title === "string" ? { title: update.title } : {}),
        ...(typeof update.description === "string" ? { description: update.description } : {}),
      })
    }
  }

  return { emit, dispose }
}
