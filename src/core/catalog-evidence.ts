// Persisted catalog-evidence documents: strict decode, binary/auth/workspace
// stamps, and freshness/scope verdicts.
import type { ConfigOption, ConfigOptionChoice } from "../acp"
import type { SessionVendorCatalog } from "../wire-dialect"
import { workspaceIdentity } from "../cross-os-platform"
import type { ArtifactIdentity, ArtifactDependencyIdentity } from "../cross-os-platform"
import { asPlainRecord } from "../protocol/plain-record"

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

export const CATALOG_EVIDENCE_PREFIX = "catalog-evidence/"
export const catalogEvidenceKey = (harnessId: string): string => `${CATALOG_EVIDENCE_PREFIX}${harnessId}`

// Canonical UTC ISO only (`new Date(s).toISOString() === s`): lexical
// variants are malformed at the boundary, never silently parseable.
export const isCanonicalIsoTimestamp = (value: string): boolean => {
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.toISOString() === value
}

// --- Observation and document shapes ----------------------------------------

export type CatalogObservationSource =
  | "session/new"
  | "session/load"
  | "config_option_update"
  | "session/set_config_option"
  // Learned bounds, never catalog observations: no facet refresh and no
  // place in the complete-catalog set.
  | "context-overflow"
  | "usage_update"

export type CatalogMetadataSection = {
  readonly id: string
  readonly label?: string
  readonly tooltip?: string
}

export type CatalogMetadataRow = {
  readonly key: string
  readonly label?: string
  readonly access?: string
  // Upstream Freebuff catalog times are epoch-millisecond numbers.
  readonly opensAt?: number
  readonly efforts?: readonly string[]
  readonly defaultEffort?: string
  readonly reasoningEffort?: string
}

export type CatalogMetadata = {
  readonly fetchId: string
  readonly version?: string
  readonly issuedAt?: number
  readonly refreshAt?: number
  readonly recommendedKey?: string
  readonly fallbackKey?: string
  readonly sections?: readonly CatalogMetadataSection[]
  readonly rows: readonly CatalogMetadataRow[]
}

export type CatalogFacetEvidence = {
  readonly current?: string
  readonly choices: readonly string[]
  readonly catalog?: CatalogMetadata
}

export type CatalogEvidenceObservation = {
  readonly source: CatalogObservationSource
  readonly observedAt: string
  readonly foreignSessionID: string
  readonly childSessionID?: string
  // The row's own scope stamp — the scope the observation was actually made
  // under, not the document's. Rows missing these fields are unprovable for
  // the active scope: they stay in the tail but never count as fresh.
  readonly harness?: string
  readonly acpBinary?: CatalogBinaryStamp
  readonly authEpoch?: number
  readonly cwd?: string
  readonly model?: CatalogFacetEvidence
  readonly thinking?: CatalogFacetEvidence
  readonly permissions?: CatalogFacetEvidence
  readonly vendorCatalog?: SessionVendorCatalog
  readonly sessionAuthVerified?: boolean
  readonly contextLimit?: {
    readonly model: string
    readonly tokens: number
  }
}

export type CatalogBinaryStamp = {
  readonly path: string
  readonly version: string | null
  readonly identity?: ArtifactIdentity
  // Pinned runner-selected package spec; partitions evidence between
  // variants that share one runner binary (e.g. Copilot CLI vs LS).
  readonly package?: string
}

export type CatalogScopeStamp = {
  readonly harness: string
  readonly acpBinary: CatalogBinaryStamp
  readonly authEpoch: number
  readonly cwd: string
  readonly observedAt: string
}

export type CatalogScopeMismatchField =
  | "harness"
  | "acpBinary.path"
  | "acpBinary.version"
  | "acpBinary.identity"
  | "acpBinary.package"
  | "authEpoch"
  | "cwd"

export type CatalogSource = "live-session" | "cached-session" | "none"

export type CatalogHintSummary = {
  readonly status: "fresh" | "stale" | "absent" | "malformed"
  readonly catalogSource: CatalogSource
  readonly staleReason?: string
  readonly mismatchedFields?: readonly CatalogScopeMismatchField[]
  readonly scope?: CatalogScopeStamp
  readonly models?: readonly string[]
  readonly currentModel?: string
  readonly modes?: readonly string[]
  readonly currentMode?: string
  readonly thinking?: readonly string[]
  readonly currentThinking?: string
  readonly permissions?: readonly string[]
  readonly currentPermissions?: string
  readonly sessionAuthVerified?: boolean
  readonly catalog?: CatalogMetadata
}

export type CatalogEvidence = {
  readonly v: 1
  readonly harness: string
  readonly acpBinary?: CatalogBinaryStamp
  readonly authEpoch?: number
  readonly cwd?: string
  readonly observedAt?: string
  readonly models?: readonly string[]
  readonly currentModel?: string
  readonly modes?: readonly string[]
  readonly currentMode?: string
  readonly thinking?: readonly string[]
  readonly currentThinking?: string
  readonly permissions?: readonly string[]
  readonly currentPermissions?: string
  readonly sessionAuthVerified?: boolean
  readonly catalog?: CatalogMetadata
  readonly updates: readonly CatalogEvidenceObservation[]
}

export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

// Evidence decoding is strict on empty strings — a blank id/timestamp/path
// is corrupt, never "".
const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

// Catalog time fields are epoch-millisecond numbers on the upstream wire —
// a present value that is not a finite number is corrupt evidence, never a
// silently dropped field.
const asEpochMs = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const CATALOG_METADATA_TOP_KEYS: ReadonlySet<string> = new Set([
  "fetchId", "version", "issuedAt", "refreshAt", "recommendedKey", "fallbackKey", "sections", "rows",
])
const CATALOG_METADATA_SECTION_KEYS: ReadonlySet<string> = new Set(["id", "label", "tooltip"])
const CATALOG_METADATA_ROW_KEYS: ReadonlySet<string> = new Set([
  "key", "label", "access", "opensAt", "efforts", "defaultEffort", "reasoningEffort",
])

// --- Catalog metadata -------------------------------------------------------

export interface ForeignOptionCatalog {
  readonly optionId: string
  readonly category?: string
  readonly currentValue?: string
  readonly values: ReadonlyArray<string>
  readonly options: ReadonlyArray<ConfigOptionChoice>
  readonly _meta?: Record<string, unknown> | null
}

export const optionMetaOf = (option: ConfigOption): Record<string, unknown> | null | undefined => {
  const raw: unknown = Reflect.get(option, "_meta")
  if (raw === null) return null
  return asPlainRecord(raw)
}

export const parseCatalogMetadata = (value: unknown): CatalogMetadata | undefined => {
  const record = asPlainRecord(value)
  if (record === undefined) return undefined
  for (const k of Object.keys(record)) {
    if (!CATALOG_METADATA_TOP_KEYS.has(k)) return undefined
  }
  const fetchId = asNonEmptyString(record.fetchId)
  if (fetchId === undefined || !Array.isArray(record.rows)) return undefined
  if (record.version !== undefined && asNonEmptyString(record.version) === undefined) return undefined
  if (record.issuedAt !== undefined && asEpochMs(record.issuedAt) === undefined) return undefined
  if (record.refreshAt !== undefined && asEpochMs(record.refreshAt) === undefined) return undefined
  if (record.recommendedKey !== undefined && asNonEmptyString(record.recommendedKey) === undefined) return undefined
  if (record.fallbackKey !== undefined && asNonEmptyString(record.fallbackKey) === undefined) return undefined

  let sections: CatalogMetadataSection[] | undefined
  if (record.sections !== undefined) {
    if (!Array.isArray(record.sections)) return undefined
    sections = []
    for (const rawSec of record.sections) {
      const sec = asPlainRecord(rawSec)
      if (sec === undefined) return undefined
      for (const k of Object.keys(sec)) {
        if (!CATALOG_METADATA_SECTION_KEYS.has(k)) return undefined
      }
      const id = asNonEmptyString(sec.id)
      if (id === undefined) return undefined
      if (sec.label !== undefined && asNonEmptyString(sec.label) === undefined) return undefined
      if (sec.tooltip !== undefined && asNonEmptyString(sec.tooltip) === undefined) return undefined
      sections.push({
        id,
        ...(sec.label === undefined ? {} : { label: asNonEmptyString(sec.label)! }),
        ...(sec.tooltip === undefined ? {} : { tooltip: asNonEmptyString(sec.tooltip)! }),
      })
    }
  }

  const rows: CatalogMetadataRow[] = []
  for (const rawRow of record.rows) {
    const row = asPlainRecord(rawRow)
    if (row === undefined) return undefined
    for (const k of Object.keys(row)) {
      if (!CATALOG_METADATA_ROW_KEYS.has(k)) return undefined
    }
    const key = asNonEmptyString(row.key)
    if (key === undefined) return undefined
    if (row.label !== undefined && asNonEmptyString(row.label) === undefined) return undefined
    if (row.access !== undefined && asNonEmptyString(row.access) === undefined) return undefined
    if (row.opensAt !== undefined && asEpochMs(row.opensAt) === undefined) return undefined
    const rawEfforts = row.efforts
    if (rawEfforts !== undefined && (!isStringArray(rawEfforts) || rawEfforts.some((e) => e.length === 0))) return undefined
    if (row.defaultEffort !== undefined && asNonEmptyString(row.defaultEffort) === undefined) return undefined
    if (row.reasoningEffort !== undefined && asNonEmptyString(row.reasoningEffort) === undefined) return undefined
    rows.push({
      key,
      ...(row.label === undefined ? {} : { label: asNonEmptyString(row.label)! }),
      ...(row.access === undefined ? {} : { access: asNonEmptyString(row.access)! }),
      ...(row.opensAt === undefined ? {} : { opensAt: asEpochMs(row.opensAt)! }),
      ...(rawEfforts === undefined ? {} : { efforts: [...rawEfforts] }),
      ...(row.defaultEffort === undefined ? {} : { defaultEffort: asNonEmptyString(row.defaultEffort)! }),
      ...(row.reasoningEffort === undefined ? {} : { reasoningEffort: asNonEmptyString(row.reasoningEffort)! }),
    })
  }

  return {
    fetchId,
    ...(record.version === undefined ? {} : { version: asNonEmptyString(record.version)! }),
    ...(record.issuedAt === undefined ? {} : { issuedAt: asEpochMs(record.issuedAt)! }),
    ...(record.refreshAt === undefined ? {} : { refreshAt: asEpochMs(record.refreshAt)! }),
    ...(record.recommendedKey === undefined ? {} : { recommendedKey: asNonEmptyString(record.recommendedKey)! }),
    ...(record.fallbackKey === undefined ? {} : { fallbackKey: asNonEmptyString(record.fallbackKey)! }),
    ...(sections === undefined ? {} : { sections }),
    rows,
  }
}

export const extractOptionCatalogMetadata = (option: ConfigOption | undefined): CatalogMetadata | undefined => {
  if (option === undefined) return undefined
  const meta = optionMetaOf(option)
  if (meta === undefined || meta === null) return undefined
  const candidate = meta["freebuff/catalog"]
  return candidate === undefined ? undefined : parseCatalogMetadata(candidate)
}

// The catalog carrier travels on the standard top-level `_meta` of session
// results, write responses and update frames. This extracts and strictly
// validates it — a malformed carrier is absent evidence, never a guessed
// catalog.
export const extractCarrierCatalogMetadata = (meta: unknown): CatalogMetadata | undefined => {
  const record = asPlainRecord(meta)
  if (record === undefined) return undefined
  const candidate = record["freebuff/catalog"]
  return candidate === undefined ? undefined : parseCatalogMetadata(candidate)
}

// Model eligibility is `access:"open"` and (`opensAt` absent or `opensAt`
// <= the SERVER-issued `issuedAt`) — the local clock is never consulted.
export const catalogFacetFromMetadata = (catalog: CatalogMetadata): ForeignOptionCatalog => {
  const eligible = catalog.rows.filter((row) => {
    if (row.access !== "open") return false
    if (row.opensAt === undefined) return true
    return catalog.issuedAt !== undefined && row.opensAt <= catalog.issuedAt
  })
  return {
    optionId: "model",
    category: "model",
    values: eligible.map((row) => row.key),
    options: eligible.map((row) => ({ value: row.key, name: row.label ?? row.key })),
    _meta: { "freebuff/catalog": catalog },
  }
}

export const extractCatalogFacetEvidence = (option: ConfigOption | undefined): CatalogFacetEvidence | undefined => {
  if (option === undefined) return undefined
  const catalog = extractOptionCatalogMetadata(option)
  return {
    choices: (option.options ?? []).map((choice) => choice.value).filter((value) => value.length > 0),
    ...(option.currentValue === undefined ? {} : { current: option.currentValue }),
    ...(catalog === undefined ? {} : { catalog }),
  }
}

const parseFacet = (value: unknown): CatalogFacetEvidence | undefined => {
  const record = asPlainRecord(value)
  if (record === undefined || !isStringArray(record.choices)) return undefined
  let catalog: CatalogMetadata | undefined
  if (record.catalog !== undefined) {
    catalog = parseCatalogMetadata(record.catalog)
    if (catalog === undefined) return undefined
  }
  return {
    choices: record.choices,
    ...(asNonEmptyString(record.current) === undefined ? {} : { current: asNonEmptyString(record.current)! }),
    ...(catalog === undefined ? {} : { catalog }),
  }
}

const parseSessionVendorCatalog = (value: unknown): SessionVendorCatalog | undefined => {
  const record = asPlainRecord(value)
  if (record === undefined || !isStringArray(record.availableModelIds)) return undefined
  if (record.availableModelIds.some((id) => id.trim() === "")) return undefined
  return { availableModelIds: [...record.availableModelIds] }
}

const parseArtifactIdentity = (value: unknown): ArtifactIdentity | undefined => {
  const record = asPlainRecord(value)
  if (record === undefined) return undefined
  const path = asNonEmptyString(record.path)
  const realpath = asNonEmptyString(record.realpath)
  const sha256 = asNonEmptyString(record.sha256)
  if (path === undefined || realpath === undefined || sha256 === undefined || !Array.isArray(record.dependencies)) {
    return undefined
  }
  const dependencies: ArtifactDependencyIdentity[] = []
  for (const raw of record.dependencies) {
    const dep = asPlainRecord(raw)
    const depPath = asNonEmptyString(dep?.path)
    if (dep === undefined || depPath === undefined) return undefined
    if (dep.realpath !== null && dep.realpath !== undefined && asNonEmptyString(dep.realpath) === undefined) return undefined
    if (dep.sha256 !== null && dep.sha256 !== undefined && asNonEmptyString(dep.sha256) === undefined) return undefined
    dependencies.push({
      path: depPath,
      realpath: asNonEmptyString(dep.realpath) ?? null,
      sha256: asNonEmptyString(dep.sha256) ?? null,
    })
  }
  return { path, realpath, sha256, dependencies }
}

export const parseCatalogBinaryStamp = (value: unknown): CatalogBinaryStamp | undefined => {
  if (typeof value === "string" && value.length > 0) {
    return { path: value, version: null }
  }
  const record = asPlainRecord(value)
  if (record === undefined) return undefined
  const path = asNonEmptyString(record.path)
  if (path === undefined) return undefined
  if (record.version !== undefined && record.version !== null && asNonEmptyString(record.version) === undefined) {
    return undefined
  }
  if (record.package !== undefined && asNonEmptyString(record.package) === undefined) {
    return undefined
  }
  let identity: ArtifactIdentity | undefined
  if (record.identity !== undefined) {
    identity = parseArtifactIdentity(record.identity)
    if (identity === undefined) return undefined
  }
  const pkg = typeof record.package === "string" ? record.package : undefined
  return {
    path,
    version: typeof record.version === "string" ? record.version : null,
    ...(identity === undefined ? {} : { identity }),
    ...(pkg === undefined ? {} : { package: pkg }),
  }
}

// --- Stored-document decode -------------------------------------------------

// A stored receipt that fails decode is malformed evidence — setup
// surfaces name it, never silently skip it.
export const parseCatalogEvidence = (raw: unknown): CatalogEvidence | undefined => {
  const record = asPlainRecord(raw)
  if (record === undefined || record.v !== 1) return undefined
  const harness = asNonEmptyString(record.harness)
  if (harness === undefined) return undefined

  let acpBinary: CatalogBinaryStamp | undefined
  if (record.acpBinary !== undefined) {
    acpBinary = parseCatalogBinaryStamp(record.acpBinary)
    if (acpBinary === undefined) return undefined
  }
  let authEpoch: number | undefined
  if (record.authEpoch !== undefined) {
    if (typeof record.authEpoch !== "number" || !Number.isSafeInteger(record.authEpoch) || record.authEpoch < 0) {
      return undefined
    }
    authEpoch = record.authEpoch
  }
  let cwd: string | undefined
  if (record.cwd !== undefined) {
    cwd = asNonEmptyString(record.cwd)
    if (cwd === undefined) return undefined
  }
  let observedAt: string | undefined
  if (record.observedAt !== undefined) {
    observedAt = asNonEmptyString(record.observedAt)
    if (observedAt === undefined || !isCanonicalIsoTimestamp(observedAt)) return undefined
  }
  const rawModels = record.models
  if (rawModels !== undefined && !isStringArray(rawModels)) return undefined
  const rawModes = record.modes
  if (rawModes !== undefined && !isStringArray(rawModes)) return undefined
  const rawThinking = record.thinking
  if (rawThinking !== undefined && !isStringArray(rawThinking)) return undefined
  const rawPermissions = record.permissions
  if (rawPermissions !== undefined && !isStringArray(rawPermissions)) return undefined
  if (record.currentModel !== undefined && asNonEmptyString(record.currentModel) === undefined) return undefined
  if (record.currentMode !== undefined && asNonEmptyString(record.currentMode) === undefined) return undefined
  if (record.currentThinking !== undefined && asNonEmptyString(record.currentThinking) === undefined) return undefined
  if (record.currentPermissions !== undefined && asNonEmptyString(record.currentPermissions) === undefined) return undefined
  if (record.sessionAuthVerified !== undefined && typeof record.sessionAuthVerified !== "boolean") return undefined
  let catalog: CatalogMetadata | undefined
  if (record.catalog !== undefined) {
    catalog = parseCatalogMetadata(record.catalog)
    if (catalog === undefined) return undefined
  }

  const hasFullScope = acpBinary !== undefined && authEpoch !== undefined && cwd !== undefined && observedAt !== undefined
  if (!Array.isArray(record.updates) && !(record.updates === undefined && hasFullScope)) return undefined
  const rawUpdates: readonly unknown[] = Array.isArray(record.updates) ? record.updates : []
  const updates: CatalogEvidenceObservation[] = []
  for (const row of rawUpdates) {
    const entry = asPlainRecord(row)
    const source = asNonEmptyString(entry?.source)
    const rowObservedAt = asNonEmptyString(entry?.observedAt)
    const foreignSessionID = asNonEmptyString(entry?.foreignSessionID)
    if (
      entry === undefined ||
      (source !== "session/new" &&
        source !== "session/load" &&
        source !== "config_option_update" &&
        source !== "session/set_config_option" &&
        source !== "context-overflow" &&
        source !== "usage_update") ||
      rowObservedAt === undefined ||
      !isCanonicalIsoTimestamp(rowObservedAt) ||
      foreignSessionID === undefined
    ) {
      return undefined
    }
    if (entry.childSessionID !== undefined && asNonEmptyString(entry.childSessionID) === undefined) return undefined
    // Optional per-row scope stamp: when present each field validates like
    // its document-level counterpart — a corrupt stamp is malformed
    // evidence, never silently trusted.
    let rowHarness: string | undefined
    let rowAcpBinary: CatalogBinaryStamp | undefined
    let rowAuthEpoch: number | undefined
    let rowCwd: string | undefined
    if (entry.harness !== undefined) {
      rowHarness = asNonEmptyString(entry.harness)
      if (rowHarness === undefined) return undefined
    }
    if (entry.acpBinary !== undefined) {
      rowAcpBinary = parseCatalogBinaryStamp(entry.acpBinary)
      if (rowAcpBinary === undefined) return undefined
    }
    if (entry.authEpoch !== undefined) {
      if (typeof entry.authEpoch !== "number" || !Number.isSafeInteger(entry.authEpoch) || entry.authEpoch < 0) return undefined
      rowAuthEpoch = entry.authEpoch
    }
    if (entry.cwd !== undefined) {
      rowCwd = asNonEmptyString(entry.cwd)
      if (rowCwd === undefined) return undefined
    }
    let model: CatalogFacetEvidence | undefined
    let thinking: CatalogFacetEvidence | undefined
    let permissions: CatalogFacetEvidence | undefined
    let vendorCatalog: SessionVendorCatalog | undefined
    if (entry.model !== undefined && (model = parseFacet(entry.model)) === undefined) return undefined
    if (entry.thinking !== undefined && (thinking = parseFacet(entry.thinking)) === undefined) return undefined
    if (entry.permissions !== undefined && (permissions = parseFacet(entry.permissions)) === undefined) return undefined
    if (entry.vendorCatalog !== undefined) {
      if (source !== "session/new" && source !== "session/load") return undefined
      if ((vendorCatalog = parseSessionVendorCatalog(entry.vendorCatalog)) === undefined) return undefined
    }
    if (entry.sessionAuthVerified !== undefined) {
      if (typeof entry.sessionAuthVerified !== "boolean") return undefined
      if (entry.sessionAuthVerified && source !== "session/new" && source !== "session/load") return undefined
    }
    let contextLimit: { readonly model: string; readonly tokens: number } | undefined
    if (entry.contextLimit !== undefined) {
      const limit = asPlainRecord(entry.contextLimit)
      const limitModel = asNonEmptyString(limit?.model)
      if (limitModel === undefined || typeof limit?.tokens !== "number" || !Number.isSafeInteger(limit.tokens) || limit.tokens <= 0) return undefined
      contextLimit = { model: limitModel, tokens: limit.tokens }
    }
    updates.push({
      source,
      observedAt: rowObservedAt,
      foreignSessionID,
      ...(entry.childSessionID === undefined ? {} : { childSessionID: asNonEmptyString(entry.childSessionID)! }),
      ...(rowHarness === undefined ? {} : { harness: rowHarness }),
      ...(rowAcpBinary === undefined ? {} : { acpBinary: rowAcpBinary }),
      ...(rowAuthEpoch === undefined ? {} : { authEpoch: rowAuthEpoch }),
      ...(rowCwd === undefined ? {} : { cwd: rowCwd }),
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
      ...(permissions === undefined ? {} : { permissions }),
      ...(vendorCatalog === undefined ? {} : { vendorCatalog }),
      ...(typeof entry.sessionAuthVerified === "boolean" ? { sessionAuthVerified: entry.sessionAuthVerified } : {}),
      ...(contextLimit === undefined ? {} : { contextLimit }),
    })
  }
  return {
    v: 1,
    harness,
    ...(acpBinary === undefined ? {} : { acpBinary }),
    ...(authEpoch === undefined ? {} : { authEpoch }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(rawModels === undefined ? {} : { models: [...rawModels] }),
    ...(record.currentModel === undefined ? {} : { currentModel: asString(record.currentModel)! }),
    ...(rawModes === undefined ? {} : { modes: [...rawModes] }),
    ...(record.currentMode === undefined ? {} : { currentMode: asString(record.currentMode)! }),
    ...(rawThinking === undefined ? {} : { thinking: [...rawThinking] }),
    ...(record.currentThinking === undefined ? {} : { currentThinking: asString(record.currentThinking)! }),
    ...(rawPermissions === undefined ? {} : { permissions: [...rawPermissions] }),
    ...(record.currentPermissions === undefined ? {} : { currentPermissions: asString(record.currentPermissions)! }),
    ...(typeof record.sessionAuthVerified === "boolean" ? { sessionAuthVerified: record.sessionAuthVerified } : {}),
    ...(catalog === undefined ? {} : { catalog }),
    updates,
  }
}

// Two identity claims agree only when both are absent or every digest and
// dependency row matches — an absent stored claim never certifies bytes.
// Paths compare through host path identity (win32 folds case/separators,
// POSIX stays exact) instead of raw string equality.
const sameArtifactIdentity = (
  a: ArtifactIdentity | undefined,
  b: ArtifactIdentity | undefined,
  normalizePath: (path: string) => string = workspaceIdentity,
): boolean => {
  if (a === undefined || b === undefined) return a === b
  const samePath = (x: string | null, y: string | null): boolean =>
    x === y || (x !== null && y !== null && normalizePath(x) === normalizePath(y))
  return (
    samePath(a.realpath, b.realpath) &&
    a.sha256 === b.sha256 &&
    a.dependencies.length === b.dependencies.length &&
    a.dependencies.every(
      (dep, index) =>
        normalizePath(dep.path) === normalizePath(b.dependencies[index]!.path) &&
        samePath(dep.realpath, b.dependencies[index]!.realpath) &&
        dep.sha256 === b.dependencies[index]!.sha256,
    )
  )
}

// --- Artifact and workspace identity ----------------------------------------

export const normalizeWorkspaceIdentity = (cwd: string, platform?: string): string =>
  workspaceIdentity(cwd, platform)

export const catalogBinaryStampEqual = (
  a: CatalogBinaryStamp,
  b: CatalogBinaryStamp,
  normalizePath: (path: string) => string = workspaceIdentity,
): boolean =>
  normalizePath(a.path) === normalizePath(b.path) && (a.version ?? null) === (b.version ?? null) && sameArtifactIdentity(a.identity, b.identity, normalizePath) &&
  (a.package ?? null) === (b.package ?? null)

// --- Scope membership and freshness -----------------------------------------

export interface CatalogRowScopeExpectation {
  readonly harness?: string
  readonly acpBinary?: {
    readonly path: string | null
    readonly version?: string | null
    readonly identity?: ArtifactIdentity
    readonly package?: string
  }
  readonly authEpoch?: number
  readonly cwd?: string
}

/**
 * Two explicit scope lenses (no ambient default): `provider-catalog` matches
 * `(harness, acpBinary, authEpoch)` for cross-workspace inventory while keeping
 * `cwd` as provenance; `workspace-observation` joins `cwd` strictly for execution/health.
 */
export type CatalogScopeKind = "provider-catalog" | "workspace-observation"

export interface CatalogScopeIdentity {
  readonly harness: string
  readonly acpBinary: {
    readonly path: string | null
    readonly version: string | null
    readonly identity?: ArtifactIdentity
    readonly package?: string
  }
  readonly authEpoch: number
}

export type CatalogEvidenceScopeExpectation =
  | (CatalogScopeIdentity & { readonly kind: "provider-catalog" })
  | (CatalogScopeIdentity & { readonly kind: "workspace-observation"; readonly cwd: string })

// Foundation-local exhaustiveness guard (the vertical scope-admission
// `assertNever` stays out of this tier's imports): a third catalog scope
// kind fails typecheck at every consumer until its cwd rule is decided —
// an unhandled kind can never fall through to the weaker boundary.
const unreachableScopeKind = (kind: never): never => {
  throw new Error(`catalog-evidence: unreachable catalog scope kind ${JSON.stringify(kind)}`)
}

// The shared kind → membership mapping: only workspace observation joins
// `cwd` into the row boundary; provider catalog keeps it as provenance.
export const catalogScopeJoinsCwd = (kind: CatalogScopeKind): boolean => {
  switch (kind) {
    case "workspace-observation":
      return true
    case "provider-catalog":
      return false
    default:
      return unreachableScopeKind(kind)
  }
}

/**
 * The row-level membership boundary a declared lens derives: every lens
 * constrains harness, artifact and account epoch; only the
 * workspace-observation lens also constrains `cwd`.
 */
export const catalogMembershipExpectation = (
  expected: CatalogEvidenceScopeExpectation,
): CatalogRowScopeExpectation => {
  const identity: CatalogRowScopeExpectation = {
    harness: expected.harness,
    acpBinary: expected.acpBinary,
    authEpoch: expected.authEpoch,
  }
  switch (expected.kind) {
    case "provider-catalog":
      return identity
    case "workspace-observation":
      return { ...identity, cwd: expected.cwd }
    default:
      return unreachableScopeKind(expected)
  }
}

export type CatalogRowScopeVerdict =
  | { readonly kind: "in-scope" }
  | { readonly kind: "foreign-scope"; readonly mismatchedFields: readonly CatalogScopeMismatchField[] }
  | { readonly kind: "unknown-scope" }

/**
 * Evaluates a row/document stamp against expected fields: `in-scope` only when
 * every constrained field is carried and matches; `foreign-scope` outranks
 * `unknown-scope` so a foreign-stamped row is never laundered into unprovable.
 */
export const classifyRowScope = (
  stamped: {
    readonly harness?: string
    readonly acpBinary?: CatalogBinaryStamp
    readonly authEpoch?: number
    readonly cwd?: string
  },
  expected: CatalogRowScopeExpectation,
  normalizeCwd: (cwd: string) => string = normalizeWorkspaceIdentity,
): CatalogRowScopeVerdict => {
  const mismatchedFields: CatalogScopeMismatchField[] = []
  if (expected.harness !== undefined && stamped.harness !== undefined && stamped.harness !== expected.harness) {
    mismatchedFields.push("harness")
  }
  if (expected.acpBinary !== undefined && stamped.acpBinary !== undefined) {
    if (expected.acpBinary.path === null || normalizeCwd(stamped.acpBinary.path) !== normalizeCwd(expected.acpBinary.path)) {
      mismatchedFields.push("acpBinary.path")
    }
    if ((stamped.acpBinary.version ?? null) !== (expected.acpBinary.version ?? null)) {
      mismatchedFields.push("acpBinary.version")
    }
    if (!sameArtifactIdentity(stamped.acpBinary.identity, expected.acpBinary.identity, normalizeCwd)) {
      mismatchedFields.push("acpBinary.identity")
    }
    if (
      stamped.acpBinary.package !== undefined &&
      expected.acpBinary.package !== undefined &&
      stamped.acpBinary.package !== expected.acpBinary.package
    ) {
      mismatchedFields.push("acpBinary.package")
    }
  }
  if (expected.authEpoch !== undefined && stamped.authEpoch !== undefined && stamped.authEpoch !== expected.authEpoch) {
    mismatchedFields.push("authEpoch")
  }
  if (
    expected.cwd !== undefined &&
    stamped.cwd !== undefined &&
    normalizeCwd(stamped.cwd) !== normalizeCwd(expected.cwd)
  ) {
    mismatchedFields.push("cwd")
  }
  if (mismatchedFields.length > 0) return { kind: "foreign-scope", mismatchedFields }

  const unprovable =
    (expected.harness !== undefined && stamped.harness === undefined) ||
    (expected.acpBinary !== undefined &&
      (expected.acpBinary.path === null || stamped.acpBinary === undefined ||
        // Package present on exactly one side: the other side's evidence
        // cannot prove it served (or avoided) the pinned package variant.
        (expected.acpBinary.package ?? null) !== (stamped.acpBinary?.package ?? null))) ||
    (expected.authEpoch !== undefined && stamped.authEpoch === undefined) ||
    (expected.cwd !== undefined && stamped.cwd === undefined)
  return unprovable ? { kind: "unknown-scope" } : { kind: "in-scope" }
}

export const catalogEvidenceRowInScope = (
  row: CatalogEvidenceObservation,
  scope: CatalogRowScopeExpectation,
  normalizeCwd: (cwd: string) => string = normalizeWorkspaceIdentity,
): boolean => classifyRowScope(row, scope, normalizeCwd).kind === "in-scope"

// The scope stamps two bound observations must match exactly — raw
// equality on the written values (normalization is a reader's job), with
// the binary stamp compared through the shared identity check.
const sameBoundObservationScope = (a: CatalogEvidenceObservation, b: CatalogEvidenceObservation): boolean =>
  a.harness === b.harness &&
  a.authEpoch === b.authEpoch &&
  a.cwd === b.cwd &&
  (a.acpBinary === undefined
    ? b.acpBinary === undefined
    : b.acpBinary !== undefined && catalogBinaryStampEqual(a.acpBinary, b.acpBinary))

// Whether a context-bound observation restates the freshest bound
// FACT already in the tail — same model, same scope stamps, same tokens.
// observedAt/foreignSessionID/childSessionID are provenance of a sighting,
// never part of the fact; the comparison targets the newest same-model
// same-scope bound row regardless of which source recorded it, and a row
// carrying no bound is never a repeat.
export const unchangedContextLimitObservation = (
  row: CatalogEvidenceObservation,
  prior: readonly CatalogEvidenceObservation[],
): boolean => {
  const limit = row.contextLimit
  if (limit === undefined) return false
  for (let index = prior.length - 1; index >= 0; index--) {
    const entry = prior[index]!
    if (entry.contextLimit === undefined || entry.contextLimit.model !== limit.model) continue
    if (!sameBoundObservationScope(entry, row)) continue
    return entry.contextLimit.tokens === limit.tokens
  }
  return false
}

// `session/new`, `session/load`, `config_option_update` and
// `session/set_config_option` all carry the COMPLETE configOptions list per
// ACP v1: a facet absent from such a row is absent from that catalog, so
// the freshness scan terminates there — an older row's facet evidence is
// superseded wholesale.
const COMPLETE_OBSERVATION_SOURCES: ReadonlySet<CatalogObservationSource> = new Set([
  "session/new",
  "session/load",
  "config_option_update",
  "session/set_config_option",
])

export const isCompleteCatalogObservationRow = (
  row: Pick<CatalogEvidenceObservation, "source">,
): boolean => COMPLETE_OBSERVATION_SOURCES.has(row.source)

/**
 * Scans a chronological observation tail (oldest first) for the newest facet values
 * and `sessionAuthVerified`, stopping at the newest COMPLETE observation so an absent
 * facet on a complete catalog supersedes older rows rather than inheriting stale choices.
 */
export const freshestCatalogFacetEvidence = (
  updates: readonly CatalogEvidenceObservation[],
): {
  readonly model?: CatalogFacetEvidence
  readonly thinking?: CatalogFacetEvidence
  readonly permissions?: CatalogFacetEvidence
  readonly sessionAuthVerified?: boolean
} => {
  let model: CatalogFacetEvidence | undefined
  let thinking: CatalogFacetEvidence | undefined
  let permissions: CatalogFacetEvidence | undefined
  let sessionAuthVerified: boolean | undefined
  for (let index = updates.length - 1; index >= 0; index--) {
    const row = updates[index]!
    model ??= row.model
    thinking ??= row.thinking
    permissions ??= row.permissions
    sessionAuthVerified ??= row.sessionAuthVerified
    if (isCompleteCatalogObservationRow(row)) break
  }
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(sessionAuthVerified === undefined ? {} : { sessionAuthVerified }),
  }
}

// --- Scope evaluation -------------------------------------------------------

export const evaluateCatalogEvidenceScope = (
  raw: unknown,
  expected: CatalogEvidenceScopeExpectation,
  normalizeCwd: (cwd: string) => string = normalizeWorkspaceIdentity,
): CatalogHintSummary => {
  if (raw === undefined) {
    return { status: "absent", catalogSource: "none" }
  }
  const parsed = parseCatalogEvidence(raw)
  if (parsed === undefined) {
    return {
      status: "malformed",
      catalogSource: "none",
      staleReason: "catalog-evidence record failed schema validation",
    }
  }
  if (
    parsed.acpBinary === undefined ||
    parsed.authEpoch === undefined ||
    parsed.cwd === undefined ||
    parsed.observedAt === undefined
  ) {
    return {
      status: "stale",
      catalogSource: "none",
      staleReason: "catalog-evidence record has no scope stamp (acpBinary, authEpoch, cwd, observedAt)",
    }
  }
  const scope: CatalogScopeStamp = {
    harness: parsed.harness,
    acpBinary: parsed.acpBinary,
    authEpoch: parsed.authEpoch,
    cwd: parsed.cwd,
    observedAt: parsed.observedAt,
  }
  // The document stamp is classified through the same verdict every row
  // gets: a fully-carried stamp is in-scope or provably foreign — a null
  // caller path is a provable path mismatch, never fresh. The caller's
  // declared lens decides whether `cwd` joins membership; the persisted
  // stamp keeps it regardless.
  const membership = catalogMembershipExpectation(expected)
  const verdict = classifyRowScope(
    { harness: parsed.harness, acpBinary: parsed.acpBinary, authEpoch: parsed.authEpoch, cwd: parsed.cwd },
    membership,
    normalizeCwd,
  )
  if (verdict.kind !== "in-scope") {
    return {
      status: "stale",
      catalogSource: "none",
      staleReason:
        verdict.kind === "foreign-scope"
          ? `cached catalog scope mismatch on ${verdict.mismatchedFields.join(", ")}`
          : "catalog-evidence record scope is unprovable (missing scope stamp fields or asymmetric package identity)",
      ...(verdict.kind === "foreign-scope" ? { mismatchedFields: verdict.mismatchedFields } : {}),
      scope,
    }
  }
  // Fresh-scope membership: the freshest IN-SCOPE observation row wins —
  // rows carry their own scope stamp, so a restamped document's tail may
  // hold other scopes' history without ever feeding this evaluation.
  // Top-level arrays remain the writers' refreshed copy.
  const scopedUpdates = parsed.updates.filter((row) =>
    catalogEvidenceRowInScope(row, membership, normalizeCwd))
  const hasCompleteRow = scopedUpdates.some(isCompleteCatalogObservationRow)
  const freshest = freshestCatalogFacetEvidence(scopedUpdates)
  const models = freshest.model?.choices ?? (hasCompleteRow ? undefined : parsed.models)
  const currentModel = freshest.model?.current ?? (hasCompleteRow ? undefined : parsed.currentModel)
  const modes = parsed.modes
  const currentMode = parsed.currentMode
  const thinking = freshest.thinking?.choices ?? (hasCompleteRow ? undefined : parsed.thinking)
  const currentThinking = freshest.thinking?.current ?? (hasCompleteRow ? undefined : parsed.currentThinking)
  const permissions = freshest.permissions?.choices ?? (hasCompleteRow ? undefined : parsed.permissions)
  const currentPermissions = freshest.permissions?.current ?? (hasCompleteRow ? undefined : parsed.currentPermissions)
  const sessionAuthVerified = freshest.sessionAuthVerified ?? (hasCompleteRow ? undefined : parsed.sessionAuthVerified)
  const catalog = freshest.model?.catalog ?? (hasCompleteRow ? undefined : parsed.catalog)

  return {
    status: "fresh",
    catalogSource: "cached-session",
    scope,
    ...(models === undefined ? {} : { models: [...models] }),
    ...(currentModel === undefined ? {} : { currentModel }),
    ...(modes === undefined ? {} : { modes: [...modes] }),
    ...(currentMode === undefined ? {} : { currentMode }),
    ...(thinking === undefined ? {} : { thinking: [...thinking] }),
    ...(currentThinking === undefined ? {} : { currentThinking }),
    ...(permissions === undefined ? {} : { permissions: [...permissions] }),
    ...(currentPermissions === undefined ? {} : { currentPermissions }),
    ...(sessionAuthVerified === undefined ? {} : { sessionAuthVerified }),
    ...(catalog === undefined ? {} : { catalog }),
  }
}

export type ResolvedContextLimitSource =
  | "operator-override"
  | "usage_update"
  | "context-overflow"
  | "documented"

export interface ResolvedContextLimit {
  readonly tokens: number
  readonly source: ResolvedContextLimitSource
}

// Strict M5 R3 context-window evidence precedence:
// 1. Operator override (`policy.contextLimits[modelId]`)
// 2. Latest in-scope `usage_update` `size`
// 3. Latest in-scope learned `context-overflow` `tokens`
// 4. Latest in-scope catalog-documented `contextLimit` (`session/new`, `session/load`, `config_option_update`)
// 5. `undefined` (callers publish `0` as honest unknown; never invent speculative limits)
const modelSelectionCandidates = (key: string | undefined): readonly string[] => {
  if (key === undefined || key === "") return []
  const noVariant = key.split("#")[0]!
  const slashIdx = key.indexOf("/")
  const noProvider = slashIdx === -1 ? key : key.slice(slashIdx + 1)
  return [...new Set([key, noVariant, noProvider, noProvider.split("#")[0]!])]
}

export const resolveCatalogContextLimit = (input: {
  readonly modelId: string | undefined
  readonly scopedRows: readonly CatalogEvidenceObservation[]
  readonly operatorLimits?: Readonly<Record<string, number>>
  readonly operatorModelId?: string
  readonly fallbackModelId?: string
  readonly allowNewerOverflowOverride?: boolean
}): ResolvedContextLimit | undefined => {
  if (input.operatorLimits !== undefined) {
    for (const rawKey of [input.operatorModelId, input.modelId, input.fallbackModelId]) {
      for (const candidate of modelSelectionCandidates(rawKey)) {
        const operator = input.operatorLimits[candidate]
        if (operator !== undefined && Number.isSafeInteger(operator) && operator > 0) {
          return { tokens: operator, source: "operator-override" }
        }
      }
    }
  }
  const acceptedModels = input.modelId === undefined ? undefined : new Set(modelSelectionCandidates(input.modelId))
  const matchesModel = (row: CatalogEvidenceObservation): row is CatalogEvidenceObservation & {
    readonly contextLimit: { readonly model: string; readonly tokens: number }
  } =>
    row.contextLimit !== undefined &&
    Number.isFinite(row.contextLimit.tokens) &&
    row.contextLimit.tokens > 0 &&
    (acceptedModels === undefined || acceptedModels.has(row.contextLimit.model))

  let usageIdx = -1
  let overflowIdx = -1
  for (let index = input.scopedRows.length - 1; index >= 0; index -= 1) {
    const row = input.scopedRows[index]!
    if (!matchesModel(row)) continue
    if (usageIdx === -1 && row.source === "usage_update") usageIdx = index
    if (overflowIdx === -1 && row.source === "context-overflow") overflowIdx = index
    if (usageIdx !== -1 && overflowIdx !== -1) break
  }
  if (input.allowNewerOverflowOverride === true && overflowIdx > usageIdx && overflowIdx !== -1) {
    return { tokens: input.scopedRows[overflowIdx]!.contextLimit!.tokens, source: "context-overflow" }
  }
  if (usageIdx !== -1) return { tokens: input.scopedRows[usageIdx]!.contextLimit!.tokens, source: "usage_update" }
  if (overflowIdx !== -1) return { tokens: input.scopedRows[overflowIdx]!.contextLimit!.tokens, source: "context-overflow" }
  for (let index = input.scopedRows.length - 1; index >= 0; index -= 1) {
    const row = input.scopedRows[index]!
    if (matchesModel(row)) return { tokens: row.contextLimit.tokens, source: "documented" }
  }
  return undefined
}
