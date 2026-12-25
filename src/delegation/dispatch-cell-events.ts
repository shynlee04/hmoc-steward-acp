// Work-owned host `/api/event` channel state machine shared by the active
// dispatch cell and pre-ADR-022 legacy upgrades. One openNativeWorkEvents path
// owns SSE parsing; this module owns singleflight, custody loss and quiescence.
import type { OpenCodeEvent } from "@opencode/client"
import type { DiscoveredEndpoint } from "../opencode/native-host"
import {
  ConsentEndpointUnresolvedError,
  classifyConsentPostError,
  consentPostErrorCode,
} from "../opencode/host-permission"
import { parseDurableSeq } from "../core/interrupt-sequencer"
import { asPlainRecord } from "../protocol/plain-record"
import type { NativeDelegationDriver } from "../opencode/provider-adapter"
import { openNativeWorkEvents, type NativeWorkEventSubscription } from "./work-events"
import {
  evaluateDurableExecutionSequence,
  executionSequenceKindOf,
  isReplayedHostEvent,
  isTrackedLifecycleOrInboxEvent,
  stewardExecutionTrackerFor,
  type StewardExecutionTrackerState,
} from "./steward-execution-tracker"

export type WorkEventIntent = "caller" | "observer"

export interface WorkEventChannelDeps {
  readonly resolveEndpoint: () => Promise<DiscoveredEndpoint | undefined>
  readonly fetch?: typeof globalThis.fetch
  readonly journal?: (entry: Record<string, unknown>) => void
  readonly eventsReopenCooldownMs?: number
  readonly onLifecycleEvent?: (event: unknown) => void
  readonly locationKey?: string
}

export interface WorkEventChannelHooks {
  readonly journal: (entry: Record<string, unknown>) => void
  readonly isQuiescent: () => boolean
  readonly getDeps: () => WorkEventChannelDeps | undefined
  readonly drivers: () => readonly NativeDelegationDriver[]
  // Permission events return true when handled; false leaves terminal dispatch.
  readonly onPermissionEvent: (event: OpenCodeEvent) => boolean
  readonly deliverTerminal: (parentSessionID: string | undefined, childSessionID: string) => void
  readonly interruptSession: (sessionID: string, terminalSeq: number | undefined) => Promise<void> | void
  readonly reconcilePermissions: () => Promise<void>
  readonly noteQuiescence: () => void
}

export interface WorkEventChannel {
  readonly openEvents: (intent?: WorkEventIntent) => Promise<NativeWorkEventSubscription>
  readonly ensureWorkEvents: (intent?: WorkEventIntent) => Promise<void>
  readonly closeEvents: () => Promise<void>
  readonly settleQuiescence: () => void
}

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
const TERMINAL_EVENT = /^session\.execution\.(succeeded|failed|interrupted|cancelled|deleted)$/
const EVENTS_REOPEN_COOLDOWN_MS = 2_000

type OpeningEvents = {
  readonly kind: "opening"
  readonly abort: AbortController
  readonly promise: Promise<NativeWorkEventSubscription>
}

type WorkEventState =
  | { readonly kind: "idle" }
  | OpeningEvents
  | { readonly kind: "ready"; readonly abort: AbortController; readonly subscription: NativeWorkEventSubscription }
  | { readonly kind: "closing"; readonly promise: Promise<void> }
  | {
      readonly kind: "failed"
      readonly error: Error
      readonly at: number
      readonly feed: "never-established" | "established"
      refusal?: Error
    }

export const createWorkEventChannel = (hooks: WorkEventChannelHooks): WorkEventChannel => {
  let events: WorkEventState = { kind: "idle" }
  const establishedFeeds = new WeakSet<AbortController>()

  const eventState = (): WorkEventState => events

  const closeEvents = (): Promise<void> => {
    const previous = events
    if (previous.kind === "closing") return previous.promise
    if (previous.kind !== "opening" && previous.kind !== "ready") return Promise.resolve()
    previous.abort.abort()
    const promise = (async () => {
      const sub = previous.kind === "ready" ? previous.subscription : await previous.promise.catch(() => undefined)
      await sub?.close().catch(() => {})
    })()
    const closingEvent: WorkEventState = { kind: "closing", promise }
    events = closingEvent
    void promise.then(() => {
      if (events === closingEvent) events = { kind: "idle" }
    })
    return promise
  }

  const establishedLossRefusal = (cause: Error): Error => {
    const list = hooks.drivers()
    const nonIdleOwners = list.filter((driver) => !driver.isIdle()).length
    const refusal = new Error(
      "native work event channel: established feed custody withdrawn; cell not quiescent " +
        `(nonIdleOwners=${nonIdleOwners}/${list.length})`,
      { cause },
    )
    refusal.name = "EstablishedFeedCustodyRefusal"
    const code = consentPostErrorCode(cause)
    hooks.journal({
      event: "dispatch-cell.events-refused",
      reason: "established-custody-withdrawn",
      failureClass: classifyConsentPostError(cause),
      ...(code === undefined ? {} : { code }),
      nonIdleOwners,
      owners: list.length,
    })
    return refusal
  }

  const failEvents = (abort: AbortController, cause: unknown): void => {
    if ((events.kind !== "opening" && events.kind !== "ready") || events.abort !== abort) return
    const previous = events
    const error = cause instanceof Error ? cause : new Error("native work event channel unavailable")
    const established = previous.kind === "ready" || establishedFeeds.has(previous.abort)
    const at = Date.now()
    events = { kind: "failed", error, at, feed: established ? "established" : "never-established" }
    hooks.journal({ event: "dispatch-cell.events-failed", at, feed: established ? "established" : "never-established" })
    abort.abort()
    if (previous.kind === "ready") void previous.subscription.close()
    // Established vs never-established is the feed-custody boundary: a
    // validated stream that later dies lost events this non-replaying channel
    // cannot recover (cancel owners, never replay foreign work); an open that
    // never established delivered nothing and withdraws nothing.
    if (established) {
      for (const driver of hooks.drivers()) {
        driver.dropPermissionReplies()
        const cancel = driver.cancelWork
        if (cancel !== undefined) void Promise.resolve(cancel.call(driver)).catch(() => {})
      }
      void hooks.reconcilePermissions().catch(() => {})
    }
    hooks.noteQuiescence()
  }

  let localTrackerState: StewardExecutionTrackerState | undefined
  const standaloneTrackerState = (locationKey: string | undefined): StewardExecutionTrackerState => {
    if (locationKey !== undefined) return stewardExecutionTrackerFor(locationKey)
    localTrackerState ??= {
      runningStewardExecutions: new Set(),
      knownStewardSessions: new Set(),
      durableHighWater: new Map(),
      startedSequences: new Map(),
      terminalSequences: new Map(),
      interruptedSequences: new Map(),
      pendingStartTokens: new Map(),
      pendingPreAdmissionSteers: new Map(),
      nextStartToken: 0,
    }
    return localTrackerState
  }

  const deliverEvent = (event: OpenCodeEvent): void => {
    const isReplayed = isReplayedHostEvent(event)
    const parsedSeq = parseDurableSeq(event)
    if (isReplayed || parsedSeq.kind === "invalid") return
    if (hooks.onPermissionEvent(event)) return
    const deps = hooks.getDeps()
    if (deps?.onLifecycleEvent !== undefined) {
      if (isTrackedLifecycleOrInboxEvent(event)) {
        try {
          deps.onLifecycleEvent(event)
        } catch {}
      }
      return
    }
    const data = asPlainRecord(event.data)
    const childSessionID = asString(data?.sessionID)
    const seqKind = executionSequenceKindOf(event.type)
    if (seqKind !== undefined && childSessionID !== undefined) {
      const decision = evaluateDurableExecutionSequence(
        standaloneTrackerState(deps?.locationKey),
        childSessionID,
        seqKind,
        parsedSeq,
        false,
      )
      if (decision.kind === "drop") return
      if (decision.authorizeDurableInterrupt) {
        void Promise.resolve(hooks.interruptSession(childSessionID, decision.seq)).catch(() => {})
      }
      if (TERMINAL_EVENT.test(event.type)) {
        hooks.deliverTerminal(asString(data?.parentID), childSessionID)
      }
      return
    }
    if (TERMINAL_EVENT.test(event.type) && childSessionID !== undefined) {
      hooks.deliverTerminal(asString(data?.parentID), childSessionID)
    }
  }

  const openEvents = (intent: WorkEventIntent = "caller"): Promise<NativeWorkEventSubscription> => {
    const currentEvents = eventState()
    if (currentEvents.kind === "ready") return Promise.resolve(currentEvents.subscription)
    if (currentEvents.kind === "opening") return currentEvents.promise
    if (currentEvents.kind === "closing") return currentEvents.promise.then(() => openEvents(intent))
    if (currentEvents.kind === "failed") {
      if (currentEvents.feed === "established") {
        // Established loss is unrecoverable custody on a non-replaying
        // channel: only quiescence unlatches it, never an implicit re-open.
        if (!hooks.isQuiescent()) {
          currentEvents.refusal ??= establishedLossRefusal(currentEvents.error)
          return Promise.reject(currentEvents.refusal)
        }
        hooks.noteQuiescence()
        if (intent === "observer") return Promise.reject(new Error("native work event channel unavailable"))
      } else if (Date.now() - currentEvents.at < (hooks.getDeps()?.eventsReopenCooldownMs ?? EVENTS_REOPEN_COOLDOWN_MS)) {
        // Anti-hammer cooldown: a never-established failure is local, so the
        // next caller waits out the floor instead of replaying the cached error.
        return Promise.reject(currentEvents.error)
      } else {
        hooks.journal({ event: "dispatch-cell.events-reopen", failedAt: currentEvents.at })
      }
    }
    const openingDeps = hooks.getDeps()
    if (openingDeps === undefined) return Promise.reject(new Error("native work event channel unavailable"))
    const abort = new AbortController()
    const promise = (async () => {
      let cancelResolution = () => {}
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancelResolution = () => reject(new Error("native work event channel cancelled"))
        abort.signal.addEventListener("abort", cancelResolution, { once: true })
      })
      const endpoint = await Promise.race([openingDeps.resolveEndpoint(), cancelled])
        .finally(() => abort.signal.removeEventListener("abort", cancelResolution))
      if (abort.signal.aborted) throw new Error("native work event channel cancelled")
      if (endpoint === undefined) {
        throw new ConsentEndpointUnresolvedError(
          "native work event channel: no host service endpoint resolved",
        )
      }
      const sub = await openNativeWorkEvents(endpoint, {
        signal: abort.signal,
        onEvent: deliverEvent,
        onEstablished: () => establishedFeeds.add(abort),
        onDisconnect: (error) => failEvents(abort, error),
        fetch: openingDeps.fetch,
      })
      const state = eventState()
      if (state.kind !== "opening" || state.abort !== abort || abort.signal.aborted) {
        void sub.close()
        throw new Error("native work event channel cancelled")
      }
      events = { kind: "ready", abort, subscription: sub }
      if (hooks.isQuiescent()) void closeEvents()
      return sub
    })().catch((error: unknown) => {
      if (!abort.signal.aborted) failEvents(abort, error)
      throw error
    })
    events = { kind: "opening", abort, promise }
    return promise
  }

  const ensureWorkEvents = async (intent: WorkEventIntent = "caller"): Promise<void> => {
    const sub = await openEvents(intent)
    if (events.kind !== "ready" || events.subscription !== sub) {
      throw new Error("native work event channel unavailable")
    }
  }

  const settleQuiescence = (): void => {
    if (!hooks.isQuiescent()) return
    if (events.kind === "failed") {
      hooks.journal({ event: "dispatch-cell.events-unlatched", feed: events.feed })
      events = { kind: "idle" }
    }
    void closeEvents()
  }

  return { openEvents, ensureWorkEvents, closeEvents, settleQuiescence }
}
