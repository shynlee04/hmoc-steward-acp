import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { clearClaimedPostAbortWake, clearRuntimeAbortState, clearSessionAbortState, markForeignSessionTainted } from "./admission-abort"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import { awaitBounded, sessionCancelSettleMs } from "./cancel-deadline"
import { clearSessionCatalogs, dropSessionCatalog } from "./catalog-state"
import type { EnginePoolSlot } from "./engine-pool"
import { evictForeignBinding } from "./foreign-subagents"
import { journal } from "./journal"
import { cancelSessionMcpBridgeInFlight, closeAllMcpBridges, closeSessionMcpBridge } from "./mcp-bridge-session"
import { driverCloseDetail, turnCancelledDetail } from "./permission-outcomes"
import { cancelTurnPermissions, clearTurnSettledAsks, settleRequest } from "./permission-asks"
import { accountKeyOf, mapDelete } from "./runtime-account-maps"
import { hasActiveSlotWork } from "./slot-liveness"
import type { ProviderRuntime } from "./state"
import type { TurnStreamFinalizer } from "./turn-finalizer"
import { clearTurnSinks } from "./turn-sinks"

export type RuntimeSlotEvictionReason = "auth" | "stale" | "cancel-timeout"

export const evictRuntimeSlot = async (
  runtime: ProviderRuntime,
  slot: EnginePoolSlot,
  reason: RuntimeSlotEvictionReason,
): Promise<void> => {
  await runtime.enginePool.evictSlot(slot, {
    knownAuthEpoch: runtime.knownAuthEpoch,
    environmentEpoch: runtime.environmentEpoch,
    onBeforeClose: async (evicted, foreignIds, noLiveSlotsRemaining) => {
      for (const fid of foreignIds) {
        runtime.toolBridges.deleteFor(evicted.accountKey, fid)
        dropSessionCatalog(runtime, fid, evicted.accountKey, true)
        const child = runtime.foreignToChild.getFor(evicted.accountKey, fid)
        if (child !== undefined) {
          await closeSessionMcpBridge(runtime, child)
          await closeSessionMcpBridge(runtime, `${PENDING_SWITCH_PREFIX}${child}`)
        }
      }
      if (noLiveSlotsRemaining) {
        runtime.toolBridges.clear()
        clearSessionCatalogs(runtime)
        if (reason === "cancel-timeout" || isDriverIdleForAuthRecycle(runtime)) {
          await closeAllMcpBridges(runtime)
        }
      }
    },
    onCloseError: (cause: unknown) => {
      journal(runtime, { event: "close-error", detail: cause instanceof Error ? cause.message : String(cause) })
    },
  })
}

const recycleUnresponsiveTransport = async (
  runtime: ProviderRuntime,
  targetSlot: EnginePoolSlot | undefined,
  input: ForceSettleTimedOutTurnInput,
): Promise<void> => {
  const { foreignSessionID, childSessionID, hostSessionId, taintOnIsolate } = input
  if (targetSlot !== undefined && targetSlot.session !== undefined) {
    // ADR-20A / ADR-21B: when healthy siblings remain active on the shared (cwd, accountId)
    // slot, isolate ONLY the timed-out session and defer slot recycle until idle.
    if (hasActiveSlotWork(runtime, targetSlot, { foreignSessionID, childSessionID })) {
      runtime.enginePool.detachForeign(foreignSessionID, targetSlot.accountKey)
      runtime.enginePool.unbindHost(hostSessionId ?? childSessionID, foreignSessionID, targetSlot.accountKey)
      runtime.toolBridges.deleteFor(targetSlot.accountKey, foreignSessionID)
      dropSessionCatalog(runtime, foreignSessionID, targetSlot.accountKey, true)
      const evicted = evictForeignBinding(runtime, foreignSessionID, childSessionID, targetSlot.accountKey, true)
      if (evicted !== undefined) await evicted
      await closeSessionMcpBridge(runtime, childSessionID)
      await closeSessionMcpBridge(runtime, `${PENDING_SWITCH_PREFIX}${childSessionID}`)
      if (taintOnIsolate) {
        markForeignSessionTainted(runtime, {
          childSessionID,
          foreignSessionID,
          accountKey: targetSlot.accountKey,
        })
      }
      runtime.enginePool.markAccountPendingRecycle(targetSlot.accountId)
      journal(runtime, {
        event: "session-cancel-timeout-isolated",
        session: childSessionID,
        foreignSession: foreignSessionID,
        deferredSlotRecycle: true,
        tainted: taintOnIsolate,
      })
      return
    }
    const marker = runtime.steerTimeoutAmbiguous.get(childSessionID)
    await evictRuntimeSlot(runtime, targetSlot, "cancel-timeout")
    if (marker?.slot === targetSlot && runtime.steerTimeoutAmbiguous.get(childSessionID) === marker) {
      runtime.steerTimeoutAmbiguous.delete(childSessionID)
    }
    return
  }
  await input.closeSession().catch((cause: unknown) => {
    journal(runtime, { event: "close-error", detail: cause instanceof Error ? cause.message : String(cause) })
  })
}

export const evictSessionMaps = (runtime: ProviderRuntime, sessionID: string): void => {
  const claims: Array<readonly [string | undefined, string]> = []
  for (const [entryKey, foreignID, childID] of runtime.foreignToChild.scopedEntries()) {
    if (childID === sessionID) claims.push([entryKey, foreignID])
  }
  for (const [entryKey, foreignID] of claims) {
    const entryScoped = entryKey !== undefined
    evictForeignBinding(runtime, foreignID, sessionID, entryKey, entryScoped)
    if (entryScoped) runtime.enginePool.detachForeign(foreignID, entryKey)
    else runtime.attached.delete(foreignID)
    mapDelete(runtime.enforcedScopes, foreignID, entryKey, entryScoped)
    runtime.options.workspaceGuard?.setPlanWriteAllowed?.(foreignID, false)
    mapDelete(runtime.sinks, foreignID, entryKey, entryScoped)
    mapDelete(runtime.turnAcceptance, foreignID, entryKey, entryScoped)
    mapDelete(runtime.noteCollectors, foreignID, entryKey, entryScoped)
    mapDelete(runtime.toolCallHints, foreignID, entryKey, entryScoped)
    mapDelete(runtime.sessionAccountIds, foreignID, entryKey, entryScoped)
    const deltaPrefix = `[${JSON.stringify(foreignID)},`
    for (const [ak, key] of runtime.subagentDeltas.scopedEntries()) {
      if (key.startsWith(deltaPrefix) && (!entryScoped || ak === undefined || ak === entryKey)) {
        mapDelete(runtime.subagentDeltas, key, ak, ak !== undefined)
      }
    }
    const frontierPrefix = `${foreignID}:`
    for (const [ak, key] of runtime.turnFrontierIds.scopedEntries()) {
      if (key.startsWith(frontierPrefix) && (!entryScoped || ak === undefined || ak === entryKey)) {
        mapDelete(runtime.turnFrontierIds, key, ak, ak !== undefined)
      }
    }
    dropSessionCatalog(runtime, foreignID, entryKey, entryScoped)
    clearTurnSettledAsks(runtime, foreignID, undefined, entryKey, entryScoped)
  }
  for (const [entryKey, foreignID, lease] of runtime.activeOwnershipTurns.scopedEntries()) {
    if (lease.childSessionID !== sessionID) continue
    mapDelete(runtime.activeOwnershipTurns, foreignID, entryKey, entryKey !== undefined)
    runtime.ownershipRegistry.endTurn(lease.childSessionID, runtime.options.profile.id, lease.turnId)
    const frontierPrefix = `${foreignID}:`
    for (const [ak, key] of runtime.turnFrontierIds.scopedEntries()) {
      if (key.startsWith(frontierPrefix) && (entryKey === undefined || ak === undefined || ak === entryKey)) {
        mapDelete(runtime.turnFrontierIds, key, ak, ak !== undefined)
      }
    }
  }
  runtime.childAccountIds.delete(sessionID)
  const activeClaim = runtime.inFlight.get(sessionID)
  if (activeClaim?.turnId !== undefined) {
    runtime.ownershipRegistry.endTurn(sessionID, runtime.options.profile.id, activeClaim.turnId)
  }
  runtime.admittedKeys.delete(sessionID)
  runtime.admissionAccountIds.delete(sessionID)
  runtime.actingAgents.delete(sessionID)
  runtime.settledTurns.delete(sessionID)
  runtime.steeringChildren.delete(sessionID)
  runtime.steerQueues.delete(sessionID)
  runtime.activeTurnTimeouters.delete(sessionID)
  runtime.steerTimeoutAmbiguous.delete(sessionID)
  runtime.hostDecidedToolCalls.delete(sessionID)
  runtime.journaledReachability.delete(sessionID)
}

export const forgetSession = async (runtime: ProviderRuntime, sessionID: string): Promise<void> => {
  runtime.deletedSessions.add(sessionID)
  runtime.permissionRouter.abortByNativeSession(sessionID)
  const deadlineMs = sessionCancelSettleMs()
  runtime.parkedFlights.beginCancel(sessionID, "closed", deadlineMs)
  await closeSessionMcpBridge(runtime, sessionID)
  await closeSessionMcpBridge(runtime, `${PENDING_SWITCH_PREFIX}${sessionID}`)
  for (const [key, pending] of [...runtime.pendingByRequest.entries()]) {
    if (pending.childSessionID === sessionID) {
      settleRequest(runtime, key, "reject", turnCancelledDetail(runtime, pending.toolCall))
    }
  }
  runtime.foreignReplayChannels.unregister(sessionID)
  if (runtime.inFlight.get(sessionID)?.phase === "admission") {
    const preempter = runtime.admissionPreempters.get(sessionID)
    if (preempter !== undefined) await awaitBounded(preempter(), deadlineMs)
  }
  for (const turn of runtime.activeForeignTurns.values()) {
    if (turn.nativeSessionID !== sessionID) continue
    const cancel = turn.cancelTurn?.()
    if (cancel !== undefined) await awaitBounded(Promise.resolve(cancel), deadlineMs)
  }
  const settle = runtime.settlingTurns.get(sessionID)
  if (settle !== undefined) await awaitBounded(settle, deadlineMs)
  runtime.parkedFlights.forgetSession(sessionID)
  evictSessionMaps(runtime, sessionID)
  clearSessionAbortState(runtime, sessionID)
  settleIdle(runtime)
}

export interface ForceSettleTimedOutTurnInput {
  readonly hostSessionId?: string
  readonly childSessionID: string
  readonly foreignSessionID: string
  readonly accountId?: string
  readonly scoped?: boolean
  readonly turnNumber: number
  readonly turnId: string
  readonly turnGeneration?: number
  readonly claimSignal: AbortSignal
  readonly streamState: {
    live: boolean
    cancelTimedOut: boolean
    preemptedForSteer?: boolean
    controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  }
  readonly revokeAuthority?: () => void
  readonly finalizer?: TurnStreamFinalizer
  readonly finalizeBridgeDropped?: () => void
  readonly disarmForeignTurn: () => void
  readonly emit: unknown
  readonly collectOutcomeNote: unknown
  readonly settled: Promise<void>
  readonly markSettled: () => void
  readonly closeSession: () => Promise<void>
  readonly deadlineMs: number
  readonly taintOnIsolate: boolean
  readonly terminalError?: Error
}

export const forceSettleTimedOutTurn = async (
  runtime: ProviderRuntime,
  input: ForceSettleTimedOutTurnInput,
): Promise<void> => {
  if (input.streamState.cancelTimedOut) return
  input.streamState.cancelTimedOut = true
  // Revoke authority synchronously before releasing slots, cancelling asks, or awaiting transport close.
  input.revokeAuthority?.()
  const accountId = input.scoped === true ? input.accountId : runtime.childAccountIds.get(input.childSessionID)
  const scoped = input.scoped === true || runtime.childAccountIds.has(input.childSessionID)
  const slot = runtime.enginePool.slotForForeign(input.foreignSessionID, scoped ? accountKeyOf(accountId) : undefined)
    ?? (scoped ? runtime.enginePool.peekSlot(accountId) : undefined)
    ?? runtime.enginePool.currentSlot()
  if (!input.taintOnIsolate && slot?.session !== undefined) {
    runtime.steerTimeoutAmbiguous.set(input.childSessionID, { foreignSessionID: input.foreignSessionID, slot, session: slot.session })
  }
  journal(runtime, {
    event: input.taintOnIsolate ? "session-cancel-timeout" : "steer-cancel-timeout",
    session: input.childSessionID,
    foreignSession: input.foreignSessionID,
    turn: input.turnNumber,
    deadlineMs: input.deadlineMs,
  })
  input.disarmForeignTurn()
  runtime.parkedFlights.markTainted(
    input.childSessionID,
    input.terminalError?.message ?? `cancel settlement timed out after ${input.deadlineMs}ms`,
  )
  cancelSessionMcpBridgeInFlight(runtime, input.hostSessionId, input.childSessionID)
  cancelTurnPermissions(runtime, input.foreignSessionID, input.childSessionID, input.turnId, {
    ...(accountId === undefined ? {} : { accountId }),
    scoped,
    ...(input.turnGeneration === undefined ? {} : { turnGeneration: input.turnGeneration }),
  })
  clearTurnSettledAsks(runtime, input.foreignSessionID, input.turnId, accountId, scoped)
  mapDelete(runtime.turnFrontierIds, `${input.foreignSessionID}:${input.turnNumber}`, accountId, scoped)
  clearTurnSinks(
    runtime,
    input.foreignSessionID,
    input.emit,
    input.collectOutcomeNote,
    (lease) =>
      (lease.signal === undefined || lease.signal === input.claimSignal) &&
      (input.turnGeneration === undefined || lease.generation === undefined || lease.generation === input.turnGeneration),
    accountId,
    scoped,
  )
  const currentClaim = runtime.inFlight.get(input.childSessionID)
  if (
    currentClaim?.signal === input.claimSignal &&
    (input.turnGeneration === undefined || currentClaim.generation === undefined || currentClaim.generation === input.turnGeneration)
  ) {
    if (currentClaim.turnId !== undefined) {
      runtime.ownershipRegistry.endTurn(input.childSessionID, runtime.options.profile.id, currentClaim.turnId)
    }
    runtime.inFlight.delete(input.childSessionID)
    runtime.admissionAccountIds.delete(input.childSessionID)
  }
  clearClaimedPostAbortWake(runtime, input.childSessionID, input.claimSignal)
  runtime.activeTurnTimeouters.delete(input.childSessionID)
  if (input.finalizer !== undefined) {
    input.finalizer.finalize({
      reason: "cancelled",
      heldFence: input.streamState.preemptedForSteer === true
        ? { disposition: "dropped", reason: "revoked" }
        : { disposition: "released", reason: "interrupted" },
      terminal: input.terminalError !== undefined ? { kind: "error", error: input.terminalError } : { kind: "silent" },
    })
  } else {
    const wasLive = input.streamState.live
    input.streamState.live = false
    if (wasLive && input.terminalError !== undefined && input.streamState.controller !== undefined) {
      try { input.streamState.controller.enqueue({ type: "error", error: input.terminalError }) } catch {}
    }
    try { input.streamState.controller?.close() } catch {}
  }
  input.finalizeBridgeDropped?.()
  try {
    await recycleUnresponsiveTransport(runtime, slot, input)
  } finally {
    if (runtime.settlingTurns.get(input.childSessionID) === input.settled) {
      runtime.settlingTurns.delete(input.childSessionID)
    }
    input.markSettled()
    settleIdle(runtime)
  }
}

export const settleBoundedCancel = async (
  runtime: ProviderRuntime,
  input: Omit<ForceSettleTimedOutTurnInput, "deadlineMs" | "taintOnIsolate" | "terminalError"> & {
    readonly runPromise: Promise<void> | undefined
  },
): Promise<void> => {
  if (input.runPromise === undefined) return
  const deadlineMs = sessionCancelSettleMs()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = await Promise.race([
    input.runPromise.then(() => false, () => false),
    new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), deadlineMs)
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  if (!expired) return
  await forceSettleTimedOutTurn(runtime, { ...input, deadlineMs, taintOnIsolate: true })
}

export const isDriverIdleForAuthRecycle = (runtime: ProviderRuntime): boolean =>
  runtime.inFlight.size === 0 &&
  runtime.activeStreams.size === 0 &&
  !runtime.parkedFlights.hasAnyActive() &&
  !runtime.foreignReplayChannels.hasPendingOrActive() &&
  runtime.pendingByRequest.size === 0 &&
  !runtime.permissionRouter.hasPending() &&
  runtime.options.permissionBridge?.hasPending?.() !== true &&
  !runtime.enginePool.liveSlots().some((slot) => hasActiveSlotWork(runtime, slot))

export const settleIdle = (runtime: ProviderRuntime): void => {
  if (runtime.closeStarted || !isDriverIdleForAuthRecycle(runtime)) return
  runtime.options.onQuiescent?.()
  if (runtime.retiring) void closeDriver(runtime)
}

export const closeDriver = (runtime: ProviderRuntime): Promise<void> => {
  if (runtime.closePromise !== undefined) return runtime.closePromise
  runtime.closeStarted = true
  // ADR-19D: release ownership listeners on every close path (`retire`, `settleIdle`,
  // `close`) so process-scoped ownership registries never leak retired runtimes.
  runtime.unregisterOwnershipEviction()
  runtime.unregisterBackgroundClear()
  // Publish non-admission and settle open asks / cancel streams synchronously before any await.
  runtime.permissionRouter.disposeAll()
  for (const [key, pending] of [...runtime.pendingByRequest.entries()]) settleRequest(runtime, key, "reject", driverCloseDetail(runtime, pending.toolCall))
  const replayDrained = runtime.foreignReplayChannels.disposeAll()
  for (const [entryKey, foreignSessionID, tracker] of runtime.subagentsByForeign.scopedEntries()) {
    mapDelete(runtime.subagentsByForeign, foreignSessionID, entryKey, entryKey !== undefined)
    const releasing = tracker.release()
    runtime.releasingSubagents.add(releasing)
    void releasing.then(() => runtime.releasingSubagents.delete(releasing))
  }
  const closeDeadlineMs = sessionCancelSettleMs()
  const parkedBeforeClose = new Set(runtime.parkedFlights.activeEntries().map((entry) => entry.identity.childSessionID))
  runtime.parkedFlights.beginCancelAll("closed", closeDeadlineMs)
  const activeTurnCancels = [...runtime.activeForeignTurns.values()]
    .filter(
      (turn) =>
        runtime.inFlight.get(turn.nativeSessionID)?.phase === "compaction" ||
        parkedBeforeClose.has(turn.nativeSessionID),
    )
    .map((turn) => (turn.cancelTurn ? Promise.resolve(turn.cancelTurn()).catch(() => { }) : undefined))
    .filter((entry): entry is Promise<void> => entry !== undefined)
  const parkedSettling = [...parkedBeforeClose]
    .map((childSessionID) => runtime.settlingTurns.get(childSessionID))
    .filter((entry): entry is Promise<void> => entry !== undefined)
    .map((settle) => awaitBounded(settle, closeDeadlineMs))
  const bridgesClosed =
    parkedSettling.length === 0
      ? closeAllMcpBridges(runtime)
      : Promise.all(parkedSettling).then(() => closeAllMcpBridges(runtime))
  const nonReplayCancels = [...runtime.activeStreams]
    .filter((cancel) => !runtime.activeReplayStreams.has(cancel))
    .map((cancel) => cancel().catch(() => { }))
  let resolveClose!: () => void
  let rejectClose!: (error: unknown) => void
  runtime.closePromise = new Promise<void>((resolve, reject) => {
    resolveClose = resolve
    rejectClose = reject
  })
  void (async () => {
    try {
      await runtime.options.permissionBridge?.reconcile?.().catch(() => { })
      // A shutdown can publish a final config update. Drain observations
      // only after the final stream has stopped producing them.
      if (replayDrained !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          replayDrained,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 50)
          }),
        ])
        if (timer !== undefined) clearTimeout(timer)
      }
      await Promise.all([
        bridgesClosed,
        ...activeTurnCancels,
        ...nonReplayCancels,
        ...[...runtime.activeStreams].map((cancel) => cancel().catch(() => { })),
      ])
      await runtime.evidenceQueue.catch(() => { })
      runtime.sinks.clear()
      runtime.toolBridges.clear()
      runtime.subagentSessionToParent.clear()
      runtime.subagentDeltas.clear()
      runtime.sessionAccountIds.clear()
      runtime.admissionAccountIds.clear()
      runtime.toolCallHints.clear()
      runtime.noteCollectors.clear()
      runtime.notedAsks.clear()
      runtime.turnAcceptance.clear()
      for (const [childSessionID, claim] of runtime.inFlight.entries()) {
        if (claim.turnId !== undefined) {
          runtime.ownershipRegistry.endTurn(childSessionID, runtime.options.profile.id, claim.turnId)
        }
      }
      runtime.inFlight.clear()
      runtime.activeForeignTurns.clear()
      for (const [entryKey, foreignID, lease] of runtime.activeOwnershipTurns.scopedEntries()) {
        mapDelete(runtime.activeOwnershipTurns, foreignID, entryKey, entryKey !== undefined)
        runtime.ownershipRegistry.endTurn(lease.childSessionID, runtime.options.profile.id, lease.turnId)
      }
      runtime.turnFrontierIds.clear()
      for (const [entryKey, foreignSessionID, childSessionID] of runtime.foreignToChild.scopedEntries()) {
        evictForeignBinding(runtime, foreignSessionID, childSessionID, entryKey, entryKey !== undefined)
      }
      runtime.childAccountIds.clear()
      await Promise.all(runtime.releasingSubagents)
      runtime.admittedKeys.clear()
      runtime.enforcedScopes.clear()
      runtime.actingAgents.clear()
      // DFT-F2: retained settlement witnesses die with the driver — a
      // retained driver must not hold completed bindings per failing child.
      const discardedSettlementWitnesses = runtime.settledTurns.size
      runtime.settledTurns.clear()
      runtime.activeSelectionReceipts.clear()
      for (const pending of runtime.bridgePendings.values()) pending.settleAll("cancelled")
      runtime.bridgePendings.clear()
      runtime.bridgeNonceOwner.clear()
      runtime.bridgeEmittedTurn.clear()
      journal(runtime, { event: "closed", discardedSettlementWitnesses, retainedSettlementWitnesses: runtime.settledTurns.size })
      clearSessionCatalogs(runtime)
      for (const [key, pending] of [...runtime.pendingByRequest.entries()]) settleRequest(runtime, key, "reject", driverCloseDetail(runtime, pending.toolCall))
      runtime.pendingByGate.clear()
      runtime.settledAsks.clear()
      runtime.hostDecidedToolCalls.clear()
      runtime.journaledReachability.clear()
      runtime.publishedContextLimits.clear()
      runtime.foreignCommands.clear()
      runtime.compactionWaiters.clear()
      runtime.compactionLocks.clear()
      runtime.steeringChildren.clear()
      runtime.steerQueues.clear()
      runtime.activeTurnTimeouters.clear()
      runtime.steerTimeoutAmbiguous.clear()
      runtime.activeAdmissionCalls.clear()
      runtime.parkedFlights.clearAll()
      clearRuntimeAbortState(runtime)
      await runtime.enginePool.closeAll({
        onCloseError: (cause: unknown) => {
          journal(runtime, { event: "close-error", detail: cause instanceof Error ? cause.message : String(cause) })
        },
      })
      runtime.options.onClosed?.()
      resolveClose()
    } catch (error) {
      rejectClose(error)
    }
  })()
  return runtime.closePromise
}
