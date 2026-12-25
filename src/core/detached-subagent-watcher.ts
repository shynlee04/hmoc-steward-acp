import type { CrossOsEnv } from "../cross-os-platform"

export type DetachedJson = null | string | number | boolean | DetachedJson[] | { [key: string]: DetachedJson }
export type DetachedJsonObject = { [key: string]: DetachedJson }

export type DetachedSubagentTerminal = "completed" | "error" | "cancelled"
export type DetachedSubagentProgressChannel = "reasoning" | "text"
export type DetachedSubagentToolStatus = "completed" | "failed" | "cancelled"

export interface DetachedSubagentLaunchMetadata {
  readonly agentId?: string
  readonly cardDescription?: string
  readonly title?: string
  readonly task?: string
  readonly background: boolean
  readonly extraMetadata?: Readonly<Record<string, DetachedJson>>
}

export interface DetachedSubagentTrackOptions {
  readonly toolName?: string
  readonly rawInput?: unknown
  readonly multiChild?: boolean
  readonly expectedCount?: number
}

export interface DetachedSubagentUncorrelated {
  readonly toolCallId: string
  readonly launch: DetachedSubagentLaunchMetadata
  readonly options?: DetachedSubagentTrackOptions
}

export interface DetachedSubagentCorrelatedEvent {
  readonly kind: "correlated"
  readonly effectiveToolCallId: string
  readonly sourceToolCallId: string
  readonly childId: string
  readonly title?: string
  readonly cardDescription?: string
  readonly childLabel?: string
  readonly subagentType?: string
  readonly preserveCardPrefix?: boolean
  readonly task?: string
  readonly extraMetadata?: Readonly<Record<string, DetachedJson>>
}

export type ChildProgress = Readonly<{
  readonly kind: "progress"
  readonly childId: string
  readonly text: string
  readonly channel: DetachedSubagentProgressChannel
}>

export type ChildTerminal = Readonly<{
  readonly kind: "completed"
  readonly childId: string
  readonly state: DetachedSubagentTerminal
  readonly summary: string
}>

export type DetachedSubagentWatcherEvent =
  | DetachedSubagentCorrelatedEvent
  | ChildProgress
  | {
    readonly kind: "tool-call"
    readonly childId: string
    readonly toolCallId: string
    readonly name: string
    readonly rawInput: Readonly<Record<string, DetachedJson>>
  }
  | {
    readonly kind: "tool-result"
    readonly childId: string
    readonly toolCallId: string
    readonly name: string
    readonly rawInput: Readonly<Record<string, DetachedJson>>
    readonly status: DetachedSubagentToolStatus
    readonly output: string
  }
  | ChildTerminal

export interface DetachedSubagentWatcherCallbacks {
  readonly onCorrelated: (
    effectiveToolCallId: string,
    sourceToolCallId: string,
    childId: string,
    launch: DetachedSubagentLaunchMetadata,
  ) => void
  readonly onProgress: (childId: string, text: string, channel: DetachedSubagentProgressChannel) => void
  readonly onToolCall: (
    childId: string,
    toolCallId: string,
    name: string,
    rawInput: Readonly<Record<string, DetachedJson>>,
  ) => void
  readonly onToolResult: (
    childId: string,
    toolCallId: string,
    name: string,
    rawInput: Readonly<Record<string, DetachedJson>>,
    status: DetachedSubagentToolStatus,
    output: string,
  ) => void
  readonly onCompleted: (childId: string, state: DetachedSubagentTerminal, summary: string) => void
}

export interface DetachedSubagentWatcherPort {
  readonly track: (
    toolCallId: string,
    launch: DetachedSubagentLaunchMetadata,
    opts?: DetachedSubagentTrackOptions,
  ) => void
  readonly untrack: (toolCallId: string) => void
  readonly hasPending: (toolCallId: string) => boolean
  readonly notifyTurnEnded: () => void
  readonly pollNow: () => Promise<void>
  readonly stop: () => void
}

export interface DetachedSubagentWatcherOptions {
  readonly rootSessionId: string
  readonly accountId?: string
  readonly env?: CrossOsEnv
  readonly pollMs?: number
  readonly unresolvedGracePolls?: number
  readonly onEvent: (event: DetachedSubagentWatcherEvent) => void
  readonly onDiagnostic?: (entry: Record<string, unknown>) => void
}

export type DetachedSubagentWatcherFactory = (options: DetachedSubagentWatcherOptions) => DetachedSubagentWatcherPort

export interface DetachedSubagentOutcome {
  readonly state: DetachedSubagentTerminal | "running"
  readonly output: string
  readonly childSessionIDs: readonly string[]
}

export interface DetachedHeldChildView {
  readonly childID: string
  readonly title?: string
  readonly background?: boolean
  readonly paused?: boolean
  readonly detachedLive?: boolean
  readonly lifecycle: "running" | "launch-acknowledged" | "foreground-ended" | "terminal"
  readonly terminalState?: DetachedSubagentTerminal
  readonly terminalSummary?: string
}

export const mergeDetachedLaunchMetadata = (
  base: DetachedSubagentLaunchMetadata | undefined,
  next: DetachedSubagentLaunchMetadata,
): DetachedSubagentLaunchMetadata => {
  if (base === undefined) return next
  const agentId = next.agentId ?? base.agentId
  const cardDescription = base.cardDescription ?? next.cardDescription
  const title = base.title ?? next.title
  const task = base.task ?? next.task
  const extraMetadata = base.extraMetadata ?? next.extraMetadata
  return {
    ...(agentId === undefined ? {} : { agentId }),
    ...(cardDescription === undefined ? {} : { cardDescription }),
    ...(title === undefined ? {} : { title }),
    ...(task === undefined ? {} : { task }),
    background: base.background || next.background,
    ...(extraMetadata === undefined ? {} : { extraMetadata }),
  }
}

export const summarizeHeldDetachedOutcome = (
  children: readonly DetachedHeldChildView[],
  opts: { readonly hasPendingLaunch: boolean; readonly atTurnEnd: boolean; readonly cancelled: boolean },
): DetachedSubagentOutcome | undefined => {
  if (children.length === 0) return undefined
  const childSessionIDs = children.map((c) => c.childID)
  const isChildActive = (c: DetachedHeldChildView): boolean =>
    c.lifecycle === "running" || c.lifecycle === "launch-acknowledged"
  const anyChildRunning = children.some(isChildActive)
  if (anyChildRunning || (!opts.atTurnEnd && opts.hasPendingLaunch)) {
    if (!opts.atTurnEnd) return undefined
    const anyDetachedActive = children.some((c) =>
      isChildActive(c) && (c.detachedLive === true || (c.detachedLive === undefined && (c.background === true || c.paused === true))))
    const ids = childSessionIDs.join(", ")
    return opts.cancelled && !anyDetachedActive
      ? { state: "cancelled", output: `Subagent cancelled (sessionID: ${ids})`, childSessionIDs }
      : { state: "running", output: `Subagent running in background (sessionID: ${ids})`, childSessionIDs }
  }
  const states = children.map((c) => c.terminalState ?? (c.lifecycle === "foreground-ended" ? "error" : "completed"))
  const state: DetachedSubagentTerminal = states.includes("error")
    ? "error"
    : states.includes("cancelled")
      ? "cancelled"
      : "completed"
  const lines = children.map((c, idx) => {
    const childState = states[idx]!
    const label = c.title ?? c.childID
    const summary = (c.terminalSummary ?? "").trim()
    if (children.length === 1) {
      return summary !== "" ? `${summary}\n\n(sessionID: ${c.childID})` : `Subagent ${childState} (sessionID: ${c.childID})`
    }
    return summary !== ""
      ? `[${label} | ${childState} | sessionID: ${c.childID}]\n${summary}`
      : `[${label} | ${childState} | sessionID: ${c.childID}]`
  })
  return { state, output: lines.join("\n\n"), childSessionIDs }
}
