// MH-23 (REQ-HARN-18/REQ-HARN-19): the provider dispatch cell — the
// Location+provider-scoped dispatch identity that survives an options-only
// plugin reload. The host's `AISDK.language` cache keys without generation,
// so the object it caches must be a stateless facade: every `doStream`
// resolves the request's work owner — the live driver that owns the child or
// the generation currently installed in the cell — instead of closing over
// one generation's driver. On generation teardown the owner retires (idle
// drivers close now; busy drivers close on quiescence), and a work-owned
// HTTP `/api/event` subscription — owned by this cell's outstanding work,
// not the generation's `event.subscribe` scope — keeps permission replies
// and child-terminal drains deliverable through the async cleanup gap and
// final removal.
//
// Module scope is intentional: an options-only reload re-evaluates no module
// state, so this map is the one place dispatch identity may live. Cells carry
// no process resources — a cell with no owners is inert data; the work-owned
// subscription opens only while work demands it.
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

export const createDispatchCell = (provider: string, modelId: string): ProviderDispatchCell => {
  // Token → generation. A retired generation stays while its driver holds
  // in-flight work; `current` is the latest adopted generation.
  const owners = new Map<object, DispatchGeneration>()
  const ownerBridges = new Map<object, NonNullable<DispatchCellDeps["permissionBridge"]>>()
  const drainingBridges = new Set<NonNullable<DispatchCellDeps["permissionBridge"]>>()
  // A token stays in `retired` until `forget` — the close is in flight for
  // the whole window, not just until retire's await starts. `closing`
  // marks tokens whose driver.retire() has already been dispatched so a
  // deferred drain never fires it twice.
  const retired = new Set<object>()
  const closing = new Set<object>()
  let current: DispatchGeneration | undefined
  let deps: DispatchCellDeps | undefined
  let journalSink: DispatchCellDeps["journal"]
  const journal = (entry: Record<string, unknown>): void => {
    try {
      journalSink?.({ provider, ...entry })
    } catch {
      // Journal is observability only — a broken sink never breaks dispatch.
    }
  }
  type OpeningEvents = { readonly kind: "opening"; readonly abort: AbortController; readonly promise: Promise<NativeWorkEventSubscription> }
  type Events =
    | { readonly kind: "idle" }
    | OpeningEvents
    | { readonly kind: "ready"; readonly abort: AbortController; readonly subscription: NativeWorkEventSubscription }
    | { readonly kind: "closing"; readonly promise: Promise<void> }
    // `at` stamps the latch for the anti-hammer cooldown. `feed` is the
    // failure's establishment class, fixed at fail time: only a
    // "never-established" failure (the open delivered nothing) may re-open
    // after the cooldown; an "established" loss stays terminal until the
    // quiescence reset — custody lost on a non-replaying channel. `refusal`
    // is the settled terminal-refusal instance a stranded established-loss
    // cell hands every ask — cached so refused asks share one named error
    // until genuine idle replaces the whole state.
    | { readonly kind: "failed"; readonly error: Error; readonly at: number; readonly feed: "never-established" | "established"; refusal?: Error }
  let events: Events = { kind: "idle" }
  // Anti-hammer floor between re-open attempts on a never-established
  // failure — asks are caller-paced, so one transport attempt per 2s bounds
  // endpoint probes while keeping recovery inside an operator's patience.
  const EVENTS_REOPEN_COOLDOWN_MS = 2_000
  const eventState = (): Events => events
  // Feeds that delivered a validated SSE stream and a usable server.connected
  // handshake. Their later failure may have lost events this non-replaying
  // channel cannot recover, so it withdraws. An open that never reached the
  // server, or whose response never established a usable handshake, delivered
  // nothing and withdraws nothing.
  const establishedFeeds = new WeakSet<AbortController>()

  const drivers = (): NativeDelegationDriver[] => [...owners.values()].map((generation) => generation.driver)

  const allBridges = (): Set<NonNullable<DispatchCellDeps["permissionBridge"]>> =>
    new Set([...ownerBridges.values(), ...drainingBridges])

  const isQuiescent = (): boolean =>
    [...owners.values()].every((generation) => generation.driver.isIdle()) &&
    [...allBridges()].every((bridge) => bridge.hasPending?.() !== true)

  const reconcilePermissions = async (): Promise<void> => {
    const bridges = allBridges()
    if (deps?.permissionBridge !== undefined) bridges.add(deps.permissionBridge)
    await Promise.all([
      ...[...bridges].map((bridge) => bridge.reconcile?.().catch(() => {})),
      ...drivers().map((driver) => driver.reconcilePendingPermissions?.().catch(() => {})),
    ])
  }

  const closeEvents = (): Promise<void> => {
    const previous = events
    if (previous.kind === "closing") return previous.promise
    if (previous.kind !== "opening" && previous.kind !== "ready") return Promise.resolve()
    previous.abort.abort()
    const promise = (async () => {
      const sub = previous.kind === "ready" ? previous.subscription : await previous.promise.catch(() => undefined)
      await sub?.close().catch(() => {})
    })()
    const closing: Events = { kind: "closing", promise }
    events = closing
    void promise.then(() => {
      if (events === closing) events = { kind: "idle" }
      if (current === undefined && owners.size === 0 && isQuiescent()) deps = undefined
    })
    return promise
  }

  // Route-existence checks against the owner set: a forgotten generation is
  // unreachable everywhere.
  const inOwners = (generation: DispatchGeneration): boolean => {
    for (const owned of owners.values()) if (owned === generation) return true
    return false
  }

  const liveCurrentGeneration = (): DispatchGeneration | undefined =>
    current !== undefined && inOwners(current) ? current : undefined

  const liveCurrentDriver = (): NativeDelegationDriver | undefined =>
    liveCurrentGeneration()?.driver

  // Gen-stable disabled verdict: read from the CURRENTLY adopted generation so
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

  // Exactly-once owner of the driver-retire edge: `closing` is both the
  // guard and the in-flight marker — once a token enters, no path
  // dispatches driver.retire() again, and `forget` is the only exit.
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
      // A driver's retirement hold defers its close — the owner stays routed
      // until the hold itself clears.
      if (generation !== undefined && generation.driver.hasRetirementHold?.() !== true) {
        const close = dispatchRetireClose(token, generation)
        if (close !== undefined) {
          journal({ event: "dispatch-cell.retire-close", deferred: true })
          void close
        }
      }
    }
    if (isQuiescent()) {
      if (events.kind === "failed") {
        journal({ event: "dispatch-cell.events-unlatched", feed: events.feed })
        events = { kind: "idle" }
      }
      void closeEvents()
      if (current === undefined && owners.size === 0) deps = undefined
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

  // ADR-19D: track generations whose `permission.hook("evaluate")` succeeded so
  // serial (`Scope.close(A)` -> `load(B)`), overlapping, and failed-B reloads
  // stay fail-closed during gaps and re-arm retired drivers once B mounts.
  const armedEvaluateTokens = new Set<object>()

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

  const drainTerminal = (_parentSessionID: string | undefined, _childSessionID: string): void => {
    noteQuiescence()
  }

  const deliverEvent = (event: OpenCodeEvent): void => {
    if (
      dispatchHostPermissionEvent(event, {
        onAsked: (asked) => {
          if (deps?.permissionBridge !== undefined && ![...ownerBridges.values()].includes(deps.permissionBridge)) {
            deps.permissionBridge.observeAsked?.(asked)
          }
          deliverAsked(asked)
        },
        onReplied: (replied) => {
          if (deps?.permissionBridge !== undefined && ![...ownerBridges.values()].includes(deps.permissionBridge)) {
            deps.permissionBridge.observeReplied?.(replied)
          }
          deliverReply(replied)
        },
      })
    ) {
      return
    }
    const data = asPlainRecord(event.data)
    if (TERMINAL_EVENT.test(event.type)) {
      const childSessionID = asString(data?.sessionID)
      if (childSessionID === undefined) return
      drainTerminal(asString(data?.parentID), childSessionID)
    }
  }

  // A cell that cannot reach quiescence after its withdrawal settles asks
  // in a named terminal-refusal class — never the stale transport cause
  // replayed verbatim. `cause` keeps the approved classifier's wire class;
  // the journal row carries the quiescence inputs as counts only.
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
    if ((events.kind !== "opening" && events.kind !== "ready") || events.abort !== abort) return
    const previous = events
    const error = cause instanceof Error ? cause : new Error("native work event channel unavailable")
    const established = previous.kind === "ready" || establishedFeeds.has(previous.abort)
    const at = Date.now()
    events = { kind: "failed", error, at, feed: established ? "established" : "never-established" }
    journal({ event: "dispatch-cell.events-failed", at, feed: established ? "established" : "never-established" })
    abort.abort()
    if (previous.kind === "ready") void previous.subscription.close()
    // An ESTABLISHED feed that dies mid-flight has lost events this
    // non-replaying channel cannot recover: cancel its actual work owners
    // and never reconnect or resend a possibly accepted foreign prompt. A
    // feed that never reached the server delivered nothing and every caller
    // treats its failure as local. Establishment, not readiness, is the
    // boundary: a feed that delivered a usable server.connected handshake and
    // then ended still rejects its open with custody lost.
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
    if (events.kind === "ready") return Promise.resolve(events.subscription)
    if (events.kind === "opening") return events.promise
    if (events.kind === "closing") return events.promise.then(() => openEvents(intent))
    if (events.kind === "failed") {
      if (events.feed === "established") {
        // An established feed's death is custody this non-replaying
        // channel cannot recover — the quiescence reset is its only
        // unlatch, never a re-open that could double-accept foreign work.
        // A still-stranded cell settles in the named refusal instead of
        // replaying the stale transport cause to every later ask.
        if (!isQuiescent()) {
          events.refusal ??= establishedLossRefusal(events.error)
          return Promise.reject(events.refusal)
        }
        noteQuiescence()
        // The fresh open below fires only for a real caller — the
        // internal observer may unlatch but never becomes the re-open.
        if (intent === "observer") return Promise.reject(new Error("native work event channel unavailable"))
      } else if (Date.now() - events.at < (deps?.eventsReopenCooldownMs ?? EVENTS_REOPEN_COOLDOWN_MS)) {
        // A never-established failure delivered nothing, so its latch is
        // a local error: past the anti-hammer cooldown the next caller
        // falls through to the one singleflight open below rather than
        // replaying the cached error forever.
        return Promise.reject(events.error)
      } else {
        journal({ event: "dispatch-cell.events-reopen", failedAt: events.at })
      }
    }
    const openingDeps = deps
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
      if (isQuiescent()) void closeEvents()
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
    if (events.kind !== "ready" || events.subscription !== sub) throw new Error("native work event channel unavailable")
  }

  // Introspection port: the child's owner, else the current generation,
  // else any surviving row — reads only.
  const servingDriver = (childSessionID: string): NativeDelegationDriver | undefined =>
    ownerFor(childSessionID) ?? liveCurrentDriver() ?? drivers()[0]

  const dispatch = async (call: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> => {
    const disabled = currentDisabledError()
    if (disabled !== undefined) return { stream: errorStream(disabled) }
    const childSessionID = headerValue(call, "x-opencode-session-id")
    const kind = headerValue(call, NATIVE_DELEGATION_KIND_HEADER)
    // Owner resolution is by the request's own identity only: an owning
    // driver preserves the child's foreign session across generations;
    // otherwise the currently installed generation answers — including for
    // the stateless/auxiliary requests it default-denies identically.
    const target = (childSessionID === undefined ? undefined : ownerFor(childSessionID)) ?? liveCurrentDriver()
    if (target !== undefined) return target.doStream(call)
    // Dormant: no generation owns the route. Stateless and non-primary
    // requests carry no child intent — the driver's own short-circuit
    // verdict, still zero foreign work.
    if (childSessionID === undefined) return { stream: finishedStream("stateless") }
    // ND-38 (REQ-NDEL-23): a withheld kind:"compaction" reaching the dormant
    // fallthrough has no driver to fence it — the cell refuses loudly here,
    // naming the session and the no-generation class.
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

  const language: NativeDelegationDriver = {
    specificationVersion: "v3",
    provider,
    modelId,
    supportedUrls: {},
    doStream: async (call) => dispatch(call),
    doGenerate: async (): Promise<LanguageModelV3GenerateResult> => {
      const disabled = currentDisabledError()
      if (disabled !== undefined) throw disabled
      return {
        content: [], warnings: [], usage: emptyUsage(),
        finishReason: { unified: "stop", raw: "generate" },
      }
    },
    // Introspection and terminal ports resolve through the cell per call:
    // owner-pinned for a bound child, the current generation otherwise —
    // the cached object never pins a dead generation's answers.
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
    hasActiveForegroundSubagents: (childSessionID) => ownerFor(childSessionID)?.hasActiveForegroundSubagents?.(childSessionID) === true,
    forgetSession: async (sessionID) => {
      await Promise.all(drivers().map((driver) => Promise.resolve(driver.forgetSession?.(sessionID)).catch(() => {})))
      noteQuiescence()
    },
    observeAuthEpoch: async (authEpoch) => {
      await Promise.all(drivers().map((driver) => Promise.resolve(driver.observeAuthEpoch?.(authEpoch))))
    },
    onAuthEpochAdvance: (listener) => {
      const offs = drivers().map((driver) => driver.onAuthEpochAdvance?.(listener))
      return () => { for (const off of offs) off?.() }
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
    provider,
    language,
    adopt(generation, token, generationDeps) {
      owners.set(token, generation)
      if (generationDeps.permissionBridge !== undefined) ownerBridges.set(token, generationDeps.permissionBridge)
      current = generation
      deps = generationDeps
      journalSink = generationDeps.journal
      journal({ event: "dispatch-cell.adopt", owners: owners.size })
    },
    async retire(token) {
      if (armedEvaluateTokens.has(token)) disarmEvaluateWitness(token)
      const generation = owners.get(token)
      if (generation === undefined) {
        if (current !== undefined && !inOwners(current)) current = undefined
        return
      }
      if (current === generation) current = undefined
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
      if (generation !== undefined) {
        // Nothing may still route to the closing driver: a stale `current`
        // would keep answering work against a closed generation.
        if (current === generation) current = undefined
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
      // A retired-but-serving owner advancing the epoch still reaches the
      // live generation's auth-epoch sink — future-call collaborator.
      return current?.authEpochSink?.(harnessId, authEpoch)
    },
    deliverAsked,
    deliverReply,
    deliverEvaluate,
    armEvaluateWitness,
    disarmEvaluateWitness,
    reconcilePermissions,
    deliverTerminal: drainTerminal,
    async forgetSession(sessionID) {
      await Promise.all(drivers().map((driver) => Promise.resolve(driver.forgetSession?.(sessionID)).catch(() => {})))
      noteQuiescence()
    },
    noteQuiescence,
    ensureWorkEvents,
  }
}

// Typed process-scoped global slot survives both options-only reloads AND
// cross-snapshot path reloads inside the same OpenCode server process with zero
// non-const casts (`CS-TYPE-01`), so a retired snapshot's still-running parent
// session continues routing `ses_fsub*` replay streams and permission replies
// to its live owner. Provider key first, then structural location key so
// workspace and provider isolation hold by construction.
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
  let cell = perProvider.get(locationKey)
  if (cell === undefined) {
    cell = createDispatchCell(provider, modelId)
    perProvider.set(locationKey, cell)
  }
  return cell
}
