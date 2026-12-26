import { spawn as bunSpawn } from "bun"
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
  isWindowsPlatform,
  normalizeSpawnArgv,
  terminateSubprocess,
  type CrossOsEnv,
} from "../cross-os-platform"
import type { HarnessProfile } from "../harness-profile"
import { defaultTierOf } from "../harnesses/registry"
import { authKindForHarness, harnessUiDescriptor } from "../harness-ui-descriptors"
import type { AcpBinaryProvenance } from "../launch-resolution"
import {
  accountAuthStatusOf,
  readAuthState,
  resolveActiveAuthAccountId,
  type AuthStateDocument,
} from "../opencode/harness-auth-state"
import { sanitizeUrlsInText } from "../opencode/native-observation-format"
import { ProviderSettingsUnreadableError, type CustomProviderRecord, type ProviderSettingsStore } from "../opencode/provider-settings-store"
import type {
  ProviderAccountView,
  ProviderBillingMode,
  ProviderBridgeMode,
  ProviderDiscoveryView,
  ProviderEnvEntryView,
  ProviderScope,
  ProviderSummaryView,
} from "../protocol/provider-rpc"

const VERSION_TOKEN_RE = /\b(\d+\.\d+\.\d+)\b/
const VERSION_PROBE_TIMEOUT_MS = 1_200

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

const apiKeyEnvVarsFor = (profile: HarnessProfile): readonly string[] => {
  const iso = profile.accountIsolation
  if (iso === undefined) return []
  const keys = new Set<string>()
  if (iso.canonicalEnvVar) keys.add(iso.canonicalEnvVar)
  for (const key of iso.envVars ?? []) keys.add(key)
  for (const key of iso.populateEnvVars ?? []) keys.add(key)
  return [...keys]
}

const envKeyMatches = (candidate: string, targets: readonly string[], platform: string): boolean => {
  if (isWindowsPlatform(platform)) {
    const upper = candidate.toUpperCase()
    return targets.some((target) => target.toUpperCase() === upper)
  }
  return targets.includes(candidate)
}

const hasConfiguredApiKeyEnv = (input: {
  readonly apiKeyVars: readonly string[]
  readonly envViews?: readonly ProviderEnvEntryView[]
  readonly cachedEnv?: Readonly<Record<string, string>>
  readonly platform: string
}): boolean => {
  if (input.apiKeyVars.length === 0) return false
  if (input.envViews !== undefined) {
    for (const entry of input.envViews) {
      if (!entry.hasValue) continue
      if (!envKeyMatches(entry.key, input.apiKeyVars, input.platform)) continue
      if (entry.isSecret || (entry.value ?? "").trim() !== "") return true
    }
  }
  if (input.cachedEnv !== undefined) {
    for (const [key, value] of Object.entries(input.cachedEnv)) {
      if (typeof value === "string" && value.trim() !== "" && envKeyMatches(key, input.apiKeyVars, input.platform)) {
        return true
      }
    }
  }
  return false
}

const apiKeyBillingModeFor = (profile: HarnessProfile): "api-key" | "plan-token" => {
  const label = harnessUiDescriptor(profile.id).authMethodOptions.find((o) => o.value === "api-key")?.label
  return label !== undefined && !label.toLowerCase().includes("api key") ? "plan-token" : "api-key"
}

export const resolveProviderBillingMode = async (input: {
  readonly profile: HarnessProfile
  readonly authDoc: AuthStateDocument | undefined
  readonly catalogAuthenticated: boolean
  readonly settingsStore: ProviderSettingsStore
  readonly envViews?: readonly ProviderEnvEntryView[]
  readonly platform: string
}): Promise<ProviderBillingMode> => {
  const apiKeyVars = apiKeyEnvVarsFor(input.profile)
  const tokenBillingMode = apiKeyBillingModeFor(input.profile)
  const configuredApiKeyEnv = hasConfiguredApiKeyEnv({
    apiKeyVars,
    ...(input.envViews === undefined ? {} : { envViews: input.envViews }),
    cachedEnv: input.settingsStore.cachedHarnessEnv(input.profile.id),
    platform: input.platform,
  })
  const activeAccountId = resolveActiveAuthAccountId(input.authDoc)
  const activeAccount =
    activeAccountId === undefined
      ? undefined
      : (input.authDoc?.accounts ?? []).find((entry) => entry.accountId === activeAccountId)
  const activeAccountStatus = activeAccount === undefined ? undefined : accountAuthStatusOf(activeAccount)
  if (activeAccountStatus === "pending-login" || activeAccountStatus === "auth-failed") {
    return "unknown"
  }
  const activeAccountVerified =
    input.authDoc?.state === "signed-in" &&
    activeAccount !== undefined &&
    activeAccountStatus === "verified"

  if (activeAccountVerified && activeAccount !== undefined) {
    if (activeAccount.oauthBinaryKind === "api-key") return tokenBillingMode
    for (const key of apiKeyVars) {
      const secret = await input.settingsStore
        .getAccountSecret(input.profile.id, activeAccount.accountId, key)
        .catch(() => undefined)
      if (secret !== undefined && secret.trim() !== "") return tokenBillingMode
    }
    if (activeAccount.oauthBinaryKind === "external" || activeAccount.oauthBinaryKind === "vendor-cli") {
      if (activeAccount.accountDir === undefined && configuredApiKeyEnv) return tokenBillingMode
      return "cli-session"
    }
    if (
      input.profile.accountIsolation?.interactiveOAuth !== undefined ||
      activeAccount.oauthBinaryKind === "oauth" ||
      activeAccount.oauthBinaryKind?.startsWith("oauth-") === true
    ) {
      return "subscription-oauth"
    }
    return "cli-session"
  }

  if (configuredApiKeyEnv) return tokenBillingMode

  if (input.authDoc?.state === "signed-in" && activeAccount === undefined) {
    return input.profile.accountIsolation?.interactiveOAuth !== undefined
      ? "subscription-oauth"
      : "cli-session"
  }

  if (input.catalogAuthenticated) return "cli-session"
  return "unknown"
}

export interface ProviderSummaryBuilderContext {
  readonly cwd: string
  readonly osEnv: CrossOsEnv
  readonly launchEnv: NodeJS.ProcessEnv
  readonly settingsStore: ProviderSettingsStore
  readonly storage: { readonly get: (key: string) => Promise<unknown> }
  readonly acpBinary: Readonly<Record<string, AcpBinaryProvenance>>
  readonly resolveDetectedFor: (profile: HarnessProfile) => string | null
  readonly resolveBridgeFor: (profile: HarnessProfile, override?: ProviderBridgeMode) => ProviderBridgeMode
  readonly resolveDefaultEnabled?: (profile: HarnessProfile, scope: ProviderScope) => boolean
  readonly resolveAuthEpoch?: (harnessId: string) => number
  readonly probedVersionCache: Map<string, string | null>
}

export const buildBuiltinProviderSummary = async (
  ctx: ProviderSummaryBuilderContext,
  scope: ProviderScope,
  profile: HarnessProfile,
  options?: { readonly failOnUnreadable?: boolean },
): Promise<ProviderSummaryView> => {
  const sameNormalizedPath = (a: string | null | undefined, b: string | null | undefined): boolean =>
    a !== null && a !== undefined && b !== null && b !== undefined &&
    normalizeWorkspaceIdentity(a, ctx.osEnv.platform) === normalizeWorkspaceIdentity(b, ctx.osEnv.platform)

  const resolveEffectiveVersion = async (
    effectiveBinPath: string | null,
    isPackageRunnerFallback: boolean,
  ): Promise<string | null> => {
    const provenance = ctx.acpBinary[profile.id]
    const known =
      effectiveBinPath !== null &&
      provenance !== undefined &&
      provenance.version !== null &&
      sameNormalizedPath(provenance.path, effectiveBinPath)
        ? provenance.version
        : null
    if (known !== null) return known
    if (effectiveBinPath === null || isPackageRunnerFallback) return null
    const cached = ctx.probedVersionCache.get(effectiveBinPath)
    if (cached !== undefined) return cached
    const detected = await probeBinaryVersionOnce(effectiveBinPath, ctx.osEnv, ctx.launchEnv, profile.dialect)
    ctx.probedVersionCache.set(effectiveBinPath, detected)
    return detected
  }

  const detailResult = await ctx.settingsStore.getEffectiveOverrideResult(scope, profile.id)
  if (detailResult.kind === "unreadable" && options?.failOnUnreadable === true) {
    throw new ProviderSettingsUnreadableError(detailResult.scope === "global" ? { kind: "global" } : scope, detailResult.cause)
  }
  const unreadable = detailResult.kind === "unreadable"
  const detail = unreadable
    ? {
        override: {},
        sources: { enabled: "default" as const, binaryPath: "default" as const, bridgeMode: "default" as const },
      }
    : detailResult.value
  const override = detail.override
  const authDoc = await readAuthState(ctx.storage, profile.id).catch(() => undefined)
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
  const isActiveScope =
    scope.kind === "project" &&
    normalizeWorkspaceIdentity(scope.directory, ctx.osEnv.platform) === normalizeWorkspaceIdentity(ctx.cwd, ctx.osEnv.platform)
  const detectedBinaryPath = ctx.resolveDetectedFor(profile)
  const activeAcp = ctx.acpBinary[profile.id]
  const activeAcpPath = activeAcp?.path ?? null
  const configuredBinPath = isActiveScope ? (binaryPath ?? declarativeBinaryPath) : binaryPath
  const envOverridePath = activeAcp?.source === "env" ? activeAcpPath : null
  type ResolvedBinSource = NonNullable<ProviderSummaryView["acpBinarySource"]> | null
  const configuredSource: ResolvedBinSource =
    isActiveScope && configuredBinPath !== null && sameNormalizedPath(configuredBinPath, activeAcpPath)
      ? (activeAcp?.source ?? "configured")
      : "configured"
  const activeScopeCandidate: readonly [string | null, ResolvedBinSource] = [
    isActiveScope ? activeAcpPath : null,
    activeAcp?.source ?? null,
  ]
  const binCandidates: ReadonlyArray<readonly [string | null, ResolvedBinSource]> =
    profile.launch.precedence === "env-first"
      ? [
          [envOverridePath, "env"],
          [configuredBinPath, configuredSource],
          activeScopeCandidate,
          [detectedBinaryPath, "path"],
        ]
      : [
          [configuredBinPath, configuredSource],
          [envOverridePath, "env"],
          activeScopeCandidate,
          [detectedBinaryPath, "path"],
        ]
  const winningBin = binCandidates.find(
    (entry): entry is readonly [string, ResolvedBinSource] => entry[0] !== null,
  )
  const effectiveBinPath = winningBin?.[0] ?? null
  const acpBinarySource = winningBin?.[1] ?? null
  const isPackageRunnerFallback =
    isActiveScope &&
    configuredBinPath === null &&
    envOverridePath === null &&
    sameNormalizedPath(effectiveBinPath, activeAcpPath) &&
    activeAcp?.packageRunnerFallback === true
  const catalogAuthenticated = authDoc === undefined && effectiveBinPath !== null
    ? await hasLiveCatalogAuth({
        storage: ctx.storage,
        osEnv: ctx.osEnv,
        harnessId: profile.id,
        acpBinary: activeAcp,
        authEpoch: ctx.resolveAuthEpoch?.(profile.id) ?? 0,
        accountId: "default",
      })
    : false
  const activeAccountId = resolveActiveAuthAccountId(authDoc)
  const activeAccount =
    activeAccountId === undefined
      ? undefined
      : (authDoc?.accounts ?? []).find((entry) => entry.accountId === activeAccountId)
  const activeAccountBroken =
    activeAccount !== undefined &&
    (activeAccount.authStatus === "pending-login" || activeAccount.authStatus === "auth-failed")
  const authStatus: ProviderSummaryView["authStatus"] =
    authDoc?.state === "signed-in" && !activeAccountBroken
      ? "signed-in"
      : authDoc?.state === "signed-out" || activeAccountBroken
        ? "signed-out"
        : catalogAuthenticated
          ? "external"
          : "unknown"
  const version = await resolveEffectiveVersion(effectiveBinPath, isPackageRunnerFallback)
  const env = await ctx.settingsStore.listEnvViews(scope, profile.id)
  const billingMode = await resolveProviderBillingMode({
    profile,
    authDoc,
    catalogAuthenticated,
    settingsStore: ctx.settingsStore,
    envViews: env,
    platform: ctx.osEnv.platform,
  })
  const rawDiscovery = await ctx.storage.get(catalogDiscoveryKey(profile.id)).catch(() => undefined)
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
  const uiDescriptor = harnessUiDescriptor(profile.id)
  const cleanDisplayName = profile.copy.providerName.trim() || profile.dialect.displayName
  const defaultTier = defaultTierOf(profile)
  const defaultEnabled = unreadable
    ? defaultTier !== "compatibility"
    : (ctx.resolveDefaultEnabled?.(profile, scope) ?? defaultTier !== "compatibility")
  return {
    harnessId: profile.id,
    providerId: profile.provider,
    displayName: cleanDisplayName,
    defaultTier,
    version,
    enabled: unreadable ? defaultEnabled : (override.enabled ?? defaultEnabled),
    binaryPath,
    ...(declarativeBinaryPath === null ? {} : { declarativeBinaryPath }),
    detectedBinaryPath,
    acpBinarySource,
    bridgeMode: ctx.resolveBridgeFor(profile, override.bridgeMode),
    configSources: detail.sources,
    authKind: authKindForHarness(profile.id, profile.pluginSignIn),
    authStatus,
    billingMode,
    signInGuidance: uiDescriptor.signInGuidance,
    authMethodOptions: uiDescriptor.authMethodOptions,
    accounts,
    env,
    ...(discovery === undefined ? {} : { discovery }),
    source: "builtin",
  }
}

export const buildCustomProviderSummary = async (
  ctx: Pick<ProviderSummaryBuilderContext, "settingsStore">,
  scope: ProviderScope,
  custom: CustomProviderRecord,
  options?: { readonly failOnUnreadable?: boolean },
): Promise<ProviderSummaryView> => {
  const detailResult = await ctx.settingsStore.getEffectiveOverrideResult(scope, custom.harnessId)
  if (detailResult.kind === "unreadable" && options?.failOnUnreadable === true) {
    throw new ProviderSettingsUnreadableError(detailResult.scope === "global" ? { kind: "global" } : scope, detailResult.cause)
  }
  const unreadable = detailResult.kind === "unreadable"
  const detail = unreadable
    ? {
        override: {},
        sources: { enabled: "default" as const, binaryPath: "default" as const, bridgeMode: "default" as const },
      }
    : detailResult.value
  const override = detail.override
  const env = await ctx.settingsStore.listEnvViews(scope, custom.harnessId)
  return {
    harnessId: custom.harnessId,
    providerId: custom.providerId,
    displayName: custom.displayName,
    version: null,
    enabled: unreadable ? false : (override.enabled ?? true),
    binaryPath: override.binaryPath ?? (custom.source === "local" ? custom.agentIdOrCommand : null),
    detectedBinaryPath: null,
    acpBinarySource: null,
    bridgeMode: override.bridgeMode ?? true,
    configSources: detail.sources,
    authKind: "external",
    authStatus: "unknown",
    billingMode: "unknown",
    accounts: [],
    env,
    source: custom.source,
  }
}
