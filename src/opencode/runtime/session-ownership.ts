import {
  createTurnAuthority,
  end as endTurnAuthorityState,
  owns as ownsTurnAuthorityState,
  type EndState,
  type TurnAuthority,
  type TurnKey,
} from "../../core/turn-authority"
import {
  createOwnershipTrampoline,
  installOwnershipAuthorityImpl,
  notifyBackgroundClearListeners,
  patchOwnershipAuthorityFacade,
  registerIdempotentBackgroundClearListener,
  upgradeLegacyOwnershipRegistry,
} from "./session-ownership-upgrade"

export type { EndState, TurnAuthority, TurnKey }

export type DriverIdentity =
  | { readonly kind: "harness"; readonly harness: string }
  | { readonly kind: "native"; readonly providerID: string }

export interface SteerSelection {
  readonly providerID: string
  readonly modelID: string
  readonly variant?: string
}

export interface SteerSelectionCompareOptions {
  readonly defaultEffort?: string
  readonly sentinelModel?: string
}

export interface ActiveTurnLease {
  readonly sessionID: string
  readonly harness: string
  readonly turnId: string
  readonly generation?: number
  readonly transportRef: string
  readonly modeAgent: string
  readonly startedAt: number
  readonly selection?: SteerSelection
  readonly defaultEffort?: string
  readonly consumedInputIds?: ReadonlySet<string>
}

export interface SessionOwnershipState {
  readonly activeTurn?: ActiveTurnLease
  readonly foregroundSubagents: ReadonlySet<string>
  readonly foreignExecuted: ReadonlySet<string>
}

export interface SteerDecisionInput {
  readonly ownership: SessionOwnershipState | undefined
  readonly activeProviderID?: string
  readonly incomingSelection?: SteerSelection
  readonly incomingAgent?: string
  readonly sentinelModel?: string
  readonly defaultEffort?: string
}

const normalizeVariant = (variant: unknown): string | undefined => {
  if (typeof variant !== "string") return undefined
  const trimmed = variant.trim()
  return trimmed === "" || trimmed === "default" ? undefined : trimmed
}

export const normalizeSteerSelection = (
  input: unknown,
  defaultProviderID?: string,
): SteerSelection | undefined => {
  const fallbackProvider =
    typeof defaultProviderID === "string" && defaultProviderID.trim() !== ""
      ? defaultProviderID.trim()
      : undefined
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (trimmed === "") return undefined
    const slash = trimmed.indexOf("/")
    if (slash === 0) return undefined
    const providerID = slash > 0 ? trimmed.slice(0, slash).trim() : fallbackProvider
    if (providerID === undefined || providerID === "") return undefined
    const body = slash > 0 ? trimmed.slice(slash + 1) : trimmed
    const hash = body.indexOf("#")
    const modelID = (hash === -1 ? body : body.slice(0, hash)).trim()
    if (modelID === "") return undefined
    const variant = normalizeVariant(hash === -1 ? undefined : body.slice(hash + 1))
    return { providerID, modelID, ...(variant === undefined ? {} : { variant }) }
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined
  const rawProvider = Reflect.get(input, "providerID")
  const providerID =
    typeof rawProvider === "string" && rawProvider.trim() !== "" ? rawProvider.trim() : fallbackProvider
  if (providerID === undefined || providerID === "") return undefined
  const rawModelCandidate = Reflect.get(input, "modelID") ?? Reflect.get(input, "id")
  if (typeof rawModelCandidate !== "string") return undefined
  const trimmedModel = rawModelCandidate.trim()
  if (trimmedModel === "") return undefined
  const hash = trimmedModel.indexOf("#")
  const modelID = (hash === -1 ? trimmedModel : trimmedModel.slice(0, hash)).trim()
  if (modelID === "") return undefined
  const inlineVariant = hash === -1 ? undefined : trimmedModel.slice(hash + 1)
  const rawVariant = Reflect.get(input, "variant")
  const variant = normalizeVariant(rawVariant) ?? normalizeVariant(inlineVariant)
  return { providerID, modelID, ...(variant === undefined ? {} : { variant }) }
}

export const sameSteerSelection = (
  active: SteerSelection,
  incoming: SteerSelection,
  options?: SteerSelectionCompareOptions,
): boolean => {
  if (active.providerID !== incoming.providerID) return false
  if (active.modelID !== incoming.modelID) return false
  if (options?.sentinelModel !== undefined && active.modelID === options.sentinelModel) {
    return active.variant === incoming.variant
  }
  const defaultEffort = normalizeVariant(options?.defaultEffort)
  const activeEffort = active.variant ?? defaultEffort
  const incomingEffort = incoming.variant ?? defaultEffort
  return activeEffort === incomingEffort
}

export const shouldQueueSteer = (input: SteerDecisionInput): boolean => {
  const { ownership, activeProviderID, incomingSelection, incomingAgent, sentinelModel, defaultEffort } = input
  if (ownership === undefined) return false
  if (ownership.foregroundSubagents.size > 0 || ownership.foreignExecuted.size > 0) return true
  const activeTurn = ownership.activeTurn
  if (activeTurn === undefined) return false
  if (activeTurn.turnId.startsWith("replay_")) return true
  if (
    activeProviderID !== undefined &&
    incomingSelection !== undefined &&
    incomingSelection.providerID !== activeProviderID
  ) {
    return true
  }
  const activeSelection =
    activeTurn.selection ??
    (activeProviderID !== undefined && activeTurn.transportRef !== ""
      ? normalizeSteerSelection(activeTurn.transportRef, activeProviderID)
      : undefined)
  if (activeSelection !== undefined && incomingSelection !== undefined) {
    const effectiveDefaultEffort = activeTurn.defaultEffort ?? defaultEffort
    if (
      !sameSteerSelection(activeSelection, incomingSelection, {
        ...(effectiveDefaultEffort === undefined ? {} : { defaultEffort: effectiveDefaultEffort }),
        ...(sentinelModel === undefined ? {} : { sentinelModel }),
      })
    ) {
      return true
    }
  }
  if (
    typeof incomingAgent === "string" &&
    incomingAgent.length > 0 &&
    activeTurn.modeAgent !== "" &&
    incomingAgent !== activeTurn.modeAgent
  ) {
    return true
  }
  return false
}

export interface SessionOwnershipRegistry {
  allocateTurnAuthority(sessionID: string, turnId: string, attemptId?: string): TurnAuthority
  ownsTurnAuthority(key: TurnKey, attemptId?: string): boolean
  endTurnAuthority(key: TurnKey, reason: EndState, attemptId?: string): TurnAuthority | undefined
  currentTurnAuthority(sessionID: string): TurnAuthority | undefined
  beginTurn(lease: ActiveTurnLease): void
  endTurn(sessionID: string, harness: string, turnId: string): void
  setForegroundSubagent(parentSessionID: string, childSessionID: string, active: boolean): void
  setForeignExecuted(sessionID: string, childSessionID: string, active: boolean): void
  markBackgroundSubagent(childSessionID: string): void
  isBackgroundSubagent(childSessionID: string): boolean
  clearBackgroundSubagent(childSessionID: string): void
  registerBackgroundClearListener(cb: (childSessionID: string) => void): () => void
  activeStateOf(sessionID: string): SessionOwnershipState | undefined
  registerEvictionListener(harness: string, evict: (sessionID: string) => void): () => void
  evictOtherDrivers(sessionID: string, current: DriverIdentity): void
  forgetSession(sessionID: string): void
}

interface MutableOwnershipEntry {
  activeTurn?: ActiveTurnLease
  readonly foregroundSubagents: Set<string>
  readonly foreignExecuted: Set<string>
}

const MAX_BACKGROUND_SUBAGENTS = 1024
const OWNERSHIP_BAG_V2 = Symbol.for("hmoc.steward.ownership.bag.v2")

interface OwnershipStateData {
  readonly version: 2
  readonly entries: Map<string, MutableOwnershipEntry>
  readonly listeners: Map<string, Set<(sessionID: string) => void>>
  readonly backgroundSubagents: Set<string>
  readonly backgroundClearListeners: Set<(childSessionID: string) => void>
  readonly generations: Map<string, number>
  readonly authorities: Map<string, TurnAuthority>
}

interface OwnershipStateBag extends OwnershipStateData {
  impl: SessionOwnershipRegistry
}

const buildSessionOwnershipImpl = (bag: OwnershipStateData): SessionOwnershipRegistry => {
  const { entries, listeners, backgroundSubagents, backgroundClearListeners, generations, authorities } = bag

  const getOrCreate = (sessionID: string): MutableOwnershipEntry => {
    let entry = entries.get(sessionID)
    if (entry === undefined) {
      entry = { foregroundSubagents: new Set(), foreignExecuted: new Set() }
      entries.set(sessionID, entry)
    }
    return entry
  }

  const pruneIfEmpty = (sessionID: string, entry: MutableOwnershipEntry): void => {
    if (
      entry.activeTurn === undefined &&
      entry.foregroundSubagents.size === 0 &&
      entry.foreignExecuted.size === 0
    ) {
      entries.delete(sessionID)
    }
  }

  const evictOtherDrivers = (sessionID: string, current: DriverIdentity): void => {
    const entry = entries.get(sessionID)
    if (entry !== undefined) {
      if (current.kind === "native") {
        if (
          entry.activeTurn !== undefined ||
          entry.foregroundSubagents.size > 0 ||
          entry.foreignExecuted.size > 0
        ) {
          return
        }
        entries.delete(sessionID)
      } else if (entry.activeTurn !== undefined && entry.activeTurn.harness !== current.harness) {
        entry.activeTurn = undefined
        pruneIfEmpty(sessionID, entry)
      }
    }
    for (const [harness, harnessListeners] of listeners.entries()) {
      if (current.kind === "harness" && harness === current.harness) continue
      for (const evict of [...harnessListeners]) {
        try {
          evict(sessionID)
        } catch {
          // Eviction listeners must remain isolated so one driver never blocks another.
        }
      }
    }
  }

  return {
    allocateTurnAuthority(sessionID, turnId, attemptId) {
      const prior = authorities.get(sessionID)
      if (prior !== undefined && prior.state === "active") {
        authorities.set(sessionID, endTurnAuthorityState(prior, prior, "superseded"))
      }
      const generation = (generations.get(sessionID) ?? 0) + 1
      generations.set(sessionID, generation)
      const authority = createTurnAuthority({ sessionID, generation, turnId }, attemptId)
      authorities.set(sessionID, authority)
      return authority
    },
    ownsTurnAuthority(key, attemptId) {
      return ownsTurnAuthorityState(authorities.get(key.sessionID), key, attemptId)
    },
    endTurnAuthority(key, reason, attemptId) {
      const current = authorities.get(key.sessionID)
      if (current === undefined) return undefined
      const updated = endTurnAuthorityState(current, key, reason, attemptId)
      if (updated !== current) authorities.set(key.sessionID, updated)
      return updated
    },
    currentTurnAuthority(sessionID) {
      return authorities.get(sessionID)
    },
    beginTurn(lease) {
      if (
        lease.generation !== undefined &&
        !ownsTurnAuthorityState(authorities.get(lease.sessionID), {
          sessionID: lease.sessionID,
          generation: lease.generation,
          turnId: lease.turnId,
        })
      ) {
        return
      }
      evictOtherDrivers(lease.sessionID, { kind: "harness", harness: lease.harness })
      const entry = getOrCreate(lease.sessionID)
      entry.activeTurn = lease
    },
    endTurn(sessionID, harness, turnId) {
      const entry = entries.get(sessionID)
      if (entry?.activeTurn === undefined) return
      if (entry.activeTurn.harness !== harness || entry.activeTurn.turnId !== turnId) return
      entry.activeTurn = undefined
      pruneIfEmpty(sessionID, entry)
    },
    setForegroundSubagent(parentSessionID, childSessionID, active) {
      if (active) {
        getOrCreate(parentSessionID).foregroundSubagents.add(childSessionID)
        return
      }
      const entry = entries.get(parentSessionID)
      if (entry === undefined) return
      entry.foregroundSubagents.delete(childSessionID)
      pruneIfEmpty(parentSessionID, entry)
    },
    setForeignExecuted(sessionID, childSessionID, active) {
      if (active) {
        getOrCreate(sessionID).foreignExecuted.add(childSessionID)
        return
      }
      const entry = entries.get(sessionID)
      if (entry === undefined) return
      entry.foreignExecuted.delete(childSessionID)
      pruneIfEmpty(sessionID, entry)
    },
    markBackgroundSubagent(childSessionID) {
      if (backgroundSubagents.has(childSessionID)) {
        backgroundSubagents.delete(childSessionID)
      } else if (backgroundSubagents.size >= MAX_BACKGROUND_SUBAGENTS) {
        const oldest = backgroundSubagents.values().next().value
        if (oldest !== undefined) backgroundSubagents.delete(oldest)
      }
      backgroundSubagents.add(childSessionID)
      for (const [parentID, entry] of [...entries.entries()]) {
        if (entry.foregroundSubagents.delete(childSessionID)) {
          pruneIfEmpty(parentID, entry)
        }
      }
    },
    isBackgroundSubagent(childSessionID) {
      return backgroundSubagents.has(childSessionID)
    },
    clearBackgroundSubagent(childSessionID) {
      if (backgroundSubagents.delete(childSessionID)) {
        notifyBackgroundClearListeners(backgroundClearListeners, childSessionID)
      }
    },
    registerBackgroundClearListener(cb) {
      return registerIdempotentBackgroundClearListener(backgroundClearListeners, cb)
    },
    activeStateOf(sessionID) {
      const entry = entries.get(sessionID)
      if (entry === undefined) return undefined
      return {
        ...(entry.activeTurn === undefined ? {} : { activeTurn: entry.activeTurn }),
        foregroundSubagents: new Set(entry.foregroundSubagents),
        foreignExecuted: new Set(entry.foreignExecuted),
      }
    },
    registerEvictionListener(harness, evict) {
      let set = listeners.get(harness)
      if (set === undefined) {
        set = new Set()
        listeners.set(harness, set)
      }
      set.add(evict)
      return () => {
        const currentSet = listeners.get(harness)
        if (currentSet === undefined) return
        currentSet.delete(evict)
        if (currentSet.size === 0) listeners.delete(harness)
      }
    },
    evictOtherDrivers,
    forgetSession(sessionID) {
      const currentAuthority = authorities.get(sessionID)
      if (currentAuthority !== undefined && currentAuthority.state === "active") {
        authorities.set(sessionID, endTurnAuthorityState(currentAuthority, currentAuthority, "cancelled"))
      }
      entries.delete(sessionID)
      const removedBackground = backgroundSubagents.delete(sessionID)
      for (const [parentID, entry] of [...entries.entries()]) {
        entry.foregroundSubagents.delete(sessionID)
        entry.foreignExecuted.delete(sessionID)
        pruneIfEmpty(parentID, entry)
      }
      if (removedBackground) notifyBackgroundClearListeners(backgroundClearListeners, sessionID)
    },
  }
}

const attachOwnershipBag = (
  trampoline: SessionOwnershipRegistry,
  bag: OwnershipStateBag,
): SessionOwnershipRegistry => {
  Object.defineProperty(trampoline, OWNERSHIP_BAG_V2, {
    value: bag,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return trampoline
}

export const createSessionOwnershipRegistry = (): SessionOwnershipRegistry => {
  const data: OwnershipStateData = {
    version: 2,
    entries: new Map(),
    listeners: new Map(),
    backgroundSubagents: new Set(),
    backgroundClearListeners: new Set(),
    generations: new Map(),
    authorities: new Map(),
  }
  const bag: OwnershipStateBag = Object.assign(data, {
    impl: buildSessionOwnershipImpl(data),
  })
  installOwnershipAuthorityImpl(bag, bag.impl)
  return attachOwnershipBag(createOwnershipTrampoline(() => bag.impl), bag)
}

const isOwnershipStateBag = (value: unknown): value is OwnershipStateBag => {
  if (typeof value !== "object" || value === null) return false
  const impl = Reflect.get(value, "impl")
  return (
    Reflect.get(value, "version") === 2 &&
    Reflect.get(value, "entries") instanceof Map &&
    Reflect.get(value, "listeners") instanceof Map &&
    Reflect.get(value, "backgroundSubagents") instanceof Set &&
    Reflect.get(value, "backgroundClearListeners") instanceof Set &&
    Reflect.get(value, "generations") instanceof Map &&
    Reflect.get(value, "authorities") instanceof Map &&
    typeof impl === "object" &&
    impl !== null
  )
}

declare global {
  var __hmocStewardOwnershipRegistriesV1: Map<string, SessionOwnershipRegistry> | undefined
}

// Process-scoped ownership registry keyed by structural workspace location.
// Stores a generation-stable trampoline backed by a mutable bag+impl so reloads
// refresh methods in place while preserving object identity and rollback safety.
export const sessionOwnershipRegistryFor = (locationKey: string): SessionOwnershipRegistry => {
  const registries = (globalThis.__hmocStewardOwnershipRegistriesV1 ??= new Map())
  const existing = registries.get(locationKey)
  if (existing !== undefined) {
    const bag: unknown = Reflect.get(existing, OWNERSHIP_BAG_V2)
    if (typeof bag === "object" && bag !== null) {
      if (!(Reflect.get(bag, "generations") instanceof Map)) {
        Reflect.set(bag, "generations", new Map<string, number>())
      }
      if (!(Reflect.get(bag, "authorities") instanceof Map)) {
        Reflect.set(bag, "authorities", new Map<string, TurnAuthority>())
      }
    }
    if (isOwnershipStateBag(bag)) {
      installOwnershipAuthorityImpl(bag, buildSessionOwnershipImpl(bag))
      if (patchOwnershipAuthorityFacade(existing, () => bag.impl)) return existing
      const replaced = attachOwnershipBag(createOwnershipTrampoline(() => bag.impl), bag)
      registries.set(locationKey, replaced)
      return replaced
    }
    const upgraded = upgradeLegacyOwnershipRegistry(existing)
    if (upgraded !== undefined) {
      if (upgraded !== existing) registries.set(locationKey, upgraded)
      return upgraded
    }
  }
  const created = createSessionOwnershipRegistry()
  registries.set(locationKey, created)
  return created
}
