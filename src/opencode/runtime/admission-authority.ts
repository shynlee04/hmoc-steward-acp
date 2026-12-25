import { TurnAuthorityRevokedError, type EndState, type TurnKey } from "../../core/turn-authority"
import type { SessionOwnershipRegistry } from "./session-ownership"

export interface TurnAuthorityGuard {
  readonly checkAuthority: () => boolean
  readonly turnKey: TurnKey
  readonly pendingSwitchKey?: string
}

export interface TurnAuthorityHandle {
  readonly key: TurnKey
  readonly attemptId: string
  owns(): boolean
  ownsForCancelEvidence(): boolean
  revoke(reason: EndState): void
  require(stage: string): void
  guard(pendingSwitchKey?: string): TurnAuthorityGuard
}

export const allocateAdmissionAuthority = (
  registry: Pick<
    SessionOwnershipRegistry,
    "allocateTurnAuthority" | "ownsTurnAuthority" | "endTurnAuthority" | "currentTurnAuthority"
  >,
  sessionID: string,
  turnId: string,
  attemptId: string,
): TurnAuthorityHandle => {
  const allocated = registry.allocateTurnAuthority(sessionID, turnId, attemptId)
  const key: TurnKey = {
    sessionID: allocated.sessionID,
    generation: allocated.generation,
    turnId: allocated.turnId,
  }
  const owns = (): boolean => registry.ownsTurnAuthority(key, attemptId)
  const ownsForCancelEvidence = (): boolean => {
    if (owns()) return true
    const current = registry.currentTurnAuthority(sessionID)
    return (
      current !== undefined &&
      current.state === "cancelled" &&
      current.sessionID === key.sessionID &&
      current.generation === key.generation &&
      current.turnId === key.turnId &&
      current.attemptId === attemptId
    )
  }
  const revoke = (reason: EndState): void => {
    registry.endTurnAuthority(key, reason, attemptId)
  }
  const require = (stage: string): void => {
    if (!owns()) throw new TurnAuthorityRevokedError(key, stage)
  }
  const guard = (pendingSwitchKey?: string): TurnAuthorityGuard => ({
    checkAuthority: owns,
    turnKey: key,
    ...(pendingSwitchKey === undefined ? {} : { pendingSwitchKey }),
  })
  return { key, attemptId, owns, ownsForCancelEvidence, revoke, require, guard }
}

export const cancelEvidenceGuard = (
  authority: TurnAuthorityHandle,
  pendingSwitchKey?: string,
): TurnAuthorityGuard => ({
  checkAuthority: authority.ownsForCancelEvidence,
  turnKey: authority.key,
  ...(pendingSwitchKey === undefined ? {} : { pendingSwitchKey }),
})

const signalAuthorities = new WeakMap<AbortSignal, TurnAuthorityHandle>()

export const registerSignalAuthority = (signal: AbortSignal, authority: TurnAuthorityHandle): void => {
  signalAuthorities.set(signal, authority)
}

export const authorityForSignal = (signal: AbortSignal): TurnAuthorityHandle | undefined =>
  signalAuthorities.get(signal)

