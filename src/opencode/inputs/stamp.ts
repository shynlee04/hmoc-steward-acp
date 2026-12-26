import { createHash } from "node:crypto"
import type { SettingsFacet } from "../../continuation-provenance"
import {
  asRecord,
  isFoldableKind,
  isGoalReminder,
  isUnknownArray,
  parsePendingInputs,
  type ConsumedRoleMarker,
  type ConsumedRow,
  type ConsumedStamp,
  type ConsumedStampEvidence,
  type FoldedInput,
  type HistoryRow,
  type UnmodeledMedia,
  type WireSystemProjection,
} from "./wire-text"

export const consumedStamp = (input: {
  readonly rows: readonly ConsumedRow[]
  readonly system?: readonly WireSystemProjection[]
  readonly goalReminder?: string
  readonly goalReminderSlot?: 0 | 1
  readonly evidence?: ConsumedStampEvidence
  readonly role: ConsumedRoleMarker
  readonly folded?: readonly FoldedInput[] | "invalid"
  readonly history?: readonly HistoryRow[] | "invalid"
  readonly preserveCodeMode?: boolean
  readonly erroredToolCallIds?: readonly string[]
}): ConsumedStamp => ({
  v: 1,
  rows: input.rows,
  system: input.system ?? [],
  ...(input.goalReminder === undefined ? {} : {
    goalReminder: input.goalReminder,
    ...(input.goalReminderSlot === undefined ? {} : { goalReminderSlot: input.goalReminderSlot }),
  }),
  ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
  role: input.role,
  ...(input.folded === undefined ? {} : { folded: input.folded }),
  ...(input.history === undefined ? {} : { history: input.history }),
  ...(typeof input.preserveCodeMode === "boolean" ? { preserveCodeMode: input.preserveCodeMode } : {}),
  ...(input.erroredToolCallIds !== undefined && input.erroredToolCallIds.length > 0
    ? { erroredToolCallIds: [...input.erroredToolCallIds] }
    : {}),
})

export type ConsumedStampRead =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "ok"; readonly stamp: ConsumedStamp }

export const readConsumedStamp = (raw: unknown): ConsumedStampRead => {
  if (raw === undefined || raw === null) return { kind: "absent" }
  const record = asRecord(raw)
  if (record === undefined || record.v !== 1 || !isUnknownArray(record.rows)) return { kind: "invalid" }
  const rows: ConsumedRow[] = []
  for (const item of record.rows) {
    const row = asRecord(item)
    const kind = row?.kind
    if (row === undefined || typeof row.id !== "string" || row.id === "" || typeof row.text !== "string") return { kind: "invalid" }
    if (!isFoldableKind(kind) && kind !== "skill" && kind !== "foreign-notice" && kind !== "other" && kind !== "unknown") {
      return { kind: "invalid" }
    }
    const rowName = row.name
    if (rowName !== undefined && (kind !== "skill" || typeof rowName !== "string")) return { kind: "invalid" }
    const rowWire = row.wire
    if (rowWire !== undefined && typeof rowWire !== "string") return { kind: "invalid" }
    const rowWireRole = row.wireRole
    if (rowWireRole !== undefined && (kind !== "other" || (rowWireRole !== "user" && rowWireRole !== "non-user"))) {
      return { kind: "invalid" }
    }
    let unmodeledMedia: readonly UnmodeledMedia[] | undefined
    if (row.unmodeledMedia !== undefined) {
      if (!isUnknownArray(row.unmodeledMedia)) return { kind: "invalid" }
      const parts: UnmodeledMedia[] = []
      for (const mediaItem of row.unmodeledMedia) {
        const entry = asRecord(mediaItem)
        if (entry === undefined) return { kind: "invalid" }
        const mediaType = entry.mediaType
        if (mediaType !== undefined && typeof mediaType !== "string") return { kind: "invalid" }
        const filename = entry.filename
        if (filename !== undefined && typeof filename !== "string") return { kind: "invalid" }
        parts.push({
          ...(mediaType === undefined ? {} : { mediaType }),
          ...(filename === undefined ? {} : { filename }),
        })
      }
      unmodeledMedia = parts
    }
    rows.push({
      id: row.id,
      kind,
      text: row.text,
      ...(rowWire === undefined ? {} : { wire: rowWire }),
      ...(kind === "other" && (rowWireRole === "user" || rowWireRole === "non-user") ? { wireRole: rowWireRole } : {}),
      ...(unmodeledMedia === undefined ? {} : { unmodeledMedia }),
      ...(kind === "skill" && typeof rowName === "string" ? { name: rowName } : {}),
    })
  }
  const system: WireSystemProjection[] = []
  if (record.system !== undefined) {
    if (!isUnknownArray(record.system)) return { kind: "invalid" }
    for (const item of record.system) {
      const entry = asRecord(item)
      if (entry === undefined || typeof entry.text !== "string") return { kind: "invalid" }
      system.push({ text: entry.text })
    }
  }
  const goalReminder = record.goalReminder
  if (goalReminder !== undefined && (typeof goalReminder !== "string" || !isGoalReminder(goalReminder))) return { kind: "invalid" }
  const goalReminderSlot = record.goalReminderSlot
  if (goalReminderSlot !== undefined && (goalReminder === undefined || (goalReminderSlot !== 0 && goalReminderSlot !== 1))) {
    return { kind: "invalid" }
  }
  const evidence = record.evidence
  if (evidence !== undefined && evidence !== "verified" && evidence !== "unverified") return { kind: "invalid" }
  let folded: readonly FoldedInput[] | undefined
  if (record.folded !== undefined) {
    if (record.folded === "invalid") return { kind: "invalid" }
    folded = parsePendingInputs(record.folded)
    if (folded === undefined) return { kind: "invalid" }
  }
  const role = asRecord(record.role)
  if (role === undefined || typeof role.agent !== "string" || typeof role.system !== "string") return { kind: "invalid" }
  const updates: string[] = []
  if (role.updates !== undefined) {
    if (!isUnknownArray(role.updates)) return { kind: "invalid" }
    for (const item of role.updates) {
      if (typeof item !== "string") return { kind: "invalid" }
      updates.push(item)
    }
  }
  let history: readonly HistoryRow[] | "invalid" | undefined
  if (record.history !== undefined) {
    if (record.history === "invalid") history = "invalid"
    else if (!isUnknownArray(record.history)) return { kind: "invalid" }
    else {
      const projected: HistoryRow[] = []
      for (const item of record.history) {
        const entry = asRecord(item)
        if (
          entry === undefined || typeof entry.id !== "string" || entry.id === "" ||
          (entry.kind !== "user" && entry.kind !== "goal" && entry.kind !== "assistant" && entry.kind !== "compaction" &&
            entry.kind !== "skill" && entry.kind !== "shell" && entry.kind !== "foreign-subagent" &&
            entry.kind !== "host-context") ||
          typeof entry.text !== "string"
        ) return { kind: "invalid" }
        projected.push({ id: entry.id, kind: entry.kind, text: entry.text })
      }
      history = projected
    }
  }
  const preserveCodeMode = record.preserveCodeMode
  if (preserveCodeMode !== undefined && typeof preserveCodeMode !== "boolean") return { kind: "invalid" }
  let erroredToolCallIds: readonly string[] | undefined
  if (record.erroredToolCallIds !== undefined) {
    if (!isUnknownArray(record.erroredToolCallIds)) return { kind: "invalid" }
    const ids: string[] = []
    for (const item of record.erroredToolCallIds) {
      if (typeof item !== "string" || item.length === 0) return { kind: "invalid" }
      ids.push(item)
    }
    if (ids.length > 0) erroredToolCallIds = ids
  }
  return {
    kind: "ok",
    stamp: {
      v: 1,
      rows,
      system,
      ...(goalReminder === undefined ? {} : {
        goalReminder,
        ...(goalReminderSlot === 0 || goalReminderSlot === 1 ? { goalReminderSlot } : {}),
      }),
      ...(evidence === undefined ? {} : { evidence }),
      role: { agent: role.agent, system: role.system, updates },
      ...(folded === undefined ? {} : { folded }),
      ...(history === undefined ? {} : { history }),
      ...(typeof preserveCodeMode === "boolean" ? { preserveCodeMode } : {}),
      ...(erroredToolCallIds === undefined ? {} : { erroredToolCallIds }),
    },
  }
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

export const roleMarkerDigest = (role: ConsumedRoleMarker): string =>
  sha256(JSON.stringify({ agent: role.agent, system: role.system, updates: role.updates }))

export const roleInstructionBlock = (role: ConsumedRoleMarker): string => {
  const head = `[native role instructions — agent "${role.agent}"]\n${role.system}`
  return role.updates.length === 0 ? head : `${head}\n[native chronological instruction updates]\n${role.updates.join("\n")}`
}

export const consumedClaimDigest = (prompt: unknown, stamp: unknown): string =>
  sha256(JSON.stringify({ prompt, consumed: stamp ?? null }))

export type ResumeResolution =
  | { readonly pause: string; readonly choice: "accept-live" | "restore" | "abort" }
  | { readonly pause: string; readonly choice: "choose-other"; readonly facet: SettingsFacet; readonly value: string }

export type ResumeControl =
  | { readonly kind: "resolution"; readonly resolution: ResumeResolution }
  | { readonly kind: "invalid" }

const RESUME_WRAPPER = /^<native-resume>([\s\S]*)<\/native-resume>$/

export const readResumeControl = (text: string): ResumeControl | undefined => {
  const wrapped = RESUME_WRAPPER.exec(text.trim())
  if (wrapped === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(wrapped[1]!.trim())
  } catch {
    return { kind: "invalid" }
  }
  const body = asRecord(parsed)
  if (body === undefined || typeof body.pause !== "string" || body.pause.length === 0) return { kind: "invalid" }
  if (body.choice === "accept-live" || body.choice === "restore" || body.choice === "abort") {
    return { kind: "resolution", resolution: { pause: body.pause, choice: body.choice } }
  }
  if (
    body.choice === "choose-other" &&
    (body.facet === "model" || body.facet === "thinking") &&
    typeof body.value === "string" &&
    body.value.length > 0
  ) {
    return { kind: "resolution", resolution: { pause: body.pause, choice: "choose-other", facet: body.facet, value: body.value } }
  }
  return { kind: "invalid" }
}

export const resumeMarkerRows = <Row extends { readonly id: string; readonly kind: string; readonly text: string }>(
  rows: readonly Row[],
  consumed: ReadonlySet<string>,
): readonly { readonly row: Row; readonly control: ResumeControl }[] =>
  rows.flatMap((row) => {
    if ((row.kind !== "user" && row.kind !== "skill") || consumed.has(row.id)) return []
    const control = readResumeControl(row.text)
    return control === undefined ? [] : [{ row, control }]
  })
