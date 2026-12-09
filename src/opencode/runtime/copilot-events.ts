import type { CopilotSessionEvent } from "../../wire-dialect"
import { subagentTrackerFor } from "./foreign-subagents"
import { mapDelete, mapGet, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

const MAX_DEDUP_BUFFER = 65_536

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
  const key = `${foreignSessionId}\0${agentId}\0${channel}`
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

const clearSubagentDeltas = (
  runtime: ProviderRuntime,
  foreignSessionId: string,
  agentId: string,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  mapDelete(runtime.subagentDeltas, `${foreignSessionId}\0${agentId}\0text`, accountId, scoped)
  mapDelete(runtime.subagentDeltas, `${foreignSessionId}\0${agentId}\0reasoning`, accountId, scoped)
}

export const handleCopilotSessionEvent = (
  runtime: ProviderRuntime,
  event: CopilotSessionEvent,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const sessionId = event.sessionId
  if (sessionId === undefined) return
  const routedSessionId = mapGet(runtime.subagentSessionToParent, sessionId, accountId, scoped)?.parentForeignSessionId ?? sessionId
  const childSessionID = mapGet(runtime.foreignToChild, routedSessionId, accountId, scoped)
  if (childSessionID === undefined) return
  if (event.eventType === "tool.execution_start" && event.toolCallId !== undefined) {
    let hints = mapGet(runtime.toolCallHints, routedSessionId, accountId, scoped)
    if (hints === undefined) {
      hints = new Map()
      mapSet(runtime.toolCallHints, routedSessionId, hints, accountId, scoped)
    }
    hints.set(event.toolCallId, {
      ...(event.toolName === undefined ? {} : { toolName: event.toolName }),
      ...(event.mcpServerName === undefined ? {} : { mcpServer: event.mcpServerName }),
      ...(event.mcpToolName === undefined ? {} : { mcpTool: event.mcpToolName }),
    })
    return
  }
  if (event.eventType === "session.compaction_complete" && event.agentId === undefined) {
    const failed =
      event.success === false ||
      event.outcome === "failed" ||
      event.outcome === "cancelled" ||
      event.outcome === "error"
    mapGet(runtime.compactionWaiters, routedSessionId, accountId, scoped)?.onCompactionUpdate({
      sessionUpdate: "compaction_update",
      status: failed ? "failed" : "completed",
      ...(event.summaryContent === undefined ? {} : { summary: event.summaryContent }),
      ...(event.error === undefined ? {} : { error: event.error }),
    })
    return
  }
  const tracker = subagentTrackerFor(runtime, childSessionID, routedSessionId, accountId, scoped)
  if (tracker === undefined) return
  if (event.eventType === "subagent.started") {
    const agentId = event.agentId
    if (agentId === undefined) return
    tracker.observeLifecycleEvent?.(
      {
        subagentId: agentId,
        ...(event.toolCallId === undefined ? {} : { subagentToolCallId: event.toolCallId }),
        subagentStarted: {
          agentId,
          ...(event.agentName === undefined ? {} : { title: event.agentName }),
          ...(event.agentDescription === undefined ? {} : { task: event.agentDescription }),
          ...(event.agentType === undefined ? {} : { profile: event.agentType }),
          ...(event.model === undefined ? {} : { model: event.model }),
          ...(event.executionMode === "background" ? { isBackground: true } : {}),
        },
      },
      {
        ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
        ...(event.agentName === undefined ? {} : { title: event.agentName }),
        ...(event.agentDescription === undefined ? {} : { task: event.agentDescription }),
        ...(event.agentType === undefined ? {} : { profile: event.agentType }),
        ...(event.model === undefined ? {} : { model: event.model }),
        background: event.executionMode === "background",
      },
    )
    return
  }
  if (event.eventType === "subagent.completed" || event.eventType === "subagent.failed") {
    const agentId = event.agentId
    if (agentId !== undefined) clearSubagentDeltas(runtime, routedSessionId, agentId, accountId, scoped)
    const terminalState =
      event.cancelled === true ? "cancelled" : event.eventType === "subagent.failed" ? "error" : "completed"
    const summary = event.error ?? event.summary ?? ""
    tracker.observeLifecycleEvent?.(
      {
        ...(agentId === undefined ? {} : { subagentId: agentId }),
        ...(event.toolCallId === undefined ? {} : { subagentToolCallId: event.toolCallId }),
        ...(event.cancelled === true ? { canceled: true } : {}),
        ...(agentId === undefined
          ? {}
          : { subagentCompleted: { agentId, success: terminalState === "completed", ...(summary === "" ? {} : { summary }) } }),
      },
      {
        ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
        terminalState,
        summary,
      },
    )
    return
  }
  if (
    (event.eventType === "assistant.message_delta" || event.eventType === "assistant.reasoning_delta") &&
    typeof event.delta === "string" &&
    event.delta !== ""
  ) {
    const parentAgent = event.agentId ?? event.parentAgentId
    if (parentAgent === undefined || parentAgent === "root") return
    const channel = event.eventType === "assistant.reasoning_delta" ? "reasoning" : "text"
    const delta = claimSubagentDelta(runtime, routedSessionId, parentAgent, channel, "session-event", event.delta, accountId, scoped)
    if (delta === "") return
    tracker.progress({ subagentParent: parentAgent }, delta, { channel, mode: "delta" })
  }
}
