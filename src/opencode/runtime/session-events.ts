import type { SessionFact } from "../../core/harness-bundle"
import {
  clearChildLaunch,
  findUniqueChildLaunchByAgent,
  findUniqueChildLaunchByToolCall,
  recordChildLaunch,
  resolveHintOwnerScope,
  subagentDeltaKey,
} from "./child-route-lifetime"
import { ownerScopeForChild, toolKey, type OwnerScope } from "../tool-owner"
import { subagentTrackerFor } from "./foreign-subagents"
import { accountKeyOf, mapDelete, mapGet, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

export { clearChildLaunch, recordChildLaunch, resolveHintOwnerScope }

const MAX_DEDUP_BUFFER = 65_536

export type ToolCallHintRecord = {
  readonly toolName?: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly conflicted?: boolean
}

const hintsConflict = (existing: ToolCallHintRecord, incoming: ToolCallHintRecord): boolean => {
  if (existing.conflicted === true) return true
  if (existing.toolName !== undefined && incoming.toolName !== undefined && existing.toolName !== incoming.toolName) return true
  if (existing.mcpServer !== undefined && incoming.mcpServer !== undefined && existing.mcpServer !== incoming.mcpServer) return true
  if (existing.mcpTool !== undefined && incoming.mcpTool !== undefined && existing.mcpTool !== incoming.mcpTool) return true
  return false
}

const storeToolHint = (
  runtime: ProviderRuntime,
  ownerScope: OwnerScope,
  rawToolCallId: string,
  hint: ToolCallHintRecord,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  let hints = mapGet(runtime.toolCallHints, ownerScope.parentForeignId, accountId, scoped)
  if (hints === undefined) {
    hints = new Map()
    mapSet(runtime.toolCallHints, ownerScope.parentForeignId, hints, accountId, scoped)
  }
  const key = toolKey(ownerScope, rawToolCallId)
  const existing = hints.get(key)
  if (existing !== undefined) {
    if (hintsConflict(existing, hint)) {
      hints.set(key, { conflicted: true })
      return
    }
    hints.set(key, { ...existing, ...hint })
    return
  }
  hints.set(key, hint)
}

export const readToolHint = (
  runtime: ProviderRuntime,
  ownerScope: OwnerScope,
  rawToolCallId: string,
  accountId?: string,
  scoped = accountId !== undefined,
  options?: { readonly includeConflicted?: boolean },
): ToolCallHintRecord | undefined => {
  const entry = mapGet(runtime.toolCallHints, ownerScope.parentForeignId, accountId, scoped)?.get(
    toolKey(ownerScope, rawToolCallId),
  )
  if (entry === undefined) return undefined
  return entry.conflicted === true && options?.includeConflicted !== true ? undefined : entry
}

export const deleteToolHint = (
  runtime: ProviderRuntime,
  ownerScope: OwnerScope,
  rawToolCallId: string,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const hints = mapGet(runtime.toolCallHints, ownerScope.parentForeignId, accountId, scoped)
  if (hints === undefined) return
  hints.delete(toolKey(ownerScope, rawToolCallId))
  if (hints.size === 0) mapDelete(runtime.toolCallHints, ownerScope.parentForeignId, accountId, scoped)
}

const appendBounded = (buf: string, text: string): string => {
  const combined = buf + text
  return combined.length > MAX_DEDUP_BUFFER ? combined.slice(combined.length - MAX_DEDUP_BUFFER) : combined
}

export const claimSubagentDelta = (
  runtime: ProviderRuntime,
  foreignSessionId: string,
  agentId: string,
  channel: "text" | "reasoning",
  source: "session-event" | "acp",
  delta: string,
  accountId?: string,
  scoped = accountId !== undefined,
): string => {
  if (delta === "") return ""
  const key = subagentDeltaKey(foreignSessionId, agentId, channel)
  const entry = mapGet(runtime.subagentDeltas, key, accountId, scoped) ?? { sessionEvent: "", acp: "" }
  const opposing = source === "session-event" ? entry.acp : entry.sessionEvent
  if (opposing !== "") {
    if (opposing.startsWith(delta)) {
      const restOpposing = opposing.slice(delta.length)
      if (source === "session-event") entry.acp = restOpposing
      else entry.sessionEvent = restOpposing
      if (entry.sessionEvent === "" && entry.acp === "") mapDelete(runtime.subagentDeltas, key, accountId, scoped)
      else mapSet(runtime.subagentDeltas, key, entry, accountId, scoped)
      return ""
    }
    if (delta.startsWith(opposing)) {
      const remaining = delta.slice(opposing.length)
      if (source === "session-event") {
        entry.acp = ""
        entry.sessionEvent = appendBounded(entry.sessionEvent, remaining)
      } else {
        entry.sessionEvent = ""
        entry.acp = appendBounded(entry.acp, remaining)
      }
      mapSet(runtime.subagentDeltas, key, entry, accountId, scoped)
      return remaining
    }
    if (source === "session-event") entry.acp = ""
    else entry.sessionEvent = ""
  }
  if (source === "session-event") entry.sessionEvent = appendBounded(entry.sessionEvent, delta)
  else entry.acp = appendBounded(entry.acp, delta)
  mapSet(runtime.subagentDeltas, key, entry, accountId, scoped)
  return delta
}

const isNonBlank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0

export const handleSessionFacts = (
  runtime: ProviderRuntime,
  facts: readonly Readonly<SessionFact & { readonly sessionId: string }>[],
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const accountScope = accountKeyOf(accountId)
  for (const fact of facts) {
    if (!isNonBlank(fact.sessionId)) continue
    const subRoute = mapGet(runtime.subagentSessionToParent, fact.sessionId, accountId, scoped)
    const routedSessionId = subRoute?.parentForeignSessionId ?? fact.sessionId
    const childSessionID = mapGet(runtime.foreignToChild, routedSessionId, accountId, scoped)
    if (childSessionID === undefined) continue

    if (fact.kind === "tool-hint") {
      if (!isNonBlank(fact.toolCallId)) continue
      const ownerScope = resolveHintOwnerScope(runtime, {
        routedSessionId,
        subRoute,
        ...(fact.agentId === undefined ? {} : { agentId: fact.agentId }),
        accountId,
      })
      if (ownerScope === undefined) continue
      storeToolHint(
        runtime,
        ownerScope,
        fact.toolCallId,
        {
          ...(fact.toolName === undefined ? {} : { toolName: fact.toolName }),
          ...(fact.mcpServer === undefined ? {} : { mcpServer: fact.mcpServer }),
          ...(fact.mcpTool === undefined ? {} : { mcpTool: fact.mcpTool }),
        },
        accountId,
        scoped,
      )
      continue
    }

    if (fact.kind === "compaction") {
      if (subRoute !== undefined) continue
      mapGet(runtime.compactionWaiters, routedSessionId, accountId, scoped)?.onCompactionUpdate({
        sessionUpdate: "compaction_update",
        status: fact.status,
        ...(fact.summary === undefined ? {} : { summary: fact.summary }),
        ...(fact.error === undefined ? {} : { error: fact.error }),
      })
      continue
    }

    const tracker = subagentTrackerFor(runtime, childSessionID, routedSessionId, accountId, scoped)
    if (tracker === undefined) continue

    if (fact.kind === "child-start") {
      if (!isNonBlank(fact.agentId)) continue
      recordChildLaunch(runtime, routedSessionId, fact.agentId, fact.toolCallId, accountId)
      tracker.observeLifecycleEvent?.(
        {
          subagentId: fact.agentId,
          ...(fact.toolCallId === undefined ? {} : { subagentToolCallId: fact.toolCallId }),
          subagentStarted: {
            agentId: fact.agentId,
            ...(fact.title === undefined ? {} : { title: fact.title }),
            ...(fact.task === undefined ? {} : { task: fact.task }),
            ...(fact.profile === undefined ? {} : { profile: fact.profile }),
            ...(fact.model === undefined ? {} : { model: fact.model }),
            ...(fact.background ? { isBackground: true } : {}),
          },
        },
        {
          ...(fact.toolCallId === undefined ? {} : { toolCallId: fact.toolCallId }),
          ...(fact.title === undefined ? {} : { title: fact.title }),
          ...(fact.task === undefined ? {} : { task: fact.task }),
          ...(fact.profile === undefined ? {} : { profile: fact.profile }),
          ...(fact.model === undefined ? {} : { model: fact.model }),
          background: fact.background,
        },
      )
      continue
    }

    if (fact.kind === "child-stop") {
      const explicitAgentId = isNonBlank(fact.agentId) ? fact.agentId : undefined
      let resolvedAgentId = explicitAgentId
      let resolvedToolCallId = isNonBlank(fact.toolCallId) ? fact.toolCallId : undefined
      if (resolvedAgentId === undefined) {
        if (resolvedToolCallId === undefined) continue
        const matched = findUniqueChildLaunchByToolCall(runtime, accountScope, routedSessionId, resolvedToolCallId)
        if (matched === undefined) continue
        resolvedAgentId = matched.agentId
        resolvedToolCallId = matched.toolCallId
      } else {
        const matched = findUniqueChildLaunchByAgent(runtime, accountScope, routedSessionId, resolvedAgentId)
        if (
          resolvedToolCallId !== undefined &&
          matched?.toolCallId !== undefined &&
          matched.toolCallId !== resolvedToolCallId
        ) {
          continue
        }
      }
      clearChildLaunch(runtime, routedSessionId, resolvedAgentId, accountId, scoped)
      tracker.observeLifecycleEvent?.(
        {
          subagentId: resolvedAgentId,
          ...(resolvedToolCallId === undefined ? {} : { subagentToolCallId: resolvedToolCallId }),
          ...(fact.state === "cancelled" ? { canceled: true } : {}),
          subagentCompleted: {
            agentId: resolvedAgentId,
            success: fact.state === "completed",
            ...(fact.summary === "" ? {} : { summary: fact.summary }),
          },
        },
        {
          ...(resolvedToolCallId === undefined ? {} : { toolCallId: resolvedToolCallId }),
          terminalState: fact.state,
          summary: fact.summary,
        },
      )
      continue
    }

    if (fact.kind === "child-delta") {
      if (!isNonBlank(fact.agentId) || fact.text === "") continue
      const delta = claimSubagentDelta(
        runtime,
        routedSessionId,
        fact.agentId,
        fact.channel,
        "session-event",
        fact.text,
        accountId,
        scoped,
      )
      if (delta === "") continue
      tracker.progress({ subagentParent: fact.agentId }, delta, { channel: fact.channel, mode: "delta" })
    }
  }
}
