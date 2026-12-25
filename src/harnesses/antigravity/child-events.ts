import type {
  DetachedJson,
  DetachedSubagentToolStatus,
  DetachedSubagentTrackOptions,
  DetachedSubagentWatcherEvent,
} from "../../core/detached-subagent-watcher"
import {
  cleanChildToolOutput,
  decodeAntigravityTranscriptArgs,
  parseAntigravityBackgroundTaskMessage,
  parseAntigravityBackgroundTaskStart,
} from "./child-disk"

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined

export interface AntigravityTrackPlan {
  readonly multiChild?: boolean
  readonly expectedCount?: number
}

export interface PendingChildTool {
  readonly toolCallId: string
  readonly wireToolCallId?: string
  readonly name: string
  readonly rawInput: Readonly<Record<string, DetachedJson>>
  delivered?: boolean
}

const takePendingTool = (pendingTools: PendingChildTool[], step: Record<string, unknown>): PendingChildTool | undefined => {
  const wireId = asString(step.tool_call_id) ?? asString(step.toolCallId) ?? asString(step.id)
  if (wireId !== undefined && wireId !== "") {
    const idx = pendingTools.findIndex((entry) => entry.wireToolCallId === wireId || entry.toolCallId === wireId)
    if (idx >= 0) return pendingTools.splice(idx, 1)[0]
  }
  const stepName = asString(step.name) ?? asString(step.tool_name) ?? asString(step.toolName)
  if (stepName !== undefined && stepName !== "") {
    const idx = pendingTools.findIndex((entry) => entry.name === stepName)
    if (idx >= 0) return pendingTools.splice(idx, 1)[0]
  }
  return pendingTools.shift()
}

export interface TranscriptLineState {
  readonly childId: string
  resetGen: number
  readonly pendingTools: PendingChildTool[]
  readonly backgroundTasks: Map<string, PendingChildTool>
  lastAssistantText: string
  lastErrorText: string
  transcriptCanceled: boolean
}

export const processAntigravityTranscriptLine = (
  child: TranscriptLineState,
  rawLine: string,
  emit: (event: DetachedSubagentWatcherEvent) => void,
): void => {
  const line = rawLine.trim()
  if (line === "") return
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return
  }
  const step = asRecord(parsed)
  if (step === undefined) return
  const stepType = asString(step.type)
  const stepStatus = (asString(step.status) ?? "").toUpperCase()
  const stepIndex = typeof step.step_index === "number" ? step.step_index : 0
  if (stepType === "PLANNER_RESPONSE") {
    const plannerAborted =
      stepStatus === "CANCELED" || stepStatus === "CANCELLED" || stepStatus === "FAILED" || stepStatus === "ERROR"
    const thinking = asString(step.thinking)?.trim()
    if (thinking !== undefined && thinking !== "") {
      emit({ kind: "progress", childId: child.childId, text: thinking, channel: "reasoning" })
    }
    if (!plannerAborted && Array.isArray(step.tool_calls)) {
      let idx = 0
      for (const rawCall of step.tool_calls) {
        const callRec = asRecord(rawCall)
        const name = asString(callRec?.name)
        if (name === undefined || name === "") continue
        const rawInput = decodeAntigravityTranscriptArgs(callRec?.args)
        const wireId = asString(callRec?.id)
        const toolCallId = `agychild:${child.childId}:${child.resetGen}:${stepIndex}:${idx++}`
        child.pendingTools.push({
          toolCallId,
          ...(wireId === undefined || wireId === "" ? {} : { wireToolCallId: wireId }),
          name,
          rawInput,
        })
        emit({ kind: "tool-call", childId: child.childId, toolCallId, name, rawInput })
      }
    }
    const content = asString(step.content)?.trim()
    if (content !== undefined && content !== "") {
      child.lastAssistantText = content
      emit({ kind: "progress", childId: child.childId, text: content, channel: "text" })
    }
    if (stepStatus === "CANCELED" || stepStatus === "CANCELLED") child.transcriptCanceled = true
    return
  }
  if (stepType === "GENERIC") {
    const contentText = cleanChildToolOutput(asString(step.content) ?? "")
    const cleaned = contentText !== "" ? contentText : cleanChildToolOutput(asString(step.error) ?? "")
    if (stepStatus === "RUNNING") {
      const bgTaskId = parseAntigravityBackgroundTaskStart(cleaned)
      if (bgTaskId !== undefined) {
        const tool = takePendingTool(child.pendingTools, step)
        if (tool !== undefined) child.backgroundTasks.set(bgTaskId, tool)
      }
      return
    }
    const tool = takePendingTool(child.pendingTools, step)
    if (tool === undefined || tool.delivered === true) return
    const status: DetachedSubagentToolStatus =
      stepStatus === "FAILED" || stepStatus === "ERROR"
        ? "failed"
        : stepStatus === "CANCELED" || stepStatus === "CANCELLED"
          ? "cancelled"
          : "completed"
    emit({
      kind: "tool-result",
      childId: child.childId,
      toolCallId: tool.toolCallId,
      name: tool.name,
      rawInput: tool.rawInput,
      status,
      output: cleaned,
    })
    return
  }
  if (stepType === "SYSTEM_MESSAGE") {
    const bgResult = parseAntigravityBackgroundTaskMessage(asString(step.content) ?? "")
    if (bgResult === undefined) return
    const tool = child.backgroundTasks.get(bgResult.taskId)
    if (tool === undefined) return
    child.backgroundTasks.delete(bgResult.taskId)
    emit({
      kind: "tool-result",
      childId: child.childId,
      toolCallId: tool.toolCallId,
      name: tool.name,
      rawInput: tool.rawInput,
      status: bgResult.status,
      output: bgResult.output,
    })
    return
  }
  if (stepType === "ERROR_MESSAGE") {
    const errText = (asString(step.error) ?? asString(step.content) ?? "").trim()
    if (errText !== "") {
      child.lastErrorText = errText
      emit({ kind: "progress", childId: child.childId, text: errText, channel: "text" })
    }
  }
}

const decodeRawArrayCount = (raw: unknown): number | undefined => {
  if (Array.isArray(raw)) return raw.length
  if (typeof raw !== "string") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.length : undefined
  } catch {
    return undefined
  }
}

export const antigravityTrackOptions = (opts?: DetachedSubagentTrackOptions): AntigravityTrackPlan => {
  if (opts === undefined) return {}
  if (opts.multiChild === true || opts.toolName === "swarm" || opts.toolName === "run_workflow") {
    return { multiChild: true }
  }
  if (opts.expectedCount !== undefined) {
    return opts.expectedCount > 1 ? { expectedCount: opts.expectedCount } : {}
  }
  const input =
    typeof opts.rawInput === "string"
      ? (() => { try { return asRecord(JSON.parse(opts.rawInput)) } catch { return undefined } })()
      : asRecord(opts.rawInput)
  const count = decodeRawArrayCount(input?.Subagents ?? input?.subagents)
  return count !== undefined && count > 1 ? { expectedCount: count } : {}
}
