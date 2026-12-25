import { parseDurableSeq } from "../core/interrupt-sequencer"
import { normalizeSteerSelection, serializeChildSteer, type SessionOwnershipRegistry, type SessionOwnershipState } from "../opencode/provider-adapter"
import type { NativeDelegationDriver } from "../opencode/provider-adapter"
import type { HarnessProfile } from "../harness-profile"
import { asPlainRecord } from "../protocol/plain-record"
import type { ProviderDispatchCell } from "./dispatch-cell"
import {
  isReplayedHostEvent,
  MAX_TRACKED_INBOX_PER_SESSION,
  MAX_TRACKED_SESSIONS,
  ownProp,
  touchLruMap,
} from "./steward-execution-tracker"

export interface InboxSteerTarget {
  readonly profile: Pick<HarnessProfile, "provider" | "sentinelModel"> & { readonly id?: string }
  readonly cell: ProviderDispatchCell
  readonly driver: NativeDelegationDriver
}

export interface CachedInboxSteerDetails {
  readonly metadata?: Record<string, unknown>
  readonly rawSelection?: unknown
}

export interface InboxDeliveryState {
  readonly delivery: "queue" | "steer"
  readonly revision: number
}

export interface InboxSteerState {
  readonly confirmedUserInbox: Map<string, Set<string>>
  readonly inboxSequences: Map<string, number>
  readonly inboxDetails?: Map<string, CachedInboxSteerDetails>
  readonly inboxDeliveryStates?: Map<string, InboxDeliveryState>
  nextDeliveryRevision?: number
}

export interface InboxSteerOptions {
  readonly isSessionRunning?: (sessionID: string) => boolean
  readonly onPreAdmissionSteer?: (sessionID: string, inboxID: string) => void
  readonly onInboxSettled?: (sessionID: string, inboxID: string) => void
}

export const createInboxSteerState = (): InboxSteerState => ({
  confirmedUserInbox: new Map(),
  inboxSequences: new Map(),
  inboxDetails: new Map(),
  inboxDeliveryStates: new Map(),
  nextDeliveryRevision: 0,
})

declare global {
  var __hmocStewardInboxSteerStatesV1: Map<string, InboxSteerState> | undefined
}

const isInboxSteerState = (value: unknown): value is InboxSteerState => {
  const rec = asPlainRecord(value)
  return (
    rec !== undefined &&
    ownProp(rec, "confirmedUserInbox") instanceof Map &&
    ownProp(rec, "inboxSequences") instanceof Map &&
    ownProp(rec, "inboxDetails") instanceof Map &&
    ownProp(rec, "inboxDeliveryStates") instanceof Map &&
    typeof ownProp(rec, "nextDeliveryRevision") === "number"
  )
}

export const inboxSteerStateFor = (locationKey: string): InboxSteerState => {
  const states = (globalThis.__hmocStewardInboxSteerStatesV1 ??= new Map())
  const existing: unknown = states.get(locationKey)
  if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
    if (!(Reflect.get(existing, "confirmedUserInbox") instanceof Map)) {
      Reflect.set(existing, "confirmedUserInbox", new Map<string, Set<string>>())
    }
    if (!(Reflect.get(existing, "inboxSequences") instanceof Map)) {
      Reflect.set(existing, "inboxSequences", new Map<string, number>())
    }
    if (!(Reflect.get(existing, "inboxDetails") instanceof Map)) {
      Reflect.set(existing, "inboxDetails", new Map<string, CachedInboxSteerDetails>())
    }
    if (!(Reflect.get(existing, "inboxDeliveryStates") instanceof Map)) {
      Reflect.set(existing, "inboxDeliveryStates", new Map<string, InboxDeliveryState>())
    }
    const rev: unknown = Reflect.get(existing, "nextDeliveryRevision")
    if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0) {
      Reflect.set(existing, "nextDeliveryRevision", 0)
    }
    if (isInboxSteerState(existing)) return existing
  }
  const created = createInboxSteerState()
  states.set(locationKey, created)
  return created
}

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0

const detailKey = (sessionID: string, inboxID: string): string => `${sessionID}\0${inboxID}`

const MAX_INBOX_DETAILS = MAX_TRACKED_SESSIONS * MAX_TRACKED_INBOX_PER_SESSION

const detailsFallback = new WeakMap<InboxSteerState, Map<string, CachedInboxSteerDetails>>()
const deliveryFallback = new WeakMap<InboxSteerState, Map<string, InboxDeliveryState>>()
const revisionFallback = new WeakMap<InboxSteerState, number>()

const detailsMapFor = (state: InboxSteerState): Map<string, CachedInboxSteerDetails> => {
  if (state.inboxDetails instanceof Map) return state.inboxDetails
  let map = detailsFallback.get(state)
  if (map === undefined) {
    map = new Map()
    detailsFallback.set(state, map)
  }
  return map
}

const deliveryMapFor = (state: InboxSteerState): Map<string, InboxDeliveryState> => {
  if (state.inboxDeliveryStates instanceof Map) return state.inboxDeliveryStates
  let map = deliveryFallback.get(state)
  if (map === undefined) {
    map = new Map()
    deliveryFallback.set(state, map)
  }
  return map
}

const bumpDeliveryRevision = (state: InboxSteerState): number => {
  if (typeof state.nextDeliveryRevision === "number" && Number.isSafeInteger(state.nextDeliveryRevision)) {
    state.nextDeliveryRevision += 1
    return state.nextDeliveryRevision
  }
  const next = (revisionFallback.get(state) ?? 0) + 1
  revisionFallback.set(state, next)
  return next
}

const deleteSessionMaps = (state: InboxSteerState, sessionID: string): void => {
  const prefix = `${sessionID}\0`
  const details = state.inboxDetails instanceof Map ? state.inboxDetails : detailsFallback.get(state)
  if (details !== undefined) {
    for (const key of [...details.keys()]) {
      if (key.startsWith(prefix)) details.delete(key)
    }
  }
  const deliveries = state.inboxDeliveryStates instanceof Map ? state.inboxDeliveryStates : deliveryFallback.get(state)
  if (deliveries !== undefined) {
    for (const key of [...deliveries.keys()]) {
      if (key.startsWith(prefix)) deliveries.delete(key)
    }
  }
}

const recordConfirmedUser = (state: InboxSteerState, sessionID: string, inboxID: string): void => {
  let set = state.confirmedUserInbox.get(sessionID)
  if (set !== undefined) {
    state.confirmedUserInbox.delete(sessionID)
  } else {
    if (state.confirmedUserInbox.size >= MAX_TRACKED_SESSIONS) {
      const oldest = state.confirmedUserInbox.keys().next().value
      if (oldest !== undefined) {
        state.confirmedUserInbox.delete(oldest)
        state.inboxSequences.delete(oldest)
        deleteSessionMaps(state, oldest)
      }
    }
    set = new Set()
  }
  state.confirmedUserInbox.set(sessionID, set)
  if (set.has(inboxID)) {
    set.delete(inboxID)
  } else if (set.size >= MAX_TRACKED_INBOX_PER_SESSION) {
    const oldestInbox = set.values().next().value
    if (oldestInbox !== undefined) {
      set.delete(oldestInbox)
      const evictedKey = detailKey(sessionID, oldestInbox)
      const details = state.inboxDetails instanceof Map ? state.inboxDetails : detailsFallback.get(state)
      details?.delete(evictedKey)
      const deliveries = state.inboxDeliveryStates instanceof Map ? state.inboxDeliveryStates : deliveryFallback.get(state)
      deliveries?.delete(evictedKey)
    }
  }
  set.add(inboxID)
}

const deleteConfirmedUser = (state: InboxSteerState, sessionID: string, inboxID: string): void => {
  const set = state.confirmedUserInbox.get(sessionID)
  if (set !== undefined) {
    set.delete(inboxID)
    if (set.size === 0) state.confirmedUserInbox.delete(sessionID)
  }
  const key = detailKey(sessionID, inboxID)
  const details = state.inboxDetails instanceof Map ? state.inboxDetails : detailsFallback.get(state)
  details?.delete(key)
  const deliveries = state.inboxDeliveryStates instanceof Map ? state.inboxDeliveryStates : deliveryFallback.get(state)
  deliveries?.delete(key)
}

const isReplayOrDuplicate = (state: InboxSteerState, event: Record<string, unknown>, sessionID: string): boolean => {
  if (isReplayedHostEvent(event)) return true
  const parsed = parseDurableSeq(event)
  if (parsed.kind === "invalid") return true
  if (parsed.kind === "valid") {
    if (parsed.seq <= (state.inboxSequences.get(sessionID) ?? -1)) return true
    touchLruMap(state.inboxSequences, sessionID, parsed.seq, MAX_TRACKED_SESSIONS)
  }
  return false
}

const findOwningDriver = (
  targets: readonly InboxSteerTarget[],
  sessionID: string,
  ownershipRegistry?: SessionOwnershipRegistry,
): NativeDelegationDriver | undefined => {
  const activeHarness = ownershipRegistry?.activeStateOf(sessionID)?.activeTurn?.harness
  const eligible = targets.filter(
    (target) => activeHarness === undefined || target.profile.id === undefined || target.profile.id === activeHarness,
  )
  for (const target of eligible) {
    for (const owner of target.cell.owners()) {
      if (owner.inFlightClaim(sessionID) !== undefined) return owner
    }
    if (target.driver.inFlightClaim(sessionID) !== undefined) return target.driver
  }
  for (const target of eligible) {
    for (const owner of target.cell.owners()) {
      if (owner.ownsChild(sessionID)) return owner
    }
    if (target.driver.ownsChild(sessionID)) return target.driver
  }
  return undefined
}

export const clearInboxSteerSession = (state: InboxSteerState, sessionID: string): void => {
  state.confirmedUserInbox.delete(sessionID)
  state.inboxSequences.delete(sessionID)
  deleteSessionMaps(state, sessionID)
}

export const handleInboxSteerEvent = (
  rawEvent: unknown,
  targets: readonly InboxSteerTarget[],
  state: InboxSteerState,
  onError?: (sessionID: string, error: unknown) => void,
  ownershipRegistry?: SessionOwnershipRegistry,
  options?: InboxSteerOptions,
): boolean => {
  const event = asPlainRecord(rawEvent)
  const rawType = event === undefined ? undefined : ownProp(event, "type")
  const type = typeof rawType === "string" ? rawType : undefined
  if (type === undefined) return false
  const data = event === undefined ? undefined : asPlainRecord(ownProp(event, "data"))
  if (data === undefined) return false
  const rawSessionID = ownProp(data, "sessionID")
  const sessionID = nonEmptyString(rawSessionID) ? rawSessionID : undefined
  if (sessionID === undefined) return false

  if (type === "session.inbox.delivered" || type === "session.inbox.cancelled") {
    if (isReplayedHostEvent(event)) return true
    const parsed = parseDurableSeq(event)
    if (parsed.kind === "invalid") return true
    if (parsed.kind === "valid" && parsed.seq > (state.inboxSequences.get(sessionID) ?? -1)) {
      touchLruMap(state.inboxSequences, sessionID, parsed.seq, MAX_TRACKED_SESSIONS)
    }
    const rawInboxID = ownProp(data, "inboxID")
    const inboxID = nonEmptyString(rawInboxID) ? rawInboxID : undefined
    if (inboxID !== undefined) {
      deleteConfirmedUser(state, sessionID, inboxID)
      options?.onInboxSettled?.(sessionID, inboxID)
    }
    return true
  }

  if (type !== "session.inbox.enqueued" && type !== "session.inbox.delivery.changed") {
    return false
  }

  if (event === undefined || isReplayOrDuplicate(state, event, sessionID)) return true

  const rawInboxID = ownProp(data, "inboxID")
  const inboxID = nonEmptyString(rawInboxID) ? rawInboxID : undefined
  let shouldPreempt = false
  let promotionRevision = 0
  let metadata: Record<string, unknown> | undefined
  let rawSelection: unknown

  if (type === "session.inbox.enqueued") {
    const item = asPlainRecord(ownProp(data, "item"))
    const itemType = item === undefined ? undefined : ownProp(item, "type")
    if (item !== undefined && itemType === "user") {
      const payload = asPlainRecord(ownProp(item, "payload"))
      const itemMetadata = payload === undefined ? undefined : asPlainRecord(ownProp(payload, "metadata"))
      const itemSelection =
        (itemMetadata === undefined ? undefined : ownProp(itemMetadata, "selection") ?? ownProp(itemMetadata, "model")) ??
        (payload === undefined ? undefined : ownProp(payload, "model")) ??
        ownProp(data, "model")
      const rawDelivery = ownProp(item, "delivery") ?? ownProp(data, "delivery")
      const delivery: "queue" | "steer" = rawDelivery === "steer" ? "steer" : "queue"
      if (inboxID !== undefined) {
        recordConfirmedUser(state, sessionID, inboxID)
        const key = detailKey(sessionID, inboxID)
        touchLruMap(
          deliveryMapFor(state),
          key,
          { delivery, revision: bumpDeliveryRevision(state) },
          MAX_INBOX_DETAILS,
        )
        if (itemMetadata !== undefined || itemSelection !== undefined) {
          touchLruMap(
            detailsMapFor(state),
            key,
            {
              ...(itemMetadata === undefined ? {} : { metadata: itemMetadata }),
              ...(itemSelection === undefined ? {} : { rawSelection: itemSelection }),
            },
            MAX_INBOX_DETAILS,
          )
        }
      }
    } else if (inboxID !== undefined) {
      deleteConfirmedUser(state, sessionID, inboxID)
    }
  } else if (ownProp(data, "delivery") === "queue" && inboxID !== undefined) {
    if (state.confirmedUserInbox.get(sessionID)?.has(inboxID) === true) {
      touchLruMap(
        deliveryMapFor(state),
        detailKey(sessionID, inboxID),
        { delivery: "queue", revision: bumpDeliveryRevision(state) },
        MAX_INBOX_DETAILS,
      )
    }
    options?.onInboxSettled?.(sessionID, inboxID)
    return true
  } else if (
    ownProp(data, "delivery") === "steer" &&
    inboxID !== undefined &&
    state.confirmedUserInbox.get(sessionID)?.has(inboxID) === true
  ) {
    shouldPreempt = true
    promotionRevision = bumpDeliveryRevision(state)
    const key = detailKey(sessionID, inboxID)
    touchLruMap(
      deliveryMapFor(state),
      key,
      { delivery: "steer", revision: promotionRevision },
      MAX_INBOX_DETAILS,
    )
    const cached = detailsMapFor(state).get(key)
    metadata = asPlainRecord(ownProp(data, "metadata")) ?? cached?.metadata
    rawSelection =
      (metadata === undefined ? undefined : ownProp(metadata, "selection") ?? ownProp(metadata, "model")) ??
      ownProp(data, "model") ??
      cached?.rawSelection
  }

  if (!shouldPreempt || inboxID === undefined) return true
  const ownership = ownershipRegistry?.activeStateOf(sessionID)
  if (
    ownership !== undefined &&
    (ownership.foreignExecuted.has(sessionID) || ownership.activeTurn?.turnId.startsWith("replay_") === true)
  ) {
    return true
  }
  const initialDriver = findOwningDriver(targets, sessionID, ownershipRegistry)
  const isConsumedByActiveTurn = (candidate?: NativeDelegationDriver): boolean => {
    if (ownershipRegistry?.activeStateOf(sessionID)?.activeTurn?.consumedInputIds?.has(inboxID) === true) return true
    if (candidate?.hasConsumedActiveInput?.(sessionID, inboxID) === true) return true
    for (const target of targets) {
      for (const owner of target.cell.owners()) {
        if (owner.hasConsumedActiveInput?.(sessionID, inboxID) === true) return true
      }
      if (target.driver.hasConsumedActiveInput?.(sessionID, inboxID) === true) return true
    }
    return false
  }
  if (isConsumedByActiveTurn(initialDriver)) {
    options?.onInboxSettled?.(sessionID, inboxID)
    return true
  }
  const initialExpectedTurnId = ownership?.activeTurn?.turnId
  const key = detailKey(sessionID, inboxID)
  const stillPending = (): boolean => {
    if (state.confirmedUserInbox.get(sessionID)?.has(inboxID) !== true) return false
    if (isConsumedByActiveTurn()) return false
    const current = deliveryMapFor(state).get(key)
    return current !== undefined && current.delivery === "steer" && current.revision === promotionRevision
  }
  if (initialDriver === undefined) {
    if (initialExpectedTurnId === undefined && stillPending() && options?.isSessionRunning?.(sessionID) === true) {
      options.onPreAdmissionSteer?.(sessionID, inboxID)
    }
    return true
  }

  void (async () => {
    const tried = new Set<NativeDelegationDriver>()
    let driver: NativeDelegationDriver | undefined = initialDriver
    let expectedTurnId: string | undefined = initialExpectedTurnId
    while (driver !== undefined && !tried.has(driver)) {
      tried.add(driver)
      if (isConsumedByActiveTurn(driver)) {
        options?.onInboxSettled?.(sessionID, inboxID)
        return
      }
      if (!stillPending()) return
      const selection = normalizeSteerSelection(rawSelection, driver.provider)
      const outcome = await serializeChildSteer(driver, {
        childSessionID: sessionID,
        ...(selection === undefined ? {} : { selection }),
        messageID: inboxID,
        ...(metadata === undefined ? {} : { metadata }),
        explicitSteer: true,
        stillPending,
        ...(expectedTurnId === undefined ? {} : { expectedTurnId }),
      })
      if (outcome === "preempted") return
      if (isConsumedByActiveTurn(driver)) {
        options?.onInboxSettled?.(sessionID, inboxID)
        return
      }
      if (!stillPending()) return
      const latestOwnership: SessionOwnershipState | undefined = ownershipRegistry?.activeStateOf(sessionID)
      if (
        latestOwnership !== undefined &&
        (latestOwnership.foreignExecuted.has(sessionID) || latestOwnership.activeTurn?.turnId.startsWith("replay_") === true)
      ) {
        return
      }
      // S6: re-resolve if a new owning driver claimed while the stale idle driver was suspended.
      const nextDriver = findOwningDriver(targets, sessionID, ownershipRegistry)
      if (nextDriver !== undefined && !tried.has(nextDriver)) {
        driver = nextDriver
        expectedTurnId = latestOwnership?.activeTurn?.turnId
        continue
      }
      if (
        (outcome === "idle" || outcome === "skipped") &&
        latestOwnership?.activeTurn === undefined &&
        stillPending() &&
        options?.isSessionRunning?.(sessionID) === true
      ) {
        options.onPreAdmissionSteer?.(sessionID, inboxID)
      }
      return
    }
  })().catch((error: unknown) => {
    onError?.(sessionID, error)
  })
  return true
}
