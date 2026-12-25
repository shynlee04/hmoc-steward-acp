import { workspaceIdentity } from "../cross-os-platform"
import type { ArtifactIdentity } from "../cross-os-platform"
import { sameArtifactIdentity } from "./catalog-metadata"

export const isCanonicalIsoTimestamp = (value: string): boolean => {
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.toISOString() === value
}

export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

export type CatalogObservationSource =
  | "session/new"
  | "session/load"
  | "config_option_update"
  | "session/set_config_option"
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

export type CatalogBinaryStamp = {
  readonly path: string
  readonly version: string | null
  readonly identity?: ArtifactIdentity
  readonly package?: string
}

export type CatalogScopeStamp = {
  readonly harness: string
  readonly acpBinary: CatalogBinaryStamp
  readonly authEpoch: number
  readonly accountId?: string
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
  | "accountId"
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

export type CatalogObservationLike = {
  readonly source: CatalogObservationSource
  readonly observedAt: string
  readonly foreignSessionID: string
  readonly childSessionID?: string
  readonly harness?: string
  readonly acpBinary?: CatalogBinaryStamp
  readonly authEpoch?: number
  readonly accountId?: string
  readonly cwd?: string
  readonly model?: CatalogFacetEvidence
  readonly thinking?: CatalogFacetEvidence
  readonly permissions?: CatalogFacetEvidence
  readonly sessionAuthVerified?: boolean
  readonly contextLimit?: {
    readonly model: string
    readonly tokens: number
  }
  readonly modelContextLimits?: readonly {
    readonly model: string
    readonly tokens: number
  }[]
}

export type CatalogEvidenceLike = {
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
  readonly updates: readonly CatalogObservationLike[]
}

export const normalizeWorkspaceIdentity = (cwd: string, platform?: string): string =>
  workspaceIdentity(cwd, platform)

export const catalogBinaryStampEqual = (
  a: CatalogBinaryStamp,
  b: CatalogBinaryStamp,
  normalizePath: (path: string) => string = workspaceIdentity,
): boolean =>
  normalizePath(a.path) === normalizePath(b.path) &&
  (a.version ?? null) === (b.version ?? null) &&
  sameArtifactIdentity(a.identity, b.identity, normalizePath) &&
  (a.package ?? null) === (b.package ?? null)

export const catalogBinaryStampMatchesOneWay = (
  stamped: CatalogBinaryStamp,
  expected: CatalogBinaryStamp,
  normalizePath: (path: string) => string = workspaceIdentity,
): boolean =>
  normalizePath(stamped.path) === normalizePath(expected.path) &&
  (stamped.package ?? null) === (expected.package ?? null) &&
  sameArtifactIdentity(stamped.identity, expected.identity, normalizePath) &&
  ((stamped.version ?? null) === (expected.version ?? null) ||
    (stamped.version === null &&
      expected.version !== null &&
      stamped.identity !== undefined &&
      expected.identity !== undefined))

export interface CatalogRowScopeExpectation {
  readonly harness?: string
  readonly acpBinary?: {
    readonly path: string | null
    readonly version?: string | null
    readonly identity?: ArtifactIdentity
    readonly package?: string
  }
  readonly authEpoch?: number
  readonly accountId?: string
  readonly cwd?: string
}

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
  readonly accountId?: string
}

export type CatalogEvidenceScopeExpectation =
  | (CatalogScopeIdentity & { readonly kind: "provider-catalog" })
  | (CatalogScopeIdentity & { readonly kind: "workspace-observation"; readonly cwd: string })

const unreachableScopeKind = (kind: never): never => {
  throw new Error(`catalog-evidence: unreachable catalog scope kind ${JSON.stringify(kind)}`)
}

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

export const catalogMembershipExpectation = (
  expected: CatalogEvidenceScopeExpectation,
): CatalogRowScopeExpectation => {
  const identity: CatalogRowScopeExpectation = {
    harness: expected.harness,
    acpBinary: expected.acpBinary,
    authEpoch: expected.authEpoch,
    ...(expected.accountId === undefined ? {} : { accountId: expected.accountId }),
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

export const evaluateRowScope = (
  stamped: {
    readonly harness?: string
    readonly acpBinary?: CatalogBinaryStamp
    readonly authEpoch?: number
    readonly accountId?: string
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
    const versionMatches =
      (stamped.acpBinary.version ?? null) === (expected.acpBinary.version ?? null) ||
      (stamped.acpBinary.version === null &&
        expected.acpBinary.version !== null &&
        stamped.acpBinary.identity !== undefined &&
        expected.acpBinary.identity !== undefined &&
        sameArtifactIdentity(stamped.acpBinary.identity, expected.acpBinary.identity, normalizeCwd))
    if (!versionMatches) mismatchedFields.push("acpBinary.version")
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
  if (expected.accountId !== undefined && stamped.accountId !== undefined && stamped.accountId !== expected.accountId) {
    mismatchedFields.push("accountId")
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
      (expected.acpBinary.path === null ||
        stamped.acpBinary === undefined ||
        (expected.acpBinary.package ?? null) !== (stamped.acpBinary?.package ?? null))) ||
    (expected.authEpoch !== undefined && stamped.authEpoch === undefined) ||
    (expected.accountId !== undefined && stamped.accountId === undefined) ||
    (expected.cwd !== undefined && stamped.cwd === undefined)
  return unprovable ? { kind: "unknown-scope" } : { kind: "in-scope" }
}

export const catalogEvidenceRowInScope = (
  row: CatalogObservationLike,
  scope: CatalogRowScopeExpectation,
  normalizeCwd: (cwd: string) => string = normalizeWorkspaceIdentity,
): boolean => evaluateRowScope(row, scope, normalizeCwd).kind === "in-scope"

const sameBoundObservationScope = (a: CatalogObservationLike, b: CatalogObservationLike): boolean =>
  a.harness === b.harness &&
  a.authEpoch === b.authEpoch &&
  a.accountId === b.accountId &&
  a.cwd === b.cwd &&
  (a.acpBinary === undefined
    ? b.acpBinary === undefined
    : b.acpBinary !== undefined && catalogBinaryStampEqual(a.acpBinary, b.acpBinary))

export const unchangedContextLimitObservation = (
  row: CatalogObservationLike,
  prior: readonly CatalogObservationLike[],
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

const COMPLETE_OBSERVATION_SOURCES: ReadonlySet<CatalogObservationSource> = new Set([
  "session/new",
  "session/load",
  "config_option_update",
  "session/set_config_option",
])

export const isCompleteCatalogObservationRow = (
  row: Pick<CatalogObservationLike, "source">,
): boolean => COMPLETE_OBSERVATION_SOURCES.has(row.source)

export const freshestCatalogFacetEvidence = (
  updates: readonly CatalogObservationLike[],
): {
  readonly model?: CatalogFacetEvidence
  readonly thinking?: CatalogFacetEvidence
  readonly permissions?: CatalogFacetEvidence
  readonly sessionAuthVerified?: boolean
} => {
  let model: CatalogFacetEvidence | undefined
  let thinking: CatalogFacetEvidence | undefined
  let permissions: CatalogFacetEvidence | undefined
  for (let index = updates.length - 1; index >= 0; index--) {
    const row = updates[index]!
    model ??= row.model
    thinking ??= row.thinking
    permissions ??= row.permissions
    if (isCompleteCatalogObservationRow(row)) break
  }
  let sessionAuthVerified: boolean | undefined
  for (let index = updates.length - 1; index >= 0; index--) {
    const row = updates[index]!
    if (row.sessionAuthVerified !== undefined) {
      sessionAuthVerified = row.sessionAuthVerified
      break
    }
    if (row.source === "session/new" || row.source === "session/load") break
  }
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(sessionAuthVerified === undefined ? {} : { sessionAuthVerified }),
  }
}

export const evaluateParsedCatalogScope = (
  parsed: CatalogEvidenceLike,
  expected: CatalogEvidenceScopeExpectation,
  normalizeCwd: (cwd: string) => string = normalizeWorkspaceIdentity,
): CatalogHintSummary => {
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
    ...(parsed.accountId === undefined ? {} : { accountId: parsed.accountId }),
    cwd: parsed.cwd,
    observedAt: parsed.observedAt,
  }
  const membership = catalogMembershipExpectation(expected)
  const verdict = evaluateRowScope(
    {
      harness: parsed.harness,
      acpBinary: parsed.acpBinary,
      authEpoch: parsed.authEpoch,
      ...(parsed.accountId === undefined ? {} : { accountId: parsed.accountId }),
      cwd: parsed.cwd,
    },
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
