import { clearClaimedPostAbortWake, clearRuntimeAbortState, clearSessionAbortState, markForeignSessionTainted } from "./admission-abort"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import { clearSessionCatalogs, dropSessionCatalog } from "./catalog-state"
import type { EnginePoolSlot } from "./engine-pool"
import { evictForeignBinding } from "./foreign-subagents"
import { journal } from "./journal"
import { cancelSessionMcpBridgeInFlight, closeAllMcpBridges, closeSessionMcpBridge } from "./mcp-bridge-session"
import { driverCloseDetail, turnCancelledDetail } from "./permission-outcomes"
import { cancelTurnPermissions, clearTurnSettledAsks, settleRequest } from "./permission-requests"
import { releaseFsWaiters } from "./permissions-fs"
import { accountKeyOf, mapDelete } from "./runtime-account-maps"
import { hasActiveSlotWork } from "./slot-liveness"
import type { ProviderRuntime } from "./state"
import { clearTurnSinks } from "./turn-sinks"

const SESSION_CANCEL_SETTLE_MS = 5_000

const sessionCancelSettleMs = (): number => {
  for (const key of ["HMOC_CANCEL_SETTLE_MS", "ND_SESSION_CANCEL_SETTLE_MS"] as const) {
    const raw = Number(process.env[key])
    if (Number.isFinite(raw) && raw > 0) return raw
  }
  return SESSION_CANCEL_SETTLE_MS
}

// REQ-HARN-14 amended: that settle wait is bounded — ND_STEER_SETTLE_MS
// overrides the default for tests; a foreign side ignoring
// session/cancel surfaces settlement ambiguity inside this window
// rather than hanging the queued call or pinning the child.
export const steerSettleDeadlineMs = (): number => {
  const raw = Number(process.env.ND_STEER_SETTLE_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000
}

const awaitBounded = async (work: Promise<unknown>, deadlineMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deadlineMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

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
  fallbackClose?: () => Promise<void>,
  foreignSessionID?: string,
  accountId?: string,
  scoped = accountId !== undefined,
  childSessionID?: string,
  hostSessionId?: string,
): Promise<void> => {
  const poolKey = scoped ? accountKeyOf(accountId) : undefined
  const targetSlot = foreignSessionID === undefined
    ? runtime.enginePool.currentSlot()
    : runtime.enginePool.slotForForeign(foreignSessionID, poolKey) ?? (scoped ? runtime.enginePool.peekSlot(accountId) : undefined) ?? runtime.enginePool.currentSlot()
  if (targetSlot !== undefined && targetSlot.session !== undefined) {
    // ADR-20A / ADR-21B: when healthy siblings remain active on the shared (cwd, accountId)
    // slot, isolate ONLY the timed-out session and defer slot recycle until idle.
    if (
      foreignSessionID !== undefined &&
      childSessionID !== undefined &&
      hasActiveSlotWork(runtime, targetSlot, { foreignSessionID, childSessionID })
    ) {
      runtime.enginePool.detachForeign(foreignSessionID, targetSlot.accountKey)
      runtime.enginePool.unbindHost(hostSessionId ?? childSessionID, foreignSessionID, targetSlot.accountKey)
      runtime.toolBridges.deleteFor(targetSlot.accountKey, foreignSessionID)
      dropSessionCatalog(runtime, foreignSessionID, targetSlot.accountKey, true)
      const evicted = evictForeignBinding(runtime, foreignSessionID, childSessionID, targetSlot.accountKey, true)
      if (evicted !== undefined) await evicted
      await closeSessionMcpBridge(runtime, childSessionID)
      await closeSessionMcpBridge(runtime, `${PENDING_SWITCH_PREFIX}${childSessionID}`)
      markForeignSessionTainted(runtime, {
        childSessionID,
        foreignSessionID,
        accountKey: targetSlot.accountKey,
      })
      runtime.enginePool.markAccountPendingRecycle(targetSlot.accountId)
      journal(runtime, {
        event: "session-cancel-timeout-isolated",
        session: childSessionID,
        foreignSession: foreignSessionID,
        deferredSlotRecycle: true,
      })
      return
    }
    await evictRuntimeSlot(runtime, targetSlot, "cancel-timeout")
    return
  }
  if (fallbackClose !== undefined) {
    await fallbackClose().catch((cause: unknown) => {
      journal(runtime, { event: "close-error", detail: cause instanceof Error ? cause.message : String(cause) })
    })
  }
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
    const deltaPrefix = `${foreignID}\0`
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
  runtime.hostDecidedToolCalls.delete(sessionID)
  runtime.journaledReachability.delete(sessionID)
}

export const forgetSession = async (runtime: ProviderRuntime, sessionID: string): Promise<void> => {
  runtime.deletedSessions.add(sessionID)
  runtime.permissionRouter.abortByNativeSession(sessionID)
  await closeSessionMcpBridge(runtime, sessionID)
  await closeSessionMcpBridge(runtime, `${PENDING_SWITCH_PREFIX}${sessionID}`)
  for (const [key, pending] of [...runtime.pendingByRequest.entries()]) {
    if (pending.childSessionID === sessionID) {
      settleRequest(runtime, key, "reject", turnCancelledDetail(runtime, pending.toolCall))
    }
  }
  releaseFsWaiters(runtime, sessionID)
  runtime.foreignReplayChannels.unregister(sessionID)
  const deadlineMs = sessionCancelSettleMs()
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
  evictSessionMaps(runtime, sessionID)
  clearSessionAbortState(runtime, sessionID)
  settleIdle(runtime)
}

export const settleBoundedCancel = async (
  runtime: ProviderRuntime,
  input: {
    readonly runPromise: Promise<void> | undefined
    readonly hostSessionId?: string
    readonly childSessionID: string
    readonly foreignSessionID: string
    readonly turnNumber: number
    readonly turnId: string
    readonly claimSignal: AbortSignal
    readonly streamState: { cancelTimedOut: boolean; controller?: ReadableStreamDefaultController<unknown> }
    readonly disarmForeignTurn: () => void
    readonly emit: unknown
    readonly collectOutcomeNote: unknown
    readonly settled: Promise<void>
    readonly markSettled: () => void
    readonly closeSession: () => Promise<void>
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
  input.streamState.cancelTimedOut = true
  journal(runtime, {
    event: "session-cancel-timeout",
    session: input.childSessionID,
    foreignSession: input.foreignSessionID,
    turn: input.turnNumber,
    deadlineMs,
  })
  input.disarmForeignTurn()
  // ADR-15A / ADR-021: a cancel that outlived the settle deadline still releases
  // any in-flight pre-response MCP bridge RPCs before the transport recycles.
  cancelSessionMcpBridgeInFlight(runtime, input.hostSessionId, input.childSessionID)
  const accountId = runtime.childAccountIds.get(input.childSessionID)
  const scoped = runtime.childAccountIds.has(input.childSessionID)
  cancelTurnPermissions(runtime, input.foreignSessionID, input.childSessionID, input.turnId)
  clearTurnSettledAsks(runtime, input.foreignSessionID, input.turnId, accountId, scoped)
  mapDelete(runtime.turnFrontierIds, `${input.foreignSessionID}:${input.turnNumber}`, accountId, scoped)
  clearTurnSinks(
    runtime,
    input.foreignSessionID,
    input.emit,
    input.collectOutcomeNote,
    (lease) => lease.signal === undefined || lease.signal === input.claimSignal,
    accountId,
    scoped,
  )
  const currentClaim = runtime.inFlight.get(input.childSessionID)
  if (currentClaim?.signal === input.claimSignal) {
    if (currentClaim.turnId !== undefined) {
      runtime.ownershipRegistry.endTurn(input.childSessionID, runtime.options.profile.id, currentClaim.turnId)
    }
    runtime.inFlight.delete(input.childSessionID)
    runtime.admissionAccountIds.delete(input.childSessionID)
  }
  clearClaimedPostAbortWake(runtime, input.childSessionID, input.claimSignal)
  if (runtime.settlingTurns.get(input.childSessionID) === input.settled) {
    runtime.settlingTurns.delete(input.childSessionID)
  }
  input.markSettled()
  try { input.streamState.controller?.close() } catch {}
  await recycleUnresponsiveTransport(
    runtime,
    input.closeSession,
    input.foreignSessionID,
    accountId,
    scoped,
    input.childSessionID,
    input.hostSessionId,
  )
  settleIdle(runtime)
}

export const isDriverIdleForAuthRecycle = (runtime: ProviderRuntime): boolean =>
  runtime.inFlight.size === 0 &&
  runtime.activeStreams.size === 0 &&
  !runtime.foreignReplayChannels.hasPendingOrActive() &&
  runtime.pendingByRequest.size === 0 &&
  runtime.fsGateWaiters.size === 0 &&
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
  releaseFsWaiters(runtime)
  const replayDrained = runtime.foreignReplayChannels.disposeAll()
  for (const [entryKey, foreignSessionID, tracker] of runtime.subagentsByForeign.scopedEntries()) {
    mapDelete(runtime.subagentsByForeign, foreignSessionID, entryKey, entryKey !== undefined)
    const releasing = tracker.release()
    runtime.releasingSubagents.add(releasing)
    void releasing.then(() => runtime.releasingSubagents.delete(releasing))
  }
  const activeTurnCancels = [...runtime.activeForeignTurns.values()]
    .filter((turn) => runtime.inFlight.get(turn.nativeSessionID)?.phase === "compaction")
    .map((turn) => (turn.cancelTurn ? Promise.resolve(turn.cancelTurn()).catch(() => { }) : undefined))
    .filter((entry): entry is Promise<void> => entry !== undefined)
  const bridgesClosed = closeAllMcpBridges(runtime)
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
