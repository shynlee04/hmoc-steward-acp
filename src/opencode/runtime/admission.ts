import { bindingRecord, bindingText, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { readAuthState, resolveActiveAuthAccountId } from "../harness-auth-state"
import { NATIVE_CONSUMED_KEY, consumedClaimDigest, readConsumedStamp } from "../native-inputs"
import { decodeNativeSelectionStamp, NATIVE_SELECTION_KEY } from "../selection-provenance"
import {
  attachForeignReplayStream,
  hasIndependentDeliverable,
  recoverBinding,
  verifyConsumedInputs,
} from "./admission-binding"
import { bindAdmissionTrajectory } from "./admission-continuation"
import { type AdmissionBindingCursor, connectAdmissionEngine } from "./admission-engine"
import { planAdmissionDelivery, prepareAdmissionSeed } from "./admission-inputs"
import { admitPermissionScope } from "./admission-policy"
import { deliverAdmissionTurn } from "./admission-send"
import { planTrajectorySwitch } from "./admission-switch"
import { presentForeignError, recycleIdleDriverEngine } from "./engine-auth"
import { TrajectoryAdmissionRefusal } from "./engine-policy"
import { type RetryInvocation, retryInvocation } from "./engine-retry"
import { evictForeignBinding } from "./foreign-subagents"
import { readNativeCheckpoint } from "./inspection"
import { accountKeyOf, mapHas } from "./runtime-account-maps"
import { journal } from "./journal"
import { finishedStream, errorStream, refusalStream, interruptible } from "./language-stream"
import { settleIdle, steerSettleDeadlineMs } from "./lifecycle"
import {
  headerValue,
  SESSION_ID_HEADER,
  NATIVE_DELEGATION_FORK_HEADER,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  NATIVE_CLAIM_REQUEST_KEY,
  promptDigest,
} from "./request-markers"
import { SteerSettlementAmbiguousError } from "../steer-admission"
import { normalizeSteerSelection } from "./session-ownership"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamResult, LanguageModelV3StreamPart } from "@ai-sdk/provider"

export const preemptAdmission = async (
  runtime: ProviderRuntime,
  childSessionID: string,
  deadlineMs: number,
): Promise<boolean> => {
  const fn = runtime.admissionPreempters.get(childSessionID)
  if (fn === undefined) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = await Promise.race([
    fn().then(() => false, () => false),
    new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), deadlineMs)
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  if (expired && runtime.inFlight.get(childSessionID)?.phase === "admission") {
    throw new SteerSettlementAmbiguousError(childSessionID, deadlineMs)
  }
  return true
}

const admitStream = async (
  runtime: ProviderRuntime,
  call: LanguageModelV3CallOptions,
  retry: RetryInvocation,
  signal: AbortSignal,
  markReplayStream: () => void,
  onPresentingError?: (active: boolean) => void,
  onAdmissionClaimed?: () => void,
  onAccountResolved?: (accountId: string | undefined) => void,
): Promise<LanguageModelV3StreamResult> => {
  // Per-request identity only (d0-verdict judgment 4): require both session id
  // and `primary` kind; stateless/auxiliary calls never bind or advance turns.
  const childSessionID = headerValue(call.headers, SESSION_ID_HEADER)
  const requestKind = headerValue(call.headers, NATIVE_DELEGATION_KIND_HEADER)
  const forkParentSessionID = headerValue(call.headers, NATIVE_DELEGATION_FORK_HEADER)
  // The consumed stamp AND the claim provenance tag travel on this
  // request's own providerOptions under this provider's key — never a
  // header, never a shared snapshot. The tag read hoists above the
  // refusal gates: every refused request releases only the claim row
  // carrying its own provenance (F1) — an auxiliary call's own hook
  // plant dies with it rather than fencing the next admission.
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
  const releaseRequestClaim = (): void => {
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

  const digest = promptDigest(call.prompt)
  // The in-flight claim covers prompt AND stamp so a genuinely new
  // `msg_*` id carrying identical text is not swallowed as a duplicate.
  const claim = consumedClaimDigest(call.prompt, rawStamp)

  let flying = runtime.inFlight.get(childSessionID)
  if (flying !== undefined && (runtime.steeringChildren.has(childSessionID) || runtime.steerQueues.has(childSessionID))) {
    const deadline = Date.now() + steerSettleDeadlineMs()
    while (flying !== undefined && (runtime.steeringChildren.has(childSessionID) || runtime.steerQueues.has(childSessionID))) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const steerQueue = runtime.steerQueues.get(childSessionID)
      const settling = runtime.settlingTurns.get(childSessionID)
      const waiter = settling ?? steerQueue
      if (waiter !== undefined) {
        await Promise.race([
          waiter.then(() => undefined, () => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, Math.min(10, remaining))),
        ])
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(10, remaining)))
      }
      flying = runtime.inFlight.get(childSessionID)
    }
  }
  if (flying !== undefined) {
    runtime.steeringChildren.delete(childSessionID)
    if (flying.phase === "admission") {
      releaseRequestClaim()
      return { stream: errorStream(new Error(`native delegation: child ${childSessionID} has an admission in progress — attempted work is not yet executing; wait for it to settle or cancel the child before continuing`)) }
    }
    if (flying.phase === "compaction") {
      releaseRequestClaim()
      return { stream: errorStream(new Error(`native delegation: child ${childSessionID} has a foreign compaction in flight — wait for it to finish before continuing`)) }
    }
    if (flying.digest === claim) {
      releaseRequestClaim()
      // ND-41: annotate duplicate drops in metadata and journal.
      journal(runtime, { event: "refused", reason: "duplicate", session: childSessionID, kind: requestKind ?? null })
      return { stream: finishedStream("duplicate", { [runtime.options.profile.provider]: { droppedRequest: "duplicate" } }) }
    }
    releaseRequestClaim()
    return { stream: errorStream(new Error(`native delegation: child ${childSessionID} has a foreign turn in flight — wait for it to finish or cancel the child before continuing`)) }
  }
  runtime.steeringChildren.delete(childSessionID)
  // Claim admission before the first await; run loop upgrades to executing at prompt delivery.
  const admissionTurnId = `turn_${childSessionID}_${++runtime.activeTurnSeq}`
  const initialSelection = normalizeSteerSelection(
    selectionStamp?.resolved ?? requestModel,
    runtime.options.profile.provider,
  )
  runtime.inFlight.set(childSessionID, { phase: "admission", digest: claim, signal, turnId: admissionTurnId })
  runtime.ownershipRegistry.beginTurn({
    sessionID: childSessionID,
    harness: runtime.options.profile.id,
    turnId: admissionTurnId,
    transportRef: requestModel ?? "",
    modeAgent: "",
    startedAt: Date.now(),
    ...(initialSelection === undefined ? {} : { selection: initialSelection }),
  })
  onAdmissionClaimed?.()
  // Queued rows stay visible through the whole admission window — the
  // delivered delta at the wire-send boundary names the rows this
  // admission serves by call identity, so the tool-level continuation
  // gate's backlog read sees siblings queued behind until then.
  const release = (): void => {
    if (runtime.inFlight.get(childSessionID)?.signal === signal) {
      runtime.inFlight.delete(childSessionID)
      runtime.admissionAccountIds.delete(childSessionID)
      runtime.ownershipRegistry.endTurn(childSessionID, runtime.options.profile.id, admissionTurnId)
    }
    releaseRequestClaim()
  }

  let parentSessionID: string | undefined
  let resolvedAccountId: string | undefined
  let activeSwitchCandidate: { readonly foreignSessionID: string; readonly targetKey: string; readonly accountId?: string } | undefined
  const rollbackSwitchCandidate = (): void => {
    if (activeSwitchCandidate !== undefined) {
      evictForeignBinding(runtime, activeSwitchCandidate.foreignSessionID, childSessionID, activeSwitchCandidate.accountId, true)
      runtime.enginePool.unbindHost(activeSwitchCandidate.targetKey, activeSwitchCandidate.foreignSessionID, accountKeyOf(activeSwitchCandidate.accountId))
    }
  }
  try {
    const request = { call, childSessionID, signal, retry, release, releaseRequestClaim, markReplayStream, rawStamp, requestTag, digest, claim, selectionStamp }
    // Resolve the active account before binding recovery so an interrupted
    // old-account binding can rotate (ADR-018C) instead of pausing forever
    // before the switch planner ever sees the new account. The auth-epoch
    // side effects stay at their original point below.
    const recordedAuth = await interruptible(readAuthState(runtime.options.storage, runtime.options.profile.id).catch(() => undefined), signal)
    const activeAuthAccountId = resolveActiveAuthAccountId(recordedAuth)
    const recovered = await recoverBinding(runtime, { ...request, activeAuthAccountId })
    if (recovered.kind === "stopped") return recovered.result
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
    if (recordedAuth !== undefined && recordedAuth.authEpoch > runtime.knownAuthEpoch) {
      runtime.knownAuthEpoch = recordedAuth.authEpoch
      runtime.enginePool.markAllStaleForAuthEpoch(runtime.knownAuthEpoch)
    }
    resolvedAccountId = activeAuthAccountId
    runtime.admissionAccountIds.set(childSessionID, activeAuthAccountId)
    onAccountResolved?.(activeAuthAccountId)
    const selected = await planTrajectorySwitch(runtime, { ...request, ...recovered, ...consumed, activeAuthAccountId })
    if (selected.kind === "stopped") return selected.result
    const binding = { ...recovered, ...consumed, ...selected, recordedAuth, activeAuthAccountId }
    const delivery = await planAdmissionDelivery(runtime, { ...request, ...binding })
    if (delivery.kind === "stopped") return delivery.result
    const permission =
      recovered.prePermission !== undefined &&
      binding.bound === recovered.bound &&
      binding.switchCause === undefined
        ? (() => {
            runtime.actingAgents.set(childSessionID, recovered.prePermission.roleAgent)
            return recovered.prePermission
          })()
        : await admitPermissionScope(runtime, { ...request, ...binding })
    if (permission.kind === "stopped") return permission.result
    resolvedAccountId = permission.requestedAccountId
    runtime.admissionAccountIds.set(childSessionID, permission.requestedAccountId)
    onAccountResolved?.(permission.requestedAccountId)
    const prepared = await prepareAdmissionSeed(runtime, {
      ...request, ...binding, ...delivery,
      ...(delivery.plan.bridgeCalls === undefined ? {} : { preservedBridgeCalls: delivery.plan.bridgeCalls }),
    })
    if (prepared.kind === "stopped") return prepared.result
    const cursor: AdmissionBindingCursor = { prior: binding.bound }
    const serving = await connectAdmissionEngine(runtime, { ...request, ...binding, ...delivery, ...permission, cursor })
    const trajectory = await bindAdmissionTrajectory(runtime, {
      ...request, ...binding, ...delivery, ...permission, ...prepared, cursor, serving,
      ...(forkParentSessionID === undefined ? {} : { forkParentSessionID }),
      isSwitch: binding.bound !== undefined && binding.switchCause !== undefined,
      targetKey: binding.bound !== undefined && binding.switchCause !== undefined ? binding.pendingSwitchKey : binding.key,
    })
    if (trajectory.kind === "stopped") return trajectory.result
    if (trajectory.isSwitch) {
      activeSwitchCandidate = { foreignSessionID: trajectory.foreignSessionID, targetKey: trajectory.targetKey, accountId: trajectory.sent.accountId }
    }
    return await deliverAdmissionTurn(runtime, {
      ...request, ...binding, ...delivery, ...permission, ...prepared, ...trajectory, cursor, serving,
      ownershipTurnId: admissionTurnId,
      freshTrajectory:
        delivery.freshTrajectory ||
        trajectory.isSwitch ||
        Reflect.get(trajectory, "freshTrajectory") === true ||
        (binding.bound !== undefined && trajectory.sent.foreignSessionID !== binding.bound.foreignSessionID),
    })
  } catch (error) {
    rollbackSwitchCandidate()
    if (signal.aborted) {
      const registered = runtime.foreignReplayChannels.get(childSessionID)
      const stampRead = registered === undefined ? undefined : readConsumedStamp(rawStamp)
      const isReplayWake =
        registered !== undefined &&
        stampRead?.kind === "ok" &&
        !hasIndependentDeliverable(stampRead.stamp, registered.promptId)
      if (isReplayWake && !registered.hasAttached()) {
        if (parentSessionID === undefined && runtime.options.sessionParentage !== undefined) {
          const fallbackParentage = await runtime.options.sessionParentage(childSessionID).catch(() => undefined)
          if (fallbackParentage?.kind === "child") parentSessionID = fallbackParentage.parentID
        }
        if (runtime.foreignReplayChannels.reserveAttach(childSessionID)) {
          return {
            stream: attachForeignReplayStream(runtime, registered, {
              childSessionID,
              ...(parentSessionID === undefined ? {} : { parentSessionID }),
              claim,
              signal,
              releaseRequestClaim,
              markReplayStream,
            }),
          }
        }
      }
    }
    release()
    onPresentingError?.(true)
    try {
      const presented = await presentForeignError(runtime, error, resolvedAccountId)
      return { stream: error instanceof TrajectoryAdmissionRefusal ? refusalStream(presented) : errorStream(presented) }
    } finally {
      onPresentingError?.(false)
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
  let cleanedUp = false
  let admitOutcome: AdmissionOutcome | undefined
  let presentingError = false
  let innerPresenting = false
  let controllerRef: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
  let admissionPromise: Promise<AdmissionOutcome> | undefined
  let cancellation: Promise<void> | undefined
  let finalizePromise: Promise<void> | undefined
  let preemptEntry: (() => Promise<void>) | undefined
  let requestAccountId: string | undefined
  const clearPreemptEntry = (): void => {
    if (childSessionID === undefined || preemptEntry === undefined) return
    if (runtime.admissionPreempters.get(childSessionID) === preemptEntry) {
      runtime.admissionPreempters.delete(childSessionID)
    }
  }
  const closeOuter = (): void => {
    if (!live) return
    live = false
    try { controllerRef?.close() } catch {}
  }
  const finalize = (): Promise<void> => finalizePromise ??= (async () => {
    cleanedUp = true
    clearPreemptEntry()
    runtime.activeStreams.delete(cancel)
    runtime.activeReplayStreams.delete(cancel)
    call.abortSignal?.removeEventListener("abort", externalAbort)
    await recycleIdleDriverEngine(runtime)
    closeOuter()
    settleIdle(runtime)
  })()
  const cancel = (): Promise<void> => cancellation ??= (async () => {
    abort.abort(new Error("native delegation cancelled"))
    if (reader !== undefined) {
      await reader.cancel().catch(() => {})
      await finalize()
      return
    }
    if (
      (childSessionID !== undefined && runtime.inFlight.get(childSessionID)?.phase === "executing") ||
      innerPresenting ||
      presentingError ||
      admitOutcome !== undefined
    ) {
      const outcome = await admissionPromise
      if (outcome?.kind === "reader") await outcome.reader.cancel().catch(() => {})
      await finalize()
      return
    }
    // Caller cancellation is separate from admission cleanup. A dispatched
    // mutation still owns its claim until its real response/RPC timeout; a late
    // new-session identity is persisted before that claim can be released.
    closeOuter()
  })()
  const externalAbort = (): void => { void cancel().catch(() => { }) }
  if (call.abortSignal?.aborted) abort.abort(call.abortSignal.reason)
  else call.abortSignal?.addEventListener("abort", externalAbort, { once: true })
  return {
    stream: new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controllerRef = controller
        controller.enqueue({ type: "stream-start", warnings: [] })
        runtime.activeStreams.add(cancel)
        const markReplayStream = (): void => { runtime.activeReplayStreams.add(cancel) }
        const registerPreempter = (): void => {
          if (childSessionID === undefined) return
          preemptEntry = async () => {
            abort.abort(new Error("native delegation preempted during admission"))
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
              (active) => { innerPresenting = active },
              registerPreempter,
              (accountId) => { requestAccountId = accountId },
            )
            const nextReader = admitted.stream.getReader()
            reader = nextReader
            if (effectiveSignal.aborted || !live) {
              await nextReader.cancel().catch(() => {})
              await finalize()
              admitOutcome = { kind: "closed" }
              return admitOutcome
            }
            clearPreemptEntry()
            admitOutcome = { kind: "reader", reader: nextReader }
            return admitOutcome
          } catch (error) {
            if (!effectiveSignal.aborted && live) {
              presentingError = true
              try {
                const presented = await presentForeignError(runtime, error, requestAccountId)
                if (!effectiveSignal.aborted && live) {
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
        if (cleanedUp || !live || outcome === undefined) return
        switch (outcome.kind) {
          case "error":
            if (live) controller.enqueue({ type: "error", error: outcome.error })
            await finalize()
            return
          case "closed":
            await finalize()
            return
          case "reader": {
            const activeReader = outcome.reader
            try {
              for (;;) {
                if (effectiveSignal.aborted || !live) {
                  await activeReader.cancel().catch(() => {})
                  await finalize()
                  return
                }
                const { done, value } = await activeReader.read()
                if (done || effectiveSignal.aborted || !live) {
                  if (!done) await activeReader.cancel().catch(() => {})
                  await finalize()
                  return
                }
                if (value.type === "stream-start") continue
                const part = value.type === "error"
                  ? { ...value, error: await presentForeignError(runtime, value.error, requestAccountId) }
                  : value
                if (live && !effectiveSignal.aborted) controller.enqueue(part)
                return
              }
            } catch (error) {
              if (!effectiveSignal.aborted && live) {
                controller.enqueue({ type: "error", error: await presentForeignError(runtime, error, requestAccountId) })
              }
              await finalize()
            }
          }
        }
      },
      cancel: async () => { live = false; await cancel() },
    }),
  }
}
