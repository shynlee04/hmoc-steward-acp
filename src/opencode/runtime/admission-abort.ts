import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart, LanguageModelV3StreamResult } from "@ai-sdk/provider"
import type { ConfigWriteContext } from "../../core/harness-session"
import { inspectBackgroundResultWake } from "../inputs/synthetic-classify"
import { readConsumedStamp } from "../native-inputs"
import { SteerSettlementAmbiguousError } from "../steer-admission"
import type { connectAdmissionEngine } from "./admission-engine"
import { BINDING_PREFIX, PENDING_SWITCH_PREFIX } from "./binding-format"
import type { RuntimeServingSession } from "./engine-session"
import { journal } from "./journal"
import { errorStream, finishedStream } from "./language-stream"
import { steerSettleDeadlineMs } from "./lifecycle"
import { cancelSessionMcpBridgeInFlight } from "./mcp-bridge-session"
import type { ProviderRuntime } from "./state"

const DEFAULT_ABORT_SETTLE_WAIT_MS = 5_000

const abortSettleWaitMs = (): number => {
  const raw = Number(process.env.HMOC_ABORT_SETTLE_WAIT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ABORT_SETTLE_WAIT_MS
}

interface TaintedForeignSession {
  readonly foreignSessionID: string
  readonly accountKey: string
}

interface PostAbortWakeState {
  readonly terminalSeq: number
  wakeClaimed: boolean
  claimedSignal?: AbortSignal
  claimedWakeId?: string
  claimedDigest?: string
  dedupedCount: number
}

interface RuntimeAbortState {
  readonly activeStreamCancels: Map<string, Set<() => Promise<void>>>
  readonly pendingInterrupts: Map<string, Promise<void>>
  readonly abortingSessions: Set<string>
  readonly interruptSeq: Map<string, number>
  readonly postAbortWakes: Map<string, PostAbortWakeState>
  readonly taintedForeignByChild: Map<string, TaintedForeignSession>
}

const runtimeAbortStates = new WeakMap<ProviderRuntime, RuntimeAbortState>()

const abortStateFor = (runtime: ProviderRuntime): RuntimeAbortState => {
  let state = runtimeAbortStates.get(runtime)
  if (state === undefined) {
    state = {
      activeStreamCancels: new Map(),
      pendingInterrupts: new Map(),
      abortingSessions: new Set(),
      interruptSeq: new Map(),
      postAbortWakes: new Map(),
      taintedForeignByChild: new Map(),
    }
    runtimeAbortStates.set(runtime, state)
  }
  return state
}

const silentNoopStream = (): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.close()
    },
  })

const nextInterruptSeq = (state: RuntimeAbortState, sessionID: string, explicitSeq?: number): number => {
  const previous = state.interruptSeq.get(sessionID) ?? 0
  const next =
    typeof explicitSeq === "number" && Number.isSafeInteger(explicitSeq) && explicitSeq > previous
      ? explicitSeq
      : previous + 1
  state.interruptSeq.set(sessionID, next)
  return next
}

const recordAbortEpoch = (state: RuntimeAbortState, sessionID: string, explicitSeq?: number): number => {
  const existing = state.postAbortWakes.get(sessionID)
  if (explicitSeq !== undefined && existing?.terminalSeq === explicitSeq) return existing.terminalSeq
  const seq = nextInterruptSeq(state, sessionID, explicitSeq)
  state.postAbortWakes.set(sessionID, { terminalSeq: seq, wakeClaimed: false, dedupedCount: 0 })
  return seq
}

const hasForeignTurn = (runtime: ProviderRuntime, sessionID: string, liveOnly: boolean): boolean => {
  for (const turn of runtime.activeForeignTurns.values()) {
    if (turn.nativeSessionID === sessionID && (!liveOnly || !turn.signal?.aborted)) return true
  }
  return false
}

const hasInterruptibleSessionState = (runtime: ProviderRuntime, state: RuntimeAbortState, sessionID: string): boolean =>
  runtime.inFlight.has(sessionID) ||
  runtime.settlingTurns.has(sessionID) ||
  runtime.admissionPreempters.has(sessionID) ||
  state.activeStreamCancels.has(sessionID) ||
  state.abortingSessions.has(sessionID) ||
  runtime.mcpBridges.has(sessionID) ||
  runtime.mcpBridges.has(`${PENDING_SWITCH_PREFIX}${sessionID}`) ||
  hasForeignTurn(runtime, sessionID, false)

const raceBoundedInterruptible = async (
  waiter: Promise<unknown> | undefined,
  ms: number,
  signal?: AbortSignal,
): Promise<void> => {
  if (signal?.aborted || ms <= 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const bounded = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    timer.unref?.()
    if (signal !== undefined) {
      onAbort = () => resolve()
      signal.addEventListener("abort", onAbort, { once: true })
    }
  })
  try {
    await (waiter !== undefined ? Promise.race([waiter.then(() => undefined, () => undefined), bounded]) : bounded)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort)
  }
}

export const registerActiveSessionStream = (
  runtime: ProviderRuntime,
  sessionID: string | undefined,
  cancel: () => Promise<void>,
): (() => void) => {
  if (sessionID === undefined) return () => {}
  const state = abortStateFor(runtime)
  let set = state.activeStreamCancels.get(sessionID)
  if (set === undefined) {
    set = new Set()
    state.activeStreamCancels.set(sessionID, set)
  }
  set.add(cancel)
  return () => {
    const current = state.activeStreamCancels.get(sessionID)
    if (current === undefined) return
    current.delete(cancel)
    if (current.size === 0) state.activeStreamCancels.delete(sessionID)
  }
}

export const noteTurnAborted = (runtime: ProviderRuntime, sessionID: string): void => {
  const state = abortStateFor(runtime)
  state.abortingSessions.add(sessionID)
  const existing = state.postAbortWakes.get(sessionID)
  if (existing === undefined || existing.wakeClaimed) {
    recordAbortEpoch(state, sessionID)
  }
}

export const clearClaimedPostAbortWake = (
  runtime: ProviderRuntime,
  sessionID: string,
  signal: AbortSignal,
): void => {
  const state = runtimeAbortStates.get(runtime)
  const entry = state?.postAbortWakes.get(sessionID)
  if (entry !== undefined && entry.wakeClaimed && entry.claimedSignal === signal) {
    state!.postAbortWakes.delete(sessionID)
  }
}

export const preemptAdmission = async (
  runtime: ProviderRuntime,
  childSessionID: string,
  deadlineMs: number,
  options?: { readonly emitCancelFinish?: boolean },
): Promise<boolean> => {
  const fn = runtime.admissionPreempters.get(childSessionID)
  if (fn === undefined) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = await Promise.race([
    fn(options).then(() => false, () => false),
    new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), deadlineMs)
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  if (expired && runtime.inFlight.get(childSessionID)?.phase === "admission") {
    const err = new SteerSettlementAmbiguousError(childSessionID, deadlineMs)
    await fn({ forceTimeoutError: err }).catch(() => {})
    throw err
  }
  return true
}

export const interruptSession = async (
  runtime: ProviderRuntime,
  sessionID: string,
  terminalSeq?: number,
): Promise<void> => {
  const state = abortStateFor(runtime)
  if (!hasInterruptibleSessionState(runtime, state, sessionID)) return
  const seq = recordAbortEpoch(state, sessionID, terminalSeq)
  state.abortingSessions.add(sessionID)

  const work = (async () => {
    cancelSessionMcpBridgeInFlight(runtime, sessionID, sessionID)
    const tasks: Promise<unknown>[] = []
    const preempter = runtime.admissionPreempters.get(sessionID)
    if (preempter !== undefined) {
      tasks.push(preempter().catch(() => {}))
    }
    const streamCancels = state.activeStreamCancels.get(sessionID)
    if (streamCancels !== undefined) {
      for (const cancel of [...streamCancels]) {
        tasks.push(cancel().catch(() => {}))
      }
    }
    for (const [accountKey, foreignSessionID, turn] of runtime.activeForeignTurns.scopedEntries()) {
      if (turn.nativeSessionID !== sessionID) continue
      runtime.permissionRouter.abortParentSubagents(foreignSessionID, accountKey, true)
      if (turn.cancelTurn !== undefined) {
        tasks.push(Promise.resolve(turn.cancelTurn(undefined)).catch(() => {}))
      }
    }
    const settle = runtime.settlingTurns.get(sessionID)
    if (settle !== undefined) {
      tasks.push(raceBoundedInterruptible(settle, abortSettleWaitMs()))
    }
    if (tasks.length > 0) {
      await Promise.all(tasks)
    }
    journal(runtime, { event: "session-interrupted", session: sessionID, terminalSeq: seq })
  })()

  state.pendingInterrupts.set(sessionID, work)
  try {
    await work
  } finally {
    if (state.pendingInterrupts.get(sessionID) === work) {
      state.pendingInterrupts.delete(sessionID)
    }
    if (!runtime.inFlight.has(sessionID) && !runtime.settlingTurns.has(sessionID)) {
      state.abortingSessions.delete(sessionID)
    }
  }
}

export const admitInFlightOrDedupe = async (
  runtime: ProviderRuntime,
  input: {
    readonly childSessionID: string
    readonly requestKind: string
    readonly claim: string
    readonly call: LanguageModelV3CallOptions
    readonly rawStamp: unknown
    readonly signal: AbortSignal
    readonly releaseRequestClaim: () => void
    readonly claimAdmission: () => string
    readonly stampedInputIds?: ReadonlySet<string>
  },
): Promise<
  | { readonly kind: "proceed"; readonly admissionTurnId: string }
  | { readonly kind: "stopped"; readonly result: LanguageModelV3StreamResult }
> => {
  const { childSessionID, requestKind, claim, call, rawStamp, signal, releaseRequestClaim, claimAdmission, stampedInputIds } = input
  const state = abortStateFor(runtime)
  const stampRead = readConsumedStamp(rawStamp)
  if (runtime.options.consumePendingSteer !== undefined && !runtime.inFlight.has(childSessionID)) {
    const deliveredIds =
      stampedInputIds ??
      new Set<string>(
        stampRead.kind === "ok"
          ? [
              ...stampRead.stamp.rows.map((r) => r.id),
              ...(Array.isArray(stampRead.stamp.folded) ? stampRead.stamp.folded.map((r) => r.id) : []),
              ...(Array.isArray(stampRead.stamp.history) ? stampRead.stamp.history.map((r) => r.id) : []),
            ]
          : [],
      )
    if (runtime.options.consumePendingSteer(childSessionID, deliveredIds)) {
      releaseRequestClaim()
      journal(runtime, { event: "pre-admission-steer-cancelled", session: childSessionID })
      return { kind: "stopped", result: { stream: finishedStream("cancelled", undefined, "error") } }
    }
  }
  const { isWake: wake, wakeId } = inspectBackgroundResultWake(
    call.prompt,
    stampRead.kind === "ok" ? stampRead.stamp : undefined,
  )
  const shouldDedupeWake = (entry: PostAbortWakeState, waitedForAbortSettle: boolean): boolean =>
    entry.wakeClaimed &&
    (waitedForAbortSettle ||
      (wakeId !== undefined && wakeId === entry.claimedWakeId) ||
      claim === entry.claimedDigest)
  const maybeDedupeWake = (
    waitedForAbortSettle: boolean,
  ): { readonly kind: "stopped"; readonly result: LanguageModelV3StreamResult } | undefined => {
    if (!wake) return undefined
    const entry = state.postAbortWakes.get(childSessionID)
    if (entry === undefined || !shouldDedupeWake(entry, waitedForAbortSettle)) return undefined
    entry.dedupedCount += 1
    journal(runtime, {
      event: "post-abort-wake-deduped",
      session: childSessionID,
      terminalSeq: entry.terminalSeq,
      dedupedCount: entry.dedupedCount,
    })
    releaseRequestClaim()
    return { kind: "stopped", result: { stream: silentNoopStream() } }
  }
  const abortIfCancelled = (): void => {
    if (!signal.aborted) return
    releaseRequestClaim()
    throw signal.reason ?? new Error("native delegation cancelled")
  }
  const initialDedupe = maybeDedupeWake(false)
  if (initialDedupe !== undefined) return initialDedupe

  let flying = runtime.inFlight.get(childSessionID)
  if (flying !== undefined && (runtime.steeringChildren.has(childSessionID) || runtime.steerQueues.has(childSessionID))) {
    const deadline = Date.now() + steerSettleDeadlineMs()
    while (flying !== undefined && (runtime.steeringChildren.has(childSessionID) || runtime.steerQueues.has(childSessionID))) {
      const remaining = deadline - Date.now()
      if (remaining <= 0 || signal.aborted) break
      const waiter = runtime.settlingTurns.get(childSessionID) ?? runtime.steerQueues.get(childSessionID)
      await raceBoundedInterruptible(waiter, Math.min(10, remaining), signal)
      flying = runtime.inFlight.get(childSessionID)
    }
  }

  const shouldWaitForAbortSettle = (current: typeof flying): boolean => {
    if (current === undefined) return false
    if (current.phase === "executing") {
      return (
        current.signal.aborted ||
        state.abortingSessions.has(childSessionID) ||
        (runtime.settlingTurns.has(childSessionID) && !hasForeignTurn(runtime, childSessionID, true))
      )
    }
    return current.phase === "admission" && state.pendingInterrupts.has(childSessionID)
  }

  let waitedForAbortSettle = false
  if (shouldWaitForAbortSettle(flying)) {
    waitedForAbortSettle = true
    const deadline = Date.now() + abortSettleWaitMs()
    while (shouldWaitForAbortSettle(flying)) {
      const remaining = deadline - Date.now()
      if (remaining <= 0 || signal.aborted) break
      const waiter = runtime.settlingTurns.get(childSessionID) ?? state.pendingInterrupts.get(childSessionID)
      await raceBoundedInterruptible(waiter, Math.min(25, remaining), signal)
      flying = runtime.inFlight.get(childSessionID)
    }
  }

  abortIfCancelled()
  const postSettleDedupe = maybeDedupeWake(waitedForAbortSettle)
  if (postSettleDedupe !== undefined) return postSettleDedupe

  // ADR-21B: a genuinely new <background-result> wake arriving after Turn 1 settled
  // while Turn 2 (wakeClaimed) executes waits in a single-deadline bounded loop rather
  // than being silently swallowed into silentNoopStream(). Keep the loop inline so
  // zero awaits separate observing `flying === undefined` from `claimAdmission()`.
  let waitedForDistinctWake = false
  if (
    wake &&
    !waitedForAbortSettle &&
    state.postAbortWakes.get(childSessionID)?.wakeClaimed === true &&
    flying !== undefined &&
    flying.phase !== "compaction"
  ) {
    waitedForDistinctWake = true
    const deadline = Date.now() + abortSettleWaitMs()
    while (flying !== undefined && flying.phase !== "compaction") {
      const remaining = deadline - Date.now()
      if (remaining <= 0 || signal.aborted) break
      await raceBoundedInterruptible(runtime.settlingTurns.get(childSessionID), Math.min(25, remaining), signal)
      flying = runtime.inFlight.get(childSessionID)
    }
  }

  abortIfCancelled()
  const latestDedupe = maybeDedupeWake(waitedForAbortSettle)
  if (latestDedupe !== undefined) return latestDedupe
  const latestPostAbort = state.postAbortWakes.get(childSessionID)

  flying = runtime.inFlight.get(childSessionID)
  if (flying !== undefined) {
    runtime.steeringChildren.delete(childSessionID)
    const actor = runtime.admittedKeys.get(childSessionID)?.startsWith(BINDING_PREFIX) ? "child" : "session"
    const stopError = (message: string) => {
      releaseRequestClaim()
      return { kind: "stopped" as const, result: { stream: errorStream(new Error(message)) } }
    }
    if (flying.phase === "admission") {
      return stopError(`native delegation: ${actor} ${childSessionID} has an admission in progress — attempted work is not yet executing; wait for it to settle or cancel the ${actor} before continuing`)
    }
    if (flying.phase === "compaction") {
      return stopError(`native delegation: ${actor} ${childSessionID} has a foreign compaction in flight — wait for it to finish before continuing`)
    }
    if (flying.digest === claim) {
      releaseRequestClaim()
      journal(runtime, { event: "refused", reason: "duplicate", session: childSessionID, kind: requestKind })
      return {
        kind: "stopped",
        result: { stream: finishedStream("duplicate", { [runtime.options.profile.provider]: { droppedRequest: "duplicate" } }) },
      }
    }
    return stopError(`native delegation: ${actor} ${childSessionID} has a foreign turn in flight — wait for it to finish or cancel the ${actor} before continuing`)
  }

  // Zero awaits between verifying `runtime.inFlight.get(childSessionID) === undefined`
  // and atomically claiming `runtime.inFlight` + `postAbort.wakeClaimed`.
  runtime.steeringChildren.delete(childSessionID)
  state.abortingSessions.delete(childSessionID)
  if (waitedForDistinctWake) {
    journal(runtime, {
      event: "post-abort-distinct-wake-admitted",
      session: childSessionID,
      ...(wakeId === undefined ? {} : { wakeId }),
    })
  }
  if (wake && latestPostAbort !== undefined) {
    latestPostAbort.wakeClaimed = true
    latestPostAbort.claimedSignal = signal
    latestPostAbort.claimedWakeId = wakeId
    latestPostAbort.claimedDigest = claim
  } else if (!wake) {
    state.postAbortWakes.delete(childSessionID)
  }
  const admissionTurnId = claimAdmission()
  return { kind: "proceed", admissionTurnId }
}

export const withSignalAwareServingSession = (
  serving: Awaited<ReturnType<typeof connectAdmissionEngine>>,
  signal: AbortSignal,
): Awaited<ReturnType<typeof connectAdmissionEngine>> => {
  const base = serving.session
  const session: RuntimeServingSession = {
    get alive() { return base.alive },
    get provenance() { return base.provenance },
    get capabilities() { return base.capabilities },
    newSession: (hostSessionId, cwd, sessionInput) => base.newSession(hostSessionId, cwd, { ...sessionInput, signal }),
    resumeSession: (hostSessionId, sessionId, cwd, sessionInput) => base.resumeSession(hostSessionId, sessionId, cwd, { ...sessionInput, signal }),
    setConfigOption: (hostSessionId, request, context) => {
      const next: ConfigWriteContext & { readonly signal: AbortSignal } = {
        route: context?.route ?? "option",
        ...(context?.observe === undefined ? {} : { observe: context.observe }),
        signal,
      }
      return base.setConfigOption(hostSessionId, request, next)
    },
    prompt: (hostSessionId, sessionId, content, promptSignal) => base.prompt(hostSessionId, sessionId, content, promptSignal ?? signal),
    cancelSession: (hostSessionId, sessionId) => base.cancelSession(hostSessionId, sessionId),
    close: () => base.close(),
  }
  return {
    session,
    get harnessOwnedPolicy() { return serving.harnessOwnedPolicy },
    get accountId() { return serving.accountId },
    get slot() { return serving.slot },
  }
}

export const markForeignSessionTainted = (
  runtime: ProviderRuntime,
  input: { readonly childSessionID: string; readonly foreignSessionID: string; readonly accountKey: string },
): void => {
  abortStateFor(runtime).taintedForeignByChild.set(input.childSessionID, { foreignSessionID: input.foreignSessionID, accountKey: input.accountKey })
}

export const isForeignSessionTainted = (runtime: ProviderRuntime, childSessionID: string, foreignSessionID: string): boolean =>
  runtimeAbortStates.get(runtime)?.taintedForeignByChild.get(childSessionID)?.foreignSessionID === foreignSessionID

export const clearTaintedForeignSession = (runtime: ProviderRuntime, childSessionID: string, foreignSessionID: string): void => {
  const map = runtimeAbortStates.get(runtime)?.taintedForeignByChild
  if (map?.get(childSessionID)?.foreignSessionID === foreignSessionID) map.delete(childSessionID)
}

export const clearSessionAbortState = (runtime: ProviderRuntime, sessionID: string): void => {
  const state = runtimeAbortStates.get(runtime)
  if (state === undefined) return
  state.activeStreamCancels.delete(sessionID)
  state.pendingInterrupts.delete(sessionID)
  state.abortingSessions.delete(sessionID)
  state.interruptSeq.delete(sessionID)
  state.postAbortWakes.delete(sessionID)
  state.taintedForeignByChild.delete(sessionID)
}

export const clearRuntimeAbortState = (runtime: ProviderRuntime): void => { runtimeAbortStates.delete(runtime) }
