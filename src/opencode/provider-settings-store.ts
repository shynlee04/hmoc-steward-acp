import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import {
  assertHostPlatformFs,
  atomicRenameWithRetryAsync,
  isHostPlatformFs,
  isWindowsPlatform,
  pathFor,
  resolveCrossOsEnv,
  resolveHome,
  resolveOsDirs,
  type CrossOsEnv,
} from "../cross-os-platform"
import { redactDiagnosticText } from "../core/conflict-diagnostics.mjs"
import {
  accountSecretKey,
  isEnvKeyName,
  legacyAccountSecretKey,
  scopeHash,
  secretEntryKey,
  validateEnvKey,
} from "./provider-secret-keys"
import { createScopedLockPool } from "../core/scoped-lock"
import {
  buildOverrideFingerprintTarget,
  parseOverrideDocumentSliceStrict,
  resolveStoredProviderOverride,
  updateProviderOverrideDocument,
} from "../core/config-precedence"
import type {
  DeclarativeProviderOverride,
  EffectiveProviderOverride,
  ProviderConfigField,
  ProviderFingerprintTable,
  ProviderProjectFingerprintTable,
} from "../core/config-precedence"
import { PLUGIN_ID } from "../process-ownership"
import { isPlainRecord } from "../protocol/plain-record"
import type {
  ProviderBridgeMode,
  ProviderEnvEntryView,
  ProviderEnvScope,
  ProviderScope,
} from "../protocol/provider-rpc"

const PROVIDER_SETTINGS_GLOBAL_KEY = "provider-settings/global"
const PROVIDER_SETTINGS_PROJECT_PREFIX = "provider-settings/project/"

export interface ProviderOverrideRecord {
  readonly enabled?: boolean
  readonly binaryPath?: string | null
  readonly bridgeMode?: ProviderBridgeMode
}

export interface CustomProviderRecord {
  readonly harnessId: string
  readonly providerId: string
  readonly displayName: string
  readonly source: "registry" | "local"
  readonly agentIdOrCommand: string
}

export interface StoredEnvMetaRecord {
  readonly key: string
  readonly envScope: ProviderEnvScope
  readonly isSecret: boolean
  readonly hasValue: boolean
  readonly value?: string
  readonly updatedAt: string
}

export type ProviderSettingsDocument = {
  readonly v: 1
  readonly overrides: Readonly<Record<string, ProviderOverrideRecord>>
  readonly customProviders: readonly CustomProviderRecord[]
  readonly env: readonly StoredEnvMetaRecord[]
  readonly declarativeFingerprints?: ProviderFingerprintTable
  readonly projectDeclarativeFingerprints?: ProviderProjectFingerprintTable
}

export type ProviderSettingsReadResult =
  | { readonly kind: "missing"; readonly doc: ProviderSettingsDocument }
  | { readonly kind: "ok"; readonly doc: ProviderSettingsDocument }
  | { readonly kind: "unreadable"; readonly cause: unknown }

export type EffectiveProviderOverrideResult =
  | { readonly kind: "ok"; readonly value: EffectiveProviderOverride }
  | { readonly kind: "unreadable"; readonly scope: "global" | "project"; readonly cause: unknown }

export class ProviderSettingsUnreadableError extends Error {
  readonly scope: ProviderScope
  override readonly cause: unknown

  constructor(scope: ProviderScope, cause: unknown) {
    super(`Provider settings storage (${scope.kind}) is unreadable; refusing to overwrite`, { cause })
    this.name = "ProviderSettingsUnreadableError"
    this.scope = scope
    this.cause = cause
  }
}

export interface ProviderSettingsStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  readonly lockScope?: string
}

export interface SecretStore {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

const providerSettingsStorageKey = (scope: ProviderScope, platform?: string): string =>
  scope.kind === "global"
    ? PROVIDER_SETTINGS_GLOBAL_KEY
    : `${PROVIDER_SETTINGS_PROJECT_PREFIX}${scopeHash(scope.directory, platform)}`

const parseEnvScope = (v: unknown): ProviderEnvScope | undefined => {
  if (!isPlainRecord(v)) return undefined
  if (v.kind === "shared-global") return { kind: "shared-global" }
  if (v.kind === "harness" && typeof v.harnessId === "string" && v.harnessId.trim() !== "") {
    return { kind: "harness", harnessId: v.harnessId }
  }
  return undefined
}

const parseCustomProvider = (v: unknown): CustomProviderRecord | undefined => {
  if (!isPlainRecord(v) || (v.source !== "registry" && v.source !== "local")) return undefined
  const harnessId = typeof v.harnessId === "string" ? v.harnessId.trim() : ""
  const providerId = typeof v.providerId === "string" ? v.providerId.trim() : ""
  const displayName = typeof v.displayName === "string" ? v.displayName.trim() : ""
  const agentIdOrCommand = typeof v.agentIdOrCommand === "string" ? v.agentIdOrCommand.trim() : ""
  if (!harnessId || !providerId || !displayName || !agentIdOrCommand) return undefined
  return { harnessId, providerId, displayName, source: v.source, agentIdOrCommand }
}

const parseStoredEnvMetaStrict = (v: unknown): StoredEnvMetaRecord | undefined => {
  if (!isPlainRecord(v)) return undefined
  if (!Object.hasOwn(v, "key") || typeof v.key !== "string" || !isEnvKeyName(v.key)) return undefined
  let key: string
  try {
    key = validateEnvKey(v.key)
  } catch {
    return undefined
  }
  const envScope = Object.hasOwn(v, "envScope") ? parseEnvScope(v.envScope) : undefined
  if (
    !envScope ||
    !Object.hasOwn(v, "isSecret") || typeof v.isSecret !== "boolean" ||
    !Object.hasOwn(v, "hasValue") || typeof v.hasValue !== "boolean" ||
    !Object.hasOwn(v, "updatedAt") || typeof v.updatedAt !== "string"
  ) {
    return undefined
  }
  const hasOwnValue = Object.hasOwn(v, "value") && v.value !== undefined
  if (v.isSecret) {
    if (hasOwnValue) return undefined
    return { key, envScope, isSecret: true, hasValue: v.hasValue, updatedAt: v.updatedAt }
  }
  if (v.hasValue) {
    if (!hasOwnValue || typeof v.value !== "string") return undefined
    return { key, envScope, isSecret: false, hasValue: true, value: v.value, updatedAt: v.updatedAt }
  }
  if (hasOwnValue) return undefined
  return { key, envScope, isSecret: false, hasValue: false, updatedAt: v.updatedAt }
}

const emptyDoc = (): ProviderSettingsDocument => ({ v: 1, overrides: {}, customProviders: [], env: [] })

const emptyEffectiveOverride = (): EffectiveProviderOverride => ({
  override: {},
  sources: { enabled: "default", binaryPath: "default", bridgeMode: "default" },
})

const parseProviderSettingsDocumentStrict = (
  raw: Readonly<Record<string, unknown>>,
): { readonly kind: "ok"; readonly doc: ProviderSettingsDocument } | { readonly kind: "invalid"; readonly reason: string } => {
  const sliceResult = parseOverrideDocumentSliceStrict(raw)
  if (sliceResult.kind === "invalid") return sliceResult
  const customProviders: CustomProviderRecord[] = []
  if (Object.hasOwn(raw, "customProviders") && raw.customProviders !== undefined) {
    if (!Array.isArray(raw.customProviders)) {
      return { kind: "invalid", reason: "customProviders must be an array" }
    }
    for (let i = 0; i < raw.customProviders.length; i += 1) {
      const parsed = parseCustomProvider(raw.customProviders[i])
      if (parsed === undefined) return { kind: "invalid", reason: `customProviders[${i}] is malformed` }
      customProviders.push(parsed)
    }
  }
  const env: StoredEnvMetaRecord[] = []
  if (Object.hasOwn(raw, "env") && raw.env !== undefined) {
    if (!Array.isArray(raw.env)) {
      return { kind: "invalid", reason: "env must be an array" }
    }
    for (let i = 0; i < raw.env.length; i += 1) {
      const parsed = parseStoredEnvMetaStrict(raw.env[i])
      if (parsed === undefined) return { kind: "invalid", reason: `env[${i}] is malformed` }
      env.push(parsed)
    }
  }
  return { kind: "ok", doc: { v: 1, ...sliceResult.slice, customProviders, env } }
}

const fileSecretQueues = new Map<string, Promise<unknown>>()
// Shared across store instances and plugin reloads so a re-created store
// still serializes the same KV document key and enabled-write generations
// with every earlier writer sharing the same storage or lockScope.
const providerSettingsDocLocks = createScopedLockPool()
const weakEnabledWriteTokens = new WeakMap<object, Map<string, number>>()
const scopedEnabledWriteTokens = new Map<string, Map<string, number>>()
const MAX_SCOPED_WRITE_TOKENS = 4096
let enabledWriteTokenSeq = 0

const enabledWriteTokenMapFor = (storage: ProviderSettingsStorage): Map<string, number> => {
  const scope = typeof storage.lockScope === "string" && storage.lockScope !== "" ? storage.lockScope : undefined
  if (scope === undefined) {
    let map = weakEnabledWriteTokens.get(storage)
    if (map === undefined) {
      map = new Map<string, number>()
      weakEnabledWriteTokens.set(storage, map)
    }
    return map
  }
  let map = scopedEnabledWriteTokens.get(scope)
  if (map === undefined) {
    map = new Map<string, number>()
    scopedEnabledWriteTokens.set(scope, map)
  }
  return map
}

const enabledTokenKey = (storageKey: string, harnessId: string): string => `${storageKey}\0${harnessId}`

const getSharedEnabledWriteToken = (
  storage: ProviderSettingsStorage,
  storageKey: string,
  harnessId: string,
): number | undefined => enabledWriteTokenMapFor(storage).get(enabledTokenKey(storageKey, harnessId))

const bumpSharedEnabledWriteToken = (
  storage: ProviderSettingsStorage,
  storageKey: string,
  harnessId: string,
): number => {
  const map = enabledWriteTokenMapFor(storage)
  const key = enabledTokenKey(storageKey, harnessId)
  const next = ++enabledWriteTokenSeq
  map.delete(key)
  if (map.size >= MAX_SCOPED_WRITE_TOKENS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, next)
  return next
}

export const createFileSecretStore = (
  explicitPath?: string,
  osEnv: CrossOsEnv = resolveCrossOsEnv(),
): SecretStore => {
  const p = pathFor(osEnv.platform)
  const filePath = explicitPath ?? p.join(resolveOsDirs(osEnv).data, PLUGIN_ID, "provider-secrets.json")

  const readMap = async (): Promise<Record<string, string>> => {
    if (!isHostPlatformFs(osEnv.platform)) return {}
    try {
      const raw: unknown = JSON.parse(await readFile(filePath, "utf8"))
      if (!isPlainRecord(raw) || raw.v !== 1 || !isPlainRecord(raw.entries)) return {}
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(raw.entries)) {
        if (k !== "__proto__" && k !== "constructor" && k !== "prototype" && typeof v === "string") out[k] = v
      }
      return out
    } catch { return {} }
  }
  const writeMap = async (entries: Record<string, string>): Promise<void> => {
    assertHostPlatformFs(osEnv.platform, "createFileSecretStore")
    await mkdir(p.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      await writeFile(tmp, JSON.stringify({ v: 1, entries }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
      if (!isWindowsPlatform(osEnv.platform)) await chmod(tmp, 0o600)
      await atomicRenameWithRetryAsync(tmp, filePath, { ctx: osEnv })
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
  }
  const enqueue = <T>(op: () => Promise<T>): Promise<T> => {
    const next = (fileSecretQueues.get(filePath) ?? Promise.resolve()).catch(() => undefined).then(op)
    fileSecretQueues.set(filePath, next)
    const release = (): void => { if (fileSecretQueues.get(filePath) === next) fileSecretQueues.delete(filePath) }
    void next.then(release, release)
    return next
  }

  return {
    get: async (key) => {
      const entries = await readMap()
      return Object.hasOwn(entries, key) ? entries[key] : undefined
    },
    set: (key, value) =>
      enqueue(async () => {
        const entries = await readMap()
        entries[key] = value
        await writeMap(entries)
      }),
    remove: (key) =>
      enqueue(async () => {
        const entries = await readMap()
        if (!Object.hasOwn(entries, key)) return
        delete entries[key]
        await writeMap(entries)
      }),
  }
}

const sameEnvScope = (a: ProviderEnvScope, b: ProviderEnvScope): boolean =>
  a.kind === "shared-global"
    ? b.kind === "shared-global"
    : b.kind === "harness" && a.harnessId === b.harnessId

export interface ProviderSettingsStore {
  readScope(scope: ProviderScope): Promise<ProviderSettingsDocument>
  readScopeResult(scope: ProviderScope): Promise<ProviderSettingsReadResult>
  getEffectiveOverride(scope: ProviderScope, harnessId: string): Promise<ProviderOverrideRecord>
  getEffectiveOverrideDetail(scope: ProviderScope, harnessId: string): Promise<EffectiveProviderOverride>
  getEffectiveOverrideResult(scope: ProviderScope, harnessId: string): Promise<EffectiveProviderOverrideResult>
  setEnabled(scope: ProviderScope, harnessId: string, enabled: boolean): Promise<ProviderOverrideRecord>
  setEnabledWithToken?(
    scope: ProviderScope,
    harnessId: string,
    enabled: boolean,
  ): Promise<{ readonly override: ProviderOverrideRecord; readonly writeToken: number }>
  restoreEnabledOverride?(
    scope: ProviderScope,
    harnessId: string,
    snapshot: {
      readonly expectedEnabled: boolean
      readonly expectedWriteToken?: number
      readonly priorEnabled: boolean | undefined
      readonly existedBefore: boolean
      readonly priorDeclarativeFingerprint?: string
      readonly priorProjectFingerprints?: Readonly<Record<string, string>>
    },
  ): Promise<ProviderOverrideRecord>
  setBinaryPath(scope: ProviderScope, harnessId: string, binaryPath: string | null): Promise<ProviderOverrideRecord>
  setBridgeMode(scope: ProviderScope, harnessId: string, bridgeMode: ProviderBridgeMode): Promise<ProviderOverrideRecord>
  listCustomProviders(scope: ProviderScope): Promise<readonly CustomProviderRecord[]>
  setEnv(
    scope: ProviderScope,
    envScope: ProviderEnvScope,
    key: string,
    value: string,
    isSecret: boolean,
  ): Promise<ProviderEnvEntryView>
  removeEnv(scope: ProviderScope, envScope: ProviderEnvScope, key: string): Promise<boolean>
  listEnvViews(scope: ProviderScope, harnessId: string): Promise<readonly ProviderEnvEntryView[]>
  resolveHarnessEnv(harnessId: string, projectDirectory?: string): Promise<Record<string, string>>
  refreshCache(projectDirectory?: string): Promise<void>
  cachedBinaryPath(harnessId: string): string | null | undefined
  cachedHarnessEnv(harnessId: string): Readonly<Record<string, string>>
  setAccountSecret(harnessId: string, accountId: string, key: string, value: string): Promise<void>
  getAccountSecret(harnessId: string, accountId: string, key: string): Promise<string | undefined>
  removeAccountSecret(harnessId: string, accountId: string, key: string): Promise<void>
}

export const createProviderSettingsStore = (deps: {
  readonly storage: ProviderSettingsStorage
  readonly secretStore?: SecretStore
  readonly osEnv?: CrossOsEnv
  readonly activeProjectDirectory?: string
  readonly knownHarnessIds?: readonly string[]
  readonly declarativeFor?: (harnessId: string, scope?: ProviderScope) => DeclarativeProviderOverride
}): ProviderSettingsStore => {
  const osEnv = deps.osEnv ?? resolveCrossOsEnv()
  const redactOpts = { homeDir: resolveHome(osEnv), env: osEnv.env, platform: osEnv.platform }
  const secrets = deps.secretStore ?? createFileSecretStore(undefined, osEnv)
  const declarativeFor = deps.declarativeFor ?? (() => ({}))
  const cachedOverrides = new Map<string, ProviderOverrideRecord>()
  const cachedEnvs = new Map<string, Record<string, string>>()
  let cachedSharedGlobalEnv: Record<string, string> = {}
  let boundProjectDir: string | undefined = deps.activeProjectDirectory
  const activeScope = (): ProviderScope =>
    boundProjectDir === undefined ? { kind: "global" } : { kind: "project", directory: boundProjectDir }
  const projectKeyOf = (directory: string): string => scopeHash(directory, osEnv.platform)
  const activeProjectKey = (): string | undefined =>
    boundProjectDir === undefined ? undefined : projectKeyOf(boundProjectDir)
  const isActiveProjectScope = (scope: ProviderScope): boolean =>
    scope.kind === "project" && boundProjectDir !== undefined && projectKeyOf(scope.directory) === activeProjectKey()
  const combineCompensationError = (primaryError: unknown, rollbackError: unknown, label: string): Error => {
    const primaryMsg = redactDiagnosticText(primaryError instanceof Error ? primaryError.message : String(primaryError), redactOpts)
    const rollbackMsg = redactDiagnosticText(rollbackError instanceof Error ? rollbackError.message : String(rollbackError), redactOpts)
    return new Error(`${primaryMsg} (${label}: ${rollbackMsg})`, {
      cause: { primary: primaryError, rollback: rollbackError },
    })
  }
  const compensateSecret = async (
    sKey: string,
    priorSecret: string | undefined,
    primaryError: unknown,
  ): Promise<never> => {
    try {
      if (priorSecret !== undefined) await secrets.set(sKey, priorSecret)
      else await secrets.remove(sKey)
    } catch (rollbackError) {
      throw combineCompensationError(primaryError, rollbackError, "secret rollback failed")
    }
    throw primaryError
  }

  const readDocResult = async (scope: ProviderScope): Promise<ProviderSettingsReadResult> => {
    const key = providerSettingsStorageKey(scope, osEnv.platform)
    let raw: unknown
    try {
      raw = await deps.storage.get(key)
    } catch (cause) {
      return { kind: "unreadable", cause }
    }
    if (raw === undefined) return { kind: "missing", doc: emptyDoc() }
    if (!isPlainRecord(raw) || raw.v !== 1) {
      return { kind: "unreadable", cause: new Error(`corrupt provider settings document at ${key}`) }
    }
    const parsed = parseProviderSettingsDocumentStrict(raw)
    if (parsed.kind === "invalid") {
      return { kind: "unreadable", cause: new Error(`malformed provider settings document at ${key}: ${parsed.reason}`) }
    }
    return { kind: "ok", doc: parsed.doc }
  }

  const readDoc = async (scope: ProviderScope): Promise<ProviderSettingsDocument> => {
    const result = await readDocResult(scope)
    return result.kind === "unreadable" ? emptyDoc() : result.doc
  }

  const withDocLock = <T>(scope: ProviderScope, op: (storageKey: string) => Promise<T>): Promise<T> => {
    const storageKey = providerSettingsStorageKey(scope, osEnv.platform)
    return providerSettingsDocLocks.run(deps.storage, storageKey, () => op(storageKey))
  }

  const updateDoc = (
    scope: ProviderScope,
    mutate: (doc: ProviderSettingsDocument, storageKey: string) => ProviderSettingsDocument,
  ): Promise<ProviderSettingsDocument> =>
    withDocLock(scope, async (storageKey) => {
      const current = await readDocResult(scope)
      if (current.kind === "unreadable") {
        throw new ProviderSettingsUnreadableError(scope, current.cause)
      }
      const updated = mutate(current.doc, storageKey)
      await deps.storage.set(storageKey, updated)
      return updated
    })

  const resolveConfigResult = async (
    scope: ProviderScope,
    harnessId: string,
  ): Promise<EffectiveProviderOverrideResult> => {
    const globalRead = await readDocResult({ kind: "global" })
    if (globalRead.kind === "unreadable") {
      return { kind: "unreadable", scope: "global", cause: globalRead.cause }
    }
    const projectRead = scope.kind === "project" ? await readDocResult(scope) : undefined
    if (projectRead?.kind === "unreadable") {
      return { kind: "unreadable", scope: "project", cause: projectRead.cause }
    }
    const declarative = isActiveProjectScope(scope) ? declarativeFor(harnessId, scope) : undefined
    const projectScopeKey = scope.kind === "project" ? projectKeyOf(scope.directory) : undefined
    return {
      kind: "ok",
      value: resolveStoredProviderOverride({
        scope: scope.kind,
        harnessId,
        globalDoc: globalRead.doc,
        ...(declarative === undefined ? {} : { declarative }),
        ...(projectRead === undefined ? {} : { projectDoc: projectRead.doc }),
        ...(projectScopeKey === undefined ? {} : { projectScopeKey }),
      }),
    }
  }

  const resolveConfig = async (scope: ProviderScope, harnessId: string): Promise<EffectiveProviderOverride> => {
    const result = await resolveConfigResult(scope, harnessId)
    return result.kind === "unreadable" ? emptyEffectiveOverride() : result.value
  }

  const mergeOverride = async (scope: ProviderScope, harnessId: string): Promise<ProviderOverrideRecord> =>
    (await resolveConfig(scope, harnessId)).override

  const resolveEnvMap = async (harnessId: string | undefined, projectDirectory?: string): Promise<Record<string, string>> => {
    const scopes: ProviderScope[] =
      projectDirectory === undefined ? [{ kind: "global" }] : [{ kind: "global" }, { kind: "project", directory: projectDirectory }]
    const resolved: Record<string, string> = {}
    for (const scope of scopes) {
      const doc = await readDoc(scope)
      const shared = doc.env.filter((entry) => entry.envScope.kind === "shared-global")
      const scoped = harnessId === undefined
        ? []
        : doc.env.filter((entry) => entry.envScope.kind === "harness" && entry.envScope.harnessId === harnessId)
      for (const entry of [...shared, ...scoped]) {
        if (!entry.hasValue) continue
        const val = entry.isSecret ? await secrets.get(secretEntryKey(scope, entry.envScope, entry.key, osEnv.platform)) : entry.value
        if (typeof val === "string") resolved[entry.key] = val
      }
    }
    return resolved
  }

  const resolveHarnessEnv = async (harnessId: string, projectDirectory?: string): Promise<Record<string, string>> => {
    const resolved = await resolveEnvMap(harnessId, projectDirectory)
    if (projectDirectory === boundProjectDir) cachedEnvs.set(harnessId, resolved)
    return resolved
  }

  const syncCacheFor = async (harnessId: string): Promise<void> => {
    const result = await resolveConfigResult(activeScope(), harnessId)
    if (result.kind === "unreadable") cachedOverrides.delete(harnessId)
    else cachedOverrides.set(harnessId, result.value.override)
    await resolveHarnessEnv(harnessId, boundProjectDir)
  }

  const setOverrideField = async (
    scope: ProviderScope,
    harnessId: string,
    field: ProviderConfigField,
    mutateEntry: (cur: ProviderOverrideRecord) => ProviderOverrideRecord,
  ): Promise<{ readonly override: ProviderOverrideRecord; readonly writeToken?: number }> => {
    const target = buildOverrideFingerprintTarget({
      scope,
      field,
      activeProjectKey: activeProjectKey(),
      activeScopeMatch: isActiveProjectScope(scope),
      activeDeclarative: () =>
        boundProjectDir === undefined ? {} : declarativeFor(harnessId, { kind: "project", directory: boundProjectDir }),
    })
    let writeToken: number | undefined
    await withDocLock(scope, async (storageKey) => {
      const current = await readDocResult(scope)
      if (current.kind === "unreadable") {
        throw new ProviderSettingsUnreadableError(scope, current.cause)
      }
      const { declarativeFingerprints: _prior, projectDeclarativeFingerprints: _priorProjects, ...rest } = current.doc
      const updated = { ...rest, ...updateProviderOverrideDocument(current.doc, harnessId, field, target, {}, mutateEntry) }
      await deps.storage.set(storageKey, updated)
      if (field === "enabled") writeToken = bumpSharedEnabledWriteToken(deps.storage, storageKey, harnessId)
    })
    await syncCacheFor(harnessId)
    const override = await mergeOverride(scope, harnessId)
    return { override, ...(writeToken === undefined ? {} : { writeToken }) }
  }

  const refreshEnvCacheFor = async (envScope: ProviderEnvScope): Promise<void> => {
    cachedSharedGlobalEnv = await resolveEnvMap(undefined, boundProjectDir)
    const targets = envScope.kind === "harness"
      ? [envScope.harnessId]
      : [...new Set<string>([...cachedEnvs.keys(), ...(deps.knownHarnessIds ?? [])])]
    for (const h of targets) await resolveHarnessEnv(h, boundProjectDir)
  }

  const restoreEnabledFingerprintInTable = (
    source: ProviderFingerprintTable | undefined,
    harnessId: string,
    priorFingerprint: string | undefined,
  ): ProviderFingerprintTable | undefined => {
    const table: Record<string, Record<string, string>> = {}
    for (const [k, fields] of Object.entries(source ?? {})) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue
      const copy: Record<string, string> = {}
      for (const [fk, fv] of Object.entries(fields)) {
        if (fk === "__proto__" || fk === "constructor" || fk === "prototype") continue
        copy[fk] = fv
      }
      if (Object.keys(copy).length > 0) table[k] = copy
    }
    const target = table[harnessId] ?? {}
    if (priorFingerprint === undefined) delete target["enabled"]
    else target["enabled"] = priorFingerprint
    if (Object.keys(target).length === 0) delete table[harnessId]
    else table[harnessId] = target
    return Object.keys(table).length === 0 ? undefined : table
  }

  return {
    readScope: readDoc,
    readScopeResult: readDocResult,
    getEffectiveOverride: mergeOverride,
    getEffectiveOverrideDetail: resolveConfig,
    getEffectiveOverrideResult: resolveConfigResult,
    setEnabled: async (scope, harnessId, enabled) =>
      (await setOverrideField(scope, harnessId, "enabled", (cur) => ({ ...cur, enabled }))).override,
    setEnabledWithToken: async (scope, harnessId, enabled) => {
      const res = await setOverrideField(scope, harnessId, "enabled", (cur) => ({ ...cur, enabled }))
      return { override: res.override, writeToken: res.writeToken ?? 0 }
    },
    restoreEnabledOverride: async (scope, harnessId, snapshot) => {
      await withDocLock(scope, async (storageKey) => {
        const readRes = await readDocResult(scope)
        if (readRes.kind === "unreadable") {
          throw new ProviderSettingsUnreadableError(scope, readRes.cause)
        }
        const doc = readRes.doc
        if (snapshot.expectedWriteToken !== undefined) {
          const currentToken = getSharedEnabledWriteToken(deps.storage, storageKey, harnessId)
          if (currentToken !== snapshot.expectedWriteToken) return
        }
        const current = Object.hasOwn(doc.overrides, harnessId) ? doc.overrides[harnessId] : undefined
        if (current?.enabled !== snapshot.expectedEnabled) return
        const nextOverrides: Record<string, ProviderOverrideRecord> = {}
        for (const [k, v] of Object.entries(doc.overrides)) {
          if (k === "__proto__" || k === "constructor" || k === "prototype") continue
          if (k !== harnessId) nextOverrides[k] = v
        }
        const { enabled: _ignored, ...rest } = current
        const restored: ProviderOverrideRecord =
          snapshot.priorEnabled === undefined ? rest : { ...rest, enabled: snapshot.priorEnabled }
        if (snapshot.existedBefore || Object.keys(restored).length > 0) {
          nextOverrides[harnessId] = restored
        }
        const { declarativeFingerprints: priorDecl, projectDeclarativeFingerprints: priorProj, ...docBase } = doc
        const nextDecl = restoreEnabledFingerprintInTable(priorDecl, harnessId, snapshot.priorDeclarativeFingerprint)
        let nextProj: ProviderProjectFingerprintTable | undefined = priorProj
        if (scope.kind === "global") {
          const projectKeys = new Set<string>([
            ...Object.keys(priorProj ?? {}),
            ...Object.keys(snapshot.priorProjectFingerprints ?? {}),
          ])
          const rebuilt: Record<string, ProviderFingerprintTable> = {}
          for (const pk of projectKeys) {
            if (pk === "__proto__" || pk === "constructor" || pk === "prototype") continue
            const priorFp =
              snapshot.priorProjectFingerprints !== undefined && Object.hasOwn(snapshot.priorProjectFingerprints, pk)
                ? snapshot.priorProjectFingerprints[pk]
                : undefined
            const updatedTable = restoreEnabledFingerprintInTable(priorProj?.[pk], harnessId, priorFp)
            if (updatedTable !== undefined) rebuilt[pk] = updatedTable
          }
          nextProj = Object.keys(rebuilt).length === 0 ? undefined : rebuilt
        }
        const updated: ProviderSettingsDocument = {
          ...docBase,
          overrides: nextOverrides,
          ...(nextDecl === undefined ? {} : { declarativeFingerprints: nextDecl }),
          ...(nextProj === undefined ? {} : { projectDeclarativeFingerprints: nextProj }),
        }
        await deps.storage.set(storageKey, updated)
        bumpSharedEnabledWriteToken(deps.storage, storageKey, harnessId)
      })
      await syncCacheFor(harnessId)
      return mergeOverride(scope, harnessId)
    },
    setBinaryPath: async (scope, harnessId, binaryPath) =>
      (await setOverrideField(scope, harnessId, "binaryPath", (cur) => ({ ...cur, binaryPath }))).override,
    setBridgeMode: async (scope, harnessId, bridgeMode) =>
      (await setOverrideField(scope, harnessId, "bridgeMode", (cur) => ({ ...cur, bridgeMode }))).override,
    listCustomProviders: async (scope) => {
      const globalDoc = await readDoc({ kind: "global" })
      if (scope.kind === "global") return globalDoc.customProviders
      const projectDoc = await readDoc(scope)
      const merged = new Map<string, CustomProviderRecord>()
      for (const c of [...globalDoc.customProviders, ...projectDoc.customProviders]) merged.set(c.harnessId, c)
      return [...merged.values()]
    },
    setEnv: async (scope, envScope, rawKey, value, isSecret) => {
      const key = validateEnvKey(rawKey)
      const sKey = secretEntryKey(scope, envScope, key, osEnv.platform)
      const updatedAt = await withDocLock(scope, async (storageKey) => {
        const current = await readDocResult(scope)
        if (current.kind === "unreadable") {
          throw new ProviderSettingsUnreadableError(scope, current.cause)
        }
        const priorSecret = await secrets.get(sKey)
        let secretTouched = false
        try {
          if (isSecret) {
            secretTouched = true
            await secrets.set(sKey, value)
          } else if (priorSecret !== undefined) {
            secretTouched = true
            await secrets.remove(sKey)
          }
        } catch (secretError) {
          if (secretTouched) await compensateSecret(sKey, priorSecret, secretError)
          throw secretError
        }
        const stamp = new Date().toISOString()
        const meta: StoredEnvMetaRecord = { key, envScope, isSecret, hasValue: true, ...(isSecret ? {} : { value }), updatedAt: stamp }
        const updated: ProviderSettingsDocument = {
          ...current.doc,
          env: [...current.doc.env.filter((entry) => !(entry.key === key && sameEnvScope(entry.envScope, envScope))), meta],
        }
        try {
          await deps.storage.set(storageKey, updated)
        } catch (persistError) {
          if (secretTouched) await compensateSecret(sKey, priorSecret, persistError)
          throw persistError
        }
        return stamp
      })
      await refreshEnvCacheFor(envScope)
      return { key, scope: envScope, value: isSecret ? null : value, isSecret, hasValue: true, updatedAt }
    },
    removeEnv: async (scope, envScope, rawKey) => {
      const key = validateEnvKey(rawKey)
      const sKey = secretEntryKey(scope, envScope, key, osEnv.platform)
      const removed = await withDocLock(scope, async (storageKey) => {
        const current = await readDocResult(scope)
        if (current.kind === "unreadable") {
          throw new ProviderSettingsUnreadableError(scope, current.cause)
        }
        let found = false
        const nextEnv = current.doc.env.filter((entry) => {
          const match = entry.key === key && sameEnvScope(entry.envScope, envScope)
          if (match) found = true
          return !match
        })
        const priorSecret = await secrets.get(sKey)
        let secretTouched = false
        if (priorSecret !== undefined) {
          secretTouched = true
          try {
            await secrets.remove(sKey)
          } catch (secretError) {
            await compensateSecret(sKey, priorSecret, secretError)
          }
        }
        if (found) {
          try {
            await deps.storage.set(storageKey, { ...current.doc, env: nextEnv })
          } catch (persistError) {
            if (secretTouched) await compensateSecret(sKey, priorSecret, persistError)
            throw persistError
          }
        }
        return found
      })
      await refreshEnvCacheFor(envScope)
      return removed
    },
    listEnvViews: async (scope, harnessId) => {
      const doc = await readDoc(scope)
      return doc.env
        .filter((e) => e.envScope.kind === "shared-global" || (e.envScope.kind === "harness" && e.envScope.harnessId === harnessId))
        .map((e): ProviderEnvEntryView => ({
          key: e.key, scope: e.envScope, value: e.isSecret ? null : (e.value ?? null), isSecret: e.isSecret, hasValue: e.hasValue, updatedAt: e.updatedAt,
        }))
    },
    resolveHarnessEnv,
    refreshCache: async (projectDirectory) => {
      if (projectDirectory !== undefined) boundProjectDir = projectDirectory
      const globalDoc = await readDoc({ kind: "global" })
      const projectDoc = boundProjectDir === undefined ? emptyDoc() : await readDoc({ kind: "project", directory: boundProjectDir })
      cachedSharedGlobalEnv = await resolveEnvMap(undefined, boundProjectDir)
      const docHarnesses = [globalDoc, projectDoc].flatMap((d) => [
        ...Object.keys(d.overrides),
        ...d.customProviders.map((c) => c.harnessId),
        ...d.env.flatMap((e) => (e.envScope.kind === "harness" ? [e.envScope.harnessId] : [])),
      ])
      for (const h of new Set<string>([...(deps.knownHarnessIds ?? []), ...docHarnesses, ...cachedOverrides.keys(), ...cachedEnvs.keys()])) {
        await syncCacheFor(h)
      }
    },
    cachedBinaryPath: (harnessId) => cachedOverrides.get(harnessId)?.binaryPath,
    cachedHarnessEnv: (harnessId) => cachedEnvs.get(harnessId) ?? cachedSharedGlobalEnv,
    // NUL-joined keys (like secretEntryKey): account ids may not contain
    // ":" either, but the delimiter must not be confusable with content.
    // Reads fall back to the legacy ":"-joined key for stored secrets.
    setAccountSecret: async (harnessId, accountId, key, value) => {
      const validated = validateEnvKey(key)
      await secrets.set(accountSecretKey(harnessId, accountId, validated), value)
      // Rotating off a legacy ":"-joined secret must not orphan old material.
      await secrets.remove(legacyAccountSecretKey(harnessId, accountId, validated)).catch(() => undefined)
    },
    getAccountSecret: async (harnessId, accountId, key) => {
      const validated = validateEnvKey(key)
      const current = await secrets.get(accountSecretKey(harnessId, accountId, validated)).catch(() => undefined)
      if (current !== undefined) return current
      return secrets.get(legacyAccountSecretKey(harnessId, accountId, validated)).catch(() => undefined)
    },
    removeAccountSecret: async (harnessId, accountId, key) => {
      const validated = validateEnvKey(key)
      const currentKey = accountSecretKey(harnessId, accountId, validated)
      const legacyKey = legacyAccountSecretKey(harnessId, accountId, validated)
      // Primary removal failure must surface even if the legacy key is absent.
      let primaryError: unknown
      try {
        await secrets.remove(currentKey)
      } catch (cause) {
        primaryError = cause
      }
      await secrets.remove(legacyKey).catch(() => undefined)
      if (primaryError !== undefined) throw primaryError
    },
  }
}
