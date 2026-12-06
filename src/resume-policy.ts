// SET-16 (REQ-SETUP-28, REQ-HARN-08, ADR-011/ADR-006/ADR-009): resume
// policy — the pure leaf that compares a freshly loaded catalog against a
// binding's frozen creation settings before the next `session/prompt`.
//
// The contract: a resumed or continued native trajectory PAUSES when a
// required facet's live claim is absent/unconfirmed or positively
// contradicts its frozen value. The caller resolves the pause exactly one
// of four ways, each separately user-confirmed and bound to the pause's
// nonce (a digest of the verdict it answers — a shifted catalog mints a
// different pause, so stale or replayed resolutions never silently write):
// `accept-live` freezes the positively-observed live value (never offered
// on an absent/unconfirmed facet); `restore` performs one confirmed-write
// attempt per drifted facet then re-reads the catalog; `choose-other`
// freezes a catalog-advertised value for one facet; `abort` leaves the
// session paused with zero prompts. A frozen value the live catalog does
// not advertise at all keeps the REQ-HARN-08 named `refused` verdict —
// never converted into a choice. Resume values come only from frozen
// provenance and the live catalog; saved defaults never supply one.
//
// This module is a leaf: data and pure functions only, no I/O.
// Deliberate `node:crypto` over `Bun.CryptoHasher`: the nonce is byte-stable
// provenance input and this leaf stays runtime-portable — no Bun-only API.
import { createHash } from "node:crypto"
import type { StoredSlotSource } from "./continuation-provenance"
import {
  confirmedFrozenFacet,
  evaluateContinuationDrift,
  frozenFacetExpected,
  SETTINGS_FACETS,
  type ContinuationDriftVerdict,
  type FacetDrift,
  type FrozenAppliedReceipts,
  type FrozenCreationSettings,
  type SettingsFacet,
} from "./continuation-provenance"

// The catalog facet shape the policy reads — the same rows the learned
// foreign session catalog carries (`acp-session-core`), projected down to
// the fields a resume verdict needs. `optionId` stays outside: it is a
// write channel detail the driver reads directly off the catalog.
export type ResumeCatalogFacet = {
  readonly currentValue?: string
  readonly values: readonly string[]
}

export type ResumeCatalog = {
  readonly model?: ResumeCatalogFacet
  readonly thinking?: ResumeCatalogFacet
}

// A verdict's unresolved facets — drifted or receipt-unverified, the set a
// resolution must settle before the pause lifts.
export const pausedFacets = (verdict: ContinuationDriftVerdict): readonly SettingsFacet[] => [
  ...new Set<SettingsFacet>([
    ...(verdict.kind === "clean" || verdict.kind === "unknown" ? [] : verdict.drifts.map((drift) => drift.facet)),
    ...verdict.unverified,
  ]),
]

// The resume verdict — `evaluateContinuationDrift`'s claim comparison plus
// the advertised-values check the old restore pass used to prove positive
// disallowance (SET-16 lifts it out of the write pass so a fresh attach
// judges the PRE-restore catalog and never writes without an explicit
// `restore` choice). A frozen facet whose expected value sits outside a
// non-empty advertised `values` list is `refused`; everything else keeps
// the claim-comparison verdict.
export const evaluateResumeVerdict = (
  frozen: FrozenCreationSettings,
  catalog: ResumeCatalog | undefined,
): ContinuationDriftVerdict => {
  const claim = {
    ...(catalog?.model?.currentValue === undefined ? {} : { model: catalog.model.currentValue }),
    ...(catalog?.thinking?.currentValue === undefined ? {} : { thinking: catalog.thinking.currentValue }),
  }
  const evaluated = evaluateContinuationDrift(frozen, claim)
  const expectedModel = frozenFacetExpected(frozen, "model")
  const modelCatalog = catalog?.model
  const modelRefused =
    expectedModel !== undefined &&
    modelCatalog !== undefined &&
    modelCatalog.values.length > 0 &&
    !modelCatalog.values.includes(expectedModel)
  // An effort list read under another restorable model cannot disprove the
  // frozen model's own choices before model restore re-learns it.
  const deferThinkingCheck =
    modelCatalog !== undefined &&
    !modelRefused &&
    modelCatalog.currentValue !== expectedModel
  const refused: FacetDrift[] = []
  for (const facet of SETTINGS_FACETS) {
    if (facet === "thinking" && deferThinkingCheck) continue
    const expected = frozenFacetExpected(frozen, facet)
    const facetCatalog = catalog?.[facet]
    if (expected === undefined || facetCatalog === undefined) continue
    if (facetCatalog.values.length > 0 && !facetCatalog.values.includes(expected)) {
      refused.push({ facet, frozen: expected, reported: facetCatalog.currentValue ?? "<unadvertised>" })
    }
  }
  if (refused.length === 0) return evaluated
  const refusedFacets = new Set(refused.map((drift) => drift.facet))
  return {
    kind: "refused",
    drifts: [
      ...refused,
      ...(evaluated.kind === "clean" || evaluated.kind === "unknown" ? [] : evaluated.drifts.filter((drift) => !refusedFacets.has(drift.facet))),
    ],
    unverified: evaluated.unverified.filter((facet) => !refusedFacets.has(facet)),
  }
}

export const decideContinuationReconciliation = (
  frozen: FrozenCreationSettings,
  catalog: ResumeCatalog | undefined,
): { readonly kind: "checked"; readonly verdict: ContinuationDriftVerdict }
  | { readonly kind: "reassert"; readonly facet: SettingsFacet; readonly target: string } => {
  const verdict = evaluateResumeVerdict(frozen, catalog)
  if (verdict.kind === "unconfirmed") {
    const facet = pausedFacets(verdict)[0]
    if (facet !== undefined) {
      const target = confirmedFrozenFacet(frozen, facet)
      if (target !== undefined && catalog?.[facet]?.values.includes(target)) {
        return { kind: "reassert", facet, target }
      }
    }
  }
  return { kind: "checked", verdict }
}

// The pause nonce — a digest of the verdict the pause names. Same foreign
// session and same drift picture mint the same nonce (stable across a
// restart that re-derives the pause); any catalog or provenance change
// mints a different one, so a resolution that names it is bound to the
// fresh epoch it answered.
export const resumePauseNonce = (foreignSessionID: string, verdict: ContinuationDriftVerdict): string =>
  createHash("sha256")
    .update(JSON.stringify({ session: foreignSessionID, drifts: verdict.kind === "clean" || verdict.kind === "unknown" ? [] : verdict.drifts, unverified: verdict.unverified }))
    .digest("hex")
    .slice(0, 16)

// What the pause offers. `acceptLive` requires EVERY unresolved facet's
// live claim to be positively observed and not positively disallowed —
// an absent or unconfirmed facet never offers it. `restore` lists the
// unresolved facets carrying a confirmed frozen target. `chooseOther`
// lists facets whose catalog row advertises values. `abort` is always on.
export type ResumeOffers = {
  readonly acceptLive: boolean
  readonly restore: readonly { readonly facet: SettingsFacet; readonly target: string }[]
  readonly chooseOther: readonly { readonly facet: SettingsFacet; readonly values: readonly string[] }[]
  readonly abort: true
}

export const resumeOffers = (
  frozen: FrozenCreationSettings,
  verdict: ContinuationDriftVerdict,
  catalog: ResumeCatalog | undefined,
): ResumeOffers => {
  const unresolved = pausedFacets(verdict)
  const acceptLive = unresolved.length > 0 && unresolved.every((facet) => {
    const observed = catalog?.[facet]?.currentValue
    const advertised = catalog?.[facet]?.values ?? []
    return observed !== undefined && (advertised.length === 0 || advertised.includes(observed))
  })
  return {
    acceptLive,
    restore: unresolved.flatMap((facet) => {
      const target = confirmedFrozenFacet(frozen, facet)
      return target === undefined ? [] : [{ facet, target }]
    }),
    chooseOther: unresolved.flatMap((facet) => {
      const values = catalog?.[facet]?.values ?? []
      return values.length === 0 ? [] : [{ facet, values }]
    }),
    abort: true,
  }
}

// The visible pause notice the caller reads — per unresolved facet the
// frozen value, the reported claim, and what the live catalog advertises;
// then the exact control grammar and offered choices.
export const resumePauseMessage = (input: {
  readonly actor: "root" | "child"
  readonly childSessionID: string
  readonly foreignSessionID: string
  readonly frozen: FrozenCreationSettings
  readonly verdict: ContinuationDriftVerdict
  readonly catalog: ResumeCatalog | undefined
  readonly offers: ResumeOffers
  readonly nonce: string
}): string => {
  const facets = pausedFacets(input.verdict)
  const driftByFacet = new Map(
    input.verdict.kind === "clean" || input.verdict.kind === "unknown" ? [] : input.verdict.drifts.map((drift) => [drift.facet, drift] as const),
  )
  const lines = facets.map((facet) => {
    const drift = driftByFacet.get(facet)
    const frozen = drift?.frozen ?? frozenFacetExpected(input.frozen, facet)
    const reported = drift?.reported ?? input.catalog?.[facet]?.currentValue ?? "<absent>"
    const advertised = input.catalog?.[facet]?.values ?? []
    return `  ${facet}: frozen "${frozen}", reported "${reported}"${advertised.length > 0 ? `; advertised: ${advertised.join(", ")}` : "; advertises no values"}`
  })
  const offered = [
    ...(input.offers.acceptLive ? ["accept-live"] : []),
    ...(input.offers.restore.length > 0 ? ["restore"] : []),
    ...(input.offers.chooseOther.length > 0 ? ["choose-other"] : []),
    "abort",
  ]
  const withheld = input.offers.acceptLive ? "" : ` — accept-live withheld: not every frozen facet is positively observed`
  const row = (payload: string): string => `  <native-resume>${payload}</native-resume>`
  const rows = [
    ...(input.offers.acceptLive ? [row(`{"pause":"${input.nonce}","choice":"accept-live"}`)] : []),
    ...(input.offers.restore.length > 0 ? [row(`{"pause":"${input.nonce}","choice":"restore"}`)] : []),
    ...input.offers.chooseOther.map((offer) =>
      row(`{"pause":"${input.nonce}","choice":"choose-other","facet":"${offer.facet}","value":"<one of: ${offer.values.join(", ")}>"}`)),
    row(`{"pause":"${input.nonce}","choice":"abort"}`),
  ]
  return `native delegation: continuation paused — ${input.actor} ${input.childSessionID} bound foreign session ${input.foreignSessionID} cannot confirm its frozen settings before the next task prompt\n` +
    `${lines.join("\n")}\n` +
    `resolve by sending exactly one control message to this ${input.actor} session — one of these rows verbatim:\n` +
    `${rows.join("\n")}\n` +
    `offered: ${offered.join(", ")}${withheld}\n` +
    `pause: ${input.nonce}`
}

// The `creationApplied` merge a confirmed resolution freezes — the facet's
// new bound value plus a confirmed receipt naming what the resolution
// requested and what the live catalog confirmed.
export const refrozenApplied = (
  applied: {
    readonly model?: string
    readonly thinking?: string
    readonly thinkingCleared?: true
    readonly slotIndex?: number
    readonly slotSource?: StoredSlotSource
    readonly receipts?: FrozenAppliedReceipts
  } | undefined,
  facet: SettingsFacet,
  value: string,
) => {
  const { thinkingCleared, ...rest } = applied ?? {}
  return {
    ...rest,
    ...(facet === "thinking" || thinkingCleared !== true ? {} : { thinkingCleared }),
    [facet]: value,
    receipts: { ...(applied?.receipts ?? {}), [facet]: { requested: value, applied: value, appliedState: "confirmed" as const } },
  }
}
