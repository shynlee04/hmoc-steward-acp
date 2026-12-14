import { randomUUID } from "node:crypto"
import {
  extractUserCorrectionFeedback,
  isHostPermissionOutageError,
  isHostPolicyError,
  isHostRequestAbsentError,
  isTypedUserCorrectionError,
  isTypedUserDeclineError,
} from "./host-permission-errors"

export {
  type ConsentPostFailureClass,
  ConsentPostStatusError,
  ConsentEndpointUnresolvedError,
  classifyConsentPostError,
  consentPostErrorCode,
} from "./host-permission-errors"

import {
  HMOC_GATE_ID_META,
  HMOC_GATE_SOURCE_PREFIX,
  asPlainRecord,
  isNonUserPermissionReplyOrigin,
  qualifiesForDirectAlways,
  type HostPermissionAskedInput,
  type HostPermissionRepliedInput,
  type HostPermissionReplyKind,
  type HostPermissionReplyOrigin,
} from "./host-permission-events"

export {
  HMOC_GATE_ID_META,
  HMOC_GATE_SOURCE_PREFIX,
  dispatchHostPermissionEvent,
  isNonUserPermissionReplyOrigin,
  parseHostPermissionAskedEvent,
  parseHostPermissionRepliedEvent,
  qualifiesForDirectAlways,
  type DirectAlwaysCustodyInput,
  type HostPermissionAskedInput,
  type HostPermissionEventHandlers,
  type HostPermissionRepliedInput,
  type HostPermissionReplyKind,
  type HostPermissionReplyOrigin,
} from "./host-permission-events"

export interface HostPermissionEvaluateInput {
  readonly sessionID?: string
  readonly metadata?: Record<string, unknown>
  readonly effect: string
}

export interface HostPermissionListedRequest {
  readonly id: string
  readonly sessionID: string
  readonly save?: readonly string[]
  readonly source?: { readonly messageID?: string }
  readonly metadata?: Record<string, unknown>
}

export type NativeAskResult =
  | {
      readonly kind: "decided"
      readonly id: string
      readonly effect: "allow" | "deny"
      readonly reply?: "once" | "always"
      readonly source?: "policy" | "user"
      readonly corrected?: boolean
      readonly feedback?: string
    }
  | { readonly kind: "asked"; readonly id: string }
  | { readonly kind: "duplicate"; readonly id: string }

export interface HostPermissionAskInput {
  readonly id: string
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly save?: readonly string[]
  readonly metadata?: Record<string, unknown>
  readonly source?: { readonly type: "tool"; readonly messageID: string; readonly id: string }
}

export interface HostPermissionPort {
  assert(input: {
    readonly sessionID: string
    readonly agent?: string
    readonly action: string
    readonly resources: readonly string[]
    readonly save?: readonly string[]
    readonly metadata?: Record<string, unknown>
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly id: string }
  }): Promise<void>
  reply?(input: {
    readonly sessionID: string
    readonly requestID: string
    readonly decision: HostPermissionReplyKind
    readonly message?: string
  }): Promise<void>
  list?(input: { readonly sessionID: string }): Promise<readonly HostPermissionListedRequest[]>
}

export interface HostPermissionBridgeOptions {
  readonly replyFlushMs?: number
  readonly onReplyFlushTimeout?: (info: {
    readonly gateId: string
    readonly hostRequestID: string
    readonly sessionID: string
    readonly waitMs: number
  }) => void
  readonly onReleaseError?: (info: {
    readonly gateId: string
    readonly hostRequestID: string
    readonly sessionID: string
    readonly error: unknown
  }) => void
}

export interface HostPermissionBridge {
  ask(input: HostPermissionAskInput): Promise<NativeAskResult>
  reject(input: { readonly sessionID: string; readonly requestID: string }): Promise<void>
  observeAsked(event: HostPermissionAskedInput): void
  observeReplied(event: HostPermissionRepliedInput): void
  observeEvaluate(event: HostPermissionEvaluateInput): void
  armEvaluateWitness(): void
  disarmEvaluateWitness(): void
  hasPending(): boolean
  reconcile(sessionIDs?: readonly string[]): Promise<void>
}

export class HostPermissionDeniedError extends Error {
  constructor(cause?: unknown) {
    super("host permission denied", { cause })
    this.name = "HostPermissionDeniedError"
  }
}

type GateCorrelationBase = {
  readonly gateId: string
  readonly sessionID: string
  readonly saveRequested: boolean
  readonly isolatedSourceMessageID: string
  disarmedBeforeEvaluate: boolean
  evaluateObserved: boolean
  policyAutoResolved: boolean
  cancelRequested: boolean
}

type GateCorrelationState =
  | (GateCorrelationBase & { readonly kind: "awaiting-asked" })
  | (GateCorrelationBase & {
      readonly kind: "asked"
      readonly hostRequestID: string
      readonly observedSourceMessageID?: string
      readonly hostSaveAllowed: boolean
      readonly hostRequiredFresh: boolean
      released: boolean
      releasePromise?: Promise<void>
      reply?: HostPermissionReplyKind
      replyOrigin?: HostPermissionReplyOrigin
      resolveReply?: (reply: HostPermissionReplyKind) => void
    })

const DEFAULT_REPLY_FLUSH_MS = 150

export const createHostPermissionBridge = (
  port: HostPermissionPort,
  options?: HostPermissionBridgeOptions,
): HostPermissionBridge => {
  const replyFlushMs = options?.replyFlushMs ?? DEFAULT_REPLY_FLUSH_MS
  const gatesByNonce = new Map<string, GateCorrelationState>()
  const activeByGateId = new Map<string, Set<string>>()
  const nonceByHostRequest = new Map<string, string>()
  let evaluateWitnessDisarmed = false

  const canReleaseSafely = async (
    state: Extract<GateCorrelationState, { readonly kind: "asked" }>,
  ): Promise<"release" | "absent" | "keep"> => {
    if (state.observedSourceMessageID === state.isolatedSourceMessageID) return "release"
    if (port.list === undefined) return "keep"
    let pending: readonly HostPermissionListedRequest[]
    try {
      pending = await port.list({ sessionID: state.sessionID })
    } catch {
      return "keep"
    }
    const self = pending.find((item) => item.id === state.hostRequestID)
    if (self === undefined) return "absent"
    if (self.source?.messageID === state.isolatedSourceMessageID) return "release"
    const effectiveSource = self.source?.messageID ?? state.observedSourceMessageID
    if (effectiveSource !== undefined) return "keep"
    if (pending.some((item) => item.id !== state.hostRequestID)) return "keep"
    for (const other of gatesByNonce.values()) {
      if (other.sessionID === state.sessionID && other.kind === "awaiting-asked" && other.isolatedSourceMessageID !== state.isolatedSourceMessageID) {
        return "keep"
      }
    }
    return "release"
  }

  const releaseOnce = (state: Extract<GateCorrelationState, { readonly kind: "asked" }>): Promise<void> => {
    if (state.released || state.reply !== undefined) return Promise.resolve()
    const replyFn = port.reply
    if (replyFn === undefined) return Promise.resolve()
    // Concurrent callers (cancel, reconcile, close) await the same in-flight
    // release instead of racing a second reject onto the host card.
    if (state.releasePromise !== undefined) return state.releasePromise
    state.releasePromise = (async () => {
      try {
        const custody = await canReleaseSafely(state)
        if (custody === "absent") {
          state.released = true
          return
        }
        if (custody === "keep") return
        // A user/policy reply can land while `port.list` custody inspection
        // awaited above; that reply owns the card, so never answer it twice.
        if (state.reply !== undefined || state.released) return
        try {
          await replyFn({ sessionID: state.sessionID, requestID: state.hostRequestID, decision: "reject" })
          state.released = true
        } catch (error) {
          if (isHostRequestAbsentError(error)) {
            state.released = true
            return
          }
          options?.onReleaseError?.({
            gateId: state.gateId,
            hostRequestID: state.hostRequestID,
            sessionID: state.sessionID,
            error,
          })
        }
      } finally {
        state.releasePromise = undefined
      }
    })()
    return state.releasePromise
  }

  const promoteToAsked = (
    nonce: string,
    state: Extract<GateCorrelationState, { readonly kind: "awaiting-asked" }>,
    hostRequestID: string,
    observedSourceMessageID?: string,
    hostSaveAllowed = false,
    hostRequiredFresh = false,
  ): Extract<GateCorrelationState, { readonly kind: "asked" }> => {
    const askedState: Extract<GateCorrelationState, { readonly kind: "asked" }> = {
      kind: "asked",
      gateId: state.gateId,
      sessionID: state.sessionID,
      saveRequested: state.saveRequested,
      isolatedSourceMessageID: state.isolatedSourceMessageID,
      disarmedBeforeEvaluate: state.disarmedBeforeEvaluate,
      evaluateObserved: state.evaluateObserved,
      policyAutoResolved: state.policyAutoResolved,
      cancelRequested: state.cancelRequested,
      hostRequestID,
      ...(observedSourceMessageID === undefined ? {} : { observedSourceMessageID }),
      hostSaveAllowed,
      hostRequiredFresh,
      released: false,
    }
    gatesByNonce.set(nonce, askedState)
    nonceByHostRequest.set(hostRequestID, nonce)
    return askedState
  }

  const reconcile = async (sessionIDs?: readonly string[]): Promise<void> => {
    if (port.list === undefined) return
    const filter = sessionIDs === undefined ? undefined : new Set(sessionIDs)
    const sessions = new Set<string>()
    for (const state of gatesByNonce.values()) {
      if (filter !== undefined && !filter.has(state.sessionID)) continue
      if (state.kind === "awaiting-asked" || (state.cancelRequested && !state.released && state.reply === undefined)) {
        sessions.add(state.sessionID)
      }
    }
    if (sessions.size === 0) return
    const releases: Promise<void>[] = []
    for (const sessionID of sessions) {
      const pending = await port.list({ sessionID }).catch(() => undefined)
      if (pending === undefined) continue
      const pendingIds = new Set(pending.map((item) => item.id))
      for (const state of gatesByNonce.values()) {
        if (state.sessionID === sessionID && state.kind === "asked" && state.cancelRequested && !state.released && !pendingIds.has(state.hostRequestID)) {
          state.released = true
        }
      }
      for (const item of pending) {
        const meta = asPlainRecord(item.metadata)
        const metaNonce = typeof meta?.[HMOC_GATE_ID_META] === "string" && meta[HMOC_GATE_ID_META] !== "" ? meta[HMOC_GATE_ID_META] : undefined
        const nonce = metaNonce ?? nonceByHostRequest.get(item.id)
        if (nonce === undefined) continue
        const state = gatesByNonce.get(nonce)
        if (state === undefined || state.sessionID !== sessionID) continue
        if (state.kind === "awaiting-asked") {
          const asked = promoteToAsked(
            nonce,
            state,
            item.id,
            item.source?.messageID,
            Array.isArray(item.save) && item.save.length > 0,
            meta?.required === true,
          )
          if (asked.cancelRequested) releases.push(releaseOnce(asked))
        } else if (state.cancelRequested && !state.released) {
          releases.push(releaseOnce(state))
        }
      }
    }
    if (releases.length > 0) await Promise.all(releases)
  }

  const waitForReplyFlush = (state: Extract<GateCorrelationState, { readonly kind: "asked" }>): Promise<void> => {
    if (state.reply !== undefined || replyFlushMs <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (state.resolveReply === onReply) state.resolveReply = undefined
        options?.onReplyFlushTimeout?.({
          gateId: state.gateId,
          hostRequestID: state.hostRequestID,
          sessionID: state.sessionID,
          waitMs: replyFlushMs,
        })
        resolve()
      }, replyFlushMs)
      const onReply = (): void => {
        clearTimeout(timer)
        resolve()
      }
      state.resolveReply = onReply
    })
  }

  return {
    ask: async (input) => {
      const nonce = randomUUID()
      const isolatedSourceMessageID = input.source?.messageID ?? `${HMOC_GATE_SOURCE_PREFIX}${nonce}`
      const askSource = input.source ?? { type: "tool" as const, messageID: isolatedSourceMessageID, id: nonce }
      const awaitingState: Extract<GateCorrelationState, { readonly kind: "awaiting-asked" }> = {
        kind: "awaiting-asked",
        gateId: input.id,
        sessionID: input.sessionID,
        saveRequested: Boolean(input.save && input.save.length > 0),
        isolatedSourceMessageID,
        disarmedBeforeEvaluate: evaluateWitnessDisarmed,
        evaluateObserved: false,
        policyAutoResolved: false,
        cancelRequested: false,
      }
      gatesByNonce.set(nonce, awaitingState)
      let activeNonces = activeByGateId.get(input.id)
      if (activeNonces === undefined) activeByGateId.set(input.id, activeNonces = new Set())
      activeNonces.add(nonce)
      try {
        await port.assert({
          sessionID: input.sessionID,
          ...(input.agent === undefined ? {} : { agent: input.agent }),
          action: input.action,
          resources: input.resources,
          ...(input.save === undefined ? {} : { save: input.save }),
          metadata: { ...(input.metadata ?? {}), [HMOC_GATE_ID_META]: nonce },
          source: askSource,
        })
        const current = gatesByNonce.get(nonce)
        if (current === undefined || current.kind === "awaiting-asked") {
          return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "policy" }
        }
        await waitForReplyFlush(current)
        if (current.reply === "reject") {
          return { kind: "decided", id: input.id, effect: "deny", source: "user" }
        }
        const disarmedUnwitnessed = evaluateWitnessDisarmed || (current.disarmedBeforeEvaluate && !current.evaluateObserved)
        const effectiveAutoResolved = current.policyAutoResolved || disarmedUnwitnessed
        const directAlways = qualifiesForDirectAlways({
          evaluateObserved: current.evaluateObserved,
          hostSaveAllowed: current.hostSaveAllowed,
          hostRequiredFresh: current.hostRequiredFresh,
          evaluateWitnessDisarmed: disarmedUnwitnessed,
          autoResolved: effectiveAutoResolved,
          saveRequested: current.saveRequested,
          reply: current.reply,
          replyOrigin: current.replyOrigin,
        })
        const nonUserOrigin =
          effectiveAutoResolved || isNonUserPermissionReplyOrigin(current.replyOrigin)
        return {
          kind: "decided",
          id: input.id,
          effect: "allow",
          reply: directAlways ? "always" : "once",
          source: nonUserOrigin ? "policy" : "user",
        }
      } catch (error) {
        if (isHostPermissionOutageError(error)) throw error
        if (isTypedUserCorrectionError(error)) {
          const feedback = extractUserCorrectionFeedback(error)
          return {
            kind: "decided",
            id: input.id,
            effect: "deny",
            source: "user",
            corrected: true,
            ...(feedback === undefined ? {} : { feedback }),
          }
        }
        if (isTypedUserDeclineError(error)) {
          return { kind: "decided", id: input.id, effect: "deny", source: "user" }
        }
        if (isHostPolicyError(error)) throw new HostPermissionDeniedError(error)
        throw error
      } finally {
        const finalState = gatesByNonce.get(nonce)
        gatesByNonce.delete(nonce)
        if (finalState?.kind === "asked" && nonceByHostRequest.get(finalState.hostRequestID) === nonce) {
          nonceByHostRequest.delete(finalState.hostRequestID)
        }
        const registered = activeByGateId.get(input.id)
        if (registered !== undefined) {
          registered.delete(nonce)
          if (registered.size === 0) activeByGateId.delete(input.id)
        }
      }
    },
    reject: async ({ sessionID, requestID: gateId }) => {
      const nonces = activeByGateId.get(gateId)
      if (nonces === undefined) return
      const releases: Promise<void>[] = []
      let needsReconcile = false
      for (const nonce of [...nonces]) {
        const state = gatesByNonce.get(nonce)
        if (state === undefined || state.sessionID !== sessionID) continue
        state.cancelRequested = true
        if (state.kind === "awaiting-asked") {
          needsReconcile = true
          continue
        }
        releases.push(releaseOnce(state))
      }
      if (needsReconcile) releases.push(reconcile([sessionID]))
      if (releases.length > 0) await Promise.all(releases)
    },
    observeAsked: (event) => {
      if (event.gateId === undefined) return
      const state = gatesByNonce.get(event.gateId)
      if (state === undefined || state.sessionID !== event.sessionID || state.kind !== "awaiting-asked") return
      const askedState = promoteToAsked(
        event.gateId,
        state,
        event.requestID,
        event.sourceMessageID,
        event.hostSaveAllowed === true,
        event.hostRequiredFresh === true,
      )
      if (askedState.cancelRequested) void releaseOnce(askedState)
    },
    observeReplied: (event) => {
      const nonce = nonceByHostRequest.get(event.requestID)
      if (nonce === undefined) return
      const state = gatesByNonce.get(nonce)
      if (state === undefined || state.kind !== "asked") return
      if (event.sessionID !== undefined && event.sessionID !== state.sessionID) return
      if (state.reply !== undefined) return
      state.reply = event.reply
      state.replyOrigin = event.origin
      if (event.reply === "always" && isNonUserPermissionReplyOrigin(event.origin)) state.policyAutoResolved = true
      const waiter = state.resolveReply
      state.resolveReply = undefined
      waiter?.(event.reply)
    },
    observeEvaluate: (event) => {
      const meta = asPlainRecord(event.metadata)
      const nonce = typeof meta?.[HMOC_GATE_ID_META] === "string" ? meta[HMOC_GATE_ID_META] : undefined
      if (nonce === undefined) return
      const state = gatesByNonce.get(nonce)
      if (state === undefined) return
      if (event.sessionID !== undefined && event.sessionID !== state.sessionID) return
      state.evaluateObserved = true
      if (event.effect === "allow") state.policyAutoResolved = true
    },
    armEvaluateWitness: () => {
      evaluateWitnessDisarmed = false
    },
    disarmEvaluateWitness: () => {
      evaluateWitnessDisarmed = true
      for (const state of gatesByNonce.values()) {
        if (!state.evaluateObserved) state.disarmedBeforeEvaluate = true
      }
    },
    hasPending: () => gatesByNonce.size > 0,
    reconcile,
  }
}
