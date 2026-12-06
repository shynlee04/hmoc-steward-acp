import { currentSettingsView, isForeignObservedChildBinding, isOwnedTrajectoryBinding } from "../core/native-binding"
import { isForeignSubagentReplaySeedPrompt } from "./native-subagent-format"
import { SteerSettlementAmbiguousError } from "./steer-admission"
import type { NativeDelegationDriver, NativeDelegationDriverOptions, SessionBindingRead } from "./provider-types"
import { doStream, preemptAdmission } from "./runtime/admission"
import { cleanPersistedOwnedBinding, PENDING_SWITCH_PREFIX } from "./runtime/binding-format"
import { persistBinding, readSessionBinding } from "./runtime/binding-storage"
import { observeAuthEpoch } from "./runtime/engine-auth"
import { readNativeCheckpoint, inspectChild } from "./runtime/inspection"
import { journal } from "./runtime/journal"
import { emptyUsage } from "./runtime/language-stream"
import { steerSettleDeadlineMs, isDriverIdleForAuthRecycle, closeDriver, forgetSession } from "./runtime/lifecycle"
import { repliesDroppedDetail } from "./runtime/permission-outcomes"
import { settleRequest } from "./runtime/permission-requests"
import { releaseFsWaiters } from "./runtime/permissions-fs"
import {
  createSessionOwnershipRegistry,
  normalizeSteerSelection,
  shouldQueueSteer,
  type SessionOwnershipRegistry,
  type SteerSelection,
} from "./runtime/session-ownership"
import { ProviderRuntime, registerDriverRuntime, resolveCatalogDefaultEffort, runtimeForDriver } from "./runtime/state"
import type { LanguageModelV3GenerateResult, LanguageModelV3Content, SharedV3Warning, LanguageModelV3FinishReason } from "@ai-sdk/provider"

type ChildSteerEligibility =
  | { readonly kind: "skip" }
  | { readonly kind: "check"; readonly read: SessionBindingRead }

const inspectChildSteerEligibility = async (
  runtime: ProviderRuntime,
  childSessionID: string,
  options?: { readonly messageID?: string; readonly metadata?: Readonly<Record<string, unknown>> },
): Promise<ChildSteerEligibility> => {
  if (isForeignSubagentReplaySeedPrompt({ metadata: options?.metadata })) return { kind: "skip" }
  const { read } = await readSessionBinding(runtime, childSessionID)
  if (read.kind === "ok") {
    const bound = read.binding
    if (isForeignObservedChildBinding(bound)) {
      return { kind: "skip" }
    }
    if (bound.harness !== runtime.options.profile.id) {
      return { kind: "skip" }
    }
  }
  return { kind: "check", read }
}

export const createNativeDelegationDriver = (
  options: NativeDelegationDriverOptions,
  runtimeOverrides?: { readonly ownershipRegistry?: SessionOwnershipRegistry },
): NativeDelegationDriver => {
  const runtime = new ProviderRuntime(options, runtimeOverrides)
  const driver: NativeDelegationDriver = {
    specificationVersion: "v3",
    provider: options.profile.provider,
    modelId: options.profile.sentinelModel,
    supportedUrls: {},
    doStream: (call) => doStream(runtime, call),
    doGenerate: async (call): Promise<LanguageModelV3GenerateResult> => {
      const { stream } = await doStream(runtime, call)
      const content: LanguageModelV3Content[] = []
      const warnings: SharedV3Warning[] = []
      // A stream that ended with neither a finish nor an error — an
      // interruption this client asked for — reports the absence honestly.
      // `other` is reserved by the host as the retryable unknown finish.
      let reason: LanguageModelV3FinishReason = { unified: "error", raw: "no-finish" }
      let usage = emptyUsage()
      let responseModelId: string | undefined
      let text = ""
      let reasoning = ""
      const reader = stream.getReader()
      for (; ;) {
        const { done, value: part } = await reader.read()
        if (done) break
        if (part.type === "stream-start") warnings.push(...part.warnings)
        else if (part.type === "response-metadata" && part.modelId !== undefined) responseModelId = part.modelId
        else if (part.type === "text-delta") text += part.delta
        else if (part.type === "reasoning-delta") reasoning += part.delta
        else if (part.type === "tool-call" || part.type === "tool-result") content.push(part)
        else if (part.type === "finish") {
          reason = part.finishReason
          usage = part.usage
        } else if (part.type === "error") throw part.error
      }
      if (text !== "") content.unshift({ type: "text", text })
      if (reasoning !== "") content.unshift({ type: "reasoning", text: reasoning })
      return {
        content,
        finishReason: reason,
        usage,
        warnings,
        ...(responseModelId === undefined ? {} : { response: { modelId: responseModelId } }),
      }
    },
    childCheckpoint: (childSessionID) => readNativeCheckpoint(runtime, childSessionID),
    childInspection: (childSessionID) => inspectChild(runtime, childSessionID),
    childState: async (childSessionID) => {
      const inspection = await inspectChild(runtime, childSessionID)
      if (inspection.kind !== "bound") return "unknown"
      if (inspection.busy) return "busy"
      return inspection.paused ? "paused-ambiguous" : "settled"
    },
    inFlightClaim: (childSessionID) => {
      const phase = runtime.inFlight.get(childSessionID)?.phase
      return phase === "compaction" ? "executing" : phase
    },
    // REQ-HARN-14 amended: the steer seam — find the live foreign turn this
    // child owns and run its own cancelTurn. That handle is already
    // exactly-once (disarm on first call, turnId-pinned) and only emits
    // session/cancel while a prompt is physically in flight; an idle or
    // already-settled child simply finds no entry.
    preemptTurn: async (childSessionID, options) => {
      const deadlineMs = steerSettleDeadlineMs()
      if (runtime.inFlight.get(childSessionID)?.phase === "admission") {
        await preemptAdmission(runtime, childSessionID, deadlineMs)
      }
      for (const turn of runtime.activeForeignTurns.values()) {
        if (turn.nativeSessionID !== childSessionID) continue
        await turn.cancelTurn?.(options?.emitCancelFinish === true ? "steer" : undefined)
        break
      }
      // Whether this call fired the cancel or a sibling preempt disarmed
      // the turn first, the queued dispatch waits for the cancelled turn's
      // genuine settle — bounded: a foreign side that ignores
      // session/cancel must not hang the parent turn or pin the child
      // forever. On deadline the settlement stays ambiguous (REQ-NDEL-10):
      // the caller-visible error pauses the child, and the queued row
      // survives for recovery rather than fabricating a settle.
      const settle = runtime.settlingTurns.get(childSessionID)
      if (settle === undefined) return
      let timer: ReturnType<typeof setTimeout> | undefined
      const expired = await Promise.race([
        settle.then(() => false, () => false),
        new Promise<true>((resolve) => {
          timer = setTimeout(() => resolve(true), deadlineMs)
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (!expired) return
      journal(runtime, { event: "steer-settlement-ambiguous", session: childSessionID, deadlineMs })
      throw new SteerSettlementAmbiguousError(childSessionID, deadlineMs)
    },
    observeAuthEpoch: (epoch) => observeAuthEpoch(runtime, epoch),
    onAuthEpochAdvance: (listener) => {
      runtime.authEpochListeners.add(listener)
      return () => { runtime.authEpochListeners.delete(listener) }
    },
    hostPermissionAsked: (event) => {
      runtime.options.permissionBridge?.observeAsked?.(event)
    },
    hostPermissionEvaluate: (event) => {
      runtime.options.permissionBridge?.observeEvaluate?.(event)
    },
    reconcilePendingPermissions: () =>
      runtime.options.permissionBridge?.reconcile?.() ?? Promise.resolve(),
    hostPermissionReply: (reply) => {
      runtime.options.permissionBridge?.observeReplied?.(reply)
      const replyKind = reply.reply === "always" && reply.origin !== "user" ? "once" : reply.reply
      const source: "user" | "policy" =
        reply.origin === "policy" || reply.origin === "auto" || (reply.reply === "always" && reply.origin !== "user")
          ? "policy"
          : "user"
      // A brokered client-fs assert waits on its own pinned id — the reply
      // routes straight to the assert, not a foreign request key.
      const fsWaiter = runtime.fsGateWaiters.get(reply.requestID)
      if (fsWaiter !== undefined) {
        if (reply.sessionID !== undefined && reply.sessionID !== fsWaiter.sessionID) return
        journal(runtime, { event: "replied", requestID: reply.requestID, reply: replyKind })
        runtime.fsGateWaiters.delete(reply.requestID)
        fsWaiter.resolve(replyKind)
        return
      }
      // Route by gate id to its owning request; a reply for an unknown,
      // wrong-session, or already-settled gate is stale and ignored.
      const key = runtime.pendingByGate.get(reply.requestID)
      const pending = key === undefined ? undefined : runtime.pendingByRequest.get(key)
      if (pending === undefined) return
      if (reply.sessionID !== undefined && reply.sessionID !== pending.childSessionID) return
      const waiter = pending.gateWaiters.get(reply.requestID)
      if (waiter === undefined) return
      journal(runtime, { event: "replied", requestID: reply.requestID, reply: replyKind })
      runtime.pendingByGate.delete(reply.requestID)
      waiter({ reply: replyKind, source })
    },
    ownsChild: (childSessionID) =>
      !runtime.deletedSessions.has(childSessionID) &&
      (runtime.inFlight.has(childSessionID) ||
        runtime.foreignReplayChannels.has(childSessionID) ||
        (!runtime.closeStarted && [...runtime.foreignToChild.values()].includes(childSessionID))),
    hasActiveForegroundSubagents: (childSessionID) => {
      if (runtime.deletedSessions.has(childSessionID) || runtime.closeStarted) return false
      const replayChannel = runtime.foreignReplayChannels.get(childSessionID)
      if (replayChannel !== undefined && !replayChannel.isSettled() && !replayChannel.isDisposed()) {
        return true
      }
      if (
        runtime.mcpBridges.get(childSessionID)?.hasActiveForegroundCalls?.() === true ||
        runtime.mcpBridges.get(`${PENDING_SWITCH_PREFIX}${childSessionID}`)?.hasActiveForegroundCalls?.() === true
      ) {
        return true
      }
      for (const [foreignID, turn] of runtime.activeForeignTurns.entries()) {
        if (turn.nativeSessionID === childSessionID && runtime.subagentsByForeign.get(foreignID)?.hasActiveForegroundSubagents?.() === true) {
          return true
        }
      }
      if (runtime.inFlight.has(childSessionID)) {
        for (const [foreignID, mappedChildID] of runtime.foreignToChild.entries()) {
          if (mappedChildID === childSessionID && runtime.subagentsByForeign.get(foreignID)?.hasActiveForegroundSubagents?.() === true) {
            return true
          }
        }
      }
      return false
    },
    forgetSession: (sessionID) => forgetSession(runtime, sessionID),
    isIdle: () => isDriverIdleForAuthRecycle(runtime),
    hasRetirementHold: () => false,
    retire: async () => {
      // MH-23: idle owners close inside cleanup; busy owners keep serving
      // their frozen work and close on the last real settlement edge.
      runtime.retiring = true
      if (isDriverIdleForAuthRecycle(runtime)) await closeDriver(runtime)
    },
    dropPermissionReplies: () => {
      for (const [key, pending] of [...runtime.pendingByRequest.entries()]) settleRequest(runtime, key, "reject", repliesDroppedDetail(runtime, pending.toolCall))
      releaseFsWaiters(runtime)
    },
    cancelWork: async () => {
      await Promise.all([...runtime.activeStreams].map((cancel) => cancel().catch(() => { })))
    },
    close: async () => {
      runtime.unregisterOwnershipEviction()
      await closeDriver(runtime)
    },
  }
  registerDriverRuntime(driver, runtime)
  return driver
}

export { runSyncedCompaction, COMPACTION_SYNC_TIMEOUT_MS } from "./runtime/compaction-sync"

export const isRunningForeignObservedChild = async (
  driver: NativeDelegationDriver,
  sessionID: string,
): Promise<boolean> => {
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined || runtime.deletedSessions.has(sessionID) || runtime.closeStarted) return false
  const replayChannel = runtime.foreignReplayChannels.get(sessionID)
  if (replayChannel !== undefined) {
    return !replayChannel.isSettled() && !replayChannel.isDisposed()
  }
  try {
    const { read } = await readSessionBinding(runtime, sessionID)
    return (
      read.kind === "ok" &&
      read.binding.harness === runtime.options.profile.id &&
      isForeignObservedChildBinding(read.binding) &&
      read.binding.foreignSubagent.status === "running"
    )
  } catch {
    return false
  }
}

export const serializeChildSteer = async (
  driver: NativeDelegationDriver,
  input: {
    readonly childSessionID: string
    readonly selection?: string | SteerSelection
    readonly messageID?: string
    readonly metadata?: Readonly<Record<string, unknown>>
  },
): Promise<"preempted" | "idle" | "skipped"> => {
  if (isForeignSubagentReplaySeedPrompt({ metadata: input.metadata })) return "skipped"
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined) return "skipped"
  const { childSessionID, selection, messageID, metadata } = input
  const prev = runtime.steerQueues.get(childSessionID) ?? Promise.resolve()
  let outcome: "preempted" | "idle" | "skipped" = "idle"
  const next = prev.catch(() => { }).then(async () => {
    const eligibility = await inspectChildSteerEligibility(runtime, childSessionID, {
      ...(messageID === undefined ? {} : { messageID }),
      ...(metadata === undefined ? {} : { metadata }),
    })
    if (eligibility.kind === "skip") { outcome = "skipped"; return }
    const ownershipState = runtime.ownershipRegistry.activeStateOf(childSessionID)
    if (ownershipState?.activeTurn !== undefined && ownershipState.activeTurn.harness !== runtime.options.profile.id) {
      outcome = "skipped"; return
    }
    const foreignID = eligibility.read.kind === "ok"
      ? eligibility.read.binding.foreignSessionID
      : [...runtime.foreignToChild.entries()].find(([, childID]) => childID === childSessionID)?.[0]
    const bound = eligibility.read.kind === "ok" ? eligibility.read.binding : undefined
    const boundEffectiveModel =
      (foreignID === undefined ? undefined : runtime.sessionCatalogs.get(foreignID)?.model?.currentValue) ??
      (bound !== undefined && isOwnedTrajectoryBinding(bound)
        ? (currentSettingsView(bound).creationApplied?.model ?? bound.creationCatalog?.model)
        : undefined)
    const defaultEffort = ownershipState?.activeTurn?.defaultEffort ?? (
      foreignID !== undefined && boundEffectiveModel !== undefined
        ? resolveCatalogDefaultEffort(runtime, foreignID, boundEffectiveModel, bound, ownershipState?.activeTurn?.selection?.variant)
        : undefined
    )
    const incomingSelection = selection === undefined ? undefined : normalizeSteerSelection(selection, runtime.options.profile.provider)
    const incomingAgent = typeof metadata?.["agent"] === "string" && metadata["agent"].length > 0 ? metadata["agent"] : undefined
    if (shouldQueueSteer({
      ownership: ownershipState,
      activeProviderID: runtime.options.profile.provider,
      ...(incomingSelection === undefined ? {} : { incomingSelection }),
      ...(incomingAgent === undefined ? {} : { incomingAgent }),
      sentinelModel: runtime.options.profile.sentinelModel,
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
    })) {
      outcome = "skipped"
      return
    }

    if (driver.hasActiveForegroundSubagents?.(childSessionID) === true) {
      outcome = "skipped"
      return
    }
    const active =
      runtime.inFlight.has(childSessionID) ||
      runtime.settlingTurns.has(childSessionID) ||
      [...runtime.activeForeignTurns.values()].some((turn) => turn.nativeSessionID === childSessionID)
    if (!active) {
      outcome = "idle"
      return
    }
    runtime.steeringChildren.add(childSessionID)
    try {
      await driver.preemptTurn?.(childSessionID, { emitCancelFinish: true })
      outcome = "preempted"
    } catch (error) {
      runtime.steeringChildren.delete(childSessionID)
      throw error
    }
    if (!runtime.inFlight.has(childSessionID)) runtime.steeringChildren.delete(childSessionID)
  })
  const tail = next.catch(() => { }).finally(() => {
    if (runtime.steerQueues.get(childSessionID) === tail) runtime.steerQueues.delete(childSessionID)
  })
  runtime.steerQueues.set(childSessionID, tail)
  await next
  return outcome
}

export type {
  NativeDelegationStore,
  OwnedTrajectoryBinding,
  ForeignObservedChildBinding,
  SessionBinding,
  SessionBindingRead,
  VerbatimBinding,
  NativePermissionBridge,
  HostPermissionAsked,
  HostPermissionReply,
  HostPermissionEvaluate,
  NativeDelegationEvents,
  NativeRetryOperation,
  NativeRetryScope,
  NativeRetryAssessment,
  NativeCreationPolicy,
  NativeCreationLaunch,
  NativeSpawnEngine,
  NativePrepareEngine,
  CanonicalHarnessSession,
  OpenHarnessSession,
  ServedDelegateCall,
  OpenCodeSubagentAgentInfo,
  OpenCodeSubagentCallInput,
  OpenCodeSubagentCallResult,
  OpenCodeSubagentPort,
  SessionMcpBridge,
  NativeDelegationDriverOptions,
  NativeChildInspection,
  NativeDelegationDriver,
} from "./provider-types"

export { isForeignSubagentReplaySeedPrompt } from "./native-subagent-format"
export {
  NATIVE_DELEGATION_FORK_HEADER,
  markNativeDelegationFork,
  NATIVE_DELEGATION_KIND_HEADER,
  markNativeDelegationKind,
  NATIVE_DELEGATION_MODEL_HEADER,
  markNativeDelegationModel,
  NATIVE_CLAIM_REQUEST_KEY,
} from "./runtime/request-markers"

export {
  BINDING_PREFIX,
  ROOT_BINDING_PREFIX,
  PENDING_SWITCH_PREFIX,
  SWITCHED_OUT_PREFIX,
  bindingKeyFor,
  readSessionBindingDocument,
  // Frozen legacy/ quarantine compatibility (test/active-surface-quarantine.test.ts)
  readSessionBindingDocument as readBinding,
} from "./runtime/binding-format"

export {
  extractCompactionWindowMessages,
  extractStewardCompactionMetadata,
  isBarrierSyncedToBinding,
  newestCompletedBarrier,
} from "./runtime/compaction-codec"

export { CreationAdmissionRefusal } from "./runtime/creation-settings"

export type {
  NativeForeignCoverage,
  NativeForeignCoverageChannel,
  NativeForeignEffectVerdict,
  NativePermissionRule,
  NativeRoleScope,
  NativeScopePolicy,
  NativeSessionParentage,
} from "../core/permission-policy"

export const syncInPlaceCompactionBarrier = async (
  driver: NativeDelegationDriver,
  childSessionID: string,
  barrierID: string,
  expectedForeignSessionID?: string,
): Promise<boolean> => {
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined) return false
  const { read, key } = await readSessionBinding(runtime, childSessionID)
  if (
    read.kind !== "ok" ||
    !isOwnedTrajectoryBinding(read.binding) ||
    read.binding.harness !== runtime.options.profile.id ||
    (expectedForeignSessionID !== undefined && read.binding.foreignSessionID !== expectedForeignSessionID)
  ) {
    return false
  }
  if (read.binding.lastSyncedBarrierID !== barrierID) {
    let skipped = false
    try {
      await persistBinding(runtime, key, (previous) => {
        if (
          previous.kind !== "ok" || !isOwnedTrajectoryBinding(previous.binding) ||
          previous.binding.harness !== runtime.options.profile.id ||
          (expectedForeignSessionID !== undefined && previous.binding.foreignSessionID !== expectedForeignSessionID)
        ) { skipped = true; return undefined }
        if (previous.binding.lastSyncedBarrierID === barrierID) return undefined
        return { ...cleanPersistedOwnedBinding(previous.binding), lastSyncedBarrierID: barrierID }
      })
    } catch (error) {
      journal(runtime, {
        event: "compaction-barrier-persist-failed",
        session: childSessionID,
        foreignSession: read.binding.foreignSessionID,
        barrierID,
        message: error instanceof Error ? error.message : String(error),
      })
      return false
    }
    if (skipped) return false
  }
  let synced = runtime.syncedInPlaceBarriers.get(read.binding.foreignSessionID)
  if (synced === undefined) {
    synced = new Set()
    runtime.syncedInPlaceBarriers.set(read.binding.foreignSessionID, synced)
  }
  synced.add(barrierID)
  return true
}

export {
  createSessionOwnershipRegistry,
  normalizeSteerSelection,
  sameSteerSelection,
  shouldQueueSteer,
  type ActiveTurnLease,
  type DriverIdentity,
  type SessionOwnershipRegistry,
  type SessionOwnershipState,
  type SteerDecisionInput,
  type SteerSelection,
  type SteerSelectionCompareOptions,
} from "./runtime/session-ownership"

export type { NativeAskResult } from "./host-permission"
