import { computeBytesSha256 } from "../cross-os-platform"
import { isPlainRecord } from "../protocol/plain-record"
import type { ProviderBridgeMode, ProviderConfigSource, ProviderConfigSources, ProviderScope } from "../protocol/provider-rpc"

export type { ProviderConfigSource, ProviderConfigSources }
export type ProviderConfigField = "enabled" | "binaryPath" | "bridgeMode" | "runtimeVariant"

type DeclarativeField = "binaryPath" | "bridgeMode" | "runtimeVariant"

export interface DeclarativeProviderOverride {
  readonly binaryPath?: string
  readonly bridgeMode?: ProviderBridgeMode
  readonly runtimeVariant?: "cli" | "language-server"
}

export interface ProviderOverrideFields {
  readonly enabled?: boolean
  readonly binaryPath?: string | null
  readonly bridgeMode?: ProviderBridgeMode
  readonly runtimeVariant?: "cli" | "language-server"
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

const DECLARATIVE_FIELDS: readonly DeclarativeField[] = ["binaryPath", "bridgeMode", "runtimeVariant"]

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

const declarativeFingerprints = (declarative: DeclarativeProviderOverride): ProviderFieldFingerprints => {
  const out: Record<string, string> = {}
  for (const field of DECLARATIVE_FIELDS) {
    if (!Object.hasOwn(declarative, field)) continue
    const value = declarative[field]
    if (value !== undefined) out[field] = fieldDigest(field, value)
  }
  return out
}

const validKvField = (stored: string | undefined, expected: string | undefined): boolean =>
  stored === undefined ? expected === undefined : stored === expected

const parseBridgeMode = (v: unknown): ProviderBridgeMode | undefined =>
  typeof v === "boolean" || v === "same-provider" || v === "same-provider-auto" ? v : undefined

const parseOverrideFields = (v: unknown): ProviderOverrideFields | undefined => {
  if (!isPlainRecord(v)) return undefined
  const rawEnabled = ownEntry(v, "enabled")
  const rawBinaryPath = ownEntry(v, "binaryPath")
  const rawBridgeMode = ownEntry(v, "bridgeMode")
  const rawRuntimeVariant = ownEntry(v, "runtimeVariant")
  const enabled = typeof rawEnabled === "boolean" ? rawEnabled : undefined
  const binaryPath = rawBinaryPath === null ? null : typeof rawBinaryPath === "string" ? rawBinaryPath : undefined
  const bridgeMode = parseBridgeMode(rawBridgeMode)
  const runtimeVariant = rawRuntimeVariant === "cli" || rawRuntimeVariant === "language-server" ? rawRuntimeVariant : undefined
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(binaryPath === undefined ? {} : { binaryPath }),
    ...(bridgeMode === undefined ? {} : { bridgeMode }),
    ...(runtimeVariant === undefined ? {} : { runtimeVariant }),
  }
}

const parseDeclarativeFingerprints = (raw: unknown): ProviderFingerprintTable | undefined => {
  if (!isPlainRecord(raw)) return undefined
  const table: Record<string, ProviderFieldFingerprints> = {}
  for (const [harnessId, entry] of Object.entries(raw)) {
    if (isUnsafeKey(harnessId) || !isPlainRecord(entry)) continue
    const fields: Record<string, string> = {}
    for (const field of DECLARATIVE_FIELDS) {
      const value = ownEntry(entry, field)
      if (typeof value === "string") fields[field] = value
    }
    if (Object.keys(fields).length > 0) table[harnessId] = fields
  }
  return Object.keys(table).length === 0 ? undefined : table
}

const parseProjectDeclarativeFingerprints = (raw: unknown): ProviderProjectFingerprintTable | undefined => {
  if (!isPlainRecord(raw)) return undefined
  const projects: Record<string, ProviderFingerprintTable> = {}
  for (const [projectKey, tableRaw] of Object.entries(raw)) {
    if (projectKey === "" || isUnsafeKey(projectKey)) continue
    const parsed = parseDeclarativeFingerprints(tableRaw)
    if (parsed !== undefined) projects[projectKey] = parsed
  }
  return Object.keys(projects).length === 0 ? undefined : projects
}

export const parseOverrideDocumentSlice = (raw: Readonly<Record<string, unknown>>): ProviderOverrideDocumentSlice => {
  const overrides: Record<string, ProviderOverrideFields> = {}
  const rawOverrides = ownEntry(raw, "overrides")
  if (isPlainRecord(rawOverrides)) {
    for (const [k, entry] of Object.entries(rawOverrides)) {
      if (isUnsafeKey(k)) continue
      const parsed = parseOverrideFields(entry)
      if (parsed !== undefined) overrides[k] = parsed
    }
  }
  const declarative = parseDeclarativeFingerprints(ownEntry(raw, "declarativeFingerprints"))
  const projectDeclarative = parseProjectDeclarativeFingerprints(ownEntry(raw, "projectDeclarativeFingerprints"))
  return {
    overrides,
    ...(declarative === undefined ? {} : { declarativeFingerprints: declarative }),
    ...(projectDeclarative === undefined ? {} : { projectDeclarativeFingerprints: projectDeclarative }),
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
        input.field === "enabled" || input.activeProjectKey === undefined
          ? undefined
          : declarativeFingerprints(input.activeDeclarative())[input.field],
    }
  }
  return {
    kind: "project-doc",
    fingerprint:
      input.field === "enabled" || !input.activeScopeMatch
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
    runtimeVariant: "default",
  }
  const take = (layer: ProviderOverrideLayer, field: ProviderConfigField, source: "project-kv" | "global-kv"): boolean => {
    if (!Object.hasOwn(layer.override, field)) return false
    if (layer.override[field] === undefined) return false
    if (current === undefined) return true
    const expected = field === "enabled" ? undefined : ownEntry(current, field)
    if (source === "global-kv" && expected === undefined) return true
    return validKvField(ownEntry(layer.fingerprints, field), expected)
  }
  for (const layer of layers) {
    if (override.enabled === undefined && take(layer, "enabled", layer.source)) {
      override.enabled = layer.override.enabled
      sources.enabled = layer.source
    }
    if (override.binaryPath === undefined && take(layer, "binaryPath", layer.source)) {
      override.binaryPath = layer.override.binaryPath
      sources.binaryPath = layer.source
    }
    if (override.bridgeMode === undefined && take(layer, "bridgeMode", layer.source)) {
      override.bridgeMode = layer.override.bridgeMode
      sources.bridgeMode = layer.source
    }
    if (override.runtimeVariant === undefined && take(layer, "runtimeVariant", layer.source)) {
      override.runtimeVariant = layer.override.runtimeVariant
      sources.runtimeVariant = layer.source
    }
  }
  if (input.declarative !== undefined) {
    if (override.binaryPath === undefined && Object.hasOwn(input.declarative, "binaryPath") && input.declarative.binaryPath !== undefined) {
      override.binaryPath = input.declarative.binaryPath
      sources.binaryPath = "declarative"
    }
    if (override.bridgeMode === undefined && Object.hasOwn(input.declarative, "bridgeMode") && input.declarative.bridgeMode !== undefined) {
      override.bridgeMode = input.declarative.bridgeMode
      sources.bridgeMode = "declarative"
    }
    if (override.runtimeVariant === undefined && Object.hasOwn(input.declarative, "runtimeVariant") && input.declarative.runtimeVariant !== undefined) {
      override.runtimeVariant = input.declarative.runtimeVariant
      sources.runtimeVariant = "declarative"
    }
  }
  return { override, sources }
}
