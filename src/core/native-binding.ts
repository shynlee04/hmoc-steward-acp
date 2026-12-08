import { isCanonicalIsoTimestamp, isStringArray } from "./catalog-evidence"
import { decodeFrozenAppliedReceipts, decodeServingWitness } from "../continuation-provenance"
import type { FrozenAppliedReceipts, ServingWitnessRecord } from "../continuation-provenance"
import type { StoredSlotSource } from "../continuation-provenance"
import type { ArtifactDependencyIdentity, ArtifactIdentity } from "../cross-os-platform"
import { asPlainRecord as bindingRecord } from "../protocol/plain-record"
import type { FreebuffSessionObservation } from "../wire-dialect-core"

// The durable child binding document (ADR-008): one JSON value at
// `bindings/<childSessionID>` — or `root-bindings/<sessionID>` for a
// parentless main/fork session (NBR-02, decision 114) — inside the plugin's
// `plugin:<id>:` namespace. This module owns the document shape, its exact
// decode and the read-time view helpers; the driver owns when and why a
// record advances.
//
// `turn` counts prompts delivered to the foreign session; `phase` is the last
// delivered turn's state; `digest` fingerprints the delivered request so a
// re-issued `doStream` is a duplicate, not a new turn; `accepted` records
// echo evidence without settlement; `foreignAck` is a returned ack or
// retained legacy history (legacy `reconciled` never admits work); `sentText`
// is the verbatim text of the last delivered prompt — the only durable copy
// recovery has to compare a replayed foreign echo against. Recovery compares
// `turn` against a trusted `foreignAck.turn` — a landed send without
// settlement remains paused and never reconciles by blind resend
// (REQ-NDEL-10).
//
// Four embedded records are owned by the domains that define and validate
// them, not by this document: the bridge grant, the frozen scope policy, the
// Harness-policy artifact pin and the foreign-subagent correlation. They stay
// type parameters so only one owner can ever define each shape; the reader
// receives their decoders as ports. That is why this module imports no driver
// module and can sit below it.
type BindingPhase = "bound" | "sent" | "accepted" | "acknowledged"

export type InputDisposition = "completed" | "cancelled" | "compacted"

// SET-03/MH-26: the frozen creation receipt — the requested value, the
// write-confirmed value and each facet's honest outcome. Later loads and hot
// edits never rewrite it.
type FrozenCreationApplied = {
  readonly model?: string
  readonly thinking?: string
  readonly slotIndex?: number
  readonly slotSource?: StoredSlotSource
  readonly receipts?: FrozenAppliedReceipts
}

// ND-54: the current-settings channel. An in-place write or a resume
// resolution records each facet's new bound value and its confirmed receipt
// here, so "created with" and "currently set to" are both answerable. Slot
// provenance is creation-only and never lands here.
type FrozenCurrentApplied = {
  readonly model?: string
  readonly thinking?: string
  readonly thinkingCleared?: true
  readonly receipts?: FrozenAppliedReceipts
}

// Discriminated SessionBindingDocument (R3.1): distinguishes Steward-driven
// trajectories (`kind: "owned-trajectory"`) from mirrored foreign-executed
// subagent children (`kind: "foreign-observed-child"`).
export type OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin> = {
  readonly kind: "owned-trajectory"
  readonly version: 1
  // Owning Harness id (MH-10, REQ-HARN-04/19): additive, still `version: 1`.
  // A record written before the field existed decodes as "devin" at this
  // boundary only; a present value must be a non-empty string and is
  // retained verbatim on every whole-value rewrite — including ids no
  // registered profile declares. A driver whose profile id does not match
  // treats the row as a harness SWITCH.
  readonly harness: string
  readonly childSessionID: string
  readonly foreignSessionID: string
  readonly turn: number
  readonly phase: BindingPhase
  readonly digest: string
  readonly foreignAck: { readonly turn: number; readonly stopReason: string } | null
  // Continuity additive recovery stamp: set only when a verified echo plus an
  // inspectable replayed tail healed an unproven settlement.
  // `foreignAck.stopReason` is then `"recovered"`; the stamp keeps the
  // recovery attributable after later turns rewrite the ack.
  readonly recoveredAt?: string
  readonly sentText?: string
  // ADR-008 additive delivery markers: the durable ordered cursor of `msg_*`
  // ids already delivered, and which role/system-text revision was sent once.
  readonly consumedInputs?: readonly string[]
  // Per-input settlement disposition (`completed | cancelled | compacted`) so
  // rewinding or editing a cancelled turn never trips false divergence pauses.
  readonly inputDispositions?: Readonly<Record<string, InputDisposition>>
  // ND-55 (REQ-NDEL-24): durable ids already delivered once as read-only
  // catch-up `transcript` context. Absent decodes as empty.
  readonly catchUpRows?: readonly string[]
  readonly roleDelivery?: { readonly agent: string; readonly digest: string }
  // SET-14: `operator` is the frozen labelled operator section this
  // trajectory's creation froze — its own bytes, never a live re-read — and
  // `operatorDelivery` is the digest marker of the revision already sent
  // once. The carrier lands with the bound row; the marker only lands with a
  // sent row, so a lost marker re-delivers once and a matched marker never
  // repeats.
  readonly operator?: { readonly text: string; readonly digest: string }
  readonly operatorDelivery?: { readonly digest: string }
  // NBR-11: minted once at binding creation when the driver's `bridge` opt-in
  // was on, frozen thereafter — the toggle can never add one to an existing
  // record. `seeded` marks the instruction block as delivered; a nonce
  // rotation flips it so the next sent text re-seeds.
  readonly bridge?: Grant
  // ADR-008/ADR-009 init provenance (ND-29): `creationCatalog` is the raw
  // observed model/thought_level currentValue of the admission that first
  // bound this child — `session/new` for a created session, `session/load`
  // for a pre-existing record first observed on reattach. SET-02 adds the
  // wire observation stamp and the advertised choices; an absent timestamp
  // reads as unknown, never "observed now".
  readonly creationCatalog?: {
    readonly source: "session/new" | "session/load"
    readonly model?: string
    readonly thinking?: string
    readonly observedAt?: string
    readonly choices?: {
      readonly model?: readonly string[]
      readonly thinking?: readonly string[]
    }
  }
  readonly creationApplied?: FrozenCreationApplied
  // ND-54: see FrozenCurrentApplied. Absent means current settings equal
  // creation's.
  readonly currentApplied?: FrozenCurrentApplied
  // Decision 180: additive subagent quota/credit-exhaustion failover provenance.
  // Preserves the original `creationTransportRef` while keeping subsequent
  // non-explicit continuations on the failed-over target model/effort.
  readonly quotaFailover?: { readonly from: string; readonly to: string }
  readonly creationTransportRef?: string
  readonly currentTransportRef?: string
  readonly currentModeAgent?: string
  readonly lastSyncedBarrierID?: string
  readonly supportsCompact?: boolean
  readonly compactKind?: "acp-native" | "slash-command"
  readonly promotedFromForeignObserved?: boolean
  // MH-24: set ONLY when creation admission failed operationally — a
  // deferred policy error, a claim read that faulted, a transport fault or a
  // half-applied write — carrying the failure's message. A clean catalog
  // refusal never mints it. Binding existence is never admission success: a
  // marked record pauses every later admission with no foreign effects.
  readonly creationRefusal?: string
  // MH-24/NBR-02: the durable lifecycle of the creation admission itself.
  // `pending` stands the moment the first bound row persists, so a crash or
  // storage fault before the terminal outcome write leaves a row that pauses
  // every later admission, never one that reads as admitted. `admitted`
  // records completed init admission; `refused` records an intentional clean
  // catalog refusal — the record stays usable for plain continuation.
  readonly creationAdmission?: "pending" | "admitted" | "refused"
  // MH-26: the actual model the foreign side reports SERVING a turn —
  // established only by a turn-level witness, never by a config
  // acknowledgment or a catalog current. A harness whose dialect reports no
  // witness keeps it absent.
  readonly servingWitness?: ServingWitnessRecord
  // FB-03/F: the last `freebuff/session` observation the worker emitted for
  // this foreign session. Observation only — never a live-entitlement,
  // billing or quota claim.
  readonly freebuffSession?: FreebuffSessionObservation
  // MH-27: the role-intent policy this trajectory was admitted under. A
  // later admission read may only reconfirm it (its own denied classes must
  // stay a subset) or refuse — never reset, widen or re-scope the bound
  // record. An absent policy is the legacy unrestricted baseline.
  readonly scopePolicy?: ScopePolicy
  // Decision 155: the exact measured artifact that first bound this
  // trajectory under a matching qualification record. A continuation
  // compares the serving engine to this pin; an absent pin is historical and
  // is never upgraded from a later serving artifact.
  readonly harnessPolicy?: HarnessPin
  // NBR-09: written only on a `pending-switch/` candidate — the canonical
  // bound trajectory's (foreignSessionID, turn) at the moment the candidate
  // was minted. A candidate that cannot name the current bound is never
  // touched. Promoted rows keep it as provenance.
  readonly switchPredecessor?: {
    readonly foreignSessionID: string
    readonly turn: number
  }
  readonly baselineModeId?: string
  readonly accountId?: string
}

export type ForeignObservedChildBindingDocument<ForeignSubagent> = {
  readonly kind: "foreign-observed-child"
  readonly version: 1
  readonly harness: string
  readonly childSessionID: string
  readonly foreignSessionID: string
  readonly turn: number
  readonly phase: BindingPhase
  readonly digest: string
  readonly foreignAck: { readonly turn: number; readonly stopReason: string } | null
  readonly consumedInputs?: readonly string[]
  readonly servingWitness?: ServingWitnessRecord
  readonly foreignExecuted: true
  readonly foreignSubagent: ForeignSubagent
}

export type SessionBindingDocument<Grant, ScopePolicy, HarnessPin, ForeignSubagent> =
  | OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>
  | ForeignObservedChildBindingDocument<ForeignSubagent>

export const isOwnedTrajectoryBinding = <Grant, ScopePolicy, HarnessPin, ForeignSubagent>(
  doc: SessionBindingDocument<Grant, ScopePolicy, HarnessPin, ForeignSubagent>,
): doc is OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin> =>
  doc.kind === "owned-trajectory"

export const isForeignObservedChildBinding = <Grant, ScopePolicy, HarnessPin, ForeignSubagent>(
  doc: SessionBindingDocument<Grant, ScopePolicy, HarnessPin, ForeignSubagent>,
): doc is ForeignObservedChildBindingDocument<ForeignSubagent> =>
  doc.kind === "foreign-observed-child"

// The strict boundary vocabulary the document and its sub-document decoders
// share. `bindingText` rejects the empty string, unlike the wire dialect's
// lenient text reader — a persisted identity is never empty.
export { bindingRecord }

export const bindingText = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

const bindingNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const nonEmptyTextArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.length > 0)

const FREEBUFF_SESSION_FACTS_STATUSES: ReadonlySet<string> = new Set([
  "none", "active", "ended", "superseded", "country_blocked", "model_locked", "model_unavailable", "banned",
  "ip_capped", "rate_limited", "spend_limited", "purchase_claim_released", "purchase_in_use",
  "purchase_capacity", "premium_slot_taken",
])

const isFreebuffInstant = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value))

const parseFreebuffSessionObservation = (value: unknown): FreebuffSessionObservation | undefined => {
  const record = bindingRecord(value)
  if (record === undefined) return undefined
  const instanceId = bindingText(record.instanceId)
  const status = bindingText(record.status)
  const observedAt = bindingText(record.observedAt)
  if (instanceId === undefined || status === undefined || !FREEBUFF_SESSION_FACTS_STATUSES.has(status)) return undefined
  if (observedAt === undefined || !isFreebuffInstant(observedAt)) return undefined
  const model = record.model === undefined ? undefined : typeof record.model === "string" ? record.model : null
  if (model === null) return undefined
  if (record.admittedAt !== undefined && !isFreebuffInstant(record.admittedAt)) return undefined
  if (record.expiresAt !== undefined && !isFreebuffInstant(record.expiresAt)) return undefined
  const remainingMs = record.remainingMs === undefined ? undefined : bindingNumber(record.remainingMs)
  if (record.remainingMs !== undefined && remainingMs === undefined) return undefined
  return {
    instanceId,
    status,
    ...(model === undefined ? {} : { model }),
    ...(isFreebuffInstant(record.admittedAt) ? { admittedAt: record.admittedAt } : {}),
    ...(isFreebuffInstant(record.expiresAt) ? { expiresAt: record.expiresAt } : {}),
    ...(remainingMs === undefined ? {} : { remainingMs }),
    observedAt,
  }
}

// The durable pin's identity decode — the same measured `ArtifactIdentity`
// shape `readArtifactIdentity` produces. A malformed present pin is corrupt,
// never silently dropped: dropping it would demote a qualified trajectory
// onto the mode-write path.
export const parseBindingArtifactIdentity = (value: unknown): ArtifactIdentity | undefined => {
  const record = bindingRecord(value)
  if (record === undefined) return undefined
  const path = bindingText(record.path)
  const realpath = bindingText(record.realpath)
  const sha256 = bindingText(record.sha256)
  if (path === undefined || realpath === undefined || sha256 === undefined || !Array.isArray(record.dependencies)) {
    return undefined
  }
  const dependencies: ArtifactDependencyIdentity[] = []
  for (const raw of record.dependencies) {
    const dep = bindingRecord(raw)
    const depPath = dep === undefined ? undefined : bindingText(dep.path)
    if (dep === undefined || depPath === undefined) return undefined
    if (dep.realpath !== null && dep.realpath !== undefined && bindingText(dep.realpath) === undefined) return undefined
    if (dep.sha256 !== null && dep.sha256 !== undefined && bindingText(dep.sha256) === undefined) return undefined
    dependencies.push({ path: depPath, realpath: bindingText(dep.realpath) ?? null, sha256: bindingText(dep.sha256) ?? null })
  }
  return { path, realpath, sha256, dependencies }
}

// The exact stored record a successful read decoded — produced nowhere else,
// so only a decoded row reaches the store through this union member. NBR-02
// legacy adoption writes it whole (ADR-008's verbatim copy): the decoded
// `binding` is a reconstruction that applies read-time defaults (absent
// `harness` reads "devin", absent `foreignAck` reads null, bound-phase
// `digest` reads "") and drops unmapped fields, so it can never stand in for
// the stored document. The record's value space is derived from the
// stored-document type itself — the same Json surface `set` persists —
// rather than an unrelated schema module (CS-TYPE-01); `undefined` belongs
// to optional-field absence, never a stored value.
type StoredJsonValueOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent> = Exclude<
  | OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>[keyof OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>]
  | ForeignObservedChildBindingDocument<ForeignSubagent>[keyof ForeignObservedChildBindingDocument<ForeignSubagent>],
  undefined
>

declare const verbatimBindingBrand: unique symbol

export type VerbatimBindingOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent> = {
  readonly [key: string]: StoredJsonValueOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent>
  readonly [verbatimBindingBrand]: "binding-v1"
}

const isVerbatimBindingRecord = <Grant, ScopePolicy, HarnessPin, ForeignSubagent>(
  record: Record<string, unknown>,
): record is VerbatimBindingOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent> =>
  typeof record.childSessionID === "string" && typeof record.foreignSessionID === "string"

export type SessionBindingReadOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent> =
  | { readonly kind: "absent" }
  | {
    readonly kind: "ok"
    readonly binding: SessionBindingDocument<Grant, ScopePolicy, HarnessPin, ForeignSubagent>
    readonly record: VerbatimBindingOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent>
  }
  | { readonly kind: "corrupt" }

// The four embedded-contract decoders this document cannot own. Each returns
// `undefined` for a malformed present value, which the reader reports as a
// corrupt document rather than dropping the field.
export type BindingSubdocumentDecoders<Grant, ScopePolicy, HarnessPin, ForeignSubagent> = {
  readonly grant: (raw: unknown) => Grant | undefined
  readonly scopePolicy: (raw: unknown) => ScopePolicy | undefined
  readonly harnessPin: (raw: unknown) => HarnessPin | undefined
  readonly foreignSubagent: (raw: unknown) => ForeignSubagent | undefined
}

// A binding with no in-place change returns verbatim. The merged view is
// read-only, never persisted — the durable record keeps both channels.
const mergeAppliedChannels = (
  creationApplied: FrozenCreationApplied | undefined,
  current: FrozenCurrentApplied | undefined,
): FrozenCreationApplied | undefined => {
  if (current === undefined) return creationApplied
  const clearThinking = current.thinkingCleared === true && current.thinking === undefined
  const { thinking: creationThinking, receipts: creationReceipts, ...baseCreation } = creationApplied ?? {}
  const baseReceipts = clearThinking
    ? (creationReceipts?.model === undefined ? {} : { model: creationReceipts.model })
    : (creationReceipts ?? {})
  const receipts = { ...baseReceipts, ...(current.receipts ?? {}) }
  const { thinkingCleared: _cleared, ...currentFields } = current
  return {
    ...baseCreation,
    ...(!clearThinking && creationThinking !== undefined ? { thinking: creationThinking } : {}),
    ...currentFields,
    ...(receipts.model === undefined && receipts.thinking === undefined ? {} : { receipts }),
  }
}

export const currentSettingsView = <
  T extends { readonly currentApplied?: FrozenCurrentApplied; readonly creationApplied?: FrozenCreationApplied },
>(
  bound: T,
): T =>
  bound.currentApplied === undefined
    ? bound
    : { ...bound, creationApplied: mergeAppliedChannels(bound.creationApplied, bound.currentApplied) }

// The decode sequence is the contract: required fields and the phase/turn
// relationship are checked before any optional channel is trusted, and the
// original stored record travels with the decoded reconstruction so verbatim
// restoration stays possible.
export const createSessionBindingReader = <Grant, ScopePolicy, HarnessPin, ForeignSubagent>(
  decoders: BindingSubdocumentDecoders<Grant, ScopePolicy, HarnessPin, ForeignSubagent>,
): ((raw: unknown) => SessionBindingReadOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent>) => (raw) => {
  if (raw === undefined) return { kind: "absent" }
  const record = bindingRecord(raw)
  if (record === undefined) return { kind: "corrupt" }
  let declaredKind: "owned-trajectory" | "foreign-observed-child" | undefined
  if (record.kind !== undefined) {
    if (record.kind !== "owned-trajectory" && record.kind !== "foreign-observed-child") {
      return { kind: "corrupt" }
    }
    declaredKind = record.kind
  }
  const childSessionID = bindingText(record.childSessionID)
  const foreignSessionID = bindingText(record.foreignSessionID)
  const turn = bindingNumber(record.turn)
  const phase = bindingText(record.phase)
  const digest = bindingText(record.digest)
  if (record.version !== 1 || childSessionID === undefined || foreignSessionID === undefined || turn === undefined) {
    return { kind: "corrupt" }
  }
  if (phase !== "bound" && phase !== "sent" && phase !== "accepted" && phase !== "acknowledged") return { kind: "corrupt" }
  if (!Number.isSafeInteger(turn) || turn < 0 || (phase !== "bound" && turn === 0)) return { kind: "corrupt" }
  // A bound-not-sent record legitimately carries no digest — it is the
  // pre-delivery marker a crash leaves behind. Any other phase missing one is
  // corrupt: rejecting it would brick the child, because the record exists
  // and recovery never gets to read it.
  if (digest === undefined && (turn !== 0 || phase !== "bound")) return { kind: "corrupt" }
  let foreignAck: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["foreignAck"] = null
  if (record.foreignAck !== undefined && record.foreignAck !== null) {
    const ack = bindingRecord(record.foreignAck)
    const ackTurn = ack === undefined ? undefined : bindingNumber(ack.turn)
    const ackStop = ack === undefined ? undefined : bindingText(ack.stopReason)
    if (ackTurn === undefined || ackStop === undefined) return { kind: "corrupt" }
    foreignAck = { turn: ackTurn, stopReason: ackStop }
  }
  const recoveredAt = bindingText(record.recoveredAt)
  const sentText = bindingText(record.sentText)
  let consumedInputs: readonly string[] | undefined
  if (record.consumedInputs !== undefined) {
    if (!nonEmptyTextArray(record.consumedInputs)) return { kind: "corrupt" }
    consumedInputs = record.consumedInputs
  }
  let inputDispositions: Readonly<Record<string, InputDisposition>> | undefined
  if (record.inputDispositions !== undefined) {
    const rawDispositions = bindingRecord(record.inputDispositions)
    if (rawDispositions === undefined) return { kind: "corrupt" }
    const decoded: Record<string, InputDisposition> = {}
    for (const [inputId, value] of Object.entries(rawDispositions)) {
      if (inputId.length === 0) return { kind: "corrupt" }
      if (value !== "completed" && value !== "cancelled" && value !== "compacted") return { kind: "corrupt" }
      decoded[inputId] = value
    }
    inputDispositions = decoded
  }
  let catchUpRows: readonly string[] | undefined
  if (record.catchUpRows !== undefined) {
    if (!nonEmptyTextArray(record.catchUpRows)) return { kind: "corrupt" }
    catchUpRows = record.catchUpRows
  }
  let roleDelivery: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["roleDelivery"]
  if (record.roleDelivery !== undefined) {
    const marker = bindingRecord(record.roleDelivery)
    const agent = marker === undefined ? undefined : bindingText(marker.agent)
    const markerDigest = marker === undefined ? undefined : bindingText(marker.digest)
    if (agent === undefined || markerDigest === undefined) return { kind: "corrupt" }
    roleDelivery = { agent, digest: markerDigest }
  }
  let operator: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["operator"]
  if (record.operator !== undefined) {
    const section = bindingRecord(record.operator)
    const text = section === undefined ? undefined : bindingText(section.text)
    const digest = section === undefined ? undefined : bindingText(section.digest)
    if (text === undefined || digest === undefined) return { kind: "corrupt" }
    operator = { text, digest }
  }
  let operatorDelivery: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["operatorDelivery"]
  if (record.operatorDelivery !== undefined) {
    const marker = bindingRecord(record.operatorDelivery)
    const digest = marker === undefined ? undefined : bindingText(marker.digest)
    if (digest === undefined) return { kind: "corrupt" }
    operatorDelivery = { digest }
  }
  let bridge: Grant | undefined
  if (record.bridge !== undefined) {
    const grant = decoders.grant(record.bridge)
    if (grant === undefined) return { kind: "corrupt" }
    bridge = grant
  }
  let creationCatalog: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["creationCatalog"]
  if (record.creationCatalog !== undefined) {
    const catalog = bindingRecord(record.creationCatalog)
    const source = catalog === undefined ? undefined : bindingText(catalog.source)
    if (catalog === undefined || (source !== "session/new" && source !== "session/load")) return { kind: "corrupt" }
    if (catalog.observedAt !== undefined && (bindingText(catalog.observedAt) === undefined || !isCanonicalIsoTimestamp(bindingText(catalog.observedAt)!))) return { kind: "corrupt" }
    let choices: NonNullable<OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["creationCatalog"]>["choices"]
    if (catalog.choices !== undefined) {
      const record2 = bindingRecord(catalog.choices)
      if (record2 === undefined) return { kind: "corrupt" }
      const modelChoices = record2.model
      if (modelChoices !== undefined && !isStringArray(modelChoices)) return { kind: "corrupt" }
      const thinkingChoices = record2.thinking
      if (thinkingChoices !== undefined && !isStringArray(thinkingChoices)) return { kind: "corrupt" }
      choices = {
        ...(modelChoices === undefined ? {} : { model: modelChoices }),
        ...(thinkingChoices === undefined ? {} : { thinking: thinkingChoices }),
      }
    }
    creationCatalog = {
      source,
      ...(bindingText(catalog.model) === undefined ? {} : { model: bindingText(catalog.model)! }),
      ...(bindingText(catalog.thinking) === undefined ? {} : { thinking: bindingText(catalog.thinking)! }),
      ...(catalog.observedAt === undefined ? {} : { observedAt: bindingText(catalog.observedAt)! }),
      ...(choices === undefined ? {} : { choices }),
    }
  }
  let creationApplied: FrozenCreationApplied | undefined
  if (record.creationApplied !== undefined) {
    const applied = bindingRecord(record.creationApplied)
    if (applied === undefined) return { kind: "corrupt" }
    // Slot receipt fields are one admission's paired write: a present half is
    // a malformed record, never a partial decode (SET-03, ADR-008).
    let slotIndex: number | undefined
    if (applied.slotIndex !== undefined) {
      if (typeof applied.slotIndex !== "number" || !Number.isSafeInteger(applied.slotIndex) || applied.slotIndex < 0) {
        return { kind: "corrupt" }
      }
      slotIndex = applied.slotIndex
    }
    let slotSource: StoredSlotSource | undefined
    if (applied.slotSource !== undefined) {
      if (applied.slotSource !== "config" && applied.slotSource !== "explicit") return { kind: "corrupt" }
      slotSource = applied.slotSource
    }
    if ((slotIndex === undefined) !== (slotSource === undefined)) return { kind: "corrupt" }
    const decodedReceipts = decodeFrozenAppliedReceipts(applied.receipts)
    if (!decodedReceipts.ok) return { kind: "corrupt" }
    const receipts = decodedReceipts.value
    creationApplied = {
      ...(bindingText(applied.model) === undefined ? {} : { model: bindingText(applied.model)! }),
      ...(bindingText(applied.thinking) === undefined ? {} : { thinking: bindingText(applied.thinking)! }),
      ...(slotIndex === undefined ? {} : { slotIndex }),
      ...(slotSource === undefined ? {} : { slotSource }),
      ...(receipts === undefined ? {} : { receipts }),
    }
  }
  let currentApplied: FrozenCurrentApplied | undefined
  if (record.currentApplied !== undefined) {
    const applied = bindingRecord(record.currentApplied)
    if (applied === undefined) return { kind: "corrupt" }
    const decodedReceipts = decodeFrozenAppliedReceipts(applied.receipts)
    if (!decodedReceipts.ok) return { kind: "corrupt" }
    const receipts = decodedReceipts.value
    if (applied.thinkingCleared !== undefined && applied.thinkingCleared !== true) return { kind: "corrupt" }
    currentApplied = {
      ...(bindingText(applied.model) === undefined ? {} : { model: bindingText(applied.model)! }),
      ...(bindingText(applied.thinking) === undefined ? {} : { thinking: bindingText(applied.thinking)! }),
      ...(applied.thinkingCleared === true ? { thinkingCleared: true as const } : {}),
      ...(receipts === undefined ? {} : { receipts }),
    }
  }
  let quotaFailover: { readonly from: string; readonly to: string } | undefined
  if (record.quotaFailover !== undefined) {
    const failover = bindingRecord(record.quotaFailover)
    const from = failover === undefined ? undefined : bindingText(failover.from)
    const to = failover === undefined ? undefined : bindingText(failover.to)
    if (from === undefined || to === undefined) return { kind: "corrupt" }
    quotaFailover = { from, to }
  }
  let creationTransportRef: string | undefined
  if (record.creationTransportRef !== undefined) {
    creationTransportRef = bindingText(record.creationTransportRef)
    if (creationTransportRef === undefined) return { kind: "corrupt" }
  }
  let creationRefusal: string | undefined
  if (record.creationRefusal !== undefined) {
    creationRefusal = bindingText(record.creationRefusal)
    if (creationRefusal === undefined) return { kind: "corrupt" }
  }
  let creationAdmission: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["creationAdmission"]
  if (record.creationAdmission !== undefined) {
    const value = bindingText(record.creationAdmission)
    if (value !== "pending" && value !== "admitted" && value !== "refused") return { kind: "corrupt" }
    creationAdmission = value
  }
  const decodedWitness = decodeServingWitness(record.servingWitness, isCanonicalIsoTimestamp)
  if (!decodedWitness.ok) return { kind: "corrupt" }
  const servingWitness = decodedWitness.value
  let freebuffSession: FreebuffSessionObservation | undefined
  if (record.freebuffSession !== undefined) {
    freebuffSession = parseFreebuffSessionObservation(record.freebuffSession)
    if (freebuffSession === undefined) return { kind: "corrupt" }
  }
  let scopePolicy: ScopePolicy | undefined
  if (record.scopePolicy !== undefined) {
    scopePolicy = decoders.scopePolicy(record.scopePolicy)
    if (scopePolicy === undefined) return { kind: "corrupt" }
  }
  let harnessPolicy: HarnessPin | undefined
  if (record.harnessPolicy !== undefined) {
    harnessPolicy = decoders.harnessPin(record.harnessPolicy)
    if (harnessPolicy === undefined) return { kind: "corrupt" }
  }
  // `harness` absent reads as Devin — the compatibility boundary only. A
  // present value must be a non-empty string; malformed present values fail
  // closed as corrupt, never defaulted and never re-ranked against a
  // registry.
  let harness = "devin"
  if (record.harness !== undefined) {
    const parsed = bindingText(record.harness)
    if (parsed === undefined) return { kind: "corrupt" }
    harness = parsed
  }
  let switchPredecessor: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["switchPredecessor"]
  if (record.switchPredecessor !== undefined) {
    const predecessor = bindingRecord(record.switchPredecessor)
    const predecessorSid = predecessor === undefined ? undefined : bindingText(predecessor.foreignSessionID)
    const predecessorTurn = predecessor === undefined ? undefined : bindingNumber(predecessor.turn)
    if (
      predecessorSid === undefined ||
      predecessorTurn === undefined ||
      !Number.isSafeInteger(predecessorTurn) ||
      predecessorTurn < 0
    ) {
      return { kind: "corrupt" }
    }
    switchPredecessor = { foreignSessionID: predecessorSid, turn: predecessorTurn }
  }
  let foreignExecuted: true | undefined
  if (record.foreignExecuted !== undefined) {
    if (record.foreignExecuted !== true) return { kind: "corrupt" }
    foreignExecuted = true
  }
  let foreignSubagent: ForeignSubagent | undefined
  if (record.foreignSubagent !== undefined) {
    foreignSubagent = decoders.foreignSubagent(record.foreignSubagent)
    if (foreignSubagent === undefined) return { kind: "corrupt" }
  }
  if (declaredKind === "owned-trajectory" && (foreignExecuted === true || foreignSubagent !== undefined)) {
    return { kind: "corrupt" }
  }
  if (declaredKind === undefined && foreignSubagent !== undefined && foreignExecuted !== true) {
    return { kind: "corrupt" }
  }
  const isForeignObserved =
    declaredKind === "foreign-observed-child" ||
    (declaredKind === undefined && foreignExecuted === true)
  if (isForeignObserved) {
    if (foreignSubagent === undefined) return { kind: "corrupt" }
    const foreignDoc: ForeignObservedChildBindingDocument<ForeignSubagent> = {
      kind: "foreign-observed-child",
      version: 1,
      harness,
      childSessionID,
      foreignSessionID,
      turn,
      phase,
      digest: digest ?? "",
      foreignAck,
      ...(consumedInputs === undefined ? {} : { consumedInputs }),
      ...(servingWitness === undefined ? {} : { servingWitness }),
      foreignExecuted: true,
      foreignSubagent,
    }
    if (!isVerbatimBindingRecord<Grant, ScopePolicy, HarnessPin, ForeignSubagent>(record)) {
      return { kind: "corrupt" }
    }
    return {
      kind: "ok",
      binding: foreignDoc,
      record,
    }
  }
  let currentTransportRef: string | undefined
  if (record.currentTransportRef !== undefined) {
    currentTransportRef = bindingText(record.currentTransportRef)
    if (currentTransportRef === undefined) return { kind: "corrupt" }
  } else {
    const currentAppliedRef =
      currentApplied?.model === undefined
        ? undefined
        : currentApplied.thinking !== undefined && currentApplied.thinkingCleared !== true
          ? `${currentApplied.model}#${currentApplied.thinking}`
          : currentApplied.model
    const creationAppliedRef =
      creationApplied?.model === undefined
        ? undefined
        : creationApplied.thinking !== undefined
          ? `${creationApplied.model}#${creationApplied.thinking}`
          : creationApplied.model
    currentTransportRef = currentAppliedRef ?? creationTransportRef ?? creationAppliedRef ?? bindingText(record.model)
  }
  let currentModeAgent: string | undefined
  if (record.currentModeAgent !== undefined) {
    currentModeAgent = bindingText(record.currentModeAgent)
    if (currentModeAgent === undefined) return { kind: "corrupt" }
  } else {
    const scopeRecord = bindingRecord(record.scopePolicy)
    const scopeAgent =
      scopeRecord !== undefined && bindingText(scopeRecord.posture) === "resolved"
        ? bindingText(scopeRecord.agent)
        : undefined
    currentModeAgent = roleDelivery?.agent ?? scopeAgent ?? bindingText(record.agent)
  }
  let lastSyncedBarrierID: string | undefined
  if (record.lastSyncedBarrierID !== undefined) {
    lastSyncedBarrierID = bindingText(record.lastSyncedBarrierID)
    if (lastSyncedBarrierID === undefined) return { kind: "corrupt" }
  }
  let supportsCompact: boolean | undefined
  if (record.supportsCompact !== undefined) {
    if (typeof record.supportsCompact !== "boolean") return { kind: "corrupt" }
    supportsCompact = record.supportsCompact
  }
  let compactKind: "acp-native" | "slash-command" | undefined
  if (record.compactKind !== undefined) {
    if (record.compactKind !== "acp-native" && record.compactKind !== "slash-command") return { kind: "corrupt" }
    compactKind = record.compactKind
  }
  let promotedFromForeignObserved: boolean | undefined
  if (record.promotedFromForeignObserved !== undefined) {
    if (typeof record.promotedFromForeignObserved !== "boolean") return { kind: "corrupt" }
    promotedFromForeignObserved = record.promotedFromForeignObserved
  }
  let baselineModeId: string | undefined
  if (record.baselineModeId !== undefined) {
    baselineModeId = bindingText(record.baselineModeId)
    if (baselineModeId === undefined || baselineModeId.trim() === "") return { kind: "corrupt" }
  }
  let accountId: string | undefined
  if (record.accountId !== undefined) {
    accountId = bindingText(record.accountId)
    if (accountId === undefined || accountId.trim() === "") return { kind: "corrupt" }
  }
  const ownedDoc: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin> = {
    kind: "owned-trajectory",
    version: 1,
    harness,
    childSessionID,
    foreignSessionID,
    turn,
    phase,
    digest: digest ?? "",
    foreignAck,
    ...(recoveredAt === undefined ? {} : { recoveredAt }),
    ...(sentText === undefined ? {} : { sentText }),
    ...(consumedInputs === undefined ? {} : { consumedInputs }),
    ...(inputDispositions === undefined ? {} : { inputDispositions }),
    ...(catchUpRows === undefined ? {} : { catchUpRows }),
    ...(roleDelivery === undefined ? {} : { roleDelivery }),
    ...(operator === undefined ? {} : { operator }),
    ...(operatorDelivery === undefined ? {} : { operatorDelivery }),
    ...(bridge === undefined ? {} : { bridge }),
    ...(creationCatalog === undefined ? {} : { creationCatalog }),
    ...(creationApplied === undefined ? {} : { creationApplied }),
    ...(currentApplied === undefined ? {} : { currentApplied }),
    ...(quotaFailover === undefined ? {} : { quotaFailover }),
    ...(creationTransportRef === undefined ? {} : { creationTransportRef }),
    ...(currentTransportRef === undefined ? {} : { currentTransportRef }),
    ...(currentModeAgent === undefined ? {} : { currentModeAgent }),
    ...(lastSyncedBarrierID === undefined ? {} : { lastSyncedBarrierID }),
    ...(supportsCompact === undefined ? {} : { supportsCompact }),
    ...(compactKind === undefined ? {} : { compactKind }),
    ...(promotedFromForeignObserved === undefined ? {} : { promotedFromForeignObserved }),
    ...(creationRefusal === undefined ? {} : { creationRefusal }),
    ...(creationAdmission === undefined ? {} : { creationAdmission }),
    ...(servingWitness === undefined ? {} : { servingWitness }),
    ...(freebuffSession === undefined ? {} : { freebuffSession }),
    ...(scopePolicy === undefined ? {} : { scopePolicy }),
    ...(harnessPolicy === undefined ? {} : { harnessPolicy }),
    ...(switchPredecessor === undefined ? {} : { switchPredecessor }),
    ...(baselineModeId === undefined ? {} : { baselineModeId }),
    ...(accountId === undefined ? {} : { accountId }),
  }
  if (!isVerbatimBindingRecord<Grant, ScopePolicy, HarnessPin, ForeignSubagent>(record)) {
    return { kind: "corrupt" }
  }
  return {
    kind: "ok",
    binding: ownedDoc,
    record,
  }
}
