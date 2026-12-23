import type { InputDisposition } from "../../core/native-binding"
import { hostNoticeText, isForkNoticeRow } from "./synthetic-classify"
import { isDeliverableKind, type ConsumedRoleMarker, type ConsumedRow, type ConsumedStamp, type HistoryRow, type RoleDelivery } from "./wire-text"

export type { InputDisposition }
import { roleInstructionBlock, roleMarkerDigest } from "./stamp"
import {
  bridgeResultBlock,
  foldedDelivery,
  foldedRow,
  pairStampWire,
  pendingRow,
  type BridgeContinuationPort,
  type DeliveryPlan,
  type NativeDeliveryRow,
  type PromptRow,
} from "./pairing"
import { applySeedBudget, resolveSeedCharBudget, type SeedContextBound } from "./seed-budget"

const hasTrailingForeignNotice = (rows: readonly ConsumedRow[], paired: readonly number[]): boolean => {
  let lastDeliverableIndex = -1
  for (let index = 0; index < rows.length; index++) {
    if (isDeliverableKind(rows[index]!.kind) && paired[index] !== -1) lastDeliverableIndex = index
  }
  for (let index = lastDeliverableIndex + 1; index < rows.length; index++) {
    if (rows[index]!.kind === "foreign-notice" && paired[index] !== -1) return true
  }
  return false
}

// Host-context rows project as `kind: "user"` history entries while their stamp
// row is non-deliverable; unpromoted `ses_fsub*` notices project as
// `kind: "foreign-subagent"` with a non-deliverable `"foreign-notice"` stamp
// row. Transcript catch-up scans must exclude both by id so suppressed notices
// never leak into `<native-delivery>.transcript`. Assistant rows stay visible:
// they are non-deliverable inputs but legitimate answer boundaries.
const projectedNonInputIds = (
  stamp: ConsumedStamp,
  history: readonly HistoryRow[],
): ReadonlySet<string> => {
  const nonDeliverable = nonDeliverableIdsOf(stamp)
  return new Set(
    history
      .filter(
        (row) =>
          row.kind === "foreign-subagent" ||
          row.kind === "host-context" ||
          (isDeliverableKind(row.kind) &&
            (nonDeliverable.has(row.id) || hostNoticeText(row.text) || isForkNoticeRow({ id: row.id, text: row.text }))),
      )
      .map((row) => row.id),
  )
}

const nonDeliverableIdsOf = (stamp: ConsumedStamp): ReadonlySet<string> =>
  new Set(stamp.rows.filter((row) => !isDeliverableKind(row.kind)).map((row) => row.id))

const isDeliverableHistoryRow = (
  row: NativeDeliveryRow,
  nonDeliverableIds: ReadonlySet<string>,
): boolean =>
  isDeliverableKind(row.kind) &&
  row.text !== "" &&
  !nonDeliverableIds.has(row.id) &&
  !hostNoticeText(row.text) &&
  !isForkNoticeRow({ id: row.id, text: row.text })

const hasUnansweredHistoryInput = (
  transcript: readonly NativeDeliveryRow[],
  priorCursor: ReadonlySet<string>,
  nonDeliverableIds: ReadonlySet<string>,
): boolean => {
  for (let index = transcript.length - 1; index >= 0; index--) {
    const row = transcript[index]!
    if (row.kind === "assistant" || row.kind === "compaction") return false
    if (isDeliverableHistoryRow(row, nonDeliverableIds) && !priorCursor.has(row.id)) return true
  }
  return false
}

export type TrajectoryDivergence =
  | { readonly kind: "unchecked" }
  | { readonly kind: "unverifiable"; readonly reason: string }
  | {
      readonly kind: "classified"
      readonly catchUp: readonly HistoryRow[]
      readonly catchUpIds: readonly string[]
      readonly rewound: readonly string[]
      readonly latestBarrierId?: string
    }

export const classifyDivergence = (input: {
  readonly stamp: ConsumedStamp
  readonly delivered: readonly string[]
  readonly caughtUp: ReadonlySet<string>
  readonly dispositions?: Readonly<Record<string, InputDisposition>>
}): TrajectoryDivergence => {
  const history = input.stamp.history
  if (history === undefined) return { kind: "unchecked" }
  if (history === "invalid") {
    return { kind: "unverifiable", reason: "the durable transcript could not be verified — trajectory divergence cannot be classified" }
  }
  const positions = new Map<string, number>()
  let lastBarrier = -1
  let latestBarrierId: string | undefined
  history.forEach((row, index) => {
    positions.set(row.id, index)
    if (row.kind === "compaction") {
      lastBarrier = index
      latestBarrierId = row.id
    }
  })
  const present = new Set(history.slice(lastBarrier + 1).map((row) => row.id))
  const excluded = projectedNonInputIds(input.stamp, history)
  const foldExists = lastBarrier !== -1 || input.stamp.folded !== undefined
  const rewound: string[] = []
  const isCancelled = (id: string): boolean => input.dispositions?.[id] === "cancelled"
  if (!foldExists) {
    for (const id of input.delivered) if (!present.has(id) && !isCancelled(id)) rewound.push(id)
    for (const id of input.caughtUp) if (!present.has(id) && !isCancelled(id)) rewound.push(id)
  } else {
    let anchor = -1
    input.delivered.forEach((id, index) => {
      if (anchor === -1 && present.has(id) && !isCancelled(id)) anchor = index
    })
    if (anchor !== -1) {
      for (let index = anchor; index < input.delivered.length; index++) {
        const id = input.delivered[index]!
        if (!present.has(id) && !isCancelled(id)) rewound.push(id)
      }
    }
  }
  const catchUp: HistoryRow[] = []
  const catchUpIds: string[] = []
  const claimed = new Set<string>(input.delivered)
  for (const row of input.stamp.rows) {
    if (!isDeliverableKind(row.kind) || input.caughtUp.has(row.id) || claimed.has(row.id)) continue
    const position = positions.get(row.id)
    if (position === undefined || position < lastBarrier) continue
    let end = position + 1
    let answered = false
    while (end < history.length) {
      const next = history[end]!
      if (excluded.has(next.id)) { end++; continue }
      const kind = next.kind
      if (kind === "compaction") break
      if (kind === "assistant") {
        answered = true
        end++
        continue
      }
      if (isDeliverableKind(kind) && answered) break
      end++
    }
    if (!answered) continue
    for (let index = position; index < end; index++) {
      const caught = history[index]!
      if (excluded.has(caught.id)) continue
      catchUp.push(caught)
      if (isDeliverableKind(caught.kind) && !input.caughtUp.has(caught.id) && !claimed.has(caught.id)) {
        claimed.add(caught.id)
        catchUpIds.push(caught.id)
      }
    }
  }
  return {
    kind: "classified",
    catchUp,
    catchUpIds,
    rewound,
    ...(latestBarrierId === undefined ? {} : { latestBarrierId }),
  }
}

export const planDelivery = (input: {
  readonly stamp: ConsumedStamp
  readonly prompt: readonly PromptRow[]
  readonly delivered: readonly string[]
  readonly dispositions?: Readonly<Record<string, InputDisposition>>
  readonly replayableCancelledInputs?: readonly string[]
  readonly catchUp?: readonly string[]
  readonly roleDelivery?: RoleDelivery
  readonly operator?: { readonly text: string; readonly digest: string }
  readonly operatorDelivery?: { readonly digest: string }
  readonly bridge?: BridgeContinuationPort
  readonly escapeSlashCommands?: boolean
  readonly seedBound?: SeedContextBound
}): DeliveryPlan => {
  const { stamp } = input
  const pairing = pairStampWire(stamp, input.prompt)
  if (!("paired" in pairing)) return pairing
  const role: ConsumedRoleMarker = { agent: stamp.role.agent, system: pairing.baseline, updates: stamp.role.updates }
  const priorCatchUp = input.catchUp ?? []
  const divergence = classifyDivergence({
    stamp,
    delivered: input.delivered,
    caughtUp: new Set(priorCatchUp),
    ...(input.dispositions === undefined ? {} : { dispositions: input.dispositions }),
  })
  if (divergence.kind === "unverifiable") return { kind: "pause", reason: divergence.reason }
  if (divergence.kind === "classified" && divergence.rewound.length > 0) {
    return {
      kind: "pause",
      reason: `the bound trajectory consumed ${divergence.rewound.map((id) => `"${id}"`).join(", ")} but the current host transcript no longer carries it — a rewound turn cannot continue in place`,
    }
  }
  const catchUpRows = divergence.kind === "classified" ? divergence.catchUp : []
  const catchUpIds = divergence.kind === "classified" ? new Set(divergence.catchUpIds) : new Set<string>()
  const seen = new Set<string>([...input.delivered, ...priorCatchUp])
  const folded = foldedDelivery(stamp, seen)
  if (!Array.isArray(folded)) return folded
  const fresh: { readonly row: ConsumedRow; readonly text: string }[] = []
  for (const [index, row] of stamp.rows.entries()) {
    const position = pairing.paired[index]!
    if (position === -1 || !isDeliverableKind(row.kind) || seen.has(row.id) || catchUpIds.has(row.id)) continue
    seen.add(row.id)
    fresh.push({ row, text: input.prompt[position]!.text })
  }
  // ADR-21B: match pre-firstToken replayable cancelled inputs ONLY against live
  // `stamp.rows` after `foldedDelivery` so compacted/folded rows never resurrect.
  const deliveredSet = new Set(input.delivered)
  const replayableSet = new Set(input.replayableCancelledInputs ?? [])
  const replayedPending: { readonly row: ConsumedRow; readonly text: string }[] = []
  const replayedTranscript: NativeDeliveryRow[] = []
  const replayedIds: string[] = []
  const hasNewerFrontier = folded.length > 0 || fresh.some((entry) => entry.text !== "")
  if (replayableSet.size > 0) {
    const matchedReplayable: { readonly row: ConsumedRow; readonly text: string }[] = []
    for (const [index, row] of stamp.rows.entries()) {
      const position = pairing.paired[index]!
      if (
        position === -1 ||
        !isDeliverableKind(row.kind) ||
        !replayableSet.has(row.id) ||
        !deliveredSet.has(row.id) ||
        catchUpIds.has(row.id)
      ) {
        continue
      }
      const rowText = input.prompt[position]!.text
      if (rowText === "") continue
      matchedReplayable.push({ row, text: rowText })
    }
    for (const [matchIndex, entry] of matchedReplayable.entries()) {
      const { row, text: rowText } = entry
      replayedIds.push(row.id)
      const isLastReplayable = matchIndex === matchedReplayable.length - 1
      if (row.kind === "synthetic" || (!hasNewerFrontier && isLastReplayable)) {
        replayedPending.push(entry)
      } else {
        replayedTranscript.push({
          id: row.id,
          kind: row.kind,
          text: `[cancelled before response] ${rowText}`,
        })
      }
    }
  }
  const digest = roleMarkerDigest(role)
  const roleChanged = input.roleDelivery?.digest !== digest
  const block = roleChanged && (role.system !== "" || role.updates.length > 0) ? roleInstructionBlock(role) : undefined
  const operator = input.operator !== undefined && input.operatorDelivery?.digest !== input.operator.digest ? input.operator : undefined
  const transcript: NativeDeliveryRow[] = [...catchUpRows, ...replayedTranscript]
  const pending: NativeDeliveryRow[] = [
    ...folded.map(foldedRow),
    ...replayedPending.map((entry) => pendingRow(entry.row, entry.text)),
    ...fresh.map((entry) => pendingRow(entry.row, entry.text)),
  ]
  const head = [
    ...(block === undefined ? [] : [block]),
    ...(operator === undefined ? [] : [operator.text]),
  ]
  const deliversInputs =
    folded.length > 0 ||
    replayedPending.length > 0 ||
    replayedTranscript.length > 0 ||
    fresh.some((entry) => entry.text !== "") ||
    catchUpRows.some((row) => row.text !== "")
  const continuations = (input.bridge?.results ?? []).filter(
    (carrier) =>
      input.bridge !== undefined && input.bridge.owned(carrier.toolName) && input.bridge.pending(carrier.callId),
  )
  if (!deliversInputs && continuations.length === 0 && hasTrailingForeignNotice(stamp.rows, pairing.paired)) {
    return { kind: "idle", reason: "foreign-subagent-notice" }
  }
  if (head.length === 0 && !deliversInputs && continuations.length === 0) {
    const replayed = fresh.length === 0 && folded.length === 0 && catchUpRows.length === 0 &&
      (stamp.rows.some((row, index) => isDeliverableKind(row.kind) && pairing.paired[index] !== -1) ||
        (stamp.folded ?? []).length > 0)
    return { kind: "idle", reason: replayed ? "duplicate" : "empty-prompt" }
  }
  const excluded = nonDeliverableIdsOf(stamp)
  const latest = fresh.length > 0
    ? fresh[fresh.length - 1]!.row.id
    : replayedPending.length > 0
      ? replayedPending[replayedPending.length - 1]!.row.id
      : [...transcript].reverse().find((row) => isDeliverableHistoryRow(row, excluded))?.id
  const budgeted = applySeedBudget({
    head,
    ...(pairing.goalReminder === undefined ? {} : { goalReminder: pairing.goalReminder }),
    transcript,
    pending,
    ...(latest === undefined ? {} : { latest }),
    tail: continuations.map(bridgeResultBlock),
    omitEmptyTranscript: true,
    ...(input.escapeSlashCommands === undefined ? {} : { escapeSlashCommands: input.escapeSlashCommands }),
    ...(input.seedBound === undefined ? { allowMarkerOmit: true } : {}),
    maxChars: resolveSeedCharBudget(input.seedBound),
  })
  const consumedInputs = [...new Set([
    ...input.delivered,
    ...folded.map((entry) => entry.id),
    ...replayedIds,
    ...fresh.map((entry) => entry.row.id),
  ])]
  return {
    kind: "deliver",
    text: budgeted.text,
    consumedInputs,
    ...(replayedIds.length === 0 ? {} : { replayedInputs: replayedIds }),
    roleDelivery: { agent: role.agent, digest },
    ...(divergence.kind !== "classified" || divergence.catchUpIds.length === 0 ? {} : { catchUpRows: divergence.catchUpIds }),
    ...(divergence.kind !== "classified" || divergence.latestBarrierId === undefined ? {} : { latestBarrierId: divergence.latestBarrierId }),
    ...(pairing.baselineDiverged ? { baselineDiverged: true } : {}),
    ...(input.operator === undefined
      ? (input.operatorDelivery === undefined ? {} : { operatorDelivery: input.operatorDelivery })
      : { operatorDelivery: { digest: input.operator.digest } }),
    ...(continuations.length === 0 ? {} : { bridgeCalls: continuations.map((carrier) => carrier.callId) }),
    ...(budgeted.seedTrimmed === undefined ? {} : { seedTrimmed: budgeted.seedTrimmed }),
  }
}

export const planSeed = (input: {
  readonly stamp: ConsumedStamp
  readonly prompt: readonly PromptRow[]
  readonly priorCursor: readonly string[]
  readonly dispositions?: Readonly<Record<string, InputDisposition>>
  readonly replayableCancelledInputs?: readonly string[]
  readonly requireHistory?: boolean
  readonly operator?: { readonly text: string; readonly digest: string }
  readonly roleDeliveredViaSessionMeta?: boolean
  readonly escapeSlashCommands?: boolean
  readonly seedBound?: SeedContextBound
  readonly reservedTailChars?: number
}): DeliveryPlan => {
  const { stamp } = input
  if (stamp.history === "invalid") {
    return { kind: "pause", reason: "the durable transcript could not be verified — a corrupt, incomplete or unsupported row pauses seeding" }
  }
  const activePriorCursor = input.priorCursor.filter((id) => input.dispositions?.[id] !== "cancelled")
  if (stamp.history !== undefined && stamp.history.length === 0 && activePriorCursor.length > 0) {
    return {
      kind: "pause",
      reason: "the binding's consumed cursor proves delivered inputs but the verified transcript is empty — the durable history did not survive, so a fresh trajectory would fabricate delivery",
    }
  }
  if (stamp.history === undefined && (input.requireHistory === true || activePriorCursor.length > 0)) {
    return {
      kind: "pause",
      reason: activePriorCursor.length > 0
        ? "the binding's consumed cursor proves delivered inputs but this request carries no verified transcript — a metadata-only checkpoint cannot seed a fresh trajectory"
        : "the bound trajectory's rebinding cannot be verified — this request carries no transcript, so a fresh trajectory would fabricate its history",
    }
  }
  const pairing = pairStampWire(stamp, input.prompt)
  if (!("paired" in pairing)) return pairing
  const role: ConsumedRoleMarker = { agent: stamp.role.agent, system: pairing.baseline, updates: stamp.role.updates }
  const history = stamp.history ?? []
  const dropped = new Set<string>()
  const wireById = new Map<string, string>()
  for (const [index, row] of stamp.rows.entries()) {
    const position = pairing.paired[index]!
    if (position === -1) {
      dropped.add(row.id)
      continue
    }
    if (isDeliverableKind(row.kind)) wireById.set(row.id, input.prompt[position]!.text)
  }
  const priorSet = new Set(input.priorCursor)
  const replayableSet = new Set(input.replayableCancelledInputs ?? [])
  const effectivePriorSet = new Set([...priorSet].filter((id) => !replayableSet.has(id)))
  const historyIds = new Set<string>(history.map((row) => row.id))
  const folded = foldedDelivery(stamp, new Set<string>([...priorSet, ...historyIds]))
  if (!Array.isArray(folded)) return folded
  const owed = new Set<string>([...effectivePriorSet, ...historyIds])
  const fresh: { readonly row: ConsumedRow; readonly text: string }[] = []
  for (const [index, row] of stamp.rows.entries()) {
    const position = pairing.paired[index]!
    if (position === -1 || !isDeliverableKind(row.kind) || owed.has(row.id)) continue
    owed.add(row.id)
    fresh.push({ row, text: input.prompt[position]!.text })
  }
  const replayedIds = replayableSet.size === 0
    ? []
    : stamp.rows
        .filter((row, index) => pairing.paired[index] !== -1 && isDeliverableKind(row.kind) && replayableSet.has(row.id) && priorSet.has(row.id))
        .map((row) => row.id)
  const digest = roleMarkerDigest(role)
  const block = !input.roleDeliveredViaSessionMeta && (role.system !== "" || role.updates.length > 0)
    ? roleInstructionBlock(role)
    : undefined
  const transcript: NativeDeliveryRow[] = history.flatMap((row) =>
    dropped.has(row.id) ? [] : [{ id: row.id, kind: row.kind, text: wireById.get(row.id) ?? row.text }],
  )
  const pending: NativeDeliveryRow[] = [...folded.map(foldedRow), ...fresh.map((entry) => pendingRow(entry.row, entry.text))]
  const head = [
    ...(block === undefined ? [] : [block]),
    ...(input.operator === undefined ? [] : [input.operator.text]),
  ]
  const excluded = nonDeliverableIdsOf(stamp)
  const hasPendingInputs = folded.length > 0 || fresh.some((entry) => entry.text !== "")
  if (
    !hasPendingInputs &&
    !hasUnansweredHistoryInput(transcript, effectivePriorSet, excluded) &&
    hasTrailingForeignNotice(stamp.rows, pairing.paired)
  ) {
    return { kind: "idle", reason: "foreign-subagent-notice" }
  }
  const deliversInputs =
    hasPendingInputs ||
    transcript.some((row) => isDeliverableHistoryRow(row, excluded) && !effectivePriorSet.has(row.id))
  if (head.length === 0 && !deliversInputs) {
    return { kind: "idle", reason: "empty-prompt" }
  }
  const latest = fresh.length > 0
    ? fresh[fresh.length - 1]!.row.id
    : [...transcript].reverse().find((row) => isDeliverableHistoryRow(row, excluded))?.id
  const consumedInputs = [...input.priorCursor]
  const landed = new Set(consumedInputs)
  for (const id of [...folded.map((entry) => entry.id), ...history.filter((row) => !dropped.has(row.id)).map((row) => row.id), ...fresh.map((entry) => entry.row.id)]) {
    if (landed.has(id)) continue
    landed.add(id)
    consumedInputs.push(id)
  }
  const budgeted = applySeedBudget({
    head,
    ...(pairing.goalReminder === undefined ? {} : { goalReminder: pairing.goalReminder }),
    transcript,
    pending,
    ...(latest === undefined ? {} : { latest }),
    ...(input.escapeSlashCommands === undefined ? {} : { escapeSlashCommands: input.escapeSlashCommands }),
    ...(input.seedBound === undefined ? { allowMarkerOmit: true } : {}),
    maxChars: Math.max(0, resolveSeedCharBudget(input.seedBound) - (input.reservedTailChars ?? 0)),
  })
  return {
    kind: "deliver",
    text: budgeted.text,
    consumedInputs,
    ...(replayedIds.length === 0 ? {} : { replayedInputs: replayedIds }),
    roleDelivery: { agent: role.agent, digest },
    ...(pairing.baselineDiverged ? { baselineDiverged: true } : {}),
    ...(input.operator === undefined ? {} : { operatorDelivery: Object.freeze({ digest: input.operator.digest }) }),
    ...(budgeted.seedTrimmed === undefined ? {} : { seedTrimmed: budgeted.seedTrimmed }),
  }
}
