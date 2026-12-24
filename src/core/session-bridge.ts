import type {
  CanonicalConfigOption,
  CanonicalNewSessionRequest,
  CanonicalNewSessionResponse,
  CanonicalPromptRequest,
  CanonicalResumeSessionRequest,
  CanonicalResumeSessionResponse,
  CanonicalSessionId,
  CanonicalSessionUpdate,
  CanonicalSetConfigOptionRequest,
  CanonicalTurnSettlement,
} from "../protocol/canonical"

export type CanonicalPromptReceipt =
  | { readonly kind: "inserted"; readonly messageId: string }
  | { readonly kind: "dispatched" }

export interface CanonicalSessionClient<
  SessionInput = undefined,
  NewResult extends CanonicalNewSessionResponse = CanonicalNewSessionResponse,
  ResumeResult extends CanonicalResumeSessionResponse = CanonicalResumeSessionResponse,
  TurnResult extends CanonicalTurnSettlement = CanonicalTurnSettlement,
  ConfigContext = undefined,
> {
  newSession(request: CanonicalNewSessionRequest, input?: SessionInput): Promise<NewResult>
  resumeSession(request: CanonicalResumeSessionRequest, input?: SessionInput): Promise<ResumeResult>
  prompt(request: CanonicalPromptRequest, signal?: AbortSignal): Promise<CanonicalPromptReceipt>
  nextUpdate(sessionId: CanonicalSessionId): Promise<CanonicalSessionUpdate>
  settleTurn(sessionId: CanonicalSessionId): Promise<TurnResult>
  cancelSession(sessionId: CanonicalSessionId): Promise<void>
  setConfigOption(request: CanonicalSetConfigOptionRequest, context?: ConfigContext): Promise<readonly CanonicalConfigOption[]>
  close(): Promise<void>
}

export type SessionBridgeFailure =
  | { readonly kind: "unauthorized"; readonly reason: string }
  | { readonly kind: "already-bound"; readonly foreignSessionId: CanonicalSessionId }
  | { readonly kind: "session-mismatch"; readonly expected: CanonicalSessionId; readonly received: CanonicalSessionId }
  | { readonly kind: "turn-busy"; readonly sessionId: CanonicalSessionId }
  | { readonly kind: "no-active-turn"; readonly sessionId: CanonicalSessionId }
  | { readonly kind: "session-not-found"; readonly cause?: unknown }
  | { readonly kind: "transport"; readonly detail: string; readonly cause?: unknown }

export type SessionBridgeResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "refused"; readonly failure: SessionBridgeFailure }

export interface SessionAuthorizationInput {
  readonly hostSessionId: string
  readonly operation: "new" | "resume" | "prompt" | "cancel" | "config"
  readonly foreignSessionId?: CanonicalSessionId
  readonly cwd: string
}

export interface SessionBridgeDeps<
  SessionInput = undefined,
  NewResult extends CanonicalNewSessionResponse = CanonicalNewSessionResponse,
  ResumeResult extends CanonicalResumeSessionResponse = CanonicalResumeSessionResponse,
  TurnResult extends CanonicalTurnSettlement = CanonicalTurnSettlement,
  ConfigContext = undefined,
> {
  readonly client: CanonicalSessionClient<SessionInput, NewResult, ResumeResult, TurnResult, ConfigContext>
  readonly authorize: (input: SessionAuthorizationInput) => Promise<{ readonly kind: "allowed" } | { readonly kind: "refused"; readonly reason: string }>
  readonly onBound?: (input: { readonly hostSessionId: string; readonly foreignSessionId: CanonicalSessionId }) => void | Promise<void>
  readonly onUpdate?: (input: { readonly hostSessionId: string; readonly update: CanonicalSessionUpdate }) => void | Promise<void>
  readonly onSettlement?: (input: { readonly hostSessionId: string; readonly settlement: TurnResult }) => void | Promise<void>
}

interface SessionState {
  foreignSessionId: CanonicalSessionId
  turn?: { readonly state: "awaiting-settlement" | "idle-observed" }
}

type SessionOperationInput = Omit<SessionAuthorizationInput, "operation">

export interface SessionBridge<
  SessionInput = undefined,
  NewResult extends CanonicalNewSessionResponse = CanonicalNewSessionResponse,
  ResumeResult extends CanonicalResumeSessionResponse = CanonicalResumeSessionResponse,
  TurnResult extends CanonicalTurnSettlement = CanonicalTurnSettlement,
  ConfigContext = undefined,
> {
  newSession(input: SessionOperationInput & { readonly request: CanonicalNewSessionRequest; readonly input?: SessionInput; readonly canBind?: () => boolean }): Promise<SessionBridgeResult<NewResult>>
  resumeSession(input: SessionOperationInput & { readonly request: CanonicalResumeSessionRequest; readonly input?: SessionInput }): Promise<SessionBridgeResult<ResumeResult>>
  prompt(input: SessionOperationInput & { readonly request: CanonicalPromptRequest; readonly signal?: AbortSignal; readonly beforeDispatch?: () => void }): Promise<SessionBridgeResult<CanonicalPromptReceipt>>
  nextUpdate(hostSessionId: string): Promise<SessionBridgeResult<CanonicalSessionUpdate>>
  settleTurn(hostSessionId: string): Promise<SessionBridgeResult<TurnResult>>
  cancelSession(input: SessionOperationInput): Promise<SessionBridgeResult<void>>
  setConfigOption(input: SessionOperationInput & { readonly request: CanonicalSetConfigOptionRequest; readonly context?: ConfigContext }): Promise<SessionBridgeResult<readonly CanonicalConfigOption[]>>
  unbind(hostSessionId: string, expectedForeignSessionId?: CanonicalSessionId): void
  rebind(fromHostSessionId: string, toHostSessionId: string): void
  close(): Promise<void>
}

const failureOf = (error: unknown): SessionBridgeFailure => {
  if (typeof error === "object" && error !== null && "failure" in error) {
    const failure: unknown = error.failure
    if (typeof failure === "object" && failure !== null && "kind" in failure) {
      const kind: unknown = failure.kind
      if (kind === "session-not-found") return { kind: "session-not-found", cause: error }
    }
  }
  return { kind: "transport", detail: error instanceof Error ? error.message : String(error), cause: error }
}

const refused = (failure: SessionBridgeFailure): SessionBridgeResult<never> => ({ kind: "refused", failure })
const ok = <T>(value: T): SessionBridgeResult<T> => ({ kind: "ok", value })

export const createSessionBridge = <
  SessionInput = undefined,
  NewResult extends CanonicalNewSessionResponse = CanonicalNewSessionResponse,
  ResumeResult extends CanonicalResumeSessionResponse = CanonicalResumeSessionResponse,
  TurnResult extends CanonicalTurnSettlement = CanonicalTurnSettlement,
  ConfigContext = undefined,
>(
  deps: SessionBridgeDeps<SessionInput, NewResult, ResumeResult, TurnResult, ConfigContext>,
): SessionBridge<SessionInput, NewResult, ResumeResult, TurnResult, ConfigContext> => {
  const sessions = new Map<string, SessionState>()

  const authorize = async (input: SessionAuthorizationInput): Promise<SessionBridgeResult<void>> => {
    try {
      const verdict = await deps.authorize(input)
      return verdict.kind === "allowed" ? ok(undefined) : refused({ kind: "unauthorized", reason: verdict.reason })
    } catch (error) {
      return refused({ kind: "unauthorized", reason: error instanceof Error ? error.message : String(error) })
    }
  }

  const bound = (hostSessionId: string): SessionBridgeResult<SessionState> => {
    const state = sessions.get(hostSessionId)
    return state === undefined
      ? refused({ kind: "session-mismatch", expected: "bound session", received: "unbound" })
      : ok(state)
  }

  const matching = (hostSessionId: string, foreignSessionId: CanonicalSessionId): SessionBridgeResult<SessionState> => {
    const read = bound(hostSessionId)
    if (read.kind === "refused") return read
    if (read.value.foreignSessionId !== foreignSessionId) {
      return refused({ kind: "session-mismatch", expected: read.value.foreignSessionId, received: foreignSessionId })
    }
    return read
  }

  const ownerOfForeign = (foreignSessionId: CanonicalSessionId): string | undefined => {
    for (const [hostSessionId, state] of sessions) {
      if (state.foreignSessionId === foreignSessionId) return hostSessionId
    }
    return undefined
  }

  const attempt = async <T>(run: () => Promise<T>): Promise<SessionBridgeResult<T>> => {
    try { return ok(await run()) } catch (error) { return refused(failureOf(error)) }
  }

  return {
    newSession: async (input) => {
      const admitted = await authorize({ ...input, operation: "new" })
      if (admitted.kind === "refused") return admitted
      const existing = sessions.get(input.hostSessionId)
      if (existing !== undefined) {
        return refused({ kind: "already-bound", foreignSessionId: existing.foreignSessionId })
      }
      const created = await attempt(() => deps.client.newSession(input.request, input.input))
      if (created.kind === "refused") return created
      if (input.canBind?.() === false) return refused({ kind: "unauthorized", reason: "session admission superseded" })
      sessions.set(input.hostSessionId, { foreignSessionId: created.value.sessionId })
      await deps.onBound?.({ hostSessionId: input.hostSessionId, foreignSessionId: created.value.sessionId })
      return created
    },
    resumeSession: async (input) => {
      const admitted = await authorize({ ...input, operation: "resume", foreignSessionId: input.request.sessionId })
      if (admitted.kind === "refused") return admitted
      const existing = sessions.get(input.hostSessionId)
      if (existing !== undefined && existing.foreignSessionId !== input.request.sessionId) {
        return refused({ kind: "session-mismatch", expected: existing.foreignSessionId, received: input.request.sessionId })
      }
      const foreignOwner = ownerOfForeign(input.request.sessionId)
      if (foreignOwner !== undefined && foreignOwner !== input.hostSessionId) {
        return refused({ kind: "session-mismatch", expected: foreignOwner, received: input.hostSessionId })
      }
      const resumed = await attempt(() => deps.client.resumeSession(input.request, input.input))
      if (resumed.kind === "ok") {
        sessions.set(input.hostSessionId, { foreignSessionId: input.request.sessionId })
        if (existing === undefined) {
          await deps.onBound?.({ hostSessionId: input.hostSessionId, foreignSessionId: input.request.sessionId })
        }
      }
      return resumed
    },
    prompt: async (input) => {
      const admitted = await authorize({ ...input, operation: "prompt", foreignSessionId: input.request.sessionId })
      if (admitted.kind === "refused") return admitted
      const current = matching(input.hostSessionId, input.request.sessionId)
      if (current.kind === "refused") return current
      if (current.value.turn !== undefined) return refused({ kind: "turn-busy", sessionId: input.request.sessionId })
      current.value.turn = { state: "awaiting-settlement" }
      const receipt = await attempt(() => {
        input.beforeDispatch?.()
        return deps.client.prompt(input.request, input.signal)
      })
      if (receipt.kind === "refused") current.value.turn = undefined
      return receipt
    },
    nextUpdate: async (hostSessionId) => {
      const current = bound(hostSessionId)
      if (current.kind === "refused") return current
      const update = await attempt(() => deps.client.nextUpdate(current.value.foreignSessionId))
      if (update.kind === "refused") return update
      if (update.value.sessionUpdate === "state_update" && update.value.state === "idle" && current.value.turn !== undefined) {
        current.value.turn = { state: "idle-observed" }
      }
      await deps.onUpdate?.({ hostSessionId, update: update.value })
      return update
    },
    settleTurn: async (hostSessionId) => {
      const current = bound(hostSessionId)
      if (current.kind === "refused") return current
      if (current.value.turn === undefined) return refused({ kind: "no-active-turn", sessionId: current.value.foreignSessionId })
      let settlement: SessionBridgeResult<TurnResult>
      try {
        settlement = await attempt(() => deps.client.settleTurn(current.value.foreignSessionId))
      } finally {
        current.value.turn = undefined
      }
      if (settlement.kind === "ok") {
        await deps.onSettlement?.({ hostSessionId, settlement: settlement.value })
      }
      return settlement
    },
    cancelSession: async (input) => {
      const admitted = await authorize({ ...input, operation: "cancel", foreignSessionId: input.foreignSessionId })
      if (admitted.kind === "refused") return admitted
      const current = matching(input.hostSessionId, input.foreignSessionId ?? "")
      if (current.kind === "refused") return current
      const cancelled = await attempt(() => deps.client.cancelSession(current.value.foreignSessionId))
      return cancelled.kind === "ok" ? ok(undefined) : cancelled
    },
    setConfigOption: async (input) => {
      const admitted = await authorize({ ...input, operation: "config", foreignSessionId: input.request.sessionId })
      if (admitted.kind === "refused") return admitted
      const current = matching(input.hostSessionId, input.request.sessionId)
      if (current.kind === "refused") return current
      return attempt(() => deps.client.setConfigOption(input.request, input.context))
    },
    unbind: (hostSessionId, expectedForeignSessionId) => {
      const current = sessions.get(hostSessionId)
      if (current === undefined) return
      if (expectedForeignSessionId !== undefined && current.foreignSessionId !== expectedForeignSessionId) return
      sessions.delete(hostSessionId)
    },
    rebind: (fromHostSessionId, toHostSessionId) => {
      if (fromHostSessionId === toHostSessionId) return
      const current = sessions.get(fromHostSessionId)
      if (current === undefined) return
      sessions.delete(fromHostSessionId)
      sessions.set(toHostSessionId, current)
    },
    close: () => deps.client.close(),
  }
}
