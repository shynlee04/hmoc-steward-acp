import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import {
  assertHostPlatformFs,
  isHostPlatformFs,
  pathFor,
  resolveCrossOsEnv,
  resolveOsDirs,
  type CrossOsEnv,
} from "../cross-os-platform"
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
  parseOverrideDocumentSlice,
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
import { reservedHarnessIdsFromProfiles } from "../harness-profile"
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

const SAFE_HARNESS_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const DEFAULT_RESERVED_HARNESS_IDS: ReadonlySet<string> = reservedHarnessIdsFromProfiles()

export interface ProviderOverrideRecord {
  readonly enabled?: boolean
  readonly binaryPath?: string | null
  readonly bridgeMode?: ProviderBridgeMode
  readonly runtimeVariant?: "cli" | "language-server"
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

const parseStoredEnvMeta = (v: unknown): StoredEnvMetaRecord | undefined => {
  if (!isPlainRecord(v) || typeof v.key !== "string" || !isEnvKeyName(v.key)) return undefined
  let key: string
  try {
    key = validateEnvKey(v.key)
  } catch {
    return undefined
  }
  const envScope = parseEnvScope(v.envScope)
  if (!envScope || typeof v.isSecret !== "boolean" || typeof v.hasValue !== "boolean" || typeof v.updatedAt !== "string") return undefined
  const value = !v.isSecret && typeof v.value === "string" ? v.value : undefined
  return { key, envScope, isSecret: v.isSecret, hasValue: v.hasValue, ...(value === undefined ? {} : { value }), updatedAt: v.updatedAt }
}

const emptyDoc = (): ProviderSettingsDocument => ({ v: 1, overrides: {}, customProviders: [], env: [] })

const parseProviderSettingsDocument = (raw: unknown): ProviderSettingsDocument => {
  if (!isPlainRecord(raw) || raw.v !== 1) return emptyDoc()
  const slice = parseOverrideDocumentSlice(raw)
  const customProviders = Array.isArray(raw.customProviders)
    ? raw.customProviders.flatMap((entry) => { const p = parseCustomProvider(entry); return p === undefined ? [] : [p] })
    : []
  const env = Array.isArray(raw.env)
    ? raw.env.flatMap((entry) => { const p = parseStoredEnvMeta(entry); return p === undefined ? [] : [p] })
    : []
  return { v: 1, ...slice, customProviders, env }
}

const fileSecretQueues = new Map<string, Promise<unknown>>()
// Shared across store instances and plugin reloads so a re-created store
// still serializes the same KV document key with every earlier writer.
const providerSettingsDocLocks = createScopedLockPool()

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
    await writeFile(tmp, JSON.stringify({ v: 1, entries }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, filePath)
    await chmod(filePath, 0o600)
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

const deriveCustomHarnessId = (raw: string): string => {
  const base = raw.split(/[\\/]/).pop() ?? raw
  const slug = base.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")
  if (!SAFE_HARNESS_ID_RE.test(slug)) {
    throw new Error(`Invalid provider identifier "${raw}"`)
  }
  return slug
}

export interface ProviderSettingsStore {
  readScope(scope: ProviderScope): Promise<ProviderSettingsDocument>
  getEffectiveOverride(scope: ProviderScope, harnessId: string): Promise<ProviderOverrideRecord>
  getEffectiveOverrideDetail(scope: ProviderScope, harnessId: string): Promise<EffectiveProviderOverride>
  setEnabled(scope: ProviderScope, harnessId: string, enabled: boolean): Promise<ProviderOverrideRecord>
  setBinaryPath(scope: ProviderScope, harnessId: string, binaryPath: string | null): Promise<ProviderOverrideRecord>
  setBridgeMode(scope: ProviderScope, harnessId: string, bridgeMode: ProviderBridgeMode): Promise<ProviderOverrideRecord>
  setRuntimeVariant(scope: ProviderScope, harnessId: string, runtimeVariant: "cli" | "language-server" | null): Promise<ProviderOverrideRecord>
  addCustomProvider(
    scope: ProviderScope,
    input: { readonly source: "registry"; readonly agentIdOrCommand: string; readonly displayName?: string },
  ): Promise<CustomProviderRecord>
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
  readonly reservedHarnessIds?: ReadonlySet<string>
  readonly declarativeFor?: (harnessId: string, scope?: ProviderScope) => DeclarativeProviderOverride
}): ProviderSettingsStore => {
  const osEnv = deps.osEnv ?? resolveCrossOsEnv()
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

  const readDoc = async (scope: ProviderScope): Promise<ProviderSettingsDocument> => {
    const key = providerSettingsStorageKey(scope, osEnv.platform)
    return parseProviderSettingsDocument(await deps.storage.get(key).catch(() => undefined))
  }

  const updateDoc = (
    scope: ProviderScope,
    mutate: (doc: ProviderSettingsDocument) => ProviderSettingsDocument,
  ): Promise<ProviderSettingsDocument> => {
    const storageKey = providerSettingsStorageKey(scope, osEnv.platform)
    return providerSettingsDocLocks.run(deps.storage, storageKey, async () => {
      const updated = mutate(await readDoc(scope))
      await deps.storage.set(storageKey, updated)
      return updated
    })
  }

  const resolveConfig = async (scope: ProviderScope, harnessId: string): Promise<EffectiveProviderOverride> => {
    const globalDoc = await readDoc({ kind: "global" })
    const projectDoc = scope.kind === "project" ? await readDoc(scope) : undefined
    const declarative = isActiveProjectScope(scope) ? declarativeFor(harnessId, scope) : undefined
    const projectScopeKey = scope.kind === "project" ? projectKeyOf(scope.directory) : undefined
    return resolveStoredProviderOverride({
      scope: scope.kind,
      harnessId,
      globalDoc,
      ...(declarative === undefined ? {} : { declarative }),
      ...(projectDoc === undefined ? {} : { projectDoc }),
      ...(projectScopeKey === undefined ? {} : { projectScopeKey }),
    })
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
    cachedOverrides.set(harnessId, await mergeOverride(activeScope(), harnessId))
    await resolveHarnessEnv(harnessId, boundProjectDir)
  }

  const setOverrideField = async (
    scope: ProviderScope,
    harnessId: string,
    field: ProviderConfigField,
    mutateEntry: (cur: ProviderOverrideRecord) => ProviderOverrideRecord,
  ): Promise<ProviderOverrideRecord> => {
    const target = buildOverrideFingerprintTarget({
      scope,
      field,
      activeProjectKey: activeProjectKey(),
      activeScopeMatch: isActiveProjectScope(scope),
      activeDeclarative: () =>
        boundProjectDir === undefined ? {} : declarativeFor(harnessId, { kind: "project", directory: boundProjectDir }),
    })
    await updateDoc(scope, (doc) => {
      const { declarativeFingerprints: _prior, projectDeclarativeFingerprints: _priorProjects, ...rest } = doc
      return { ...rest, ...updateProviderOverrideDocument(doc, harnessId, field, target, {}, mutateEntry) }
    })
    await syncCacheFor(harnessId)
    return mergeOverride(scope, harnessId)
  }

  const refreshEnvCacheFor = async (envScope: ProviderEnvScope): Promise<void> => {
    cachedSharedGlobalEnv = await resolveEnvMap(undefined, boundProjectDir)
    const targets = envScope.kind === "harness"
      ? [envScope.harnessId]
      : [...new Set<string>([...cachedEnvs.keys(), ...(deps.knownHarnessIds ?? [])])]
    for (const h of targets) await resolveHarnessEnv(h, boundProjectDir)
  }

  return {
    readScope: readDoc,
    getEffectiveOverride: mergeOverride,
    getEffectiveOverrideDetail: resolveConfig,
    setEnabled: (scope, harnessId, enabled) => setOverrideField(scope, harnessId, "enabled", (cur) => ({ ...cur, enabled })),
    setBinaryPath: (scope, harnessId, binaryPath) => setOverrideField(scope, harnessId, "binaryPath", (cur) => ({ ...cur, binaryPath })),
    setBridgeMode: (scope, harnessId, bridgeMode) => setOverrideField(scope, harnessId, "bridgeMode", (cur) => ({ ...cur, bridgeMode })),
    setRuntimeVariant: (scope, harnessId, runtimeVariant) =>
      setOverrideField(scope, harnessId, "runtimeVariant", (cur) => {
        if (runtimeVariant !== null) return { ...cur, runtimeVariant }
        const { runtimeVariant: _, ...rest } = cur
        return rest
      }),
    addCustomProvider: async (scope, input) => {
      if (/[\0\p{Cc}]/u.test(input.agentIdOrCommand)) {
        throw new Error("Provider command or ID must not contain control characters")
      }
      const harnessId = deriveCustomHarnessId(input.agentIdOrCommand)
      if (DEFAULT_RESERVED_HARNESS_IDS.has(harnessId) || deps.reservedHarnessIds?.has(harnessId)) {
        throw new Error(`Cannot add custom provider "${harnessId}": collides with built-in or reserved harness ID`)
      }
      const entry: CustomProviderRecord = {
        harnessId,
        providerId: harnessId,
        displayName: input.displayName?.trim() || harnessId,
        source: input.source,
        agentIdOrCommand: input.agentIdOrCommand.trim(),
      }
      await updateDoc(scope, (doc) => ({
        ...doc,
        customProviders: [...doc.customProviders.filter((c) => c.harnessId !== harnessId), entry],
      }))
      return entry
    },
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
      const updatedAt = new Date().toISOString()
      const sKey = secretEntryKey(scope, envScope, key, osEnv.platform)
      if (isSecret) await secrets.set(sKey, value)
      else await secrets.remove(sKey).catch(() => undefined)
      const meta: StoredEnvMetaRecord = { key, envScope, isSecret, hasValue: true, ...(isSecret ? {} : { value }), updatedAt }
      await updateDoc(scope, (doc) => ({
        ...doc,
        env: [...doc.env.filter((entry) => !(entry.key === key && sameEnvScope(entry.envScope, envScope))), meta],
      }))
      await refreshEnvCacheFor(envScope)
      return { key, scope: envScope, value: isSecret ? null : value, isSecret, hasValue: true, updatedAt }
    },
    removeEnv: async (scope, envScope, rawKey) => {
      const key = validateEnvKey(rawKey)
      let removed = false
      await updateDoc(scope, (doc) => ({
        ...doc,
        env: doc.env.filter((entry) => {
          const match = entry.key === key && sameEnvScope(entry.envScope, envScope)
          if (match) removed = true
          return !match
        }),
      }))
      await secrets.remove(secretEntryKey(scope, envScope, key, osEnv.platform)).catch(() => undefined)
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
