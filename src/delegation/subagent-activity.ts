import type { Plugin } from "@opencode/plugin"
import type {
  OpenCodeSubagentCallResult,
  OpenCodeSubagentWaitInput,
  OpenCodeSubagentWaitOptions,
  OpenCodeSubagentWaitResult,
  SubagentActivityMeta,
  SubagentActivityPhase,
  SubagentActivitySnapshot,
} from "../opencode/provider-types"
import { isAbsentSessionRead } from "./role-scope"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

const SUBAGENT_NO_TEXT_RESPONSE = "Subagent completed without a text response."
const FOREGROUND_SETTLE_MAX_RETRIES = 4
const FOREGROUND_SETTLE_RETRY_MS = 10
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

const formatRunningActivitySummary = (
  childSessionID: string,
  meta: SubagentActivityMeta,
): string => {
  const toolsSuffix = meta.activeTools.length > 0 ? ` [${meta.activeTools.join(", ")}]` : ""
  return (
    `Subagent ${childSessionID} is still actively working ` +
    `(phase: ${meta.phase}${toolsSuffix}; steps: ${meta.stepCount}; elapsed: ${meta.elapsedSeconds}s; ` +
    `last activity: ${meta.lastActivitySecondsAgo}s ago). ` +
    `NOT timed out or interrupted. Call opencode_subagent_wait with sessionID "${childSessionID}" to continue waiting for completion.`
  )
}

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
  readonly hasOpenReasoning: boolean
  readonly hasOpenAssistant: boolean
  readonly hasRunningCompaction: boolean
  readonly hasActiveRetry: boolean
  readonly maxTailActivityMs: number | undefined
  readonly startedAt: number
  readonly lastActivityMs: number
}

const scanAssistantParts = (
  content: readonly unknown[],
  activeTools: string[],
  timestamps: Array<number | undefined>,
  tailTimestamps: Array<number | undefined>,
): boolean => {
  let hasOpenReasoning = false
  for (const part of content) {
    if (!isRecord(part)) continue
    const partTime = isRecord(part.time) ? part.time : undefined
    const created = parseTimestampMs(partTime?.created)
    const ran = parseTimestampMs(partTime?.ran)
    const completed = parseTimestampMs(partTime?.completed)
    timestamps.push(created, ran, completed)
    tailTimestamps.push(created, ran, completed)
    if (part.type === "tool") {
      const state = isRecord(part.state) ? part.state : undefined
      const toolStatus = typeof state?.status === "string" ? state.status : undefined
      const running = toolStatus === "running" || toolStatus === "pending" || (toolStatus === undefined && partTime !== undefined && partTime.completed === undefined)
      if (running && typeof part.name === "string" && part.name.trim().length > 0 && !activeTools.includes(part.name)) {
        activeTools.push(part.name)
      }
    } else if (part.type === "reasoning" && partTime !== undefined && partTime.completed === undefined) {
      hasOpenReasoning = true
    }
  }
  return hasOpenReasoning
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

  let stepCount = 0
  let activeTools: string[] = []
  let hasOpenReasoning = false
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
      stepCount = 0
      activeTools = []
      hasOpenReasoning = false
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
    stepCount += 1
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
    if (Array.isArray(entry.content) && scanAssistantParts(entry.content, activeTools, timestamps, tailTimestamps)) {
      hasOpenReasoning = true
    }
  }

  return {
    lastUserIdx,
    firstTurnTime,
    rowBusyMs,
    rowIdleMs,
    hasPriorIdleBeforeLastUser,
    latestIdle,
    latestIdleMs,
    stepCount,
    activeTools,
    hasOpenReasoning,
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
  const { stepCount, activeTools, hasOpenReasoning, hasOpenAssistant, hasRunningCompaction, hasActiveRetry, startedAt, lastActivityMs } = scan
  const elapsedSeconds = Math.max(0, Math.round((nowMs - startedAt) / 1_000))
  const lastActivitySecondsAgo = Math.max(0, Math.round((nowMs - lastActivityMs) / 1_000))
  const settledOutcome = resolveEffectiveSettledOutcome(row, scan)

  if (settledOutcome === "interrupted" || settledOutcome === "failed" || settledOutcome === "succeeded") {
    const formatted = formatSettledOutcome(childSessionID, settledOutcome, row, contextInfos)
    return {
      sessionID: childSessionID,
      status: formatted.status,
      active: false,
      phase: "idle",
      elapsedSeconds,
      lastActivitySecondsAgo,
      stepCount,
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
    elapsedSeconds,
    lastActivitySecondsAgo,
    stepCount,
    activeTools,
  }
  return {
    sessionID: childSessionID,
    status: "running",
    ...meta,
    output: formatRunningActivitySummary(childSessionID, meta),
  }
}

export const inspectSubagentActivity = async (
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

export const snapshotToCallResult = (snapshot: SubagentActivitySnapshot): OpenCodeSubagentCallResult => {
  if (snapshot.status === "running") {
    return {
      sessionID: snapshot.sessionID,
      status: "running",
      output: snapshot.output,
      activity: {
        active: snapshot.active,
        phase: snapshot.phase,
        elapsedSeconds: snapshot.elapsedSeconds,
        lastActivitySecondsAgo: snapshot.lastActivitySecondsAgo,
        stepCount: snapshot.stepCount,
        activeTools: snapshot.activeTools,
      },
    }
  }
  return {
    sessionID: snapshot.sessionID,
    status: snapshot.status === "completed" ? "completed" : "error",
    output: snapshot.output,
  }
}

type WaitRaceOutcome<T> =
  | { readonly kind: "settled"; readonly value: T }
  | { readonly kind: "cancelled" }
  | { readonly kind: "detached" }
  | { readonly kind: "slice-elapsed" }

export const raceWithControls = <T>(
  work: Promise<T>,
  controls: {
    readonly cancelSignal?: AbortSignal
    readonly detachSignal?: AbortSignal
    readonly sliceMs?: number
  },
): Promise<WaitRaceOutcome<T>> => {
  const { cancelSignal, detachSignal, sliceMs } = controls
  if (cancelSignal?.aborted) return Promise.resolve({ kind: "cancelled" })
  if (detachSignal?.aborted) return Promise.resolve({ kind: "detached" })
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
      detachSignal?.removeEventListener("abort", onDetach)
    }
    const finish = (outcome: WaitRaceOutcome<T>): void => {
      if (done) return
      done = true
      cleanup()
      resolve(outcome)
    }
    const onCancel = (): void => finish({ kind: "cancelled" })
    const onDetach = (): void => finish({ kind: "detached" })

    cancelSignal?.addEventListener("abort", onCancel, { once: true })
    detachSignal?.addEventListener("abort", onDetach, { once: true })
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
        if (detachSignal?.aborted) {
          resolve({ kind: "detached" })
          return
        }
        reject(error)
      },
    )
  })
}

const wireDetachedChildCancel = (
  ctx: PluginContext,
  childSessionID: string,
  cancelSignal: AbortSignal,
  settledPromise: Promise<unknown>,
  onDetachedPending?: (pending: Promise<void>) => void,
): void => {
  const onCancel = (): void => {
    if (typeof ctx.session.interrupt === "function") {
      void ctx.session.interrupt({ sessionID: childSessionID }).catch(() => {})
    }
  }
  if (cancelSignal.aborted) {
    onCancel()
    return
  }
  cancelSignal.addEventListener("abort", onCancel, { once: true })
  const tracked = settledPromise
    .then(() => {}, () => {})
    .finally(() => {
      cancelSignal.removeEventListener("abort", onCancel)
    })
  onDetachedPending?.(tracked)
}

const waitDelayWithControls = (
  ms: number,
  cancelSignal: AbortSignal,
  detachSignal?: AbortSignal,
): Promise<"elapsed" | "cancelled" | "detached"> => {
  if (cancelSignal.aborted) return Promise.resolve("cancelled")
  if (detachSignal?.aborted) return Promise.resolve("detached")
  return new Promise((resolve) => {
    let done = false
    const finish = (status: "elapsed" | "cancelled" | "detached"): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      cancelSignal.removeEventListener("abort", onCancel)
      detachSignal?.removeEventListener("abort", onDetach)
      resolve(status)
    }
    const onCancel = (): void => finish("cancelled")
    const onDetach = (): void => finish("detached")
    const timer = setTimeout(() => finish("elapsed"), ms)
    timer.unref?.()
    cancelSignal.addEventListener("abort", onCancel, { once: true })
    detachSignal?.addEventListener("abort", onDetach, { once: true })
  })
}

export const awaitForegroundChild = async (
  ctx: PluginContext,
  childSessionID: string,
  cancelSignal: AbortSignal,
  options?: OpenCodeSubagentWaitOptions,
): Promise<OpenCodeSubagentCallResult> => {
  if (typeof ctx.session.wait !== "function") {
    throw new Error(`OpenCode host cannot await foreground subagent ${childSessionID}: session.wait is unavailable`)
  }
  const detachSignal = options?.detachSignal
  const sliceMs = options?.waitSliceMs
  const deadline = sliceMs !== undefined && Number.isFinite(sliceMs) && sliceMs > 0 ? Date.now() + sliceMs : undefined
  const remainingSliceMs = (): number | undefined =>
    deadline === undefined ? undefined : Math.max(0, deadline - Date.now())

  const cancelResult = async (): Promise<OpenCodeSubagentCallResult> => {
    if (typeof ctx.session.interrupt === "function") {
      await ctx.session.interrupt({ sessionID: childSessionID }).catch(() => {})
    }
    return { sessionID: childSessionID, status: "error", output: `Subagent cancelled (sessionID: ${childSessionID})` }
  }

  let activeWaitPromise: Promise<void> | undefined
  let activeWaitSettled = true
  const waitOnce = (): Promise<WaitRaceOutcome<void>> => {
    activeWaitSettled = false
    const pending = ctx.session.wait({ sessionID: childSessionID }, { signal: cancelSignal })
    activeWaitPromise = pending
    void pending.then(
      () => { if (activeWaitPromise === pending) activeWaitSettled = true },
      () => { if (activeWaitPromise === pending) activeWaitSettled = true },
    )
    return raceWithControls(pending, {
      cancelSignal,
      ...(detachSignal === undefined ? {} : { detachSignal }),
      ...(deadline === undefined ? {} : { sliceMs: remainingSliceMs() }),
    })
  }

  const handOffRunning = async (): Promise<OpenCodeSubagentCallResult> => {
    const trackedWait =
      activeWaitPromise !== undefined && !activeWaitSettled
        ? activeWaitPromise
        : ctx.session.wait({ sessionID: childSessionID }, { signal: cancelSignal })
    void trackedWait.catch(() => {})
    wireDetachedChildCancel(ctx, childSessionID, cancelSignal, trackedWait, options?.onDetachedPending)
    const snapshot = await inspectSubagentActivity(ctx, childSessionID)
    return snapshotToCallResult(snapshot)
  }

  const firstWait = await waitOnce()
  if (firstWait.kind === "cancelled") return cancelResult()
  if (firstWait.kind === "detached" || firstWait.kind === "slice-elapsed") return handOffRunning()

  const readEffectiveOutcome = (
    row: Record<string, unknown> | undefined,
    infos: readonly unknown[] | undefined,
  ): string | undefined => resolveEffectiveSettledOutcome(row, scanTurnActivity(row, infos, Date.now()))

  let [settledRow, contextInfos] = await Promise.all([
    readSessionRecordSafe(ctx, childSessionID, { allowError: true }),
    readSessionContextSafe(ctx, childSessionID),
  ])
  let outcome = readEffectiveOutcome(settledRow, contextInfos)
  for (
    let attempt = 0;
    attempt < FOREGROUND_SETTLE_MAX_RETRIES &&
    typeof ctx.session.get === "function" &&
    outcome === undefined &&
    !cancelSignal.aborted &&
    !detachSignal?.aborted;
    attempt += 1
  ) {
    const delayOutcome = await waitDelayWithControls(FOREGROUND_SETTLE_RETRY_MS, cancelSignal, detachSignal)
    if (delayOutcome === "cancelled") return cancelResult()
    if (delayOutcome === "detached") return handOffRunning()
    if (settledRow === undefined || settledRow.status === "running" || typeof settledRow.outcome === "string") {
      const retryWait = await waitOnce()
      if (retryWait.kind === "cancelled") return cancelResult()
      if (retryWait.kind === "detached" || retryWait.kind === "slice-elapsed") return handOffRunning()
    }
    ;[settledRow, contextInfos] = await Promise.all([
      readSessionRecordSafe(ctx, childSessionID, { allowError: true }),
      readSessionContextSafe(ctx, childSessionID),
    ])
    outcome = readEffectiveOutcome(settledRow, contextInfos)
  }

  if (outcome === undefined && detachSignal?.aborted) return handOffRunning()
  if (outcome !== "succeeded" && cancelSignal.aborted) return cancelResult()
  if (outcome === "failed" || outcome === "interrupted") {
    const formatted = formatSettledOutcome(childSessionID, outcome, settledRow, contextInfos)
    return { sessionID: childSessionID, status: "error", output: formatted.output }
  }
  if (outcome !== "succeeded" && typeof ctx.session.get === "function") {
    return {
      sessionID: childSessionID,
      status: "error",
      output: `Subagent outcome unreadable after wait (sessionID: ${childSessionID})`,
    }
  }
  const settled = extractSettledTurnOutput(childSessionID, settledRow, contextInfos)
  return { sessionID: childSessionID, status: settled.status, output: settled.output }
}

export const waitSubagentsOnHost = async (
  ctx: PluginContext,
  input: OpenCodeSubagentWaitInput,
  waitOptions?: OpenCodeSubagentWaitOptions,
): Promise<OpenCodeSubagentWaitResult> => {
  const mode = input.mode ?? "any"
  const cancelSignal = waitOptions?.signal
  const detachSignal = waitOptions?.detachSignal

  for (const sessionID of input.sessionIDs) {
    const row = await readSessionRecordSafe(ctx, sessionID, { allowError: true })
    const parentID = typeof row?.parentID === "string" ? row.parentID : undefined
    if (parentID !== input.parentSessionID) {
      throw new Error(
        `Delegation refused (continuation-lineage-mismatch): child session "${sessionID}" is not a direct child of session "${input.parentSessionID}".`,
      )
    }
  }

  const summarize = (snaps: readonly SubagentActivitySnapshot[]): OpenCodeSubagentWaitResult => {
    const anyRunning = snaps.some((child) => child.status === "running")
    const anyFailed = snaps.some((child) => child.status === "error" || child.status === "interrupted")
    return { status: anyRunning ? "running" : anyFailed ? "error" : "completed", children: snaps }
  }

  const inspectAll = (): Promise<SubagentActivitySnapshot[]> =>
    Promise.all(input.sessionIDs.map((id) => inspectSubagentActivity(ctx, id)))

  if (input.cancel === true) {
    if (typeof ctx.session.interrupt === "function") {
      await Promise.all(input.sessionIDs.map((sessionID) => ctx.session.interrupt({ sessionID }).catch(() => {})))
    }
    if (typeof ctx.session.wait === "function") {
      const waitAbort = new AbortController()
      try {
        const settleAll = Promise.all(
          input.sessionIDs.map((sessionID) =>
            ctx.session.wait({ sessionID }, { signal: waitAbort.signal }).catch(() => {}),
          ),
        ).then(() => {})
        await raceWithControls(settleAll, {
          ...(cancelSignal === undefined ? {} : { cancelSignal }),
          ...(detachSignal === undefined ? {} : { detachSignal }),
          sliceMs: CANCEL_SETTLE_WAIT_MS,
        })
      } finally {
        waitAbort.abort()
      }
    }
    const children = (await inspectAll()).map((child) =>
      child.status === "running"
        ? {
            ...child,
            output: `Cancellation requested for subagent ${child.sessionID}; child is still winding down. Call opencode_subagent_wait with waitSeconds=0 to confirm interrupted settlement.`,
          }
        : child,
    )
    return summarize(children)
  }

  const isSatisfied = (snaps: readonly SubagentActivitySnapshot[]): boolean =>
    mode === "all"
      ? snaps.every((child) => child.status !== "running")
      : snaps.some((child) => child.status !== "running")

  let snapshots = await inspectAll()
  if (input.waitMs <= 0 || isSatisfied(snapshots) || typeof ctx.session.wait !== "function") {
    return summarize(snapshots)
  }

  const runningIds = snapshots.filter((child) => child.status === "running").map((child) => child.sessionID)
  const waitAbort = new AbortController()
  let outcome: WaitRaceOutcome<void>
  try {
    const waitPromises = runningIds.map((sessionID) =>
      ctx.session.wait({ sessionID }, { signal: waitAbort.signal }).catch(() => {}),
    )
    const batchWait = mode === "all" ? Promise.all(waitPromises).then(() => {}) : Promise.race(waitPromises)
    outcome = await raceWithControls(batchWait, {
      ...(cancelSignal === undefined ? {} : { cancelSignal }),
      ...(detachSignal === undefined ? {} : { detachSignal }),
      sliceMs: input.waitMs,
    })
  } finally {
    // Abort only the host wait fibers (never the child sessions) so slices and
    // mode='any' returns never leak Session.wait fibers on OpenCode.
    waitAbort.abort()
  }

  snapshots = await inspectAll()
  if (outcome.kind === "settled" && !isSatisfied(snapshots)) {
    for (
      let attempt = 0;
      attempt < FOREGROUND_SETTLE_MAX_RETRIES &&
      !isSatisfied(snapshots) &&
      !cancelSignal?.aborted &&
      !detachSignal?.aborted;
      attempt += 1
    ) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, FOREGROUND_SETTLE_RETRY_MS)
        timer.unref?.()
      })
      snapshots = await inspectAll()
    }
  }
  return summarize(snapshots)
}
