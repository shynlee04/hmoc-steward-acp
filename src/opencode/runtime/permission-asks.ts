import type { NativeLiveTurn } from "../native-live-turn"
import { journal } from "./journal"
import { pinnedAskId } from "./permission-identity"
import {
  type NativeOutcomeDetail,
  releaseHostCard,
  surfaceOutcomeNote,
  turnCancelledDetail,
} from "./permission-outcomes"
import { accountKeyOf, mapDelete, mapGet, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

export const activePermissionTurn = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  childSessionID: string,
  expectedTurnId?: string,
  accountId?: string,
  scoped = accountId !== undefined || runtime.childAccountIds.has(childSessionID),
): NativeLiveTurn | undefined => {
  if (runtime.closeStarted) return undefined
  const effectiveAccountId = accountId !== undefined ? accountId : runtime.childAccountIds.get(childSessionID)
  const live = mapGet(runtime.activeForeignTurns, foreignSessionID, effectiveAccountId, scoped)
  if (live === undefined || live.nativeSessionID !== childSessionID) return undefined
  if (live.signal?.aborted) return undefined
  if (expectedTurnId !== undefined && String(live.turnId) !== expectedTurnId) return undefined
  return live
}

export const clearTurnSettledAsks = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  turnId?: string,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const targetKey = scoped ? accountKeyOf(accountId) : undefined
  for (const [entryKey, key, entry] of runtime.settledAsks.scopedEntries()) {
    if (
      entry.foreignSessionID === foreignSessionID &&
      (turnId === undefined || entry.turnId === turnId) &&
      (!scoped || entryKey === undefined || entryKey === targetKey)
    ) {
      mapDelete(runtime.settledAsks, key, entryKey, entryKey !== undefined)
    }
  }
  if (turnId !== undefined) {
    for (const noteKey of [...runtime.notedAsks]) {
      if (noteKey.includes(`:${turnId}:`)) runtime.notedAsks.delete(noteKey)
    }
  }
}

export const settleRequest = (
  runtime: ProviderRuntime,
  key: string,
  reply: "once" | "always" | "reject",
  detail?: NativeOutcomeDetail,
): void => {
  const pending = runtime.pendingByRequest.get(key)
  if (pending === undefined) return
  runtime.pendingByRequest.delete(key)
  for (const id of pending.gateWaiters.keys()) {
    runtime.pendingByGate.delete(id)
    releaseHostCard(runtime, pending.childSessionID, id)
  }
  for (const waiter of pending.gateWaiters.values()) waiter({ reply: "reject", source: "policy" })
  const toolCall = pending.toolCall
  surfaceOutcomeNote(runtime, key, `${pending.turnId}:${pending.identity}`, pending.foreignSessionID, detail, pending.accountId, pending.scoped)
  mapSet(
    runtime.settledAsks,
    key,
    {
      foreignSessionID: pending.foreignSessionID,
      turnId: pending.turnId,
      toolCall,
      identity: pending.identity,
      reply,
      ...(detail === undefined ? {} : { detail }),
    },
    pending.accountId,
    pending.scoped,
  )
  journal(runtime, { event: "settled", askId: pinnedAskId(key), toolCall, reply, ...(detail === undefined ? {} : { reason: detail.reason }) })
  for (const waiter of pending.waiters) waiter({ reply, ...(detail === undefined ? {} : { detail }) })
  runtime.notifyIdle()
}

export interface TurnPermissionScope {
  readonly accountId?: string
  readonly scoped?: boolean
  readonly turnGeneration?: number
}

export const cancelTurnPermissions = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  childSessionID: string,
  turnId?: string,
  scope?: TurnPermissionScope,
): void => {
  const effectiveAccountId = scope !== undefined ? scope.accountId : runtime.childAccountIds.get(childSessionID)
  const effectiveScoped = scope !== undefined ? (scope.scoped ?? scope.accountId !== undefined) : runtime.childAccountIds.has(childSessionID)
  const expectedAccountKey = effectiveScoped ? accountKeyOf(effectiveAccountId) : undefined
  for (const [key, pending] of [...runtime.pendingByRequest.entries()]) {
    if (pending.isSubagent === true) continue
    if (pending.foreignSessionID !== foreignSessionID || pending.childSessionID !== childSessionID) continue
    if (turnId !== undefined && pending.turnId !== turnId) continue
    if (scope?.turnGeneration !== undefined && pending.turnGeneration !== scope.turnGeneration) continue
    if (effectiveScoped && pending.scoped === true && accountKeyOf(pending.accountId) !== expectedAccountKey) continue
    settleRequest(runtime, key, "reject", turnCancelledDetail(runtime, pending.toolCall))
  }
  clearTurnSettledAsks(runtime, foreignSessionID, turnId, effectiveAccountId, effectiveScoped)
}
