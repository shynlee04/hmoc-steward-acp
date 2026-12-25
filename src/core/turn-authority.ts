export interface TurnKey {
  readonly sessionID: string
  readonly generation: number
  readonly turnId: string
}

export type EndState = "superseded" | "cancelled" | "timed_out" | "settled"

export interface TurnAuthority extends TurnKey {
  readonly state: "active" | EndState
  readonly attemptId?: string
}

export class TurnAuthorityRevokedError extends Error {
  readonly key: TurnKey
  readonly reason: string

  constructor(key: TurnKey, reason = "turn authority revoked") {
    super(`native delegation: turn authority revoked for ${key.sessionID} (gen=${key.generation}, turn=${key.turnId}): ${reason}`)
    this.name = "TurnAuthorityRevokedError"
    this.key = key
    this.reason = reason
  }
}

export const createTurnAuthority = (key: TurnKey, attemptId?: string): TurnAuthority => ({
  sessionID: key.sessionID,
  generation: key.generation,
  turnId: key.turnId,
  state: "active",
  ...(attemptId === undefined ? {} : { attemptId }),
})

export const owns = (
  current: TurnAuthority | undefined,
  key: TurnKey,
  attemptId?: string,
): boolean =>
  current !== undefined &&
  current.state === "active" &&
  current.sessionID === key.sessionID &&
  current.generation === key.generation &&
  current.turnId === key.turnId &&
  (attemptId === undefined || current.attemptId === attemptId)

export const end = (
  current: TurnAuthority,
  key: TurnKey,
  reason: EndState,
  attemptId?: string,
): TurnAuthority => {
  if (!owns(current, key, attemptId)) return current
  return {
    sessionID: current.sessionID,
    generation: current.generation,
    turnId: current.turnId,
    state: reason,
    ...(current.attemptId === undefined ? {} : { attemptId: current.attemptId }),
  }
}
