import type { HarnessProfile } from "./harness-profile-types"
import type { SessionVendorCatalog } from "./wire-dialect-core"
import {
  catalogBinaryStampEqual,
  catalogBinaryStampMatchesOneWay,
  catalogEvidenceRowInScope,
  catalogScopeJoinsCwd,
  evaluateCatalogEvidenceScope,
  freshestCatalogFacetEvidence,
  isCompleteCatalogObservationRow,
  parseCatalogEvidence,
  resolveCatalogContextLimit,
  type CatalogBinaryStamp,
  type CatalogEvidence,
  type CatalogEvidenceObservation,
  type CatalogEvidenceScopeExpectation,
  type CatalogHintSummary,
  type CatalogMetadata,
  type CatalogScopeIdentity,
  type CatalogScopeKind,
} from "./core/catalog-evidence"
import type { ForeignSessionCatalog } from "./acp-session-catalog"
import { splitEffortCarrier } from "./acp-model-selection"

export interface CatalogSustainabilityInput {
  readonly harness: string
  readonly catalog: ForeignSessionCatalog
  // Recorded authentication evidence only — the measured verdict the
  // probe/registry froze for this harness at the evidence scope, plus the
  // authEpoch it was measured at. Absent means unmeasured; the report never
  // infers credentials, login state or remediation from catalog contents.
  readonly authState?: {
    readonly authenticated: boolean
    readonly authEpoch?: number
    readonly detail?: string
  }
}

export interface CatalogSustainabilityReport {
  readonly sustainable: boolean
  readonly harness: string
  // The observed model ids, verbatim — membership is evidence, never
  // credential state. Every advertised id is a member; none is suppressed
  // or relabeled as a placeholder.
  readonly advertisedModelIds: ReadonlyArray<string>
  readonly effortSupported: boolean
  // Whether a recorded auth verdict was supplied at all — unmeasured auth
  // is reported as unmeasured, never assumed authenticated or not.
  readonly authMeasured: boolean
  // True unless a measured verdict exists AND reports not-authenticated.
  readonly authSustainable: boolean
  readonly warnings: ReadonlyArray<string>
}

export const verifyHarnessCatalogSustainability = (input: CatalogSustainabilityInput): CatalogSustainabilityReport => {
  const advertised = input.catalog.model?.values ?? []
  const authMeasured = input.authState !== undefined
  const authSustainable = input.authState === undefined || input.authState.authenticated === true
  const effortSupported = input.catalog.thinking !== undefined && input.catalog.thinking.values.length > 0
  const warnings: string[] = []
  if (advertised.length === 0) {
    warnings.push(`${input.harness} catalog advertises no models`)
  }
  if (authMeasured && !authSustainable) {
    warnings.push(input.authState?.detail ?? `${input.harness} recorded auth state is not authenticated`)
  }
  return {
    sustainable: advertised.length > 0 && authSustainable,
    harness: input.harness,
    advertisedModelIds: advertised,
    effortSupported,
    authMeasured,
    authSustainable,
    warnings,
  }
}

// --- Provider model projection (WF-18 / V2) ------------------------------------

/**
 * The evidence a provider inventory publishes under the live expected
 * scope (decision 147): the document wholesale when its own stamps still
 * prove `(harness, acpBinary, authEpoch)`; otherwise an ephemeral restamp
 * carrying the live scope stamps and ONLY the persisted observation
 * rows — each row still self-certifies, so a stale-scope document
 * contributes its in-scope rows while the doc-level arrays describing
 * the old scope stay stripped. The restamp writes `cwd` as workspace
 * provenance, never a membership key. Absent or malformed evidence
 * contributes nothing while `expected` still carries the provable lens;
 * a scope that cannot prove itself — absent, or an unresolvable binary —
 * yields no input at all.
 */
export interface ProviderCatalogPublicationInput {
  // The provider-catalog lens the projection and the scoped capability
  // record validation share — defined whenever the scope itself is
  // provable, even before any evidence exists.
  readonly expected: CatalogEvidenceScopeExpectation
  // The document wholesale, or the ephemeral current-scope restamp —
  // `undefined` when no persisted evidence exists at all.
  readonly evidence: CatalogEvidence | undefined
}

export const providerCatalogPublicationInput = (
  raw: unknown,
  scope: (CatalogScopeIdentity & { readonly cwd: string }) | undefined,
): ProviderCatalogPublicationInput | undefined => {
  if (scope === undefined) return undefined
  const binaryPath = scope.acpBinary.path
  if (binaryPath === null) return undefined
  const expected: CatalogEvidenceScopeExpectation = {
    kind: "provider-catalog",
    harness: scope.harness,
    acpBinary: scope.acpBinary,
    authEpoch: scope.authEpoch,
    ...(scope.accountId === undefined ? {} : { accountId: scope.accountId }),
  }
  const doc = parseCatalogEvidence(raw)
  const evidence: CatalogEvidence | undefined =
    doc === undefined
      ? undefined
      : evaluateCatalogEvidenceScope(doc, expected).status === "fresh"
        ? doc
        : {
          v: 1,
          harness: scope.harness,
          acpBinary: {
            path: binaryPath,
            version: scope.acpBinary.version,
            ...(scope.acpBinary.identity === undefined ? {} : { identity: scope.acpBinary.identity }),
            ...(scope.acpBinary.package === undefined ? {} : { package: scope.acpBinary.package }),
          },
          authEpoch: scope.authEpoch,
          ...(scope.accountId === undefined ? {} : { accountId: scope.accountId }),
          cwd: scope.cwd,
          updates: doc.updates,
        }
  return { expected, evidence }
}

export interface ProviderCatalogLastKnownGood {
  readonly evidence: CatalogEvidence
  readonly acpBinary: CatalogBinaryStamp
  readonly accountId?: string
}

export const lkgProviderCatalogEvidence = (
  lkg: ProviderCatalogLastKnownGood | undefined,
  scope: (CatalogScopeIdentity & { readonly cwd: string }) | undefined,
): CatalogEvidence | undefined => {
  if (lkg === undefined || scope === undefined || scope.acpBinary.path === null) return undefined
  if (lkg.evidence.harness !== scope.harness) return undefined
  const scopeBinary: CatalogBinaryStamp = {
    path: scope.acpBinary.path,
    version: scope.acpBinary.version,
    ...(scope.acpBinary.identity === undefined ? {} : { identity: scope.acpBinary.identity }),
    ...(scope.acpBinary.package === undefined ? {} : { package: scope.acpBinary.package }),
  }
  if (!catalogBinaryStampMatchesOneWay(lkg.acpBinary, scopeBinary)) return undefined
  if ((lkg.accountId ?? "default") !== (scope.accountId ?? "default")) return undefined
  return lkg.evidence
}

export interface ProjectedProviderModel {
  readonly id: string
  readonly providerID: string
  readonly name: string
  // Verbatim catalog model id this entry projects.
  readonly baseModelId: string
  // Effort values co-observed with THIS model in the same update row —
  // never a doc-level effort list projected onto every model.
  readonly availableEffortVariants: ReadonlyArray<string>
  readonly variants: ReadonlyArray<{ readonly id: string }>
  // Absent when no context bound is proven (ND-51).
  readonly contextLimit?: number
  // `deprecated` marks a superseded carrier compat row — resolvable for
  // persisted wire-id refs, never a picker row (MH-63/decision-144).
  readonly status: "active" | "deprecated"
}

export interface ProjectCatalogToProviderModelsResult {
  readonly providerId: string
  readonly sentinelModelId: string
  // Keyed by model id: the sentinel plus each observed `<modelId>` row.
  // Composite `<modelId>#<effort>` provider rows are never minted — a
  // model's effort evidence rides `variants`/`availableEffortVariants`.
  readonly models: Record<string, ProjectedProviderModel>
  readonly catalogSustainable: boolean
  readonly sessionAuthRejected: boolean
  // Models whose thinking facet was explicitly withdrawn (`thinking: { choices: [] }`)
  // in the active scope so callers maintaining LKG effort caches drop them cleanly.
  readonly explicitlyWithdrawnEfforts?: ReadonlyArray<string>
}

type PerModelEffortProfile = Pick<HarnessProfile, "id" | "effortVocabulary" | "dialect">

const observedEffortChoices = (row: CatalogEvidenceObservation): ReadonlyArray<string> => {
  const choices = row.thinking?.choices ?? []
  return [...new Set([...choices, ...(row.thinking?.current === undefined ? [] : [row.thinking.current])])]
}

const endsWithEffortTier = (id: string, vocabulary: readonly string[]): boolean =>
  vocabulary.some((effort) => id.endsWith(`-${effort}`) && id.length > effort.length + 1)

export const deriveVendorCatalogEfforts = (
  advertisedModelIds: readonly string[],
  vendorCatalog: SessionVendorCatalog | undefined,
  candidateEfforts: readonly string[],
): ReadonlyMap<string, readonly string[]> | undefined => {
  if (vendorCatalog === undefined || advertisedModelIds.length === 0 || candidateEfforts.length === 0) return undefined
  const orderedEfforts = [...new Set(candidateEfforts)]
  const advertised = new Set(advertisedModelIds)
  const vendorIds = new Set(vendorCatalog.availableModelIds)
  const derived = new Map<string, readonly string[]>()
  for (const base of advertisedModelIds) {
    if (derived.has(base) || endsWithEffortTier(base, orderedEfforts)) continue
    const matched: string[] = []
    for (const effort of orderedEfforts) {
      const sku = `${base}-${effort}`
      if (vendorIds.has(sku) && !advertised.has(sku)) matched.push(effort)
    }
    if (matched.length > 0) derived.set(base, matched)
  }
  return derived.size > 0 ? derived : undefined
}

export const resolveSessionEffortChoices = (input: {
  readonly profile: Pick<HarnessProfile, "effortVocabulary" | "dialect">
  readonly advertisedModelIds: readonly string[]
  readonly currentModelId: string | undefined
  readonly currentThinkingValues: readonly string[] | undefined
  readonly vendorCatalog: SessionVendorCatalog | undefined
  readonly directEffortByModel?: ReadonlyMap<string, readonly string[]>
  readonly requestedModelId?: string
  readonly requestedVariant: string | undefined
}): ((modelId: string) => readonly string[] | undefined) => {
  const perModelVendorSurface = input.profile.dialect.sessionVendorCatalog !== undefined
  const candidateEfforts = [
    ...(input.profile.effortVocabulary ?? []),
    ...(input.currentThinkingValues ?? []),
  ]
  const vendorEfforts = perModelVendorSurface
    ? deriveVendorCatalogEfforts(input.advertisedModelIds, input.vendorCatalog, candidateEfforts)
    : undefined
  const vendorIds = input.vendorCatalog === undefined ? undefined : new Set(input.vendorCatalog.availableModelIds)
  const advertised = new Set(input.advertisedModelIds)
  return (modelId: string): readonly string[] | undefined => {
    if (modelId === input.currentModelId) {
      if (input.currentThinkingValues !== undefined) return input.currentThinkingValues
      const directCurrent = input.directEffortByModel?.get(modelId)
      if (directCurrent !== undefined) return directCurrent
      if (
        perModelVendorSurface &&
        input.vendorCatalog !== undefined &&
        (vendorIds?.has(modelId) || vendorEfforts !== undefined)
      ) {
        return []
      }
      return undefined
    }
    if (!perModelVendorSurface) return input.currentThinkingValues
    const direct = input.directEffortByModel?.get(modelId)
    if (direct !== undefined) return direct
    if (input.vendorCatalog !== undefined) {
      const derived = vendorEfforts?.get(modelId)
      if (derived !== undefined) return derived
      if (vendorIds?.has(modelId) || vendorEfforts !== undefined) return []
    }
    if (
      input.requestedVariant !== undefined &&
      (input.requestedModelId === undefined || modelId === input.requestedModelId) &&
      advertised.has(modelId) &&
      (input.profile.effortVocabulary?.includes(input.requestedVariant) ?? false)
    ) {
      return [input.requestedVariant]
    }
    return undefined
  }
}

const deriveVendorEfforts = (
  profile: PerModelEffortProfile,
  row: CatalogEvidenceObservation,
): Map<string, Set<string>> | undefined => {
  if (
    profile.dialect.sessionVendorCatalog === undefined ||
    row.vendorCatalog === undefined ||
    row.model === undefined ||
    row.harness !== profile.id ||
    row.authEpoch === undefined ||
    row.cwd === undefined
  ) return undefined
  const candidates = [...(profile.effortVocabulary ?? []), ...observedEffortChoices(row)]
  const derived = deriveVendorCatalogEfforts(row.model.choices, row.vendorCatalog, candidates)
  if (derived === undefined) return undefined
  return new Map([...derived].map(([modelId, efforts]) => [modelId, new Set(efforts)]))
}

const applyDirectEffortRow = (
  direct: Map<string, Set<string>>,
  row: CatalogEvidenceObservation,
  explicitlyWithdrawn?: Set<string>,
  knownGoodEfforts?: ReadonlyMap<string, ReadonlyArray<string>>,
): void => {
  const complete = isCompleteCatalogObservationRow(row)
  const currentModel = row.model?.current
  if (currentModel === undefined) return
  if (row.thinking === undefined) {
    if (complete) {
      const existing = direct.get(currentModel)
      // An unobserved `thinking` field on a complete row never wipes a model's
      // previously witnessed non-empty effort set; only an explicit empty facet
      // (`thinking: { choices: [] }`) or a model never witnessed with thinking
      // records an effortless `[]` entry.
      const hasKnownGood = (knownGoodEfforts?.get(currentModel)?.length ?? 0) > 0
      if ((existing === undefined || existing.size === 0) && !hasKnownGood) {
        direct.set(currentModel, new Set())
      }
    }
    return
  }
  const observedEfforts = new Set(observedEffortChoices(row))
  if (complete) {
    direct.set(currentModel, observedEfforts)
    if (explicitlyWithdrawn !== undefined) {
      if (observedEfforts.size === 0) explicitlyWithdrawn.add(currentModel)
      else explicitlyWithdrawn.delete(currentModel)
    }
  } else {
    const existing = direct.get(currentModel) ?? new Set<string>()
    for (const effort of observedEfforts) existing.add(effort)
    direct.set(currentModel, existing)
    if (explicitlyWithdrawn !== undefined && observedEfforts.size > 0) {
      explicitlyWithdrawn.delete(currentModel)
    }
  }
}

export const foldDirectPerModelEfforts = (
  scopedRows: readonly CatalogEvidenceObservation[],
): Map<string, ReadonlyArray<string>> => {
  const direct = new Map<string, Set<string>>()
  for (const row of scopedRows) applyDirectEffortRow(direct, row)
  return new Map([...direct].map(([modelId, efforts]) => [modelId, [...efforts]]))
}

interface FoldedPerModelEfforts {
  readonly efforts: Map<string, ReadonlyArray<string>>
  readonly explicitlyWithdrawn: ReadonlySet<string>
}

const foldPerModelEffortEvidence = (
  profile: PerModelEffortProfile,
  scopedRows: readonly CatalogEvidenceObservation[],
  catalogMetadata: CatalogMetadata | undefined,
  knownGoodEfforts?: ReadonlyMap<string, ReadonlyArray<string>>,
): FoldedPerModelEfforts => {
  const metadataByModel = new Map<string, ReadonlyArray<string>>()
  for (const row of catalogMetadata?.rows ?? []) {
    if (row.efforts !== undefined && row.efforts.length > 0) metadataByModel.set(row.key, [...row.efforts])
  }
  const directByModel = new Map<string, Set<string>>()
  const vendorByModel = new Map<string, Set<string>>()
  const explicitlyWithdrawn = new Set<string>()
  for (const row of scopedRows) {
    const derived = deriveVendorEfforts(profile, row)
    const complete = isCompleteCatalogObservationRow(row)
    const currentModel = row.model?.current
    if (derived !== undefined) {
      // Later vendorCatalog rows refresh vendor-derived siblings without erasing
      // direct per-model observations proved on earlier turns.
      vendorByModel.clear()
      for (const [modelId, efforts] of derived) vendorByModel.set(modelId, efforts)
      applyDirectEffortRow(directByModel, row, explicitlyWithdrawn, knownGoodEfforts)
      continue
    }
    if (complete && vendorByModel.size > 0) {
      const explainedByEffortlessCurrent = currentModel !== undefined && !vendorByModel.has(currentModel)
      const explicitEmptyThinking = row.thinking !== undefined && observedEffortChoices(row).length === 0
      const unobservedOnWitnessed =
        row.thinking === undefined &&
        currentModel !== undefined &&
        ((directByModel.get(currentModel)?.size ?? 0) > 0 || (knownGoodEfforts?.get(currentModel)?.length ?? 0) > 0)
      const effortDisappeared =
        (explicitEmptyThinking || (row.thinking === undefined && !unobservedOnWitnessed)) &&
        !explainedByEffortlessCurrent
      if (row.vendorCatalog !== undefined || row.model === undefined || effortDisappeared) {
        vendorByModel.clear()
      } else {
        const advertised = new Set(row.model.choices)
        for (const modelId of [...vendorByModel.keys()]) {
          if (!advertised.has(modelId)) vendorByModel.delete(modelId)
        }
      }
    }
    applyDirectEffortRow(directByModel, row, explicitlyWithdrawn, knownGoodEfforts)
  }
  const merged = new Map<string, ReadonlyArray<string>>()
  const allKeys = new Set<string>([
    ...metadataByModel.keys(),
    ...vendorByModel.keys(),
    ...directByModel.keys(),
    ...(knownGoodEfforts?.keys() ?? []),
  ])
  for (const modelId of allKeys) {
    const direct = directByModel.get(modelId)
    if (direct !== undefined) {
      if (direct.size > 0) merged.set(modelId, [...direct])
      continue
    }
    const vendor = vendorByModel.get(modelId)
    if (vendor !== undefined && vendor.size > 0) {
      merged.set(modelId, [...vendor])
      continue
    }
    const meta = metadataByModel.get(modelId)
    if (meta !== undefined && meta.length > 0) {
      merged.set(modelId, meta)
      continue
    }
    const lkg = knownGoodEfforts?.get(modelId)
    if (!explicitlyWithdrawn.has(modelId) && lkg !== undefined && lkg.length > 0) {
      merged.set(modelId, [...lkg])
    }
  }
  return { efforts: merged, explicitlyWithdrawn }
}

/**
 * Project observed catalog evidence into provider model entries. The
 * sentinel (`nd-delegate`) is always present so existing
 * `<provider>/nd-delegate` callers never break. Real catalog models project
 * ONLY from fresh, scope-valid, sustainable evidence — vendor ids verbatim,
 * one row per model. Effort variants attach to a model only when one
 * update row co-observed that model and the effort facet; a scope-level
 * effort list is never spread across every model, and absent association
 * leaves variants empty rather than guessed. A CatalogHintSummary carries
 * no per-model rows, so it yields membership without variants.
 * Public exposure/precedence activation stays gated by MH-27→MH-24; this
 * function is data, not a flag.
 */
export const projectCatalogToProviderModels = (
  profile: Pick<
    HarnessProfile,
    "provider" | "sentinelModel" | "thinkingFacet" | "effortOptionIds" | "id" | "copy" | "effortVocabulary" | "effortSelection" | "dialect"
  >,
  kind: CatalogScopeKind,
  catalogEvidence?: CatalogEvidence | CatalogHintSummary | undefined,
  options?: {
    readonly sentinelModelId?: string
    readonly operatorContextLimits?: Readonly<Record<string, number>>
    readonly lastKnownGoodEfforts?: ReadonlyMap<string, ReadonlyArray<string>>
  },
): ProjectCatalogToProviderModelsResult => {
  const sentinelModelId = options?.sentinelModelId ?? profile.sentinelModel
  const providerId = profile.provider
  const models: Record<string, ProjectedProviderModel> = {}

  // Normalize the evidence input: a CatalogHintSummary comes pre-evaluated;
  // a raw CatalogEvidence document counts as observed when it carries a
  // scope stamp (the caller's evaluateCatalogEvidenceScope owns freshness).
  // Rows are filtered against the document's own declared stamp first
  // (MH-28 S-2/P-5): a restamped document's tail may hold other scopes'
  // history — fields the document leaves unstamped stay unconstrained.
  // Under the provider-catalog lens `cwd` is provenance and never joins
  // row membership (decision 147); the workspace-observation lens keeps
  // comparing it. Membership reads prefer the freshest update-row facet
  // evidence over the document arrays — same rule
  // evaluateCatalogEvidenceScope applies — so a pinned first-write
  // snapshot never masks a fresher in-scope observation.
  const scopedRows = catalogEvidence === undefined || "status" in catalogEvidence
    ? []
    : catalogEvidence.updates.filter((row) => catalogEvidenceRowInScope(row, {
      harness: catalogEvidence.harness,
      ...(catalogEvidence.acpBinary === undefined ? {} : { acpBinary: catalogEvidence.acpBinary }),
      ...(catalogEvidence.authEpoch === undefined ? {} : { authEpoch: catalogEvidence.authEpoch }),
      ...(catalogEvidence.accountId === undefined ? {} : { accountId: catalogEvidence.accountId }),
      ...(catalogScopeJoinsCwd(kind) && catalogEvidence.cwd !== undefined
        ? { cwd: catalogEvidence.cwd }
        : {}),
    }))
  const resolveContextLimit = (modelId: string, operatorFallbackModelId?: string): number | undefined =>
    resolveCatalogContextLimit({
      modelId,
      scopedRows,
      operatorLimits: options?.operatorContextLimits,
      fallbackModelId: operatorFallbackModelId,
    })?.tokens
  const sentinelLimit = resolveContextLimit(sentinelModelId, profile.sentinelModel)
  const sentinel: ProjectedProviderModel = {
    id: sentinelModelId,
    providerID: providerId,
    name: profile.copy.modelName,
    baseModelId: sentinelModelId,
    availableEffortVariants: [],
    variants: [],
    ...(sentinelLimit === undefined ? {} : { contextLimit: sentinelLimit }),
    status: "active",
  }
  models[sentinelModelId] = sentinel

  const hasCompleteRow = scopedRows.some(isCompleteCatalogObservationRow)
  const freshest = freshestCatalogFacetEvidence(scopedRows)
  const modelsAdvertised: readonly string[] | undefined =
    catalogEvidence === undefined
      ? undefined
      : "status" in catalogEvidence
        ? catalogEvidence.status === "fresh"
          ? catalogEvidence.models
          : undefined
        : freshest.model?.choices ?? (hasCompleteRow ? undefined : catalogEvidence.models)
  const currentModel: string | undefined =
    catalogEvidence === undefined
      ? undefined
      : "status" in catalogEvidence
        ? catalogEvidence.status === "fresh"
          ? catalogEvidence.currentModel
          : undefined
        : freshest.model?.current ?? (hasCompleteRow ? undefined : catalogEvidence.currentModel)
  const sessionAuthVerified: boolean =
    catalogEvidence === undefined
      ? false
      : "status" in catalogEvidence
        ? catalogEvidence.status === "fresh" && catalogEvidence.sessionAuthVerified === true
        : (freshest.sessionAuthVerified ?? (hasCompleteRow ? false : catalogEvidence.sessionAuthVerified === true))
  const sessionAuthRejected: boolean =
    catalogEvidence === undefined
      ? false
      : "status" in catalogEvidence
        ? catalogEvidence.status === "fresh" && catalogEvidence.sessionAuthVerified === false
        : freshest.sessionAuthVerified === false ||
          (freshest.sessionAuthVerified === undefined && !hasCompleteRow && catalogEvidence.sessionAuthVerified === false)
  if (sessionAuthRejected) {
    return { providerId, sentinelModelId, models, catalogSustainable: false, sessionAuthRejected: true }
  }
  const thinkingAdvertised: readonly string[] | undefined =
    catalogEvidence === undefined
      ? undefined
      : "status" in catalogEvidence
        ? catalogEvidence.status === "fresh"
          ? catalogEvidence.thinking
          : undefined
        : freshest.thinking?.choices ?? (hasCompleteRow ? undefined : catalogEvidence.thinking)
  const catalogMetadata =
    catalogEvidence === undefined
      ? undefined
      : "status" in catalogEvidence
        ? catalogEvidence.status === "fresh"
          ? catalogEvidence.catalog
          : undefined
        : freshest.model?.catalog ?? (hasCompleteRow ? undefined : catalogEvidence.catalog)
  const labelByKey = new Map<string, string>()
  for (const row of catalogMetadata?.rows ?? []) {
    if (row.label !== undefined) labelByKey.set(row.key, row.label)
  }

  const hasAdvertisedList = modelsAdvertised !== undefined && modelsAdvertised.length > 0
  const effectiveModels: readonly string[] = hasAdvertisedList
    ? modelsAdvertised
    : currentModel !== undefined && currentModel.trim() !== ""
      ? [currentModel]
      : []

  if (effectiveModels.length === 0) {
    if (sessionAuthVerified) {
      models[sentinelModelId] = { ...sentinel, name: "Auto / Account default" }
      return { providerId, sentinelModelId, models, catalogSustainable: true, sessionAuthRejected: false }
    }
    return { providerId, sentinelModelId, models, catalogSustainable: false, sessionAuthRejected: false }
  }
  const sustainability = verifyHarnessCatalogSustainability({
    harness: profile.id,
    catalog: {
      rawConfigOptions: [],
      otherOptions: new Map(),
      model: { optionId: "model", values: [...effectiveModels], options: effectiveModels.map((value) => ({ value, name: value })) },
      ...(thinkingAdvertised === undefined || thinkingAdvertised.length === 0
        ? {}
        : {
          thinking: {
            optionId: "effort",
            values: [...thinkingAdvertised],
            options: thinkingAdvertised.map((value) => ({ value, name: value })),
          },
        }),
    },
  })
  if (!sustainability.sustainable) {
    return { providerId, sentinelModelId, models, catalogSustainable: false, sessionAuthRejected: false }
  }

  // Standard co-observation binds efforts only to the row's current model.
  // A proved Antigravity vendor carrier is stronger: it replaces the whole
  // per-model map, while later silent complete carriers preserve only
  // advertised, standard-compatible entries. Under `provider-catalog`, stamped
  // same-`(harness, acpBinary)` rows from prior epochs/accounts seed LKG
  // carryover for advertised models whose thinking facet was not yet re-observed
  // after a reload or stale-scope restamp.
  let foldedEfforts: FoldedPerModelEfforts = {
    efforts: new Map<string, ReadonlyArray<string>>(),
    explicitlyWithdrawn: new Set<string>(),
  }
  if (catalogEvidence !== undefined && !("status" in catalogEvidence) && profile.thinkingFacet !== false) {
    const combinedLkg = new Map<string, ReadonlyArray<string>>()
    for (const [modelId, efforts] of options?.lastKnownGoodEfforts ?? []) {
      if (efforts.length > 0) combinedLkg.set(modelId, [...efforts])
    }
    if (kind === "provider-catalog" && catalogEvidence.acpBinary !== undefined) {
      const targetBinary = catalogEvidence.acpBinary
      const sameBinaryRows = catalogEvidence.updates.filter(
        (row) =>
          row.harness === catalogEvidence.harness &&
          row.acpBinary !== undefined &&
          catalogBinaryStampEqual(row.acpBinary, targetBinary) &&
          row.authEpoch !== undefined,
      )
      if (sameBinaryRows.length > scopedRows.length) {
        const priorFold = foldPerModelEffortEvidence(profile, sameBinaryRows, undefined)
        for (const withdrawn of priorFold.explicitlyWithdrawn) combinedLkg.delete(withdrawn)
        for (const [modelId, efforts] of priorFold.efforts) {
          if (efforts.length > 0) combinedLkg.set(modelId, efforts)
        }
      }
    }
    foldedEfforts = foldPerModelEffortEvidence(
      profile,
      scopedRows,
      catalogMetadata,
      combinedLkg.size > 0 ? combinedLkg : undefined,
    )
  }
  const effortByModel = foldedEfforts.efforts

  // The human label for an observed row. A catalog-provided label always
  // wins; an unlabeled clean `<stem>-<tier>` carrier row derives its
  // FAMILY label from the stem under this harness's verified effort
  // vocabulary only — `swe-2-flash-medium` presents `swe-2-flash` while
  // `id`/`baseModelId` stay the opaque wire literal (MH-63). No
  // vocabulary, no clean split — an arbitrary or composite (fusion) id is
  // never stripped.
  const encodedVocabulary = profile.effortSelection !== "strict-facet" ? profile.effortVocabulary : undefined
  const familyLabel = (modelId: string): string => {
    const split = encodedVocabulary !== undefined ? splitEffortCarrier(modelId, encodedVocabulary) : undefined
    return split?.stem ?? modelId
  }

  const buildAdvertisedModelEntry = (modelId: string): ProjectedProviderModel => {
    const efforts = effortByModel.get(modelId) ?? []
    const contextLimit = resolveContextLimit(modelId)
    return {
      id: modelId,
      providerID: providerId,
      name: labelByKey.get(modelId) ?? familyLabel(modelId),
      baseModelId: modelId,
      availableEffortVariants: efforts,
      variants: efforts.map((id) => ({ id })),
      ...(contextLimit === undefined ? {} : { contextLimit }),
      status: "active",
    }
  }

  // Native model-schema conversion (MH-63, owner decision 144): each
  // observed clean `<stem>-<tier>` carrier whose stem is not itself
  // advertised, which is the stem's UNIQUE carrier, and which carries its
  // own scope-observed effort choices backs exactly one derived family
  // row — the public `id`/`modelID` is the family stem, `variants` copy
  // that carrier's own observed choices, and the carrier survives only as
  // a hidden `deprecated` compat row for persisted wire-id refs. Two or
  // more carriers, an advertised verbatim stem, absent per-row facet
  // evidence, or an opaque (fusion) id derive nothing — the rows stay
  // verbatim and the stem is never first-picked. Every other projected
  // model row remains a verbatim advertised id (MH-58, REQ-HARN-26): an
  // unobserved id still never mints a `<stem>-<effort>` row, and choices
  // are never spread across rows.
  const familyStemByCarrier = new Map<string, string>()
  if (encodedVocabulary !== undefined) {
    const advertised = new Set(sustainability.advertisedModelIds)
    const carriersByStem = new Map<string, string[]>()
    for (const modelId of advertised) {
      const carrier = splitEffortCarrier(modelId, encodedVocabulary)
      if (carrier === undefined) continue
      carriersByStem.set(carrier.stem, [...(carriersByStem.get(carrier.stem) ?? []), modelId])
    }
    for (const [stem, carriers] of carriersByStem) {
      if (carriers.length !== 1 || advertised.has(stem)) continue
      const carrierId = carriers[0]
      if (carrierId === undefined || (effortByModel.get(carrierId) ?? []).length === 0) continue
      familyStemByCarrier.set(carrierId, stem)
    }
  }
  for (const modelId of sustainability.advertisedModelIds) {
    // A vendor id that already carries its own `#variant` suffix is
    // projected verbatim like any other observed id — never re-composed
    // into a duplicate `<model>#<effort>` row.
    if (models[modelId] !== undefined) continue
    const entry = buildAdvertisedModelEntry(modelId)
    const stem = familyStemByCarrier.get(modelId)
    models[modelId] = stem === undefined ? entry : { ...entry, status: "deprecated" }
    if (stem !== undefined && models[stem] === undefined) {
      const stemLimit = resolveContextLimit(stem)
      models[stem] = {
        id: stem,
        providerID: providerId,
        name: labelByKey.get(stem) ?? stem,
        baseModelId: stem,
        availableEffortVariants: entry.availableEffortVariants,
        variants: entry.variants,
        ...(stemLimit === undefined ? {} : { contextLimit: stemLimit }),
        status: "active",
      }
    }
  }
  return {
    providerId,
    sentinelModelId,
    models,
    catalogSustainable: true,
    sessionAuthRejected: false,
    ...(foldedEfforts.explicitlyWithdrawn.size === 0
      ? {}
      : { explicitlyWithdrawnEfforts: [...foldedEfforts.explicitlyWithdrawn] }),
  }
}

// --- Model selection resolution (MH-58, REQ-HARN-26) --------------------------
//
// The corrected contract: a raw advertised wire id resolves verbatim; a
// `<stem>-<effort>` encoded-tier row is its own model; `model#effort`
// walks a fixed ladder — exact advertised tier id, verified same-stem
// effort-facet path, nearest-higher advertised tier, nearest-lower
// advertised tier, then a named refusal. Rank comes only from the
// profile's verified `effortVocabulary` (Devin's documented
// `low < medium < high < xhigh < max`) — a wire `choices` array is
// presentation order and never establishes rank. A bare stem selects a
// model only when the stem itself is advertised or an evidence form names
// a unique target; catalog position is never a default. No profile-family
// admission gate exists: declared families are vocabulary/hint data and a
// singleton alias admits on evidence alone.

