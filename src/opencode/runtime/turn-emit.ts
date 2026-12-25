import { type SessionUpdate, type UpdateMeta, foreignToolUpdate } from "../../acp"
import type { ToolProjection } from "../../core/tool-bridge"
import type { FenceHold } from "../bridge/directive"
import type { createNativeObservations } from "../native-observations"
import type { ForeignSubagentTracker } from "../native-subagent-children"
import type { TurnSideEffects } from "./quota-failover"
import { shouldHoldEmptySubagentSpawnAck } from "./foreign-subagents"
import { journal } from "./journal"
import { accountKeyOf } from "./runtime-account-maps"
import { resolveHintOwnerScope } from "./session-events"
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

// Foreign `session/update` → model stream parts. Agent text and thoughts
// stream incrementally before the turn settles; foreign tool calls and results
// land once each as providerExecuted parts so the native child records them
// without requesting local execution (REQ-NDEL-01, REQ-NDEL-02). Plan updates
// project as observation cards; other lane-surface kinds (config, session
// info, user echoes, unknown) carry no history content.
export const createTurnUpdateEmitter = (input: TurnUpdateEmitterInput): TurnUpdateEmit => {
  const { runtime, turn, sideEffects, streamState, observations, foreignSubagents, usageTracker } = input
  const parentToolCalls = new Set<string>()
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
  return (update, meta, projection) => {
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
      if (!parentToolCalls.has(scopedKey) && foreignSubagents?.observeTool(observation, ownerScope) === true) {
        sideEffects.subagentEvents += 1
        return
      }
      sideEffects.toolCalls += 1
      const effect = observations.observe(observation, shouldHoldEmptySubagentSpawnAck(runtime, foreignSubagents, observation, meta), ownerScope)
      foreignSubagents?.observe(observation, meta)
      if (effect.kind === "accepted") {
        if (ownerScope.childId === null && ownerScope.launchId === "root" && observation.event === "call") {
          parentToolCalls.add(scopedKey)
        }
        input.closeBlocks()
        for (const part of effect.parts) {
          if (part.type === "tool-call") parentToolCalls.add(scopedKey)
          input.enqueue(part)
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
}
