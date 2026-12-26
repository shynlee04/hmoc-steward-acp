import type { EnginePoolSlot } from "./engine-pool"
import { accountKeyOf, mapGet, mapHas } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

export interface SlotWorkExclusion {
  readonly childSessionID?: string
  readonly foreignSessionID?: string
}

const belongsToSlot = (
  runtime: ProviderRuntime,
  slot: EnginePoolSlot,
  foreignId: string,
  accountKey: string | undefined,
  singleSlot: boolean,
): boolean => {
  const ownerSlot = runtime.enginePool.slotForForeign(foreignId, accountKey)
  if (ownerSlot !== undefined) return ownerSlot === slot
  if (accountKey !== undefined) return accountKey === slot.accountKey
  return mapHas(runtime.sessionAccountIds, foreignId)
    ? mapGet(runtime.sessionAccountIds, foreignId) === slot.accountId
    : singleSlot
}

const matchesAdmissionAccount = (
  runtime: ProviderRuntime,
  slot: EnginePoolSlot,
  childSessionID: string,
  singleSlot: boolean,
): boolean =>
  runtime.admissionAccountIds.has(childSessionID)
    ? runtime.admissionAccountIds.get(childSessionID) === slot.accountId
    : singleSlot

export const hasActiveSlotWork = (
  runtime: ProviderRuntime,
  slot: EnginePoolSlot,
  exclude?: SlotWorkExclusion,
): boolean => {
  if (slot.sessionStarting !== undefined) return true

  const singleSlot = runtime.enginePool.liveSlots().length <= 1
  const excludedChild = exclude?.childSessionID
  const excludedForeign = exclude?.foreignSessionID

  for (const [entryKey, foreignId, turn] of runtime.activeForeignTurns.scopedEntries()) {
    if (foreignId === excludedForeign || turn.nativeSessionID === excludedChild) continue
    if (belongsToSlot(runtime, slot, foreignId, entryKey, singleSlot)) return true
  }

  for (const pending of runtime.pendingByRequest.values()) {
    if (pending.foreignSessionID === excludedForeign || pending.childSessionID === excludedChild) continue
    const key = pending.scoped ? accountKeyOf(pending.accountId) : undefined
    if (belongsToSlot(runtime, slot, pending.foreignSessionID, key, singleSlot)) return true
  }

  for (const [childId, claim] of runtime.inFlight.entries()) {
    if (childId === excludedChild && (excludedForeign !== undefined || claim.phase === "admission")) {
      continue
    }
    if (matchesAdmissionAccount(runtime, slot, childId, singleSlot)) return true
  }

  for (const childId of runtime.admissionPreempters.keys()) {
    if (childId === excludedChild) continue
    if (matchesAdmissionAccount(runtime, slot, childId, singleSlot)) return true
  }

  if (runtime.permissionRouter.hasPending()) {
    for (const [entryKey, subId, route] of runtime.subagentSessionToParent.scopedEntries()) {
      if (route.parentForeignSessionId === excludedForeign) continue
      const parentChildId = runtime.foreignToChild.getFor(entryKey ?? slot.accountKey, route.parentForeignSessionId)
      if (excludedChild !== undefined && parentChildId === excludedChild) continue
      if (!belongsToSlot(runtime, slot, route.parentForeignSessionId, entryKey, singleSlot)) continue
      if (runtime.permissionRouter.isRouteActive(subId, entryKey, entryKey !== undefined)) return true
    }
  }

  for (const flight of runtime.parkedFlights.activeEntries()) {
    if (flight.identity.childSessionID === excludedChild || flight.foreignSessionID === excludedForeign) continue
    if (belongsToSlot(runtime, slot, flight.foreignSessionID, flight.identity.normalizedAccountId, singleSlot)) {
      return true
    }
  }

  for (const fid of slot.attached) {
    if (fid === excludedForeign) continue
    const siblingChild = runtime.foreignToChild.getFor(slot.accountKey, fid)
    if (excludedChild !== undefined && siblingChild === excludedChild) continue
    if (runtime.compactionLocks.hasFor(slot.accountKey, fid)) return true
    if (siblingChild === undefined) continue
    if (runtime.settlingTurns.has(siblingChild)) return true
    const replay = runtime.foreignReplayChannels.get(siblingChild)
    if (replay !== undefined && !replay.isSettled() && !replay.isDisposed()) return true
    const ownership = runtime.ownershipRegistry.activeStateOf(siblingChild)
    if (
      ownership !== undefined &&
      (ownership.activeTurn?.harness === runtime.options.profile.id ||
        ownership.foreignExecuted.size > 0 ||
        ownership.foregroundSubagents.size > 0)
    ) {
      return true
    }
    if (runtime.ownershipRegistry.isBackgroundSubagent(siblingChild)) return true
  }

  return false
}
