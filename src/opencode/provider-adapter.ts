import { isForeignObservedChildBinding, isOwnedTrajectoryBinding } from "../core/native-binding"
import { SteerSettlementAmbiguousError } from "./steer-admission"
import type { NativeDelegationDriver, NativeDelegationDriverOptions } from "./provider-types"
import { doStream } from "./runtime/admission"
import { interruptSession, preemptAdmission } from "./runtime/admission-abort"
import { cleanPersistedOwnedBinding } from "./runtime/binding-format"
import {
  StorageDurabilityUncertainError,
  persistBinding,
  readBindingKey,
  readSessionBinding,
  reconcileUncertainStorage,
} from "./runtime/binding-storage"
import { observeAuthEpoch, recycleIdleDriverEngine, refreshEngineEnvironment } from "./runtime/engine-auth"
import { readNativeCheckpoint, inspectChild } from "./runtime/inspection"
import { journal } from "./runtime/journal"
import { emptyUsage } from "./runtime/language-stream"
import { sessionCancelSettleMs, steerSettleDeadlineMs } from "./runtime/cancel-deadline"
import { isDriverIdleForAuthRecycle, closeDriver, forgetSession, settleIdle } from "./runtime/lifecycle"
import { repliesDroppedDetail } from "./runtime/permission-outcomes"
import { settleRequest } from "./runtime/permission-asks"
import { handleHostPermissionReply } from "./runtime/permission-router"
export { isLiteralWildcardSafe } from "./runtime/permission-operands"
export { extractTrailingErroredToolCallIds } from "./runtime/parked-step-prompt"
import { mapGet } from "./runtime/runtime-account-maps"
import type { SessionOwnershipRegistry } from "./runtime/session-ownership"
import { ProviderRuntime, registerDriverRuntime, runtimeForDriver } from "./runtime/state"
import type { LanguageModelV3GenerateResult, LanguageModelV3Content, SharedV3Warning, LanguageModelV3FinishReason } from "@ai-sdk/provider"

export const createNativeDelegationDriver = (
  options: NativeDelegationDriverOptions,
  runtimeOverrides?: { readonly ownershipRegistry?: SessionOwnershipRegistry },
): NativeDelegationDriver => {
  const runtime = new ProviderRuntime(options, runtimeOverrides)
  runtime.unregisterBackgroundClear = runtime.ownershipRegistry.registerBackgroundClearListener(() => {
    if (runtime.closeStarted) return
    void recycleIdleDriverEngine(runtime).catch(() => {}).finally(() => settleIdle(runtime))
  })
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
    childCheckpoint: async (childSessionID) => {
      try {
        return await readNativeCheckpoint(runtime, childSessionID)
      } catch (error) {
        if (error instanceof StorageDurabilityUncertainError) {
          return { kind: "corrupt", key: error.storageKeys[0] }
        }
        throw error
      }
    },
    childInspection: (childSessionID) => inspectChild(runtime, childSessionID),
    childState: async (childSessionID) => {
      try {
        const inspection = await inspectChild(runtime, childSessionID)
        if (inspection.kind !== "bound") return "unknown"
        if (inspection.busy) return "busy"
        return inspection.paused ? "paused-ambiguous" : "settled"
      } catch (error) {
        if (error instanceof StorageDurabilityUncertainError) return "paused-ambiguous"
        throw error
      }
    },
    inFlightClaim: (childSessionID) => {
      const phase = runtime.inFlight.get(childSessionID)?.phase
      return phase === "compaction" ? "executing" : phase
    },
    hasConsumedActiveInput: (childSessionID, inboxID) => {
      const activeTurn = runtime.ownershipRegistry.activeStateOf(childSessionID)?.activeTurn
      if (
        activeTurn !== undefined &&
        activeTurn.harness === runtime.options.profile.id &&
        activeTurn.consumedInputIds?.has(inboxID) === true
      ) {
        return true
      }
      const claim = runtime.inFlight.get(childSessionID)
      return claim !== undefined && claim.phase !== "compaction" && claim.inputIds?.has(inboxID) === true
    },
    preemptTurn: async (childSessionID, options) => {
      const deadlineMs = steerSettleDeadlineMs()
      if (runtime.inFlight.get(childSessionID)?.phase === "admission" || runtime.admissionPreempters.has(childSessionID)) {
        await preemptAdmission(runtime, childSessionID, deadlineMs, options)
      }
      if (runtime.parkedFlights.isActiveFor(childSessionID)) {
        runtime.parkedFlights.beginCancel(
          childSessionID,
          options?.emitCancelFinish === true ? "steered" : "cancelled",
          deadlineMs,
          { abortFlight: false },
        )
      }
      for (const turn of runtime.activeForeignTurns.values()) {
        if (turn.nativeSessionID !== childSessionID) continue
        await turn.cancelTurn?.(options?.emitCancelFinish === true ? "steer" : undefined)
        break
      }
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
      const err = new SteerSettlementAmbiguousError(childSessionID, deadlineMs)
      const timeouter = runtime.activeTurnTimeouters.get(childSessionID)
      if (timeouter !== undefined) {
        await timeouter(err, deadlineMs).catch(() => {})
      }
      journal(runtime, { event: "steer-settlement-ambiguous", session: childSessionID, deadlineMs })
      throw err
    },
    interruptSession: (childSessionID, terminalSeq) => interruptSession(runtime, childSessionID, terminalSeq),
    observeAuthEpoch: (epoch) => observeAuthEpoch(runtime, epoch),
    refreshEnvironment: () => refreshEngineEnvironment(runtime),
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
    armPermissionEvaluateWitness: () => {
      runtime.options.permissionBridge?.armEvaluateWitness?.()
    },
    disarmPermissionEvaluateWitness: () => {
      runtime.options.permissionBridge?.disarmEvaluateWitness?.()
    },
    reconcilePendingPermissions: () =>
      runtime.options.permissionBridge?.reconcile?.() ?? Promise.resolve(),
    hostPermissionReply: (reply) => handleHostPermissionReply(runtime, reply),
    ownsChild: (childSessionID) =>
      !runtime.deletedSessions.has(childSessionID) &&
      (runtime.inFlight.has(childSessionID) ||
        runtime.parkedFlights.isActiveFor(childSessionID) ||
        runtime.foreignReplayChannels.has(childSessionID) ||
        (!runtime.closeStarted && [...runtime.foreignToChild.values()].includes(childSessionID))),
    hasActiveForegroundSubagents: (childSessionID) => {
      if (runtime.deletedSessions.has(childSessionID) || runtime.closeStarted) return false
      const replayChannel = runtime.foreignReplayChannels.get(childSessionID)
      if (replayChannel !== undefined && !replayChannel.isSettled() && !replayChannel.isDisposed()) {
        return true
      }
      for (const [entryKey, foreignID, turn] of runtime.activeForeignTurns.scopedEntries()) {
        if (turn.nativeSessionID === childSessionID && mapGet(runtime.subagentsByForeign, foreignID, entryKey, entryKey !== undefined)?.hasActiveForegroundSubagents?.() === true) {
          return true
        }
      }
      if (runtime.inFlight.has(childSessionID)) {
        for (const [entryKey, foreignID, mappedChildID] of runtime.foreignToChild.scopedEntries()) {
          if (mappedChildID === childSessionID && mapGet(runtime.subagentsByForeign, foreignID, entryKey, entryKey !== undefined)?.hasActiveForegroundSubagents?.() === true) {
            return true
          }
        }
      }
      return false
    },
    forgetSession: (sessionID) => forgetSession(runtime, sessionID),
    reconcileStorageDurability: (sessionID) => reconcileUncertainStorage(runtime, sessionID),
    noteChildTerminal: (childSessionID) => runtime.ownershipRegistry.clearBackgroundSubagent(childSessionID),
    isIdle: () => isDriverIdleForAuthRecycle(runtime),
    hasRetirementHold: () => runtime.parkedFlights.hasAnyActive(),
    hasActiveParkedFlight: (childSessionID) => runtime.parkedFlights.isActiveFor(childSessionID),
    retire: async () => {
      // MH-23: idle owners close inside cleanup; busy owners keep serving
      // their frozen work and close on the last real settlement edge.
      runtime.retiring = true
      if (isDriverIdleForAuthRecycle(runtime)) await closeDriver(runtime)
    },
    dropPermissionReplies: () => {
      for (const [key, pending] of [...runtime.pendingByRequest.entries()]) settleRequest(runtime, key, "reject", repliesDroppedDetail(runtime, pending.toolCall))
    },
    cancelWork: async () => {
      const parkedSessions = new Set(
        runtime.parkedFlights.activeEntries().map((entry) => entry.identity.childSessionID),
      )
      runtime.parkedFlights.beginCancelAll("cancelled", sessionCancelSettleMs())
      const parkedCancels = [...runtime.activeForeignTurns.values()]
        .filter((turn) => parkedSessions.has(turn.nativeSessionID))
        .map((turn) => Promise.resolve(turn.cancelTurn?.()).catch(() => {}))
      await Promise.all([
        ...[...runtime.activeStreams].map((cancel) => cancel().catch(() => { })),
        ...parkedCancels,
      ])
    },
    close: async () => {
      runtime.unregisterOwnershipEviction()
      runtime.unregisterBackgroundClear()
      await closeDriver(runtime)
    },
  }
  registerDriverRuntime(driver, runtime)
  return driver
}

export { runSyncedCompaction, COMPACTION_SYNC_TIMEOUT_MS } from "./runtime/compaction-sync"

export const readGuardedBindingKey = async (
  driver: NativeDelegationDriver,
  key: string,
): Promise<unknown> => {
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined) return undefined
  return readBindingKey(runtime, key)
}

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

export { serializeChildSteer } from "./runtime/steer-serialize"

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
        ) {
          skipped = true
          return undefined
        }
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
  let synced = runtime.syncedInPlaceBarriers.getFor(read.binding.accountId, read.binding.foreignSessionID)
  if (synced === undefined) {
    synced = new Set()
    runtime.syncedInPlaceBarriers.setFor(read.binding.accountId, read.binding.foreignSessionID, synced)
  }
  synced.add(barrierID)
  return true
}

export {
  createSessionOwnershipRegistry,
  sessionOwnershipRegistryFor,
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
