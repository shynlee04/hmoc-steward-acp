import { normalizeSteerSelection, serializeChildSteer, type SessionOwnershipRegistry } from "../opencode/provider-adapter"
import type { NativeDelegationDriver } from "../opencode/provider-adapter"
import type { HarnessProfile } from "../harness-profile"
import type { ProviderDispatchCell } from "./dispatch-cell"

export interface InboxSteerTarget {
  readonly profile: Pick<HarnessProfile, "provider" | "sentinelModel"> & { readonly id?: string }
  readonly cell: ProviderDispatchCell
  readonly driver: NativeDelegationDriver
}

export interface InboxSteerState {
  readonly confirmedUserInbox: Map<string, Set<string>>
  readonly inboxSequences: Map<string, number>
}

export const createInboxSteerState = (): InboxSteerState => ({
  confirmedUserInbox: new Map(),
  inboxSequences: new Map(),
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0

const recordConfirmedUser = (state: InboxSteerState, sessionID: string, inboxID: string): void => {
  let set = state.confirmedUserInbox.get(sessionID)
  if (set === undefined) {
    set = new Set()
    state.confirmedUserInbox.set(sessionID, set)
  }
  set.add(inboxID)
}

const isReplayOrDuplicate = (state: InboxSteerState, event: Record<string, unknown>, sessionID: string): boolean => {
  if (event["replay"] === true) return true
  const meta = asRecord(event["metadata"])
  if (meta?.["replay"] === true) return true
  const durable = asRecord(event["durable"])
  const seq = durable?.["seq"]
  if (typeof seq === "number" && Number.isSafeInteger(seq)) {
    if (seq <= (state.inboxSequences.get(sessionID) ?? -1)) return true
    state.inboxSequences.set(sessionID, seq)
  }
  return false
}

const findOwningDriver = (
  targets: readonly InboxSteerTarget[],
  sessionID: string,
  ownershipRegistry?: SessionOwnershipRegistry,
): NativeDelegationDriver | undefined => {
  const ownership = ownershipRegistry?.activeStateOf(sessionID)
  if (ownership !== undefined) {
    if (ownership.foregroundSubagents.size > 0 || ownership.foreignExecuted.size > 0) return undefined
  }
  const activeHarness = ownership?.activeTurn?.harness
  for (const target of targets) {
    if (activeHarness !== undefined && target.profile.id !== undefined && target.profile.id !== activeHarness) {
      continue
    }
    for (const owner of target.cell.owners()) {
      if (owner.ownsChild(sessionID)) return owner
    }
    if (target.driver.ownsChild(sessionID)) return target.driver
  }
  return undefined
}

interface CachedInboxSteerDetails {
  readonly metadata?: Record<string, unknown>
  readonly rawSelection?: unknown
}

const inboxDetailsCache = new WeakMap<InboxSteerState, Map<string, CachedInboxSteerDetails>>()

const detailsMapFor = (state: InboxSteerState): Map<string, CachedInboxSteerDetails> => {
  let map = inboxDetailsCache.get(state)
  if (map === undefined) {
    map = new Map()
    inboxDetailsCache.set(state, map)
  }
  return map
}

const detailKey = (sessionID: string, inboxID: string): string => `${sessionID}\0${inboxID}`

export const clearInboxSteerSession = (state: InboxSteerState, sessionID: string): void => {
  state.confirmedUserInbox.delete(sessionID)
  state.inboxSequences.delete(sessionID)
  const details = inboxDetailsCache.get(state)
  if (details !== undefined) {
    const prefix = `${sessionID}\0`
    for (const key of [...details.keys()]) {
      if (key.startsWith(prefix)) details.delete(key)
    }
  }
}

export const handleInboxSteerEvent = (
  rawEvent: unknown,
  targets: readonly InboxSteerTarget[],
  state: InboxSteerState,
  onError?: (sessionID: string, error: unknown) => void,
  ownershipRegistry?: SessionOwnershipRegistry,
): boolean => {
  const event = asRecord(rawEvent)
  const type = typeof event?.["type"] === "string" ? event["type"] : undefined
  if (type === undefined) return false
  const data = asRecord(event?.["data"])
  if (data === undefined) return false
  const sessionID = nonEmptyString(data["sessionID"]) ? data["sessionID"] : undefined
  if (sessionID === undefined) return false

  if (type === "session.inbox.delivered" || type === "session.inbox.cancelled") {
    const inboxID = nonEmptyString(data["inboxID"]) ? data["inboxID"] : undefined
    if (inboxID !== undefined) {
      state.confirmedUserInbox.get(sessionID)?.delete(inboxID)
      inboxDetailsCache.get(state)?.delete(detailKey(sessionID, inboxID))
    }
    return true
  }

  if (type !== "session.inbox.enqueued" && type !== "session.inbox.delivery.changed") {
    return false
  }

  if (event === undefined) return false
  if (isReplayOrDuplicate(state, event, sessionID)) return true

  const inboxID = nonEmptyString(data["inboxID"]) ? data["inboxID"] : undefined
  let shouldPreempt = false
  let metadata: Record<string, unknown> | undefined
  let rawSelection: unknown

  if (type === "session.inbox.enqueued") {
    const item = asRecord(data["item"])
    const itemType = item?.["type"]
    const delivery = item?.["delivery"]
    if (item !== undefined && itemType === "user") {
      const payload = asRecord(item["payload"])
      const itemMetadata = asRecord(payload?.["metadata"])
      const itemSelection =
        itemMetadata?.["selection"] ??
        itemMetadata?.["model"] ??
        payload?.["model"] ??
        data["model"]
      if (inboxID !== undefined) {
        recordConfirmedUser(state, sessionID, inboxID)
        if (itemMetadata !== undefined || itemSelection !== undefined) {
          detailsMapFor(state).set(detailKey(sessionID, inboxID), {
            ...(itemMetadata === undefined ? {} : { metadata: itemMetadata }),
            ...(itemSelection === undefined ? {} : { rawSelection: itemSelection }),
          })
        }
      }
      if (delivery === "steer") {
        shouldPreempt = true
        metadata = itemMetadata
        rawSelection = itemSelection
      }
    } else if (inboxID !== undefined) {
      state.confirmedUserInbox.get(sessionID)?.delete(inboxID)
      inboxDetailsCache.get(state)?.delete(detailKey(sessionID, inboxID))
    }
  } else if (data["delivery"] === "steer" && inboxID !== undefined && state.confirmedUserInbox.get(sessionID)?.has(inboxID) === true) {
    shouldPreempt = true
    const cached = inboxDetailsCache.get(state)?.get(detailKey(sessionID, inboxID))
    metadata = asRecord(data["metadata"]) ?? cached?.metadata
    rawSelection = metadata?.["selection"] ?? metadata?.["model"] ?? data["model"] ?? cached?.rawSelection
  }

  if (!shouldPreempt) return true
  const driver = findOwningDriver(targets, sessionID, ownershipRegistry)
  if (driver === undefined) return true

  const selection = normalizeSteerSelection(rawSelection, driver.provider)
  void serializeChildSteer(driver, {
    childSessionID: sessionID,
    ...(selection === undefined ? {} : { selection }),
    ...(inboxID === undefined ? {} : { messageID: inboxID }),
    ...(metadata === undefined ? {} : { metadata }),
  }).catch((error: unknown) => {
    onError?.(sessionID, error)
  })
  return true
}
