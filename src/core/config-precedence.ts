import { computeBytesSha256 } from "../cross-os-platform"
import { isPlainRecord } from "../protocol/plain-record"
import type { ProviderBridgeMode, ProviderConfigSource, ProviderConfigSources, ProviderScope } from "../protocol/provider-rpc"

export type { ProviderConfigSource, ProviderConfigSources }
export type ProviderConfigField = "enabled" | "binaryPath" | "bridgeMode"

type DeclarativeField = ProviderConfigField

export interface DeclarativeProviderOverride {
  readonly optIn?: boolean
  readonly binaryPath?: string
  readonly bridgeMode?: ProviderBridgeMode
}

export interface ProviderOverrideFields {
  readonly enabled?: boolean
  readonly binaryPath?: string | null
  readonly bridgeMode?: ProviderBridgeMode
}

export type ProviderFieldFingerprints = Readonly<Record<string, string>>
export type ProviderFingerprintTable = Readonly<Record<string, ProviderFieldFingerprints>>
export type ProviderProjectFingerprintTable = Readonly<Record<string, ProviderFingerprintTable>>

export interface ProviderOverrideDocumentSlice<T extends ProviderOverrideFields = ProviderOverrideFields> {
  readonly overrides: Readonly<Record<string, T>>
  readonly declarativeFingerprints?: ProviderFingerprintTable
  readonly projectDeclarativeFingerprints?: ProviderProjectFingerprintTable
}

export type OverrideFingerprintTarget =
  | { readonly kind: "project-doc"; readonly fingerprint: string | undefined }
  | { readonly kind: "global-doc"; readonly projectKey: string | undefined; readonly fingerprint: string | undefined }

export interface EffectiveProviderOverride {
  readonly override: ProviderOverrideFields
  readonly sources: ProviderConfigSources
}

interface ProviderOverrideLayer {
  readonly override: ProviderOverrideFields
  readonly fingerprints?: ProviderFieldFingerprints
}

interface EffectiveProviderOverrideInput {
  readonly scope: "global" | "project"
  readonly declarative?: DeclarativeProviderOverride
  readonly global?: ProviderOverrideLayer
  readonly project?: ProviderOverrideLayer
}

type MutableOverride = { -readonly [K in keyof ProviderOverrideFields]: ProviderOverrideFields[K] }

const DECLARATIVE_FIELDS: readonly DeclarativeField[] = ["enabled", "binaryPath", "bridgeMode"]
const FINGERPRINT_DIGEST_RE = /^[0-9a-f]{64}$/

const isUnsafeKey = (key: string): boolean =>
  key === "__proto__" || key === "constructor" || key === "prototype"

const ownEntry = <T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  record !== undefined && !isUnsafeKey(key) && Object.hasOwn(record, key) ? record[key] : undefined

const cloneSafeRecord = <T>(record: Readonly<Record<string, T>> | undefined): Record<string, T> => {
  const out: Record<string, T> = {}
  if (record === undefined) return out
  for (const [key, value] of Object.entries(record)) {
    if (!isUnsafeKey(key)) out[key] = value
  }
  return out
}

const cloneFingerprintTable = (
  source: ProviderFingerprintTable | undefined,
): Record<string, ProviderFieldFingerprints> => {
  const out: Record<string, ProviderFieldFingerprints> = {}
  if (source === undefined) return out
  for (const [harness, entry] of Object.entries(source)) {
    if (isUnsafeKey(harness)) continue
    const safeFields = cloneSafeRecord(entry)
    if (Object.keys(safeFields).length > 0) out[harness] = safeFields
  }
  return out
}

const fieldDigest = (field: DeclarativeField, value: string | boolean): string =>
  computeBytesSha256(new TextEncoder().encode(JSON.stringify([field, value])))

const declarativeValueFor = (
  declarative: DeclarativeProviderOverride,
  field: DeclarativeField,
): string | boolean | undefined => {
  if (field === "enabled") {
    return Object.hasOwn(declarative, "optIn") && typeof declarative.optIn === "boolean"
      ? declarative.optIn
      : undefined
  }
  if (!Object.hasOwn(declarative, field)) return undefined
  return declarative[field]
}

const declarativeFingerprints = (declarative: DeclarativeProviderOverride): ProviderFieldFingerprints => {
  const out: Record<string, string> = {}
  for (const field of DECLARATIVE_FIELDS) {
    const value = declarativeValueFor(declarative, field)
    if (value !== undefined) out[field] = fieldDigest(field, value)
  }
  return out
}

const validKvField = (stored: string | undefined, expected: string | undefined): boolean =>
  stored === undefined ? expected === undefined : stored === expected

const parseBridgeMode = (v: unknown): ProviderBridgeMode | undefined =>
  typeof v === "boolean" || v === "same-provider" || v === "same-provider-auto" ? v : undefined

export type OverrideDocumentSliceParseResult =
  | { readonly kind: "ok"; readonly slice: ProviderOverrideDocumentSlice }
  | { readonly kind: "invalid"; readonly reason: string }

const parseOverrideFieldsStrict = (
  v: unknown,
  harnessId: string,
): { readonly kind: "ok"; readonly value: ProviderOverrideFields } | { readonly kind: "invalid"; readonly reason: string } => {
  if (!isPlainRecord(v)) return { kind: "invalid", reason: `overrides.${harnessId} must be a plain object` }
  const rawEnabled = ownEntry(v, "enabled")
  if (Object.hasOwn(v, "enabled") && rawEnabled !== undefined && typeof rawEnabled !== "boolean") {
    return { kind: "invalid", reason: `overrides.${harnessId}.enabled must be a boolean` }
  }
  const rawOptIn = ownEntry(v, "optIn")
  if (Object.hasOwn(v, "optIn") && rawOptIn !== undefined && typeof rawOptIn !== "boolean") {
    return { kind: "invalid", reason: `overrides.${harnessId}.optIn must be a boolean` }
  }
  if (typeof rawEnabled === "boolean" && typeof rawOptIn === "boolean" && rawEnabled !== rawOptIn) {
    return { kind: "invalid", reason: `overrides.${harnessId}.enabled conflicts with optIn` }
  }
  const rawBinaryPath = ownEntry(v, "binaryPath")
  if (Object.hasOwn(v, "binaryPath") && rawBinaryPath !== undefined && rawBinaryPath !== null && typeof rawBinaryPath !== "string") {
    return { kind: "invalid", reason: `overrides.${harnessId}.binaryPath must be a string or null` }
  }
  const rawBridgeMode = ownEntry(v, "bridgeMode")
  if (Object.hasOwn(v, "bridgeMode") && rawBridgeMode !== undefined && parseBridgeMode(rawBridgeMode) === undefined) {
    return { kind: "invalid", reason: `overrides.${harnessId}.bridgeMode has an invalid value` }
  }
  const rawRuntimeVariant = ownEntry(v, "runtimeVariant")
  if (Object.hasOwn(v, "runtimeVariant") && rawRuntimeVariant !== undefined && typeof rawRuntimeVariant !== "string") {
    return { kind: "invalid", reason: `overrides.${harnessId}.runtimeVariant must be a string` }
  }
  const enabled = typeof rawEnabled === "boolean" ? rawEnabled : typeof rawOptIn === "boolean" ? rawOptIn : undefined
  const binaryPath = rawBinaryPath === null ? null : typeof rawBinaryPath === "string" ? rawBinaryPath : undefined
  const bridgeMode = parseBridgeMode(rawBridgeMode)
  return {
    kind: "ok",
    value: {
      ...(enabled === undefined ? {} : { enabled }),
      ...(binaryPath === undefined ? {} : { binaryPath }),
      ...(bridgeMode === undefined ? {} : { bridgeMode }),
    },
  }
}

const parseDeclarativeFingerprintsStrict = (
  raw: unknown,
  label: string,
): { readonly kind: "ok"; readonly table: ProviderFingerprintTable | undefined } | { readonly kind: "invalid"; readonly reason: string } => {
  if (!isPlainRecord(raw)) return { kind: "invalid", reason: `${label} must be a plain object` }
  const table: Record<string, ProviderFieldFingerprints> = {}
  for (const [harnessId, entry] of Object.entries(raw)) {
    if (isUnsafeKey(harnessId) || !isPlainRecord(entry)) {
      return { kind: "invalid", reason: `${label}.${harnessId} must be a plain object` }
    }
    const fields: Record<string, string> = {}
    for (const [fieldKey, value] of Object.entries(entry)) {
      if (isUnsafeKey(fieldKey) || typeof value !== "string") {
        return { kind: "invalid", reason: `${label}.${harnessId}.${fieldKey} must be a string` }
      }
      if (fieldKey === "enabled" || fieldKey === "binaryPath" || fieldKey === "bridgeMode") {
        if (!FINGERPRINT_DIGEST_RE.test(value)) {
          return { kind: "invalid", reason: `${label}.${harnessId}.${fieldKey} must be a lowercase 64-hex sha256 digest` }
        }
        fields[fieldKey] = value
      }
    }
    if (Object.keys(fields).length > 0) table[harnessId] = fields
  }
  return { kind: "ok", table: Object.keys(table).length === 0 ? undefined : table }
}

export const parseOverrideDocumentSliceStrict = (
  raw: Readonly<Record<string, unknown>>,
): OverrideDocumentSliceParseResult => {
  if (Object.hasOwn(raw, "providers") && ownEntry(raw, "providers") !== undefined) {
    return { kind: "invalid", reason: "unexpected providers field in v1 provider settings document" }
  }
  const overrides: Record<string, ProviderOverrideFields> = {}
  if (Object.hasOwn(raw, "overrides") && raw.overrides !== undefined) {
    if (!isPlainRecord(raw.overrides)) {
      return { kind: "invalid", reason: "overrides must be a plain object" }
    }
    for (const [k, entry] of Object.entries(raw.overrides)) {
      if (isUnsafeKey(k)) return { kind: "invalid", reason: "overrides contains an unsafe key" }
      const parsed = parseOverrideFieldsStrict(entry, k)
      if (parsed.kind === "invalid") return parsed
      overrides[k] = parsed.value
    }
  }
  let declarative: ProviderFingerprintTable | undefined
  if (Object.hasOwn(raw, "declarativeFingerprints") && raw.declarativeFingerprints !== undefined) {
    const parsedDecl = parseDeclarativeFingerprintsStrict(raw.declarativeFingerprints, "declarativeFingerprints")
    if (parsedDecl.kind === "invalid") return parsedDecl
    declarative = parsedDecl.table
  }
  let projectDeclarative: ProviderProjectFingerprintTable | undefined
  if (Object.hasOwn(raw, "projectDeclarativeFingerprints") && raw.projectDeclarativeFingerprints !== undefined) {
    if (!isPlainRecord(raw.projectDeclarativeFingerprints)) {
      return { kind: "invalid", reason: "projectDeclarativeFingerprints must be a plain object" }
    }
    const projects: Record<string, ProviderFingerprintTable> = {}
    for (const [projectKey, tableRaw] of Object.entries(raw.projectDeclarativeFingerprints)) {
      if (projectKey === "" || isUnsafeKey(projectKey)) {
        return { kind: "invalid", reason: "projectDeclarativeFingerprints contains an invalid project key" }
      }
      const parsedTable = parseDeclarativeFingerprintsStrict(tableRaw, `projectDeclarativeFingerprints.${projectKey}`)
      if (parsedTable.kind === "invalid") return parsedTable
      if (parsedTable.table !== undefined) projects[projectKey] = parsedTable.table
    }
    if (Object.keys(projects).length > 0) projectDeclarative = projects
  }
  return {
    kind: "ok",
    slice: {
      overrides,
      ...(declarative === undefined ? {} : { declarativeFingerprints: declarative }),
      ...(projectDeclarative === undefined ? {} : { projectDeclarativeFingerprints: projectDeclarative }),
    },
  }
}

export const buildOverrideFingerprintTarget = (input: {
  readonly scope: ProviderScope
  readonly field: ProviderConfigField
  readonly activeProjectKey: string | undefined
  readonly activeScopeMatch: boolean
  readonly activeDeclarative: () => DeclarativeProviderOverride
}): OverrideFingerprintTarget => {
  if (input.scope.kind === "global") {
    return {
      kind: "global-doc",
      projectKey: input.activeProjectKey,
      fingerprint:
        input.activeProjectKey === undefined
          ? undefined
          : declarativeFingerprints(input.activeDeclarative())[input.field],
    }
  }
  return {
    kind: "project-doc",
    fingerprint: !input.activeScopeMatch
      ? undefined
      : declarativeFingerprints(input.activeDeclarative())[input.field],
  }
}

const mutateFingerprintTable = (
  source: ProviderFingerprintTable | undefined,
  harnessId: string,
  field: ProviderConfigField,
  fingerprint: string | undefined,
): ProviderFingerprintTable | undefined => {
  const table = cloneFingerprintTable(source)
  const fields = cloneSafeRecord(ownEntry(table, harnessId))
  if (fingerprint === undefined) delete fields[field]
  else fields[field] = fingerprint
  if (Object.keys(fields).length === 0) delete table[harnessId]
  else table[harnessId] = fields
  return Object.keys(table).length === 0 ? undefined : table
}

const providerOverrideLayer = (
  doc: ProviderOverrideDocumentSlice,
  harnessId: string,
  projectScopeKey?: string,
): ProviderOverrideLayer => {
  const legacyEntry = ownEntry(doc.declarativeFingerprints, harnessId)
  const projectTable = projectScopeKey === undefined ? undefined : ownEntry(doc.projectDeclarativeFingerprints, projectScopeKey)
  const projectEntry = ownEntry(projectTable, harnessId)
  const fingerprints =
    legacyEntry === undefined && projectEntry === undefined
      ? undefined
      : { ...cloneSafeRecord(legacyEntry), ...cloneSafeRecord(projectEntry) }
  return {
    override: ownEntry(doc.overrides, harnessId) ?? {},
    ...(fingerprints === undefined ? {} : { fingerprints }),
  }
}

export const updateProviderOverrideDocument = <T extends ProviderOverrideFields>(
  doc: ProviderOverrideDocumentSlice<T>,
  harnessId: string,
  field: ProviderConfigField,
  target: OverrideFingerprintTarget,
  empty: T,
  mutate: (current: T) => T,
): ProviderOverrideDocumentSlice<T> => {
  if (isUnsafeKey(harnessId)) return doc
  if (target.kind === "global-doc" && target.projectKey !== undefined && isUnsafeKey(target.projectKey)) return doc
  const current = ownEntry(doc.overrides, harnessId) ?? empty
  const next = mutate(current)
  const retained = Object.hasOwn(next, field) && next[field] !== undefined
  const overrides: Record<string, T> = { ...cloneSafeRecord(doc.overrides), [harnessId]: next }

  if (target.kind === "project-doc") {
    const nextTable = mutateFingerprintTable(
      doc.declarativeFingerprints,
      harnessId,
      field,
      retained ? target.fingerprint : undefined,
    )
    return {
      overrides,
      ...(nextTable === undefined ? {} : { declarativeFingerprints: nextTable }),
    }
  }

  const nextLegacy = mutateFingerprintTable(doc.declarativeFingerprints, harnessId, field, undefined)
  const nextProjects: Record<string, ProviderFingerprintTable> = {}
  for (const [projectKey, existing] of Object.entries(doc.projectDeclarativeFingerprints ?? {})) {
    if (isUnsafeKey(projectKey)) continue
    const safeTable = cloneFingerprintTable(existing)
    if (Object.keys(safeTable).length > 0) nextProjects[projectKey] = safeTable
  }
  if (!retained) {
    for (const [projectKey, existing] of Object.entries(nextProjects)) {
      const pruned = mutateFingerprintTable(existing, harnessId, field, undefined)
      if (pruned === undefined) delete nextProjects[projectKey]
      else nextProjects[projectKey] = pruned
    }
  } else if (target.projectKey !== undefined && target.projectKey !== "") {
    const updatedProject = mutateFingerprintTable(
      ownEntry(nextProjects, target.projectKey),
      harnessId,
      field,
      target.fingerprint,
    )
    if (updatedProject === undefined) delete nextProjects[target.projectKey]
    else nextProjects[target.projectKey] = updatedProject
  }

  return {
    overrides,
    ...(nextLegacy === undefined ? {} : { declarativeFingerprints: nextLegacy }),
    ...(Object.keys(nextProjects).length === 0 ? {} : { projectDeclarativeFingerprints: nextProjects }),
  }
}

export const resolveStoredProviderOverride = (input: {
  readonly scope: "global" | "project"
  readonly harnessId: string
  readonly globalDoc: ProviderOverrideDocumentSlice
  readonly projectDoc?: ProviderOverrideDocumentSlice
  readonly projectScopeKey?: string
  readonly declarative?: DeclarativeProviderOverride
}): EffectiveProviderOverride =>
  resolveEffectiveProviderOverride({
    scope: input.scope,
    ...(input.declarative === undefined ? {} : { declarative: input.declarative }),
    global: providerOverrideLayer(input.globalDoc, input.harnessId, input.scope === "project" ? input.projectScopeKey : undefined),
    ...(input.projectDoc === undefined ? {} : { project: providerOverrideLayer(input.projectDoc, input.harnessId) }),
  })

const resolveEffectiveProviderOverride = (input: EffectiveProviderOverrideInput): EffectiveProviderOverride => {
  const current = input.declarative === undefined ? undefined : declarativeFingerprints(input.declarative)
  const layers: Array<ProviderOverrideLayer & { readonly source: "project-kv" | "global-kv" }> = []
  if (input.scope === "project" && input.project !== undefined) layers.push({ ...input.project, source: "project-kv" })
  if (input.global !== undefined) layers.push({ ...input.global, source: "global-kv" })
  const override: MutableOverride = {}
  const sources: Record<ProviderConfigField, ProviderConfigSource> = {
    enabled: "default",
    binaryPath: "default",
    bridgeMode: "default",
  }
  const take = (layer: ProviderOverrideLayer, field: ProviderConfigField): boolean => {
    if (!Object.hasOwn(layer.override, field)) return false
    if (layer.override[field] === undefined) return false
    if (current === undefined) return true
    const expected = ownEntry(current, field)
    return validKvField(ownEntry(layer.fingerprints, field), expected)
  }
  for (const layer of layers) {
    if (override.enabled === undefined && take(layer, "enabled")) {
      override.enabled = layer.override.enabled
      sources.enabled = layer.source
    }
    if (override.binaryPath === undefined && take(layer, "binaryPath")) {
      override.binaryPath = layer.override.binaryPath
      sources.binaryPath = layer.source
    }
    if (override.bridgeMode === undefined && take(layer, "bridgeMode")) {
      override.bridgeMode = layer.override.bridgeMode
      sources.bridgeMode = layer.source
    }
  }
  if (input.declarative !== undefined) {
    if (override.enabled === undefined && Object.hasOwn(input.declarative, "optIn") && typeof input.declarative.optIn === "boolean") {
      override.enabled = input.declarative.optIn
      sources.enabled = "declarative"
    }
    if (override.binaryPath === undefined && Object.hasOwn(input.declarative, "binaryPath") && input.declarative.binaryPath !== undefined) {
      override.binaryPath = input.declarative.binaryPath
      sources.binaryPath = "declarative"
    }
    if (override.bridgeMode === undefined && Object.hasOwn(input.declarative, "bridgeMode") && input.declarative.bridgeMode !== undefined) {
      override.bridgeMode = input.declarative.bridgeMode
      sources.bridgeMode = "declarative"
    }
  }
  return { override, sources }
}
