import {
  parseDurableSeq,
  transitionInterruptSequence,
  type DurableSeqParse,
  type InterruptSequenceDecision,
  type InterruptSequenceKind,
} from "../core/interrupt-sequencer"
import { asPlainRecord } from "../protocol/plain-record"

export const MAX_TRACKED_SESSIONS = 1024
export const MAX_TRACKED_INBOX_PER_SESSION = 128

export const ownProp = (record: Readonly<Record<string, unknown>>, key: string): unknown =>
  Object.hasOwn(record, key) ? record[key] : undefined

export const providerIDOfRow = (row: Readonly<Record<string, unknown>> | undefined): string | undefined => {
  const model = row === undefined ? undefined : asPlainRecord(ownProp(row, "model"))
  const providerID = model === undefined ? undefined : ownProp(model, "providerID")
  return typeof providerID === "string" && providerID.length > 0 ? providerID : undefined
}

export const isReplayedHostEvent = (event: unknown): boolean => {
  const rec = asPlainRecord(event)
  if (rec === undefined) return false
  if (ownProp(rec, "replay") === true) return true
  const meta = asPlainRecord(ownProp(rec, "metadata"))
  return meta !== undefined && ownProp(meta, "replay") === true
}

export const isTrackedLifecycleOrInboxEvent = (event: unknown): boolean => {
  const rec = asPlainRecord(event)
  if (rec === undefined || isReplayedHostEvent(rec)) return false
  const type = ownProp(rec, "type")
  if (typeof type !== "string") return false
  return (
    type.startsWith("session.execution.") ||
    type === "session.step.started" ||
    type === "session.model.selected" ||
    type === "session.deleted" ||
    type === "session.forked" ||
    type.startsWith("session.inbox.")
  )
}

export const executionSequenceKindOf = (eventType: string): InterruptSequenceKind | undefined => {
  if (eventType === "session.execution.started") return "start"
  if (eventType === "session.execution.interrupted") return "interrupt"
  if (
    eventType === "session.execution.succeeded" ||
    eventType === "session.execution.failed" ||
    eventType === "session.execution.cancelled" ||
    eventType === "session.execution.deleted"
  ) {
    return "terminal"
  }
  if (eventType === "session.step.started") return "step"
  return undefined
}

const touchLruSet = (set: Set<string>, key: string, max = MAX_TRACKED_SESSIONS): void => {
  if (set.has(key)) set.delete(key)
  else if (set.size >= max) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(key)
}

export const touchLruMap = <V>(map: Map<string, V>, key: string, value: V, max = MAX_TRACKED_SESSIONS): void => {
  if (map.has(key)) map.delete(key)
  else if (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export interface StewardExecutionTrackerState {
  readonly runningStewardExecutions: Set<string>
  readonly knownStewardSessions: Set<string>
  readonly durableHighWater: Map<string, number>
  readonly startedSequences: Map<string, number>
  readonly terminalSequences: Map<string, number>
  readonly interruptedSequences: Map<string, number>
  readonly pendingStartTokens: Map<string, number>
  readonly pendingPreAdmissionSteers: Map<string, Set<string>>
  nextStartToken: number
}

const createFreshState = (): StewardExecutionTrackerState => ({
  runningStewardExecutions: new Set(),
  knownStewardSessions: new Set(),
  durableHighWater: new Map(),
  startedSequences: new Map(),
  terminalSequences: new Map(),
  interruptedSequences: new Map(),
  pendingStartTokens: new Map(),
  pendingPreAdmissionSteers: new Map(),
  nextStartToken: 0,
})

const isPendingSteerMap = (value: unknown): value is Map<string, Set<string>> => {
  if (!(value instanceof Map)) return false
  for (const [key, entry] of value.entries()) {
    if (typeof key !== "string" || !(entry instanceof Set)) return false
    for (const item of entry) {
      if (typeof item !== "string") return false
    }
  }
  return true
}

const isTrackerState = (value: unknown): value is StewardExecutionTrackerState => {
  const rec = asPlainRecord(value)
  return (
    rec !== undefined &&
    ownProp(rec, "runningStewardExecutions") instanceof Set &&
    ownProp(rec, "knownStewardSessions") instanceof Set &&
    ownProp(rec, "durableHighWater") instanceof Map &&
    ownProp(rec, "startedSequences") instanceof Map &&
    ownProp(rec, "terminalSequences") instanceof Map &&
    ownProp(rec, "interruptedSequences") instanceof Map &&
    ownProp(rec, "pendingStartTokens") instanceof Map &&
    isPendingSteerMap(ownProp(rec, "pendingPreAdmissionSteers")) &&
    typeof ownProp(rec, "nextStartToken") === "number"
  )
}

declare global {
  var __hmocStewardExecutionTrackersV1: Map<string, StewardExecutionTrackerState> | undefined
}

const upgradePendingSteerMapInPlace = (raw: unknown): Map<string, Set<string>> | undefined => {
  if (!(raw instanceof Map)) return undefined
  for (const [key, value] of [...raw.entries()]) {
    if (typeof key !== "string") {
      raw.delete(key)
      continue
    }
    if (typeof value === "string") {
      if (value.length > 0) raw.set(key, new Set([value]))
      else raw.delete(key)
      continue
    }
    if (value instanceof Set) {
      for (const item of [...value]) {
        if (typeof item !== "string" || item.length === 0) value.delete(item)
      }
      if (value.size === 0) raw.delete(key)
      continue
    }
    raw.delete(key)
  }
  return raw
}

const seedHighWaterFromLegacyMaps = (existing: object): Map<string, number> => {
  const seeded = new Map<string, number>()
  for (const field of ["startedSequences", "terminalSequences", "interruptedSequences"] as const) {
    const raw: unknown = Reflect.get(existing, field)
    if (!(raw instanceof Map)) continue
    for (const [key, value] of raw.entries()) {
      if (typeof key !== "string" || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) continue
      const current = seeded.get(key)
      if (current === undefined || value > current) seeded.set(key, value)
    }
  }
  return seeded
}

export const stewardExecutionTrackerFor = (locationKey: string): StewardExecutionTrackerState => {
  const trackers = (globalThis.__hmocStewardExecutionTrackersV1 ??= new Map())
  const existing: unknown = trackers.get(locationKey)
  if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
    if (!(Reflect.get(existing, "runningStewardExecutions") instanceof Set)) {
      Reflect.set(existing, "runningStewardExecutions", new Set<string>())
    }
    if (!(Reflect.get(existing, "knownStewardSessions") instanceof Set)) {
      Reflect.set(existing, "knownStewardSessions", new Set<string>())
    }
    if (!(Reflect.get(existing, "startedSequences") instanceof Map)) {
      Reflect.set(existing, "startedSequences", new Map<string, number>())
    }
    if (!(Reflect.get(existing, "terminalSequences") instanceof Map)) {
      Reflect.set(existing, "terminalSequences", new Map<string, number>())
    }
    if (!(Reflect.get(existing, "interruptedSequences") instanceof Map)) {
      Reflect.set(existing, "interruptedSequences", new Map<string, number>())
    }
    if (!(Reflect.get(existing, "durableHighWater") instanceof Map)) {
      Reflect.set(existing, "durableHighWater", seedHighWaterFromLegacyMaps(existing))
    }
    if (!(Reflect.get(existing, "pendingStartTokens") instanceof Map)) {
      Reflect.set(existing, "pendingStartTokens", new Map<string, number>())
    }
    if (upgradePendingSteerMapInPlace(Reflect.get(existing, "pendingPreAdmissionSteers")) === undefined) {
      Reflect.set(existing, "pendingPreAdmissionSteers", new Map<string, Set<string>>())
    }
    const rawToken: unknown = Reflect.get(existing, "nextStartToken")
    if (typeof rawToken !== "number" || !Number.isSafeInteger(rawToken) || rawToken < 0) {
      Reflect.set(existing, "nextStartToken", 0)
    }
    if (isTrackerState(existing)) return existing
  }
  const created = createFreshState()
  trackers.set(locationKey, created)
  return created
}

export const evaluateDurableExecutionSequence = (
  state: StewardExecutionTrackerState,
  sessionID: string,
  eventKind: InterruptSequenceKind,
  parsedSeq: DurableSeqParse,
  replayed: boolean,
): InterruptSequenceDecision => {
  const decision = transitionInterruptSequence(state.durableHighWater.get(sessionID), {
    eventKind,
    parsedSeq,
    replayed,
  })
  if (decision.kind === "accept" && decision.advanced && decision.highWater !== undefined) {
    touchLruMap(state.durableHighWater, sessionID, decision.highWater)
    if (eventKind === "start") touchLruMap(state.startedSequences, sessionID, decision.highWater)
    else if (eventKind === "interrupt") {
      touchLruMap(state.terminalSequences, sessionID, decision.highWater)
      touchLruMap(state.interruptedSequences, sessionID, decision.highWater)
    } else if (eventKind === "terminal") {
      touchLruMap(state.terminalSequences, sessionID, decision.highWater)
    }
  }
  return decision
}

const seqToParsed = (seq: number | undefined): DurableSeqParse =>
  seq === undefined
    ? { kind: "absent" }
    : typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0
      ? { kind: "valid", seq }
      : { kind: "invalid" }

export const createStewardExecutionTracker = (
  stewardProviders: ReadonlySet<string>,
  sharedState?: StewardExecutionTrackerState,
) => {
  const state = sharedState ?? createFreshState()
  const {
    runningStewardExecutions,
    knownStewardSessions,
    durableHighWater,
    startedSequences,
    terminalSequences,
    interruptedSequences,
    pendingStartTokens,
    pendingPreAdmissionSteers,
  } = state
  const noteKnownProvider = (sessionID: string, providerID: string | undefined): void => {
    if (providerID === undefined) return
    if (stewardProviders.has(providerID)) touchLruSet(knownStewardSessions, sessionID)
    else knownStewardSessions.delete(sessionID)
  }
  const onModelOrStep = (
    sessionID: string,
    providerID: string | undefined,
    isReplayed: boolean,
    markRunning: boolean,
  ): "steward" | "native" | undefined => {
    if (isReplayed || providerID === undefined) return undefined
    noteKnownProvider(sessionID, providerID)
    if (stewardProviders.has(providerID)) {
      if (markRunning) touchLruSet(runningStewardExecutions, sessionID)
      return "steward"
    }
    runningStewardExecutions.delete(sessionID)
    pendingPreAdmissionSteers.delete(sessionID)
    return "native"
  }
  const applyExecutionStarted = (sessionID: string, syncStewardOwned: boolean): number => {
    const token = ++state.nextStartToken
    touchLruMap(pendingStartTokens, sessionID, token)
    if (syncStewardOwned || knownStewardSessions.has(sessionID)) {
      touchLruSet(runningStewardExecutions, sessionID)
    }
    return token
  }
  const applyExecutionTerminal = (sessionID: string): void => {
    pendingStartTokens.delete(sessionID)
    runningStewardExecutions.delete(sessionID)
    pendingPreAdmissionSteers.delete(sessionID)
  }
  return {
    isRunning: (sessionID: string): boolean => runningStewardExecutions.has(sessionID),
    runningSessionIDs: (): readonly string[] => [...runningStewardExecutions],
    clearRunning(sessionID: string): void {
      runningStewardExecutions.delete(sessionID)
      pendingStartTokens.delete(sessionID)
      pendingPreAdmissionSteers.delete(sessionID)
    },
    noteKnownProvider,
    evaluateEventSequence(
      sessionID: string,
      eventKind: InterruptSequenceKind,
      parsedSeq: DurableSeqParse,
      isReplayed: boolean,
    ): InterruptSequenceDecision {
      return evaluateDurableExecutionSequence(state, sessionID, eventKind, parsedSeq, isReplayed)
    },
    applyExecutionStarted,
    applyExecutionTerminal,
    onSessionDeleted(sessionID: string): void {
      runningStewardExecutions.delete(sessionID)
      knownStewardSessions.delete(sessionID)
      pendingStartTokens.delete(sessionID)
      durableHighWater.delete(sessionID)
      startedSequences.delete(sessionID)
      terminalSequences.delete(sessionID)
      interruptedSequences.delete(sessionID)
      pendingPreAdmissionSteers.delete(sessionID)
    },
    onExecutionStarted(
      sessionID: string,
      seq: number | undefined,
      isReplayed: boolean,
      syncStewardOwned: boolean,
    ): number | undefined {
      const decision = evaluateDurableExecutionSequence(state, sessionID, "start", seqToParsed(seq), isReplayed)
      if (decision.kind === "drop") return undefined
      return applyExecutionStarted(sessionID, syncStewardOwned)
    },
    reconcileExecutionStartedRow(
      sessionID: string,
      startToken: number,
      row: Readonly<Record<string, unknown>> | undefined,
      hasActiveOwnership: boolean,
    ): boolean {
      if (pendingStartTokens.get(sessionID) !== startToken) return false
      pendingStartTokens.delete(sessionID)
      const providerID = providerIDOfRow(row)
      if (providerID !== undefined) {
        noteKnownProvider(sessionID, providerID)
        if (stewardProviders.has(providerID)) {
          touchLruSet(runningStewardExecutions, sessionID)
        } else {
          runningStewardExecutions.delete(sessionID)
          pendingPreAdmissionSteers.delete(sessionID)
        }
      } else if (!hasActiveOwnership) {
        runningStewardExecutions.delete(sessionID)
      }
      return true
    },
    clearPendingStart(sessionID: string, startToken: number): void {
      if (pendingStartTokens.get(sessionID) === startToken) pendingStartTokens.delete(sessionID)
    },
    onExecutionTerminal(
      sessionID: string,
      seq: number | undefined,
      isReplayed: boolean,
      kind: "terminal" | "interrupt" = "terminal",
    ): boolean {
      const decision = evaluateDurableExecutionSequence(state, sessionID, kind, seqToParsed(seq), isReplayed)
      if (decision.kind === "drop") return false
      applyExecutionTerminal(sessionID)
      return true
    },
    onModelSelected: (sessionID: string, providerID: string | undefined, isReplayed: boolean) =>
      onModelOrStep(sessionID, providerID, isReplayed, false),
    onStepStarted(
      sessionID: string,
      providerID: string | undefined,
      isReplayed: boolean,
      seq?: number,
    ): "steward" | "native" | undefined {
      const decision = evaluateDurableExecutionSequence(state, sessionID, "step", seqToParsed(seq), isReplayed)
      if (decision.kind === "drop") return undefined
      return onModelOrStep(sessionID, providerID, isReplayed, true)
    },
    recordPreAdmissionSteer(sessionID: string, inboxID: string): void {
      let set = pendingPreAdmissionSteers.get(sessionID)
      if (set !== undefined) {
        pendingPreAdmissionSteers.delete(sessionID)
      } else {
        if (pendingPreAdmissionSteers.size >= MAX_TRACKED_SESSIONS) {
          const oldest = pendingPreAdmissionSteers.keys().next().value
          if (oldest !== undefined) pendingPreAdmissionSteers.delete(oldest)
        }
        set = new Set()
      }
      pendingPreAdmissionSteers.set(sessionID, set)
      touchLruSet(set, inboxID, MAX_TRACKED_INBOX_PER_SESSION)
    },
    clearPreAdmissionSteer(sessionID: string, inboxID?: string): void {
      if (inboxID === undefined) {
        pendingPreAdmissionSteers.delete(sessionID)
        return
      }
      const set = pendingPreAdmissionSteers.get(sessionID)
      if (set === undefined) return
      set.delete(inboxID)
      if (set.size === 0) pendingPreAdmissionSteers.delete(sessionID)
    },
    consumePendingSteer(sessionID: string, deliveredRowIds: ReadonlySet<string>): boolean {
      const set = pendingPreAdmissionSteers.get(sessionID)
      if (set === undefined || set.size === 0) {
        pendingPreAdmissionSteers.delete(sessionID)
        return false
      }
      for (const id of deliveredRowIds) set.delete(id)
      pendingPreAdmissionSteers.delete(sessionID)
      return set.size > 0
    },
  }
}
