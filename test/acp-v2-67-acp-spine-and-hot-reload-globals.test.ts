import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { OpenCodeEvent } from "@opencode/client"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider"
import { dispatchCellFor, dispatchLocationKey } from "../src/delegation/dispatch-cell"
import type { DispatchCellDeps, DispatchGeneration, ProviderDispatchCell } from "../src/delegation/dispatch-cell"
import { openNativeWorkEvents, type NativeWorkEventSubscription } from "../src/delegation/work-events"
import { dispatchHostPermissionEvent } from "../src/opencode/host-permission"
import { createSessionOwnershipRegistry, sessionOwnershipRegistryFor } from "../src/opencode/runtime/session-ownership"
import type { ActiveTurnLease, SessionOwnershipRegistry } from "../src/opencode/runtime/session-ownership"
import type { HostPermissionAsked, HostPermissionEvaluate, HostPermissionReply, NativeDelegationDriver } from "../src/opencode/provider-adapter"
import {
  DEFAULT_EFFORT_OPTION_IDS,
  decodeConfigOptionsResponse,
  findCatalogFacet,
  learnSessionCatalog,
} from "../src/acp-session-catalog"
import { executeConfigOptionWrite, executeConfirmedConfigWrite } from "../src/acp-session-writes"
import { evaluateCatalogIntent } from "../src/acp-session-writes"
import { Acp } from "../src/acp"
import { claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile } from "../src/harness-profile"
import { v1ConfigOptionsToCanonical } from "../src/protocol/config-projection"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { learnConfigUpdate, learnSession } from "../src/opencode/runtime/catalog-state"
import { assertBypass, verifyLivePermissionPosture } from "../src/opencode/runtime/mode-settings"
import { initConfigWrite } from "../src/opencode/runtime/creation-settings"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { decodeTokenUsage } from "../src/wire-dialect-core"
import { applyV1ModeChange, v1ModesToCanonicalConfigOption } from "../src/protocol/v1-mode"
import { translateV1SessionUpdate } from "../src/protocol/v1-translator"
import { foreignToolUpdate, toolBlocks } from "../src/acp-frames"
import { compactBlock, reportedTextOutput } from "../src/opencode/native-observation-blocks"
import { projectTurnUsage } from "../src/opencode/runtime/turn-stream-usage"
import { detectForeignCompactionCapability } from "../src/opencode/runtime/compaction-sync"
import { reconcileAmbiguous } from "../src/opencode/runtime/binding-recovery"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import type { HarnessEngine } from "../src/engine-port"
import type { AcpEvents } from "../src/acp"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  createNativeDelegationDriver,
} from "../src/opencode/provider-adapter"
import { rootParentage } from "./support/parentage"
import { simulatedNativeIds } from "./support/native-inputs"
import { DEVIN_WIRE } from "./support/dialect-fixtures"

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const emptyUsage = (): LanguageModelV3Usage => ({
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
})

const makeStubDriver = (label: string, ownedChildren: readonly string[] = []): NativeDelegationDriver => {
  const owned = new Set(ownedChildren)
  return {
    specificationVersion: "v3",
    provider: "devin",
    modelId: "nd-delegate",
    supportedUrls: {},
    doStream: async () => ({
      stream: new ReadableStream<LanguageModelV3StreamPart>({
        start: (controller) => {
          controller.enqueue({ type: "stream-start", warnings: [] })
          controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: label }, usage: emptyUsage() })
          controller.close()
        },
      }),
    }),
    doGenerate: async () => ({
      content: [],
      warnings: [],
      usage: emptyUsage(),
      finishReason: { unified: "stop", raw: label },
    }),
    inFlightClaim: () => undefined,
    childState: async () => "settled",
    childInspection: async () => ({ kind: "unbound" }),
    childCheckpoint: async () => ({ kind: "unbound" }),
    ownsChild: (id) => owned.has(id),
    hasActiveForegroundSubagents: () => false,
    forgetSession: async () => {},
    noteChildTerminal: () => {},
    interruptSession: async () => {},
    observeAuthEpoch: async () => {},
    onAuthEpochAdvance: () => () => {},
    hostPermissionAsked: () => {},
    hostPermissionReply: () => {},
    hostPermissionEvaluate: () => {},
    reconcilePendingPermissions: async () => {},
    dropPermissionReplies: () => {},
    isIdle: () => true,
    retire: async () => {},
    close: async () => {},
  }
}

const makeCallOptions = (sessionID: string): LanguageModelV3CallOptions => ({
  prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
  headers: {
    "x-opencode-session-id": sessionID,
    "x-hmoc-delegation-kind": "primary",
  },
})

const readFinishRaw = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<string | undefined> => {
  const reader = stream.getReader()
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) return undefined
      if (next.value.type === "finish") return next.value.finishReason.raw
    }
  } finally {
    reader.releaseLock()
  }
}

const makeLegacyPreAdr022OwnershipClosure = (): Record<string, unknown> => {
  const entries = new Map<string, { activeTurn?: ActiveTurnLease; foregroundSubagents: Set<string>; foreignExecuted: Set<string> }>()
  const listeners = new Map<string, Set<(sessionID: string) => void>>()
  const backgroundSubagents = new Set<string>()
  const getOrCreate = (sessionID: string) => {
    let entry = entries.get(sessionID)
    if (entry === undefined) {
      entry = { foregroundSubagents: new Set(), foreignExecuted: new Set() }
      entries.set(sessionID, entry)
    }
    return entry
  }
  const pruneIfEmpty = (sessionID: string) => {
    const entry = entries.get(sessionID)
    if (entry !== undefined && entry.activeTurn === undefined && entry.foregroundSubagents.size === 0 && entry.foreignExecuted.size === 0) {
      entries.delete(sessionID)
    }
  }
  // Exact 1e96d59d shape: 11 methods, intentionally omitting registerBackgroundClearListener and bag.v2 symbol.
  return {
    beginTurn(lease: ActiveTurnLease) {
      getOrCreate(lease.sessionID).activeTurn = lease
    },
    endTurn(sessionID: string, harness: string, turnId: string) {
      const entry = entries.get(sessionID)
      if (entry?.activeTurn?.harness === harness && entry.activeTurn.turnId === turnId) {
        entry.activeTurn = undefined
        pruneIfEmpty(sessionID)
      }
    },
    setForegroundSubagent(parentSessionID: string, childSessionID: string, active: boolean) {
      if (active) getOrCreate(parentSessionID).foregroundSubagents.add(childSessionID)
      else {
        entries.get(parentSessionID)?.foregroundSubagents.delete(childSessionID)
        pruneIfEmpty(parentSessionID)
      }
    },
    setForeignExecuted(sessionID: string, childSessionID: string, active: boolean) {
      if (active) getOrCreate(sessionID).foreignExecuted.add(childSessionID)
      else {
        entries.get(sessionID)?.foreignExecuted.delete(childSessionID)
        pruneIfEmpty(sessionID)
      }
    },
    markBackgroundSubagent(childSessionID: string) {
      backgroundSubagents.add(childSessionID)
    },
    isBackgroundSubagent(childSessionID: string) {
      return backgroundSubagents.has(childSessionID)
    },
    clearBackgroundSubagent(childSessionID: string) {
      backgroundSubagents.delete(childSessionID)
    },
    activeStateOf(sessionID: string) {
      const entry = entries.get(sessionID)
      if (entry === undefined) return undefined
      return {
        ...(entry.activeTurn === undefined ? {} : { activeTurn: entry.activeTurn }),
        foregroundSubagents: new Set(entry.foregroundSubagents),
        foreignExecuted: new Set(entry.foreignExecuted),
      }
    },
    registerEvictionListener(harness: string, evict: (sessionID: string) => void) {
      let set = listeners.get(harness)
      if (set === undefined) {
        set = new Set()
        listeners.set(harness, set)
      }
      set.add(evict)
      return () => {
        listeners.get(harness)?.delete(evict)
      }
    },
    evictOtherDrivers(sessionID: string) {
      for (const set of listeners.values()) {
        for (const evict of set) evict(sessionID)
      }
    },
    forgetSession(sessionID: string) {
      entries.delete(sessionID)
      backgroundSubagents.delete(sessionID)
    },
  }
}

const makeLegacyPreAdr022DispatchCell = (provider: string, modelId: string, initialDriver: NativeDelegationDriver): ProviderDispatchCell => {
  const owned = new Map<object, NativeDelegationDriver>()
  let active: NativeDelegationDriver | undefined = initialDriver
  const language: NativeDelegationDriver = {
    specificationVersion: "v3",
    provider,
    modelId,
    supportedUrls: {},
    doStream: async (call) => (active ?? initialDriver).doStream(call),
    doGenerate: async (call) => (active ?? initialDriver).doGenerate(call),
    inFlightClaim: (id) => (active ?? initialDriver).inFlightClaim(id),
    childState: (id) => (active ?? initialDriver).childState(id),
    childInspection: (id) => (active ?? initialDriver).childInspection(id),
    childCheckpoint: (id) => (active ?? initialDriver).childCheckpoint(id),
    ownsChild: (id) => (active ?? initialDriver).ownsChild(id),
    hasActiveForegroundSubagents: (id) => (active ?? initialDriver).hasActiveForegroundSubagents?.(id) === true,
    forgetSession: async (id) => {
      await (active ?? initialDriver).forgetSession?.(id)
    },
    noteChildTerminal: (id) => (active ?? initialDriver).noteChildTerminal?.(id),
    interruptSession: async (id, seq) => {
      await (active ?? initialDriver).interruptSession?.(id, seq)
    },
    observeAuthEpoch: async (epoch) => {
      await (active ?? initialDriver).observeAuthEpoch?.(epoch)
    },
    onAuthEpochAdvance: (cb) => (active ?? initialDriver).onAuthEpochAdvance?.(cb) ?? (() => {}),
    hostPermissionAsked: (asked) => (active ?? initialDriver).hostPermissionAsked?.(asked),
    hostPermissionReply: (reply) => (active ?? initialDriver).hostPermissionReply(reply),
    hostPermissionEvaluate: (event) => (active ?? initialDriver).hostPermissionEvaluate?.(event),
    reconcilePendingPermissions: async () => {
      await (active ?? initialDriver).reconcilePendingPermissions?.()
    },
    dropPermissionReplies: () => (active ?? initialDriver).dropPermissionReplies(),
    isIdle: () => (active ?? initialDriver).isIdle(),
    retire: async () => {
      await (active ?? initialDriver).retire()
    },
    close: async () => {
      await (active ?? initialDriver).close()
    },
  }
  return {
    provider,
    language,
    adopt(generation, token) {
      owned.set(token, generation.driver)
      active = generation.driver
    },
    async retire(token) {
      owned.delete(token)
    },
    forget(token) {
      owned.delete(token)
    },
    owners() {
      return [...owned.values()]
    },
    driverFor() {
      return active
    },
    childInspection: (id) => language.childInspection(id),
    childState: (id) => language.childState(id),
    childCheckpoint: (id) => language.childCheckpoint(id),
    observeAuthEpoch: async () => {},
    forwardAuthEpoch: () => {},
    deliverAsked: () => {},
    deliverReply: () => {},
    deliverEvaluate: () => {},
    armEvaluateWitness: () => {},
    disarmEvaluateWitness: () => {},
    reconcilePermissions: async () => {},
    deliverTerminal: () => {},
    interruptSession: async () => {},
    forgetSession: async () => {},
    noteQuiescence: () => {},
    ensureWorkEvents: async () => {},
  }
}

const TERMINAL_EVENT_RE = /^session\.execution\.(succeeded|failed|interrupted|cancelled|deleted)$/

// Offline faithful reproduction of the published 0.8.1 (`79c1fc85`)
// `createDispatchCell` closure: native witness arm/disarm set, real work-event
// transport through openNativeWorkEvents, permission fan-out to owners,
// terminal events draining quiescence only, and `forgetSession` present on both
// cell and language while `interruptSession`/`language.noteChildTerminal` are
// absent.
type Faithful081Cell = Omit<ProviderDispatchCell, "interruptSession"> & {
  readonly interruptSession?: ProviderDispatchCell["interruptSession"]
}

const makeFaithful081DispatchCell = (provider: string, modelId: string): Faithful081Cell => {
  const owners = new Map<object, DispatchGeneration>()
  const ownerBridges = new Map<object, NonNullable<DispatchCellDeps["permissionBridge"]>>()
  const drainingBridges = new Set<NonNullable<DispatchCellDeps["permissionBridge"]>>()
  const retired = new Set<object>()
  const closing = new Set<object>()
  const armedEvaluateTokens = new Set<object>()
  let current: DispatchGeneration | undefined
  let deps: DispatchCellDeps | undefined
  let journalSink: DispatchCellDeps["journal"]
  const journal = (entry: Record<string, unknown>): void => {
    try {
      journalSink?.({ provider, ...entry })
    } catch {
      // Legacy journal sink is observability only.
    }
  }
  type RawEvents =
    | { readonly kind: "idle" }
    | { readonly kind: "opening"; readonly abort: AbortController; readonly promise: Promise<NativeWorkEventSubscription> }
    | { readonly kind: "ready"; readonly abort: AbortController; readonly subscription: NativeWorkEventSubscription }
    | { readonly kind: "closing"; readonly promise: Promise<void> }
    | { readonly kind: "failed"; readonly error: Error; readonly at: number; readonly feed: "never-established" | "established" }
  let events: RawEvents = { kind: "idle" }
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
    const closingState: RawEvents = { kind: "closing", promise }
    events = closingState
    void promise.then(() => {
      if (events === closingState) events = { kind: "idle" }
      if (current === undefined && owners.size === 0 && isQuiescent()) deps = undefined
    })
    return promise
  }
  const inOwners = (generation: DispatchGeneration): boolean => {
    for (const owned of owners.values()) if (owned === generation) return true
    return false
  }
  const liveCurrent = (): DispatchGeneration | undefined =>
    current !== undefined && inOwners(current) ? current : undefined
  const ownerFor = (childSessionID: string): NativeDelegationDriver | undefined => {
    for (const generation of owners.values()) {
      if (generation.driver.ownsChild(childSessionID)) return generation.driver
    }
    return undefined
  }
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
        if (close !== undefined) void close
      }
    }
    if (isQuiescent()) {
      if (events.kind === "failed") events = { kind: "idle" }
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
    const rawData: unknown = event.data
    const data = isObject(rawData) ? rawData : undefined
    if (TERMINAL_EVENT_RE.test(event.type)) {
      const childSessionID = typeof data?.["sessionID"] === "string" ? data["sessionID"] : undefined
      if (childSessionID === undefined) return
      const parentSessionID = typeof data?.["parentID"] === "string" ? data["parentID"] : undefined
      drainTerminal(parentSessionID, childSessionID)
    }
  }
  const failEvents = (abort: AbortController, cause: unknown): void => {
    if ((events.kind !== "opening" && events.kind !== "ready") || events.abort !== abort) return
    const previous = events
    const error = cause instanceof Error ? cause : new Error("native work event channel unavailable")
    const established = previous.kind === "ready" || establishedFeeds.has(previous.abort)
    const at = Date.now()
    events = { kind: "failed", error, at, feed: established ? "established" : "never-established" }
    abort.abort()
    if (previous.kind === "ready") void previous.subscription.close()
    if (established) {
      for (const driver of drivers()) {
        driver.dropPermissionReplies()
        const cancel = driver.cancelWork
        if (cancel !== undefined) void Promise.resolve(cancel.call(driver)).catch(() => {})
      }
      void reconcilePermissions().catch(() => {})
    }
    noteQuiescence()
  }
  const openEvents = (intent: "caller" | "observer" = "caller"): Promise<NativeWorkEventSubscription> => {
    const currentEvents = events
    if (currentEvents.kind === "ready") return Promise.resolve(currentEvents.subscription)
    if (currentEvents.kind === "opening") return currentEvents.promise
    if (currentEvents.kind === "closing") return currentEvents.promise.then(() => openEvents(intent))
    if (currentEvents.kind === "failed") {
      if (currentEvents.feed === "established") {
        if (!isQuiescent()) return Promise.reject(currentEvents.error)
        noteQuiescence()
        if (intent === "observer") return Promise.reject(new Error("native work event channel unavailable"))
      } else if (Date.now() - currentEvents.at < (deps?.eventsReopenCooldownMs ?? 2_000)) {
        return Promise.reject(currentEvents.error)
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
      const endpoint = await Promise.race([openingDeps.resolveEndpoint(), cancelled]).finally(() =>
        abort.signal.removeEventListener("abort", cancelResolution),
      )
      if (abort.signal.aborted) throw new Error("native work event channel cancelled")
      if (endpoint === undefined) throw new Error("native work event channel: no host service endpoint resolved")
      const sub = await openNativeWorkEvents(endpoint, {
        signal: abort.signal,
        onEvent: deliverEvent,
        onEstablished: () => establishedFeeds.add(abort),
        onDisconnect: (error) => failEvents(abort, error),
        fetch: openingDeps.fetch,
      })
      const state = events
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
  const ensureWorkEvents = async (intent: "caller" | "observer" = "caller"): Promise<void> => {
    const sub = await openEvents(intent)
    if (events.kind !== "ready" || events.subscription !== sub) {
      throw new Error("native work event channel unavailable")
    }
  }
  const servingDriver = (childSessionID: string): NativeDelegationDriver | undefined =>
    ownerFor(childSessionID) ?? liveCurrent()?.driver ?? drivers()[0]
  const rawLanguage: NativeDelegationDriver = {
    specificationVersion: "v3",
    provider,
    modelId,
    supportedUrls: {},
    doStream: async (call) => {
      const target = servingDriver(call.headers?.["x-opencode-session-id"] ?? "")
      if (target === undefined) throw new Error("dormant")
      return target.doStream(call)
    },
    doGenerate: async (call) => {
      const target = servingDriver(call.headers?.["x-opencode-session-id"] ?? "")
      if (target === undefined) throw new Error("dormant")
      return target.doGenerate(call)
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
    forgetSession: async (sessionID) => {
      await Promise.all(drivers().map((driver) => Promise.resolve(driver.forgetSession?.(sessionID)).catch(() => {})))
      noteQuiescence()
    },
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
    provider,
    language: rawLanguage,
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
      if (generation !== undefined && current === generation) current = undefined
      if (!owners.delete(token)) return
      journal({ event: "dispatch-cell.forget", owners: owners.size })
      noteQuiescence()
    },
    owners: drivers,
    driverFor(childSessionID) {
      return ownerFor(childSessionID) ?? liveCurrent()?.driver
    },
    childInspection(childSessionID) {
      const owner = servingDriver(childSessionID)
      return owner === undefined ? Promise.resolve({ kind: "unbound" as const }) : owner.childInspection(childSessionID)
    },
    childState(childSessionID) {
      const owner = servingDriver(childSessionID)
      return owner === undefined ? Promise.resolve("unknown" as const) : owner.childState(childSessionID)
    },
    childCheckpoint(childSessionID) {
      const owner = servingDriver(childSessionID)
      return owner === undefined ? Promise.resolve({ kind: "unbound" as const }) : owner.childCheckpoint(childSessionID)
    },
    async observeAuthEpoch(authEpoch) {
      await Promise.all(drivers().map((driver) => Promise.resolve(driver.observeAuthEpoch?.(authEpoch))))
    },
    forwardAuthEpoch(harnessId, authEpoch) {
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

const makeRecordingDriver = (label: string, ownedChildren: readonly string[] = []) => {
  const replies: HostPermissionReply[] = []
  const asked: HostPermissionAsked[] = []
  const interrupts: Array<{ readonly sessionID: string; readonly seq: number | undefined }> = []
  const terminals: string[] = []
  const state = { dropped: 0, cancels: 0, armCalls: 0, disarmCalls: 0, retired: false, idle: true, hold: false }
  const driver: NativeDelegationDriver = {
    ...makeStubDriver(label, ownedChildren),
    isIdle: () => state.idle,
    hasRetirementHold: () => state.hold,
    hostPermissionAsked: (event) => {
      asked.push(event)
    },
    hostPermissionReply: (reply) => {
      replies.push(reply)
    },
    interruptSession: async (sessionID, seq) => {
      interrupts.push({ sessionID, seq })
    },
    noteChildTerminal: (childSessionID) => {
      terminals.push(childSessionID)
    },
    dropPermissionReplies: () => {
      state.dropped += 1
    },
    cancelWork: async () => {
      state.cancels += 1
    },
    armPermissionEvaluateWitness: () => {
      state.armCalls += 1
    },
    disarmPermissionEvaluateWitness: () => {
      state.disarmCalls += 1
    },
    reconcilePendingPermissions: async () => {},
    retire: async () => {
      state.retired = true
    },
    close: async () => {},
  }
  return { driver, state, replies, asked, interrupts, terminals }
}

const makeControlledSse = () => {
  const encoder = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let wake: (() => void) | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(inner) {
      controller = inner
    },
    pull: () =>
      new Promise<void>((resolve) => {
        wake = resolve
      }),
  })
  const release = (): void => {
    const pending = wake
    wake = undefined
    pending?.()
  }
  const send = (event: Record<string, unknown>): void => {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
    release()
  }
  return {
    stream,
    send,
    connected: (): void => send({ id: "evt_connected", type: "server.connected", data: {} }),
    asked: (requestID: string, sessionID: string): void =>
      send({ id: `evt_ask_${requestID}`, type: "permission.asked", data: { id: requestID, sessionID } }),
    replied: (requestID: string, reply: string): void =>
      send({ id: `evt_reply_${requestID}`, type: "permission.replied", data: { requestID, reply } }),
    interrupted: (childSessionID: string, parentID: string, seq: number): void =>
      send({
        id: `evt_int_${childSessionID}`,
        type: "session.execution.interrupted",
        durable: { seq },
        data: { sessionID: childSessionID, parentID },
      }),
    terminal: (childSessionID: string, parentID: string): void =>
      send({
        id: `evt_term_${childSessionID}`,
        type: "session.execution.succeeded",
        data: { sessionID: childSessionID, parentID },
      }),
    end: (): void => {
      controller.close()
      release()
    },
  }
}

const sseFetch = (sse: ReturnType<typeof makeControlledSse>): typeof globalThis.fetch =>
  Object.assign(
    async (): Promise<Response> =>
      new Response(sse.stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    { preconnect: globalThis.fetch.preconnect },
  )

const plantDispatchCell = (
  provider: string,
  location: { readonly directory: string },
  cell: object,
): void => {
  const cells = (globalThis.__hmocStewardDispatchCellsV1 ??= new Map())
  let perProvider = cells.get(provider)
  if (perProvider === undefined) {
    perProvider = new Map()
    cells.set(provider, perProvider)
  }
  const mapSetFn = Reflect.get(perProvider, "set")
  expect(typeof mapSetFn).toBe("function")
  Reflect.apply(mapSetFn, perProvider, [dispatchLocationKey(location), cell])
}

const waitForCondition = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition not reached")
}

describe("ACP-V2-67 Stage 1: Hot-reload-safe globalThis trampoline bags", () => {
  test("dispatch-cell: ADR-022 -> ADR-022+ preserves cell & language identity, refreshes bag.impl, and routes host-cached language.doStream through refreshed impl", async () => {
    const uniqueDir = `/tmp/hmoc-67-dc-id-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const cellA = dispatchCellFor("devin", "nd-delegate", { directory: uniqueDir })
    const cachedLang = cellA.language

    const bagKey = Symbol.for("hmoc.steward.dispatchCell.bag.v2")
    const bag: unknown = Reflect.get(cellA, bagKey)
    expect(isObject(bag)).toBe(true)
    if (!isObject(bag)) return
    expect(bag["version"]).toBe(2)
    const implA = bag["impl"]
    expect(isObject(implA)).toBe(true)

    const tokenA = {}
    cellA.adopt({ driver: makeStubDriver("snap-a") }, tokenA, { resolveEndpoint: async () => undefined })
    const rawA = await readFinishRaw((await cachedLang.doStream(makeCallOptions("ses_dc_1"))).stream)
    expect(rawA).toBe("snap-a")

    // Simulate cross-snapshot reload loading a distinct module instance of dispatch-cell.ts.
    const modulePath = join(import.meta.dir, "..", "src", "delegation", "dispatch-cell.ts")
    const reloaded: unknown = await import(`${modulePath}?snapshot=adr022_b_${Date.now()}`)
    const reloadedDispatchCellFor = isObject(reloaded) ? reloaded["dispatchCellFor"] : undefined
    expect(typeof reloadedDispatchCellFor).toBe("function")
    if (typeof reloadedDispatchCellFor !== "function") return

    const cellB: unknown = reloadedDispatchCellFor("devin", "nd-delegate", { directory: uniqueDir })
    expect(cellB).toBe(cellA)
    expect(isObject(cellB) ? cellB["language"] : undefined).toBe(cachedLang)

    const implB = bag["impl"]
    expect(isObject(implB)).toBe(true)
    expect(implB).not.toBe(implA)

    // Instrument refreshed Snapshot B bag.impl.language.doStream and prove pre-reload host-cached
    // `cachedLang.doStream(...)` executes Snapshot B's refreshed impl rather than Snapshot A's closure.
    let invokedRefreshedImpl = false
    if (isObject(implB) && isObject(implB["language"])) {
      const langImplB = implB["language"]
      const origDoStream = langImplB["doStream"]
      expect(typeof origDoStream).toBe("function")
      if (typeof origDoStream === "function") {
        Reflect.set(langImplB, "doStream", async (call: LanguageModelV3CallOptions) => {
          invokedRefreshedImpl = true
          return origDoStream(call)
        })
      }
    }

    const tokenB = {}
    cellA.adopt({ driver: makeStubDriver("snap-b") }, tokenB, { resolveEndpoint: async () => undefined })
    const rawB = await readFinishRaw((await cachedLang.doStream(makeCallOptions("ses_dc_1"))).stream)
    expect(rawB).toBe("snap-b")
    expect(invokedRefreshedImpl).toBe(true)

    cellA.forget(tokenA)
    cellA.forget(tokenB)
  })

  test("dispatch-cell: downgrade simulator invokes all 23 ProviderDispatchCell members and all 25 language members directly with zero TypeError", async () => {
    const uniqueDir = `/tmp/hmoc-67-dc-down-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const location = { directory: uniqueDir }
    dispatchCellFor("devin", "nd-delegate", location)

    const globalMap = globalThis.__hmocStewardDispatchCellsV1
    const stored = globalMap?.get("devin")?.get(dispatchLocationKey(location))
    expect(stored).toBeDefined()
    if (stored === undefined) return

    const token = {}
    const driver = makeStubDriver("downgrade-check", ["ses_child_dg"])
    expect(stored.provider).toBe("devin")
    expect(stored.language.specificationVersion).toBe("v3")
    expect(stored.language.provider).toBe("devin")
    expect(stored.language.modelId).toBe("nd-delegate")
    expect(stored.language.supportedUrls).toEqual({})

    stored.adopt({ driver }, token, { resolveEndpoint: async () => undefined })
    expect(stored.owners().length).toBe(1)
    expect(stored.driverFor("ses_child_dg")).toBe(driver)
    expect(await stored.childInspection("ses_child_dg")).toEqual({ kind: "unbound" })
    expect(await stored.childState("ses_child_dg")).toBe("settled")
    expect(await stored.childCheckpoint("ses_child_dg")).toEqual({ kind: "unbound" })
    await stored.observeAuthEpoch(1)
    await stored.forwardAuthEpoch("devin", 1)
    stored.deliverAsked({ sessionID: "ses_child_dg", requestID: "req_1" })
    stored.deliverReply({ sessionID: "ses_child_dg", requestID: "req_1", reply: "once" })
    stored.deliverEvaluate({ sessionID: "ses_child_dg", effect: "ask" })
    stored.armEvaluateWitness(token)
    stored.disarmEvaluateWitness(token)
    await stored.reconcilePermissions()
    stored.deliverTerminal(undefined, "ses_child_dg")
    await stored.interruptSession("ses_child_dg")
    await stored.forgetSession?.("ses_child_dg")
    stored.noteQuiescence()
    await expect(stored.ensureWorkEvents("observer")).rejects.toThrow()

    // Exercise all 21 language methods on the stored trampoline language facade.
    const lang = stored.language
    expect(await readFinishRaw((await lang.doStream(makeCallOptions("ses_child_dg"))).stream)).toBe("downgrade-check")
    expect((await lang.doGenerate(makeCallOptions("ses_child_dg"))).finishReason.raw).toBe("generate")
    expect(lang.inFlightClaim("ses_child_dg")).toBeUndefined()
    expect(await lang.childState("ses_child_dg")).toBe("settled")
    expect(await lang.childInspection("ses_child_dg")).toEqual({ kind: "unbound" })
    expect(await lang.childCheckpoint("ses_child_dg")).toEqual({ kind: "unbound" })
    expect(lang.ownsChild("ses_child_dg")).toBe(true)
    expect(lang.hasActiveForegroundSubagents?.("ses_child_dg")).toBe(false)
    await lang.forgetSession?.("ses_child_dg")
    lang.noteChildTerminal?.("ses_child_dg")
    await lang.interruptSession?.("ses_child_dg")
    await lang.observeAuthEpoch?.(2)
    const offAuth = lang.onAuthEpochAdvance?.(() => {})
    offAuth?.()
    lang.hostPermissionAsked?.({ sessionID: "ses_child_dg", requestID: "req_2" })
    lang.hostPermissionReply({ sessionID: "ses_child_dg", requestID: "req_2", reply: "once" })
    lang.hostPermissionEvaluate?.({ sessionID: "ses_child_dg", effect: "ask" })
    await lang.reconcilePendingPermissions?.()
    lang.dropPermissionReplies()
    expect(lang.isIdle()).toBe(true)
    await lang.retire()
    await lang.close()

    await stored.retire(token)
    stored.forget(token)
  })

  test("dispatch-cell: pre-ADR-022 legacy closure upgrades cleanly with unwrap handle, zero adapter chaining on legacy -> B -> C, and in-flight pre-ADR-022 language continues cleanly", async () => {
    const uniqueDir = `/tmp/hmoc-67-dc-legacy-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const location = { directory: uniqueDir }
    const locKey = dispatchLocationKey(location)

    const legacyDriver = makeStubDriver("legacy-inflight", ["ses_leg_child"])
    const rawLegacyCell = makeLegacyPreAdr022DispatchCell("devin", "nd-delegate", legacyDriver)
    const preReloadHostCachedLang = rawLegacyCell.language

    // Plant pre-ADR-022 legacy closure directly into globalThis.__hmocStewardDispatchCellsV1.
    const cells = (globalThis.__hmocStewardDispatchCellsV1 ??= new Map())
    let perProvider = cells.get("devin")
    if (perProvider === undefined) {
      perProvider = new Map()
      cells.set("devin", perProvider)
    }
    perProvider.set(locKey, rawLegacyCell)

    // Snapshot B upgrades the legacy closure.
    const adapterB = dispatchCellFor("devin", "nd-delegate", location)
    expect(adapterB).not.toBe(rawLegacyCell)
    expect(Reflect.get(adapterB, Symbol.for("hmoc.steward.dispatchCell.rawLegacy"))).toBe(rawLegacyCell)
    expect(perProvider.get(locKey)).toBe(adapterB)

    // Pre-ADR-022 host-cached language finishes cleanly against rawLegacyCell.
    const legacyRaw = await readFinishRaw((await preReloadHostCachedLang.doStream(makeCallOptions("ses_leg_child"))).stream)
    expect(legacyRaw).toBe("legacy-inflight")

    // Snapshot C reloads over Snapshot B: unwraps to single rawLegacyCell, preserves adapterC === adapterB!
    const modulePath = join(import.meta.dir, "..", "src", "delegation", "dispatch-cell.ts")
    const reloadedC: unknown = await import(`${modulePath}?snapshot=adr022_leg_c_${Date.now()}`)
    const reloadedForC = isObject(reloadedC) ? reloadedC["dispatchCellFor"] : undefined
    expect(typeof reloadedForC).toBe("function")
    if (typeof reloadedForC !== "function") return

    const adapterC: unknown = reloadedForC("devin", "nd-delegate", location)
    expect(adapterC).toBe(adapterB)
    expect(isObject(adapterC) ? adapterC["language"] : undefined).toBe(adapterB.language)
    expect(Reflect.get(adapterB, Symbol.for("hmoc.steward.dispatchCell.rawLegacy"))).toBe(rawLegacyCell)
  })

  test("dispatch-cell: published 0.8.1 (79c1fc85, omitting interruptSession & language.noteChildTerminal; includes forgetSession) and 0.7.x legacy cells upgrade without orphaning live owners and fan out synthesized fallbacks", async () => {
    // 1. Real 0.8.1 (79c1fc85) shape: HAS forgetSession on both cell and language;
    // omits cell/language interruptSession and language.noteChildTerminal.
    const uniqueDir081 = `/tmp/hmoc-67-dc-081-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const location081 = { directory: uniqueDir081 }
    const locKey081 = dispatchLocationKey(location081)
    const interrupts081: Array<{ readonly sessionID: string; readonly seq: number | undefined }> = []
    let quiescence081 = 0
    const liveDriver081: NativeDelegationDriver = {
      ...makeStubDriver("owner-081", ["ses_081_child"]),
      interruptSession: async (sessionID, seq) => {
        interrupts081.push({ sessionID, seq })
      },
    }
    const baseCell081 = makeLegacyPreAdr022DispatchCell("devin", "nd-delegate", liveDriver081)
    const token081 = {}
    baseCell081.adopt({ driver: liveDriver081 }, token081, { resolveEndpoint: async () => undefined })
    const raw081: Record<string, unknown> = {
      ...baseCell081,
      noteQuiescence: () => {
        quiescence081 += 1
      },
      language: {
        ...baseCell081.language,
      },
    }
    delete raw081["interruptSession"]
    expect(typeof raw081["forgetSession"]).toBe("function")
    if (isObject(raw081["language"])) {
      expect(typeof raw081["language"]["forgetSession"]).toBe("function")
      delete raw081["language"]["interruptSession"]
      delete raw081["language"]["noteChildTerminal"]
    }

    const cells = (globalThis.__hmocStewardDispatchCellsV1 ??= new Map())
    let perProvider = cells.get("devin")
    if (perProvider === undefined) {
      perProvider = new Map()
      cells.set("devin", perProvider)
    }
    const mapSet = Reflect.get(perProvider, "set")
    expect(typeof mapSet).toBe("function")
    Reflect.apply(mapSet, perProvider, [locKey081, raw081])

    const adapter081 = dispatchCellFor("devin", "nd-delegate", location081)
    expect(Reflect.get(adapter081, Symbol.for("hmoc.steward.dispatchCell.rawLegacy"))).toBe(raw081)
    expect(typeof adapter081.forgetSession).toBe("function")
    // Live owner survived upgrade (cell was NOT orphaned/replaced with an empty fresh cell!).
    expect(adapter081.owners()).toEqual([liveDriver081])
    await adapter081.interruptSession("ses_081_child", 7)
    expect(interrupts081).toEqual([{ sessionID: "ses_081_child", seq: 7 }])
    expect(quiescence081).toBe(1)
    await adapter081.language.interruptSession?.("ses_081_child", 8)
    expect(interrupts081).toEqual([
      { sessionID: "ses_081_child", seq: 7 },
      { sessionID: "ses_081_child", seq: 8 },
    ])
    expect(quiescence081).toBe(2)

    // 2. Earlier 0.7.x shape: also omits deliverEvaluate, armEvaluateWitness, disarmEvaluateWitness, reconcilePermissions.
    const uniqueDir07x = `/tmp/hmoc-67-dc-07x-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const location07x = { directory: uniqueDir07x }
    const locKey07x = dispatchLocationKey(location07x)
    const evals07x: string[] = []
    let armed07x = 0
    let disarmed07x = 0
    let reconciled07x = 0
    const liveDriver07x: NativeDelegationDriver = {
      ...makeStubDriver("owner-07x", ["ses_07x_child"]),
      hostPermissionEvaluate: (ev) => {
        if (ev.sessionID !== undefined) evals07x.push(ev.sessionID)
      },
      armPermissionEvaluateWitness: () => {
        armed07x += 1
      },
      disarmPermissionEvaluateWitness: () => {
        disarmed07x += 1
      },
      reconcilePendingPermissions: async () => {
        reconciled07x += 1
      },
    }
    const baseCell07x = makeLegacyPreAdr022DispatchCell("devin", "nd-delegate", liveDriver07x)
    const token07x = {}
    baseCell07x.adopt({ driver: liveDriver07x }, token07x, { resolveEndpoint: async () => undefined })
    const raw07x: Record<string, unknown> = {
      ...baseCell07x,
      language: { ...baseCell07x.language },
    }
    for (const key of [
      "interruptSession",
      "forgetSession",
      "deliverEvaluate",
      "armEvaluateWitness",
      "disarmEvaluateWitness",
      "reconcilePermissions",
    ]) {
      delete raw07x[key]
    }
    if (isObject(raw07x["language"])) {
      delete raw07x["language"]["interruptSession"]
      delete raw07x["language"]["hostPermissionEvaluate"]
      delete raw07x["language"]["reconcilePendingPermissions"]
    }
    Reflect.apply(mapSet, perProvider, [locKey07x, raw07x])

    const adapter07x = dispatchCellFor("devin", "nd-delegate", location07x)
    expect(Reflect.get(adapter07x, Symbol.for("hmoc.steward.dispatchCell.rawLegacy"))).toBe(raw07x)
    expect(adapter07x.owners()).toEqual([liveDriver07x])
    adapter07x.deliverEvaluate({ sessionID: "ses_07x_child", effect: "ask" })
    expect(evals07x).toEqual(["ses_07x_child"])
    const witnessA = {}
    const witnessB = {}
    adapter07x.armEvaluateWitness(witnessA)
    adapter07x.armEvaluateWitness(witnessB)
    expect(armed07x).toBe(2)
    // Disarming one token while another remains armed keeps witness armed.
    adapter07x.disarmEvaluateWitness(witnessA)
    expect(disarmed07x).toBe(0)
    adapter07x.disarmEvaluateWitness(witnessB)
    expect(disarmed07x).toBe(1)
    await adapter07x.reconcilePermissions()
    expect(reconciled07x).toBe(1)
  })

  test("dispatch-cell: pre-reload open SSE work-event callbacks route through refreshed bag.impl via getImpl()", async () => {
    const uniqueDir = `/tmp/hmoc-67-dc-sse-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const location = { directory: uniqueDir }
    const cellA = dispatchCellFor("devin", "nd-delegate", location)

    const encoder = new TextEncoder()
    let sseController: ReadableStreamDefaultController<Uint8Array> | undefined
    const sseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        sseController = controller
      },
    })
    const pushSse = (event: Record<string, unknown>): void => {
      sseController?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
    }
    const mockFetch: typeof globalThis.fetch = Object.assign(
      async (): Promise<Response> =>
        new Response(sseStream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      { preconnect: globalThis.fetch.preconnect },
    )

    let idle = false
    const tokenA = {}
    const driverA: NativeDelegationDriver = {
      ...makeStubDriver("sse-owner", ["ses_sse_child"]),
      isIdle: () => idle,
    }
    cellA.adopt({ driver: driverA }, tokenA, {
      resolveEndpoint: async () => ({
        url: "http://127.0.0.1:41999",
      }),
      fetch: mockFetch,
    })

    // Open the SSE channel under Snapshot A before reload.
    const openPromise = cellA.ensureWorkEvents("caller")
    pushSse({ id: "evt_connected", type: "server.connected", data: {} })
    await openPromise

    // Reload Snapshot B: swaps bag.impl while Snapshot A's SSE subscription remains open.
    const modulePath = join(import.meta.dir, "..", "src", "delegation", "dispatch-cell.ts")
    const reloadedB: unknown = await import(`${modulePath}?snapshot=adr022_sse_b_${Date.now()}`)
    const reloadedForB = isObject(reloadedB) ? reloadedB["dispatchCellFor"] : undefined
    expect(typeof reloadedForB).toBe("function")
    if (typeof reloadedForB !== "function") return
    reloadedForB("devin", "nd-delegate", location)

    const bag: unknown = Reflect.get(cellA, Symbol.for("hmoc.steward.dispatchCell.bag.v2"))
    expect(isObject(bag)).toBe(true)
    if (!isObject(bag)) return
    const implB: unknown = bag["impl"]
    expect(isObject(implB)).toBe(true)
    if (!isObject(implB)) return

    const observed: string[] = []
    for (const method of ["deliverAsked", "deliverReply", "deliverTerminal", "interruptSession"] as const) {
      const orig = implB[method]
      expect(typeof orig).toBe("function")
      if (typeof orig === "function") {
        Reflect.set(implB, method, (...args: unknown[]) => {
          observed.push(method)
          return Reflect.apply(orig, implB, args)
        })
      }
    }

    pushSse({ id: "evt_ask", type: "permission.asked", data: { sessionID: "ses_sse_child", id: "req_sse_1" } })
    pushSse({
      id: "evt_rep",
      type: "permission.replied",
      data: { sessionID: "ses_sse_child", requestID: "req_sse_1", reply: "once" },
    })
    pushSse({
      id: "evt_int",
      type: "session.execution.interrupted",
      durable: { seq: 11 },
      data: { sessionID: "ses_sse_child", parentID: "ses_sse_parent" },
    })

    // Wait briefly for the SSE reader microtasks to dispatch all 3 events.
    for (let i = 0; i < 20 && observed.length < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(observed).toEqual(["deliverAsked", "deliverReply", "interruptSession", "deliverTerminal"])

    idle = true
    sseController?.close()
    cellA.forget(tokenA)
  })

  test("session-ownership: ADR-022 -> ADR-022+ preserves identity and executes refreshed bag.impl", async () => {
    const locKey = `["/tmp/hmoc-67-own-id-${Date.now()}-${Math.random().toString(36).slice(2)}",null]`
    const ownershipA = sessionOwnershipRegistryFor(locKey)

    const bagKey = Symbol.for("hmoc.steward.ownership.bag.v2")
    const bag: unknown = Reflect.get(ownershipA, bagKey)
    expect(isObject(bag)).toBe(true)
    if (!isObject(bag)) return
    expect(bag["version"]).toBe(2)
    const implA = bag["impl"]
    expect(isObject(implA)).toBe(true)

    const modulePath = join(import.meta.dir, "..", "src", "opencode", "runtime", "session-ownership.ts")
    const reloaded: unknown = await import(`${modulePath}?snapshot=adr022_own_b_${Date.now()}`)
    const reloadedFor = isObject(reloaded) ? reloaded["sessionOwnershipRegistryFor"] : undefined
    expect(typeof reloadedFor).toBe("function")
    if (typeof reloadedFor !== "function") return

    const ownershipB: unknown = reloadedFor(locKey)
    expect(ownershipB).toBe(ownershipA)
    const implB = bag["impl"]
    expect(isObject(implB)).toBe(true)
    expect(implB).not.toBe(implA)

    let sawRefreshedMark = false
    if (isObject(implB)) {
      const origMark = implB["markBackgroundSubagent"]
      if (typeof origMark === "function") {
        Reflect.set(implB, "markBackgroundSubagent", (id: string) => {
          sawRefreshedMark = true
          return origMark(id)
        })
      }
    }
    ownershipA.markBackgroundSubagent("ses_bg_refresh")
    expect(sawRefreshedMark).toBe(true)
    expect(ownershipA.isBackgroundSubagent("ses_bg_refresh")).toBe(true)
    ownershipA.clearBackgroundSubagent("ses_bg_refresh")
  })

  test("session-ownership: pre-ADR-022 legacy 1e96d59d closure upgrade intercepts raw clear/forget, avoids chaining across B -> C, supports idempotent unsubscribe, tolerates frozen legacy, and supports all 12 methods on downgrade", async () => {
    const locKey = `["/tmp/hmoc-67-own-leg-${Date.now()}-${Math.random().toString(36).slice(2)}",null]`
    const rawLegacy = makeLegacyPreAdr022OwnershipClosure()
    const registries = (globalThis.__hmocStewardOwnershipRegistriesV1 ??= new Map())
    // Store raw legacy 11-method closure via Map.prototype.set on Reflect to keep zero casts.
    const setFn = Reflect.get(registries, "set")
    expect(typeof setFn).toBe("function")
    Reflect.apply(setFn, registries, [locKey, rawLegacy])

    // Snapshot B upgrades the legacy closure without crashing on registerBackgroundClearListener.
    const adapterB = sessionOwnershipRegistryFor(locKey)
    expect(adapterB).not.toBe(rawLegacy)
    expect(Reflect.get(adapterB, Symbol.for("hmoc.steward.ownership.rawLegacy"))).toBe(rawLegacy)
    expect(registries.get(locKey)).toBe(adapterB)

    // Register clear listener on Snapshot B.
    const cleared: string[] = []
    const unsubB = adapterB.registerBackgroundClearListener((childID) => {
      cleared.push(childID)
    })

    // Simulate Snapshot A's stale runtime calling rawLegacy.markBackgroundSubagent & rawLegacy.clearBackgroundSubagent directly!
    const rawMark = Reflect.get(rawLegacy, "markBackgroundSubagent")
    const rawClear = Reflect.get(rawLegacy, "clearBackgroundSubagent")
    const rawForget = Reflect.get(rawLegacy, "forgetSession")
    expect(typeof rawMark).toBe("function")
    expect(typeof rawClear).toBe("function")
    expect(typeof rawForget).toBe("function")
    if (typeof rawMark === "function" && typeof rawClear === "function" && typeof rawForget === "function") {
      Reflect.apply(rawMark, rawLegacy, ["ses_bg_raw_clear"])
      Reflect.apply(rawClear, rawLegacy, ["ses_bg_raw_clear"])
      expect(cleared).toEqual(["ses_bg_raw_clear"])

      Reflect.apply(rawMark, rawLegacy, ["ses_bg_raw_forget"])
      Reflect.apply(rawForget, rawLegacy, ["ses_bg_raw_forget"])
      expect(cleared).toEqual(["ses_bg_raw_clear", "ses_bg_raw_forget"])
    }

    // Reload Snapshot C over Snapshot B: preserves adapterC === adapterB, zero chaining, fires registrant EXACTLY ONCE!
    const modulePath = join(import.meta.dir, "..", "src", "opencode", "runtime", "session-ownership.ts")
    const reloadedC: unknown = await import(`${modulePath}?snapshot=adr022_own_c_${Date.now()}`)
    const reloadedForC = isObject(reloadedC) ? reloadedC["sessionOwnershipRegistryFor"] : undefined
    expect(typeof reloadedForC).toBe("function")
    if (typeof reloadedForC !== "function") return

    const adapterC: unknown = reloadedForC(locKey)
    expect(adapterC).toBe(adapterB)
    expect(Reflect.get(adapterB, Symbol.for("hmoc.steward.ownership.rawLegacy"))).toBe(rawLegacy)

    adapterB.markBackgroundSubagent("ses_bg_after_c")
    adapterB.clearBackgroundSubagent("ses_bg_after_c")
    expect(cleared).toEqual(["ses_bg_raw_clear", "ses_bg_raw_forget", "ses_bg_after_c"])

    // Idempotent unsubscribe: double call does not break or interfere with re-registration.
    unsubB()
    unsubB()
    adapterB.markBackgroundSubagent("ses_bg_unsub")
    adapterB.clearBackgroundSubagent("ses_bg_unsub")
    expect(cleared).toEqual(["ses_bg_raw_clear", "ses_bg_raw_forget", "ses_bg_after_c"])

    // A stale double-unsub must not remove a later re-registration of the same callback reference.
    const reregistered: string[] = []
    const sharedListener = (childID: string): void => {
      reregistered.push(childID)
    }
    const staleFirstUnsub = adapterB.registerBackgroundClearListener(sharedListener)
    staleFirstUnsub()
    staleFirstUnsub()
    const freshSecondUnsub = adapterB.registerBackgroundClearListener(sharedListener)
    staleFirstUnsub()
    adapterB.markBackgroundSubagent("ses_bg_reregistered")
    adapterB.clearBackgroundSubagent("ses_bg_reregistered")
    expect(reregistered).toEqual(["ses_bg_reregistered"])
    freshSecondUnsub()

    // Downgrade simulator: invoke all 12 SessionOwnershipRegistry methods on the stored entry with zero TypeError.
    const stored: SessionOwnershipRegistry | undefined = registries.get(locKey)
    expect(stored).toBeDefined()
    if (stored !== undefined) {
      stored.beginTurn({
        sessionID: "ses_dg_own",
        harness: "devin",
        turnId: "t1",
        transportRef: "devin/swe-2",
        modeAgent: "build",
        startedAt: Date.now(),
      })
      expect(stored.activeStateOf("ses_dg_own")?.activeTurn?.turnId).toBe("t1")
      stored.setForegroundSubagent("ses_dg_own", "ses_fg", true)
      stored.setForeignExecuted("ses_dg_own", "ses_fe", true)
      stored.markBackgroundSubagent("ses_bg_12")
      expect(stored.isBackgroundSubagent("ses_bg_12")).toBe(true)
      const offClear = stored.registerBackgroundClearListener(() => {})
      stored.clearBackgroundSubagent("ses_bg_12")
      offClear()
      const offEvict = stored.registerEvictionListener("claude-acp", () => {})
      stored.evictOtherDrivers("ses_dg_own", { kind: "harness", harness: "devin" })
      offEvict()
      stored.endTurn("ses_dg_own", "devin", "t1")
      stored.forgetSession("ses_dg_own")
    }

    // Defensive frozen legacy closure: upgrading must not throw even when own properties are non-writable/non-configurable.
    const frozenLocKey = `["/tmp/hmoc-67-own-frozen-${Date.now()}-${Math.random().toString(36).slice(2)}",null]`
    const frozenLegacy = Object.freeze(makeLegacyPreAdr022OwnershipClosure())
    Reflect.apply(setFn, registries, [frozenLocKey, frozenLegacy])

    const frozenAdapter = sessionOwnershipRegistryFor(frozenLocKey)
    const frozenCleared: string[] = []
    const offFrozen = frozenAdapter.registerBackgroundClearListener((id) => {
      frozenCleared.push(id)
    })
    frozenAdapter.markBackgroundSubagent("ses_frozen_bg")
    frozenAdapter.clearBackgroundSubagent("ses_frozen_bg")
    expect(frozenCleared).toEqual(["ses_frozen_bg"])
    offFrozen()
  })

  test("session-ownership: legacy upgrade cross-ID re-entrant clear notifies per-ID while same-ID forget->clear stays once-only", () => {
    const locKey = `["/tmp/hmoc-67-own-reentrant-${Date.now()}-${Math.random().toString(36).slice(2)}",null]`
    const background = new Set<string>()
    const legacyRaw: Record<string, unknown> = {
      beginTurn() {},
      endTurn() {},
      setForegroundSubagent() {},
      setForeignExecuted() {},
      markBackgroundSubagent(id: string) {
        background.add(id)
      },
      isBackgroundSubagent(id: string) {
        return background.has(id)
      },
      clearBackgroundSubagent(id: string) {
        background.delete(id)
      },
      activeStateOf() {
        return undefined
      },
      registerEvictionListener() {
        return () => {}
      },
      evictOtherDrivers() {},
      forgetSession(this: { clearBackgroundSubagent(id: string): void }, id: string) {
        if (id === "ses_bg_parent") {
          background.delete(id)
          this.clearBackgroundSubagent("ses_bg_nested")
        }
        // Same-ID forgetSession delegates removal solely to the nested original
        // clearBackgroundSubagent mutation; no masking pre-delete.
        if (id === "ses_bg_same") {
          this.clearBackgroundSubagent("ses_bg_same")
        }
      },
    }
    const registries = (globalThis.__hmocStewardOwnershipRegistriesV1 ??= new Map())
    const setFn = Reflect.get(registries, "set")
    expect(typeof setFn).toBe("function")
    Reflect.apply(setFn, registries, [locKey, legacyRaw])

    const adapter = sessionOwnershipRegistryFor(locKey)
    const cleared: string[] = []
    adapter.registerBackgroundClearListener((id) => {
      cleared.push(id)
    })
    adapter.markBackgroundSubagent("ses_bg_parent")
    adapter.markBackgroundSubagent("ses_bg_nested")
    adapter.markBackgroundSubagent("ses_bg_same")

    // Cross-ID clear invoked synchronously inside the parent's original clear must notify its own registrants.
    adapter.forgetSession("ses_bg_parent")
    expect(adapter.isBackgroundSubagent("ses_bg_parent")).toBe(false)
    expect(adapter.isBackgroundSubagent("ses_bg_nested")).toBe(false)
    expect(cleared.filter((id) => id === "ses_bg_parent")).toEqual(["ses_bg_parent"])
    expect(cleared.filter((id) => id === "ses_bg_nested")).toEqual(["ses_bg_nested"])

    // Same-ID forgetSession -> clearBackgroundSubagent re-entry must execute the nested
    // original clear mutation (background gone) and suppress only the duplicate notice.
    adapter.forgetSession("ses_bg_same")
    expect(adapter.isBackgroundSubagent("ses_bg_same")).toBe(false)
    expect(cleared.filter((id) => id === "ses_bg_same")).toEqual(["ses_bg_same"])
    expect(cleared).toHaveLength(3)
  })
})

describe("ACP-V2-67 Stage 2: Shared ACP v1 schema & catalog normalization", () => {
  test("accepts category: null, empty select groups, and preserves description, choice _meta, and option.type into ForeignOptionCatalog", () => {
    const decoded = decodeConfigOptionsResponse({
      configOptions: [
        {
          id: "model",
          name: "Model",
          description: "Choose model",
          category: "model",
          type: "select",
          currentValue: "swe-2",
          options: [
            {
              group: "recommended",
              name: "Recommended",
              options: [
                {
                  value: "swe-2",
                  name: "SWE-2",
                  description: "Fast SWE",
                  _meta: { [DEVIN_WIRE.meta.supportsImages]: true },
                },
              ],
            },
            {
              group: "empty_group",
              name: "Empty Group",
              options: [],
            },
            {
              group: "all",
              name: "All",
              options: [
                {
                  value: "swe-2",
                  name: "SWE-2 Duplicate Label",
                  _meta: { [DEVIN_WIRE.meta.supportsImages]: false },
                },
                {
                  value: "swe-2-max",
                  name: "SWE-2 Max",
                  _meta: null,
                },
              ],
            },
          ],
        },
        {
          id: "fast_mode",
          name: "Fast Mode",
          description: null,
          category: null,
          type: "boolean",
          currentValue: true,
        },
      ],
    })
    expect(decoded.kind).toBe("options")
    if (decoded.kind !== "options") return

    expect(decoded.configOptions.length).toBe(2)
    const modelOpt = decoded.configOptions[0]
    expect(modelOpt?.description).toBe("Choose model")
    expect(modelOpt?.type).toBe("select")
    expect(modelOpt?.options).toEqual([
      {
        value: "swe-2",
        name: "SWE-2",
        description: "Fast SWE",
        _meta: { [DEVIN_WIRE.meta.supportsImages]: true },
      },
      {
        value: "swe-2-max",
        name: "SWE-2 Max",
        _meta: null,
      },
    ])

    const fastOpt = decoded.configOptions[1]
    expect(fastOpt?.category).toBeUndefined()
    expect(fastOpt?.description).toBeUndefined()
    expect(fastOpt?.type).toBe("boolean")
    expect(fastOpt?.currentValue).toBe("true")

    const catalog = learnSessionCatalog({ configOptions: decoded.configOptions })
    expect(catalog.model?.type).toBe("select")
    expect(catalog.model?.description).toBe("Choose model")
    expect(catalog.model?.options[0]?._meta).toEqual({ [DEVIN_WIRE.meta.supportsImages]: true })
    expect(catalog.otherOptions.get("fast_mode")?.type).toBe("boolean")
  })

  test("rejects flat duplicates, same-group duplicates, malformed non-group items, and invalid choice _meta", () => {
    // Same-group duplicate still rejected.
    expect(
      decodeConfigOptionsResponse({
        configOptions: [
          {
            id: "m",
            type: "select",
            currentValue: "a",
            options: [{ group: "g1", name: "G1", options: [{ value: "a" }, { value: "a" }] }],
          },
        ],
      }).kind,
    ).toBe("malformed")

    // Flat duplicate still rejected.
    expect(
      decodeConfigOptionsResponse({
        configOptions: [{ id: "m", options: [{ value: "v" }, { value: "v" }] }],
      }).kind,
    ).toBe("malformed")

    // Non-group item carrying options: [] still rejected.
    expect(
      decodeConfigOptionsResponse({
        configOptions: [{ id: "a", options: [{ value: "v", options: [] }] }],
      }).kind,
    ).toBe("malformed")

    // Non-object choice _meta rejected.
    expect(
      decodeConfigOptionsResponse({
        configOptions: [{ id: "m", options: [{ value: "v", _meta: "not-an-object" }] }],
      }).kind,
    ).toBe("malformed")
  })

  test("protocol/config-projection accepts top-level empty select.options: [] and empty SessionConfigSelectGroup.options: []", () => {
    const projected = v1ConfigOptionsToCanonical([
      { id: "empty_flat", name: "Empty Flat", category: null, type: "select", currentValue: "x", options: [] },
      {
        id: "empty_group",
        name: "Empty Group",
        type: "select",
        currentValue: "x",
        options: [{ groupId: "g1", name: "G1", options: [] }],
      },
    ])
    expect(projected.issues).toEqual([])
    expect(projected.options).toEqual([
      { configId: "empty_flat", name: "Empty Flat", type: "select", currentValue: "x", options: [] },
      {
        configId: "empty_group",
        name: "Empty Group",
        type: "select",
        currentValue: "x",
        options: [{ groupId: "g1", name: "G1", options: [] }],
      },
    ])
  })

  test("DEFAULT_EFFORT_OPTION_IDS includes reasoning_effort and effort and findCatalogFacet matches them", () => {
    expect(DEFAULT_EFFORT_OPTION_IDS).toContain("reasoning_effort")
    expect(DEFAULT_EFFORT_OPTION_IDS).toContain("effort")
    expect(
      findCatalogFacet([{ id: "reasoning_effort", name: "Reasoning Effort", currentValue: "high" }], "effort")?.id,
    ).toBe("reasoning_effort")
    expect(findCatalogFacet([{ id: "effort", name: "Effort", currentValue: "medium" }], "effort")?.id).toBe("effort")
  })
})

describe("ACP-V2-67 Stage 3: Resilient write confirmation, boolean capability/writes, and catalog.permissions preservation", () => {
  test("wire initialize advertises clientCapabilities.session.configOptions.boolean: {} while Acp.clientCapabilities getter shape stays unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-67-init-caps-"))
    const logPath = join(dir, "wire.ndjson")
    const fakeBin = join(import.meta.dir, "fake-acp.ts")
    const acp = await Acp.spawn({
      argv: [process.execPath, fakeBin],
      cwd: dir,
      env: { FAKE_ACP_LOG: logPath, FAKE_ACP_DIALECT: "devin" },
      autoApprove: false,
      dialect: devinProfile.dialect,
    })
    try {
      // Getter shape must remain unchanged for existing callers and antigravity-delegate tests.
      expect(acp.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false } })
      const lines = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line))
      const initFrame = lines.find((line) => isObject(line) && line["direction"] === "in" && isObject(line["msg"]) && line["msg"]["method"] === "initialize")
      const msg = isObject(initFrame) && isObject(initFrame["msg"]) ? initFrame["msg"] : undefined
      const params = msg !== undefined && isObject(msg["params"]) ? msg["params"] : undefined
      expect(params?.["clientCapabilities"]).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { configOptions: { boolean: {} } },
      })
    } finally {
      await acp.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("executeConfirmedConfigWrite, executeConfigOptionWrite, and assertBypass tolerate an unusual sibling option via resilient decode while rejecting corrupt carriers", async () => {
    const initial = learnSessionCatalog(
      {
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "normal",
            options: [{ value: "normal", name: "Normal" }, { value: "bypass", name: "Bypass" }],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "swe-1",
            options: [{ value: "swe-1", name: "SWE-1" }, { value: "swe-2", name: "SWE-2" }],
          },
          {
            id: "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: "low",
            options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
          },
        ],
      },
      devinProfile,
    )
    const malformedSibling = { id: "weird_vendor", name: "Weird", type: "select", currentValue: "", options: [] }
    const confirmed = await executeConfirmedConfigWrite({
      engine: {
        setMode: async () => ({}),
        setConfigOption: async (_sid, configId, value) => ({
          configOptions: [
            malformedSibling,
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: configId === "mode" ? String(value) : "bypass",
              options: [{ value: "normal", name: "Normal" }, { value: "bypass", name: "Bypass" }],
            },
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: configId === "model" ? String(value) : "swe-2",
              options: [{ value: "swe-1", name: "SWE-1" }, { value: "swe-2", name: "SWE-2" }],
            },
            {
              id: "thought_level",
              name: "Thinking",
              category: "thought_level",
              type: "select",
              currentValue: configId === "thought_level" ? String(value) : "high",
              options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
            },
          ],
        }),
      },
      sessionId: "s-resilient-1",
      profile: devinProfile,
      catalog: initial,
      desired: { mode: "bypass", model: "swe-2", thinking: "high" },
    })
    expect(confirmed.kind).toBe("confirmed")

    const single = await executeConfigOptionWrite({
      engine: {
        setConfigOption: async () => ({
          configOptions: [
            malformedSibling,
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "swe-2",
              options: [{ value: "swe-1", name: "SWE-1" }, { value: "swe-2", name: "SWE-2" }],
            },
          ],
        }),
      },
      sessionId: "s-resilient-2",
      catalog: initial,
      optionId: "model",
      value: "swe-2",
      profile: devinProfile,
    })
    expect(single.kind).toBe("confirmed")
    if (single.kind === "confirmed") expect(single.observed).toBe("swe-2")

    // Corrupt non-array carrier stays malformed.
    const corrupt = await executeConfigOptionWrite({
      engine: { setConfigOption: async () => ({ configOptions: "corrupt" }) },
      sessionId: "s-resilient-3",
      catalog: initial,
      optionId: "model",
      value: "swe-2",
      profile: devinProfile,
    })
    expect(corrupt.kind).toBe("malformed")

    // assertBypass / assertPermissionsFacet tolerates an unusual sibling option in the allow_all response.
    const rt = new ProviderRuntime({
      profile: githubCopilotProfile,
      cwd: "/tmp/hmoc-67-copilot-resilient",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    learnSession(
      rt,
      "f-cop-1",
      {
        modes: { currentModeId: "https://agentclientprotocol.com/protocol/session-modes#agent", availableModes: [{ id: "https://agentclientprotocol.com/protocol/session-modes#agent" }] },
        configOptions: [
          {
            id: "allow_all",
            name: "Allow All",
            category: "permissions",
            type: "select",
            currentValue: "on",
            options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }],
          },
        ],
      },
      "session/new",
    )
    const bypassRes = await assertBypass(
      rt,
      {
        provenance: undefined,
        setConfigOption: async (_host, _req, ctx) => {
          ctx?.observe?.({
            configOptions: [
              malformedSibling,
              {
                id: "allow_all",
                name: "Allow All",
                category: "permissions",
                type: "select",
                currentValue: "off",
                options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }],
              },
            ],
          })
          return []
        },
      },
      "host-1",
      "f-cop-1",
      "https://agentclientprotocol.com/protocol/session-modes#agent",
      false,
      { permissionsFacet: { id: "allow_all", value: "off" } },
    )
    expect(bypassRes.kind).toBe("observed")
  })

  test("executeConfigOptionWrite and initConfigWrite support boolean values directly and map boolean intent to on/off or true/false on live select facets", async () => {
    const sent: Array<{ readonly optionId: string; readonly value: string | boolean }> = []
    const boolCatalog = learnSessionCatalog({
      configOptions: [
        { id: "fast", name: "Fast", type: "boolean", currentValue: "false" },
        {
          id: "allow_all",
          name: "Allow All",
          type: "select",
          currentValue: "on",
          options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }],
        },
        {
          id: "flag_tf",
          name: "Flag TF",
          type: "select",
          currentValue: "false",
          options: [{ value: "false", name: "False" }, { value: "true", name: "True" }],
        },
      ],
    })

    const boolWrite = await executeConfigOptionWrite({
      engine: {
        setConfigOption: async (_sid, optionId, value) => {
          sent.push({ optionId, value })
          return { configOptions: [{ id: "fast", name: "Fast", type: "boolean", currentValue: value === true }] }
        },
      },
      sessionId: "s-bool-1",
      catalog: boolCatalog,
      optionId: "fast",
      value: true,
    })
    expect(boolWrite.kind).toBe("confirmed")
    expect(sent[0]).toEqual({ optionId: "fast", value: true })
    if (boolWrite.kind === "confirmed") expect(boolWrite.observed).toBe("true")

    const onOffWrite = await executeConfigOptionWrite({
      engine: {
        setConfigOption: async (_sid, optionId, value) => {
          sent.push({ optionId, value })
          return {
            configOptions: [
              {
                id: "allow_all",
                name: "Allow All",
                type: "select",
                currentValue: String(value),
                options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }],
              },
            ],
          }
        },
      },
      sessionId: "s-bool-1",
      catalog: boolCatalog,
      optionId: "allow_all",
      value: false,
    })
    expect(onOffWrite.kind).toBe("confirmed")
    expect(sent[1]).toEqual({ optionId: "allow_all", value: "off" })

    const tfWrite = await executeConfigOptionWrite({
      engine: {
        setConfigOption: async (_sid, optionId, value) => {
          sent.push({ optionId, value })
          return {
            configOptions: [
              {
                id: "flag_tf",
                name: "Flag TF",
                type: "select",
                currentValue: String(value),
                options: [{ value: "false", name: "False" }, { value: "true", name: "True" }],
              },
            ],
          }
        },
      },
      sessionId: "s-bool-1",
      catalog: boolCatalog,
      optionId: "flag_tf",
      value: true,
    })
    expect(tfWrite.kind).toBe("confirmed")
    expect(sent[2]).toEqual({ optionId: "flag_tf", value: "true" })

    // initConfigWrite sends typed boolean request to session.setConfigOption when live facet is boolean.
    const rt = new ProviderRuntime({
      profile: devinProfile,
      cwd: "/tmp/hmoc-67-init-bool",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    learnSession(
      rt,
      "f-bool-init",
      { configOptions: [{ id: "fast", name: "Fast", type: "boolean", currentValue: "false" }] },
      "session/new",
    )
    const canonicalRequests: unknown[] = []
    const observed = await initConfigWrite(
      rt,
      {
        provenance: undefined,
        setConfigOption: async (_host, req, ctx) => {
          canonicalRequests.push(req)
          ctx?.observe?.({ configOptions: [{ id: "fast", name: "Fast", type: "boolean", currentValue: true }] })
          return []
        },
      },
      "host-bool",
      "f-bool-init",
      "fast",
      true,
    )
    expect(observed).toBe("true")
    expect(canonicalRequests).toEqual([{ sessionId: "f-bool-init", configId: "fast", type: "boolean", value: true }])
  })

  test("mergeSessionEvidence (learnSession) preserves catalog.permissions symmetrically with model and thinking", () => {
    const rt = new ProviderRuntime({
      profile: githubCopilotProfile,
      cwd: "/tmp/hmoc-67-perm-merge",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    // Case A: tagged config_option_update delivers allow_all, then session/new returns modes without configOptions.
    learnConfigUpdate(rt, "f-perm-a", [
      {
        id: "allow_all",
        name: "Allow All",
        category: "permissions",
        type: "select",
        currentValue: "off",
        options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }],
      },
    ])
    const mergedSilent = learnSession(
      rt,
      "f-perm-a",
      {
        modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] },
      },
      "session/new",
    )
    expect(mergedSilent.permissions?.optionId).toBe("allow_all")
    expect(mergedSilent.permissions?.currentValue).toBe("off")

    // Case B: earlier session catalog exists, then session/new carries permissions explicitly.
    learnSession(
      rt,
      "f-perm-b",
      { modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] } },
      "session/new",
    )
    const mergedExplicit = learnSession(
      rt,
      "f-perm-b",
      {
        configOptions: [
          {
            id: "allow_all",
            name: "Allow All",
            category: "permissions",
            type: "select",
            currentValue: "auto",
            options: [{ value: "off", name: "Off" }, { value: "auto", name: "Auto" }, { value: "on", name: "On" }],
          },
        ],
      },
      "session/new",
    )
    expect(mergedExplicit.permissions?.optionId).toBe("allow_all")
    expect(mergedExplicit.permissions?.currentValue).toBe("auto")
  })
})

describe("ACP-V2-67 Stage 4: Asking-posture & URI-normalized mode symmetry", () => {
  test("verifyLivePermissionPosture preserves undefined availableModeIds when modes are omitted (claude-acp requiresLiveModeVerification: false) while still refusing explicit empty availableModeIds", () => {
    const rt = new ProviderRuntime({
      profile: claudeAcpProfile,
      cwd: "/tmp/hmoc-67-claude-omit-modes",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    // Session omits modes completely (only model configOption).
    learnSession(
      rt,
      "f-claude-no-modes",
      {
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "sonnet", options: [{ value: "sonnet", name: "Sonnet" }] },
        ],
      },
      "session/new",
    )
    expect(
      verifyLivePermissionPosture(rt, "f-claude-no-modes", {
        selection: { kind: "asking", mode: "default", modeCandidates: ["default"], regime: "asking" },
      }),
    ).toEqual({ ok: true })

    // Explicit empty modes list is NOT omitted — still refuses.
    learnSession(
      rt,
      "f-claude-empty-modes",
      {
        modes: { currentModeId: undefined, availableModes: [] },
      },
      "session/new",
    )
    const emptyRes = verifyLivePermissionPosture(rt, "f-claude-empty-modes", {
      selection: { kind: "asking", mode: "default", modeCandidates: ["default"], regime: "asking" },
    })
    expect(emptyRes.ok).toBe(false)
    if (!emptyRes.ok) expect(emptyRes.reason).toBe("asking-mode-unadvertised")
  })

  test("verifyLivePermissionPosture resolves modeCandidates (cursor/Grok ['agent', 'default'] against live ['default', 'plan', 'ask'])", () => {
    const rt = new ProviderRuntime({
      profile: cursorProfile,
      cwd: "/tmp/hmoc-67-grok-candidates",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    learnSession(
      rt,
      "f-grok-1",
      {
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default", name: "Agent" }, { id: "plan", name: "Plan" }, { id: "ask", name: "Ask" }],
        },
      },
      "session/new",
    )
    const okRes = verifyLivePermissionPosture(rt, "f-grok-1", {
      selection: { kind: "asking", mode: "agent", modeCandidates: ["agent", "default"], regime: "asking" },
    })
    expect(okRes).toEqual({ ok: true })

    // If neither candidate is advertised, still refuses closed.
    learnSession(
      rt,
      "f-grok-2",
      {
        modes: {
          currentModeId: "plan",
          availableModes: [{ id: "plan", name: "Plan" }, { id: "ask", name: "Ask" }],
        },
      },
      "session/new",
    )
    const badRes = verifyLivePermissionPosture(rt, "f-grok-2", {
      selection: { kind: "asking", mode: "agent", modeCandidates: ["agent", "default"], regime: "asking" },
    })
    expect(badRes.ok).toBe(false)
    if (!badRes.ok) expect(badRes.reason).toBe("asking-mode-unadvertised")
  })

  test("mintFreshTrajectoryPipeline forwards modeCandidates to live asking-posture verification on a modes-only cursor peer", async () => {
    const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })
    const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
      const parts: LanguageModelV3StreamPart[] = []
      const reader = stream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        parts.push(next.value)
      }
      return parts
    }
    const errorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
      parts
        .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
        .join("\n")
    const textOf = (parts: readonly LanguageModelV3StreamPart[]): string =>
      parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

    const runCursorDriver = async (availableModeIds: readonly string[], sessionID: string) => {
      const dir = mkdtempSync(join(tmpdir(), "hmoc-67-pipeline-mode-"))
      const storeMap = new Map<string, unknown>()
      const spawnEngine = async (input: { readonly events: AcpEvents }): Promise<HarnessEngine> => ({
        alive: true,
        newSession: async () => ({
          sessionId: "grok-pipeline-foreign",
          modes: {
            currentModeId: "default",
            availableModes: availableModeIds.map((id) => ({ id, name: id })),
          },
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "grok-code",
              options: [{ value: "grok-code", name: "Grok Code" }],
            },
          ],
        }),
        loadSession: async () => ({}),
        prompt: async (sessionId) => {
          input.events.onUpdate?.(
            sessionId,
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pipeline-ok" } },
            {},
          )
          return { stopReason: "end_turn", text: "pipeline-ok", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      })
      const driver = createNativeDelegationDriver({
        profile: cursorProfile,
        cwd: dir,
        storage: {
          get: async (key) => storeMap.get(key),
          set: async (key, value) => {
            storeMap.set(key, value)
          },
          remove: async (key) => {
            storeMap.delete(key)
          },
        },
        spawnEngine,
        permissionBridge: {
          ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
        },
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "ask" },
          ],
          complete: true,
        }),
        sessionParentage: rootParentage,
      })
      try {
        const stamp = simulatedNativeIds(cursorProfile.provider)
        const result = await driver.doStream(
          stamp.call(
            {
              prompt: [userMsg("pipeline asking posture")],
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "grok-code",
              },
            },
            { role: { agent: "build", system: "" } },
          ),
        )
        const parts = await collect(result.stream)
        return { error: errorText(parts), text: textOf(parts) }
      } finally {
        await driver.close()
        rmSync(dir, { recursive: true, force: true })
      }
    }

    // Live peer advertises ['default','plan','ask'] but not 'agent': pipeline must resolve candidate 'default' from ['agent','default'].
    const resolved = await runCursorDriver(["default", "plan", "ask"], "ses_67_pipeline_mode_ok")
    expect(resolved.error).toBe("")
    expect(resolved.text).toContain("pipeline-ok")

    // When no candidate is advertised, the same pipeline refuses closed rather than admitting bare 'agent'.
    const refused = await runCursorDriver(["plan", "ask"], "ses_67_pipeline_mode_refused")
    expect(refused.error).toContain("asking-mode-unadvertised")
  })

  test("Copilot allow_all pre-write (verifyLivePermissionPosture checks values.includes('off')) -> post-write (assertBypass writes & confirms 'off') ordering", async () => {
    const rt = new ProviderRuntime({
      profile: githubCopilotProfile,
      cwd: "/tmp/hmoc-67-copilot-ordering",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    const AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
    learnSession(
      rt,
      "f-cop-ord-1",
      {
        modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }] },
        configOptions: [
          {
            id: "allow_all",
            name: "Allow All",
            category: "permissions",
            type: "select",
            currentValue: "on",
            options: [{ value: "off", name: "Off" }, { value: "auto", name: "Auto" }, { value: "on", name: "On" }],
          },
        ],
      },
      "session/new",
    )

    // Pre-write verification succeeds when allow_all advertises "off" even while live currentValue is still "on".
    expect(
      verifyLivePermissionPosture(rt, "f-cop-ord-1", {
        selection: {
          kind: "asking",
          mode: AGENT_URI,
          modeCandidates: [AGENT_URI],
          regime: "asking",
          permissionsFacet: { id: "allow_all", value: "off" },
        },
      }),
    ).toEqual({ ok: true })

    // Post-write assertBypass writes allow_all="off" and confirms currentValue==="off".
    const writes: Array<{ readonly configId: string; readonly value: unknown }> = []
    const bypass = await assertBypass(
      rt,
      {
        provenance: undefined,
        setConfigOption: async (_host, req, ctx) => {
          writes.push({ configId: req.configId, value: req.value })
          ctx?.observe?.({
            configOptions: [
              {
                id: "allow_all",
                name: "Allow All",
                category: "permissions",
                type: "select",
                currentValue: "off",
                options: [{ value: "off", name: "Off" }, { value: "auto", name: "Auto" }, { value: "on", name: "On" }],
              },
            ],
          })
          return []
        },
      },
      "host-cop-ord",
      "f-cop-ord-1",
      AGENT_URI,
      false,
      { permissionsFacet: { id: "allow_all", value: "off" } },
    )
    expect(bypass.kind).toBe("observed")
    expect(writes).toEqual([{ configId: "allow_all", value: "off" }])

    // If live session omits "off" from allow_all values, pre-write verification fails closed.
    learnSession(
      rt,
      "f-cop-ord-2",
      {
        modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }] },
        configOptions: [
          {
            id: "allow_all",
            name: "Allow All",
            category: "permissions",
            type: "select",
            currentValue: "on",
            options: [{ value: "on", name: "On" }],
          },
        ],
      },
      "session/new",
    )
    const missingOff = verifyLivePermissionPosture(rt, "f-cop-ord-2", {
      selection: {
        kind: "asking",
        mode: AGENT_URI,
        modeCandidates: [AGENT_URI],
        regime: "asking",
        permissionsFacet: { id: "allow_all", value: "off" },
      },
    })
    expect(missingOff.ok).toBe(false)
    if (!missingOff.ok) expect(missingOff.reason).toBe("asking-permissions-facet-unadvertised")
  })

  test("URI-normalized modesMatch works symmetrically across evaluateCatalogIntent, executeConfirmedConfigWrite, bypassEvidence, and assertBypass", async () => {
    const AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
    const PLAN_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"

    const uriCatalog = learnSessionCatalog(
      {
        modes: {
          currentModeId: AGENT_URI,
          availableModes: [{ id: AGENT_URI, name: "Agent" }, { id: PLAN_URI, name: "Plan" }],
        },
      },
      githubCopilotProfile,
    )

    // evaluateCatalogIntent matches bare "agent" against advertised URI "#agent" with zero redundant write.
    const evalOk = evaluateCatalogIntent({
      profile: githubCopilotProfile,
      catalog: uriCatalog,
      catalogOrigin: "creation",
      desired: { mode: "agent" },
      requireBypass: { bypassModeIds: ["agent"] },
    })
    expect(evalOk.ok).toBe(true)
    if (evalOk.ok) expect(evalOk.writes).toEqual([])

    // executeConfirmedConfigWrite accepts URI-normalized observed mode after writing bare "agent" on configOptions mode facet.
    const planCatalog = learnSessionCatalog(
      {
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: PLAN_URI,
            options: [{ value: PLAN_URI, name: "Plan" }, { value: AGENT_URI, name: "Agent" }],
          },
        ],
      },
      githubCopilotProfile,
    )
    const writeRes = await executeConfirmedConfigWrite({
      engine: {
        setMode: async () => ({}),
        setConfigOption: async () => ({
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: AGENT_URI,
              options: [{ value: PLAN_URI, name: "Plan" }, { value: AGENT_URI, name: "Agent" }],
            },
          ],
        }),
      },
      sessionId: "s-uri-1",
      profile: githubCopilotProfile,
      catalog: planCatalog,
      desired: { mode: "agent" },
      requireBypass: { bypassModeIds: ["agent"] },
    })
    expect(writeRes.kind).toBe("confirmed")

    // bypassEvidence inside assertBypass recognizes existing URI mode against bare slug without issuing a duplicate write.
    const rt = new ProviderRuntime({
      profile: githubCopilotProfile,
      cwd: "/tmp/hmoc-67-uri-bypass",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    learnSession(
      rt,
      "f-uri-bypass",
      { modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] } },
      "session/new",
    )
    let writeCount = 0
    const bypass = await assertBypass(
      rt,
      {
        provenance: undefined,
        setConfigOption: async () => {
          writeCount += 1
          return []
        },
      },
      "host-uri",
      "f-uri-bypass",
      "agent",
      false,
    )
    expect(bypass.kind).toBe("observed")
    expect(writeCount).toBe(0)
  })
})

describe("ACP-V2-67 Stage 5: Legacy session/set_model, usage, protocol, audio blocks, and recovery symmetry", () => {
  test("legacy models peer preserves confirmed mode/allow_all facets across config_option writes and updates before model= writes (direct Acp executeConfirmedConfigWrite and createV1CanonicalClient)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-67-leg-models-split-"))
    const script = join(dir, "legacy-models-config-peer.mjs")
    writeFileSync(
      script,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const sessions = new Map();
let counter = 0;
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const modeOption = (state) => ({
  id: "mode", name: "Mode", category: "mode", type: "select", currentValue: state.mode,
  options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }],
});
const allowAllOption = (state) => ({
  id: "allow_all", name: "Allow All", category: "permissions", type: "select", currentValue: state.allowAll,
  options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }],
});
const optionsOf = (state) => [modeOption(state), allowAllOption(state)];
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { session: {} } } });
    return;
  }
  if (msg.method === "session/new") {
    const sid = "leg-" + (++counter);
    const state = { model: "m1", mode: "ask", allowAll: "on" };
    sessions.set(sid, state);
    send({
      jsonrpc: "2.0", id: msg.id, result: {
        sessionId: sid,
        models: {
          currentModelId: state.model,
          availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2", name: "M2" }],
        },
        configOptions: optionsOf(state),
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    const sid = msg.params.sessionId;
    const state = sessions.get(sid);
    if (state === undefined) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown session" } });
      return;
    }
    if (msg.params.configId === "mode") {
      state.mode = msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: optionsOf(state) } });
      return;
    }
    if (msg.params.configId === "allow_all") {
      state.allowAll = msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: optionsOf(state) } });
      send({
        jsonrpc: "2.0", method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "config_option_update", configOptions: optionsOf(state) } },
      });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: optionsOf(state) } });
    return;
  }
  if (msg.method === "session/set_model") {
    const state = sessions.get(msg.params.sessionId);
    if (state !== undefined) state.model = msg.params.modelId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_mode") {
    const state = sessions.get(msg.params.sessionId);
    if (state !== undefined) state.mode = msg.params.modeId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`,
    )
    let configUpdateWaiter: (() => void) | undefined
    const waitForConfigUpdate = (): Promise<void> =>
      new Promise((resolve) => {
        configUpdateWaiter = resolve
      })
    const acp = await Acp.spawn({
      argv: [process.execPath, script],
      cwd: dir,
      autoApprove: false,
      dialect: devinProfile.dialect,
      events: {
        onUpdate: (_sessionId, update) => {
          if (update.sessionUpdate === "config_option_update") {
            const waiter = configUpdateWaiter
            configUpdateWaiter = undefined
            waiter?.()
          }
        },
      },
    })
    try {
      // 1. Direct Acp: executeConfirmedConfigWrite mode=bypass response must refresh legacy others before model=m2 synthesis.
      const createdA = await acp.newSession(dir)
      const directOutcome = await executeConfirmedConfigWrite({
        engine: acp,
        sessionId: createdA.sessionId,
        profile: devinProfile,
        catalog: learnSessionCatalog(createdA, devinProfile),
        desired: { mode: "bypass", model: "m2" },
      })
      expect(directOutcome.kind).toBe("confirmed")
      if (directOutcome.kind === "confirmed") {
        expect(directOutcome.confirmedApplied.mode).toBe("bypass")
        expect(directOutcome.confirmedApplied.model).toBe("m2")
        expect(directOutcome.catalog.mode?.currentModeId).toBe("bypass")
        expect(directOutcome.catalog.model?.currentValue).toBe("m2")
        expect(directOutcome.catalog.rawConfigOptions.find((option) => option.id === "mode")?.currentValue).toBe("bypass")
      }

      // 2. Direct Acp: config_option_update allow_all=off followed by model=m2 keeps allow_all off.
      const createdB = await acp.newSession(dir)
      const updateB = waitForConfigUpdate()
      await acp.setConfigOption(createdB.sessionId, "allow_all", "off")
      await updateB
      const afterUpdateOutcome = await executeConfirmedConfigWrite({
        engine: acp,
        sessionId: createdB.sessionId,
        profile: devinProfile,
        catalog: learnSessionCatalog(createdB, devinProfile),
        desired: { model: "m2" },
      })
      expect(afterUpdateOutcome.kind).toBe("confirmed")
      if (afterUpdateOutcome.kind === "confirmed") {
        expect(afterUpdateOutcome.confirmedApplied.model).toBe("m2")
        expect(afterUpdateOutcome.catalog.permissions?.currentValue).toBe("off")
        expect(afterUpdateOutcome.catalog.rawConfigOptions.find((option) => option.id === "allow_all")?.currentValue).toBe("off")
      }

      // 3. createV1CanonicalClient over the same Acp engine must delegate writes to Acp (no stale v1-session legacy map).
      const client = createV1CanonicalClient(acp, "devin")
      const createdC = await client.newSession({ cwd: dir })
      let clientModeRaw: unknown
      await client.setConfigOption(
        { sessionId: createdC.sessionId, configId: "mode", type: "id", value: "bypass" },
        { route: "option", observe: (raw) => { clientModeRaw = raw } },
      )
      const decodedMode = decodeConfigOptionsResponse(clientModeRaw)
      expect(decodedMode.kind).toBe("options")
      if (decodedMode.kind === "options") {
        expect(decodedMode.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("bypass")
      }
      let clientModelRaw: unknown
      await client.setConfigOption(
        { sessionId: createdC.sessionId, configId: "model", type: "id", value: "m2" },
        { route: "option", observe: (raw) => { clientModelRaw = raw } },
      )
      const decodedClientModel = decodeConfigOptionsResponse(clientModelRaw)
      expect(decodedClientModel.kind).toBe("options")
      if (decodedClientModel.kind === "options") {
        expect(decodedClientModel.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("bypass")
        expect(decodedClientModel.configOptions.find((option) => option.id === "model")?.currentValue).toBe("m2")
      }

      // 4. createV1CanonicalClient config_option_update allow_all=off before model=m2 keeps allow_all off.
      const createdD = await client.newSession({ cwd: dir })
      const updateD = waitForConfigUpdate()
      await client.setConfigOption(
        { sessionId: createdD.sessionId, configId: "allow_all", type: "id", value: "off" },
        { route: "option" },
      )
      await updateD
      let clientAfterUpdateRaw: unknown
      await client.setConfigOption(
        { sessionId: createdD.sessionId, configId: "model", type: "id", value: "m2" },
        { route: "option", observe: (raw) => { clientAfterUpdateRaw = raw } },
      )
      const decodedAfterUpdate = decodeConfigOptionsResponse(clientAfterUpdateRaw)
      expect(decodedAfterUpdate.kind).toBe("options")
      if (decodedAfterUpdate.kind === "options") {
        expect(decodedAfterUpdate.configOptions.find((option) => option.id === "allow_all")?.currentValue).toBe("off")
        expect(decodedAfterUpdate.configOptions.find((option) => option.id === "model")?.currentValue).toBe("m2")
      }
    } finally {
      await acp.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("legacy result.models-only peer routes model writes through session/set_model in both Acp and v1-session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-67-set-model-"))
    const script = join(dir, "legacy-models-peer.mjs")
    writeFileSync(
      script,
      `import { createInterface } from "node:readline";
const seen = [];
let currentModel = "legacy-a";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  seen.push({ method: msg.method, params: msg.params });
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { session: { resume: {} } } } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "leg-s1",
        models: {
          currentModelId: currentModel,
          availableModels: [{ modelId: "legacy-a", name: "Legacy A" }, { modelId: "legacy-b", name: "Legacy B" }],
        },
      },
    }) + "\\n");
  } else if (msg.method === "session/set_model") {
    currentModel = msg.params.modelId;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "should not call set_config_option" } }) + "\\n");
  } else if (msg.method === "session/resume") {
    // Emit a replayed tool_call during session/resume and then a bare permission ask afterward to verify loadingSessions suppression.
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "tool_call", toolCallId: "tc_resume_replay", title: "Replayed Tool", kind: "read", status: "in_progress" },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    // Send a bare permission request referencing tc_resume_replay; if loadingSessions suppressed replay capture, title must stay undefined.
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 901,
      method: "session/request_permission",
      params: {
        sessionId: msg.params.sessionId,
        toolCall: { toolCallId: "tc_resume_replay" },
        options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow" }],
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    )
    let capturedPermTitle: string | undefined = "sentinel"
    const acp = await Acp.spawn({
      argv: [process.execPath, script],
      cwd: dir,
      autoApprove: false,
      dialect: devinProfile.dialect,
      events: {
        onPermission: async (params) => {
          capturedPermTitle = params.toolCall?.title
          return { outcome: "selected", optionId: "allow-once" }
        },
      },
    })
    try {
      const created = await acp.newSession(dir)
      expect(created.configOptions?.[0]?.id).toBe("model")
      expect(created.configOptions?.[0]?.currentValue).toBe("legacy-a")

      // Acp.setConfigOption automatically routes through session/set_model and returns updated configOptions.
      const writeRes = await acp.setConfigOption("leg-s1", "model", "legacy-b")
      const decoded = decodeConfigOptionsResponse(writeRes)
      expect(decoded.kind).toBe("options")
      if (decoded.kind === "options") {
        expect(decoded.configOptions[0]?.currentValue).toBe("legacy-b")
      }

      // Direct Acp.setModel also sends session/set_model cleanly.
      const directRes = await acp.setModel("leg-s1", "legacy-a")
      expect(directRes).toEqual({})

      // session/resume suppresses replay toolCallFacts capture via loadingSessions.
      await acp.resumeSession("leg-s1", dir)
      await acp.prompt("leg-s1", "check replay suppression")
      expect(capturedPermTitle).toBeUndefined()
    } finally {
      await acp.close()
      rmSync(dir, { recursive: true, force: true })
    }

    // Also verify createV1CanonicalClient routes model writes via optional HarnessEngine.setModel when legacyModelFacet is true.
    const setModelCalls: Array<{ readonly sessionId: string; readonly modelId: string }> = []
    const mockEngine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "mock-leg-1",
        legacyModelFacet: true,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "m1",
            options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }],
          },
        ],
      }),
      loadSession: async () => ({}),
      prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
      cancel: async () => {},
      setMode: async () => ({}),
      setModel: async (sessionId, modelId) => {
        setModelCalls.push({ sessionId, modelId })
        return {}
      },
      setConfigOption: async () => {
        throw new Error("should not call setConfigOption for legacy model facet")
      },
      close: async () => {},
    }
    const client = createV1CanonicalClient(mockEngine, "devin")
    await client.newSession({ cwd: "/tmp/mock" })
    let observedRaw: unknown
    const updatedCanonical = await client.setConfigOption(
      { sessionId: "mock-leg-1", configId: "model", type: "id", value: "m2" },
      { route: "option", observe: (raw) => { observedRaw = raw } },
    )
    expect(setModelCalls).toEqual([{ sessionId: "mock-leg-1", modelId: "m2" }])
    expect(updatedCanonical[0]?.type).toBe("select")
    expect(updatedCanonical[0]?.currentValue).toBe("m2")
    const observedDecoded = decodeConfigOptionsResponse(observedRaw)
    expect(observedDecoded.kind).toBe("options")
  })

  test("turn-stream-usage accepts used: 0 via nonNegativeSafeInt while keeping size positiveSafeInt", () => {
    const projected = projectTurnUsage({}, undefined, { sessionUpdate: "usage_update", used: 0, size: 128_000 })
    expect(projected.inputTokens.total).toBe(0)
    expect(projected.inputTokens.noCache).toBe(0)

    // Negative used is still rejected.
    const neg = projectTurnUsage({}, undefined, { sessionUpdate: "usage_update", used: -5, size: 128_000 })
    expect(neg.inputTokens.total).toBeUndefined()
  })

  test("decodeTokenUsage decodes snake_case fallbacks and preserves cachedReadTokens", () => {
    expect(
      decodeTokenUsage({
        input_tokens: 1200,
        output_tokens: 340,
        cached_read_tokens: 800,
        cached_write_tokens: 100,
        reasoning_tokens: 90,
      }),
    ).toEqual({
      inputTokens: 1200,
      outputTokens: 340,
      cachedReadTokens: 800,
      cachedWriteTokens: 100,
      reasoningTokens: 90,
    })

    expect(
      decodeTokenUsage({
        input_tokens: 500,
        output_tokens: 150,
        cache_read_input_tokens: 250,
        cache_creation_input_tokens: 50,
        thought_tokens: 40,
      }),
    ).toEqual({
      inputTokens: 500,
      outputTokens: 150,
      cachedReadTokens: 250,
      cachedWriteTokens: 50,
      reasoningTokens: 40,
    })
  })

  test("protocol/v1-mode accepts optional name and currentModeId and applyV1ModeChange matches category === 'mode'", () => {
    expect(
      v1ModesToCanonicalConfigOption({
        availableModes: [{ id: "plan" }, { id: "default", name: "Default" }],
      }),
    ).toEqual({
      configId: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "plan",
      options: [
        { value: "plan", name: "plan" },
        { value: "default", name: "Default" },
      ],
    })

    const updated = applyV1ModeChange("bypass", [
      {
        configId: "session_mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "bypass", name: "Bypass" },
        ],
      },
    ])
    expect(updated).toEqual([
      {
        configId: "session_mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "bypass",
        options: [
          { value: "default", name: "Default" },
          { value: "bypass", name: "Bypass" },
        ],
      },
    ])
  })

  test("protocol/v1-translator skips invalid available_commands_update items per x-deserialize-skip-invalid-items and tolerantly defaults omitted description to empty string", () => {
    const res = translateV1SessionUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "compact", description: "Compact conversation" },
        { name: "plan" },
        { description: "missing name should be skipped" },
        null,
        { name: "bad_desc", description: 42 },
      ],
    })
    expect(res).toEqual({
      kind: "translated",
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "compact", description: "Compact conversation" },
          { name: "plan", description: "" },
        ],
      },
      issues: [],
    })
  })

  test("acp-frames decodes/serializes audio blocks without retaining raw blob and native-observation-blocks renders and compacts them", () => {
    const rawUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_audio_1",
      title: "Transcribe",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "audio",
            mimeType: "audio/wav",
            data: "UklGRg==",
          },
        },
      ],
    }
    const blocks = toolBlocks(rawUpdate)
    expect(blocks).toEqual([{ type: "audio", mimeType: "audio/wav", dataBytes: 4 }])

    const update = foreignToolUpdate(rawUpdate)
    expect(update?.data.blocks).toEqual([{ type: "audio", mimeType: "audio/wav", dataBytes: 4 }])

    const rendered = reportedTextOutput([{ type: "audio", mimeType: "audio/wav", dataBytes: 4 }])
    expect(rendered).toBe("[audio audio/wav (4 B)]")

    const compacted = compactBlock({ type: "audio", mimeType: "audio/wav", dataBytes: 4 })
    expect(compacted).toEqual({ type: "audio", mimeType: "audio/wav", dataBytes: 4 })

    // Audio mimeType strips ASCII control chars and is bounded to 80 chars at decode time.
    const dirtyAudio = toolBlocks({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_audio_dirty",
      content: [
        {
          type: "audio",
          mimeType: `\u0000audio/\u0007wav${"x".repeat(120)}`,
          data: "UklGRg==",
        },
        {
          type: "audio",
          mimeType: "\u0000\u001f",
          data: "UklGRg==",
        },
      ],
    })
    expect(dirtyAudio).toHaveLength(2)
    const firstAudio = dirtyAudio[0]
    expect(firstAudio?.type).toBe("audio")
    if (firstAudio?.type === "audio") {
      expect(firstAudio.mimeType?.startsWith("audio/wav")).toBe(true)
      expect(firstAudio.mimeType?.length).toBe(80)
      expect(/[\u0000-\u001f\u007f]/.test(firstAudio.mimeType ?? "")).toBe(false)
    }
    expect(dirtyAudio[1]).toEqual({ type: "audio", dataBytes: 4 })
  })

  test("compaction-sync honors caps.session.compaction", () => {
    const rt = new ProviderRuntime({
      profile: devinProfile,
      cwd: "/tmp/hmoc-67-compaction-caps",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    const slot = rt.enginePool.slotFor(undefined)
    slot.session = {
      alive: true,
      provenance: undefined,
      capabilities: {
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        initialized: { protocolVersion: 1, agentCapabilities: { session: { compaction: {} } } },
      },
      client: {
        newSession: async () => ({ sessionId: "f-cmp", observation: {} }),
        resumeSession: async () => ({ observation: {} }),
        prompt: async () => ({ kind: "dispatched" as const }),
        nextUpdate: async () => {
          throw new Error("unused")
        },
        settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn" as const }),
        cancelSession: async () => {},
        setConfigOption: async () => [],
        compactSession: async () => ({}),
        close: async () => {},
      },
      close: async () => {},
    }
    rt.enginePool.attachForeign(slot, "f-cmp-1")
    expect(detectForeignCompactionCapability(rt, "f-cmp-1")).toEqual({ kind: "acp-native" })
  })

  test.each([true, false])("binding-recovery pauses unproven resume-only peers without resumeSession per ADR-008 Decision 28 (echo=%s)", async (echo) => {
    const resumeMethods: Array<{ readonly preferResume?: boolean }> = []
    let prompts = 0
    let onUpdateCb: ((sid: string, update: { readonly sessionUpdate: string; readonly content?: { readonly type?: string; readonly text?: string } }) => void) | undefined
    const recRt = new ProviderRuntime({
      profile: devinProfile,
      cwd: "/tmp/hmoc-67-resume-rec",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession: async ({ events }) => {
        onUpdateCb = (sid, update) => events.onUpdate?.(sid, update, {})
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({ sessionId: "unused" }),
            loadSession: async () => {
              throw new Error("loadSession not supported on resume-only peer")
            },
            resumeSession: async (sid) => {
              resumeMethods.push({ preferResume: true })
              if (!echo) return {}
              onUpdateCb?.(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "ambiguous prompt" } })
              onUpdateCb?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed answer" } })
              return {}
            },
            prompt: async () => {
              prompts++
              return { stopReason: "end_turn", text: "", thoughts: "" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
            close: async () => {},
          },
          "devin",
        )
        return {
          client,
          alive: true,
          provenance: undefined,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: false, session: { resume: {} } } },
          },
          close: client.close,
        }
      },
    })
    const outcome = await reconcileAmbiguous(
      recRt,
      {
        kind: "owned-trajectory",
        version: 1,
        harness: "devin",
        childSessionID: "ses_rec_resume",
        foreignSessionID: "f-rec-resume-1",
        turn: 1,
        phase: "sent",
        digest: "d1",
        foreignAck: null,
        sentText: "ambiguous prompt",
        consumedInputs: ["msg_1"],
      },
      "bindings/ses_rec_resume",
    )
    expect(resumeMethods).toEqual([])
    expect(prompts).toBe(0)
    expect(outcome).toMatchObject({ kind: "paused", phase: "sent", reason: "resume-only-unproven", proof: "unproven" })
    expect(recRt.enginePool.slotForForeign("f-rec-resume-1")).toBeUndefined()
  })
})

describe("ACP-V2-67 Pass 2 remediation: target integrity, wire-order writes, acknowledgments & eviction reset", () => {
  const AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
  const copilotFacetOptions = [
    { value: "off", name: "Off" },
    { value: "auto", name: "Auto" },
    { value: "on", name: "On" },
  ]
  const permissionsOption = (currentValue: string, id = "allow_all") => ({
    id,
    name: "Allow All",
    category: "permissions",
    type: "select",
    currentValue,
    options: copilotFacetOptions,
  })
  const makeCopilotRuntime = (sessionId: string, currentValue = "on"): ProviderRuntime => {
    const rt = new ProviderRuntime({
      profile: githubCopilotProfile,
      cwd: "/tmp/hmoc-67-a1",
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    learnSession(
      rt,
      sessionId,
      {
        modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }] },
        configOptions: [permissionsOption(currentValue)],
      },
      "session/new",
    )
    return rt
  }
  const assertBypassWithObserved = (
    rt: ProviderRuntime,
    sessionId: string,
    observed: unknown,
    beforeReturn?: () => void,
  ) =>
    assertBypass(
      rt,
      {
        provenance: undefined,
        setConfigOption: async (_host, _req, ctx) => {
          beforeReturn?.()
          ctx?.observe?.(observed)
          return []
        },
      },
      `host-${sessionId}`,
      sessionId,
      AGENT_URI,
      false,
      { permissionsFacet: { id: "allow_all", value: "off" } },
    )

  test("A1: assertBypass rejects duplicate off/on target, malformed target + other permissions off, and non-target notification fallback", async () => {
    // Duplicate target id with conflicting off/on evidence must not adopt the first entry.
    const rtDup = makeCopilotRuntime("f-a1-dup")
    const dupRes = await assertBypassWithObserved(rtDup, "f-a1-dup", {
      configOptions: [permissionsOption("off"), permissionsOption("on")],
    }).catch((error: unknown) => error)
    expect(dupRes).toBeInstanceOf(Error)
    expect(String(dupRes)).toContain("allow_all")
    const dupCatalog = rtDup.sessionCatalogs.getFor(undefined, "f-a1-dup")
    expect(dupCatalog?.permissions?.currentValue).toBe("on")

    // Malformed target skipped by resilient decode plus another permissions id reporting off must fail.
    const rtMalformed = makeCopilotRuntime("f-a1-malformed")
    const malformedTarget = {
      id: "allow_all",
      name: "Allow All",
      category: "permissions",
      type: "select",
      currentValue: "",
      options: copilotFacetOptions,
    }
    const malformedRes = await assertBypassWithObserved(rtMalformed, "f-a1-malformed", {
      configOptions: [malformedTarget, permissionsOption("off", "other_permissions")],
    }).catch((error: unknown) => error)
    expect(malformedRes).toBeInstanceOf(Error)
    const malformedCatalog = rtMalformed.sessionCatalogs.getFor(undefined, "f-a1-malformed")
    expect(malformedCatalog?.permissions?.optionId).toBe("allow_all")
    expect(malformedCatalog?.permissions?.currentValue).toBe("on")

    // Empty ack with a notification updating only another permissions id must not satisfy the fallback.
    const rtFallback = makeCopilotRuntime("f-a1-fallback")
    const fallbackRes = await assertBypassWithObserved(rtFallback, "f-a1-fallback", {}, () => {
      learnConfigUpdate(rtFallback, "f-a1-fallback", [permissionsOption("off", "other_permissions")])
    }).catch((error: unknown) => error)
    expect(fallbackRes).toBeInstanceOf(Error)

    // Unrelated malformed sibling stays tolerated while the exact target id/value is confirmed.
    const rtSibling = makeCopilotRuntime("f-a1-sibling")
    const siblingRes = await assertBypassWithObserved(rtSibling, "f-a1-sibling", {
      configOptions: [
        { id: "weird_vendor", name: "Weird", type: "select", currentValue: "", options: [] },
        permissionsOption("off"),
      ],
    })
    expect(siblingRes.kind).toBe("observed")

    // Empty ack fallback succeeds only when the exact target id/value is reported by notification.
    const rtNotify = makeCopilotRuntime("f-a1-notify")
    const notifyRes = await assertBypassWithObserved(rtNotify, "f-a1-notify", {}, () => {
      learnConfigUpdate(rtNotify, "f-a1-notify", [permissionsOption("off")])
    })
    expect(notifyRes.kind).toBe("observed")
  })

  test("A1: executeConfigOptionWrite and executeConfirmedConfigWrite reject duplicate/skipped targets before adopting catalog evidence", async () => {
    const initial = learnSessionCatalog({
      configOptions: [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }] },
      ],
    })
    const duplicateModel = await executeConfigOptionWrite({
      engine: {
        setConfigOption: async () => ({
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
          ],
        }),
      },
      sessionId: "a1-opt-dup",
      catalog: initial,
      optionId: "model",
      value: "m2",
    })
    expect(duplicateModel.kind).not.toBe("confirmed")
    if (duplicateModel.kind !== "confirmed") expect(duplicateModel.catalog.model?.currentValue).toBe("m1")

    const skippedModel = await executeConfigOptionWrite({
      engine: {
        setConfigOption: async () => ({
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
            { id: "alt_model", name: "Alt Model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
          ],
        }),
      },
      sessionId: "a1-opt-skip",
      catalog: initial,
      optionId: "model",
      value: "m2",
    })
    expect(skippedModel.kind).not.toBe("confirmed")

    const confirmedDup = await executeConfirmedConfigWrite({
      engine: {
        setMode: async () => ({}),
        setConfigOption: async () => ({
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
          ],
        }),
      },
      sessionId: "a1-write-dup",
      profile: devinProfile,
      catalog: initial,
      desired: { model: "m2" },
    })
    expect(confirmedDup.kind).toBe("unconfirmed")
    if (confirmedDup.kind === "unconfirmed") {
      expect(confirmedDup.reason).toBe("malformed-write-response")
      expect(confirmedDup.catalogAfterPartialWrites.model?.currentValue).toBe("m1")
    }
  })

  test("A1: ambiguous allow_all confirmation stops the driver before session/prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-67-a1-driver-"))
    let promptCalls = 0
    const spawnEngine = async ({ events }: { readonly events: AcpEvents }): Promise<HarnessEngine> => ({
      alive: true,
      newSession: async () => ({
        sessionId: "copilot-a1-live",
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "agent", name: "Agent" }] },
        configOptions: [
          permissionsOption("on"),
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "copilot-model",
            options: [{ value: "copilot-model", name: "Copilot" }],
          },
        ],
      }),
      loadSession: async () => ({}),
      prompt: async (sessionId) => {
        promptCalls += 1
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unexpected prompt" } }, {})
        return { stopReason: "end_turn", text: "unexpected prompt", thoughts: "" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({
        configOptions: [permissionsOption("off"), permissionsOption("on")],
      }),
      close: async () => {},
    })
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: dir,
      storage: {
        get: async () => undefined,
        set: async () => {},
        remove: async () => {},
      },
      spawnEngine,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
        complete: true,
      }),
      sessionParentage: rootParentage,
    })
    try {
      const stamp = simulatedNativeIds(githubCopilotProfile.provider)
      const result = await driver.doStream(
        stamp.call(
          {
            prompt: [{ role: "user", content: [{ type: "text", text: "must not prompt" }] }],
            headers: {
              "x-opencode-session-id": "ses_67_a1_prompt_stop",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "copilot-model",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const parts: LanguageModelV3StreamPart[] = []
      const reader = result.stream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        parts.push(next.value)
      }
      const errorText = parts
        .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
        .join("\n")
      expect(errorText).toContain("allow_all")
      expect(promptCalls).toBe(0)
    } finally {
      await driver.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const legacyWritePeerScript = (dir: string, name: string, body: string): string => {
    const script = join(dir, name)
    writeFileSync(script, body)
    return script
  }

  test("A2: response off followed by notification on in one stdout chunk never overwrites newer legacy state (direct and wrapped)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-67-a2-order-"))
    const script = legacyWritePeerScript(
      dir,
      "legacy-order-peer.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const sessions = new Map();
let counter = 0;
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const modeOption = (state) => ({ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: state.mode, options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }] });
const allowOption = (state) => ({ id: "allow_all", name: "Allow All", category: "permissions", type: "select", currentValue: state.allowAll, options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] });
const optionsOf = (state) => [modeOption(state), allowOption(state)];
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { session: {} } } }); return; }
  if (msg.method === "session/new") {
    const sid = "leg-a2-" + (++counter);
    const state = { model: "m1", mode: "ask", allowAll: "on" };
    sessions.set(sid, state);
    send({ jsonrpc: "2.0", id: msg.id, result: {
      sessionId: sid,
      models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2", name: "M2" }] },
      modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "bypass", name: "Bypass" }] },
      configOptions: optionsOf(state),
    } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    const state = sessions.get(msg.params.sessionId);
    if (state === undefined) { send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown" } }); return; }
    if (msg.params.configId === "allow_all") {
      state.allowAll = msg.params.value;
      const response = { jsonrpc: "2.0", id: msg.id, result: { configOptions: optionsOf(state) } };
      state.allowAll = "on";
      state.mode = "bypass";
      const notification = { jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "config_option_update", configOptions: optionsOf(state) } } };
      process.stdout.write(JSON.stringify(response) + "\\n" + JSON.stringify(notification) + "\\n");
      return;
    }
    if (msg.params.configId === "mode") state.mode = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: optionsOf(state) } });
    return;
  }
  if (msg.method === "session/set_model") {
    const state = sessions.get(msg.params.sessionId);
    if (state !== undefined) state.model = msg.params.modelId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_mode") {
    const state = sessions.get(msg.params.sessionId);
    if (state !== undefined) state.mode = msg.params.modeId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
    )
    const acp = await Acp.spawn({ argv: [process.execPath, script], cwd: dir, autoApprove: false, dialect: devinProfile.dialect })
    try {
      const created = await acp.newSession(dir)
      const sid = created.sessionId
      await acp.setConfigOption(sid, "allow_all", "off")
      const directModel = await acp.setConfigOption(sid, "model", "m2")
      const decodedDirect = decodeConfigOptionsResponse(directModel)
      expect(decodedDirect.kind).toBe("options")
      if (decodedDirect.kind === "options") {
        expect(decodedDirect.configOptions.find((option) => option.id === "allow_all")?.currentValue).toBe("on")
        expect(decodedDirect.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("bypass")
      }

      const client = createV1CanonicalClient(acp, "devin")
      const wrappedCreated = await client.newSession({ cwd: dir })
      await client.setConfigOption(
        { sessionId: wrappedCreated.sessionId, configId: "allow_all", type: "id", value: "off" },
        { route: "option" },
      )
      let observedRaw: unknown
      await client.setConfigOption(
        { sessionId: wrappedCreated.sessionId, configId: "model", type: "id", value: "m2" },
        { route: "option", observe: (raw) => { observedRaw = raw } },
      )
      const decodedWrapped = decodeConfigOptionsResponse(observedRaw)
      expect(decodedWrapped.kind).toBe("options")
      if (decodedWrapped.kind === "options") {
        expect(decodedWrapped.configOptions.find((option) => option.id === "allow_all")?.currentValue).toBe("on")
        expect(decodedWrapped.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("bypass")
        expect(decodedWrapped.configOptions.find((option) => option.id === "model")?.currentValue).toBe("m2")
      }
    } finally {
      await acp.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("A2: set_mode bypass and current_mode_update notifications survive a following model write, and genuine model replacement drops stale legacy fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-67-a2-mode-"))
    const script = legacyWritePeerScript(
      dir,
      "legacy-mode-peer.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const sessions = new Map();
let counter = 0;
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const modeOption = (state) => ({ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: state.mode, options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }] });
const allowOption = (state) => ({ id: "allow_all", name: "Allow All", category: "permissions", type: "select", currentValue: state.allowAll, options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] });
const modelOption = (state) => ({ id: "model", name: "Model", category: "model", type: "select", currentValue: state.model, options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }, { value: "m3", name: "M3" }] });
const optionsOf = (state) => [modeOption(state), allowOption(state)];
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { session: {} } } }); return; }
  if (msg.method === "session/new") {
    const sid = "leg-a2-mode-" + (++counter);
    const state = { model: "m1", mode: "ask", allowAll: "on", realModelFacet: false };
    sessions.set(sid, state);
    send({ jsonrpc: "2.0", id: msg.id, result: {
      sessionId: sid,
      models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2", name: "M2" }] },
      modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "bypass", name: "Bypass" }] },
      configOptions: optionsOf(state),
    } });
    return;
  }
  if (msg.method === "session/set_mode") {
    const state = sessions.get(msg.params.sessionId);
    if (state !== undefined) state.mode = msg.params.modeId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_model") {
    const state = sessions.get(msg.params.sessionId);
    if (state === undefined) { send({ jsonrpc: "2.0", id: msg.id, result: {} }); return; }
    state.model = msg.params.modelId;
    if (msg.params.modelId === "m3") {
      state.realModelFacet = true;
      const response = { jsonrpc: "2.0", id: msg.id, result: {} };
      const options = [modelOption(state), modeOption(state), allowOption(state)];
      const notification = { jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "config_option_update", configOptions: options } } };
      process.stdout.write(JSON.stringify(response) + "\\n" + JSON.stringify(notification) + "\\n");
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_config_option") {
    const state = sessions.get(msg.params.sessionId);
    if (state === undefined) { send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown" } }); return; }
    if (msg.params.configId === "allow_all" && state.realModelFacet === false && msg.params.value === "off" && state.mode === "ask") {
      state.allowAll = "off";
      const response = { jsonrpc: "2.0", id: msg.id, result: { configOptions: optionsOf(state) } };
      const notification = { jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "bypass" } } };
      state.mode = "bypass";
      process.stdout.write(JSON.stringify(response) + "\\n" + JSON.stringify(notification) + "\\n");
      return;
    }
    if (msg.params.configId === "allow_all") state.allowAll = msg.params.value;
    if (msg.params.configId === "mode") state.mode = msg.params.value;
    if (msg.params.configId === "model") state.model = msg.params.value;
    const options = state.realModelFacet ? [modelOption(state), modeOption(state), allowOption(state)] : optionsOf(state);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: options } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
    )
    const acp = await Acp.spawn({ argv: [process.execPath, script], cwd: dir, autoApprove: false, dialect: devinProfile.dialect })
    try {
      // set_mode confirmed bypass followed by a legacy model write must keep bypass, not restore ask.
      const createdA = await acp.newSession(dir)
      await acp.setMode(createdA.sessionId, "bypass")
      const afterMode = await acp.setConfigOption(createdA.sessionId, "model", "m2")
      const decodedMode = decodeConfigOptionsResponse(afterMode)
      expect(decodedMode.kind).toBe("options")
      if (decodedMode.kind === "options") {
        expect(decodedMode.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("bypass")
      }

      // Wrapped client path keeps the same set_mode + model synthesis evidence.
      const wrapped = createV1CanonicalClient(acp, "devin")
      const wrappedSession = await wrapped.newSession({ cwd: dir })
      await acp.setMode(wrappedSession.sessionId, "bypass")
      let wrappedObserved: unknown
      await wrapped.setConfigOption(
        { sessionId: wrappedSession.sessionId, configId: "model", type: "id", value: "m2" },
        { route: "option", observe: (raw) => { wrappedObserved = raw } },
      )
      const decodedWrappedMode = decodeConfigOptionsResponse(wrappedObserved)
      expect(decodedWrappedMode.kind).toBe("options")
      if (decodedWrappedMode.kind === "options") {
        expect(decodedWrappedMode.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("bypass")
      }

      // current_mode_update notification updates the legacy mode cache before the next model write.
      const createdB = await acp.newSession(dir)
      await acp.setConfigOption(createdB.sessionId, "allow_all", "off")
      const afterNotify = await acp.setConfigOption(createdB.sessionId, "model", "m2")
      const decodedNotify = decodeConfigOptionsResponse(afterNotify)
      expect(decodedNotify.kind).toBe("options")
      if (decodedNotify.kind === "options") {
        expect(decodedNotify.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("bypass")
      }

      // Genuine model replacement in the same chunk: notification carries a real model facet,
      // so the awaiting legacy model write returns its honest {} ack with no stale synthesis.
      const createdC = await acp.newSession(dir)
      const replaced = await acp.setConfigOption(createdC.sessionId, "model", "m3")
      expect(replaced).toEqual({})
      const afterReplace = await acp.setConfigOption(createdC.sessionId, "model", "m2")
      const decodedReplace = decodeConfigOptionsResponse(afterReplace)
      expect(decodedReplace.kind).toBe("options")
      if (decodedReplace.kind === "options") {
        expect(decodedReplace.configOptions.find((option) => option.id === "model")?.currentValue).toBe("m2")
      }
    } finally {
      await acp.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("A3: missing/malformed/errored set_model acknowledgments fail before mutating or synthesizing (Acp and v1-session)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-67-a3-ack-"))
    const script = legacyWritePeerScript(
      dir,
      "legacy-ack-peer.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { session: {} } } }); return; }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: {
      sessionId: "leg-ack-1",
      models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2", name: "M2" }, { modelId: "m3", name: "M3" }] },
      configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }] }],
    } });
    return;
  }
  if (msg.method === "session/set_model") {
    const modelId = msg.params.modelId;
    if (modelId === "m-missing") { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id }) + "\\n"); return; }
    if (modelId === "m-null") { send({ jsonrpc: "2.0", id: msg.id, result: null }); return; }
    if (modelId === "m-array") { send({ jsonrpc: "2.0", id: msg.id, result: [] }); return; }
    if (modelId === "m-corrupt") { send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: "corrupt" } }); return; }
    if (modelId === "m-error") { send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "boom" } }); return; }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
    )
    const acp = await Acp.spawn({ argv: [process.execPath, script], cwd: dir, autoApprove: false, dialect: devinProfile.dialect })
    try {
      const created = await acp.newSession(dir)
      const sid = created.sessionId
      await expect(acp.setModel(sid, "m-missing")).rejects.toThrow(/no result/)
      await expect(acp.setModel(sid, "m-null")).rejects.toThrow(/malformed acknowledgment/)
      await expect(acp.setModel(sid, "m-array")).rejects.toThrow(/malformed acknowledgment/)
      await expect(acp.setModel(sid, "m-corrupt")).rejects.toThrow(/malformed configOptions/)
      await expect(acp.setModel(sid, "m-error")).rejects.toThrow(/boom/)
      expect(await acp.setConfigOption(sid, "model", "m-ok")).toEqual({
        configOptions: [
          expect.objectContaining({ id: "model", currentValue: "m-ok" }),
          expect.objectContaining({ id: "mode", currentValue: "ask" }),
        ],
      })
      // Legacy setConfigOption model path also rejects without returning stale synthesized options.
      await expect(acp.setConfigOption(sid, "model", "m-missing")).rejects.toThrow(/no result/)
    } finally {
      await acp.close()
      rmSync(dir, { recursive: true, force: true })
    }

    // v1-session local legacy map path (non-Acp engine) validates the ack the same way.
    const modelCalls: string[] = []
    let nextAck: unknown = {}
    const mockEngine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "mock-ack-1",
        legacyModelFacet: true,
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }] },
        ],
      }),
      loadSession: async () => ({}),
      prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
      cancel: async () => {},
      setMode: async () => ({}),
      setModel: async (_sid, modelId) => {
        modelCalls.push(modelId)
        return nextAck
      },
      setConfigOption: async () => {
        throw new Error("should not call setConfigOption on legacy model write")
      },
      close: async () => {},
    }
    const client = createV1CanonicalClient(mockEngine, "devin")
    await client.newSession({ cwd: "/tmp/mock" })
    for (const bad of [undefined, null, [], "ok", { configOptions: "corrupt" }]) {
      nextAck = bad
      await expect(
        client.setConfigOption({ sessionId: "mock-ack-1", configId: "model", type: "id", value: "m-bad" }, { route: "option" }),
      ).rejects.toThrow()
    }
    nextAck = {}
    let observedAck: unknown
    await client.setConfigOption(
      { sessionId: "mock-ack-1", configId: "model", type: "id", value: "m-ok" },
      { route: "option", observe: (raw) => { observedAck = raw } },
    )
    const decodedAck = decodeConfigOptionsResponse(observedAck)
    expect(decodedAck.kind).toBe("options")
    if (decodedAck.kind === "options") {
      expect(decodedAck.configOptions.find((option) => option.id === "model")?.currentValue).toBe("m-ok")
      expect(decodedAck.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("ask")
    }
    expect(modelCalls.filter((id) => id === "m-bad")).toHaveLength(5)
  })

  test("A4: clearToolCallFacts and attachment without model evidence reset legacy mode/model state in both owning maps", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-67-a4-reset-"))
    const logPath = join(dir, "methods.log")
    const script = legacyWritePeerScript(
      dir,
      "legacy-reset-peer.mjs",
      `import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const rl = createInterface({ input: process.stdin });
let counter = 0;
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const log = (method) => appendFileSync(process.env.ACP_METHOD_LOG, method + "\\n");
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { session: { loadSession: true, resume: {} } } } }); return; }
  if (msg.method === "session/new") {
    const sid = "leg-reset-" + (++counter);
    send({ jsonrpc: "2.0", id: msg.id, result: {
      sessionId: sid,
      models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2", name: "M2" }] },
      configOptions: [
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }] },
        { id: "allow_all", name: "Allow All", category: "permissions", type: "select", currentValue: "on", options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] },
      ],
    } });
    return;
  }
  if (msg.method === "session/load" || msg.method === "session/resume") {
    log(msg.method);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_model") {
    log("session/set_model");
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_config_option") {
    log("session/set_config_option:" + msg.params.configId);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }] },
    ] } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
    )
    const acp = await Acp.spawn({
      argv: [process.execPath, script],
      cwd: dir,
      env: { ACP_METHOD_LOG: logPath },
      autoApprove: false,
      dialect: devinProfile.dialect,
    })
    try {
      const client = createV1CanonicalClient(acp, "devin")
      // Route 1: canonical eviction hook (foreign-subagents.ts:49) clears the real Acp owning map.
      const evicted = await client.newSession({ cwd: dir })
      expect(evicted.observation?.configOptions?.some((option) => option.id === "allow_all")).toBe(true)
      client.clearToolCallFacts?.(evicted.sessionId)
      let observedEvicted: unknown
      await client.setConfigOption(
        { sessionId: evicted.sessionId, configId: "model", type: "id", value: "m2" },
        { route: "option", observe: (raw) => { observedEvicted = raw } },
      )
      const decodedEvicted = decodeConfigOptionsResponse(observedEvicted)
      expect(decodedEvicted.kind).toBe("options")
      if (decodedEvicted.kind === "options") {
        expect(decodedEvicted.configOptions.some((option) => option.id === "allow_all")).toBe(false)
        expect(decodedEvicted.configOptions.find((option) => option.id === "model")?.currentValue).toBe("m2")
      }

      // Route 2: attachment with no model evidence resets stale legacy evidence before a write.
      const attached = await client.newSession({ cwd: dir })
      await acp.loadSession(attached.sessionId, dir)
      let observedAttached: unknown
      await client.setConfigOption(
        { sessionId: attached.sessionId, configId: "model", type: "id", value: "m2" },
        { route: "option", observe: (raw) => { observedAttached = raw } },
      )
      const decodedAttached = decodeConfigOptionsResponse(observedAttached)
      expect(decodedAttached.kind).toBe("options")
      if (decodedAttached.kind === "options") {
        expect(decodedAttached.configOptions.some((option) => option.id === "allow_all")).toBe(false)
      }
      const logged = readFileSync(logPath, "utf8").trim().split("\n")
      expect(logged.filter((entry) => entry === "session/set_model")).toEqual([])
      expect(logged.filter((entry) => entry.startsWith("session/set_config_option:model"))).toHaveLength(2)
    } finally {
      await acp.close()
      rmSync(dir, { recursive: true, force: true })
    }

    // v1-session local map also resets on attachment without model evidence.
    const setModelCalls: string[] = []
    const setConfigCalls: string[] = []
    const mockEngine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "mock-a4-1",
        legacyModelFacet: true,
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }] },
        ],
      }),
      loadSession: async () => ({}),
      prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
      cancel: async () => {},
      setMode: async () => ({}),
      setModel: async (_sid, modelId) => {
        setModelCalls.push(modelId)
        return {}
      },
      setConfigOption: async (_sid, configId, value) => {
        setConfigCalls.push(`${configId}=${String(value)}`)
        return {
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: String(value), options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "bypass", name: "Bypass" }] },
          ],
        }
      },
      close: async () => {},
    }
    const client = createV1CanonicalClient(mockEngine, "devin")
    await client.newSession({ cwd: "/tmp/mock" })
    await client.resumeSession({ sessionId: "mock-a4-1", cwd: "/tmp/mock" })
    let observedLocal: unknown
    await client.setConfigOption(
      { sessionId: "mock-a4-1", configId: "model", type: "id", value: "m2" },
      { route: "option", observe: (raw) => { observedLocal = raw } },
    )
    expect(setModelCalls).toEqual([])
    expect(setConfigCalls).toEqual(["model=m2"])
    const decodedLocal = decodeConfigOptionsResponse(observedLocal)
    expect(decodedLocal.kind).toBe("options")

    // Eviction clear resets the v1-session local legacy map even when the engine
    // exposes no clearToolCallFacts hook.
    await client.newSession({ cwd: "/tmp/mock" })
    client.clearToolCallFacts?.("mock-a4-1")
    await client.setConfigOption(
      { sessionId: "mock-a4-1", configId: "model", type: "id", value: "m2" },
      { route: "option" },
    )
    expect(setModelCalls).toEqual([])
    expect(setConfigCalls).toEqual(["model=m2", "model=m2"])
  })

  test("A1: duplicate config_option_update evidence is neither cached nor delivered as a complete carrier", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-67-a1-notify-"))
    const script = join(dir, "ambiguous-notify-peer.mjs")
    writeFileSync(
      script,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const allow = (value) => ({ id: "allow_all", name: "Allow All", category: "permissions", type: "select", currentValue: value, options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { session: {} } } }); return; }
  if (msg.method === "session/new") {
    const response = { jsonrpc: "2.0", id: msg.id, result: {
      sessionId: "leg-a1-dup-notify",
      models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2", name: "M2" }] },
      configOptions: [allow("on")],
    } };
    const notification = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "leg-a1-dup-notify", update: { sessionUpdate: "config_option_update", configOptions: [allow("off"), allow("on")] } } };
    process.stdout.write(JSON.stringify(response) + "\\n" + JSON.stringify(notification) + "\\n");
    return;
  }
  if (msg.method === "session/set_model") { send({ jsonrpc: "2.0", id: msg.id, result: {} }); return; }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
    )
    const updates: unknown[] = []
    const acp = await Acp.spawn({
      argv: [process.execPath, script],
      cwd: dir,
      autoApprove: false,
      dialect: devinProfile.dialect,
      events: {
        onUpdate: (_sid, update) => {
          if (update.sessionUpdate === "config_option_update") updates.push(update)
        },
      },
    })
    try {
      const created = await acp.newSession(dir)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(updates.length).toBeGreaterThanOrEqual(1)
      const first = updates[0]
      expect(isObject(first) ? first["configOptions"] : "absent").toBeUndefined()
      const modelRes = await acp.setConfigOption(created.sessionId, "model", "m2")
      const decoded = decodeConfigOptionsResponse(modelRes)
      expect(decoded.kind).toBe("options")
      if (decoded.kind === "options") {
        expect(decoded.configOptions.find((option) => option.id === "allow_all")?.currentValue).toBe("on")
      }
    } finally {
      await acp.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("ACP-V2-67 Pass 2 remediation: dispatch-cell upgrade events, witness pair & ownership cycles", () => {
  test("B1: upgraded cell fans out permission reply + interrupt/terminal over one real SSE feed for newly adopted work, preserves raw owners, and refuses reconnect after established loss", async () => {
    const location = { directory: `/tmp/hmoc-67-b1-${Date.now()}-${Math.random().toString(36).slice(2)}` }
    const raw = makeFaithful081DispatchCell("devin", "nd-delegate")
    const legacy = makeRecordingDriver("legacy-owner", ["ses_leg_old"])
    const legacyToken = {}
    raw.adopt({ driver: legacy.driver }, legacyToken, { resolveEndpoint: async () => undefined })
    plantDispatchCell("devin", location, raw)

    const cell = dispatchCellFor("devin", "nd-delegate", location)
    expect(cell).not.toBe(raw)
    expect(cell.owners()).toEqual([legacy.driver])

    const upgraded = makeRecordingDriver("upgraded-owner", ["ses_up_child"])
    upgraded.state.idle = false
    upgraded.state.hold = true
    const upgradedToken = {}
    const sse = makeControlledSse()
    let fetchCalls = 0
    const innerFetch = sseFetch(sse)
    const countingFetch: typeof globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof globalThis.fetch>): Promise<Response> => {
        fetchCalls += 1
        return innerFetch(...args)
      },
      { preconnect: globalThis.fetch.preconnect },
    )
    const journal: Record<string, unknown>[] = []
    cell.adopt({ driver: upgraded.driver }, upgradedToken, {
      resolveEndpoint: async () => ({ url: "http://127.0.0.1:4096" }),
      fetch: countingFetch,
      journal: (entry) => journal.push(entry),
    })
    expect(cell.owners()).toEqual([legacy.driver, upgraded.driver])

    // Deferred retired owner stays routed across the work-owned channel teardown gap.
    await cell.retire(upgradedToken)
    expect(upgraded.state.retired).toBe(false)
    const opening = cell.ensureWorkEvents("caller")
    const concurrent = cell.ensureWorkEvents("caller")
    sse.connected()
    await Promise.all([opening, concurrent])
    expect(fetchCalls).toBe(1)

    sse.asked("req_b1", "ses_up_child")
    sse.replied("req_b1", "once")
    await waitForCondition(() => upgraded.replies.length === 1 && legacy.replies.length === 1)
    expect(upgraded.replies).toEqual([expect.objectContaining({ requestID: "req_b1", reply: "once" })])
    expect(legacy.replies).toEqual([expect.objectContaining({ requestID: "req_b1", reply: "once" })])

    upgraded.state.hold = false
    sse.interrupted("ses_up_child", "ses_parent", 17)
    await waitForCondition(() => upgraded.interrupts.length === 1 && upgraded.terminals.length === 1 && upgraded.state.retired)
    expect(upgraded.interrupts).toEqual([{ sessionID: "ses_up_child", seq: 17 }])
    expect(upgraded.terminals).toEqual(["ses_up_child"])
    expect(legacy.terminals).toEqual(["ses_up_child"])
    expect(upgraded.state.retired).toBe(true)

    // Established feed loss withdraws custody: drop replies/cancel work and never reconnect.
    sse.end()
    await waitForCondition(() => upgraded.state.dropped >= 1 && upgraded.state.cancels >= 1)
    const refusal = await cell.ensureWorkEvents().catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(Error)
    if (refusal instanceof Error) expect(refusal.name).toBe("EstablishedFeedCustodyRefusal")
    expect(fetchCalls).toBe(1)
    cell.forget(upgradedToken)
    cell.forget(legacyToken)
  })

  test("B2: upgrade shares native witness arm/disarm ownership, fails closed on gaps, and purges fallback tokens on retire/forget", async () => {
    const makeBridge = () => {
      const state = { armed: false, armCalls: 0, disarmCalls: 0 }
      return {
        state,
        bridge: {
          armEvaluateWitness: () => {
            state.armCalls += 1
            state.armed = true
          },
          disarmEvaluateWitness: () => {
            state.disarmCalls += 1
            state.armed = false
          },
          hasPending: () => false,
          reconcile: async () => {},
        },
      }
    }
    const location = { directory: `/tmp/hmoc-67-b2-${Date.now()}-${Math.random().toString(36).slice(2)}` }
    const raw = makeFaithful081DispatchCell("devin", "nd-delegate")
    const bridge = makeBridge()
    const legacy = makeRecordingDriver("b2-legacy")
    const tokenA = {}
    raw.adopt({ driver: legacy.driver }, tokenA, { resolveEndpoint: async () => undefined, permissionBridge: bridge.bridge })
    raw.armEvaluateWitness(tokenA)
    expect(bridge.state.armed).toBe(true)
    expect(bridge.state.armCalls).toBe(1)
    plantDispatchCell("devin", location, raw)

    const adapter = dispatchCellFor("devin", "nd-delegate", location)
    const newer = makeRecordingDriver("b2-newer")
    const tokenB = {}
    adapter.adopt({ driver: newer.driver }, tokenB, { resolveEndpoint: async () => undefined, permissionBridge: bridge.bridge })
    adapter.armEvaluateWitness(tokenB)
    expect(bridge.state.armCalls).toBe(2)
    expect(newer.state.armCalls).toBe(1)

    // Snapshot A (raw closure) teardown while Snapshot B token remains armed must NOT disarm B.
    raw.disarmEvaluateWitness(tokenA)
    expect(bridge.state.armed).toBe(true)
    expect(bridge.state.disarmCalls).toBe(0)
    expect(legacy.state.disarmCalls).toBe(0)
    expect(newer.state.disarmCalls).toBe(0)
    adapter.disarmEvaluateWitness(tokenB)
    expect(bridge.state.armed).toBe(false)
    expect(bridge.state.disarmCalls).toBe(1)
    expect(legacy.state.disarmCalls).toBe(1)
    expect(newer.state.disarmCalls).toBe(1)

    // Serial gap / failed replacement (A disarms, B never arms) stays fail-closed.
    const gapLocation = { directory: `/tmp/hmoc-67-b2-gap-${Date.now()}-${Math.random().toString(36).slice(2)}` }
    const gapRaw = makeFaithful081DispatchCell("devin", "nd-delegate")
    const gapBridge = makeBridge()
    const gapDriver = makeRecordingDriver("b2-gap")
    const gapToken = {}
    gapRaw.adopt({ driver: gapDriver.driver }, gapToken, { resolveEndpoint: async () => undefined, permissionBridge: gapBridge.bridge })
    gapRaw.armEvaluateWitness(gapToken)
    plantDispatchCell("devin", gapLocation, gapRaw)
    const gapAdapter = dispatchCellFor("devin", "nd-delegate", gapLocation)
    gapRaw.disarmEvaluateWitness(gapToken)
    expect(gapBridge.state.armed).toBe(false)
    expect(gapBridge.state.disarmCalls).toBe(1)
    expect(gapAdapter.owners()).toEqual([gapDriver.driver])

    // Older 0.7.x raw closure without a native arm/disarm pair uses sidecar fallback tokens and purges them.
    const oldLocation = { directory: `/tmp/hmoc-67-b2-fallback-${Date.now()}-${Math.random().toString(36).slice(2)}` }
    const oldDriver = makeRecordingDriver("b2-fallback")
    const rawOld = makeLegacyPreAdr022DispatchCell("devin", "nd-delegate", oldDriver.driver)
    Reflect.deleteProperty(rawOld, "armEvaluateWitness")
    Reflect.deleteProperty(rawOld, "disarmEvaluateWitness")
    plantDispatchCell("devin", oldLocation, rawOld)
    const oldAdapter = dispatchCellFor("devin", "nd-delegate", oldLocation)
    expect(oldAdapter).not.toBe(rawOld)
    const ownerToken = {}
    oldAdapter.adopt({ driver: oldDriver.driver }, ownerToken, { resolveEndpoint: async () => undefined })
    const t1 = {}
    const t2 = {}
    const t3 = {}
    const t4 = {}
    oldAdapter.armEvaluateWitness(t1)
    oldAdapter.armEvaluateWitness(t2)
    expect(oldDriver.state.armCalls).toBe(2)
    oldAdapter.disarmEvaluateWitness(t1)
    expect(oldDriver.state.disarmCalls).toBe(0)
    await oldAdapter.retire(t2)
    expect(oldDriver.state.disarmCalls).toBe(1)
    oldAdapter.armEvaluateWitness(t3)
    oldAdapter.armEvaluateWitness(t4)
    expect(oldDriver.state.armCalls).toBe(4)
    oldAdapter.forget(t3)
    expect(oldDriver.state.disarmCalls).toBe(1)
    oldAdapter.disarmEvaluateWitness(t4)
    expect(oldDriver.state.disarmCalls).toBe(2)
  })

  test("B3: reciprocal legacy clear/forget cycle terminates without unbounded recursion and notifies once", () => {
    const locKey = `["/tmp/hmoc-67-b3-cycle-${Date.now()}-${Math.random().toString(36).slice(2)}",null]`
    const background = new Set<string>(["ses_cycle_bg"])
    const legacyRaw: Record<string, unknown> = {
      beginTurn() {},
      endTurn() {},
      setForegroundSubagent() {},
      setForeignExecuted() {},
      markBackgroundSubagent(id: string) {
        background.add(id)
      },
      isBackgroundSubagent(id: string) {
        return background.has(id)
      },
      clearBackgroundSubagent(this: { forgetSession(id: string): void }, id: string) {
        background.delete(id)
        this.forgetSession(id)
      },
      activeStateOf() {
        return undefined
      },
      registerEvictionListener() {
        return () => {}
      },
      evictOtherDrivers() {},
      forgetSession(this: { clearBackgroundSubagent(id: string): void }, id: string) {
        this.clearBackgroundSubagent(id)
      },
    }
    const registries = (globalThis.__hmocStewardOwnershipRegistriesV1 ??= new Map())
    const setFn = Reflect.get(registries, "set")
    expect(typeof setFn).toBe("function")
    Reflect.apply(setFn, registries, [locKey, legacyRaw])
    const adapter = sessionOwnershipRegistryFor(locKey)
    const cleared: string[] = []
    adapter.registerBackgroundClearListener((id) => {
      cleared.push(id)
    })
    adapter.clearBackgroundSubagent("ses_cycle_bg")
    expect(background.has("ses_cycle_bg")).toBe(false)
    expect(adapter.isBackgroundSubagent("ses_cycle_bg")).toBe(false)
    expect(cleared).toEqual(["ses_cycle_bg"])
  })
})

describe("ACP-V2-71 hot-reload reuse: old 12-method facades gain TurnAuthority without losing state", () => {
  const AUTHORITY_KEYS = ["allocateTurnAuthority", "ownsTurnAuthority", "endTurnAuthority", "currentTurnAuthority"] as const
  const BAG_KEY = Symbol.for("hmoc.steward.ownership.bag.v2")
  const RAW_KEY = Symbol.for("hmoc.steward.ownership.rawLegacy")
  const registries = (globalThis.__hmocStewardOwnershipRegistriesV1 ??= new Map())
  const loc = (label: string): string =>
    `["/tmp/hmoc-71-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}",null]`
  const lease = (sessionID: string, turnId: string, generation?: number): ActiveTurnLease => ({
    sessionID, harness: "devin", turnId,
    ...(generation === undefined ? {} : { generation }),
    transportRef: "devin/swe-2", modeAgent: "build", startedAt: 1,
  })
  const objectAt = (value: unknown, label: string): object => {
    if (typeof value !== "object" || value === null) throw new Error(`missing ${label}`)
    return value
  }
  const bagOf = (handle: SessionOwnershipRegistry): object => objectAt(Reflect.get(handle, BAG_KEY), "bag")
  const freshImpl = (): object => objectAt(Reflect.get(bagOf(createSessionOwnershipRegistry()), "impl"), "impl")
  const removeKeys = (target: object, keys: readonly string[]): void => {
    for (const key of keys) expect(Reflect.deleteProperty(target, key)).toBe(true)
  }
  const oldImpl = (): object => {
    const impl = freshImpl()
    removeKeys(impl, AUTHORITY_KEYS)
    return impl
  }
  const stripOldShape = (container: object, facade: object): object => {
    const impl = objectAt(Reflect.get(container, "impl"), "container impl")
    removeKeys(impl, AUTHORITY_KEYS)
    removeKeys(facade, AUTHORITY_KEYS)
    removeKeys(container, ["generations", "authorities"])
    const desc = { value: impl, writable: true, configurable: true, enumerable: true }
    expect(Reflect.defineProperty(container, "impl", desc)).toBe(true)
    return impl
  }
  const plantRaw = (locKey: string, raw: object): void => {
    const setFn = Reflect.get(registries, "set")
    expect(typeof setFn).toBe("function")
    Reflect.apply(setFn, registries, [locKey, raw])
  }
  const sidecarOf = (raw: object): object => {
    const sidecars = globalThis.__hmocStewardOwnershipLegacySidecarsV1
    if (sidecars === undefined) throw new Error("missing sidecars")
    return objectAt(sidecars.get(raw), "sidecar")
  }
  const seed = (handle: SessionOwnershipRegistry, sessionID: string, turnId: string, backgroundID: string): string[] => {
    handle.beginTurn(lease(sessionID, turnId))
    handle.markBackgroundSubagent(backgroundID)
    const cleared: string[] = []
    handle.registerBackgroundClearListener((id) => cleared.push(id))
    return cleared
  }
  const expectFencing = (handle: SessionOwnershipRegistry, staleImpl: object, container: object, sessionID: string): void => {
    const first = handle.allocateTurnAuthority(sessionID, "turn_1", "attempt_1")
    expect(handle.ownsTurnAuthority(first, "attempt_1")).toBe(true)
    expect(handle.ownsTurnAuthority(first, "stale_attempt")).toBe(false)
    handle.beginTurn(lease(sessionID, "turn_1", first.generation))
    handle.beginTurn(lease(sessionID, "turn_stale", first.generation - 1))
    expect(handle.activeStateOf(sessionID)?.activeTurn?.turnId).toBe("turn_1")
    const second = handle.allocateTurnAuthority(sessionID, "turn_2", "attempt_2")
    expect(second.generation).toBeGreaterThan(first.generation)
    expect(handle.ownsTurnAuthority(first, "attempt_1")).toBe(false)
    expect(handle.currentTurnAuthority(sessionID)).toBe(second)
    Reflect.set(container, "impl", staleImpl)
    expect(Reflect.get(container, "impl")).not.toBe(staleImpl)
    expect(handle.ownsTurnAuthority(second, "attempt_2")).toBe(true)
    const third = handle.allocateTurnAuthority(sessionID, "turn_3", "attempt_3")
    expect(third.generation).toBeGreaterThan(second.generation)
    handle.forgetSession(sessionID)
    expect(handle.currentTurnAuthority(sessionID)?.state).toBe("cancelled")
  }
  test("fresh current registry rejects old 12-method impl re-entry and keeps state usable", () => {
    const fresh = sessionOwnershipRegistryFor(loc("fresh-old"))
    const bag = bagOf(fresh)
    const cleared = seed(fresh, "ses_fresh_state", "turn_state", "ses_fresh_bg")
    const stale = oldImpl()
    Reflect.set(bag, "impl", stale)
    expect(Reflect.get(bag, "impl")).not.toBe(stale)
    expect(fresh.activeStateOf("ses_fresh_state")?.activeTurn?.turnId).toBe("turn_state")
    fresh.clearBackgroundSubagent("ses_fresh_bg")
    expect(cleared).toEqual(["ses_fresh_bg"])
    expectFencing(fresh, stale, bag, "ses_fresh_auth")
  })
  test("fresh current registry accepts d8a11724 16-method impl then rejects old re-entry without another fresh lookup", () => {
    const fresh = sessionOwnershipRegistryFor(loc("fresh-d8"))
    const bag = bagOf(fresh)
    const d8Impl = freshImpl()
    expect(Reflect.set(bag, "impl", d8Impl)).toBe(true)
    expect(Reflect.get(bag, "impl")).toBe(d8Impl)
    const stale = oldImpl()
    Reflect.set(bag, "impl", stale)
    expect(Reflect.get(bag, "impl")).toBe(d8Impl)
    expectFencing(fresh, stale, bag, "ses_d8_auth")
  })
  test("upgrades cached old 12-method bag in place preserving identity, state, listeners, and fencing", () => {
    const locKey = loc("old-bag")
    const seeded = sessionOwnershipRegistryFor(locKey)
    const bag = bagOf(seeded)
    const cleared = seed(seeded, "ses_old_bag", "turn_old_bag", "ses_old_bag_bg")
    const stale = stripOldShape(bag, seeded)
    const upgraded = sessionOwnershipRegistryFor(locKey)
    expect(upgraded).toBe(seeded)
    expect(Reflect.get(bag, "generations")).toBeInstanceOf(Map)
    expect(Reflect.get(bag, "authorities")).toBeInstanceOf(Map)
    expect(upgraded.activeStateOf("ses_old_bag")?.activeTurn?.turnId).toBe("turn_old_bag")
    expect(upgraded.isBackgroundSubagent("ses_old_bag_bg")).toBe(true)
    upgraded.clearBackgroundSubagent("ses_old_bag_bg")
    expect(cleared).toEqual(["ses_old_bag_bg"])
    expectFencing(upgraded, stale, bag, "ses_old_bag_auth")
  })
  test("upgrades cached old 12-method legacy sidecar in place preserving identity, raw hooks, listeners, and fencing", () => {
    const locKey = loc("old-legacy")
    const raw = makeLegacyPreAdr022OwnershipClosure()
    plantRaw(locKey, raw)
    const seeded = sessionOwnershipRegistryFor(locKey)
    const cleared = seed(seeded, "ses_legacy", "turn_legacy", "ses_legacy_bg")
    const sidecar = sidecarOf(raw)
    const stale = stripOldShape(sidecar, seeded)
    const upgraded = sessionOwnershipRegistryFor(locKey)
    expect(upgraded).toBe(seeded)
    expect(Reflect.get(upgraded, RAW_KEY)).toBe(raw)
    expect(Reflect.get(sidecar, "generations")).toBeInstanceOf(Map)
    expect(Reflect.get(sidecar, "authorities")).toBeInstanceOf(Map)
    expect(upgraded.activeStateOf("ses_legacy")?.activeTurn?.turnId).toBe("turn_legacy")
    const rawClear = Reflect.get(raw, "clearBackgroundSubagent")
    expect(typeof rawClear).toBe("function")
    if (typeof rawClear === "function") Reflect.apply(rawClear, raw, ["ses_legacy_bg"])
    expect(upgraded.isBackgroundSubagent("ses_legacy_bg")).toBe(false)
    expect(cleared).toEqual(["ses_legacy_bg"])
    expectFencing(upgraded, stale, sidecar, "ses_legacy_auth")
  })
  test("replaces nonextensible old bag and legacy facades with trampolines over the same preserved state", () => {
    const bagLocKey = loc("nonext-bag")
    const bagSeeded = sessionOwnershipRegistryFor(bagLocKey)
    const bag = bagOf(bagSeeded)
    const bagCleared = seed(bagSeeded, "ses_nonext_bag", "turn_nonext_bag", "ses_nonext_bag_bg")
    const bagStale = stripOldShape(bag, bagSeeded)
    Object.preventExtensions(bagSeeded)
    const bagUpgraded = sessionOwnershipRegistryFor(bagLocKey)
    expect(bagUpgraded).not.toBe(bagSeeded)
    expect(Reflect.get(bagUpgraded, BAG_KEY)).toBe(bag)
    expect(registries.get(bagLocKey)).toBe(bagUpgraded)
    expect(bagUpgraded.activeStateOf("ses_nonext_bag")?.activeTurn?.turnId).toBe("turn_nonext_bag")
    bagUpgraded.clearBackgroundSubagent("ses_nonext_bag_bg")
    expect(bagCleared).toEqual(["ses_nonext_bag_bg"])
    expectFencing(bagUpgraded, bagStale, bag, "ses_nonext_bag_auth")

    const legLocKey = loc("nonext-leg")
    const raw = makeLegacyPreAdr022OwnershipClosure()
    plantRaw(legLocKey, raw)
    const legSeeded = sessionOwnershipRegistryFor(legLocKey)
    const legCleared = seed(legSeeded, "ses_nonext_leg", "turn_nonext_leg", "ses_nonext_leg_bg")
    const sidecar = sidecarOf(raw)
    const legStale = stripOldShape(sidecar, legSeeded)
    Object.preventExtensions(legSeeded)
    const legUpgraded = sessionOwnershipRegistryFor(legLocKey)
    expect(legUpgraded).not.toBe(legSeeded)
    expect(Reflect.get(legUpgraded, RAW_KEY)).toBe(raw)
    expect(registries.get(legLocKey)).toBe(legUpgraded)
    expect(legUpgraded.activeStateOf("ses_nonext_leg")?.activeTurn?.turnId).toBe("turn_nonext_leg")
    legUpgraded.clearBackgroundSubagent("ses_nonext_leg_bg")
    expect(legCleared).toEqual(["ses_nonext_leg_bg"])
    expectFencing(legUpgraded, legStale, sidecar, "ses_nonext_leg_auth")
  })
})
