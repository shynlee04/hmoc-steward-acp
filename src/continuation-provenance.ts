// MH-26 (REQ-HARN-08, REQ-HARN-15, REQ-SETUP-13/14, ADR-006/ADR-009):
// continuation-drift provenance — the pure verdict domain shared by every
// fresh-attach seam (`session/load` on direct admission, reconcile-driven
// load, engine-replacement attach) and by the inspect provenance channel.
//
// The contract: a bound trajectory's settings were FROZEN at creation —
// `creationApplied` (the write-confirmed receipt) over `creationCatalog`
// (the observed baseline). Every later `session/load` re-attaches the same
// foreign trajectory and may report a catalog whose current values
// contradict that provenance — a vendor reversion. SET-16 (REQ-SETUP-28):
// the verdict judges the catalog AS LOADED — no attach-time restore write
// runs — and `unconfirmed` is the pause verdict the resume gate resolves
// through the caller's explicit choice (`resume-policy.ts`). Settings are
// STICKY (decision 122, REQ-HARN-08/REQ-SETUP-13 amended 2026-10-20): the
// attach REFUSES before the prompt only when the live catalog does not
// advertise the frozen value at all — positive disallowance, `refused`. A
// missing facet claim can never clear a frozen value — it reads
// unconfirmed-unverified — and a binding that carries no provenance at
// all reports `unknown`, never an exemption. The trajectory is never
// resent, cancelled or replaced because of drift.
//
// This module is a leaf: data and pure functions only, no I/O.
import { isPlainRecord } from "./protocol/plain-record"

export type StoredSlotSource = "config" | "explicit"

// The settings facets frozen provenance can bind. `mode` is deliberately
// absent: the binding never freezes a mode — delegated-mode enforcement
// (`assertBypass`) owns mode on every admission, so a reported mode value
// is policy surface, never provenance evidence.
export type SettingsFacet = "model" | "thinking"

export const SETTINGS_FACETS: readonly SettingsFacet[] = ["model", "thinking"]

// One contradicting facet, named with both sides of the contradiction —
// the frozen expected value the binding froze at creation, and the
// foreign-reported observed value the latest attach claims.
// (`type`, not `interface`: an implicit index signature keeps the record
// Json-compatible — these rows persist inside the binding document.)
export type FacetDrift = {
  readonly facet: SettingsFacet
  readonly frozen: string
  readonly reported: string
}

// The four-verdict shape. `clean` — every frozen facet the loaded catalog
// reports agrees with. `unconfirmed` — a named contradiction or a missing
// claim: the SET-16 pause verdict — the admission gate waits for the
// caller's explicit resolution before any prompt (dropped claims ride
// `unverified` too). `refused` — a frozen value the live catalog does not
// advertise at all: positive disallowance, refused before the prompt.
// `unknown` — the binding carried no creation provenance at all
// (`no-creation-provenance`); it never pauses on its own and never reads
// as success — it is journaled so the gap stays visible.
export type ContinuationDriftVerdict =
  | {
    readonly kind: "clean"
    readonly drifts: readonly FacetDrift[]
    readonly unverified: readonly SettingsFacet[]
  }
  | {
    readonly kind: "unconfirmed"
    readonly drifts: readonly FacetDrift[]
    readonly unverified: readonly SettingsFacet[]
  }
  | {
    readonly kind: "refused"
    readonly drifts: readonly FacetDrift[]
    readonly unverified: readonly SettingsFacet[]
  }
  | {
    readonly kind: "unknown"
    readonly reason: "no-creation-provenance"
    readonly unverified: readonly SettingsFacet[]
  }

// The frozen half of the comparison — extracted verbatim from the binding
// record's two provenance channels. `applied` wins per facet when present
// (a confirmed creation write is the trajectory's frozen value); the
// creation-time catalog is the baseline every unfrozen facet keeps.
// REQ-DS-13: the observed `thought_level` currentValue is deliberately NOT
// a baseline — effort is model-scoped (the session/new catalog's effort
// describes the foreign side's default model, not necessarily the admitted
// one), and an effort value nobody requested was never a confirmed
// setting. Thinking binds only through `applied`/`receipts` — the channel
// a requested selection freezes through a confirmed write (or an
// observed-equal admission of it). The model baseline stays: it is the
// session's admitted identity, and a silent vendor model reversion is a
// real drift the guard exists to catch.
export interface FrozenCreationSettings {
  readonly applied?: {
    readonly model?: string
    readonly thinking?: string
  }
  readonly receipts?: FrozenAppliedReceipts
  readonly catalog?: {
    readonly model?: string
    readonly thinking?: string
  }
}

// The foreign side of the comparison — the facet currents the freshest
// `session/load` (or equivalent observation) reported. A missing facet is
// `undefined`: absent, never equated to any frozen value.
export type ForeignCurrentClaim = {
  readonly model?: string
  readonly thinking?: string
}

// The honest per-facet receipt (SET-03 hardening, MH-26): `requested`
// is the admission's resolved target; `applied` is the value the foreign
// side's own response re-stated as current — present only when that
// write-confirmed readback exists. `appliedState` names the three honest
// outcomes; a missing `currentValue` lands `applied-unconfirmed`, never
// success. `misconfirmed` records the divergent value the response claimed
// in `applied` — the honest disagreement, never smoothed over.
// SET-16 resolutions also record under this shape: `accept-live` freezes a
// positively OBSERVED catalog value (a live claim, never a fabricated write)
// and `choose-other` a confirmed write — both land `requested`/`applied`
// naming the value the catalog itself proved.
export type AppliedState = "confirmed" | "applied-unconfirmed" | "misconfirmed"

// MH-61 (REQ-HARN-26): the truthful substitution reasons a model receipt
// may record. `tier-override` — an explicit `#effort` displaced the effort
// encoded in the requested id. `nearest-higher`/`nearest-lower` — the
// requested effort had no exact row and the verified semantic rank walked
// to the closest advertised sibling. `same-model-facet` — the requested
// tier had no encoded row, so the stem model admits with the effort
// applied through its own effort facet. `nearest-higher-facet`/
// `nearest-lower-facet` — the requested carrier's own effort facet could
// not carry the value, so the verified rank walked the carrier's own
// advertised choices (MH-63/Plan 19): the write stays on the same model
// row, only the facet value moves.
export type ReceiptSubstitution =
  | "tier-override"
  | "nearest-higher"
  | "nearest-lower"
  | "same-model-facet"
  | "nearest-higher-facet"
  | "nearest-lower-facet"

// MH-61 (REQ-HARN-26): the evidence form that admitted an alias spelling —
// the per-harness encoded-effort normalization, an observed alias mapping,
// or a documented vendor mapping. A receipt never names a fourth source.
export type ReceiptAliasSource =
  | "encoded-effort-normalization"
  | "observed-alias"
  | "documented-vendor-mapping"

export type FrozenFacetReceipt = {
  readonly requested: string
  readonly applied?: string
  readonly appliedState: AppliedState
  // MH-61 model-resolution provenance — present only when the selection
  // resolved through an alias or a substitution, never on an exact or
  // unchanged NOOP selection. `actualWireId` is the wire id the write
  // targeted (which can differ from `applied` only by foreign
  // canonicalization); `resolvedEffort` is the effective effort the
  // resolution landed on, whether encoded in the applied id or carried by
  // the effort facet; `substitution`/`aliasSource` name the truthful
  // reason and the admitting evidence form.
  readonly actualWireId?: string
  readonly resolvedEffort?: string
  readonly substitution?: ReceiptSubstitution
  readonly aliasSource?: ReceiptAliasSource
}

// The extras a `ModelSelectionOutcome` freezes into the model receipt and
// its journal row. An alias/substituted outcome records the actual applied
// wire id and the truthful reason; `resolvedEffort` is the effective
// effort the resolution landed on — recorded on EVERY successful outcome
// (MH-63: an `exact` tier-encoded id names its encoded effort as resolved
// provenance, never as confirmed foreign state; confirmed stays the
// write's own readback). An `unsupported` outcome contributes nothing — a
// refusal is named upstream, never frozen as a receipt.
export const modelReceiptExtras = (
  outcome:
    | {
      readonly kind: string
      readonly wireModelId?: string
      readonly resolvedEffort?: string
      readonly substitution?: ReceiptSubstitution
      readonly aliasSource?: ReceiptAliasSource
    }
    | undefined,
): Pick<FrozenFacetReceipt, "actualWireId" | "resolvedEffort" | "substitution" | "aliasSource"> =>
  outcome === undefined || outcome.kind === "unsupported"
    ? {}
    : {
      ...(outcome.kind === "exact" || outcome.wireModelId === undefined ? {} : { actualWireId: outcome.wireModelId }),
      ...(outcome.resolvedEffort === undefined ? {} : { resolvedEffort: outcome.resolvedEffort }),
      ...(outcome.substitution === undefined ? {} : { substitution: outcome.substitution }),
      ...(outcome.aliasSource === undefined ? {} : { aliasSource: outcome.aliasSource }),
    }

// The per-facet receipt channel frozen onto `creationApplied` at creation
// admission — immutable with the rest of the record.
export type FrozenAppliedReceipts = {
  readonly model?: FrozenFacetReceipt
  readonly thinking?: FrozenFacetReceipt
}

export type ServingWitnessRecord = {
  readonly model?: string
  readonly thinking?: string
  readonly observedAt: string
}

// The native binding's `foreign.creationApplied` view preserves the frozen fields and
// receipts verbatim, `current` the freshest foreign-reported claim (live
// catalog first, else the newest journaled evidence row), `serving` the
// actual serving model ONLY when a turn-level witness established it —
// a config acknowledgment or catalog current never manufactures one —
// and `drift`/`drifted` the reattach verdict over frozen vs current.
export type CreationAppliedChannel = {
  readonly model?: string
  readonly thinking?: string
  readonly slotIndex?: number
  readonly slotSource?: StoredSlotSource
  readonly receipts?: FrozenAppliedReceipts
  readonly current?: ForeignCurrentClaim
  readonly serving?: {
    readonly model?: string
    readonly thinking?: string
    readonly observedAt?: string
  }
  readonly drift?: "clean" | "unconfirmed" | "refused" | "unknown"
  readonly drifted?: readonly FacetDrift[]
}

const appliedStateOf = (requested: string, confirmed: string | undefined): AppliedState =>
  confirmed === undefined ? "applied-unconfirmed" : confirmed === requested ? "confirmed" : "misconfirmed"

export const buildFacetReceipt = (requested: string, confirmed: string | undefined): FrozenFacetReceipt => ({
  requested,
  ...(confirmed === undefined ? {} : { applied: confirmed }),
  appliedState: appliedStateOf(requested, confirmed),
})

export const foreignClaimFromCatalog = (
  catalog:
    | {
      readonly model?: { readonly currentValue?: string }
      readonly thinking?: { readonly currentValue?: string }
    }
    | undefined,
): ForeignCurrentClaim | undefined => {
  const model = catalog?.model?.currentValue
  const thinking = catalog?.thinking?.currentValue
  if (model === undefined && thinking === undefined) return undefined
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
  }
}

// Frozen provenance read off a binding — the pure extractor every caller
// shares. Missing channels stay missing; only genuine `session/new` (or
// pre-source legacy) creation catalogs qualify as frozen creation baseline,
// never a `session/load` observation. REQ-DS-13: the catalog projection
// carries the model baseline only — the observed effort currentValue is
// recorded provenance on the binding (`creationCatalog.thinking`) but is
// never seeded as frozen policy; a `catalog.thinking` slot can therefore
// never exist on the frozen half, so nothing below falls back to it.
export const frozenCreationSettings = (binding: {
  readonly creationApplied?: {
    readonly model?: string
    readonly thinking?: string
    readonly receipts?: FrozenAppliedReceipts
  }
  readonly creationCatalog?: {
    readonly source?: "session/new" | "session/load"
    readonly model?: string
    readonly thinking?: string
  }
}): FrozenCreationSettings => ({
  ...(binding.creationApplied === undefined
    ? {}
    : {
      applied: {
        ...(binding.creationApplied.model === undefined ? {} : { model: binding.creationApplied.model }),
        ...(binding.creationApplied.thinking === undefined ? {} : { thinking: binding.creationApplied.thinking }),
      },
      ...(binding.creationApplied.receipts === undefined ? {} : { receipts: binding.creationApplied.receipts }),
    }),
  ...(binding.creationCatalog === undefined ||
    (binding.creationCatalog.source !== undefined && binding.creationCatalog.source !== "session/new")
    ? {}
    : {
      catalog: {
        ...(binding.creationCatalog.model === undefined ? {} : { model: binding.creationCatalog.model }),
      },
    }),
})

// The value a facet's frozen provenance claims — `applied` channels are
// confirmed truth; an unapplied receipt falls back to its recorded
// `requested` value so the drift comparison still names what was asked
// for. SET-16 names this the single owner of the expectation:
// `evaluateContinuationDrift` delegates here and the resume policy names
// the same value — neither side re-expresses the fallback chain.
export const frozenFacetExpected = (frozen: FrozenCreationSettings, facet: SettingsFacet): string | undefined => {
  const receipt = frozen.receipts?.[facet]
  return receipt !== undefined
    ? frozen.applied?.[facet] ?? receipt.applied ?? receipt.requested
    : frozen.applied?.[facet] ?? frozen.catalog?.[facet]
}

// The value a `restore` resolution may write — confirmed channels only
// (applied fields, or the observed creation catalog baseline). A receipt's
// bare `requested` value is never a restore target: it was attempted and
// the foreign side never confirmed it.
export const confirmedFrozenFacet = (frozen: FrozenCreationSettings, facet: SettingsFacet): string | undefined => {
  const receipt = frozen.receipts?.[facet]
  return receipt !== undefined
    ? frozen.applied?.[facet] ?? receipt.applied
    : frozen.applied?.[facet] ?? frozen.catalog?.[facet]
}

// The verdict itself. Per facet, a creation write receipt supersedes the
// pre-write `session/new` catalog baseline: if the write was unconfirmed
// (`applied-unconfirmed`), a later load reporting a value other than
// `requested` contradicts the attempted creation write (`unconfirmed`),
// and a missing claim is `unverified`. Otherwise the frozen value is
// `applied ?? receipt.applied ?? catalog`. Nothing frozen means nothing
// comparable — `unknown` (`no-creation-provenance`), never an exemption.
// `refused` is never produced here — positive disallowance is proven by
// the resume verdict (`evaluateResumeVerdict`, SET-16) against the
// catalog's advertised values, not by a claim comparison.
export const evaluateContinuationDrift = (
  frozen: FrozenCreationSettings,
  reported: ForeignCurrentClaim,
): ContinuationDriftVerdict => {
  const drifts: FacetDrift[] = []
  const unverified: SettingsFacet[] = []
  let tracked = 0
  for (const facet of SETTINGS_FACETS) {
    const expected = frozenFacetExpected(frozen, facet)
    if (expected === undefined) continue
    tracked++
    const claim = reported[facet]
    if (claim === undefined) {
      unverified.push(facet)
      drifts.push({ facet, frozen: expected, reported: "<absent>" })
      continue
    }
    if (claim !== expected) {
      drifts.push({ facet, frozen: expected, reported: claim })
      continue
    }
    const receipt = frozen.receipts?.[facet]
    if (receipt !== undefined && receipt.applied === undefined) {
      unverified.push(facet)
    }
  }
  if (drifts.length > 0) return { kind: "unconfirmed", drifts, unverified }
  if (tracked === 0) return { kind: "unknown", reason: "no-creation-provenance", unverified }
  if (unverified.length > 0) return { kind: "unconfirmed", drifts: [], unverified }
  return { kind: "clean", drifts: [], unverified: [] }
}

// The visible refusal notice — a frozen value the live catalog does not
// advertise genuinely cannot be honoured: both sides are named in text
// the turn's error part carries verbatim. The only verdict that ever
// refuses before a prompt.
export const settingsRefusalMessage = (
  childSessionID: string,
  foreignSessionID: string,
  drifts: readonly FacetDrift[],
  actor: "root" | "child" = "child",
): string =>
  `native delegation: continuation settings refused — ${actor} ${childSessionID} bound foreign session ${foreignSessionID} ` +
  `cannot honour frozen ${drifts.map((drift) => `${drift.facet} "${drift.frozen}"`).join(", ")} — ` +
  `not advertised by the live catalog (currently ${drifts.map((drift) => `${drift.facet} "${drift.reported}"`).join(", ")}); ` +
  `refused before the next task prompt: a positively disallowed setting never runs unconfirmed`

// The inspect-channel composition — frozen fields verbatim plus the honest
// live channels. `current` is only the freshest actual claim the wire
// produced; `serving` only an established turn-level witness; `drift` the
// verdict over the same pair.
export const composeAppliedChannel = (input: {
  readonly frozen?: {
    readonly model?: string
    readonly thinking?: string
    readonly slotIndex?: number
    readonly slotSource?: StoredSlotSource
    readonly receipts?: FrozenAppliedReceipts
  }
  readonly current?: ForeignCurrentClaim
  readonly serving?: { readonly model?: string; readonly thinking?: string; readonly observedAt?: string }
  readonly verdict: ContinuationDriftVerdict
}): CreationAppliedChannel => {
  const current = input.current !== undefined && (input.current.model !== undefined || input.current.thinking !== undefined)
    ? input.current
    : undefined
  const serving = input.serving !== undefined && (input.serving.model !== undefined || input.serving.thinking !== undefined)
    ? input.serving
    : undefined
  return {
    ...(input.frozen?.model === undefined ? {} : { model: input.frozen.model }),
    ...(input.frozen?.thinking === undefined ? {} : { thinking: input.frozen.thinking }),
    ...(input.frozen?.slotIndex === undefined ? {} : { slotIndex: input.frozen.slotIndex }),
    ...(input.frozen?.slotSource === undefined ? {} : { slotSource: input.frozen.slotSource }),
    ...(input.frozen?.receipts === undefined ? {} : { receipts: input.frozen.receipts }),
    ...(current === undefined ? {} : { current }),
    ...(serving === undefined ? {} : { serving }),
    drift: input.verdict.kind,
    ...(input.verdict.kind === "unconfirmed" || input.verdict.kind === "refused" ? { drifted: input.verdict.drifts } : {}),
  }
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0

const isAppliedState = (value: unknown): value is AppliedState =>
  value === "confirmed" || value === "applied-unconfirmed" || value === "misconfirmed"

const RECEIPT_SUBSTITUTIONS: ReadonlyMap<string, ReceiptSubstitution> = new Map<string, ReceiptSubstitution>([
  ["tier-override", "tier-override"],
  ["nearest-higher", "nearest-higher"],
  ["nearest-lower", "nearest-lower"],
  ["same-model-facet", "same-model-facet"],
  ["nearest-higher-facet", "nearest-higher-facet"],
  ["nearest-lower-facet", "nearest-lower-facet"],
])
const RECEIPT_ALIAS_SOURCES: ReadonlyMap<string, ReceiptAliasSource> = new Map<string, ReceiptAliasSource>([
  ["encoded-effort-normalization", "encoded-effort-normalization"],
  ["observed-alias", "observed-alias"],
  ["documented-vendor-mapping", "documented-vendor-mapping"],
])

const decodeFacetReceipt = (raw: unknown): { readonly ok: true; readonly value?: FrozenFacetReceipt } | { readonly ok: false } => {
  if (raw === undefined) return { ok: true }
  if (!isPlainRecord(raw)) return { ok: false }
  if (!isNonEmptyString(raw.requested) || !isAppliedState(raw.appliedState)) return { ok: false }
  if (raw.applied !== undefined && !isNonEmptyString(raw.applied)) return { ok: false }
  if (raw.appliedState === "applied-unconfirmed" && raw.applied !== undefined) return { ok: false }
  if (raw.appliedState !== "applied-unconfirmed" && raw.applied === undefined) return { ok: false }
  const substitution = typeof raw.substitution === "string" ? RECEIPT_SUBSTITUTIONS.get(raw.substitution) : undefined
  const aliasSource = typeof raw.aliasSource === "string" ? RECEIPT_ALIAS_SOURCES.get(raw.aliasSource) : undefined
  // MH-61 extras decode per-field: a legacy or forward-written row keeps
  // decoding when a field is absent or unverifiable — a receipt never
  // fails on extras it cannot prove, and a dropped extra is never
  // invented back.
  return {
    ok: true,
    value: {
      requested: raw.requested,
      ...(raw.applied === undefined ? {} : { applied: raw.applied }),
      appliedState: raw.appliedState,
      ...(isNonEmptyString(raw.actualWireId) ? { actualWireId: raw.actualWireId } : {}),
      ...(isNonEmptyString(raw.resolvedEffort) ? { resolvedEffort: raw.resolvedEffort } : {}),
      ...(substitution === undefined ? {} : { substitution }),
      ...(aliasSource === undefined ? {} : { aliasSource }),
    },
  }
}

export const decodeFrozenAppliedReceipts = (
  raw: unknown,
): { readonly ok: true; readonly value?: FrozenAppliedReceipts } | { readonly ok: false } => {
  if (raw === undefined) return { ok: true }
  if (!isPlainRecord(raw)) return { ok: false }
  const model = decodeFacetReceipt(raw.model)
  const thinking = decodeFacetReceipt(raw.thinking)
  if (!model.ok || !thinking.ok) return { ok: false }
  if (model.value === undefined && thinking.value === undefined) return { ok: false }
  return {
    ok: true,
    value: {
      ...(model.value === undefined ? {} : { model: model.value }),
      ...(thinking.value === undefined ? {} : { thinking: thinking.value }),
    },
  }
}

export const decodeServingWitness = (
  raw: unknown,
  isIsoTimestamp: (value: string) => boolean,
): { readonly ok: true; readonly value?: ServingWitnessRecord } | { readonly ok: false } => {
  if (raw === undefined) return { ok: true }
  if (!isPlainRecord(raw)) return { ok: false }
  if (raw.model !== undefined && !isNonEmptyString(raw.model)) return { ok: false }
  if (raw.thinking !== undefined && !isNonEmptyString(raw.thinking)) return { ok: false }
  if (raw.model === undefined && raw.thinking === undefined) return { ok: false }
  if (typeof raw.observedAt !== "string" || !isIsoTimestamp(raw.observedAt)) return { ok: false }
  return {
    ok: true,
    value: {
      ...(raw.model === undefined ? {} : { model: raw.model }),
      ...(raw.thinking === undefined ? {} : { thinking: raw.thinking }),
      observedAt: raw.observedAt,
    },
  }
}

export const durableBindingCurrent = (binding: {
  readonly creationCatalog?: {
    readonly source: "session/new" | "session/load"
    readonly model?: string
    readonly thinking?: string
  }
  readonly creationApplied?: {
    readonly model?: string
    readonly thinking?: string
    readonly receipts?: FrozenAppliedReceipts
  }
}): ForeignCurrentClaim | undefined => {
  const catalog = binding.creationCatalog?.source === "session/new" ? binding.creationCatalog : undefined
  const applied = binding.creationApplied
  const receipts = applied?.receipts
  const model =
    receipts?.model !== undefined
      ? receipts.model.applied
      : (applied?.model ?? catalog?.model)
  const thinking =
    receipts?.thinking !== undefined
      ? receipts.thinking.applied
      : (applied?.thinking ?? catalog?.thinking)
  return model === undefined && thinking === undefined
    ? undefined
    : {
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
    }
}
