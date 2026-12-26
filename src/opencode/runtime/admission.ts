import { bindingRecord, bindingText, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { TurnAuthorityRevokedError } from "../../core/turn-authority"
import { readAuthState, resolveActiveAuthAccountId } from "../harness-auth-state"
import { NATIVE_CONSUMED_KEY, consumedClaimDigest, readConsumedStamp } from "../native-inputs"
import { decodeNativeSelectionStamp, NATIVE_SELECTION_KEY } from "../selection-provenance"
import { admitInFlightOrDedupe, clearClaimedPostAbortWake, registerActiveSessionStream, withSignalAwareServingSession } from "./admission-abort"
import { allocateAdmissionAuthority, registerSignalAuthority, type TurnAuthorityHandle } from "./admission-authority"
import { attachForeignReplayStream, hasIndependentDeliverable, recoverBinding, verifyConsumedInputs } from "./admission-binding"
import { bindAdmissionTrajectory } from "./admission-continuation"
import { type AdmissionBindingCursor, connectAdmissionEngine } from "./admission-engine"
import { planAdmissionDelivery, prepareAdmissionSeed } from "./admission-inputs"
import { admitPermissionScope } from "./admission-policy"
import { deliverAdmissionTurn, extractStampedInputIds } from "./admission-send"
import { planTrajectorySwitch } from "./admission-switch"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import { abortSettleWaitMs, raceBoundedInterruptible, sessionCancelSettleMs } from "./cancel-deadline"
import { presentForeignError, recycleIdleDriverEngine } from "./engine-auth"
import { TrajectoryAdmissionRefusal } from "./engine-policy"
import { type RetryInvocation, retryInvocation } from "./engine-retry"
import { tryAttachAbortedForeignReplay } from "./foreign-subagent-continuation"
import { evictForeignBinding } from "./foreign-subagents"
import { readNativeCheckpoint } from "./inspection"
import { accountKeyOf, mapHas } from "./runtime-account-maps"
import { journal } from "./journal"
import { emptyUsage, finishedStream, errorStream, refusalStream, interruptible } from "./language-stream"
import { settleIdle } from "./lifecycle"
import {
  cancelSessionMcpBridgeInFlight,
  finalizeSessionParkedHostToolsPreview,
  resolveSessionParkedHostToolsPreview,
} from "./mcp-bridge-session"
import { headerValue, SESSION_ID_HEADER, NATIVE_DELEGATION_FORK_HEADER, NATIVE_DELEGATION_KIND_HEADER, NATIVE_DELEGATION_MODEL_HEADER, NATIVE_CLAIM_REQUEST_KEY, promptDigest } from "./request-markers"
import { normalizeSteerSelection } from "./session-ownership"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamResult, LanguageModelV3StreamPart } from "@ai-sdk/provider"

const admitStream = async (
  runtime: ProviderRuntime,
  call: LanguageModelV3CallOptions,
  retry: RetryInvocation,
  signal: AbortSignal,
  markReplayStream: () => void,
  markAttachedToParkedFlight: () => void,
  markParkedResumePending: (pending: boolean) => void,
  onParkedPreviewAborted: (error: Error) => void,
  onPresentingError?: (active: boolean) => void,
  onAdmissionClaimed?: (authority: TurnAuthorityHandle) => void,
  onAccountResolved?: (accountId: string | undefined) => void,
): Promise<LanguageModelV3StreamResult> => {
  // Per-request identity only (d0-verdict judgment 4): require both session id
  // and `primary` kind; stateless/auxiliary calls never bind or advance turns.
  const childSessionID = headerValue(call.headers, SESSION_ID_HEADER)
  const requestKind = headerValue(call.headers, NATIVE_DELEGATION_KIND_HEADER)
  const forkParentSessionID = headerValue(call.headers, NATIVE_DELEGATION_FORK_HEADER)
  const providerOption = bindingRecord(call.providerOptions?.[runtime.options.profile.provider])
  const rawStamp = providerOption?.[NATIVE_CONSUMED_KEY]
  const selectionRead = decodeNativeSelectionStamp(providerOption?.[NATIVE_SELECTION_KEY])
  const requestModel = headerValue(call.headers, NATIVE_DELEGATION_MODEL_HEADER)
  // Context-only callers can lack pre-resolution evidence. Complete receipts
  // must still agree with the host's model.request marker.
  const selectionInvalid = selectionRead.kind === "invalid"
    || (selectionRead.kind === "ok"
      && (selectionRead.stamp.harness !== runtime.options.profile.id
        || selectionRead.stamp.provider !== runtime.options.profile.provider
        || selectionRead.stamp.sessionID !== childSessionID
        || selectionRead.stamp.kind !== "primary"
        || (requestModel !== undefined
          && selectionRead.stamp.requested !== null
          && `${runtime.options.profile.provider}/${requestModel}` !== selectionRead.stamp.resolved)))
  const selectionStamp = selectionRead.kind === "ok" && !selectionInvalid ? selectionRead.stamp : undefined
  const requestTag = bindingText(providerOption?.[NATIVE_CLAIM_REQUEST_KEY])
  let requestClaimReleased = false
  const releaseRequestClaim = (): void => {
    if (requestClaimReleased) return
    requestClaimReleased = true
    if (childSessionID !== undefined) runtime.options.releaseClaim?.(childSessionID, requestTag)
  }
  if (childSessionID === undefined) {
    journal(runtime, { event: "refused", reason: "stateless", session: null, kind: requestKind ?? null })
    return { stream: finishedStream("stateless") }
  }
  if (requestKind !== "primary") {
    releaseRequestClaim()
    // ND-36: a kind:"compaction" request reaching the driver means the hook withheld
    // its result; fence loudly instead of answering with an empty auxiliary stream.
    if (requestKind === "compaction") {
      if (runtime.parkedFlights.isActiveFor(childSessionID)) {
        runtime.parkedFlights.beginCancel(childSessionID, "compacted", sessionCancelSettleMs())
        cancelSessionMcpBridgeInFlight(runtime, `${PENDING_SWITCH_PREFIX}${childSessionID}`, childSessionID)
        for (const turn of runtime.activeForeignTurns.values()) {
          if (turn.nativeSessionID === childSessionID) {
            await Promise.resolve(turn.cancelTurn?.(undefined)).catch(() => {})
          }
        }
        const settle = runtime.settlingTurns.get(childSessionID)
        if (settle !== undefined) {
          await raceBoundedInterruptible(settle, abortSettleWaitMs())
        }
      }
      const checkpoint = await readNativeCheckpoint(runtime, childSessionID)
      const fence = checkpoint.kind === "corrupt"
        ? `corrupt or ambiguous binding${checkpoint.key === undefined ? "" : ` at ${checkpoint.key}`}`
        : checkpoint.kind === "unbound"
          ? "unbound session — degenerate window or durable context unavailable (see plugin log)"
          : "durable context unavailable or folded-input envelope withheld (see plugin log)"
      journal(runtime, { event: "refused", reason: "compaction-fence", session: childSessionID, kind: requestKind })
      return { stream: errorStream(new Error(`native delegation: compaction for ${childSessionID} reached the driver with no supplied result — ${fence}`)) }
    }
    journal(runtime, { event: "refused", reason: "auxiliary", session: childSessionID, kind: requestKind ?? null })
    return { stream: finishedStream("auxiliary") }
  }

  if (selectionInvalid) {
    releaseRequestClaim()
    journal(runtime, { event: "refused", reason: "selection-invalid", session: childSessionID, kind: requestKind })
    return { stream: errorStream(new Error(`native delegation: invalid selection receipt for ${childSessionID}`)) }
  }

  // Step 2+ short-circuit: resume or reject an active/cancelling/tainted ParkedFlight
  // before admitInFlightOrDedupe, allocateAdmissionAuthority, or openRuntimeSessionMcpBridge.
  const incomingStep = runtime.parkedFlights.inspectIncomingStep(childSessionID, call.prompt)
  if (incomingStep.kind === "reject") {
    releaseRequestClaim()
    journal(runtime, {
      event: "parked-flight-step-rejected",
      session: childSessionID,
      reason: incomingStep.reason,
    })
    return { stream: errorStream(incomingStep.error ?? new Error(incomingStep.message)) }
  }
  if (incomingStep.kind === "resume") {
    releaseRequestClaim()
    markParkedResumePending(true)
    try {
      const stepStamp = readConsumedStamp(rawStamp)
      const erroredToolCallIds =
        stepStamp.kind === "ok" &&
        stepStamp.stamp.erroredToolCallIds !== undefined &&
        stepStamp.stamp.erroredToolCallIds.length > 0
          ? new Set(stepStamp.stamp.erroredToolCallIds)
          : undefined
      // STD-03 + STD-03-reg + SPEC-04: inspect -> reserve -> pure async preview (no cache write)
      // -> revalidate -> commit cache -> enforce live call.tools snapshot -> mutate bridge & resume.
      const reservedBridge = runtime.mcpBridges.get(incomingStep.identity.hostSessionId)
      const preview = await (async () => {
        try {
          return await interruptible(
            resolveSessionParkedHostToolsPreview(runtime, { childSessionID, call }),
            signal,
          )
        } catch (error) {
          if (signal.aborted) return undefined
          incomingStep.releaseReservation()
          throw error
        }
      })()
      if (signal.aborted || preview === undefined) {
        const ownedBeforeRelease = incomingStep.isReservationValid()
        incomingStep.releaseReservation()
        if (ownedBeforeRelease) {
          runtime.parkedFlights.beginCancel(childSessionID, "cancelled", sessionCancelSettleMs())
          const settle = runtime.settlingTurns.get(childSessionID)
          if (settle !== undefined) {
            await raceBoundedInterruptible(settle, abortSettleWaitMs())
          }
        }
        const abortError =
          signal.reason instanceof Error
            ? signal.reason
            : new Error(`native delegation: Step 2 aborted during tool refresh for ${childSessionID}`)
        onParkedPreviewAborted(abortError)
        return { stream: errorStream(abortError) }
      }
      if (!incomingStep.isReservationValid()) {
        incomingStep.releaseReservation()
        journal(runtime, {
          event: "parked-flight-step-rejected",
          session: childSessionID,
          reason: "stale-reservation",
        })
        return {
          stream: errorStream(
            new Error(`native delegation: parked flight reservation for ${childSessionID} is no longer active`),
          ),
        }
      }
      const finalizedTools = finalizeSessionParkedHostToolsPreview(runtime, preview)
      // SPEC-04: treat omitted Step-2 `call.tools` (`undefined`) as empty even when `parkedHostTools` is configured.
      const liveCallToolNames = new Set<string>()
      for (const tool of call.tools ?? []) {
        if (tool.type === "function") liveCallToolNames.add(tool.name)
      }
      const liveEligible = finalizedTools.filter((tool) => liveCallToolNames.has(tool.name))
      const currentBridge = runtime.mcpBridges.get(incomingStep.identity.hostSessionId)
      if (currentBridge !== undefined && currentBridge === reservedBridge) {
        currentBridge.setParkedTools?.(liveEligible)
      }
      const eligibleToolNames = new Set(liveEligible.map((tool) => tool.name))
      const resumedStream = incomingStep.resume({
        call,
        stepSignal: signal,
        ...(erroredToolCallIds === undefined ? {} : { erroredToolCallIds }),
        eligibleToolNames,
      })
      markAttachedToParkedFlight()
      return { stream: resumedStream }
    } finally {
      markParkedResumePending(false)
    }
  }

  const digest = promptDigest(call.prompt)
  const claim = consumedClaimDigest(call.prompt, rawStamp)
  const initialStampedInputIds = extractStampedInputIds(readConsumedStamp(rawStamp))

  let claimedAuthority: TurnAuthorityHandle | undefined
  let gate: Awaited<ReturnType<typeof admitInFlightOrDedupe>>
  try {
    gate = await admitInFlightOrDedupe(runtime, {
      childSessionID,
      requestKind,
      claim,
      call,
      rawStamp,
      signal,
      releaseRequestClaim,
      stampedInputIds: initialStampedInputIds,
      claimAdmission: () => {
        const turnId = `turn_${childSessionID}_${++runtime.activeTurnSeq}`
        const attemptId = `att_${turnId}`
        const authority = allocateAdmissionAuthority(runtime.ownershipRegistry, childSessionID, turnId, attemptId)
        registerSignalAuthority(signal, authority)
        claimedAuthority = authority
        const initialSelection = normalizeSteerSelection(selectionStamp?.resolved ?? requestModel, runtime.options.profile.provider)
        runtime.inFlight.set(childSessionID, {
          phase: "admission", digest: claim, signal, turnId, generation: authority.key.generation, attemptId,
          ...(initialStampedInputIds.size === 0 ? {} : { inputIds: initialStampedInputIds }),
        })
        runtime.ownershipRegistry.beginTurn({
          sessionID: childSessionID, harness: runtime.options.profile.id, turnId, generation: authority.key.generation,
          transportRef: requestModel ?? "", modeAgent: "", startedAt: Date.now(),
          ...(initialSelection === undefined ? {} : { selection: initialSelection }),
          ...(initialStampedInputIds.size === 0 ? {} : { consumedInputIds: initialStampedInputIds }),
        })
        onAdmissionClaimed?.(authority)
        return turnId
      },
    })
  } catch (error) {
    const replay = await tryAttachAbortedForeignReplay(runtime, {
      childSessionID, rawStamp, claim, signal, releaseRequestClaim, markReplayStream,
      resolveParent: false, attachStream: attachForeignReplayStream, hasIndependent: hasIndependentDeliverable,
    })
    if (replay !== undefined) return replay
    throw error
  }
  if (gate.kind === "stopped") return gate.result
  const admissionTurnId = gate.admissionTurnId
  const authority = claimedAuthority!
  const release = (): void => {
    authority.revoke("cancelled")
    const current = runtime.inFlight.get(childSessionID)
    if (current?.signal === signal && (current.generation === undefined || current.generation === authority.key.generation)) {
      runtime.inFlight.delete(childSessionID)
      runtime.admissionAccountIds.delete(childSessionID)
      runtime.ownershipRegistry.endTurn(childSessionID, runtime.options.profile.id, admissionTurnId)
    }
    clearClaimedPostAbortWake(runtime, childSessionID, signal)
    releaseRequestClaim()
  }
  let parentSessionID: string | undefined
  let resolvedAccountId: string | undefined
  let activeSwitchCandidate: { readonly foreignSessionID: string; readonly targetKey: string; readonly accountId?: string } | undefined
  const rollbackSwitchCandidate = (): void => {
    if (activeSwitchCandidate === undefined) return
    evictForeignBinding(runtime, activeSwitchCandidate.foreignSessionID, childSessionID, activeSwitchCandidate.accountId, true)
    runtime.enginePool.unbindHost(activeSwitchCandidate.targetKey, activeSwitchCandidate.foreignSessionID, accountKeyOf(activeSwitchCandidate.accountId))
  }
  runtime.activeAdmissionCalls.set(childSessionID, call)
  try {
    const request = { call, childSessionID, signal, retry, release, releaseRequestClaim, markReplayStream, rawStamp, requestTag, digest, claim, selectionStamp, authority }
    const recordedAuth = await interruptible(readAuthState(runtime.options.storage, runtime.options.profile.id).catch(() => undefined), signal)
    authority.require("after-auth-read")
    const activeAuthAccountId = resolveActiveAuthAccountId(recordedAuth)
    const recovered = await recoverBinding(runtime, { ...request, activeAuthAccountId })
    if (recovered.kind === "stopped") return recovered.result
    authority.require("after-recover-binding")
    if (recovered.parentage.kind === "child") parentSessionID = recovered.parentage.parentID
    const recoveredOwned = recovered.bound !== undefined && isOwnedTrajectoryBinding(recovered.bound) ? recovered.bound : undefined
    if (recovered.bound !== undefined && mapHas(runtime.compactionLocks, recovered.bound.foreignSessionID, recoveredOwned?.accountId, recoveredOwned !== undefined)) {
      release()
      journal(runtime, { event: "refused", reason: "compaction-in-flight", session: childSessionID, foreignSession: recovered.bound.foreignSessionID })
      const actor = recovered.parentage.kind === "root" ? "session" : "child"
      return { stream: errorStream(new Error(`native delegation: ${actor} ${childSessionID} has a foreign compaction in flight — wait for it to finish before continuing`)) }
    }
    const consumed = await verifyConsumedInputs(runtime, { ...request, ...recovered })
    if (consumed.kind === "stopped") return consumed.result
    authority.require("after-verify-inputs")
    if (recordedAuth !== undefined && recordedAuth.authEpoch > runtime.knownAuthEpoch) {
      runtime.knownAuthEpoch = recordedAuth.authEpoch
      runtime.enginePool.markAllStaleForAuthEpoch(runtime.knownAuthEpoch)
    }
    resolvedAccountId = activeAuthAccountId
    runtime.admissionAccountIds.set(childSessionID, activeAuthAccountId)
    onAccountResolved?.(activeAuthAccountId)
    const selected = await planTrajectorySwitch(runtime, { ...request, ...recovered, ...consumed, activeAuthAccountId })
    if (selected.kind === "stopped") return selected.result
    authority.require("after-plan-switch")
    const binding = { ...recovered, ...consumed, ...selected, recordedAuth, activeAuthAccountId }
    const delivery = await planAdmissionDelivery(runtime, { ...request, ...binding })
    if (delivery.kind === "stopped") return delivery.result
    authority.require("after-plan-delivery")
    const permission =
      recovered.prePermission !== undefined && binding.bound === recovered.bound && binding.switchCause === undefined
        ? (runtime.actingAgents.set(childSessionID, recovered.prePermission.roleAgent), recovered.prePermission)
        : await admitPermissionScope(runtime, { ...request, ...binding })
    if (permission.kind === "stopped") return permission.result
    authority.require("after-admit-permission")
    resolvedAccountId = permission.requestedAccountId
    runtime.admissionAccountIds.set(childSessionID, permission.requestedAccountId)
    onAccountResolved?.(permission.requestedAccountId)
    const prepared = await prepareAdmissionSeed(runtime, {
      ...request, ...binding, ...delivery,
      ...(delivery.freshTrajectory && runtime.options.profile.dialect.sessionSystemPromptMeta === undefined ? { deferSeedBudget: true } : {}),
      ...(delivery.plan.bridgeCalls === undefined ? {} : { preservedBridgeCalls: delivery.plan.bridgeCalls }),
    })
    if (prepared.kind === "stopped") return prepared.result
    authority.require("after-prepare-seed")
    const cursor: AdmissionBindingCursor = { prior: binding.bound }
    const flightAbort = new AbortController()
    const serving = withSignalAwareServingSession(await connectAdmissionEngine(runtime, { ...request, ...binding, ...delivery, ...permission, cursor }), signal, flightAbort.signal)
    authority.require("after-connect-engine")
    const forkParentForMint = forkParentSessionID === undefined || binding.bound !== undefined || binding.foreignResume ? undefined : forkParentSessionID
    const trajectory = await bindAdmissionTrajectory(runtime, {
      ...request, ...binding, ...delivery, ...permission, ...prepared, cursor, serving,
      ...(forkParentForMint === undefined ? {} : { forkParentSessionID: forkParentForMint }),
      isSwitch: binding.bound !== undefined && binding.switchCause !== undefined,
      targetKey: binding.bound !== undefined && binding.switchCause !== undefined ? binding.pendingSwitchKey : binding.key,
    })
    if (trajectory.kind === "stopped") return trajectory.result
    authority.require("after-bind-trajectory")
    if (trajectory.isSwitch) {
      activeSwitchCandidate = { foreignSessionID: trajectory.foreignSessionID, targetKey: trajectory.targetKey, accountId: trajectory.sent.accountId }
    }
    const delivered = await deliverAdmissionTurn(runtime, {
      ...request, ...binding, ...delivery, ...permission, ...prepared, ...trajectory, cursor, serving,
      ownershipTurnId: admissionTurnId,
      flightAbort,
      stepSignal: signal,
      toolChoiceNone: call.toolChoice?.type === "none",
      freshTrajectory:
        delivery.freshTrajectory || trajectory.isSwitch || Reflect.get(trajectory, "freshTrajectory") === true ||
        (binding.bound !== undefined && trajectory.sent.foreignSessionID !== binding.bound.foreignSessionID),
    })
    markAttachedToParkedFlight()
    return delivered
  } catch (error) {
    rollbackSwitchCandidate()
    release()
    if (error instanceof TurnAuthorityRevokedError) return { stream: errorStream(error) }
    const replay = await tryAttachAbortedForeignReplay(runtime, {
      childSessionID, ...(parentSessionID === undefined ? {} : { resolvedParentID: parentSessionID }),
      rawStamp, claim, signal, releaseRequestClaim, markReplayStream,
      resolveParent: true, attachStream: attachForeignReplayStream, hasIndependent: hasIndependentDeliverable,
    })
    if (replay !== undefined) return replay
    onPresentingError?.(true)
    try {
      const presented = await presentForeignError(runtime, error, resolvedAccountId)
      return { stream: error instanceof TrajectoryAdmissionRefusal ? refusalStream(presented) : errorStream(presented) }
    } finally {
      onPresentingError?.(false)
    }
  } finally {
    if (runtime.activeAdmissionCalls.get(childSessionID) === call) {
      runtime.activeAdmissionCalls.delete(childSessionID)
    }
  }
}

type AdmissionOutcome =
  | { readonly kind: "reader"; readonly reader: ReadableStreamDefaultReader<LanguageModelV3StreamPart> }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "closed" }

export const doStream = async (runtime: ProviderRuntime, call: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> => {
  if (runtime.closeStarted) return { stream: errorStream(new Error("native delegation owner is closing")) }
  const abort = new AbortController()
  const effectiveSignal = call.abortSignal === undefined ? abort.signal : AbortSignal.any([call.abortSignal, abort.signal])
  const childSessionID = headerValue(call.headers, SESSION_ID_HEADER)
  const retry = retryInvocation(runtime, childSessionID ?? "stateless", effectiveSignal)
  let reader: ReadableStreamDefaultReader<LanguageModelV3StreamPart> | undefined
  let live = true
  let isReplayStream = false
  let attachedToParkedFlight = false
  let parkedResumePending = false
  let parkedPreviewAbortError: Error | undefined
  let outerCancelled = false
  let cleanedUp = false
  let admitOutcome: AdmissionOutcome | undefined
  let presentingError = false
  let innerPresenting = false
  let controllerRef: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
  let admissionPromise: Promise<AdmissionOutcome> | undefined
  let cancellation: Promise<void> | undefined
  let finalizePromise: Promise<void> | undefined
  let activeAuthority: TurnAuthorityHandle | undefined
  let preemptEntry:
    | ((options?: { readonly emitCancelFinish?: boolean; readonly forceTimeoutError?: Error }) => Promise<void>)
    | undefined
  let emitCancelFinishOnClose = false
  let unregisterSessionStream: (() => void) | undefined
  let requestAccountId: string | undefined
  const clearPreemptEntry = (): void => {
    if (childSessionID !== undefined && preemptEntry !== undefined && runtime.admissionPreempters.get(childSessionID) === preemptEntry) {
      runtime.admissionPreempters.delete(childSessionID)
    }
  }
  const closeOuter = (): void => {
    if (!live) return
    live = false
    if (emitCancelFinishOnClose && !call.abortSignal?.aborted && controllerRef !== undefined) {
      emitCancelFinishOnClose = false
      try { controllerRef.enqueue({ type: "finish", finishReason: { unified: "error", raw: "cancelled" }, usage: emptyUsage() }) } catch {}
    }
    try { controllerRef?.close() } catch {}
  }
  const detachOuter = (): void => {
    cleanedUp = true
    clearPreemptEntry()
    unregisterSessionStream?.()
    unregisterSessionStream = undefined
    runtime.activeStreams.delete(cancel)
    runtime.activeReplayStreams.delete(cancel)
    call.abortSignal?.removeEventListener("abort", externalAbort)
  }
  const finalize = (): Promise<void> => finalizePromise ??= (async () => {
    detachOuter()
    await recycleIdleDriverEngine(runtime)
    closeOuter()
    settleIdle(runtime)
  })()
  const handedOffToParked = (): boolean =>
    attachedToParkedFlight &&
    childSessionID !== undefined &&
    runtime.parkedFlights.isActiveFor(childSessionID) &&
    !runtime.parkedFlights.isStepSignalActive(childSessionID, effectiveSignal)
  const signalAbortDrainable = async (reason?: unknown): Promise<void> => {
    if (handedOffToParked()) return
    activeAuthority?.revoke("cancelled")
    if (!abort.signal.aborted) abort.abort(reason ?? new Error("native delegation cancelled"))
    // S8: when an inner turn stream is attached (or executing in the microtask
    // before `reader` attaches) and the outer reader is open, let `pull()` drain
    // flushed tool-result + terminal parts instead of cancelling `outcome.reader`.
    const executing =
      childSessionID !== undefined &&
      runtime.inFlight.get(childSessionID)?.phase === "executing" &&
      (runtime.inFlight.get(childSessionID)?.signal === effectiveSignal ||
        runtime.parkedFlights.isStepSignalActive(childSessionID, effectiveSignal))
    if ((reader !== undefined || executing || parkedResumePending) && !isReplayStream && !outerCancelled && live && !runtime.closeStarted) return
    await cancel()
  }
  const cancel = (): Promise<void> => cancellation ??= (async () => {
    if (handedOffToParked()) {
      await finalize()
      return
    }
    activeAuthority?.revoke("cancelled")
    if (!abort.signal.aborted) abort.abort(new Error("native delegation cancelled"))
    if (reader !== undefined) {
      await reader.cancel().catch(() => {})
      await finalize()
      return
    }
    if (
      (childSessionID !== undefined && runtime.inFlight.get(childSessionID)?.phase === "executing") ||
      parkedResumePending ||
      innerPresenting ||
      presentingError ||
      admitOutcome !== undefined
    ) {
      const outcome = await admissionPromise
      if (outcome?.kind === "reader") await outcome.reader.cancel().catch(() => {})
      await finalize()
      return
    }
    closeOuter()
  })()
  const externalAbort = (): void => { void signalAbortDrainable(call.abortSignal?.reason).catch(() => {}) }
  if (call.abortSignal?.aborted) abort.abort(call.abortSignal.reason)
  else call.abortSignal?.addEventListener("abort", externalAbort, { once: true })
  return {
    stream: new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controllerRef = controller
        controller.enqueue({ type: "stream-start", warnings: [] })
        runtime.activeStreams.add(cancel)
        unregisterSessionStream = registerActiveSessionStream(runtime, childSessionID, () => signalAbortDrainable())
        const markReplayStream = (): void => {
          isReplayStream = true
          runtime.activeReplayStreams.add(cancel)
        }
        const registerPreempter = (authority: TurnAuthorityHandle): void => {
          activeAuthority = authority
          if (childSessionID === undefined) return
          preemptEntry = async (options) => {
            if (options?.forceTimeoutError !== undefined) {
              emitCancelFinishOnClose = false
              authority.revoke("timed_out")
              if (!abort.signal.aborted) abort.abort(options.forceTimeoutError)
              detachOuter()
              const activeClaim = runtime.inFlight.get(childSessionID)
              if (activeClaim?.signal === effectiveSignal && activeClaim.generation === authority.key.generation) {
                if (activeClaim.turnId !== undefined) {
                  runtime.ownershipRegistry.endTurn(childSessionID, runtime.options.profile.id, activeClaim.turnId)
                }
                runtime.inFlight.delete(childSessionID)
                runtime.admissionAccountIds.delete(childSessionID)
              }
              clearClaimedPostAbortWake(runtime, childSessionID, effectiveSignal)
              if (live && controllerRef !== undefined) {
                live = false
                try { controllerRef.enqueue({ type: "error", error: options.forceTimeoutError }) } catch {}
                try { controllerRef.close() } catch {}
              }
              settleIdle(runtime)
              return
            }
            authority.revoke("cancelled")
            if (options?.emitCancelFinish === true) {
              for (const turn of runtime.activeForeignTurns.values()) {
                if (turn.nativeSessionID === childSessionID) {
                  await turn.cancelTurn?.("steer")
                  return
                }
              }
              emitCancelFinishOnClose = true
            }
            if (!abort.signal.aborted) abort.abort(new Error("native delegation preempted during admission"))
            const outcome = await admissionPromise
            if (outcome?.kind === "reader") await outcome.reader.cancel().catch(() => {})
            await finalize()
          }
          runtime.admissionPreempters.set(childSessionID, preemptEntry)
        }
        admissionPromise = (async (): Promise<AdmissionOutcome> => {
          try {
            const admitted = await admitStream(
              runtime, call, retry, effectiveSignal, markReplayStream,
              () => { attachedToParkedFlight = true },
              (pending) => { parkedResumePending = pending },
              (abortError) => { parkedPreviewAbortError = abortError },
              (active) => { innerPresenting = active },
              registerPreempter,
              (accountId) => { requestAccountId = accountId },
            )
            const nextReader = admitted.stream.getReader()
            reader = nextReader
            if (outerCancelled || !live) {
              await nextReader.cancel().catch(() => {})
              await finalize()
              admitOutcome = { kind: "closed" }
              return admitOutcome
            }
            if (parkedPreviewAbortError !== undefined) {
              await nextReader.cancel().catch(() => {})
              presentingError = true
              try {
                const presented = await presentForeignError(runtime, parkedPreviewAbortError, requestAccountId)
                if (live && !outerCancelled && controllerRef !== undefined) {
                  try { controllerRef.enqueue({ type: "error", error: presented }) } catch {}
                }
              } finally {
                presentingError = false
              }
              await finalize()
              admitOutcome = { kind: "closed" }
              return admitOutcome
            }
            clearPreemptEntry()
            admitOutcome = { kind: "reader", reader: nextReader }
            return admitOutcome
          } catch (error) {
            if (!outerCancelled && !effectiveSignal.aborted && live) {
              presentingError = true
              try {
                const presented = await presentForeignError(runtime, error, requestAccountId)
                if (!outerCancelled && !effectiveSignal.aborted && live) {
                  admitOutcome = { kind: "error", error: presented }
                  return admitOutcome
                }
              } catch (presentError) {
                await finalize()
                admitOutcome = { kind: "closed" }
                throw presentError
              } finally {
                presentingError = false
              }
            }
            await finalize()
            admitOutcome = { kind: "closed" }
            return admitOutcome
          }
        })()
      },
      pull: async (controller) => {
        const outcome = await admissionPromise
        if (cleanedUp || outerCancelled || !live || outcome === undefined) return
        switch (outcome.kind) {
          case "error":
            if (live && !outerCancelled) controller.enqueue({ type: "error", error: outcome.error })
            await finalize()
            return
          case "closed":
            await finalize()
            return
          case "reader": {
            const activeReader = outcome.reader
            try {
              for (;;) {
                if (outerCancelled || !live) {
                  await activeReader.cancel().catch(() => {})
                  await finalize()
                  return
                }
                const { done, value } = await activeReader.read()
                if (done || outerCancelled || !live) {
                  if (!done) await activeReader.cancel().catch(() => {})
                  await finalize()
                  return
                }
                if (value.type === "stream-start") continue
                const part = value.type === "error"
                  ? { ...value, error: await presentForeignError(runtime, value.error, requestAccountId) }
                  : value
                if (live && !outerCancelled) controller.enqueue(part)
                return
              }
            } catch (error) {
              if (!outerCancelled && live) {
                controller.enqueue({ type: "error", error: await presentForeignError(runtime, error, requestAccountId) })
              }
              await finalize()
            }
          }
        }
      },
      cancel: async () => {
        outerCancelled = true
        live = false
        await cancel()
      },
    }),
  }
}
