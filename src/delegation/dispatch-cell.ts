// MH-23: provider dispatch cell preserving Location+provider identity across
// plugin reloads. Backed by a versioned state bag + mutable `impl` table on
// `globalThis.__hmocStewardDispatchCellsV1` so host-cached `language` routes
// through the latest snapshot's methods while preserving reference identity.
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { OpenCodeEvent } from "@opencode/client"
import { asPlainRecord } from "../protocol/plain-record"
import type { DiscoveredEndpoint } from "../opencode/native-host"
import {
  ConsentEndpointUnresolvedError,
  classifyConsentPostError,
  consentPostErrorCode,
  dispatchHostPermissionEvent,
  type HostPermissionBridge,
} from "../opencode/host-permission"
import { openNativeWorkEvents } from "./work-events"
import type { NativeWorkEventSubscription } from "./work-events"
import { NATIVE_DELEGATION_KIND_HEADER } from "../opencode/provider-adapter"
import type {
  HostPermissionAsked,
  HostPermissionEvaluate,
  HostPermissionReply,
  NativeChildInspection,
  NativeDelegationDriver,
} from "../opencode/provider-adapter"
import type { NativeCheckpoint } from "../opencode/native-checkpoint"
import { parseDurableSeq } from "../core/interrupt-sequencer"
import { createDispatchCellTrampoline, upgradeLegacyDispatchCell } from "./dispatch-cell-upgrade"
import {
  evaluateDurableExecutionSequence,
  executionSequenceKindOf,
  isReplayedHostEvent,
  isTrackedLifecycleOrInboxEvent,
  stewardExecutionTrackerFor,
  type StewardExecutionTrackerState,
} from "./steward-execution-tracker"

export interface DispatchLocation {
  readonly directory: string
  readonly workspaceID?: string
}

// The generation's delegation ports the cell needs for control-plane truth.
// `driver` is the generation's work owner for this provider.
export interface DispatchGeneration {
  readonly driver: NativeDelegationDriver
  readonly authEpochSink?: (harnessId: string, authEpoch: number) => void | Promise<void>
  // Gen-stable enablement: the host hook hands out one language object for the
  // provider across reloads, so the disabled verdict must be read live from the
  // currently adopted generation, never frozen into a Gen-1 closure.
  readonly resolveEnabled?: () => boolean
  readonly harnessId?: string
}

// Wiring the composition root supplies each generation.
// `resolveEndpoint`/`fetch` are used for the work-owned channel — all remain
// live-callable past teardown (unscoped host call ports).
// `journal` is the bridge-log sink: every dispatch-cell lifecycle transition
// (adopt/retire/forget/events) is observable on it.
export interface DispatchCellDeps {
  readonly resolveEndpoint: () => Promise<DiscoveredEndpoint | undefined>
  readonly fetch?: typeof globalThis.fetch
  readonly journal?: (entry: Record<string, unknown>) => void
  readonly permissionBridge?: Partial<Pick<HostPermissionBridge, "observeAsked" | "observeReplied" | "observeEvaluate" | "armEvaluateWitness" | "disarmEvaluateWitness" | "hasPending" | "reconcile">>
  // Anti-hammer bound between open attempts on a NEVER-ESTABLISHED failed
  // feed (events failed with `feed: "never-established"`). An established
  // feed's loss stays quiescence-only — custody is unrecoverable, so it
  // never re-opens regardless of this bound.
  readonly eventsReopenCooldownMs?: number
  readonly onLifecycleEvent?: (event: unknown) => void
  readonly locationKey?: string
}

// Who asks for the work-owned event channel. A real request "caller" is
// the only intent a cleared established-loss latch may mint a fresh feed
// for; internal upkeep ("observer" — retire's keep-alive, teardown
// warm-up) reconciles litter and unlatches but never becomes that
// implicit re-open.
export type WorkEventIntent = "caller" | "observer"

export interface ProviderDispatchCell {
  readonly provider: string
  // The stable `LanguageModelV3` identity the host cache retains. Stateless:
  // request identity is read from headers on every call. Carries the full
  // driver surface so holders of the cached object keep a working
  // introspection/terminal port — members resolve the owning driver (or the
  // current generation) at invocation time.
  readonly language: NativeDelegationDriver
  adopt(generation: DispatchGeneration, token: object, deps: DispatchCellDeps): void
  retire(token: object): Promise<void>
  // Owner-close callback: the driver for `token` finished closing — drop it
  // from the live owner set (idle-close at retire, or deferred close on the
  // last real settlement).
  forget(token: object): void
  // Live owners — the current generation's driver plus retired drivers that
  // still hold in-flight work, in adoption order.
  owners(): readonly NativeDelegationDriver[]
  driverFor(childSessionID: string): NativeDelegationDriver | undefined
  childInspection(childSessionID: string): Promise<NativeChildInspection>
  childState(childSessionID: string): Promise<"busy" | "paused-ambiguous" | "settled" | "unknown">
  childCheckpoint(childSessionID: string): Promise<NativeCheckpoint>
  observeAuthEpoch(authEpoch: number): Promise<void>
  forwardAuthEpoch(harnessId: string, authEpoch: number): void | Promise<void>
  deliverAsked(asked: HostPermissionAsked): void
  deliverReply(reply: HostPermissionReply): void
  deliverEvaluate(event: HostPermissionEvaluate): void
  armEvaluateWitness(token: object): void
  disarmEvaluateWitness(token: object): void
  reconcilePermissions(): Promise<void>
  deliverTerminal(parentSessionID: string | undefined, childSessionID: string): void
  interruptSession(sessionID: string, terminalSeq?: number): Promise<void>
  forgetSession?(sessionID: string): Promise<void>
  // Quiescence notification from an owner drain: closes the work-owned
  // channel once every owner is idle.
  noteQuiescence(): void
  ensureWorkEvents(intent?: WorkEventIntent): Promise<void>
}

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

const emptyUsage = (): LanguageModelV3Usage => ({
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
})

const finishedStream = (raw: string): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw }, usage: emptyUsage() })
      controller.close()
    },
  })

const errorStream = (error: unknown): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({ type: "error", error })
      controller.close()
    },
  })

const headerValue = (options: LanguageModelV3CallOptions, key: string): string | undefined =>
  options.headers?.[key]

const TERMINAL_EVENT = /^session\.execution\.(succeeded|failed|interrupted|cancelled|deleted)$/

const DISPATCH_CELL_BAG_V2 = Symbol.for("hmoc.steward.dispatchCell.bag.v2")

type OpeningEvents = {
  readonly kind: "opening"
  readonly abort: AbortController
  readonly promise: Promise<NativeWorkEventSubscription>
}

type DispatchCellEvents =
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

export type DispatchCellMethods = Omit<ProviderDispatchCell, "provider" | "language" | "forgetSession"> & {
  forgetSession(sessionID: string): Promise<void>
}

export type DispatchCellLanguageImpl = Required<
  Pick<
    NativeDelegationDriver,
    | "doStream"
    | "doGenerate"
    | "inFlightClaim"
    | "childState"
    | "childInspection"
    | "childCheckpoint"
    | "ownsChild"
    | "hasActiveForegroundSubagents"
    | "forgetSession"
    | "noteChildTerminal"
    | "interruptSession"
    | "observeAuthEpoch"
    | "onAuthEpochAdvance"
    | "hostPermissionAsked"
    | "hostPermissionReply"
    | "hostPermissionEvaluate"
    | "reconcilePendingPermissions"
    | "dropPermissionReplies"
    | "isIdle"
    | "retire"
    | "close"
  >
>

export interface DispatchCellImpl extends DispatchCellMethods {
  readonly language: DispatchCellLanguageImpl
}

interface DispatchCellState {
  readonly version: 2
  readonly provider: string
  readonly modelId: string
  readonly owners: Map<object, DispatchGeneration>
  readonly ownerBridges: Map<object, NonNullable<DispatchCellDeps["permissionBridge"]>>
  readonly drainingBridges: Set<NonNullable<DispatchCellDeps["permissionBridge"]>>
  readonly retired: Set<object>
  readonly closing: Set<object>
  current: DispatchGeneration | undefined
  deps: DispatchCellDeps | undefined
  journalSink: DispatchCellDeps["journal"]
  lifecycleSink?: DispatchCellDeps["onLifecycleEvent"]
  locationKey?: string
  events: DispatchCellEvents
  readonly establishedFeeds: WeakSet<AbortController>
  readonly armedEvaluateTokens: Set<object>
}

interface DispatchCellStateBag extends DispatchCellState {
  impl: DispatchCellImpl
}

const EVENTS_REOPEN_COOLDOWN_MS = 2_000

const buildDispatchCellImpl = (
  bag: DispatchCellState,
  getImpl: () => DispatchCellImpl,
): DispatchCellImpl => {
  const {
    provider,
    owners,
    ownerBridges,
    drainingBridges,
    retired,
    closing,
    establishedFeeds,
    armedEvaluateTokens,
  } = bag

  const journal = (entry: Record<string, unknown>): void => {
    try {
      bag.journalSink?.({ provider, ...entry })
    } catch {
      // Journal is observability only — a broken sink never breaks dispatch.
    }
  }
  const eventState = (): DispatchCellEvents => bag.events

  const drivers = (): NativeDelegationDriver[] => [...owners.values()].map((generation) => generation.driver)

  const allBridges = (): Set<NonNullable<DispatchCellDeps["permissionBridge"]>> =>
    new Set([...ownerBridges.values(), ...drainingBridges])

  const isQuiescent = (): boolean =>
    [...owners.values()].every((generation) => generation.driver.isIdle()) &&
    [...allBridges()].every((bridge) => bridge.hasPending?.() !== true)

  const reconcilePermissions = async (): Promise<void> => {
    const bridges = allBridges()
    if (bag.deps?.permissionBridge !== undefined) bridges.add(bag.deps.permissionBridge)
    await Promise.all([
      ...[...bridges].map((bridge) => bridge.reconcile?.().catch(() => {})),
      ...drivers().map((driver) => driver.reconcilePendingPermissions?.().catch(() => {})),
    ])
  }

  const closeEvents = (): Promise<void> => {
    const previous = bag.events
    if (previous.kind === "closing") return previous.promise
    if (previous.kind !== "opening" && previous.kind !== "ready") return Promise.resolve()
    previous.abort.abort()
    const promise = (async () => {
      const sub = previous.kind === "ready" ? previous.subscription : await previous.promise.catch(() => undefined)
      await sub?.close().catch(() => {})
    })()
    const closingEvent: DispatchCellEvents = { kind: "closing", promise }
    bag.events = closingEvent
    void promise.then(() => {
      if (bag.events === closingEvent) bag.events = { kind: "idle" }
      if (bag.current === undefined && owners.size === 0 && isQuiescent()) bag.deps = undefined
    })
    return promise
  }

  const inOwners = (generation: DispatchGeneration): boolean => {
    for (const owned of owners.values()) if (owned === generation) return true
    return false
  }

  const liveCurrentGeneration = (): DispatchGeneration | undefined =>
    bag.current !== undefined && inOwners(bag.current) ? bag.current : undefined

  const liveCurrentDriver = (): NativeDelegationDriver | undefined =>
    liveCurrentGeneration()?.driver

  // Gen-stable disabled verdict: read from the currently adopted generation so
  // a settings reload that disables the provider takes effect on the one
  // language object the host cached at Gen 1.
  const currentDisabledError = (): Error | undefined => {
    const generation = liveCurrentGeneration()
    if (generation?.resolveEnabled === undefined || generation.resolveEnabled()) return undefined
    const suffix = generation.harnessId === undefined ? "" : ` (${generation.harnessId})`
    return new Error(`Provider "${provider}"${suffix} is disabled in Hivemind Steward settings.`)
  }

  const owningGeneration = (childSessionID: string): DispatchGeneration | undefined => {
    for (const generation of owners.values()) {
      if (generation.driver.ownsChild(childSessionID)) return generation
    }
    return undefined
  }

  const ownerFor = (childSessionID: string): NativeDelegationDriver | undefined =>
    owningGeneration(childSessionID)?.driver

  // Exactly-once owner of the driver-retire edge: `closing` is both the guard
  // and the in-flight marker — once a token enters, no path dispatches
  // driver.retire() again, and `forget` is the only exit.
  const dispatchRetireClose = (token: object, generation: DispatchGeneration): Promise<void> | undefined => {
    if (closing.has(token)) return undefined
    closing.add(token)
    return generation.driver.retire()
  }

  const noteQuiescence = (): void => {
    for (const bridge of [...drainingBridges]) {
      if (bridge.hasPending?.() !== true) drainingBridges.delete(bridge)
    }
    for (const token of retired) {
      const generation = owners.get(token)
      if (generation !== undefined && generation.driver.hasRetirementHold?.() !== true) {
        const close = dispatchRetireClose(token, generation)
        if (close !== undefined) {
          journal({ event: "dispatch-cell.retire-close", deferred: true })
          void close
        }
      }
    }
    if (isQuiescent()) {
      if (bag.events.kind === "failed") {
        journal({ event: "dispatch-cell.events-unlatched", feed: bag.events.feed })
        bag.events = { kind: "idle" }
      }
      void closeEvents()
      if (bag.current === undefined && owners.size === 0) bag.deps = undefined
    }
  }

  const deliverAsked = (asked: HostPermissionAsked): void => {
    for (const bridge of allBridges()) bridge.observeAsked?.(asked)
    for (const driver of drivers()) driver.hostPermissionAsked?.(asked)
  }

  const deliverReply = (reply: HostPermissionReply): void => {
    for (const bridge of allBridges()) bridge.observeReplied?.(reply)
    for (const driver of drivers()) driver.hostPermissionReply(reply)
  }

  const deliverEvaluate = (event: HostPermissionEvaluate): void => {
    for (const bridge of allBridges()) bridge.observeEvaluate?.(event)
    for (const driver of drivers()) driver.hostPermissionEvaluate?.(event)
  }

  // ADR-19D: track generations whose `permission.hook("evaluate")` succeeded.
  // Teardown stays fail-closed (disarmed) across serial/overlapping/failed-B
  // gaps because disarm notifies bridges/drivers only when the last armed
  // token leaves; a later successful arm adds its token and re-arms them.
  const armEvaluateWitness = (token: object): void => {
    armedEvaluateTokens.add(token)
    for (const bridge of allBridges()) bridge.armEvaluateWitness?.()
    for (const driver of drivers()) driver.armPermissionEvaluateWitness?.()
  }

  const disarmEvaluateWitness = (token: object): void => {
    armedEvaluateTokens.delete(token)
    if (armedEvaluateTokens.size > 0) return
    for (const bridge of allBridges()) bridge.disarmEvaluateWitness?.()
    for (const driver of drivers()) driver.disarmPermissionEvaluateWitness?.()
  }

  const drainTerminal = (_parentSessionID: string | undefined, childSessionID: string): void => {
    for (const driver of drivers()) driver.noteChildTerminal?.(childSessionID)
    noteQuiescence()
  }

  const interruptSession = async (sessionID: string, terminalSeq?: number): Promise<void> => {
    await Promise.all(
      drivers().map((driver) => Promise.resolve(driver.interruptSession?.(sessionID, terminalSeq)).catch(() => {})),
    )
    noteQuiescence()
  }

  let localTrackerState: StewardExecutionTrackerState | undefined
  const standaloneTrackerState = (): StewardExecutionTrackerState => {
    const key = bag.locationKey ?? bag.deps?.locationKey
    if (key !== undefined) return stewardExecutionTrackerFor(key)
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
    if (
      dispatchHostPermissionEvent(event, {
        onAsked: (asked) => {
          if (bag.deps?.permissionBridge !== undefined && ![...ownerBridges.values()].includes(bag.deps.permissionBridge)) {
            bag.deps.permissionBridge.observeAsked?.(asked)
          }
          getImpl().deliverAsked(asked)
        },
        onReplied: (replied) => {
          if (bag.deps?.permissionBridge !== undefined && ![...ownerBridges.values()].includes(bag.deps.permissionBridge)) {
            bag.deps.permissionBridge.observeReplied?.(replied)
          }
          getImpl().deliverReply(replied)
        },
      })
    ) {
      return
    }
    if (bag.lifecycleSink !== undefined) {
      if (isTrackedLifecycleOrInboxEvent(event)) {
        try {
          bag.lifecycleSink(event)
        } catch {}
      }
      return
    }
    const data = asPlainRecord(event.data)
    const childSessionID = asString(data?.sessionID)
    const isTerminal = TERMINAL_EVENT.test(event.type)
    const hasParkedFlight =
      childSessionID !== undefined &&
      drivers().some((driver) => driver.hasActiveParkedFlight?.(childSessionID) === true)
    const seqKind = executionSequenceKindOf(event.type)
    if (seqKind !== undefined && childSessionID !== undefined) {
      const decision = evaluateDurableExecutionSequence(
        standaloneTrackerState(),
        childSessionID,
        seqKind,
        parsedSeq,
        false,
      )
      if (decision.kind === "drop") return
      if (decision.authorizeDurableInterrupt || (isTerminal && hasParkedFlight)) {
        void getImpl().interruptSession(childSessionID, decision.seq).catch(() => {})
      }
      if (isTerminal) {
        getImpl().deliverTerminal(asString(data?.parentID), childSessionID)
      }
      return
    }
    if (isTerminal && childSessionID !== undefined) {
      if (hasParkedFlight) {
        void getImpl().interruptSession(childSessionID, undefined).catch(() => {})
      }
      getImpl().deliverTerminal(asString(data?.parentID), childSessionID)
    }
  }

  const establishedLossRefusal = (cause: Error): Error => {
    const nonIdleOwners = drivers().filter((driver) => !driver.isIdle()).length
    const refusal = new Error(
      "native work event channel: established feed custody withdrawn; cell not quiescent " +
        `(nonIdleOwners=${nonIdleOwners}/${owners.size})`,
      { cause },
    )
    refusal.name = "EstablishedFeedCustodyRefusal"
    const code = consentPostErrorCode(cause)
    journal({
      event: "dispatch-cell.events-refused",
      reason: "established-custody-withdrawn",
      failureClass: classifyConsentPostError(cause),
      ...(code === undefined ? {} : { code }),
      nonIdleOwners,
      owners: owners.size,
    })
    return refusal
  }

  const failEvents = (abort: AbortController, cause: unknown): void => {
    if ((bag.events.kind !== "opening" && bag.events.kind !== "ready") || bag.events.abort !== abort) return
    const previous = bag.events
    const error = cause instanceof Error ? cause : new Error("native work event channel unavailable")
    const established = previous.kind === "ready" || establishedFeeds.has(previous.abort)
    const at = Date.now()
    bag.events = { kind: "failed", error, at, feed: established ? "established" : "never-established" }
    journal({ event: "dispatch-cell.events-failed", at, feed: established ? "established" : "never-established" })
    abort.abort()
    if (previous.kind === "ready") void previous.subscription.close()
    // Established vs never-established is the feed-custody boundary: a
    // validated stream that later dies lost events this non-replaying channel
    // cannot recover (cancel owners, never replay foreign work); an open that
    // never established delivered nothing and withdraws nothing.
    if (established) {
      for (const driver of drivers()) {
        driver.dropPermissionReplies()
        void driver.cancelWork?.().catch(() => {})
      }
      void reconcilePermissions().catch(() => {})
    }
    noteQuiescence()
  }

  const openEvents = (intent: WorkEventIntent = "caller"): Promise<NativeWorkEventSubscription> => {
    const currentEvents = bag.events
    if (currentEvents.kind === "ready") return Promise.resolve(currentEvents.subscription)
    if (currentEvents.kind === "opening") return currentEvents.promise
    if (currentEvents.kind === "closing") return currentEvents.promise.then(() => openEvents(intent))
    if (currentEvents.kind === "failed") {
      if (currentEvents.feed === "established") {
        // Established loss is unrecoverable custody on a non-replaying
        // channel: only quiescence unlatches it, never an implicit re-open.
        if (!isQuiescent()) {
          currentEvents.refusal ??= establishedLossRefusal(currentEvents.error)
          return Promise.reject(currentEvents.refusal)
        }
        noteQuiescence()
        if (intent === "observer") return Promise.reject(new Error("native work event channel unavailable"))
      } else if (Date.now() - currentEvents.at < (bag.deps?.eventsReopenCooldownMs ?? EVENTS_REOPEN_COOLDOWN_MS)) {
        // Anti-hammer cooldown: a never-established failure is local, so the
        // next caller waits out the floor instead of replaying the cached error.
        return Promise.reject(currentEvents.error)
      } else {
        journal({ event: "dispatch-cell.events-reopen", failedAt: currentEvents.at })
      }
    }
    const openingDeps = bag.deps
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
      bag.events = { kind: "ready", abort, subscription: sub }
      if (isQuiescent()) void closeEvents()
      return sub
    })().catch((error: unknown) => {
      if (!abort.signal.aborted) failEvents(abort, error)
      throw error
    })
    bag.events = { kind: "opening", abort, promise }
    return promise
  }

  const ensureWorkEvents = async (intent: WorkEventIntent = "caller"): Promise<void> => {
    const sub = await openEvents(intent)
    if (bag.events.kind !== "ready" || bag.events.subscription !== sub) {
      throw new Error("native work event channel unavailable")
    }
  }

  const servingDriver = (childSessionID: string): NativeDelegationDriver | undefined =>
    ownerFor(childSessionID) ?? liveCurrentDriver() ?? drivers()[0]

  const dispatch = async (call: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> => {
    const disabled = currentDisabledError()
    if (disabled !== undefined) return { stream: errorStream(disabled) }
    const childSessionID = headerValue(call, "x-opencode-session-id")
    const kind = headerValue(call, NATIVE_DELEGATION_KIND_HEADER)
    // Owner resolution is by the request's own identity only: an owning driver
    // preserves the child's foreign session across generations; otherwise the
    // current generation answers — stateless/auxiliary requests default-deny alike.
    const target = (childSessionID === undefined ? undefined : ownerFor(childSessionID)) ?? liveCurrentDriver()
    if (target !== undefined) return target.doStream(call)
    if (childSessionID === undefined) return { stream: finishedStream("stateless") }
    if (kind === "compaction") {
      journal({
        event: "dispatch-cell.refused",
        reason: "compaction-fence",
        childSessionID,
        kind,
        fence: "no-generation",
      })
      return {
        stream: errorStream(
          new Error(`native delegation dormant: compaction for ${childSessionID} cannot be served — no generation owns this route`),
        ),
      }
    }
    if (kind !== "primary") return { stream: finishedStream("auxiliary") }
    return { stream: errorStream(new Error("native delegation dormant: no active generation owns this route")) }
  }

  const forgetSession = async (sessionID: string): Promise<void> => {
    await Promise.all(drivers().map((driver) => Promise.resolve(driver.forgetSession?.(sessionID)).catch(() => {})))
    noteQuiescence()
  }

  const language: DispatchCellLanguageImpl = {
    doStream: async (call) => dispatch(call),
    doGenerate: async (): Promise<LanguageModelV3GenerateResult> => {
      const disabled = currentDisabledError()
      if (disabled !== undefined) throw disabled
      return {
        content: [],
        warnings: [],
        usage: emptyUsage(),
        finishReason: { unified: "stop", raw: "generate" },
      }
    },
    inFlightClaim: (childSessionID) => {
      for (const driver of drivers()) {
        const claim = driver.inFlightClaim(childSessionID)
        if (claim !== undefined) return claim
      }
      return undefined
    },
    childState: (childSessionID) => {
      const owner = servingDriver(childSessionID)
      return owner === undefined ? Promise.resolve("unknown" as const) : owner.childState(childSessionID)
    },
    childInspection: (childSessionID) => {
      const owner = servingDriver(childSessionID)
      return owner === undefined ? Promise.resolve({ kind: "unbound" as const }) : owner.childInspection(childSessionID)
    },
    childCheckpoint: (childSessionID) => {
      const owner = servingDriver(childSessionID)
      return owner === undefined ? Promise.resolve({ kind: "unbound" as const }) : owner.childCheckpoint(childSessionID)
    },
    ownsChild: (childSessionID) => ownerFor(childSessionID) !== undefined,
    hasActiveForegroundSubagents: (childSessionID) =>
      ownerFor(childSessionID)?.hasActiveForegroundSubagents?.(childSessionID) === true,
    forgetSession,
    noteChildTerminal: (childSessionID) => {
      for (const driver of drivers()) driver.noteChildTerminal?.(childSessionID)
    },
    interruptSession,
    observeAuthEpoch: async (authEpoch) => {
      await Promise.all(drivers().map((driver) => Promise.resolve(driver.observeAuthEpoch?.(authEpoch))))
    },
    onAuthEpochAdvance: (listener) => {
      const offs = drivers().map((driver) => driver.onAuthEpochAdvance?.(listener))
      return () => {
        for (const off of offs) off?.()
      }
    },
    hostPermissionAsked: (asked) => deliverAsked(asked),
    hostPermissionReply: (reply) => deliverReply(reply),
    hostPermissionEvaluate: (event) => deliverEvaluate(event),
    reconcilePendingPermissions: () => reconcilePermissions(),
    dropPermissionReplies: () => {
      for (const driver of drivers()) driver.dropPermissionReplies()
    },
    isIdle: () => isQuiescent(),
    retire: async () => {
      for (const driver of drivers()) await driver.retire()
    },
    close: async () => {
      for (const driver of drivers()) await driver.close()
    },
  }

  return {
    language,
    adopt(generation, token, generationDeps) {
      owners.set(token, generation)
      if (generationDeps.permissionBridge !== undefined) ownerBridges.set(token, generationDeps.permissionBridge)
      bag.current = generation
      bag.deps = generationDeps
      bag.journalSink = generationDeps.journal
      bag.lifecycleSink = generationDeps.onLifecycleEvent
      if (generationDeps.locationKey !== undefined) bag.locationKey = generationDeps.locationKey
      journal({ event: "dispatch-cell.adopt", owners: owners.size })
    },
    async retire(token) {
      if (armedEvaluateTokens.has(token)) disarmEvaluateWitness(token)
      const generation = owners.get(token)
      if (generation === undefined) {
        if (bag.current !== undefined && !inOwners(bag.current)) bag.current = undefined
        return
      }
      if (bag.current === generation) bag.current = undefined
      retired.add(token)
      const deferred = generation.driver.hasRetirementHold?.() === true
      journal({ event: "dispatch-cell.retire", deferred })
      if (!deferred) await dispatchRetireClose(token, generation)
      if (!isQuiescent()) {
        void openEvents("observer").catch(() => {
          void reconcilePermissions()
        })
      }
      await reconcilePermissions()
      noteQuiescence()
      if (isQuiescent()) await closeEvents()
    },
    forget(token) {
      if (armedEvaluateTokens.has(token)) disarmEvaluateWitness(token)
      retired.delete(token)
      closing.delete(token)
      const bridge = ownerBridges.get(token)
      ownerBridges.delete(token)
      if (bridge?.hasPending?.() === true) drainingBridges.add(bridge)
      const generation = owners.get(token)
      if (generation !== undefined && bag.current === generation) {
        bag.current = undefined
      }
      if (!owners.delete(token)) return
      journal({ event: "dispatch-cell.forget", owners: owners.size })
      noteQuiescence()
    },
    owners: drivers,
    driverFor(childSessionID) {
      return ownerFor(childSessionID) ?? liveCurrentDriver()
    },
    childInspection(childSessionID) {
      const owner = ownerFor(childSessionID) ?? liveCurrentDriver() ?? drivers()[0]
      if (owner === undefined) return Promise.resolve({ kind: "unbound" })
      return owner.childInspection(childSessionID)
    },
    childState(childSessionID) {
      const owner = ownerFor(childSessionID) ?? liveCurrentDriver() ?? drivers()[0]
      if (owner === undefined) return Promise.resolve("unknown" as const)
      return owner.childState(childSessionID)
    },
    childCheckpoint(childSessionID) {
      const owner = ownerFor(childSessionID) ?? liveCurrentDriver() ?? drivers()[0]
      if (owner === undefined) return Promise.resolve({ kind: "unbound" })
      return owner.childCheckpoint(childSessionID)
    },
    async observeAuthEpoch(authEpoch) {
      await Promise.all(drivers().map((driver) => Promise.resolve(driver.observeAuthEpoch?.(authEpoch))))
    },
    forwardAuthEpoch(harnessId, authEpoch) {
      return bag.current?.authEpochSink?.(harnessId, authEpoch)
    },
    deliverAsked,
    deliverReply,
    deliverEvaluate,
    armEvaluateWitness,
    disarmEvaluateWitness,
    reconcilePermissions,
    deliverTerminal: drainTerminal,
    interruptSession,
    forgetSession,
    noteQuiescence,
    ensureWorkEvents,
  }
}

export const createDispatchCell = (provider: string, modelId: string, locationKey?: string): ProviderDispatchCell => {
  const state: DispatchCellState = {
    version: 2,
    provider,
    modelId,
    owners: new Map(),
    ownerBridges: new Map(),
    drainingBridges: new Set(),
    retired: new Set(),
    closing: new Set(),
    current: undefined,
    deps: undefined,
    journalSink: undefined,
    lifecycleSink: undefined,
    ...(locationKey === undefined ? {} : { locationKey }),
    events: { kind: "idle" },
    establishedFeeds: new WeakSet(),
    armedEvaluateTokens: new Set(),
  }
  let bag: DispatchCellStateBag
  bag = Object.assign(state, {
    impl: buildDispatchCellImpl(state, () => bag.impl),
  })
  const trampoline = createDispatchCellTrampoline(provider, modelId, () => bag.impl)
  Object.defineProperty(trampoline, DISPATCH_CELL_BAG_V2, {
    value: bag,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return trampoline
}

const isDispatchCellStateBag = (value: unknown): value is DispatchCellStateBag => {
  if (typeof value !== "object" || value === null) return false
  const events = Reflect.get(value, "events")
  const impl = Reflect.get(value, "impl")
  return (
    Reflect.get(value, "version") === 2 &&
    typeof Reflect.get(value, "provider") === "string" &&
    typeof Reflect.get(value, "modelId") === "string" &&
    Reflect.get(value, "owners") instanceof Map &&
    Reflect.get(value, "ownerBridges") instanceof Map &&
    Reflect.get(value, "drainingBridges") instanceof Set &&
    Reflect.get(value, "retired") instanceof Set &&
    Reflect.get(value, "closing") instanceof Set &&
    Reflect.get(value, "establishedFeeds") instanceof WeakSet &&
    Reflect.get(value, "armedEvaluateTokens") instanceof Set &&
    typeof events === "object" &&
    events !== null &&
    typeof impl === "object" &&
    impl !== null
  )
}

declare global {
  var __hmocStewardDispatchCellsV1: Map<string, Map<string, ProviderDispatchCell>> | undefined
}

const sharedDispatchCells = (): Map<string, Map<string, ProviderDispatchCell>> =>
  (globalThis.__hmocStewardDispatchCellsV1 ??= new Map())

export const dispatchLocationKey = (location: DispatchLocation): string =>
  JSON.stringify([location.directory, location.workspaceID ?? null])

export const dispatchCellFor = (
  provider: string,
  modelId: string,
  location: DispatchLocation,
): ProviderDispatchCell => {
  const cells = sharedDispatchCells()
  const locationKey = dispatchLocationKey(location)
  let perProvider = cells.get(provider)
  if (perProvider === undefined) {
    perProvider = new Map()
    cells.set(provider, perProvider)
  }
  const existing = perProvider.get(locationKey)
  if (existing !== undefined) {
    const bag: unknown = Reflect.get(existing, DISPATCH_CELL_BAG_V2)
    if (isDispatchCellStateBag(bag)) {
      bag.locationKey = locationKey
      bag.impl = buildDispatchCellImpl(bag, () => bag.impl)
      return existing
    }
    const upgraded = upgradeLegacyDispatchCell(existing, modelId, locationKey)
    if (upgraded !== undefined) {
      if (upgraded !== existing) perProvider.set(locationKey, upgraded)
      return upgraded
    }
  }
  const created = createDispatchCell(provider, modelId, locationKey)
  perProvider.set(locationKey, created)
  return created
}
