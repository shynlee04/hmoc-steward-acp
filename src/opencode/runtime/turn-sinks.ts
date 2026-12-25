import { mapDelete, mapGet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

type TurnSinkLease = { readonly turnId: string; readonly generation?: number; readonly signal?: AbortSignal }

export const clearTurnSinks = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  emit: unknown,
  collectOutcomeNote: unknown,
  expected?: string | AbortSignal | ((lease: TurnSinkLease) => boolean),
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const sinkMatches = mapGet(runtime.sinks, foreignSessionID, accountId, scoped) === emit
  if (sinkMatches) {
    mapDelete(runtime.sinks, foreignSessionID, accountId, scoped)
    mapDelete(runtime.turnAcceptance, foreignSessionID, accountId, scoped)
  }
  if (mapGet(runtime.noteCollectors, foreignSessionID, accountId, scoped) === collectOutcomeNote) {
    mapDelete(runtime.noteCollectors, foreignSessionID, accountId, scoped)
  }
  const activeLease = mapGet(runtime.activeOwnershipTurns, foreignSessionID, accountId, scoped)
  if (activeLease === undefined) return
  let leaseMatches: boolean
  if (typeof expected === "string") leaseMatches = activeLease.turnId === expected
  else if (typeof expected === "function") leaseMatches = expected(activeLease)
  else if (expected !== undefined) leaseMatches = activeLease.signal === expected
  else leaseMatches = sinkMatches
  if (!leaseMatches) return
  mapDelete(runtime.activeOwnershipTurns, foreignSessionID, accountId, scoped)
  runtime.ownershipRegistry.endTurn(activeLease.childSessionID, runtime.options.profile.id, activeLease.turnId)
}
