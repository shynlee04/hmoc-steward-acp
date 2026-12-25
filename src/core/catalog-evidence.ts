import type { ConfigOption, ConfigOptionChoice } from "../acp-types"
import type { SessionVendorCatalog } from "../wire-dialect-core"
import type { ArtifactIdentity } from "../cross-os-platform"
import { asPlainRecord } from "../protocol/plain-record"
import { parseArtifactIdentity, parseMetadataSectionsAndRows } from "./catalog-metadata"
import {
  evaluateParsedCatalogScope,
  evaluateRowScope,
  isCanonicalIsoTimestamp,
  isStringArray,
  normalizeWorkspaceIdentity,
  type CatalogBinaryStamp,
  type CatalogEvidenceScopeExpectation,
  type CatalogFacetEvidence,
  type CatalogHintSummary,
  type CatalogMetadata,
  type CatalogObservationLike,
  type CatalogRowScopeExpectation,
  type CatalogRowScopeVerdict,
} from "./catalog-scope"

export {
  catalogBinaryStampEqual,
  catalogBinaryStampMatchesOneWay,
  catalogEvidenceRowInScope,
  catalogMembershipExpectation,
  catalogScopeJoinsCwd,
  freshestCatalogFacetEvidence,
  isCanonicalIsoTimestamp,
  isCompleteCatalogObservationRow,
  isStringArray,
  normalizeWorkspaceIdentity,
  unchangedContextLimitObservation,
  type CatalogBinaryStamp,
  type CatalogEvidenceScopeExpectation,
  type CatalogFacetEvidence,
  type CatalogHintSummary,
  type CatalogMetadata,
  type CatalogMetadataRow,
  type CatalogMetadataSection,
  type CatalogObservationSource,
  type CatalogRowScopeExpectation,
  type CatalogRowScopeVerdict,
  type CatalogScopeIdentity,
  type CatalogScopeKind,
  type CatalogScopeMismatchField,
  type CatalogScopeStamp,
  type CatalogSource,
} from "./catalog-scope"
export {
  resolveCatalogContextLimit,
  type ResolvedContextLimit,
  type ResolvedContextLimitSource,
} from "./catalog-context"

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined
const asEpochMs = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

export const CATALOG_EVIDENCE_PREFIX = "catalog-evidence/"
export const catalogEvidenceKey = (harnessId: string): string => `${CATALOG_EVIDENCE_PREFIX}${harnessId}`

export type CatalogEvidenceObservation = CatalogObservationLike & {
  readonly vendorCatalog?: SessionVendorCatalog
}

export type CatalogEvidence = {
  readonly v: 1
  readonly harness: string
  readonly acpBinary?: CatalogBinaryStamp
  readonly authEpoch?: number
  readonly accountId?: string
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

export interface ForeignOptionCatalog {
  readonly optionId: string
  readonly category?: string
  readonly type?: string
  readonly description?: string
  readonly currentValue?: string
  readonly values: ReadonlyArray<string>
  readonly options: ReadonlyArray<ConfigOptionChoice>
  readonly _meta?: Record<string, unknown> | null
}

const CATALOG_METADATA_TOP_KEYS: ReadonlySet<string> = new Set([
  "fetchId", "version", "issuedAt", "refreshAt", "recommendedKey", "fallbackKey", "sections", "rows",
])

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

  const decoded = parseMetadataSectionsAndRows(record.sections, record.rows)
  if (decoded === undefined) return undefined
  return {
    fetchId,
    ...(record.version === undefined ? {} : { version: asNonEmptyString(record.version)! }),
    ...(record.issuedAt === undefined ? {} : { issuedAt: asEpochMs(record.issuedAt)! }),
    ...(record.refreshAt === undefined ? {} : { refreshAt: asEpochMs(record.refreshAt)! }),
    ...(record.recommendedKey === undefined ? {} : { recommendedKey: asNonEmptyString(record.recommendedKey)! }),
    ...(record.fallbackKey === undefined ? {} : { fallbackKey: asNonEmptyString(record.fallbackKey)! }),
    ...(decoded.sections === undefined ? {} : { sections: decoded.sections }),
    rows: decoded.rows,
  }
}

export const extractCatalogFacetEvidence = (option: ConfigOption | undefined): CatalogFacetEvidence | undefined => {
  if (option === undefined) return undefined
  return {
    choices: (option.options ?? []).map((choice) => choice.value).filter((value) => value.length > 0),
    ...(option.currentValue === undefined ? {} : { current: option.currentValue }),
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

const parseObservationRow = (row: unknown): CatalogEvidenceObservation | undefined => {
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
  let rowHarness: string | undefined
  let rowAcpBinary: CatalogBinaryStamp | undefined
  let rowAuthEpoch: number | undefined
  let rowAccountId: string | undefined
  let rowCwd: string | undefined
  if (entry.harness !== undefined && (rowHarness = asNonEmptyString(entry.harness)) === undefined) return undefined
  if (entry.acpBinary !== undefined && (rowAcpBinary = parseCatalogBinaryStamp(entry.acpBinary)) === undefined) return undefined
  if (entry.authEpoch !== undefined) {
    if (typeof entry.authEpoch !== "number" || !Number.isSafeInteger(entry.authEpoch) || entry.authEpoch < 0) return undefined
    rowAuthEpoch = entry.authEpoch
  }
  if (entry.accountId !== undefined && (rowAccountId = asNonEmptyString(entry.accountId)) === undefined) return undefined
  if (entry.cwd !== undefined && (rowCwd = asNonEmptyString(entry.cwd)) === undefined) return undefined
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
  let modelContextLimits: { readonly model: string; readonly tokens: number }[] | undefined
  if (entry.modelContextLimits !== undefined) {
    if (!Array.isArray(entry.modelContextLimits) || entry.modelContextLimits.length > 512) return undefined
    if (source !== "session/new" && source !== "session/load") return undefined
    const parsedLimits: { readonly model: string; readonly tokens: number }[] = []
    for (const rawLimit of entry.modelContextLimits) {
      const limit = asPlainRecord(rawLimit)
      const limitModel = asNonEmptyString(limit?.model)
      if (limitModel === undefined || typeof limit?.tokens !== "number" || !Number.isSafeInteger(limit.tokens) || limit.tokens <= 0) return undefined
      parsedLimits.push({ model: limitModel, tokens: limit.tokens })
    }
    if (parsedLimits.length > 0) modelContextLimits = parsedLimits
  }
  return {
    source,
    observedAt: rowObservedAt,
    foreignSessionID,
    ...(entry.childSessionID === undefined ? {} : { childSessionID: asNonEmptyString(entry.childSessionID)! }),
    ...(rowHarness === undefined ? {} : { harness: rowHarness }),
    ...(rowAcpBinary === undefined ? {} : { acpBinary: rowAcpBinary }),
    ...(rowAuthEpoch === undefined ? {} : { authEpoch: rowAuthEpoch }),
    ...(rowAccountId === undefined ? {} : { accountId: rowAccountId }),
    ...(rowCwd === undefined ? {} : { cwd: rowCwd }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(vendorCatalog === undefined ? {} : { vendorCatalog }),
    ...(typeof entry.sessionAuthVerified === "boolean" ? { sessionAuthVerified: entry.sessionAuthVerified } : {}),
    ...(contextLimit === undefined ? {} : { contextLimit }),
    ...(modelContextLimits === undefined ? {} : { modelContextLimits }),
  }
}

export const parseCatalogEvidence = (raw: unknown): CatalogEvidence | undefined => {
  const record = asPlainRecord(raw)
  if (record === undefined || record.v !== 1) return undefined
  const harness = asNonEmptyString(record.harness)
  if (harness === undefined) return undefined

  let acpBinary: CatalogBinaryStamp | undefined
  if (record.acpBinary !== undefined && (acpBinary = parseCatalogBinaryStamp(record.acpBinary)) === undefined) return undefined
  let authEpoch: number | undefined
  if (record.authEpoch !== undefined) {
    if (typeof record.authEpoch !== "number" || !Number.isSafeInteger(record.authEpoch) || record.authEpoch < 0) return undefined
    authEpoch = record.authEpoch
  }
  let accountId: string | undefined
  if (record.accountId !== undefined && (accountId = asNonEmptyString(record.accountId)) === undefined) return undefined
  let cwd: string | undefined
  if (record.cwd !== undefined && (cwd = asNonEmptyString(record.cwd)) === undefined) return undefined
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
  if (record.catalog !== undefined && (catalog = parseCatalogMetadata(record.catalog)) === undefined) return undefined

  const hasFullScope = acpBinary !== undefined && authEpoch !== undefined && cwd !== undefined && observedAt !== undefined
  if (!Array.isArray(record.updates) && !(record.updates === undefined && hasFullScope)) return undefined
  const rawUpdates: readonly unknown[] = Array.isArray(record.updates) ? record.updates : []
  const updates: CatalogEvidenceObservation[] = []
  for (const row of rawUpdates) {
    const parsedRow = parseObservationRow(row)
    if (parsedRow === undefined) return undefined
    updates.push(parsedRow)
  }
  return {
    v: 1,
    harness,
    ...(acpBinary === undefined ? {} : { acpBinary }),
    ...(authEpoch === undefined ? {} : { authEpoch }),
    ...(accountId === undefined ? {} : { accountId }),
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

export const classifyRowScope = (
  stamped: {
    readonly harness?: string
    readonly acpBinary?: CatalogBinaryStamp
    readonly authEpoch?: number
    readonly accountId?: string
    readonly cwd?: string
  },
  expected: CatalogRowScopeExpectation,
  normalizeCwd: (cwd: string) => string = normalizeWorkspaceIdentity,
): CatalogRowScopeVerdict => evaluateRowScope(stamped, expected, normalizeCwd)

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
  return evaluateParsedCatalogScope(parsed, expected, normalizeCwd)
}
