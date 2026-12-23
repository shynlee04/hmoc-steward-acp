import { lstat, readFile, realpath, stat } from "node:fs/promises"
import { spawn as bunSpawn } from "bun"
import type { Plugin } from "@opencode/plugin"
import { scrubSpawnEnv, stripLoaderEnv, type WireDialect } from "../acp"
import { catalogEvidenceKey, parseCatalogEvidence } from "../acp-session-core"
import {
  catalogEvidenceRowInScope,
  catalogMembershipExpectation,
  freshestCatalogFacetEvidence,
  isCompleteCatalogObservationRow,
  normalizeWorkspaceIdentity,
} from "../core/catalog-evidence"
import { catalogDiscoveryKey, parseCatalogDiscoveryReceipt } from "../core/discovery"
import {
  computeBytesSha256,
  isWindowsPlatform,
  normalizeSpawnArgv,
  pathFor,
  resolveCrossOsEnv,
  resolveManagedArtifactDir,
  resolveOsDirs,
  terminateSubprocess,
  verifyExecutableFile,
  type CrossOsEnv,
} from "../cross-os-platform"
import {
  defaultRuntimeVariantFor,
  isProprietaryClosedCli,
  supportsOpenSourceUpdate,
  type HarnessProfile,
} from "../harness-profile"
import { resolveLaunch, type AcpBinaryProvenance } from "../launch-resolution"
import type { GranularDenyStore } from "../opencode/granular-deny-kv"
import { readAuthState } from "../opencode/harness-auth-state"
import { sanitizeUrlsInText } from "../opencode/native-observation-format"
import type { OAuthIntegrationController } from "../opencode/oauth-integration"
import type { CustomProviderRecord, ProviderSettingsStore } from "../opencode/provider-settings-store"
import { PLUGIN_ID } from "../process-ownership"
import type { HarnessRuntimeVariant } from "../project-options"
import {
  STEWARD_PROVIDER_RPC,
  type ProviderAccountView,
  type ProviderBridgeMode,
  type ProviderDiscoveryView,
  type ProviderScope,
  type ProviderSummaryView,
  type ProviderUpdateState,
  type ProvidersChangedEvent,
} from "../protocol/provider-rpc"
import { authKindForHarness } from "../harness-ui-descriptors"
import { formatRpcErrorText } from "../protocol/provider-ui-format"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
type RpcDomain = PluginContext["rpc"]
type StewardRpcRegistration = {
  readonly events: {
    readonly emit: (name: "providers.changed", data: ProvidersChangedEvent) => Promise<void>
  }
  dispose(): Promise<void>
}

const VERSION_TOKEN_RE = /\b(\d+\.\d+\.\d+)\b/
const VERSION_PROBE_TIMEOUT_MS = 1_200
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

const probeBinaryVersionOnce = async (
  binaryPath: string,
  osEnv: CrossOsEnv,
  launchEnv: NodeJS.ProcessEnv,
  dialect: WireDialect,
): Promise<string | null> => {
  try {
    const argv = normalizeSpawnArgv([binaryPath, "--version"], osEnv)
    const childEnv = stripLoaderEnv(scrubSpawnEnv(launchEnv, dialect))
    const proc = bunSpawn([...argv], {
      env: childEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      void terminateSubprocess(proc, { graceMs: 250, ctx: osEnv }).catch(() => undefined)
    }, VERSION_PROBE_TIMEOUT_MS)
    try {
      const [stdoutText, stderrText] = await Promise.all([
        new Response(proc.stdout).text().catch(() => ""),
        new Response(proc.stderr).text().catch(() => ""),
      ])
      await proc.exited.catch(() => null)
      if (timedOut) return null
      const match = VERSION_TOKEN_RE.exec(`${stdoutText}\n${stderrText}`)
      return match !== null ? match[1]! : null
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return null
  }
}

export interface UpdatePort {
  checkUpdates?(input: {
    readonly harnessId?: string
    readonly profiles: readonly HarnessProfile[]
  }): Promise<Readonly<Record<string, ProviderUpdateState>>>
  applyUpdate?(input: {
    readonly harnessId: string
    readonly fromSource: boolean
    readonly installDir: string
  }): Promise<{ readonly version: string | null; readonly state: ProviderUpdateState }>
  readonly canApplyUpdate?: boolean
  readonly canUpdateFromSource?: boolean
}

export interface RegistryVerifyPort {
  verifyRegistryEntry(input: {
    readonly agentIdOrCommand: string
    readonly sha256?: string
  }): Promise<{ readonly binaryPath: string; readonly displayName?: string }>
}

export interface StewardProviderRpcDeps {
  readonly rpc: Partial<RpcDomain> | undefined
  readonly hostLabel: string
  readonly cwd: string
  readonly profiles: readonly HarnessProfile[]
  readonly settingsStore: ProviderSettingsStore
  readonly oauth: OAuthIntegrationController
  readonly storage: { readonly get: (key: string) => Promise<unknown> }
  readonly acpBinary: Record<string, AcpBinaryProvenance>
  readonly resolveBinaryFor: (profile: HarnessProfile, explicitBin: string | null | undefined) => AcpBinaryProvenance
  readonly resolveDetectedFor: (profile: HarnessProfile, runtimeVariant?: HarnessRuntimeVariant) => string | null
  readonly resolveBridgeFor: (profile: HarnessProfile, override?: ProviderBridgeMode) => ProviderBridgeMode
  readonly resolveRuntimeVariantFor?: (profile: HarnessProfile, override?: HarnessRuntimeVariant) => HarnessRuntimeVariant | undefined
  readonly onCatalogInvalidate: (harnessId: string, reason?: "environment") => Promise<void>
  readonly onProviderReload: () => Promise<void>
  readonly resolveAuthEpoch?: (harnessId: string) => number
  readonly registryPort?: RegistryVerifyPort
  readonly osEnv?: CrossOsEnv
  readonly launchEnv?: NodeJS.ProcessEnv
  readonly updatePort?: UpdatePort
  readonly granularDenyStore?: GranularDenyStore
}

export const hasLiveCatalogAuth = async (input: {
  readonly storage: { readonly get: (key: string) => Promise<unknown> }
  readonly osEnv: CrossOsEnv
  readonly harnessId: string
  readonly acpBinary: AcpBinaryProvenance | undefined
  readonly authEpoch: number
  readonly accountId?: string
}): Promise<boolean> => {
  const expectedPath = input.acpBinary?.path ?? null
  if (expectedPath === null) return false
  const raw = await input.storage.get(catalogEvidenceKey(input.harnessId)).catch(() => undefined)
  const parsed = parseCatalogEvidence(raw)
  if (parsed === undefined) return false
  // Provider-catalog lens (same as post-auth promotion and catalog
  // publication): live rows from any workspace prove auth here, not
  // just rows stamped to this exact cwd.
  const expectedScope = catalogMembershipExpectation({
    kind: "provider-catalog",
    harness: input.harnessId,
    acpBinary: {
      path: expectedPath,
      version: input.acpBinary?.version ?? null,
      ...(input.acpBinary?.identity === undefined ? {} : { identity: input.acpBinary.identity }),
      ...(input.acpBinary?.package === undefined ? {} : { package: input.acpBinary.package }),
    },
    authEpoch: input.authEpoch,
    accountId: input.accountId ?? "default",
  })
  const normalizeCwd = (dir: string): string => normalizeWorkspaceIdentity(dir, input.osEnv.platform)
  const scopedUpdates = parsed.updates.filter((obs) =>
    catalogEvidenceRowInScope(obs, expectedScope, normalizeCwd))
  const latestComplete = scopedUpdates.findLast(isCompleteCatalogObservationRow)
  if (latestComplete === undefined) return false
  const freshest = freshestCatalogFacetEvidence(scopedUpdates)
  if (freshest.sessionAuthVerified !== undefined) return freshest.sessionAuthVerified
  return (
    (latestComplete.model?.choices.length ?? 0) > 0 ||
    latestComplete.model?.current !== undefined ||
    (latestComplete.vendorCatalog?.availableModelIds.length ?? 0) > 0
  )
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

type StagedManifestRead =
  | { readonly ok: true; readonly version: string; readonly binaryPath: string; readonly sha256: string }
  | { readonly ok: false; readonly reason: "missing" | "escape" | "invalid" }

export const createProductionUpdatePort = (deps: {
  readonly acpBinary: Record<string, AcpBinaryProvenance>
  readonly profiles: readonly HarnessProfile[]
  readonly settingsStore: ProviderSettingsStore
  readonly resolveBinaryFor?: (profile: HarnessProfile, explicitBin: string | null | undefined) => AcpBinaryProvenance
  readonly osEnv?: CrossOsEnv
  readonly launchEnv?: NodeJS.ProcessEnv
  readonly resolveExpectedSha256?: (input: {
    readonly harnessId: string
    readonly version: string
    readonly fromSource: boolean
  }) => Promise<string | undefined>
}): UpdatePort => {
  const osEnv = deps.osEnv ?? resolveCrossOsEnv()
  const launchEnv = deps.launchEnv ?? process.env
  const p = pathFor(osEnv.platform)
  const dataRoot = p.join(resolveOsDirs(osEnv).data, PLUGIN_ID)

  const isStrictlyInside = (parentReal: string, childReal: string): boolean => {
    const rel = p.relative(parentReal, childReal)
    return rel !== "" && !p.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${p.sep}`)
  }

  const readStagedManifest = async (realInstallDir: string): Promise<StagedManifestRead> => {
    const manifestCandidate = p.join(realInstallDir, "manifest.json")
    let realManifest: string
    try {
      realManifest = await realpath(manifestCandidate)
    } catch {
      return { ok: false, reason: "missing" }
    }
    if (!isStrictlyInside(realInstallDir, realManifest)) {
      return { ok: false, reason: "escape" }
    }
    let rawText: string
    try {
      rawText = await readFile(realManifest, "utf8")
    } catch {
      return { ok: false, reason: "missing" }
    }
    try {
      const raw: unknown = JSON.parse(rawText)
      if (
        !isRecord(raw) ||
        typeof raw.version !== "string" ||
        raw.version.trim() === "" ||
        typeof raw.entryRelPath !== "string" ||
        raw.entryRelPath.trim() === "" ||
        typeof raw.sha256 !== "string"
      ) {
        return { ok: false, reason: "invalid" }
      }
      const sha = raw.sha256.toLowerCase()
      if (!SHA256_HEX_RE.test(sha)) return { ok: false, reason: "invalid" }
      const candidateEntry = p.resolve(realInstallDir, raw.entryRelPath)
      let realEntry: string
      try {
        realEntry = await realpath(candidateEntry)
      } catch {
        return { ok: false, reason: "missing" }
      }
      if (!isStrictlyInside(realInstallDir, realEntry)) {
        return { ok: false, reason: "escape" }
      }
      return { ok: true, version: raw.version, binaryPath: realEntry, sha256: sha }
    } catch {
      return { ok: false, reason: "invalid" }
    }
  }

  const hasVerifiedManifest = deps.resolveExpectedSha256 !== undefined

  return {
    canApplyUpdate: hasVerifiedManifest,
    canUpdateFromSource: hasVerifiedManifest,
    checkUpdates: async ({ profiles }) => {
      const lastCheckedAt = new Date().toISOString()
      let realDataRoot: string | undefined
      try {
        realDataRoot = await realpath(dataRoot)
      } catch {
        realDataRoot = undefined
      }
      const entries = await Promise.all(profiles.map(async (profile): Promise<[string, ProviderUpdateState]> => {
        const provenance = deps.acpBinary[profile.id]
        const currentVer = provenance?.version
          ?? (provenance?.path && provenance.packageRunnerFallback !== true
            ? await probeBinaryVersionOnce(provenance.path, osEnv, launchEnv, profile.dialect)
            : null)
        const installDir = resolveManagedArtifactDir(resolveOsDirs(osEnv).data, PLUGIN_ID, profile.id, "managed-update", osEnv.platform)
        let staged: StagedManifestRead = { ok: false, reason: "missing" }
        if (realDataRoot !== undefined) {
          try {
            const realInstallDir = await realpath(installDir)
            if (isStrictlyInside(realDataRoot, realInstallDir)) {
              staged = await readStagedManifest(realInstallDir)
            }
          } catch {
            staged = { ok: false, reason: "missing" }
          }
        }
        let verifiedAvailable = false
        if (staged.ok && staged.version !== currentVer) {
          const expectedSha256 = await deps.resolveExpectedSha256?.({
            harnessId: profile.id,
            version: staged.version,
            fromSource: false,
          }).catch(() => undefined)
          if (expectedSha256 !== undefined && SHA256_HEX_RE.test(expectedSha256)) {
            const normalizedExpected = expectedSha256.toLowerCase()
            if (staged.sha256 === normalizedExpected) {
              const bytes = await readFile(staged.binaryPath).catch(() => undefined)
              if (bytes !== undefined && computeBytesSha256(bytes).toLowerCase() === normalizedExpected) {
                verifiedAvailable = true
              }
            }
          }
        }
        if (staged.ok && verifiedAvailable) {
          return [profile.id, { status: "available", availableVersion: staged.version, lastCheckedAt, message: `Staged verified release ${staged.version}` }]
        }
        const kindMsg = isProprietaryClosedCli(profile.id) ? "Vendor-managed CLI" : "Open-source ACP adapter"
        return [profile.id, { status: "idle", lastCheckedAt, message: currentVer ? `${kindMsg} (v${currentVer})` : kindMsg }]
      }))
      return Object.fromEntries(entries)
    },
    applyUpdate: async ({ harnessId, fromSource, installDir }) => {
      if (fromSource && isProprietaryClosedCli(harnessId)) {
        throw new Error(`fromSource updates are refused for proprietary closed-source CLI "${harnessId}".`)
      }
      let hasInstallEntry = false
      try {
        await lstat(installDir)
        hasInstallEntry = true
      } catch {
        hasInstallEntry = false
      }
      if (!hasInstallEntry) {
        throw new Error(`No verified staged artifact or pinned SHA-256 manifest is configured for "${harnessId}".`)
      }
      let realDataRoot: string
      let realInstallDir: string
      try {
        realDataRoot = await realpath(dataRoot)
        realInstallDir = await realpath(installDir)
      } catch {
        throw new Error(`CS-SEC-03: refused update outside plugin-managed directory: ${installDir}`)
      }
      if (!isStrictlyInside(realDataRoot, realInstallDir)) {
        throw new Error(`CS-SEC-03: refused update outside plugin-managed directory: ${installDir}`)
      }
      const staged = await readStagedManifest(realInstallDir)
      if (!staged.ok) {
        if (staged.reason === "escape") {
          throw new Error(`CS-SEC-03: refused staged entry escaping install directory for "${harnessId}".`)
        }
        throw new Error(`No verified staged artifact or pinned SHA-256 manifest is configured for "${harnessId}".`)
      }
      const expectedSha256 = await deps.resolveExpectedSha256?.({
        harnessId,
        version: staged.version,
        fromSource,
      })
      if (expectedSha256 === undefined || !SHA256_HEX_RE.test(expectedSha256)) {
        throw new Error(`CS-SEC-03: refused unverified update for "${harnessId}" — no valid pinned SHA-256 digest is configured.`)
      }
      const normalizedExpected = expectedSha256.toLowerCase()
      const bytes = await readFile(staged.binaryPath)
      const actualDigest = computeBytesSha256(bytes).toLowerCase()
      if (actualDigest !== normalizedExpected || staged.sha256 !== normalizedExpected) {
        throw new Error(`CS-SEC-03: SHA-256 mismatch for "${harnessId}" update artifact (expected ${normalizedExpected}, got ${actualDigest})`)
      }
      const st = await stat(staged.binaryPath).catch(() => undefined)
      const exe = st?.isFile() ? verifyExecutableFile(staged.binaryPath, osEnv) : { ok: false as const, reason: "missing" }
      if (!exe.ok) throw new Error(`Staged binary for "${harnessId}" is not executable (${exe.reason})`)
      await deps.settingsStore.setBinaryPath({ kind: "global" }, harnessId, staged.binaryPath)
      const effectiveBin = deps.settingsStore.cachedBinaryPath(harnessId) ?? staged.binaryPath
      const profile = deps.profiles.find((entry) => entry.id === harnessId)
      if (profile !== undefined) {
        // Recompute provenance wholesale like setBinaryPath/setRuntimeVariant:
        // spreading the previous stamp would fuse the old binary's identity
        // or runner package onto the updated binary's path/version.
        deps.acpBinary[profile.id] = deps.resolveBinaryFor?.(profile, effectiveBin) ?? {
          path: effectiveBin,
          version: staged.version,
          source: "managed" as const,
        }
      }
      return {
        version: staged.version,
        state: { status: "idle", lastCheckedAt: new Date().toISOString(), message: `Updated ${harnessId} to ${staged.version} (verified SHA-256)` },
      }
    },
  }
}

export const registerStewardProviderRpc = async (
  deps: StewardProviderRpcDeps,
): Promise<{
  dispose(): Promise<void>
  notifyChanged(scope: ProviderScope, reason: ProvidersChangedEvent["reason"], harnessId?: string): Promise<void>
}> => {
  if (typeof deps.rpc?.register !== "function") {
    return { dispose: async () => {}, notifyChanged: async () => {} }
  }
  const osEnv = deps.osEnv ?? resolveCrossOsEnv()
  const launchEnv = deps.launchEnv ?? process.env
  const updateStates = new Map<string, ProviderUpdateState>()
  const probedVersionCache = new Map<string, string | null>()
  let lastCheckedAt: string | null = null
  let registration: StewardRpcRegistration | undefined
  const canAddHarness = deps.registryPort !== undefined
  const canApplyUpdate = deps.updatePort?.applyUpdate !== undefined && deps.updatePort.canApplyUpdate !== false
  const canUpdateFromSourceBase = canApplyUpdate && deps.updatePort?.canUpdateFromSource !== false

  const resolveDenyFilter = (input: {
    readonly scope?: ProviderScope
    readonly projectRoot?: string
    readonly accountId?: string
    readonly harnessId?: string
  }) => {
    const trimmedRoot = input.projectRoot?.trim()
    const projectRoot =
      trimmedRoot !== undefined && trimmedRoot !== ""
        ? trimmedRoot
        : input.scope?.kind === "project"
          ? input.scope.directory
          : undefined
    return {
      ...(projectRoot === undefined ? {} : { projectRoot }),
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.harnessId === undefined ? {} : { harnessId: input.harnessId }),
    }
  }

  const sameNormalizedPath = (a: string | null | undefined, b: string | null | undefined): boolean =>
    a !== null && a !== undefined && b !== null && b !== undefined &&
    normalizeWorkspaceIdentity(a, osEnv.platform) === normalizeWorkspaceIdentity(b, osEnv.platform)

  const resolveEffectiveVersion = async (
    profile: HarnessProfile,
    effectiveBinPath: string | null,
    isPackageRunnerFallback: boolean,
  ): Promise<string | null> => {
    const provenance = deps.acpBinary[profile.id]
    const known =
      effectiveBinPath !== null &&
      provenance !== undefined &&
      provenance.version !== null &&
      sameNormalizedPath(provenance.path, effectiveBinPath)
        ? provenance.version
        : null
    if (known !== null) return known
    if (effectiveBinPath === null || isPackageRunnerFallback) return null
    const cached = probedVersionCache.get(effectiveBinPath)
    if (cached !== undefined) return cached
    const detected = await probeBinaryVersionOnce(effectiveBinPath, osEnv, launchEnv, profile.dialect)
    probedVersionCache.set(effectiveBinPath, detected)
    return detected
  }

  const emitChanged = async (
    scope: ProviderScope,
    reason: ProvidersChangedEvent["reason"],
    harnessId?: string,
  ): Promise<void> => {
    try {
      await registration?.events.emit("providers.changed", {
        scope,
        ...(harnessId === undefined ? {} : { harnessId }),
        reason,
      })
    } catch {
      // Best-effort live UI notification; state is already persisted.
    }
  }

  const refreshEnvironment = async (scope: ProviderScope, harnessId: string | undefined): Promise<void> => {
    if (scope.kind === "project" && normalizeWorkspaceIdentity(scope.directory, osEnv.platform) !== normalizeWorkspaceIdentity(deps.cwd, osEnv.platform)) return
    const affected = deps.profiles.filter((profile) => harnessId === undefined || profile.id === harnessId)
    if (affected.length === 0) return
    await Promise.all(affected.map((profile) => deps.onCatalogInvalidate(profile.id, "environment")))
    await deps.onProviderReload()
  }

  const buildBuiltinSummary = async (scope: ProviderScope, profile: HarnessProfile): Promise<ProviderSummaryView> => {
    const detail = await deps.settingsStore.getEffectiveOverrideDetail(scope, profile.id)
    const override = detail.override
    const authDoc = await readAuthState(deps.storage, profile.id).catch(() => undefined)
    const accounts: ProviderAccountView[] = (authDoc?.accounts ?? []).map((entry) => ({
      accountId: entry.accountId,
      label: entry.label,
      ownership: entry.ownership.kind,
      active: entry.accountId === authDoc?.activeAccountId,
      recordedAt: entry.recordedAt,
      ...(entry.authStatus === undefined ? {} : { authStatus: entry.authStatus }),
    }))
    const binaryPath = detail.sources.binaryPath === "project-kv" || detail.sources.binaryPath === "global-kv"
      ? override.binaryPath ?? null
      : null
    const declarativeBinaryPath = detail.sources.binaryPath === "declarative"
      ? override.binaryPath ?? null
      : null
    const runtimeVariant = deps.resolveRuntimeVariantFor?.(profile, override.runtimeVariant)
      ?? override.runtimeVariant
      ?? defaultRuntimeVariantFor(profile.id)
    const isActiveScope =
      scope.kind === "project" &&
      normalizeWorkspaceIdentity(scope.directory, osEnv.platform) === normalizeWorkspaceIdentity(deps.cwd, osEnv.platform)
    const detectedBinaryPath = deps.resolveDetectedFor(profile, runtimeVariant)
    const activeAcpPath = deps.acpBinary[profile.id]?.path ?? null
    const effectiveBinPath = isActiveScope
      ? (binaryPath ?? declarativeBinaryPath ?? activeAcpPath ?? detectedBinaryPath)
      : (binaryPath ?? detectedBinaryPath)
    const isPackageRunnerFallback =
      isActiveScope &&
      binaryPath === null &&
      declarativeBinaryPath === null &&
      sameNormalizedPath(effectiveBinPath, activeAcpPath) &&
      deps.acpBinary[profile.id]?.packageRunnerFallback === true
    const catalogAuthenticated = authDoc === undefined && effectiveBinPath !== null
      ? await hasLiveCatalogAuth({
          storage: deps.storage,
          osEnv,
          harnessId: profile.id,
          acpBinary: deps.acpBinary[profile.id],
          authEpoch: deps.resolveAuthEpoch?.(profile.id) ?? 0,
          accountId: "default",
        })
      : false
    const authStatus: ProviderSummaryView["authStatus"] =
      authDoc?.state === "signed-in"
        ? "signed-in"
        : authDoc?.state === "signed-out"
          ? "signed-out"
          : catalogAuthenticated
            ? "external"
            : "unknown"
    const version = await resolveEffectiveVersion(profile, effectiveBinPath, isPackageRunnerFallback)
    const env = await deps.settingsStore.listEnvViews(scope, profile.id)
    const rawDiscovery = await deps.storage.get(catalogDiscoveryKey(profile.id)).catch(() => undefined)
    const parsedDiscovery = parseCatalogDiscoveryReceipt(rawDiscovery)
    const discoveryDetail = parsedDiscovery?.detail === undefined ? undefined : sanitizeUrlsInText(parsedDiscovery.detail)
    const discovery: ProviderDiscoveryView | undefined = parsedDiscovery === undefined
      ? undefined
      : {
          outcome: parsedDiscovery.outcome,
          attemptedAt: parsedDiscovery.attemptedAt,
          ...(parsedDiscovery.observedAt === undefined ? {} : { observedAt: parsedDiscovery.observedAt }),
          ...(discoveryDetail === undefined ? {} : { detail: discoveryDetail }),
        }
    const cleanDisplayName = profile.copy.providerName.trim() || profile.dialect.displayName
    return {
      harnessId: profile.id,
      providerId: profile.provider,
      displayName: cleanDisplayName,
      version,
      enabled: override.enabled ?? true,
      binaryPath,
      ...(declarativeBinaryPath === null ? {} : { declarativeBinaryPath }),
      detectedBinaryPath,
      bridgeMode: deps.resolveBridgeFor(profile, override.bridgeMode),
      configSources: detail.sources,
      authKind: authKindForHarness(profile.id, profile.pluginSignIn),
      authStatus,
      accounts,
      env,
      updateState: updateStates.get(profile.id) ?? { status: "idle" },
      ...(discovery === undefined ? {} : { discovery }),
      source: "builtin",
      ...(runtimeVariant === undefined ? {} : { runtimeVariant }),
      canApplyUpdate,
      canUpdateFromSource: canUpdateFromSourceBase && supportsOpenSourceUpdate(profile.id),
    }
  }

  const buildCustomSummary = async (
    scope: ProviderScope,
    custom: CustomProviderRecord,
  ): Promise<ProviderSummaryView> => {
    const detail = await deps.settingsStore.getEffectiveOverrideDetail(scope, custom.harnessId)
    const override = detail.override
    const env = await deps.settingsStore.listEnvViews(scope, custom.harnessId)
    return {
      harnessId: custom.harnessId,
      providerId: custom.providerId,
      displayName: custom.displayName,
      version: null,
      enabled: override.enabled ?? true,
      binaryPath: override.binaryPath ?? (custom.source === "local" ? custom.agentIdOrCommand : null),
      detectedBinaryPath: null,
      bridgeMode: override.bridgeMode ?? true,
      configSources: detail.sources,
      authKind: "external",
      authStatus: "unknown",
      accounts: [],
      env,
      updateState: updateStates.get(custom.harnessId) ?? { status: "idle" },
      source: custom.source,
      canApplyUpdate,
      canUpdateFromSource: false,
    }
  }

  const resolveSummary = async (scope: ProviderScope, harnessId: string): Promise<ProviderSummaryView> => {
    const builtin = deps.profiles.find((entry) => entry.id === harnessId)
    if (builtin !== undefined) return buildBuiltinSummary(scope, builtin)
    const customs = await deps.settingsStore.listCustomProviders(scope)
    const custom = customs.find((entry) => entry.harnessId === harnessId)
    if (custom !== undefined) return buildCustomSummary(scope, custom)
    throw new Error(`Unknown provider "${harnessId}"`)
  }

  const envWithoutLaunchOverrides = (
    env: NodeJS.ProcessEnv,
    profile: HarnessProfile,
  ): Record<string, string> => {
    const scrubbed = stripLoaderEnv(scrubSpawnEnv(env, profile.dialect))
    const overrideKeys = [profile.launch.envOverride, ...(profile.launch.envOverrideAliases ?? [])]
    if (isWindowsPlatform(osEnv.platform)) {
      const upperOverrides = new Set(overrideKeys.map((key) => key.toUpperCase()))
      for (const key of Object.keys(scrubbed)) {
        if (upperOverrides.has(key.toUpperCase())) delete scrubbed[key]
      }
    } else {
      for (const key of overrideKeys) delete scrubbed[key]
    }
    return scrubbed
  }

  const validateBinaryOverride = (harnessId: string, binaryPath: string): void => {
    if (binaryPath.trim() === "" || /[\0\p{Cc}]/u.test(binaryPath)) {
      throw new Error(`${harnessId}: binary path must be a non-empty path without control characters`)
    }
    const profile = deps.profiles.find((entry) => entry.id === harnessId)
    if (profile !== undefined) {
      const validationEnv = envWithoutLaunchOverrides(launchEnv, profile)
      const res = resolveLaunch(profile.launch, { optionBin: binaryPath }, deps.cwd, validationEnv)
      if (res.outcome.kind !== "resolved") {
        throw new Error(`${harnessId}: binary "${binaryPath}" failed executable verification (${res.outcome.reason})`)
      }
      return
    }
    const p = pathFor(osEnv.platform)
    const resolved = p.isAbsolute(binaryPath) ? binaryPath : p.resolve(deps.cwd, binaryPath)
    const verify = verifyExecutableFile(resolved, osEnv)
    if (!verify.ok) {
      throw new Error(`${harnessId}: binary "${binaryPath}" is not executable (${verify.reason})`)
    }
  }

  const reg = await deps.rpc.register(STEWARD_PROVIDER_RPC, {
    "providers.list": async (input, ctx) => {
      try {
        const customs = await deps.settingsStore.listCustomProviders(input.scope)
        const providers: ProviderSummaryView[] = []
        for (const profile of deps.profiles) {
          providers.push(await buildBuiltinSummary(input.scope, profile))
        }
        for (const custom of customs) {
          if (deps.profiles.some((entry) => entry.id === custom.harnessId)) continue
          providers.push(await buildCustomSummary(input.scope, custom))
        }
        return {
          hostLabel: deps.hostLabel,
          lastCheckedAt,
          providers,
          capabilities: {
            canAddHarness,
            canApplyUpdate,
            canUpdateFromSource: canUpdateFromSourceBase,
          },
        }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "list-failed" })
      }
    },

    "providers.setEnabled": async (input, ctx) => {
      try {
        await resolveSummary(input.scope, input.harnessId)
        await deps.settingsStore.setEnabled(input.scope, input.harnessId, input.enabled)
        await deps.onCatalogInvalidate(input.harnessId)
        await deps.onProviderReload()
        const provider = await resolveSummary(input.scope, input.harnessId)
        await emitChanged(input.scope, "settings", input.harnessId)
        return { provider }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "set-enabled-failed", harnessId: input.harnessId })
      }
    },

    "providers.setBinaryPath": async (input, ctx) => {
      try {
        const trimmed = input.binaryPath === null ? null : input.binaryPath.trim()
        if (trimmed !== null) validateBinaryOverride(input.harnessId, trimmed)
        await deps.settingsStore.setBinaryPath(input.scope, input.harnessId, trimmed)
        const profile = deps.profiles.find((entry) => entry.id === input.harnessId)
        if (profile !== undefined) {
          const activeBin = deps.settingsStore.cachedBinaryPath(profile.id)
          deps.acpBinary[profile.id] = deps.resolveBinaryFor(profile, activeBin)
          if (trimmed !== null) probedVersionCache.delete(trimmed)
        }
        await deps.onCatalogInvalidate(input.harnessId)
        await deps.onProviderReload()
        const provider = await resolveSummary(input.scope, input.harnessId)
        await emitChanged(input.scope, "settings", input.harnessId)
        return { provider }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "set-binary-failed", harnessId: input.harnessId })
      }
    },

    "providers.setBridgeMode": async (input, ctx) => {
      try {
        await resolveSummary(input.scope, input.harnessId)
        await deps.settingsStore.setBridgeMode(input.scope, input.harnessId, input.bridge)
        const provider = await resolveSummary(input.scope, input.harnessId)
        await emitChanged(input.scope, "settings", input.harnessId)
        return { provider }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "set-bridge-failed", harnessId: input.harnessId })
      }
    },

    "providers.setRuntimeVariant": async (input, ctx) => {
      try {
        const profile = deps.profiles.find((entry) => entry.id === input.harnessId)
        if (profile === undefined || defaultRuntimeVariantFor(profile.id) === undefined) {
          throw new Error(`runtimeVariant is not supported for Harness "${input.harnessId}"`)
        }
        await deps.settingsStore.setRuntimeVariant(input.scope, input.harnessId, input.runtimeVariant)
        const activeBin = deps.settingsStore.cachedBinaryPath(profile.id)
        deps.acpBinary[profile.id] = deps.resolveBinaryFor(profile, activeBin)
        await deps.onCatalogInvalidate(input.harnessId)
        await deps.onProviderReload()
        const provider = await resolveSummary(input.scope, input.harnessId)
        await emitChanged(input.scope, "settings", input.harnessId)
        return { provider }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "set-runtime-variant-failed", harnessId: input.harnessId })
      }
    },

    "providers.add": async (input, ctx) => {
      try {
        if (input.source !== "registry") {
          throw new Error(
            "CS-SEC-03: custom unverified local executables are refused; configure a built-in harness binary override or verified registry package",
          )
        }
        if (deps.registryPort === undefined) {
          throw new Error(`CS-SEC-03: refusing unverified ACP registry entry "${input.agentIdOrCommand}" without pinned digest verification`)
        }
        const verified = await deps.registryPort.verifyRegistryEntry({
          agentIdOrCommand: input.agentIdOrCommand.trim(),
          ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
        })
        const verify = verifyExecutableFile(verified.binaryPath, osEnv)
        if (!verify.ok) {
          throw new Error(`CS-SEC-03: verified registry binary "${verified.binaryPath}" is not executable (${verify.reason})`)
        }
        const resolvedBin = verified.binaryPath
        const resolvedDisplay = input.displayName ?? verified.displayName
        const created = await deps.settingsStore.addCustomProvider(input.scope, {
          source: input.source,
          agentIdOrCommand: input.agentIdOrCommand,
          ...(resolvedDisplay === undefined ? {} : { displayName: resolvedDisplay }),
        })
        await deps.settingsStore.setBinaryPath(input.scope, created.harnessId, resolvedBin)
        await deps.onProviderReload()
        const provider = await buildCustomSummary(input.scope, created)
        await emitChanged(input.scope, "added", created.harnessId)
        return { provider }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "add-provider-failed" })
      }
    },

    "providers.checkUpdates": async (input, ctx) => {
      try {
        const checkedAt = new Date().toISOString()
        lastCheckedAt = checkedAt
        const targetProfiles = input.harnessId === undefined
          ? deps.profiles
          : deps.profiles.filter((entry) => entry.id === input.harnessId)
        if (input.harnessId !== undefined && targetProfiles.length === 0) {
          return ctx.error("rejected", `Unknown harness "${input.harnessId}"`, { code: "unknown-harness", harnessId: input.harnessId })
        }
        const updates: Record<string, ProviderUpdateState> =
          deps.updatePort?.checkUpdates !== undefined
            ? { ...(await deps.updatePort.checkUpdates({ harnessId: input.harnessId, profiles: targetProfiles })) }
            : Object.fromEntries(
                targetProfiles.map((profile) => [
                  profile.id,
                  { status: "idle" as const, ...(lastCheckedAt === null ? {} : { lastCheckedAt }) },
                ]),
              )
        for (const [id, state] of Object.entries(updates)) updateStates.set(id, state)
        await emitChanged({ kind: "global" }, "update", input.harnessId)
        return { checkedAt, updates }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "check-updates-failed", ...(input.harnessId === undefined ? {} : { harnessId: input.harnessId }) })
      }
    },

    "providers.update": async (input, ctx) => {
      const fromSource = input.fromSource === true
      if (fromSource) {
        if (isProprietaryClosedCli(input.harnessId)) {
          return ctx.error(
            "rejected",
            `fromSource updates are refused for proprietary closed-source CLI "${input.harnessId}". Update via the vendor installer or a verified registry digest.`,
            { code: "from-source-refused", harnessId: input.harnessId },
          )
        }
        if (!supportsOpenSourceUpdate(input.harnessId)) {
          return ctx.error(
            "rejected",
            `fromSource updates are restricted to verified open-source adapters.`,
            { code: "from-source-refused", harnessId: input.harnessId },
          )
        }
      }
      if (!canApplyUpdate || deps.updatePort?.applyUpdate === undefined) {
        return ctx.error(
          "rejected",
          `No verified update artifact or pinned digest is configured for "${input.harnessId}".`,
          { code: "update-unverified", harnessId: input.harnessId },
        )
      }
      if (fromSource && !canUpdateFromSourceBase) {
        return ctx.error(
          "rejected",
          `fromSource updates are disabled by the active update runtime for "${input.harnessId}".`,
          { code: "from-source-refused", harnessId: input.harnessId },
        )
      }
      try {
        const installDir = resolveManagedArtifactDir(
          resolveOsDirs(osEnv).data,
          PLUGIN_ID,
          input.harnessId,
          "managed-update",
          osEnv.platform,
        )
        const outcome = await deps.updatePort.applyUpdate({
          harnessId: input.harnessId,
          fromSource,
          installDir,
        })
        updateStates.set(input.harnessId, outcome.state)
        const profile = deps.profiles.find((entry) => entry.id === input.harnessId)
        if (profile !== undefined) {
          await deps.onCatalogInvalidate(profile.id)
          await deps.onProviderReload()
        }
        await emitChanged({ kind: "global" }, "update", input.harnessId)
        return { harnessId: input.harnessId, version: outcome.version, updateState: outcome.state }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "update-failed", harnessId: input.harnessId })
      }
    },

    "providers.env.set": async (input, ctx) => {
      try {
        const entry = await deps.settingsStore.setEnv(
          input.scope,
          input.envScope,
          input.key,
          input.value,
          input.isSecret,
        )
        const harnessId = input.envScope.kind === "harness" ? input.envScope.harnessId : undefined
        await refreshEnvironment(input.scope, harnessId)
        await emitChanged(input.scope, "env", harnessId)
        return { entry }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "env-set-failed" })
      }
    },

    "providers.env.remove": async (input, ctx) => {
      try {
        const removed = await deps.settingsStore.removeEnv(input.scope, input.envScope, input.key)
        const harnessId = input.envScope.kind === "harness" ? input.envScope.harnessId : undefined
        if (removed) await refreshEnvironment(input.scope, harnessId)
        await emitChanged(input.scope, "env", harnessId)
        return { removed }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "env-remove-failed" })
      }
    },

    "providers.auth.start": async (input, ctx) => {
      try {
        const result = await deps.oauth.start(input)
        if (result.status === "signed-in") {
          await emitChanged({ kind: "global" }, "auth", input.harnessId)
        }
        return result
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "auth-start-failed", harnessId: input.harnessId })
      }
    },

    "providers.auth.complete": async (input, ctx) => {
      try {
        const account = await deps.oauth.complete(input)
        await emitChanged({ kind: "global" }, "auth", input.harnessId)
        return { harnessId: input.harnessId, status: "signed-in" as const, account }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "auth-complete-failed", harnessId: input.harnessId })
      }
    },

    "providers.auth.cancel": async (input, ctx) => {
      try {
        const cancelled = await deps.oauth.cancel(input)
        return { harnessId: input.harnessId, cancelled }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "auth-cancel-failed", harnessId: input.harnessId })
      }
    },

    "providers.auth.switchAccount": async (input, ctx) => {
      try {
        const activeAccount = await deps.oauth.switchAccount(input)
        await emitChanged({ kind: "global" }, "auth", input.harnessId)
        return { harnessId: input.harnessId, activeAccount }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "auth-switch-failed", harnessId: input.harnessId })
      }
    },

    "providers.auth.renameAccount": async (input, ctx) => {
      try {
        const account = await deps.oauth.renameAccount(input)
        await emitChanged({ kind: "global" }, "auth", input.harnessId)
        return { harnessId: input.harnessId, account }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "auth-rename-failed", harnessId: input.harnessId })
      }
    },

    "providers.auth.logout": async (input, ctx) => {
      try {
        const signedOut = await deps.oauth.logout(input)
        if (deps.granularDenyStore !== undefined) {
          const authDoc = await readAuthState(deps.storage, input.harnessId).catch(() => undefined)
          const surviving = (authDoc?.accounts ?? []).map((entry) => entry.accountId)
          await deps.granularDenyStore.pruneRemovedAccounts(input.harnessId, surviving).catch(() => {})
        }
        await emitChanged({ kind: "global" }, "auth", input.harnessId)
        return { harnessId: input.harnessId, signedOut }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "auth-logout-failed", harnessId: input.harnessId })
      }
    },

    "providers.permissions.listDenies": async (input, ctx) => {
      try {
        const denies = deps.granularDenyStore === undefined ? [] : await deps.granularDenyStore.list(resolveDenyFilter(input))
        return { denies }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "list-denies-failed" })
      }
    },

    "providers.permissions.clearDeny": async (input, ctx) => {
      try {
        const removed = deps.granularDenyStore === undefined ? false : await deps.granularDenyStore.clear(input.id)
        if (removed) await emitChanged({ kind: "global" }, "permissions")
        return { removed }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "clear-deny-failed" })
      }
    },

    "providers.permissions.clearAllDenies": async (input, ctx) => {
      try {
        const removedCount = deps.granularDenyStore === undefined ? 0 : await deps.granularDenyStore.clearAll(resolveDenyFilter(input))
        if (removedCount > 0) await emitChanged(input.scope ?? { kind: "global" }, "permissions", input.harnessId)
        return { removedCount }
      } catch (cause) {
        return ctx.error("rejected", formatRpcErrorText(cause), { code: "clear-all-denies-failed" })
      }
    },
  })
  registration = reg
  return {
    dispose: () => reg.dispose(),
    notifyChanged: emitChanged,
  }
}
