import type { LanguageModelV3Prompt, LanguageModelV3StreamPart, LanguageModelV3StreamResult } from "@ai-sdk/provider"
import { isForeignObservedChildBinding } from "../../core/native-binding"
import type { NativeSessionParentage } from "../../core/permission-policy"
import { readConsumedStamp } from "../native-inputs"
import { sameForeignSubagentBinding } from "../native-subagent-children"
import type { ForeignObservedChildBinding } from "../provider-types"
import { persistBinding } from "./binding-storage"
import { journal } from "./journal"
import { interruptible, stoppedError, stoppedIdle } from "./language-stream"
import { settleIdle } from "./lifecycle"
import type { ProviderRuntime } from "./state"

const ABORTED_REPLAY_PARENTAGE_TIMEOUT_MS = 100

const hasActiveSharedOwner = (runtime: ProviderRuntime, childSessionID: string): boolean => {
  const state = runtime.ownershipRegistry.activeStateOf(childSessionID)
  return state?.activeTurn !== undefined || (state?.foreignExecuted.size ?? 0) > 0
}

const resolveParentageBounded = async (
  lookup: (sessionID: string) => Promise<NativeSessionParentage>,
  childSessionID: string,
  timeoutMs: number,
): Promise<NativeSessionParentage | undefined> => {
  let promise: Promise<NativeSessionParentage>
  try {
    promise = Promise.resolve(lookup(childSessionID))
  } catch {
    return undefined
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface ForeignAdmitInput {
  readonly stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly release: () => void
  readonly releaseRequestClaim: () => void
  readonly markReplayStream: () => void
  readonly signal: AbortSignal
  readonly claim: string
  readonly childSessionID: string
  readonly bound: ForeignObservedChildBinding
  readonly sub: ForeignObservedChildBinding["foreignSubagent"]
  readonly key: string
  readonly prompt?: LanguageModelV3Prompt
}

export const attachForeignReplayStream = (
  runtime: ProviderRuntime,
  registered: NonNullable<ReturnType<ProviderRuntime["foreignReplayChannels"]["get"]>>,
  params: {
    readonly childSessionID: string
    readonly parentSessionID?: string
    readonly claim: string
    readonly signal: AbortSignal
    readonly releaseRequestClaim: () => void
    readonly markReplayStream: () => void
    readonly skipTurnLease?: boolean
  },
): ReadableStream<LanguageModelV3StreamPart> => {
  const { childSessionID, parentSessionID, claim, signal, releaseRequestClaim, markReplayStream, skipTurnLease } = params
  const replayTurnId = `replay_${registered.toolCallId}`
  if (skipTurnLease !== true) {
    runtime.inFlight.set(childSessionID, { phase: "executing", digest: claim, signal })
    runtime.ownershipRegistry.beginTurn({
      sessionID: childSessionID,
      harness: runtime.options.profile.id,
      turnId: replayTurnId,
      transportRef: "",
      modeAgent: "subagent",
      startedAt: Date.now(),
    })
  }
  runtime.ownershipRegistry.setForeignExecuted(childSessionID, childSessionID, true)
  if (parentSessionID !== undefined && !registered.isBackground()) {
    runtime.ownershipRegistry.setForeignExecuted(parentSessionID, childSessionID, true)
  }
  const clearOwnership = (): void => {
    if (skipTurnLease !== true) {
      runtime.ownershipRegistry.endTurn(childSessionID, runtime.options.profile.id, replayTurnId)
      if (runtime.inFlight.get(childSessionID)?.signal === signal) {
        runtime.inFlight.delete(childSessionID)
      }
    }
    runtime.ownershipRegistry.setForeignExecuted(childSessionID, childSessionID, false)
    if (parentSessionID !== undefined) {
      runtime.ownershipRegistry.setForeignExecuted(parentSessionID, childSessionID, false)
    }
  }
  releaseRequestClaim()
  runtime.foreignReplayChannels.markAttached(childSessionID)
  markReplayStream()
  journal(runtime, { event: "replayed", reason: "foreign-subagent", session: childSessionID, foreignSession: registered.foreignSessionID, toolCallId: registered.toolCallId })
  try {
    return registered.attach(signal, {
      onDrained: () => {
        clearOwnership()
        runtime.foreignReplayChannels.markDrained(childSessionID)
        settleIdle(runtime)
      },
    })
  } catch (error) {
    clearOwnership()
    throw error
  }
}

export const tryAttachAbortedForeignReplay = async (
  runtime: ProviderRuntime,
  params: {
    readonly childSessionID: string
    readonly resolvedParentID?: string
    readonly rawStamp: unknown
    readonly claim: string
    readonly signal: AbortSignal
    readonly releaseRequestClaim: () => void
    readonly markReplayStream: () => void
    readonly resolveParent: boolean
    readonly attachStream: typeof attachForeignReplayStream
    readonly hasIndependent: (
      stamp: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>["stamp"],
      promptId: string | undefined,
    ) => boolean
  },
): Promise<LanguageModelV3StreamResult | undefined> => {
  const {
    childSessionID,
    resolvedParentID,
    rawStamp,
    claim,
    signal,
    releaseRequestClaim,
    markReplayStream,
    resolveParent,
    attachStream,
    hasIndependent,
  } = params
  if (
    !signal.aborted ||
    runtime.closeStarted ||
    runtime.inFlight.has(childSessionID) ||
    runtime.settlingTurns.has(childSessionID) ||
    hasActiveSharedOwner(runtime, childSessionID)
  ) {
    return undefined
  }
  const registered = runtime.foreignReplayChannels.get(childSessionID)
  if (registered === undefined || registered.isDisposed() || registered.hasAttached()) return undefined
  const stampRead = readConsumedStamp(rawStamp)
  if (stampRead.kind !== "ok") return undefined
  const { stamp } = stampRead
  if (stamp.history === "invalid" || stamp.rows.some((row) => row.kind === "unknown")) return undefined
  const carriesPromptId =
    stamp.rows.some((row) => row.id === registered.promptId && row.kind !== "foreign-notice") ||
    (Array.isArray(stamp.folded) && stamp.folded.some((entry) => entry.id === registered.promptId))
  if (!carriesPromptId || hasIndependent(stamp, registered.promptId)) return undefined
  let parentID = resolvedParentID
  if (parentID === undefined && resolveParent && runtime.options.sessionParentage !== undefined) {
    const fallbackParentage = await resolveParentageBounded(
      runtime.options.sessionParentage,
      childSessionID,
      ABORTED_REPLAY_PARENTAGE_TIMEOUT_MS,
    )
    if (fallbackParentage?.kind === "child") parentID = fallbackParentage.parentID
  }
  // Recheck all ownership and channel state synchronously before reserving so a
  // stalled/racing lookup never disables the unattached timer or overwrites a peer.
  if (
    runtime.closeStarted ||
    runtime.inFlight.has(childSessionID) ||
    runtime.settlingTurns.has(childSessionID) ||
    hasActiveSharedOwner(runtime, childSessionID) ||
    runtime.foreignReplayChannels.get(childSessionID) !== registered ||
    registered.isDisposed() ||
    registered.hasAttached()
  ) {
    return undefined
  }
  if (!runtime.foreignReplayChannels.reserveAttach(childSessionID)) return undefined
  try {
    return {
      stream: attachStream(runtime, registered, {
        childSessionID,
        ...(parentID === undefined ? {} : { parentSessionID: parentID }),
        claim,
        signal,
        releaseRequestClaim,
        markReplayStream,
        skipTurnLease: true,
      }),
    }
  } catch (error) {
    if (runtime.foreignReplayChannels.get(childSessionID) === registered) {
      runtime.foreignReplayChannels.releaseAttachReservation(childSessionID)
    }
    throw error
  }
}

const markReplayPromptConsumed = (runtime: ProviderRuntime, key: string, suspected: ForeignObservedChildBinding, replayPromptId: string): Promise<void> =>
  persistBinding(runtime, key, (current) => {
    if (current.kind !== "ok" || !isForeignObservedChildBinding(current.binding) || !sameForeignSubagentBinding(suspected, current.binding)) return undefined
    const consumed = [...new Set([...(current.binding.consumedInputs ?? []), replayPromptId])]
    return consumed.length === (current.binding.consumedInputs?.length ?? 0) ? undefined : { ...current.binding, consumedInputs: consumed }
  })

const admitRegisteredReplay = async (
  runtime: ProviderRuntime,
  input: ForeignAdmitInput,
  registered: NonNullable<ReturnType<ProviderRuntime["foreignReplayChannels"]["get"]>>,
  hasIndependent: boolean,
) => {
  const { stampRead, release, releaseRequestClaim, markReplayStream, signal, claim, childSessionID, sub, key } = input
  let { bound } = input
  if (hasIndependent) {
    if (!registered.isSettled()) {
      release()
      journal(runtime, { event: "refused", reason: "foreign-subagent-running", session: childSessionID, foreignSession: bound.foreignSessionID, toolCallId: sub.toolCallId })
      return stoppedError(new Error(`native delegation: session ${childSessionID} is bound to a foreign-executed subagent call that is still running — independent native turns are refused until the foreign call settles (toolCallId ${sub.toolCallId})`))
    }
    const targetStatus: "idle" | "failed" = registered.terminalOutcome()?.kind === "completed" ? "idle" : "failed"
    if (sub.status === "running") {
      const suspected = bound
      let converged: ForeignObservedChildBinding | undefined
      const persisted = await persistBinding(runtime, key, (current) => {
        if (current.kind !== "ok" || !isForeignObservedChildBinding(current.binding) || !sameForeignSubagentBinding(suspected, current.binding)) return undefined
        if (current.binding.foreignSubagent.status !== "running") { converged = current.binding; return undefined }
        converged = { ...current.binding, foreignSubagent: { ...current.binding.foreignSubagent, status: targetStatus } }
        return converged
      }).then(() => converged !== undefined, () => false)
      if (!persisted || converged === undefined) {
        release()
        return stoppedError(new Error(`native delegation: foreign-executed subagent binding for ${childSessionID} could not persist settled status — paused with no foreign effects`))
      }
      bound = converged
    }
    runtime.foreignReplayChannels.unregister(childSessionID)
    return { kind: "ready" as const, stampRead, bound, foreignResume: true }
  }
  if (registered.hasAttached() || !runtime.foreignReplayChannels.reserveAttach(childSessionID)) {
    release(); return stoppedIdle(runtime, childSessionID, "foreign-executed-idle")
  }
  try {
    await interruptible(markReplayPromptConsumed(runtime, key, bound, registered.promptId), signal)
  } catch (error) {
    if (runtime.foreignReplayChannels.get(childSessionID) === registered) {
      runtime.foreignReplayChannels.releaseAttachReservation(childSessionID)
    }
    throw error
  }
  if (runtime.foreignReplayChannels.get(childSessionID) !== registered || registered.isDisposed()) {
    if (runtime.foreignReplayChannels.get(childSessionID) === registered) {
      runtime.foreignReplayChannels.releaseAttachReservation(childSessionID)
    }
    release(); return stoppedIdle(runtime, childSessionID, "foreign-executed-idle")
  }
  const stream = attachForeignReplayStream(runtime, registered, {
    childSessionID,
    parentSessionID: sub.parentSessionID,
    claim,
    signal,
    releaseRequestClaim,
    markReplayStream,
  })
  return { kind: "stopped" as const, result: { stream } }
}

export const admitForeignExecutedChild = async (
  runtime: ProviderRuntime,
  input: ForeignAdmitInput,
  hasIndependent: (stamp: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>["stamp"], promptId: string | undefined) => boolean,
) => {
  const { stampRead, release, childSessionID, sub, key } = input
  let { bound } = input
  const registered = runtime.foreignReplayChannels.get(childSessionID)
  const promptId = registered?.promptId ?? sub.replayPromptId
  const independent = hasIndependent(stampRead.stamp, promptId)
  if (registered !== undefined) return admitRegisteredReplay(runtime, input, registered, independent)
  if (bound.harness !== runtime.options.profile.id && sub.status === "running") {
    release()
    journal(runtime, { event: "refused", reason: "foreign-subagent-running", session: childSessionID, foreignSession: bound.foreignSessionID, toolCallId: sub.toolCallId })
    return stoppedError(new Error(`native delegation: session ${childSessionID} is bound to a foreign-executed subagent call on harness "${bound.harness}" that is still running — independent native turns are refused until the foreign call settles (toolCallId ${sub.toolCallId})`))
  }
  let strandedHealed = false
  if (bound.harness === runtime.options.profile.id && sub.status === "running") {
    const suspected = bound
    let healed: ForeignObservedChildBinding | undefined
    let alreadySettled: ForeignObservedChildBinding | undefined
    const persisted = await persistBinding(runtime, key, (current) => {
      if (current.kind !== "ok" || !isForeignObservedChildBinding(current.binding) || !sameForeignSubagentBinding(suspected, current.binding)) return undefined
      if (current.binding.foreignSubagent.status !== "running") { alreadySettled = current.binding; return undefined }
      if (runtime.foreignReplayChannels.has(childSessionID)) return undefined
      healed = { ...current.binding, foreignSubagent: { ...current.binding.foreignSubagent, status: "failed" } }
      return healed
    }).then(() => healed !== undefined, () => false)
    if (alreadySettled !== undefined) bound = alreadySettled
    else {
      journal(runtime, { event: "foreign-subagent-stranded", session: childSessionID, foreignSession: bound.foreignSessionID, toolCallId: sub.toolCallId, parentSession: sub.parentSessionID, persisted })
      if (persisted && healed !== undefined) { bound = healed; strandedHealed = true }
    }
  }
  if (!independent) {
    const stillRunning = bound.foreignSubagent?.status === "running"
    const promptConsumed = sub.replayPromptId === undefined || (bound.consumedInputs ?? []).includes(sub.replayPromptId)
    if (promptConsumed && !stillRunning && !strandedHealed) { release(); return stoppedIdle(runtime, childSessionID, "foreign-executed-idle") }
    if (stillRunning && sub.replayPromptId === undefined) {
      release(); return stoppedError(new Error(`native delegation: foreign-executed subagent binding for ${childSessionID} could not be healed from running — paused with no foreign effects`))
    }
    if (sub.replayPromptId !== undefined) await markReplayPromptConsumed(runtime, key, bound, sub.replayPromptId).catch(() => {})
    journal(runtime, { event: "foreign-subagent-stranded-replay-aborted", session: childSessionID, foreignSession: bound.foreignSessionID, toolCallId: sub.toolCallId })
    release()
    return stoppedError(new Error(`native delegation: foreign-executed subagent replay for ${childSessionID} was interrupted before completion — send a follow-up message to resume on a fresh foreign session`))
  }
  if (bound.foreignSubagent?.status === "running") {
    release(); return stoppedError(new Error(`native delegation: foreign-executed subagent binding for ${childSessionID} could not be healed from running — paused with no foreign effects`))
  }
  return { kind: "ready" as const, stampRead, bound, foreignResume: true }
}
