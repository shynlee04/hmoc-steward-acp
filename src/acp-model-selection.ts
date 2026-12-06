import type { ReceiptAliasSource, ReceiptSubstitution } from "./continuation-provenance"
import { acpErrorFacts, asRecord, asString } from "./acp-session-catalog"
import { TERMINAL_FAILURE_CLASSES } from "./wire-dialect"
import type { HarnessProfile } from "./harness-profile"

export type ModelSelectionAliasSource = ReceiptAliasSource

export type ModelSelectionSubstitution = ReceiptSubstitution

export type ModelSelectionUnsupportedReason =
  // The concrete id is not advertised and no evidence form names it.
  | "unadvertised-model"
  // The bare stem is not advertised while `<stem>-<tier>` siblings are —
  // it could mean any tier and no evidenced unique default exists.
  | "ambiguous-stem"
  // The requested effort is outside the verified effort vocabulary and no
  // advertised stem's own effort facet can carry it.
  | "unknown-effort"
  // Every ladder rung missed: no exact tier row, no stem facet path, and
  // no higher or lower sibling tier advertised.
  | "unadvertised-effort"

// The one canonical effort claim a successful resolution mints, derived
// once from the resolution rung plus the deliberate explicit `#variant`:
// `facet` — the effort facet itself must carry the value (a strict claim:
// an absent facet or unadvertised value refuses); `id-encoded` — the tier
// rides the applied model id (a tolerant claim: it never fabricates an
// applied-effort facet write). A bare encoded-tier request mints no claim
// — its tier stays `resolvedEffort` provenance, never a facet expectation.
export type ModelSelectionEffortClaim = {
  readonly value: string
  readonly kind: "facet" | "id-encoded"
}

export type ModelSelectionOutcome =
  | {
    readonly kind: "exact"
    readonly wireModelId: string
    // The effort this selection resolves to: the tier encoded in the
    // applied id, or the `effortViaFacet` value when the facet carries it.
    readonly resolvedEffort?: string
    // The effort value a caller must write onto the session's effort facet
    // — set only when resolution ran through the same-model facet path;
    // an id-encoded effort needs no facet write.
    readonly effortViaFacet?: string
    readonly effortClaim?: ModelSelectionEffortClaim
  }
  | {
    readonly kind: "alias"
    readonly wireModelId: string
    readonly resolvedEffort?: string
    readonly effortViaFacet?: string
    readonly effortClaim?: ModelSelectionEffortClaim
    readonly aliasSource: ModelSelectionAliasSource
  }
  | {
    readonly kind: "substituted"
    readonly wireModelId: string
    readonly requestedEffort: string
    readonly resolvedEffort: string
    readonly effortViaFacet?: string
    readonly effortClaim?: ModelSelectionEffortClaim
    readonly substitution: ModelSelectionSubstitution
  }
  | {
    readonly kind: "unsupported"
    readonly reason: ModelSelectionUnsupportedReason
    readonly requestedEffort?: string
  }

// The resolution minus its refusal: the outcome a `refused` verdict
// excludes — every field a successful pick carries is readable without
// re-narrowing at the receipt/note seams.
export type ModelSelectionSuccess = Exclude<ModelSelectionOutcome, { readonly kind: "unsupported" }>

// The longest matching `<stem>-<tier>` split under the verified
// vocabulary — `xhigh` outranks `high` as a suffix, so longest wins.
const splitEncodedTier = (
  id: string,
  vocabulary: readonly string[],
): { readonly stem: string; readonly tier: string } | undefined => {
  let best: { readonly stem: string; readonly tier: string } | undefined
  for (const tier of vocabulary) {
    if (!id.endsWith(`-${tier}`) || id.length <= tier.length + 1) continue
    if (best === undefined || tier.length > best.tier.length) {
      best = { stem: id.slice(0, -(tier.length + 1)), tier }
    }
  }
  return best
}

// The carrier-decode opacity guard (decision 144): a `<stem>-<tier>` id
// backs a native family only when the tier marker appears EXACTLY once —
// terminal. A stem embedding another vocabulary segment (`fusion-…-
// medium-…-high`) is a composite/opaque wire id, never a family alias;
// it stays verbatim rather than being blind-stripped. This is a grammar
// rule over the verified vocabulary, not a per-model table.
export const splitEffortCarrier = (
  id: string,
  vocabulary: readonly string[],
): { readonly stem: string; readonly tier: string } | undefined => {
  const split = splitEncodedTier(id, vocabulary)
  if (split === undefined) return undefined
  for (const segment of split.stem.split("-")) {
    if (vocabulary.includes(segment)) return undefined
  }
  return split
}

// The clean `<stem>-<tier>` siblings of a stem under the verified
// vocabulary — the carrier candidates a derived family may read. Opaque
// ids never qualify (the fusion guard above), and the stem's own row is
// excluded by construction (`splitEffortCarrier` requires a suffix).
const effortCarrierSiblings = (
  stem: string,
  advertisedModelIds: readonly string[],
  vocabulary: readonly string[],
): readonly string[] =>
  advertisedModelIds.filter((id) => splitEffortCarrier(id, vocabulary)?.stem === stem)

// `advertisedEffortChoices` feeds the same-model facet rung only. A flat
// array names a session-level effort facet (the same choices for every
// model); a function answers the choices of the one row the facet write
// would land on, so a per-model catalog can never attribute another
// row's variants to the stem the ladder actually checks.
export const resolveModelSelection = (
  profile: Pick<HarnessProfile, "effortVocabulary" | "effortSelection" | "documentedModelAliases" | "parameterizedModelPicker">,
  requestedModelId: string,
  explicitEffort: string | undefined,
  advertisedModelIds: readonly string[],
  advertisedEffortChoices?: readonly string[] | ((modelId: string) => readonly string[] | undefined),
): ModelSelectionOutcome => {
  const outcome = resolveModelSelectionOutcome(
    profile,
    requestedModelId,
    explicitEffort,
    advertisedModelIds,
    advertisedEffortChoices,
  )
  if (explicitEffort === undefined || outcome.kind === "unsupported") return outcome
  const effortClaim: ModelSelectionEffortClaim | undefined =
    outcome.effortViaFacet !== undefined
      ? { value: outcome.effortViaFacet, kind: "facet" }
      : outcome.resolvedEffort !== undefined
        ? { value: outcome.resolvedEffort, kind: "id-encoded" }
        : undefined
  return effortClaim === undefined ? outcome : { ...outcome, effortClaim }
}

// Ladder rung 2, carrier arm (MH-63/Plan 19): on a carrier+facet wire the
// requested id IS the model row — a tier-suffixed request whose own row is
// advertised resolves its effort against THAT row's advertised facet
// choices, never against the bare grammar stem (which Devin never
// advertises) and never a sibling's menu. The carrier's own choices rank
// under the same verified vocabulary — exact first, then nearest-higher,
// then nearest-lower, all as facet writes on the same model row. Returns
// undefined when the carrier's facet cannot carry the effort at all: the
// stem arm and the sibling ladder own the remaining paths, and the
// requested row itself is excluded from that walk — re-resolving onto the
// tier it already encodes would be a silent collapse.
const resolveCarrierFacetArm = (
  vocabulary: readonly string[],
  requestedModelId: string,
  explicitEffort: string,
  effortRanked: boolean,
  carrierChoices: readonly string[] | undefined,
): ModelSelectionOutcome | undefined => {
  if (carrierChoices === undefined) return undefined
  if (carrierChoices.includes(explicitEffort)) {
    return {
      kind: "exact",
      wireModelId: requestedModelId,
      resolvedEffort: explicitEffort,
      effortViaFacet: explicitEffort,
    }
  }
  if (!effortRanked) {
    return { kind: "unsupported", reason: "unknown-effort", requestedEffort: explicitEffort }
  }
  const carrierRank = vocabulary.indexOf(explicitEffort)
  for (let i = carrierRank + 1; i < vocabulary.length; i++) {
    if (carrierChoices.includes(vocabulary[i]!)) {
      return {
        kind: "substituted",
        wireModelId: requestedModelId,
        requestedEffort: explicitEffort,
        resolvedEffort: vocabulary[i]!,
        effortViaFacet: vocabulary[i]!,
        substitution: "nearest-higher-facet",
      }
    }
  }
  for (let i = carrierRank - 1; i >= 0; i--) {
    if (carrierChoices.includes(vocabulary[i]!)) {
      return {
        kind: "substituted",
        wireModelId: requestedModelId,
        requestedEffort: explicitEffort,
        resolvedEffort: vocabulary[i]!,
        effortViaFacet: vocabulary[i]!,
        substitution: "nearest-lower-facet",
      }
    }
  }
  return undefined
}

const resolveStrictFacetSelection = (
  profile: Pick<HarnessProfile, "effortVocabulary" | "documentedModelAliases">,
  requestedModelId: string,
  explicitEffort: string | undefined,
  advertised: ReadonlySet<string>,
  advertisedEffortChoices?: readonly string[] | ((modelId: string) => readonly string[] | undefined),
): ModelSelectionOutcome => {
  if (explicitEffort === undefined) {
    if (advertised.has(requestedModelId)) {
      return { kind: "exact", wireModelId: requestedModelId }
    }
    const documented = profile.documentedModelAliases?.[requestedModelId]
    if (documented !== undefined && advertised.has(documented)) {
      return { kind: "alias", wireModelId: documented, aliasSource: "documented-vendor-mapping" }
    }
    return { kind: "unsupported", reason: "unadvertised-model" }
  }
  if (!advertised.has(requestedModelId)) {
    return { kind: "unsupported", reason: "unadvertised-model", requestedEffort: explicitEffort }
  }
  const facetChoices =
    typeof advertisedEffortChoices === "function"
      ? advertisedEffortChoices(requestedModelId)
      : advertisedEffortChoices
  if (facetChoices !== undefined && facetChoices.includes(explicitEffort)) {
    return {
      kind: "exact",
      wireModelId: requestedModelId,
      resolvedEffort: explicitEffort,
      effortViaFacet: explicitEffort,
    }
  }
  if (profile.effortVocabulary !== undefined && !profile.effortVocabulary.includes(explicitEffort)) {
    return { kind: "unsupported", reason: "unknown-effort", requestedEffort: explicitEffort }
  }
  return { kind: "unsupported", reason: "unadvertised-effort", requestedEffort: explicitEffort }
}

const resolveModelSelectionOutcome = (
  profile: Pick<HarnessProfile, "effortVocabulary" | "effortSelection" | "documentedModelAliases" | "parameterizedModelPicker">,
  requestedModelId: string,
  explicitEffort: string | undefined,
  advertisedModelIds: readonly string[],
  advertisedEffortChoices?: readonly string[] | ((modelId: string) => readonly string[] | undefined),
): ModelSelectionOutcome => {
  const advertised = new Set(advertisedModelIds)
  if (profile.effortSelection === "strict-facet") {
    return resolveStrictFacetSelection(profile, requestedModelId, explicitEffort, advertised, advertisedEffortChoices)
  }
  const vocabulary = profile.effortVocabulary
  const split = vocabulary === undefined ? undefined : splitEncodedTier(requestedModelId, vocabulary)
  const stem = split?.stem ?? requestedModelId
  const impliedTier = split?.tier

  if (explicitEffort === undefined) {
    if (advertised.has(requestedModelId)) {
      return {
        kind: "exact",
        wireModelId: requestedModelId,
        ...(impliedTier === undefined ? {} : { resolvedEffort: impliedTier }),
      }
    }
    const documented = profile.documentedModelAliases?.[requestedModelId]
    if (documented !== undefined && advertised.has(documented)) {
      const targetTier = vocabulary === undefined ? undefined : splitEncodedTier(documented, vocabulary)?.tier
      return {
        kind: "alias",
        wireModelId: documented,
        ...(targetTier === undefined ? {} : { resolvedEffort: targetTier }),
        aliasSource: "documented-vendor-mapping",
      }
    }
    // Decision-144 bare family: an unadvertised stem backed by exactly one
    // clean carrier carrying observed facet evidence resolves THROUGH that
    // carrier — the public family spelling binds the internal wire id with
    // no facet write and no fabricated effort; the carrier's own encoded
    // tier is honest resolved provenance. Two or more carriers, absent
    // evidence, or an opaque composite admit nothing — the stem stays
    // unpublished and names its refusal below.
    if (impliedTier === undefined && vocabulary !== undefined) {
      const carriers = effortCarrierSiblings(requestedModelId, advertisedModelIds, vocabulary)
      if (carriers.length === 1) {
        const carrierId = carriers[0]!
        const carrierChoices =
          typeof advertisedEffortChoices === "function"
            ? advertisedEffortChoices(carrierId)
            : advertisedEffortChoices
        if (carrierChoices !== undefined && carrierChoices.length > 0) {
          return {
            kind: "alias",
            wireModelId: carrierId,
            resolvedEffort: splitEncodedTier(carrierId, vocabulary)!.tier,
            aliasSource: "observed-alias",
          }
        }
      }
    }
    const ambiguous =
      impliedTier === undefined &&
      vocabulary !== undefined &&
      effortCarrierSiblings(requestedModelId, advertisedModelIds, vocabulary).length > 0
    return { kind: "unsupported", reason: ambiguous ? "ambiguous-stem" : "unadvertised-model" }
  }

  // A profile without a verified effort vocabulary has no tier grammar:
  // `#variant` resolves through the same-model effort facet only, with
  // the downstream advertised check owning the refusal vocabulary.
  if (vocabulary === undefined) {
    if (profile.parameterizedModelPicker === true) {
      for (const paramKey of ["thinking", "effort", "reasoning"] as const) {
        const parameterized = `${requestedModelId}[${paramKey}=${explicitEffort}]`
        if (advertised.has(parameterized)) {
          return {
            kind: "alias",
            wireModelId: parameterized,
            resolvedEffort: explicitEffort,
            aliasSource: "encoded-effort-normalization",
          }
        }
      }
    }
    return advertised.has(requestedModelId)
      ? { kind: "exact", wireModelId: requestedModelId, resolvedEffort: explicitEffort, effortViaFacet: explicitEffort }
      : { kind: "unsupported", reason: "unadvertised-model", requestedEffort: explicitEffort }
  }
  const effortRanked = vocabulary.includes(explicitEffort)
  // Ladder rung 1: the exact advertised `<stem>-<effort>` id — exact beats
  // every inferred path.
  if (effortRanked) {
    const encoded = `${stem}-${explicitEffort}`
    if (advertised.has(encoded)) {
      if (encoded === requestedModelId) {
        return { kind: "exact", wireModelId: encoded, resolvedEffort: explicitEffort }
      }
      if (impliedTier !== undefined) {
        return {
          kind: "substituted",
          wireModelId: encoded,
          requestedEffort: explicitEffort,
          resolvedEffort: explicitEffort,
          substitution: "tier-override",
        }
      }
      return {
        kind: "alias",
        wireModelId: encoded,
        resolvedEffort: explicitEffort,
        aliasSource: "encoded-effort-normalization",
      }
    }
  }
  if (impliedTier !== undefined && advertised.has(requestedModelId)) {
    const carrierChoices =
      typeof advertisedEffortChoices === "function"
        ? advertisedEffortChoices(requestedModelId)
        : advertisedEffortChoices
    const carrierOutcome = resolveCarrierFacetArm(vocabulary, requestedModelId, explicitEffort, effortRanked, carrierChoices)
    if (carrierOutcome !== undefined) return carrierOutcome
  }
  // Ladder rung 2, stem arm: the verified same-model facet path — a stem
  // that is itself advertised and whose effort facet advertises the value.
  // A tier-suffixed request never claims facet equivalence on itself; it
  // may land on its advertised stem instead. The choices consulted belong
  // to the one row the facet write would land on — never a sibling row's.
  const facetChoices =
    typeof advertisedEffortChoices === "function"
      ? advertisedEffortChoices(impliedTier === undefined ? requestedModelId : stem)
      : advertisedEffortChoices
  if (
    (impliedTier === undefined && advertised.has(requestedModelId) || impliedTier !== undefined && advertised.has(stem)) &&
    facetChoices !== undefined &&
    facetChoices.includes(explicitEffort)
  ) {
    if (impliedTier === undefined) {
      return {
        kind: "exact",
        wireModelId: requestedModelId,
        resolvedEffort: explicitEffort,
        effortViaFacet: explicitEffort,
      }
    }
    return {
      kind: "substituted",
      wireModelId: stem,
      requestedEffort: explicitEffort,
      resolvedEffort: explicitEffort,
      effortViaFacet: explicitEffort,
      substitution: "same-model-facet",
    }
  }
  // Decision-144 family arm: an unadvertised stem backed by exactly one
  // clean carrier carrying observed facet evidence resolves `#<effort>`
  // through THAT carrier's own verified facet ladder — exact, then
  // nearest-higher, then nearest-lower, all as facet writes on the same
  // carrier row. The public family spelling binds the internal wire id:
  // an exact facet hit reports `alias` (never `exact` — the applied wire
  // id differs from the requested id and receipts must name it); facet
  // substitutions keep their own truthful names. No carrier evidence
  // leaves the stem unpublished — it refuses `ambiguous-stem`, never a
  // silent nearest-lower collapse.
  if (impliedTier === undefined && !advertised.has(requestedModelId)) {
    const carriers = effortCarrierSiblings(requestedModelId, advertisedModelIds, vocabulary)
    if (carriers.length === 1) {
      const carrierId = carriers[0]!
      const carrierChoices =
        typeof advertisedEffortChoices === "function"
          ? advertisedEffortChoices(carrierId)
          : advertisedEffortChoices
      const familyOutcome = resolveCarrierFacetArm(vocabulary, carrierId, explicitEffort, effortRanked, carrierChoices)
      if (familyOutcome !== undefined) {
        return familyOutcome.kind === "exact"
          ? {
            kind: "alias",
            wireModelId: carrierId,
            resolvedEffort: familyOutcome.resolvedEffort,
            ...(familyOutcome.effortViaFacet === undefined ? {} : { effortViaFacet: familyOutcome.effortViaFacet }),
            aliasSource: "encoded-effort-normalization",
          }
          : familyOutcome
      }
      if (!effortRanked) {
        return { kind: "unsupported", reason: "unknown-effort", requestedEffort: explicitEffort }
      }
      return { kind: "unsupported", reason: "ambiguous-stem", requestedEffort: explicitEffort }
    }
  }
  if (!effortRanked) {
    return { kind: "unsupported", reason: "unknown-effort", requestedEffort: explicitEffort }
  }
  // Ladder rungs 3–4: nearest-higher then nearest-lower advertised sibling
  // tier under the verified rank. The requested row is never a candidate:
  // when it encodes a different tier than the effort asked for, landing on
  // itself would silently collapse the deliberate variant into its own
  // encoded tier (MH-63). Only a clean carrier counts as a sibling — an
  // opaque composite id is never decomposed into a family tier.
  const rank = vocabulary.indexOf(explicitEffort)
  for (let i = rank + 1; i < vocabulary.length; i++) {
    const candidate = `${stem}-${vocabulary[i]}`
    if (candidate !== requestedModelId && advertised.has(candidate) && splitEffortCarrier(candidate, vocabulary) !== undefined) {
      return {
        kind: "substituted",
        wireModelId: candidate,
        requestedEffort: explicitEffort,
        resolvedEffort: vocabulary[i]!,
        substitution: "nearest-higher",
      }
    }
  }
  for (let i = rank - 1; i >= 0; i--) {
    const candidate = `${stem}-${vocabulary[i]}`
    if (candidate !== requestedModelId && advertised.has(candidate) && splitEffortCarrier(candidate, vocabulary) !== undefined) {
      return {
        kind: "substituted",
        wireModelId: candidate,
        requestedEffort: explicitEffort,
        resolvedEffort: vocabulary[i]!,
        substitution: "nearest-lower",
      }
    }
  }
  // The ladder exhausted. When the stem itself has zero advertised presence
  // — neither the stem row nor any clean `<stem>-<tier>` sibling — the
  // missing thing is the model, not the effort; a stem that resolves but
  // cannot place the requested effort refuses `unadvertised-effort`.
  const stemAdvertised =
    advertised.has(stem) ||
    effortCarrierSiblings(stem, advertisedModelIds, vocabulary).length > 0
  return stemAdvertised
    ? { kind: "unsupported", reason: "unadvertised-effort", requestedEffort: explicitEffort }
    : { kind: "unsupported", reason: "unadvertised-model", requestedEffort: explicitEffort }
}

export type ReconciledCatalogModelTarget =
  | {
    readonly ok: true
    // The encoded-tier grammar stem the resolved id participates in —
    // `<stem>` of `<stem>-<tier>` — so the caller's session-level
    // thinking-facet check still applies across sibling tier rows. It is
    // grammar data, never a declared family.
    readonly grammarStem?: string
    readonly wireModelId: string
    readonly effectiveEffort?: string
  }
  | {
    readonly ok: false
    readonly reason: ModelSelectionUnsupportedReason
  }

// The stale-config verdict's reconcile surface (delegation setup steps):
// the same `resolveModelSelection` ladder, projected onto the legacy
// `wireModelId`/`effectiveEffort` shape. `grammarStem` is set whenever the
// id participates in the encoded-tier grammar so the caller's global
// thinking-facet check still applies; `effectiveEffort` carries only a
// facet-path effort — an id-encoded tier needs no facet membership proof.
export const reconcileCatalogModelWithEffort = (
  profile: Pick<HarnessProfile, "effortVocabulary" | "effortSelection" | "documentedModelAliases" | "parameterizedModelPicker">,
  requestedModelId: string,
  explicitEffort: string | undefined,
  advertisedModelIds: readonly string[],
  advertisedThinkingChoices?: readonly string[],
): ReconciledCatalogModelTarget => {
  const outcome = resolveModelSelection(
    profile,
    requestedModelId,
    explicitEffort,
    advertisedModelIds,
    advertisedThinkingChoices,
  )
  if (outcome.kind === "unsupported") return { ok: false, reason: outcome.reason }
  const split =
    profile.effortSelection === "strict-facet" || profile.effortVocabulary === undefined
      ? undefined
      : splitEncodedTier(requestedModelId, profile.effortVocabulary)
  const grammarStem =
    profile.effortSelection === "strict-facet"
      ? undefined
      : split !== undefined || outcome.kind !== "exact"
        ? split === undefined
          ? requestedModelId
          : split.stem
        : undefined
  return {
    ok: true,
    ...(grammarStem === undefined ? {} : { grammarStem }),
    wireModelId: outcome.wireModelId,
    ...(outcome.effortViaFacet === undefined ? {} : { effectiveEffort: outcome.effortViaFacet }),
  }
}

// --- MCP server sanitization & forwarding (WF-20) ------------------------------

// Wire-shape MCP server entries. Stdio entries carry `command`; remote
// entries carry `type: "http" | "sse"` + `url`. Input accepts env/headers
// either as `Record<string,string>` or `Array<{name,value}>`; output is
// always the ACP wire array-of-pairs form.
export type McpServerEntry =
  | {
    readonly type?: "stdio"
    readonly name: string
    readonly command: string
    readonly args?: readonly string[]
    readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }> | Record<string, string>
  }
  | {
    readonly type: "http" | "sse"
    readonly name: string
    readonly url: string
    readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }> | Record<string, string>
  }

export interface SanitizedMcpStdio {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export interface SanitizedMcpRemote {
  readonly type: "http" | "sse"
  readonly name: string
  readonly url: string
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export type SanitizedMcpServer = SanitizedMcpStdio | SanitizedMcpRemote

export type McpSanitizeResult =
  | { readonly kind: "ok"; readonly servers: ReadonlyArray<SanitizedMcpServer> }
  | { readonly kind: "invalid"; readonly detail: string }

type McpPairKind = "headers" | "env"

// Raw control characters never ride a header or env pair: CR/LF would let a
// caller smuggle a second header or env entry through the wire.
const PAIR_CONTROL_CHARACTERS = /[\r\n\0\p{Cc}]/u
// RFC 7230 field-name token — the only spelling an HTTP header name may use.
const HTTP_FIELD_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

const pairNameAccepted = (kind: McpPairKind, name: string): boolean => {
  if (name.length === 0 || PAIR_CONTROL_CHARACTERS.test(name)) return false
  return kind === "headers" ? HTTP_FIELD_NAME_TOKEN.test(name) : !name.includes("=")
}

const pairsFrom = (
  value: unknown,
  kind: McpPairKind,
): ReadonlyArray<{ readonly name: string; readonly value: string }> | "invalid" => {
  if (value === undefined) return []
  if (Array.isArray(value)) {
    const pairs: { name: string; value: string }[] = []
    for (const entry of value) {
      const record = asRecord(entry)
      const name = asString(record?.name)
      const entryValue = record === undefined ? undefined : record.value
      if (name === undefined || !pairNameAccepted(kind, name) || typeof entryValue !== "string") return "invalid"
      if (PAIR_CONTROL_CHARACTERS.test(entryValue)) return "invalid"
      pairs.push({ name, value: entryValue })
    }
    return pairs
  }
  const record = asRecord(value)
  if (record === undefined) return "invalid"
  const pairs: { name: string; value: string }[] = []
  for (const [name, entryValue] of Object.entries(record)) {
    if (!pairNameAccepted(kind, name) || typeof entryValue !== "string") return "invalid"
    if (PAIR_CONTROL_CHARACTERS.test(entryValue)) return "invalid"
    pairs.push({ name, value: entryValue })
  }
  return pairs
}

// The remote MCP transport boundary: whitespace/control characters are
// refused before URL normalization can strip them, only http(s) survives,
// and credentials never reach a wire URL.
const httpServerUrlAccepted = (url: string): boolean => {
  if (/[\s\p{Cc}]/u.test(url)) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  return (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.username === "" &&
    parsed.password === ""
  )
}

/**
 * Sanitize the caller's explicit MCP server list for `session/new` /
 * `session/load`. Absent input defaults to `[]`. Every entry must be a
 * supported wire form — stdio `{name, command, args?, env?}` or remote
 * `{type:"http"|"sse", name, url, headers?}`; malformed or remote entries
 * without the advertised capability refuse BEFORE any session request is
 * issued. No implicit host MCP scrape ever enters through here.
 */
export const resolveSanitizedMcpServers = (
  entries: unknown,
  capabilities?: { readonly http?: boolean; readonly sse?: boolean; readonly omitStdio?: boolean },
): McpSanitizeResult => {
  if (entries === undefined) return { kind: "ok", servers: [] }
  if (!Array.isArray(entries)) return { kind: "invalid", detail: "mcpServers is not an array" }
  if (entries.length === 0) return { kind: "ok", servers: [] }
  const servers: SanitizedMcpServer[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const record = asRecord(entry)
    if (record === undefined) return { kind: "invalid", detail: "mcpServers entry is not an object" }
    const name = asString(record.name)
    if (name === undefined || name.length === 0) return { kind: "invalid", detail: "mcpServers entry has no non-empty name" }
    if (seen.has(name)) return { kind: "invalid", detail: `duplicate mcpServers name ${JSON.stringify(name)}` }
    seen.add(name)
    const type = asString(record.type)
    if (type === "http" || type === "sse") {
      if (type === "http" && capabilities?.http !== true) {
        return { kind: "invalid", detail: `mcpServers entry ${JSON.stringify(name)} requires the http MCP capability, which the engine did not advertise` }
      }
      if (type === "sse" && capabilities?.sse !== true) {
        return { kind: "invalid", detail: `mcpServers entry ${JSON.stringify(name)} requires the sse MCP capability, which the engine did not advertise` }
      }
      const url = asString(record.url)
      if (url === undefined || !httpServerUrlAccepted(url)) {
        return { kind: "invalid", detail: `mcpServers entry ${JSON.stringify(name)} has no valid http(s) url` }
      }
      const headers = pairsFrom(record.headers, "headers")
      if (headers === "invalid") return { kind: "invalid", detail: `mcpServers entry ${JSON.stringify(name)} has invalid headers` }
      servers.push({ type, name, url, headers })
      continue
    }
    if (type !== undefined && type !== "stdio") {
      return { kind: "invalid", detail: `mcpServers entry ${JSON.stringify(name)} has unsupported type ${JSON.stringify(type)}` }
    }
    // Validate the stdio shape before `omitStdio` can drop it: a malformed
    // entry must refuse pre-session, never vanish silently.
    const command = asString(record.command)
    if (command === undefined || command.length === 0) {
      return { kind: "invalid", detail: `mcpServers entry ${JSON.stringify(name)} has no non-empty command` }
    }
    let args: readonly string[] = []
    if (record.args !== undefined) {
      if (!Array.isArray(record.args) || !record.args.every((arg) => typeof arg === "string")) {
        return { kind: "invalid", detail: `mcpServers entry ${JSON.stringify(name)} args is not a string array` }
      }
      args = record.args as readonly string[]
    }
    const env = pairsFrom(record.env, "env")
    if (env === "invalid") return { kind: "invalid", detail: `mcpServers entry ${JSON.stringify(name)} has invalid env` }
    if (capabilities?.omitStdio === true) continue
    servers.push({ name, command, args, env })
  }
  return { kind: "ok", servers }
}

// --- Session-load error classification ----------------------------------------

export type SessionLoadErrorKind =
  | "not-found"
  | "cross-account-or-store-mismatch"
  | "invalid-params"
  | "transient-or-transport"

export interface SessionLoadErrorClassification {
  readonly kind: SessionLoadErrorKind
  // True when the boundary verdict or the message facts say retrying this
  // session id is futile (store/account mismatch, not-found, permanent
  // code, terminal failure class).
  readonly isTerminalLoadFailure: boolean
  readonly isCrossAccountOrStoreError: boolean
  readonly code?: number
  readonly message: string
}

const CROSS_ACCOUNT_PATTERN =
  /gemini_home|cross[- ]account|not belong to the current account|different account|not found in the current|session store|store mismatch|unauthorized|forbidden|access denied|permission denied|invalid session|corrupt/i
const NOT_FOUND_PATTERN = /\bsession\b[^.!]*\bnot found\b|\bnot found\b|does not exist|no such session|no recorded trajectory|deleted in another client/i

/**
 * The shared session-load error classifier. Operation-qualified semantics
 * ride through the `AcpError` facts (code, `operation`, `terminal`,
 * `failureClass`, `permanentFailure`, `userMessage`/`wireMessage`); the
 * message pattern table is a fallback for engines that answer plain
 * errors. The native delegation driver and diagnostics consume this —
 * neither re-implements the pattern table.
 */
export const classifySessionLoadError = (error: unknown): SessionLoadErrorClassification => {
  const facts = acpErrorFacts(error)
  const message = error instanceof Error ? error.message : String(error)
  const wireText = facts === undefined
    ? message
    : `${facts.wireMessage ?? message} ${facts.userMessage ?? ""}`.trim()
  const code = facts?.code
  const text = `${wireText} ${message}`

  // The cross-account/store verdict is load-scope evidence: a retained
  // `operation` fact naming any other method (connect/new/prompt/mode/
  // model) disqualifies it even when the code or message matches the
  // store-mismatch table, so a non-load describeError never recommends
  // re-auth/session-repick for a non-load failure. An absent operation
  // keeps the message/code fallback; only this classification is gated.
  const loadScopeOperation = facts?.operation === undefined || facts.operation === "load"
  // FB-04: a dialect that positively identified this load failure as a missing
  // conversation outranks the generic `-32002` store-mismatch shortcut. The
  // verdict is dialect-owned and load-scoped; every other harness keeps the
  // message/code fallback untouched.
  const dialectNotFound = loadScopeOperation && facts?.loadFailure === "not-found"
  const crossAccount = loadScopeOperation && !dialectNotFound && (CROSS_ACCOUNT_PATTERN.test(text) || (code === -32002))
  const notFound = !crossAccount && (dialectNotFound || NOT_FOUND_PATTERN.test(text))
  const invalidParams = !crossAccount && !notFound && (code === -32602 || facts?.permanentFailure === "invalid request")

  const kind: SessionLoadErrorKind = crossAccount
    ? "cross-account-or-store-mismatch"
    : notFound
      ? "not-found"
      : invalidParams
        ? "invalid-params"
        : "transient-or-transport"

  const terminalByFacts =
    facts !== undefined &&
    (facts.terminal === true || facts.permanentFailure !== undefined ||
      (facts.failureClass !== undefined && TERMINAL_FAILURE_CLASSES.has(facts.failureClass)))

  return {
    kind,
    isTerminalLoadFailure: kind !== "transient-or-transport" || terminalByFacts,
    isCrossAccountOrStoreError: crossAccount,
    ...(code === undefined ? {} : { code }),
    message: facts === undefined ? message : (facts.userMessage ?? facts.wireMessage ?? message),
  }
}

// --- Normalized tool targets ----------------------------------------------------

/**
 * One pass over a tool_call(-_update)-shaped event's path claims:
 * `locations` entries (records `{path}` or bare strings) win first, then
 * caller-supplied fallbacks (dialect `facts.path`, diff block paths).
 * Every extracted path is normalized through `normalize` (default:
 * slash + drive-letter normalization) and deduped preserving order;
 * `existing` targets keep precedence. Malformed entries skip, never
 * iterate. No rawInput/query guessing — the wire's own claims only.
 */
export const extractNormalizedToolTargets = (
  event: { readonly locations?: ReadonlyArray<unknown> },
  candidates?: ReadonlyArray<string | undefined>,
  existing?: ReadonlyArray<string>,
  normalize: (path: string) => string = normalizeToolTargetPath,
): string[] => {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (path: string | undefined): void => {
    if (path === undefined || path === "") return
    const normalized = normalize(path)
    if (normalized === "" || seen.has(normalized)) return
    seen.add(normalized)
    out.push(normalized)
  }
  for (const path of existing ?? []) push(path)
  if (Array.isArray(event.locations)) {
    for (const location of event.locations) {
      if (typeof location === "string") {
        push(location)
        continue
      }
      const record = asRecord(location)
      push(typeof record?.path === "string" ? record.path : undefined)
    }
  }
  for (const candidate of candidates ?? []) push(candidate)
  return out
}

// Backslashes fold to `/` unconditionally — the TUI displays and matches
// POSIX-style targets on every host platform.
const toForwardSlashes = (value: string): string => value.replaceAll("\\", "/")

/**
 * The default tool-target path normalizer: Windows backslashes fold to
 * `/` and a drive-letter prefix folds lowercase so `C:\repo\x` and
 * `c:/repo/x` dedupe to one display target.
 */
export const normalizeToolTargetPath = (path: string): string => {
  const slashed = toForwardSlashes(path)
  return /^[A-Za-z]:\//.test(slashed) ? slashed[0]!.toLowerCase() + slashed.slice(1) : slashed
}

// Re-exported so consumers of this module can type event sinks without a
// second import of the wire module.
