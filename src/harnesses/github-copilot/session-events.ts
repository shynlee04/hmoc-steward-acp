import type { SessionEventAdapter, SessionFact } from "../../core/harness-bundle"
import { asBoolean, asString } from "../../wire-dialect-core"
import { asPlainRecord, firstNonBlank, nonBlankString, opt } from "../../wire-dialect-output"

interface CopilotSessionEvent {
  readonly eventType: string
  readonly sessionId?: string
  readonly agentId?: string
  readonly agentName?: string
  readonly agentType?: string
  readonly agentDescription?: string
  readonly executionMode?: string
  readonly model?: string
  readonly cancelled?: boolean
  readonly parentAgentId?: string
  readonly delta?: string
  readonly toolCallId?: string
  readonly toolName?: string
  readonly mcpServerName?: string
  readonly mcpToolName?: string
  readonly summary?: string
  readonly summaryContent?: string
  readonly error?: string
  readonly success?: boolean
  readonly outcome?: string
}

const COPILOT_SESSION_EVENT_METHODS: ReadonlySet<string> = new Set([
  "github.com/copilot/sessionEvent",
  "_github.com/copilot/sessionEvent",
])

const normalizeChildAgentId = (value: unknown): string | undefined => {
  const id = nonBlankString(value)
  return id === undefined || id === "root" ? undefined : id
}

const decodeCopilotSessionEvent = (method: string, params: unknown): CopilotSessionEvent | undefined => {
  if (!COPILOT_SESSION_EVENT_METHODS.has(method)) return undefined
  const rec = asPlainRecord(params)
  const eventType = nonBlankString(rec?.type)
  if (rec === undefined || eventType === undefined) return undefined
  const data = asPlainRecord(rec.data) ?? {}
  return {
    eventType,
    ...opt("sessionId", nonBlankString(rec.sessionId)),
    ...opt("agentId", nonBlankString(rec.agentId) ?? firstNonBlank(data, ["agentId", "agent_id"])),
    ...opt("agentName", firstNonBlank(data, ["agentDisplayName", "agentName", "agent_name"])),
    ...opt("agentType", firstNonBlank(data, ["agentType", "agent_type"])),
    ...opt("agentDescription", nonBlankString(data.agentDescription)),
    ...opt("executionMode", nonBlankString(data.executionMode)),
    ...opt("model", nonBlankString(data.model)),
    ...opt("cancelled", asBoolean(data.cancelled)),
    ...opt("parentAgentId", firstNonBlank(data, ["parentAgentId", "parent_agent_id", "parentId", "parentToolCallId"])),
    ...opt("delta", asString(data.deltaContent)),
    ...opt("toolCallId", nonBlankString(data.toolCallId)),
    ...opt("toolName", firstNonBlank(data, ["toolName", "tool_name"])),
    ...opt("mcpServerName", firstNonBlank(data, ["mcpServerName", "mcpConfigServerName", "mcp_server_name"])),
    ...opt("mcpToolName", firstNonBlank(data, ["mcpToolName", "mcp_tool_name"])),
    ...opt("summary", asString(data.summary)),
    ...opt("summaryContent", asString(data.summaryContent)),
    ...opt("error", asString(data.error)),
    ...opt("success", asBoolean(data.success)),
    ...opt("outcome", nonBlankString(data.outcome)),
  }
}

const copilotEventToFacts = (
  event: CopilotSessionEvent,
): readonly Readonly<SessionFact & { readonly sessionId: string }>[] => {
  const sessionId = nonBlankString(event.sessionId)
  if (sessionId === undefined) return []

  if (event.eventType === "tool.execution_start") {
    const toolCallId = nonBlankString(event.toolCallId)
    if (toolCallId === undefined) return []
    const agentId = normalizeChildAgentId(event.agentId)
    const toolName = nonBlankString(event.toolName)
    const mcpServer = nonBlankString(event.mcpServerName)
    const mcpTool = nonBlankString(event.mcpToolName)
    return [
      Object.freeze({
        kind: "tool-hint" as const,
        sessionId,
        toolCallId,
        ...(agentId === undefined ? {} : { agentId }),
        ...(toolName === undefined ? {} : { toolName }),
        ...(mcpServer === undefined ? {} : { mcpServer }),
        ...(mcpTool === undefined ? {} : { mcpTool }),
      }),
    ]
  }

  if (event.eventType === "session.compaction_complete") {
    if (normalizeChildAgentId(event.agentId) !== undefined) return []
    const failed =
      event.success === false ||
      event.outcome === "failed" ||
      event.outcome === "cancelled" ||
      event.outcome === "error"
    return [
      Object.freeze({
        kind: "compaction" as const,
        sessionId,
        status: failed ? ("failed" as const) : ("completed" as const),
        ...(event.summaryContent === undefined ? {} : { summary: event.summaryContent }),
        ...(event.error === undefined ? {} : { error: event.error }),
      }),
    ]
  }

  if (event.eventType === "subagent.started") {
    const agentId = normalizeChildAgentId(event.agentId)
    if (agentId === undefined) return []
    const toolCallId = nonBlankString(event.toolCallId)
    return [
      Object.freeze({
        kind: "child-start" as const,
        sessionId,
        agentId,
        background: event.executionMode === "background",
        ...(toolCallId === undefined ? {} : { toolCallId }),
        ...(event.agentName === undefined ? {} : { title: event.agentName }),
        ...(event.agentDescription === undefined ? {} : { task: event.agentDescription }),
        ...(event.agentType === undefined ? {} : { profile: event.agentType }),
        ...(event.model === undefined ? {} : { model: event.model }),
      }),
    ]
  }

  if (event.eventType === "subagent.completed" || event.eventType === "subagent.failed") {
    const agentId = normalizeChildAgentId(event.agentId)
    const toolCallId = nonBlankString(event.toolCallId)
    if (agentId === undefined && toolCallId === undefined) return []
    const state =
      event.cancelled === true
        ? ("cancelled" as const)
        : event.eventType === "subagent.failed"
          ? ("error" as const)
          : ("completed" as const)
    const summary = event.error ?? event.summary ?? ""
    if (agentId !== undefined) {
      return [
        Object.freeze({
          kind: "child-stop" as const,
          sessionId,
          agentId,
          ...(toolCallId === undefined ? {} : { toolCallId }),
          state,
          summary,
        }),
      ]
    }
    return [
      Object.freeze({
        kind: "child-stop" as const,
        sessionId,
        toolCallId: toolCallId!,
        state,
        summary,
      }),
    ]
  }

  if (
    (event.eventType === "assistant.message_delta" || event.eventType === "assistant.reasoning_delta") &&
    typeof event.delta === "string" &&
    event.delta !== ""
  ) {
    const agentId = normalizeChildAgentId(event.agentId ?? event.parentAgentId)
    if (agentId === undefined) return []
    return [
      Object.freeze({
        kind: "child-delta" as const,
        sessionId,
        agentId,
        channel: event.eventType === "assistant.reasoning_delta" ? ("reasoning" as const) : ("text" as const),
        text: event.delta,
      }),
    ]
  }

  return []
}

export const copilotSessionEventAdapter: SessionEventAdapter = (method, params) => {
  const event = decodeCopilotSessionEvent(method, params)
  return event === undefined ? [] : copilotEventToFacts(event)
}
