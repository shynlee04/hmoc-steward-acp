import type { Plugin } from "@opencode/plugin"
import type {
  OpenCodeSubagentCancelInput,
  OpenCodeSubagentCancelResult,
  SubagentActivityMeta,
  SubagentActivityPhase,
  SubagentActivitySnapshot,
} from "../opencode/provider-types"
import { isAbsentSessionRead } from "./role-scope"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

const SUBAGENT_NO_TEXT_RESPONSE = "Subagent completed without a text response."
const CANCEL_SETTLE_WAIT_MS = 2_000

const NON_BREAKING_TRANSCRIPT_ROW_TYPES: ReadonlySet<string> = new Set([
  "synthetic",
  "system",
  "skill",
  "shell",
])

const POST_IDLE_CONTINUATION_ROW_TYPES: ReadonlySet<string> = new Set([
  "assistant",
  "compaction",
  "synthetic",
  "skill",
  "shell",
])

const TERMINAL_TOOL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "error",
  "failed",
  "cancelled",
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const extractErrorDetail = (error: unknown): string | undefined => {
  if (typeof error === "string") {
    const trimmed = error.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (error instanceof Error) {
    const trimmed = error.message.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (!isRecord(error)) return undefined
  const msg = typeof error.message === "string" ? error.message.trim() : ""
  if (msg.length > 0) return msg
  const type = typeof error.type === "string" ? error.type.trim() : ""
  return type.length > 0 ? type : undefined
}

const parseTimestampMs = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

const maxTimestamp = (values: readonly (number | undefined)[]): number | undefined => {
  let max: number | undefined
  for (const v of values) {
    if (v !== undefined && (max === undefined || v > max)) max = v
  }
  return max
}

export const readSessionRecordSafe = async (
  ctx: PluginContext,
  sessionID: string,
  options?: { readonly allowError?: boolean },
): Promise<Record<string, unknown> | undefined> => {
  if (typeof ctx.session.get !== "function") return undefined
  try {
    const row: unknown = await ctx.session.get({ sessionID })
    return isRecord(row) ? row : undefined
  } catch (error) {
    if (options?.allowError === true || isAbsentSessionRead(error, sessionID)) return undefined
    throw error
  }
}

const readSessionContextSafe = async (
  ctx: PluginContext,
  sessionID: string,
): Promise<readonly unknown[] | undefined> => {
  if (typeof ctx.session.context !== "function") return undefined
  const rows: unknown = await ctx.session.context({ sessionID }).catch(() => undefined)
  return Array.isArray(rows) ? rows : undefined
}

const extractSettledTurnOutput = (
  childSessionID: string,
  settledRow: Record<string, unknown> | undefined,
  contextInfos: readonly unknown[] | undefined,
): { readonly status: "completed" | "error"; readonly output: string } => {
  const rows = contextInfos ?? []
  const lastUserIdx = rows.findLastIndex((row) => isRecord(row) && row.type === "user")
  const tail = lastUserIdx >= 0 ? rows.slice(lastUserIdx + 1) : rows

  let latestIdle: Record<string, unknown> | undefined
  let latestIdleIdx = -1
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const row = tail[i]
    if (isRecord(row) && row.type === "idle") {
      latestIdle = row
      latestIdleIdx = i
      break
    }
  }

  const scanStart = latestIdleIdx >= 0 ? latestIdleIdx - 1 : tail.length - 1
  const trailingAssistants: Record<string, unknown>[] = []
  for (let i = scanStart; i >= 0; i -= 1) {
    const row = tail[i]
    if (!isRecord(row)) break
    if (row.type === "assistant") {
      trailingAssistants.unshift(row)
      continue
    }
    if (typeof row.type === "string" && NON_BREAKING_TRANSCRIPT_ROW_TYPES.has(row.type)) {
      continue
    }
    break
  }

  const lastAssistant = trailingAssistants.at(-1)
  const failedDetail =
    extractErrorDetail(settledRow?.error) ??
    extractErrorDetail(latestIdle?.error) ??
    extractErrorDetail(lastAssistant?.error)

  const idleOutcome = typeof latestIdle?.outcome === "string" ? latestIdle.outcome : undefined
  if (idleOutcome === "interrupted") {
    return { status: "error", output: `Subagent cancelled (sessionID: ${childSessionID})` }
  }
  if (idleOutcome === "failed" || latestIdle?.error !== undefined || lastAssistant?.error !== undefined) {
    return {
      status: "error",
      output:
        failedDetail !== undefined
          ? `Subagent failed (sessionID: ${childSessionID}): ${failedDetail}`
          : `Subagent failed (sessionID: ${childSessionID})`,
    }
  }

  const texts: string[] = []
  for (const assistant of trailingAssistants) {
    const content = Array.isArray(assistant.content) ? assistant.content : []
    for (const part of content) {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
        texts.push(part.text)
      }
    }
  }
  return {
    status: "completed",
    output: texts.length > 0 ? texts.join("\n\n") : SUBAGENT_NO_TEXT_RESPONSE,
  }
}

const formatSettledOutcome = (
  childSessionID: string,
  settledOutcome: string,
  row: Record<string, unknown> | undefined,
  contextInfos: readonly unknown[] | undefined,
): { readonly status: "completed" | "error" | "interrupted"; readonly output: string } => {
  if (settledOutcome === "interrupted") {
    return { status: "interrupted", output: `Subagent cancelled (sessionID: ${childSessionID})` }
  }
  if (settledOutcome === "failed") {
    const settled = extractSettledTurnOutput(childSessionID, row, contextInfos)
    if (settled.status === "error") return settled
    const detail = extractErrorDetail(row?.error)
    return {
      status: "error",
      output:
        detail !== undefined
          ? `Subagent failed (sessionID: ${childSessionID}): ${detail}`
          : `Subagent failed (sessionID: ${childSessionID})`,
    }
  }
  return extractSettledTurnOutput(childSessionID, row, contextInfos)
}

const formatProgressDetails = (meta: SubagentActivityMeta): string => {
  const details: string[] = [
    `phase: ${meta.phase}${meta.activeTools.length > 0 ? ` [${meta.activeTools.join(", ")}]` : ""}`,
    `steps: ${meta.stepCount}`,
  ]
  if (meta.totalToolCount > 0) {
    const lastSuffix = meta.lastToolName !== undefined ? ` (last: ${meta.lastToolName})` : ""
    details.push(`tools: ${meta.completedToolCount}/${meta.totalToolCount}${lastSuffix}`)
  }
  if (meta.textChars > 0) {
    details.push(`text: ${meta.textChars} chars`)
  }
  details.push(`elapsed: ${meta.elapsedSeconds}s`, `last activity: ${meta.lastActivitySecondsAgo}s ago`)
  return details.join("; ")
}

const formatRunningActivitySummary = (
  childSessionID: string,
  meta: SubagentActivityMeta,
): string => `Subagent ${childSessionID} is still actively working (${formatProgressDetails(meta)}).`

interface TurnActivityScan {
  readonly lastUserIdx: number
  readonly firstTurnTime: number | undefined
  readonly rowBusyMs: number | undefined
  readonly rowIdleMs: number | undefined
  readonly hasPriorIdleBeforeLastUser: boolean
  readonly latestIdle: Record<string, unknown> | undefined
  readonly latestIdleMs: number | undefined
  readonly stepCount: number
  readonly activeTools: readonly string[]
  readonly completedToolCount: number
  readonly totalToolCount: number
  readonly lastToolName: string | undefined
  readonly reasoningCount: number
  readonly textChars: number
  readonly hasOpenReasoning: boolean
  readonly hasOpenAssistant: boolean
  readonly hasRunningCompaction: boolean
  readonly hasActiveRetry: boolean
  readonly maxTailActivityMs: number | undefined
  readonly startedAt: number
  readonly lastActivityMs: number
}

interface AssistantPartsTotals {
  activeTools: string[]
  completedToolCount: number
  totalToolCount: number
  lastToolName: string | undefined
  reasoningCount: number
  textChars: number
  hasOpenReasoning: boolean
}

const emptyPartsTotals = (): AssistantPartsTotals => ({
  activeTools: [],
  completedToolCount: 0,
  totalToolCount: 0,
  lastToolName: undefined,
  reasoningCount: 0,
  textChars: 0,
  hasOpenReasoning: false,
})

const scanAssistantParts = (
  content: readonly unknown[],
  totals: AssistantPartsTotals,
  timestamps: Array<number | undefined>,
  tailTimestamps: Array<number | undefined>,
): void => {
  for (const part of content) {
    if (!isRecord(part)) continue
    const partTime = isRecord(part.time) ? part.time : undefined
    const created = parseTimestampMs(partTime?.created)
    const ran = parseTimestampMs(partTime?.ran)
    const completed = parseTimestampMs(partTime?.completed)
    timestamps.push(created, ran, completed)
    tailTimestamps.push(created, ran, completed)
    if (part.type === "tool") {
      totals.totalToolCount += 1
      const state = isRecord(part.state) ? part.state : undefined
      const toolStatus = typeof state?.status === "string" ? state.status : undefined
      const name = typeof part.name === "string" ? part.name.trim() : ""
      if (name.length > 0) totals.lastToolName = name
      const terminal =
        (toolStatus !== undefined && TERMINAL_TOOL_STATUSES.has(toolStatus)) ||
        partTime?.completed !== undefined
      if (terminal) {
        totals.completedToolCount += 1
      } else {
        const running =
          toolStatus === "running" ||
          toolStatus === "pending" ||
          (toolStatus === undefined && partTime !== undefined && partTime.completed === undefined)
        if (running && name.length > 0 && !totals.activeTools.includes(name)) {
          totals.activeTools.push(name)
        }
      }
    } else if (part.type === "reasoning") {
      totals.reasoningCount += 1
      if (partTime !== undefined && partTime.completed === undefined) {
        totals.hasOpenReasoning = true
      }
    } else if (part.type === "text" && typeof part.text === "string") {
      totals.textChars += part.text.length
    }
  }
}

const scanTurnActivity = (
  row: Record<string, unknown> | undefined,
  contextInfos: readonly unknown[] | undefined,
  nowMs: number,
): TurnActivityScan => {
  const rows = contextInfos ?? []
  const lastUserIdx = rows.findLastIndex((entry) => isRecord(entry) && entry.type === "user")
  const priorRows = lastUserIdx > 0 ? rows.slice(0, lastUserIdx) : []
  const turnRows = lastUserIdx >= 0 ? rows.slice(lastUserIdx) : rows
  const tail = lastUserIdx >= 0 ? rows.slice(lastUserIdx + 1) : rows

  const rowTime = isRecord(row?.time) ? row.time : undefined
  const rowBusyMs = parseTimestampMs(rowTime?.busy)
  const rowIdleMs = parseTimestampMs(rowTime?.idle)
  const firstTurnTime = isRecord(turnRows[0]) && isRecord(turnRows[0].time) ? parseTimestampMs(turnRows[0].time.created) : undefined
  let startedAt = firstTurnTime ?? parseTimestampMs(rowTime?.created) ?? nowMs
  const hasPriorIdleBeforeLastUser = priorRows.some((entry) => isRecord(entry) && entry.type === "idle")

  const timestamps: Array<number | undefined> = [startedAt, parseTimestampMs(rowTime?.updated), rowBusyMs, rowIdleMs]
  const tailTimestamps: Array<number | undefined> = []

  let assistantRowCount = 0
  let totals = emptyPartsTotals()
  let hasOpenAssistant = false
  let hasRunningCompaction = false
  let hasActiveRetry = false
  let latestIdle: Record<string, unknown> | undefined
  let latestIdleMs: number | undefined

  for (const entry of tail) {
    if (!isRecord(entry)) continue
    const entryTime = isRecord(entry.time) ? entry.time : undefined
    const entryCreated = parseTimestampMs(entryTime?.created)
    const entryStreamed = parseTimestampMs(entryTime?.streamed)
    const entryCompleted = parseTimestampMs(entryTime?.completed)
    timestamps.push(entryCreated, entryStreamed, entryCompleted)
    if (entry.type === "idle") {
      latestIdle = entry
      latestIdleMs = maxTimestamp([entryCreated, entryCompleted]) ?? latestIdleMs
      continue
    }
    if (latestIdle !== undefined && typeof entry.type === "string" && POST_IDLE_CONTINUATION_ROW_TYPES.has(entry.type)) {
      latestIdle = undefined
      latestIdleMs = undefined
      assistantRowCount = 0
      totals = emptyPartsTotals()
      hasOpenAssistant = false
      hasRunningCompaction = false
      hasActiveRetry = false
      if (entryCreated !== undefined) startedAt = entryCreated
    }
    tailTimestamps.push(entryCreated, entryStreamed, entryCompleted)
    if (entry.type === "compaction" && entry.status === "running") {
      hasRunningCompaction = true
      continue
    }
    if (entry.type !== "assistant") continue
    assistantRowCount += 1
    if (entry.retry !== undefined) {
      hasActiveRetry = true
      if (isRecord(entry.retry)) {
        const retryAt = parseTimestampMs(entry.retry.at)
        timestamps.push(retryAt)
        tailTimestamps.push(retryAt)
      }
    }
    if (entryTime !== undefined && entryTime.completed === undefined && entry.error === undefined) {
      hasOpenAssistant = true
    }
    if (Array.isArray(entry.content)) {
      scanAssistantParts(entry.content, totals, timestamps, tailTimestamps)
    }
  }

  const partActivitySteps = totals.totalToolCount + totals.reasoningCount + (totals.textChars > 0 ? 1 : 0)
  const stepCount = Math.max(assistantRowCount, partActivitySteps)

  return {
    lastUserIdx,
    firstTurnTime,
    rowBusyMs,
    rowIdleMs,
    hasPriorIdleBeforeLastUser,
    latestIdle,
    latestIdleMs,
    stepCount,
    activeTools: totals.activeTools,
    completedToolCount: totals.completedToolCount,
    totalToolCount: totals.totalToolCount,
    lastToolName: totals.lastToolName,
    reasoningCount: totals.reasoningCount,
    textChars: totals.textChars,
    hasOpenReasoning: totals.hasOpenReasoning,
    hasOpenAssistant,
    hasRunningCompaction,
    hasActiveRetry,
    maxTailActivityMs: maxTimestamp(tailTimestamps),
    startedAt,
    lastActivityMs: maxTimestamp(timestamps) ?? startedAt,
  }
}

// ADR-19A: OpenCode V2 retains Turn 1's `row.outcome` and `row.time.idle` while
// Turn 2 executes (and commits `time.busy > time.idle` before inserting Turn 2's
// `user` row). Check active-turn and `time.busy` signals BEFORE trusting `idle`.
const resolveEffectiveSettledOutcome = (
  row: Record<string, unknown> | undefined,
  scan: TurnActivityScan,
): string | undefined => {
  if (scan.hasOpenAssistant || scan.activeTools.length > 0 || scan.hasRunningCompaction) {
    return undefined
  }
  const rowBusyNewerThanRowIdle =
    scan.rowBusyMs !== undefined && (scan.rowIdleMs === undefined || scan.rowBusyMs > scan.rowIdleMs)
  const rowBusyNewerThanLatestIdle =
    scan.rowBusyMs !== undefined && (scan.latestIdleMs === undefined || scan.rowBusyMs > scan.latestIdleMs)
  if (rowBusyNewerThanRowIdle && rowBusyNewerThanLatestIdle) {
    return undefined
  }
  const idleOutcome = typeof scan.latestIdle?.outcome === "string" ? scan.latestIdle.outcome : undefined
  if (idleOutcome !== undefined) return idleOutcome
  if (scan.latestIdle !== undefined) return "succeeded"
  const turnNewerThanRowIdle =
    scan.rowIdleMs !== undefined &&
    ((scan.firstTurnTime !== undefined && scan.firstTurnTime > scan.rowIdleMs) ||
      (scan.maxTailActivityMs !== undefined && scan.maxTailActivityMs > scan.rowIdleMs))
  const freshUserTurnWithoutStep =
    scan.lastUserIdx >= 0 &&
    scan.stepCount === 0 &&
    (scan.rowIdleMs === undefined || scan.firstTurnTime === undefined || scan.rowIdleMs < scan.firstTurnTime)
  if (rowBusyNewerThanRowIdle || turnNewerThanRowIdle || scan.hasPriorIdleBeforeLastUser || freshUserTurnWithoutStep) {
    return undefined
  }
  return typeof row?.outcome === "string" ? row.outcome : undefined
}

const deriveSubagentActivity = (
  childSessionID: string,
  row: Record<string, unknown> | undefined,
  contextInfos: readonly unknown[] | undefined,
  nowMs = Date.now(),
): SubagentActivitySnapshot => {
  const scan = scanTurnActivity(row, contextInfos, nowMs)
  const {
    stepCount,
    activeTools,
    completedToolCount,
    totalToolCount,
    lastToolName,
    reasoningCount,
    textChars,
    hasOpenReasoning,
    hasOpenAssistant,
    hasRunningCompaction,
    hasActiveRetry,
    startedAt,
    lastActivityMs,
  } = scan
  const elapsedSeconds = Math.max(0, Math.round((nowMs - startedAt) / 1_000))
  const lastActivitySecondsAgo = Math.max(0, Math.round((nowMs - lastActivityMs) / 1_000))
  const settledOutcome = resolveEffectiveSettledOutcome(row, scan)
  const counters = {
    elapsedSeconds,
    lastActivitySecondsAgo,
    stepCount,
    completedToolCount,
    totalToolCount,
    ...(lastToolName === undefined ? {} : { lastToolName }),
    reasoningCount,
    textChars,
  }

  if (settledOutcome === "interrupted" || settledOutcome === "failed" || settledOutcome === "succeeded") {
    const formatted = formatSettledOutcome(childSessionID, settledOutcome, row, contextInfos)
    return {
      sessionID: childSessionID,
      status: formatted.status,
      active: false,
      phase: "idle",
      ...counters,
      activeTools: [],
      output: formatted.output,
    }
  }

  let phase: SubagentActivityPhase = "starting"
  if (activeTools.length > 0) phase = "running-tool"
  else if (hasRunningCompaction) phase = "compacting"
  else if (hasActiveRetry) phase = "retrying"
  else if (hasOpenReasoning) phase = "thinking"
  else if (hasOpenAssistant || stepCount > 0) phase = "streaming"

  const meta: SubagentActivityMeta = {
    active: true,
    phase,
    ...counters,
    activeTools,
  }
  return {
    sessionID: childSessionID,
    status: "running",
    ...meta,
    output: formatRunningActivitySummary(childSessionID, meta),
  }
}

const inspectSubagentActivity = async (
  ctx: PluginContext,
  childSessionID: string,
  nowMs = Date.now(),
): Promise<SubagentActivitySnapshot> => {
  const [row, contextInfos] = await Promise.all([
    readSessionRecordSafe(ctx, childSessionID, { allowError: true }),
    readSessionContextSafe(ctx, childSessionID),
  ])
  return deriveSubagentActivity(childSessionID, row, contextInfos, nowMs)
}

type WaitRaceOutcome<T> =
  | { readonly kind: "settled"; readonly value: T }
  | { readonly kind: "cancelled" }
  | { readonly kind: "slice-elapsed" }

const raceWithControls = <T>(
  work: Promise<T>,
  controls: {
    readonly cancelSignal?: AbortSignal
    readonly sliceMs?: number
  },
): Promise<WaitRaceOutcome<T>> => {
  const { cancelSignal, sliceMs } = controls
  if (cancelSignal?.aborted) return Promise.resolve({ kind: "cancelled" })
  if (sliceMs !== undefined && Number.isFinite(sliceMs) && sliceMs <= 0) {
    return Promise.resolve({ kind: "slice-elapsed" })
  }

  return new Promise<WaitRaceOutcome<T>>((resolve, reject) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      cancelSignal?.removeEventListener("abort", onCancel)
    }
    const finish = (outcome: WaitRaceOutcome<T>): void => {
      if (done) return
      done = true
      cleanup()
      resolve(outcome)
    }
    const onCancel = (): void => finish({ kind: "cancelled" })

    cancelSignal?.addEventListener("abort", onCancel, { once: true })
    if (sliceMs !== undefined && Number.isFinite(sliceMs) && sliceMs > 0) {
      timer = setTimeout(() => finish({ kind: "slice-elapsed" }), sliceMs)
      timer.unref?.()
    }
    work.then(
      (value) => finish({ kind: "settled", value }),
      (error) => {
        if (done) return
        done = true
        cleanup()
        if (cancelSignal?.aborted) {
          resolve({ kind: "cancelled" })
          return
        }
        reject(error)
      },
    )
  })
}

type ChildInterruptOutcome =
  | { readonly kind: "requested" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "failed"; readonly detail: string }
  | { readonly kind: "timed-out" }
  | { readonly kind: "aborted" }
  | { readonly kind: "refresh-timed-out" }
  | { readonly kind: "refresh-aborted" }

const formatRunningCancelOutput = (
  child: SubagentActivitySnapshot,
  outcome: ChildInterruptOutcome | undefined,
): string => {
  const progress = formatProgressDetails(child)
  switch (outcome?.kind) {
    case "unavailable":
      return `Cancellation failed for subagent ${child.sessionID}: host session.interrupt is unavailable; child is still running (${progress}).`
    case "failed":
      return `Cancellation failed for subagent ${child.sessionID} (${outcome.detail}); child is still running (${progress}).`
    case "timed-out":
      return `Cancellation request timed out for subagent ${child.sessionID}; child is still running (${progress}).`
    case "aborted":
      return `Cancellation aborted before host interrupt acknowledged for subagent ${child.sessionID}; child is still running (${progress}).`
    case "refresh-timed-out":
      return `Final status refresh timed out after interrupting subagent ${child.sessionID}; last known state was running (${progress}).`
    case "refresh-aborted":
      return `Cancellation aborted before final status refresh completed for subagent ${child.sessionID}; last known state was running (${progress}).`
    case "requested":
    case undefined:
      return `Cancellation requested for subagent ${child.sessionID}; child is still winding down (${progress}).`
  }
}

const summarizeCancelResult = (
  snaps: readonly SubagentActivitySnapshot[],
  hasInterruptFailure = false,
): OpenCodeSubagentCancelResult => {
  if (hasInterruptFailure) return { status: "error", children: snaps }
  let status: OpenCodeSubagentCancelResult["status"] = "completed"
  for (const child of snaps) {
    if (child.status === "running") {
      status = "running"
      break
    }
    if (child.status === "error") {
      status = "error"
    } else if (child.status === "interrupted" && status === "completed") {
      status = "cancelled"
    }
  }
  return { status, children: snaps }
}

export const cancelSubagentsOnHost = async (
  ctx: PluginContext,
  input: OpenCodeSubagentCancelInput,
  signal?: AbortSignal,
): Promise<OpenCodeSubagentCancelResult> => {
  if (signal?.aborted) {
    throw new Error("Delegation cancel aborted before execution.")
  }
  const deadlineAt = Date.now() + CANCEL_SETTLE_WAIT_MS
  const remainingMs = (): number => Math.max(0, deadlineAt - Date.now())

  for (const sessionID of input.sessionIDs) {
    const rowRace = await raceWithControls(
      readSessionRecordSafe(ctx, sessionID, { allowError: true }),
      {
        ...(signal === undefined ? {} : { cancelSignal: signal }),
        sliceMs: remainingMs(),
      },
    )
    if (rowRace.kind === "cancelled") {
      throw new Error("Delegation cancel aborted before execution.")
    }
    if (rowRace.kind === "slice-elapsed") {
      throw new Error(`Delegation cancel timed out verifying lineage for child session "${sessionID}".`)
    }
    const parentID = typeof rowRace.value?.parentID === "string" ? rowRace.value.parentID : undefined
    if (parentID !== input.parentSessionID) {
      throw new Error(
        `Delegation refused (continuation-lineage-mismatch): child session "${sessionID}" is not a direct child of session "${input.parentSessionID}".`,
      )
    }
  }

  const initialRace = await raceWithControls(
    Promise.all(input.sessionIDs.map((id) => inspectSubagentActivity(ctx, id))),
    {
      ...(signal === undefined ? {} : { cancelSignal: signal }),
      sliceMs: remainingMs(),
    },
  )
  if (initialRace.kind === "cancelled") {
    throw new Error("Delegation cancel aborted before execution.")
  }
  if (initialRace.kind === "slice-elapsed") {
    throw new Error("Delegation cancel timed out inspecting child session activity.")
  }
  const initial = initialRace.value
  const runningIds = initial.filter((child) => child.status === "running").map((child) => child.sessionID)
  if (runningIds.length === 0) {
    if (signal?.aborted) {
      throw new Error("Delegation cancel aborted before execution.")
    }
    return summarizeCancelResult(initial)
  }

  if (signal?.aborted) {
    throw new Error("Delegation cancel aborted before execution.")
  }
  const interruptOutcomes = new Map<string, ChildInterruptOutcome>()
  if (typeof ctx.session.interrupt !== "function") {
    for (const sessionID of runningIds) {
      interruptOutcomes.set(sessionID, { kind: "unavailable" })
    }
  } else if (remainingMs() <= 0) {
    for (const sessionID of runningIds) {
      interruptOutcomes.set(sessionID, { kind: "timed-out" })
    }
  } else {
    let interruptPhaseClosed = false
    const interruptAll = Promise.all(
      runningIds.map(async (sessionID) => {
        try {
          await ctx.session.interrupt({ sessionID })
          if (!interruptPhaseClosed) interruptOutcomes.set(sessionID, { kind: "requested" })
        } catch (error) {
          if (!interruptPhaseClosed) {
            interruptOutcomes.set(sessionID, {
              kind: "failed",
              detail: extractErrorDetail(error) ?? "interrupt rejected",
            })
          }
        }
      }),
    ).then(() => {})
    const interruptRace = await raceWithControls(interruptAll, {
      ...(signal === undefined ? {} : { cancelSignal: signal }),
      sliceMs: remainingMs(),
    })
    interruptPhaseClosed = true
    const unsettledKind = interruptRace.kind === "cancelled" ? "aborted" : "timed-out"
    for (const sessionID of runningIds) {
      if (!interruptOutcomes.has(sessionID)) {
        interruptOutcomes.set(sessionID, { kind: unsettledKind })
      }
    }
  }

  const waitIds = runningIds.filter((id) => interruptOutcomes.get(id)?.kind === "requested")
  const waitSliceMs = remainingMs()
  let waitOutcome: "skipped" | "settled" | "cancelled" | "slice-elapsed" = "skipped"
  if (waitIds.length > 0 && waitSliceMs > 0 && typeof ctx.session.wait === "function" && !signal?.aborted) {
    const waitAbort = new AbortController()
    try {
      const settleAll = Promise.all(
        waitIds.map((sessionID) =>
          ctx.session.wait({ sessionID }, { signal: waitAbort.signal }).catch(() => {}),
        ),
      ).then(() => {})
      const waitRace = await raceWithControls(settleAll, {
        ...(signal === undefined ? {} : { cancelSignal: signal }),
        sliceMs: waitSliceMs,
      })
      waitOutcome = waitRace.kind
    } finally {
      waitAbort.abort()
    }
  }

  const refreshed = new Map<string, SubagentActivitySnapshot>()
  let refreshFailure: "refresh-aborted" | "refresh-timed-out" | undefined
  const refreshSliceMs = remainingMs()
  if (signal?.aborted) {
    if (waitOutcome !== "cancelled") {
      refreshFailure = "refresh-aborted"
    }
  } else if (refreshSliceMs <= 0) {
    if (waitOutcome !== "slice-elapsed") {
      refreshFailure = "refresh-timed-out"
    }
  } else {
    let refreshPhaseClosed = false
    const refreshAll = Promise.all(
      runningIds.map(async (id) => {
        const snap = await inspectSubagentActivity(ctx, id)
        if (!refreshPhaseClosed) {
          refreshed.set(id, snap)
        }
      }),
    ).then(() => {})
    const refreshRace = await raceWithControls(refreshAll, {
      ...(signal === undefined ? {} : { cancelSignal: signal }),
      sliceMs: refreshSliceMs,
    })
    refreshPhaseClosed = true
    if (refreshRace.kind !== "settled") {
      refreshFailure = refreshRace.kind === "cancelled" ? "refresh-aborted" : "refresh-timed-out"
    }
  }

  let hasInterruptFailure = false
  const finalSnapshots = initial.map((child) => {
    const refreshedSnap = refreshed.get(child.sessionID)
    const updated = refreshedSnap ?? child
    if (updated.status !== "running") return updated
    const outcome = interruptOutcomes.get(updated.sessionID)
    if (outcome !== undefined && outcome.kind !== "requested") {
      hasInterruptFailure = true
      return {
        ...updated,
        output: formatRunningCancelOutput(updated, outcome),
      }
    }
    if (refreshedSnap === undefined && refreshFailure !== undefined) {
      hasInterruptFailure = true
      return {
        ...updated,
        output: formatRunningCancelOutput(updated, { kind: refreshFailure }),
      }
    }
    return {
      ...updated,
      output: formatRunningCancelOutput(updated, outcome),
    }
  })
  return summarizeCancelResult(finalSnapshots, hasInterruptFailure)
}
