import type { Plugin } from "@opencode/plugin"
import { appendFileSync } from "node:fs"
import { normalizeWorkspaceIdentity } from "../core/catalog-evidence"
import { classifyDiagnosticFault, isUnsupportedOptionalHookError, redactDiagnosticText } from "../core/conflict-diagnostics.mjs"
import type { DeclarativeProviderOverride } from "../core/config-precedence"
import type { ProviderScope } from "../protocol/provider-rpc"
import { isWslEnvironment, resolveCrossOsEnv, resolveHome } from "../cross-os-platform"
import { PLUGIN_ID, sharedProcessOwnership } from "../process-ownership"
import { catalogEvidenceKey, parseCatalogEvidence } from "../acp-session-core"
import type { CatalogEvidence } from "../acp-session-core"
import { resolveAcpBinary, resolveDetectedBinaryPath } from "../launch-resolution"
import type { AcpBinaryProvenance, ConfiguredLaunch } from "../launch-resolution"
import { prepareProfileEngine } from "../engine-launch"
import { PACKAGE_NAME } from "../package-version"
import { parseSetupOptions, resolveOptionsBin, resolveOptionsBridgeMode, resolveOptionsGranularDenyPolicy, resolveOptionsRuntimeVariant, type HarnessRuntimeVariant, type ResolvedBridgeMode } from "../project-options"
import { defaultRuntimeVariantFor, RUNTIME_PROFILES } from "../harness-profile"
import { ENFORCEMENT_REVISION_DIGEST, HARNESS_DIAGNOSTIC_LABELS } from "../harness-descriptors.mjs"
import type { HarnessProfile } from "../harness-profile-types"
import { boundedJournalMessage, readAuthState } from "../opencode/harness-auth-state"
import { createGranularDenyKvStore } from "../opencode/granular-deny-kv"
import { createNativeIntegrationBridge, type NativeIntegrationBridge } from "../opencode/native-integration-bridge"
import type { SessionFormDomain } from "../opencode/form-bridge"
import { createOAuthIntegrationController } from "../opencode/oauth-integration"
import { sessionOwnershipRegistryFor } from "../opencode/provider-adapter"
import { createProviderSettingsStore, type ProviderSettingsStore } from "../opencode/provider-settings-store"
import { admitOpenCodeHost, CANONICAL_HARNESS_ADAPTERS, canonicalSessionOpenerFor } from "../opencode/plugin"
import { ALL_MANAGED_MIGRATION_ROOTS, ALL_PROTECTED_ANCHORS, bundleFor, detachedChildWatcherFor, qualificationVerifierFor } from "../harnesses/registry"
import { createAccountLaunchCache } from "./account-launch-cache"
import { createInboxSteerState, inboxSteerStateFor } from "./inbox-steering"
import { createMountedEventHandler } from "./mounted-events"
import { createStewardExecutionTracker, providerIDOfRow, stewardExecutionTrackerFor } from "./steward-execution-tracker"
import { handleChildSteerPrompt, ProviderCollisionError, providerCollisionError, registerHarnessDelegation, safeReadSession, stewardOwnsProvider, type ChildSteerPromptTarget } from "./native-registration"
import { nativeBuiltinSelectionGuard } from "./builtin-subagent-guard"
import { registerContextReplay } from "./context-replay"
import { dispatchCellFor, dispatchLocationKey } from "./dispatch-cell"
import type { DispatchCellDeps, ProviderDispatchCell } from "./dispatch-cell"
import { createPostAuthDiscoveryScheduler } from "./post-auth-discovery"
import { createMigrationSummaryTracker, registerOnboardingSurfaces } from "./onboarding-surfaces"
import { createProviderRegistrations } from "./provider-registrations"
import { createProductionUpdatePort, registerStewardProviderRpc } from "./provider-rpc"
import { createStartupEventPump } from "./startup-events"
import { checkLegacyDisable, runPluginIdMigration } from "./startup-compat"
import { bridgeCatalogPort } from "./bridge-catalog-port"
import { createOpenCodeSubagentPort, emitBridgeShadowingDiagnostics } from "./subagent-port"
import { parseDurableSeq } from "../core/interrupt-sequencer"
import { asPlainRecord, isPlainRecord } from "../protocol/plain-record"
import { admitServerHost, HostCompatibilityError } from "../host-compatibility"
import { WorkspaceExcludedError, workspaceExclusionFor } from "../workspace-exclusion"

export { PLUGIN_ID }
export { bridgeCatalogPort, type BridgeCatalogHost } from "./bridge-catalog-port"

// MH-47: host-boundary projections for reader qualification. Every host row
// is validated once here — a malformed member means the fact is absent, and
// absent facts fail closed downstream.
// The host may or may not project `session.form`; decode it structurally so
// admission never trusts an unchecked SDK cast.
const isSessionFormDomain = (value: unknown): value is SessionFormDomain =>
  isPlainRecord(value) &&
  (value["create"] === undefined || typeof value["create"] === "function") &&
  (value["get"] === undefined || typeof value["get"] === "function") &&
  (value["cancel"] === undefined || typeof value["cancel"] === "function")

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
type PluginHostEvent = Awaited<ReturnType<PluginContext["event"]["subscribe"]>> extends AsyncIterable<infer Event> ? Event : never
type StorageValue = Parameters<PluginContext["storage"]["set"]>[1]

const isStorageValue = (value: unknown): value is StorageValue => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((entry) => isStorageValue(entry))
  if (!isPlainRecord(value)) return false
  return Object.values(value).every((entry) => isStorageValue(entry))
}

const toStorageValue = (value: unknown): StorageValue => {
  if (isStorageValue(value)) return value
  if (Array.isArray(value)) return value.map((entry) => (entry === undefined ? null : toStorageValue(entry)))
  if (isPlainRecord(value)) {
    const out: Record<string, StorageValue> = {}
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = toStorageValue(v)
    }
    return out
  }
  throw new TypeError("storage value must be JSON-serializable")
}

interface SetupAbort {
  registrations: { dispose(): Promise<void> }[]
  cells?: Set<ProviderDispatchCell>
  token?: object
  stopEventPump?: () => Promise<void>
}

const abortSetupDelegation = async (abort: SetupAbort, cause: unknown): Promise<never> => {
  const safely = async (step: () => void | Promise<void>): Promise<void> => {
    try { await step() } catch {}
  }
  await safely(() => abort.stopEventPump?.())
  if (abort.cells !== undefined && abort.token !== undefined) {
    for (const cell of abort.cells) await safely(() => cell.disarmEvaluateWitness(abort.token!))
  }
  for (const registration of abort.registrations.splice(0).reverse()) {
    await safely(() => registration.dispose())
  }
  if (abort.cells !== undefined && abort.token !== undefined) {
    for (const cell of abort.cells) await safely(() => cell.retire(abort.token!))
  }
  throw cause
}

export function setupDelegation(ctx: PluginContext) {
  const abort: SetupAbort = { registrations: [] }
  return setupDelegationImpl(ctx, abort).catch((cause: unknown) => abortSetupDelegation(abort, cause))
}

async function setupDelegationImpl(ctx: PluginContext, abort: SetupAbort) {
  const exclusion = workspaceExclusionFor(ctx.location)
  if (exclusion !== undefined) throw new WorkspaceExcludedError(exclusion)

  const launchEnv = { ...process.env }
  const osEnv = resolveCrossOsEnv({ env: launchEnv })
  const redactOpts = { homeDir: resolveHome(osEnv), env: osEnv.env, platform: osEnv.platform }
  const bridgeJournal = process.env.ND_BRIDGE_LOG === undefined
    ? undefined
    : (entry: Record<string, unknown>) => {
      try {
        appendFileSync(process.env.ND_BRIDGE_LOG!, `${JSON.stringify(entry)}\n`)
      } catch { }
    }
  const locationDir = isPlainRecord(ctx.location) && typeof ctx.location["directory"] === "string" && ctx.location["directory"].trim() !== ""
    ? ctx.location["directory"]
    : undefined
  const legacyDisabled =
    locationDir !== undefined &&
    (await checkLegacyDisable(locationDir, osEnv, bridgeJournal).catch((error: unknown) => {
      bridgeJournal?.({
        event: "legacy-disable-check-failed",
        message: redactDiagnosticText(boundedJournalMessage(error), redactOpts),
      })
      return false
    }))
  if (legacyDisabled) {
    return async () => {}
  }

  const admission = admitServerHost(ctx)
  if (admission.kind === "refused") throw new HostCompatibilityError(admission.diagnostic)

  const profiles = RUNTIME_PROFILES
  const canonicalAdapters = new Set<string>(CANONICAL_HARNESS_ADAPTERS.map((adapter) => adapter.id))
  const activeProfiles = profiles.filter((profile) => canonicalAdapters.has(profile.id))
  const setupOptions = parseSetupOptions(isPlainRecord(ctx.options) ? ctx.options : undefined)
  const migrationTracker = createMigrationSummaryTracker(bridgeJournal)
  await runPluginIdMigration(osEnv, migrationTracker.journal, ALL_MANAGED_MIGRATION_ROOTS).catch((error: unknown) => {
    migrationTracker.recordFailure()
    bridgeJournal?.({
      event: "plugin-id-migration-failed",
      message: redactDiagnosticText(boundedJournalMessage(error), redactOpts),
    })
  })
  const storage = {
    get: (key: string) => ctx.storage.get(key),
    set: async (key: string, value: unknown) => ctx.storage.set(key, toStorageValue(value)),
    lockScope: PLUGIN_ID,
  }
  const activeScope = { kind: "project", directory: ctx.location.directory } as const
  const activeWorkspaceId = normalizeWorkspaceIdentity(ctx.location.directory, osEnv.platform)
  const declarativeFor = (harnessId: string, scope?: ProviderScope): DeclarativeProviderOverride => {
    if (scope !== undefined && (scope.kind !== "project" || normalizeWorkspaceIdentity(scope.directory, osEnv.platform) !== activeWorkspaceId)) {
      return {}
    }
    const profile = activeProfiles.find((entry) => entry.id === harnessId)
    const bin = resolveOptionsBin(setupOptions, harnessId, profile?.options.bin)
    const bridge = setupOptions.harnesses !== undefined && Object.hasOwn(setupOptions.harnesses, harnessId)
      ? setupOptions.harnesses[harnessId]?.bridge
      : undefined
    const runtimeVariant = resolveOptionsRuntimeVariant(setupOptions, harnessId)
    return {
      ...(bin === undefined ? {} : { binaryPath: bin }),
      ...(bridge === undefined ? {} : { bridgeMode: bridge }),
      ...(runtimeVariant === undefined ? {} : { runtimeVariant }),
    }
  }
  const settingsStore = createProviderSettingsStore({
    storage,
    osEnv,
    activeProjectDirectory: ctx.location.directory,
    knownHarnessIds: activeProfiles.map((profile) => profile.id),
    declarativeFor,
  })
  await settingsStore.refreshCache(ctx.location.directory).catch((error: unknown) => {
    bridgeJournal?.({ event: "settings-cache-refresh-failed", message: boundedJournalMessage(error) })
  })
  const liveEnabled = new Map<string, boolean>()
  const liveBridgeModes = new Map<string, ResolvedBridgeMode>()
  const liveRuntimeVariants = new Map<string, HarnessRuntimeVariant>()
  const syncLiveOverrides = async (harnessId: string): Promise<void> => {
    const override = await settingsStore.getEffectiveOverride(activeScope, harnessId).catch((error: unknown) => {
      bridgeJournal?.({ event: "settings-override-read-failed", harness: harnessId, message: boundedJournalMessage(error) })
      return undefined
    })
    liveEnabled.set(harnessId, override?.enabled ?? true)
    if (override?.bridgeMode !== undefined) liveBridgeModes.set(harnessId, override.bridgeMode)
    else liveBridgeModes.delete(harnessId)
    if (override?.runtimeVariant !== undefined) liveRuntimeVariants.set(harnessId, override.runtimeVariant)
    else liveRuntimeVariants.delete(harnessId)
  }
  await Promise.all(activeProfiles.map((profile) => syncLiveOverrides(profile.id)))
  const collidedProfiles = new Set<string>()
  const collidedOwners = new Map<string, string>()
  const stewardProviders = new Set<string>()
  const recordProviderCollision = (profile: HarnessProfile, owner: string, err: Error): void => {
    if (collidedProfiles.has(profile.id)) return
    collidedProfiles.add(profile.id)
    collidedOwners.set(profile.id, owner)
    stewardProviders.delete(profile.provider)
    const verdict = classifyDiagnosticFault({
      kind: "provider-collision",
      harness: profile.id,
      provider: profile.provider,
      owner,
      opencodeVersion: admission.version,
      arch: osEnv.arch,
      isWsl: isWslEnvironment(osEnv),
      harnessLabels: HARNESS_DIAGNOSTIC_LABELS,
      ...redactOpts,
    })
    const safeMessage = redactDiagnosticText(err.message, redactOpts).slice(0, 300)
    console.warn(
      `[${PLUGIN_ID}] ${safeMessage} — skipping Harness "${profile.id}" only; remaining Harnesses stay active. Report conflict: ${verdict.issueUrl}`,
    )
    bridgeJournal?.({
      event: "provider-collision",
      severity: verdict.severity,
      kind: verdict.kind,
      harness: profile.id,
      provider: profile.provider,
      ...(verdict.owner === undefined ? {} : { owner: verdict.owner }),
      summary: verdict.summary,
      nextStep: verdict.nextStep,
      issueUrl: verdict.issueUrl,
      message: safeMessage,
    })
  }
  let firstCollisionError: Error | undefined
  for (const profile of activeProfiles) {
    const existing = typeof ctx.provider?.get === "function"
      ? await ctx.provider.get({ providerID: profile.provider }).then((response) => response?.data, () => undefined)
      : undefined
    if (existing !== undefined && !stewardOwnsProvider(profile, existing)) {
      const owner = String(existing.package ?? "")
      const err = providerCollisionError(PLUGIN_ID, profile, owner)
      firstCollisionError ??= err
      recordProviderCollision(profile, owner, err)
    }
  }
  const candidateProfiles = activeProfiles.filter((profile) => !collidedProfiles.has(profile.id))
  if (activeProfiles.length > 0 && candidateProfiles.length === 0 && firstCollisionError !== undefined) {
    throw firstCollisionError
  }
  for (const profile of candidateProfiles) stewardProviders.add(profile.provider)
  const resolveLiveEnabled = (harnessId: string): boolean => !collidedProfiles.has(harnessId) && (liveEnabled.get(harnessId) ?? true)
  const resolveLiveBridge = (harnessId: string): ResolvedBridgeMode =>
    liveBridgeModes.get(harnessId) ?? resolveOptionsBridgeMode(setupOptions, harnessId)
  const resolveLiveRuntimeVariant = (harnessId: string): HarnessRuntimeVariant | undefined =>
    liveRuntimeVariants.get(harnessId) ?? resolveOptionsRuntimeVariant(setupOptions, harnessId)
  const trackedSettingsStore: ProviderSettingsStore = {
    ...settingsStore,
    setEnabled: async (scope, harnessId, enabled) => {
      const result = await settingsStore.setEnabled(scope, harnessId, enabled)
      await syncLiveOverrides(harnessId)
      return result
    },
    setBinaryPath: async (scope, harnessId, binaryPath) => {
      const result = await settingsStore.setBinaryPath(scope, harnessId, binaryPath)
      await syncLiveOverrides(harnessId)
      return result
    },
    setBridgeMode: async (scope, harnessId, bridgeMode) => {
      const result = await settingsStore.setBridgeMode(scope, harnessId, bridgeMode)
      await syncLiveOverrides(harnessId)
      return result
    },
    setRuntimeVariant: async (scope, harnessId, runtimeVariant) => {
      const result = await settingsStore.setRuntimeVariant(scope, harnessId, runtimeVariant)
      await syncLiveOverrides(harnessId)
      return result
    },
  }
  const acpBinary: Record<string, AcpBinaryProvenance> = {}
  const granularDenyStore = createGranularDenyKvStore(storage, {
    platform: osEnv.platform,
    policy: resolveOptionsGranularDenyPolicy(setupOptions),
  })
  const listHostMcpServers = (): Promise<readonly string[] | undefined> => {
    const mcpDomain = Reflect.get(ctx, "mcp")
    const listFn = isPlainRecord(mcpDomain) ? Reflect.get(mcpDomain, "list") : undefined
    if (typeof listFn !== "function") return Promise.resolve(undefined)
    return Promise.resolve(Reflect.apply(listFn, mcpDomain, [{ location: { directory: ctx.location.directory } }]))
      .then((res: unknown) => {
        const rec = asPlainRecord(res)
        const rows = Array.isArray(rec?.data) ? rec.data : Array.isArray(res) ? res : undefined
        if (rows === undefined) return undefined
        return rows.flatMap((row) => {
          const rowRec = asPlainRecord(row)
          const name = typeof rowRec?.name === "string" && rowRec.name.trim() !== "" ? rowRec.name.trim() : undefined
          return name === undefined ? [] : [name]
        })
      })
      .catch(() => undefined)
  }
  const effectiveBinaryFor = (harnessId: string): string | undefined => {
    const cached = settingsStore.cachedBinaryPath(harnessId)
    if (typeof cached === "string" && cached !== "") return cached
    const profile = candidateProfiles.find((entry) => entry.id === harnessId)
    const detected = acpBinary[harnessId]?.path
    if (typeof detected === "string" && detected !== "") return detected
    if (cached === null) return undefined
    return resolveOptionsBin(setupOptions, harnessId, profile?.options.bin) ?? profile?.launch.defaultCommand
  }
  const baseLaunchFor = (profile: HarnessProfile, explicitBin?: string | null): ConfiguredLaunch => {
    const settingsBin = explicitBin !== undefined ? explicitBin : settingsStore.cachedBinaryPath(profile.id)
    const bin = typeof settingsBin === "string" && settingsBin !== ""
      ? settingsBin
      : settingsBin === null ? undefined : resolveOptionsBin(setupOptions, profile.id, profile.options.bin)
    const runtimeVariant = resolveLiveRuntimeVariant(profile.id)
    return {
      ...(bin === undefined ? {} : { optionBin: bin }),
      ...(runtimeVariant === undefined ? {} : { runtimeVariant }),
    }
  }
  const accountLaunchCache = createAccountLaunchCache({
    profiles: candidateProfiles,
    osEnv,
    settingsStore,
    accountsRootFor: (harnessId) => oauthController.accountsRootFor(harnessId),
    baseLaunchFor,
    effectiveBinaryFor,
    resolvedConnectEnv: (harnessId, accountId) =>
      collidedProfiles.has(harnessId) ? undefined : integrationBridge?.resolvedAccountEnv(harnessId, accountId),
  })
  const configuredLaunchFor = accountLaunchCache.configuredLaunchFor
  const accountIsolatesEnv = accountLaunchCache.accountIsolatesEnv
  const extraEnvFor = accountLaunchCache.extraEnvFor

  for (const warning of setupOptions.warnings) {
    console.warn(`[hmoc-steward-acp] ${warning}`)
    bridgeJournal?.({ event: "setup-option-warning", warning })
  }

  void sharedProcessOwnership().reconcileOwnedProcesses()

  const registrations: { dispose(): Promise<void> }[] = []
  const dispatchCells = new Set<ProviderDispatchCell>()
  const generation = {}
  abort.registrations = registrations
  abort.cells = dispatchCells
  abort.token = generation

  const providerRegistrations = createProviderRegistrations()
  const liveAuthEpoch: Record<string, number> = {}
  const signIn: Record<string, "signed-in" | "signed-out"> = {}
  const startupCatalog: Record<string, CatalogEvidence> = {}

  const prepareEngineFactories = new Map<string, ReturnType<typeof prepareProfileEngine>>()
  const preparedEngineFor = (profile: HarnessProfile): ReturnType<typeof prepareProfileEngine> => {
    let prepare = prepareEngineFactories.get(profile.id)
    if (prepare === undefined) {
      prepare = prepareProfileEngine(
        profile,
        (accountId) => configuredLaunchFor(profile, undefined, accountId),
        launchEnv,
        (accountId) => extraEnvFor(profile.id, accountId),
        (accountId) => accountIsolatesEnv(profile.id, accountId),
      )
      prepareEngineFactories.set(profile.id, prepare)
    }
    return prepare
  }
  const discoveryScheduler = createPostAuthDiscoveryScheduler({
    pluginId: PLUGIN_ID,
    cwd: ctx.location.directory,
    launchEnv,
    profiles: candidateProfiles,
    storage,
    authStorage: storage,
    providerRegistrations,
    liveAuthEpoch,
    signIn,
    startupCatalog,
    acpBinary,
    readActiveAccountId: (harnessId) => accountLaunchCache.activeAccountId(harnessId),
    syncAccountLaunchCache: accountLaunchCache.syncFromAuthState,
    refreshAcpBinary: (profile) => resolveAcpBinary(profile.launch, baseLaunchFor(profile), ctx.location.directory, launchEnv),
    resolveLiveEnabled,
    preparedEngineFor,
    onAccountAuthStatus: async (harnessId, accountId, status) => {
      if (collidedProfiles.has(harnessId)) return
      await integrationBridge?.reportAccountAuthStatus(harnessId, accountId, status)
    },
    ...(bridgeJournal === undefined ? {} : { bridgeJournal }),
  })
  registrations.push({ dispose: () => discoveryScheduler.dispose() })
  const advanceAuthEpoch = discoveryScheduler.advanceAuthEpoch

  let integrationBridge: NativeIntegrationBridge | undefined
  let notifyProviderRpcChanged:
    | ((scope: { readonly kind: "global" }, reason: "auth", harnessId?: string) => Promise<void>)
    | undefined

  const oauthController = createOAuthIntegrationController({
    profiles: candidateProfiles,
    storage,
    settingsStore,
    cwd: ctx.location.directory,
    resolveBinary: (harnessId) => acpBinary[harnessId]?.path ?? null,
    syncLaunchCache: accountLaunchCache.syncFromAuthState,
    onAuthChanged: advanceAuthEpoch,
    onAccountSwitched: async (harnessId, accountId) => {
      if (collidedProfiles.has(harnessId)) return
      await integrationBridge?.mirrorSwitchAccount(harnessId, accountId)
    },
    baseEnv: launchEnv,
    ...(bridgeJournal === undefined ? {} : { bridgeJournal }),
  })
  registrations.push({ dispose: () => oauthController.dispose() })

  for (const profile of candidateProfiles) {
    const recorded = await readAuthState(storage, profile.id).catch((error: unknown) => {
      bridgeJournal?.({ event: "auth-state-read-failed", harness: profile.id, message: boundedJournalMessage(error) })
      return undefined
    })
    if (recorded !== undefined) {
      liveAuthEpoch[profile.id] = recorded.authEpoch
      if (profile.pluginSignIn) signIn[profile.id] = recorded.state
      await accountLaunchCache.syncFromAuthState(profile.id, recorded)
    }
    acpBinary[profile.id] = resolveAcpBinary(profile.launch, baseLaunchFor(profile), ctx.location.directory, launchEnv)
    const evidence = parseCatalogEvidence(await storage.get(catalogEvidenceKey(profile.id)).catch((error: unknown) => {
      bridgeJournal?.({ event: "catalog-evidence-read-failed", harness: profile.id, message: boundedJournalMessage(error) })
      return undefined
    }))
    if (evidence !== undefined) startupCatalog[profile.id] = evidence
  }

  const activeIntegrationBridge = await createNativeIntegrationBridge({
    profiles: candidateProfiles,
    isExcluded: (harnessId) => collidedProfiles.has(harnessId),
    integration: ctx.integration,
    credential: ctx.credential,
    storage,
    settingsStore,
    oauth: oauthController,
    resolveBinary: (harnessId) => acpBinary[harnessId]?.path ?? null,
    knownAuthEpoch: (harnessId) => liveAuthEpoch[harnessId] ?? 0,
    syncLaunchCache: accountLaunchCache.syncFromAuthState,
    onReconciled: async (harnessId, authEpoch, authChanged) => {
      if (collidedProfiles.has(harnessId)) return
      if (authChanged) {
        await advanceAuthEpoch(harnessId, authEpoch)
      } else {
        await discoveryScheduler.syncAccountMetadata(harnessId)
      }
      const authDoc = await readAuthState(storage, harnessId).catch(() => undefined)
      if (authDoc !== undefined) {
        await granularDenyStore.pruneRemovedAccounts(harnessId, (authDoc.accounts ?? []).map((entry) => entry.accountId)).catch(() => {})
      }
      await notifyProviderRpcChanged?.({ kind: "global" }, "auth", harnessId)
    },
    osEnv,
    ...(bridgeJournal === undefined ? {} : { bridgeJournal }),
  })
  integrationBridge = activeIntegrationBridge
  registrations.push({ dispose: () => activeIntegrationBridge.dispose() })

  const locationKey = dispatchLocationKey(ctx.location)
  const executionTracker = createStewardExecutionTracker(stewardProviders, locationDir !== undefined ? stewardExecutionTrackerFor(locationKey) : undefined)
  const inboxSteerState = locationDir !== undefined ? inboxSteerStateFor(locationKey) : createInboxSteerState()
  const startupEvents = createStartupEventPump<PluginHostEvent>({
    subscribe: (input) => ctx.event.subscribe(input),
    stewardProviders,
    replayCredentialEvent: async (event) => {
      if (event.data === undefined && event.type === "credential.switched") {
        for (const profile of candidateProfiles) {
          if (collidedProfiles.has(profile.id)) continue
          await activeIntegrationBridge.reconcileHarness(profile.id, true).catch((error: unknown) => {
            bridgeJournal?.({ event: "deferred-credential-failed", integrationID: profile.provider, message: boundedJournalMessage(error) })
          })
        }
        return
      }
      await activeIntegrationBridge.handleEvent(event)
    },
    onDeferredError: (integrationID, error) => {
      bridgeJournal?.({ event: "deferred-credential-failed", integrationID, message: boundedJournalMessage(error) })
    },
    onPumpError: (error) => {
      bridgeJournal?.({ event: "event-pump-failed", message: boundedJournalMessage(error) })
    },
  })
  abort.stopEventPump = startupEvents.stop

  await activeIntegrationBridge.reconcileAll().catch((error: unknown) => {
    bridgeJournal?.({ event: "integration-reconcile-failed", message: boundedJournalMessage(error) })
  })

  const startupDiscoveryEpochs = await discoveryScheduler.runStartupDiscovery()

  const sessionValue: unknown = ctx.session
  const sessionForm = isPlainRecord(sessionValue) ? sessionValue["form"] : undefined
  const hostCapabilities = admitOpenCodeHost({
    permission: ctx.permission,
    location: ctx.location,
    ...(isSessionFormDomain(sessionForm)
      ? {
          session: {
            get form() {
              const current = isPlainRecord(sessionValue) ? sessionValue["form"] : undefined
              return isSessionFormDomain(current) ? current : undefined
            },
          },
        }
      : {}),
  })
  if (hostCapabilities.kind === "refused") {
    throw new HostCompatibilityError({
      feature: "delegation",
      version: admission.version,
      missingContract: hostCapabilities.missingContract,
      remedy: `Update OpenCode to a release that provides ${hostCapabilities.missingContract}.`,
    })
  }
  const permissionBridge = hostCapabilities.permissionBridge
  const foreignPermissionMediator = hostCapabilities.foreignPermissionMediator
  const formBridge = hostCapabilities.formBridge
  if (formBridge?.dispose !== undefined) {
    registrations.push({ dispose: async () => { formBridge.dispose?.() } })
  }
  const workspaceGuard = hostCapabilities.workspaceGuard
  const selectionEventObservers: Array<(event: unknown) => void> = []
  const promptTargets: ChildSteerPromptTarget[] = []
  const forkParents = new Map<string, string>()
  const ownershipRegistry = sessionOwnershipRegistryFor(locationKey)
  const subagentPort = createOpenCodeSubagentPort(ctx, { ownershipRegistry })
  let gapEventsOwnedByCell = false
  const mountedEvents = createMountedEventHandler({
    sessionApi: ctx.session,
    stewardProviders,
    ownershipRegistry,
    executionTracker,
    inboxSteerState,
    dispatchCells,
    promptTargets,
    selectionEventObservers,
    forkParents,
    permissionBridge,
    activeIntegrationBridge,
    ...(formBridge === undefined ? {} : { formBridge }),
    ...(bridgeJournal === undefined ? {} : { bridgeJournal }),
  })
  const cellDeps: DispatchCellDeps = {
    locationKey,
    resolveEndpoint: async () => {
      const resolved = await hostCapabilities.resolveEndpoint()
      return resolved.kind === "available" ? resolved.endpoint : undefined
    },
    permissionBridge,
    onLifecycleEvent: (event) => {
      const parsed = parseDurableSeq(event)
      if (parsed.kind === "invalid") return
      const rec = asPlainRecord(event)
      const type = typeof rec?.["type"] === "string" ? rec["type"] : ""
      if (!gapEventsOwnedByCell && parsed.kind === "absent" && !type.startsWith("session.execution.")) return
      void mountedEvents.handleEvent(event).catch((error: unknown) => {
        bridgeJournal?.({ event: "cell-lifecycle-event-failed", message: boundedJournalMessage(error) })
      })
    },
    ...(bridgeJournal === undefined ? {} : { journal: bridgeJournal }),
  }

  const mountedProfiles: HarnessProfile[] = []
  const mountProfile = async (profile: HarnessProfile): Promise<void> => {
    if (acpBinary[profile.id] === undefined) {
      acpBinary[profile.id] = resolveAcpBinary(profile.launch, baseLaunchFor(profile), ctx.location.directory, launchEnv)
    }
    const cell = dispatchCellFor(profile.provider, profile.sentinelModel, ctx.location)
    const prepareEngine = preparedEngineFor(profile)
    const spawnEngine: Parameters<typeof registerHarnessDelegation>[0]["spawnEngine"] = async (input) =>
      prepareEngine(input).spawn()
    const openSession = canonicalSessionOpenerFor(profile.id, prepareEngine)
    const detachedChildWatcher = detachedChildWatcherFor(profile.id, {
      accountDirFor: (accountId) => accountLaunchCache.accountDirFor(profile.id, accountId),
      extraArgsFor: (accountId) => configuredLaunchFor(profile, undefined, accountId).extraArgs,
    })
    const qualificationVerifier = qualificationVerifierFor(profile.id)
    const bundleMount = bundleFor(profile.id)?.authMount
    const enforcementRevision = ENFORCEMENT_REVISION_DIGEST
    const registration = await registerHarnessDelegation({
      ctx,
      pluginId: PLUGIN_ID,
      profile,
      crossOsEnv: osEnv,
      spawnEngine,
      prepareEngine,
      ...(openSession === undefined ? {} : { openSession }),
      ...(qualificationVerifier === undefined ? {} : { qualificationVerifier }),
      qualificationEnv: {
        publisher: PACKAGE_NAME,
        hostVersion: admission.version ?? "unknown",
        enforcementRevision,
        accountScope: (accountId) => accountId ?? "default",
        authContext: ({ accountId, resolvedBin, platform }) => ({
          variant: bundleMount?.classifyBinaryVariant(resolvedBin, platform) ?? "default",
          storedVariant: null,
          mountIdentity: accountId === undefined ? null : (accountLaunchCache.accountDirFor(profile.id, accountId) ?? null),
          mountArgs: configuredLaunchFor(profile, undefined, accountId).extraArgs ?? [],
        }),
      },
      ...(detachedChildWatcher === undefined ? {} : { detachedChildWatcher }),
      permissionBridge,
      granularDenyStore,
      listHostMcpServers,
      ...(formBridge === undefined ? {} : { formBridge }),
      workspaceGuard,
      ...(bridgeJournal === undefined ? {} : { bridgeJournal, selectionJournal: bridgeJournal }),
      subagentPort,
      registerSelectionObserver: subagentPort.registerSelectionObserver,
      ownershipRegistry,
      consumePendingSteer: executionTracker.consumePendingSteer,
      bridge: resolveLiveBridge(profile.id),
      resolveBridge: () => resolveLiveBridge(profile.id),
      resolveEnabled: () => resolveLiveEnabled(profile.id),
      bridgeCatalog: bridgeCatalogPort(ctx, undefined, mountedProfiles, undefined, ALL_PROTECTED_ANCHORS),
      cell,
      cellToken: generation,
      cellDeps,
      authEpochSink: advanceAuthEpoch,
      onAccountAuthStatus: async (harnessId, accountId, status) => {
        if (collidedProfiles.has(harnessId)) return
        await activeIntegrationBridge.reportAccountAuthStatus(harnessId, accountId, status)
      },
      registerPromptHook: false,
      registerForkHook: false,
      registerSubagentHook: false,
      forkParents,
      catalog: {
        ...(startupCatalog[profile.id] === undefined ? {} : { seed: startupCatalog[profile.id] }),
        scope: () => ({
          harness: profile.id,
          acpBinary: acpBinary[profile.id]!,
          authEpoch: liveAuthEpoch[profile.id] ?? 0,
          accountId: accountLaunchCache.activeAccountId(profile.id) ?? "default",
          cwd: ctx.location.directory,
        }),
      },
    })
    dispatchCells.add(cell)
    providerRegistrations.add(registration, cell)
    promptTargets.push({ profile, cell, driver: registration.driver })
    selectionEventObservers.push(registration.observeSelectionEvent)
    registration.driver.onAuthEpochAdvance?.(cell.forwardAuthEpoch)
    registrations.push(...registration.disposables)
  }

  for (const profile of candidateProfiles) {
    try {
      await mountProfile(profile)
      mountedProfiles.push(profile)
      await discoveryScheduler.catchUpAfterMount(profile, startupDiscoveryEpochs[profile.id])
    } catch (error) {
      if (error instanceof ProviderCollisionError) {
        firstCollisionError ??= error
        recordProviderCollision(profile, error.owner, error)
        if (typeof ctx.integration?.reload === "function") {
          await ctx.integration.reload().catch((reloadError: unknown) => {
            bridgeJournal?.({
              event: "integration-reload-failed",
              harness: profile.id,
              message: redactDiagnosticText(reloadError instanceof Error ? reloadError.message : String(reloadError), redactOpts).slice(0, 240),
            })
          })
        }
        continue
      }
      throw error
    }
  }
  if (activeProfiles.length > 0 && mountedProfiles.length === 0 && firstCollisionError !== undefined) {
    throw firstCollisionError
  }
  await emitBridgeShadowingDiagnostics({
    ctx,
    pluginId: PLUGIN_ID,
    profiles: mountedProfiles,
    resolveBridge: resolveLiveBridge,
    bridgeJournal,
  })

  try {
    registrations.push(
      await ctx.session.hook("fork", (event) => {
        if (typeof event?.sessionID === "string" && event.sessionID.length > 0) {
          forkParents.delete(event.sessionID)
        }
      }),
    )
  } catch (error) {
    if (!isUnsupportedOptionalHookError(error)) throw error
    const detail = redactDiagnosticText(error instanceof Error ? error.message : String(error), redactOpts).slice(0, 240)
    const verdict = classifyDiagnosticFault({
      kind: "optional-hook-absent",
      detail: `session.hook("fork"): ${detail}`,
      harnessLabels: HARNESS_DIAGNOSTIC_LABELS,
      ...redactOpts,
    })
    console.warn(`[${PLUGIN_ID}] optional session.hook("fork") unavailable — continuing without fork hook (${verdict.summary})`)
    bridgeJournal?.({
      event: "optional-hook-absent",
      hook: "session.fork",
      severity: verdict.severity,
      summary: verdict.summary,
      nextStep: verdict.nextStep,
      message: detail,
    })
  }
  const guardBuiltinSelection = nativeBuiltinSelectionGuard(activeProfiles)
  registrations.push(await ctx.tool.hook("execute.before", (event) => {
    guardBuiltinSelection(event)
    for (const [, { registration }] of providerRegistrations.entries()) registration.assertSubagentAllowed?.(event)
    for (const [, { registration }] of providerRegistrations.entries()) registration.observeSubagentBefore(event)
  }))
  // permission.hook is a required admission contract (see host-compatibility):
  // without the evaluate rewrite, forced asks silently degrade to host rules.
  // Registration failure therefore refuses setup instead of disarming.
  try {
    registrations.push(
      await ctx.permission.hook("evaluate", (event) => {
        foreignPermissionMediator.evaluate(event)
        permissionBridge.observeEvaluate(event)
        for (const cell of dispatchCells) cell.deliverEvaluate(event)
      }),
    )
    for (const cell of dispatchCells) cell.armEvaluateWitness(generation)
  } catch (error) {
    throw new HostCompatibilityError({
      feature: "delegation",
      version: admission.version,
      missingContract: "permission.hook",
      remedy: `Update OpenCode to a release that provides a working permission.hook (evaluate registration failed: ${boundedJournalMessage(error)}).`,
    })
  }
  registrations.push(...await registerContextReplay(ctx))
  const providerRpc = await registerStewardProviderRpc({
    rpc: ctx.rpc,
    hostLabel: ctx.app.name,
    cwd: ctx.location.directory,
    profiles: mountedProfiles,
    settingsStore: trackedSettingsStore,
    oauth: oauthController,
    storage,
    acpBinary,
    resolveBinaryFor: (profile, explicitBin) =>
      resolveAcpBinary(profile.launch, baseLaunchFor(profile, explicitBin), ctx.location.directory, launchEnv),
    resolveDetectedFor: (profile, runtimeVariant) => resolveDetectedBinaryPath(
      profile.launch,
      ctx.location.directory,
      launchEnv,
      undefined,
      runtimeVariant ?? defaultRuntimeVariantFor(profile.id),
    ),
    resolveBridgeFor: (_profile, override) => override ?? true,
    resolveRuntimeVariantFor: (profile, override) => override ?? defaultRuntimeVariantFor(profile.id),
    resolveAuthEpoch: (harnessId) => liveAuthEpoch[harnessId] ?? 0,
    onCatalogInvalidate: async (harnessId, reason) => {
      const registered = providerRegistrations.byHarness(harnessId)
      if (reason === "environment") {
        delete startupCatalog[harnessId]
        await registered?.registration.driver.refreshEnvironment?.()
      }
      await registered?.registration.invalidateCatalog(reason)
    },
    onProviderReload: async () => {
      if (typeof ctx.provider?.reload === "function") await ctx.provider.reload()
    },
    osEnv,
    launchEnv,
    granularDenyStore,
    updatePort: createProductionUpdatePort({
      acpBinary,
      profiles: mountedProfiles,
      settingsStore: trackedSettingsStore,
      resolveBinaryFor: (profile, explicitBin) =>
        resolveAcpBinary(profile.launch, baseLaunchFor(profile, explicitBin), ctx.location.directory, launchEnv),
      osEnv,
      launchEnv,
    }),
  })
  notifyProviderRpcChanged = providerRpc.notifyChanged
  registrations.push(providerRpc)
  registrations.push(
    ...await registerOnboardingSurfaces(ctx, {
      hostVersion: admission.version,
      cwd: ctx.location.directory,
      activeScope,
      osEnv,
      profiles: activeProfiles,
      settingsStore: trackedSettingsStore,
      storage,
      acpBinary,
      collidedOwners,
      migrationSummary: migrationTracker.summary(),
      resolveAuthEpoch: (harnessId) => liveAuthEpoch[harnessId] ?? 0,
      ...(bridgeJournal === undefined ? {} : { bridgeJournal }),
    }),
  )

  await mountedEvents.reconcileCarriedOverExecutions()
  await startupEvents.mountAndDrain(mountedEvents.handleEvent)
  registrations.push(
    await ctx.session.hook("prompt", async (event) => {
      try {
        await handleChildSteerPrompt(ctx, event, promptTargets, ownershipRegistry, executionTracker.isRunning)
        if (mountedEvents.hasActiveStewardOwnership(event.sessionID) || executionTracker.isRunning(event.sessionID)) return
        const row = await safeReadSession(ctx.session, event.sessionID)
        mountedEvents.evictIfNativeUnowned(event.sessionID, row)
        executionTracker.noteKnownProvider(event.sessionID, providerIDOfRow(row))
      } catch (error) {
        bridgeJournal?.({ event: "prompt-hook-failed", session: event.sessionID, message: redactDiagnosticText(boundedJournalMessage(error), redactOpts) })
      }
    }),
  )

  return async () => {
    discoveryScheduler.abort(new Error("plugin disposed"))
    await permissionBridge.reconcile().catch(() => {})
    for (const cell of dispatchCells) {
      if (!cell.language.isIdle() || permissionBridge.hasPending()) {
        await cell.ensureWorkEvents("observer").catch(async () => {
          cell.language.dropPermissionReplies()
          await cell.reconcilePermissions().catch(() => {})
          await permissionBridge.reconcile().catch(() => {})
        })
      }
    }
    formBridge?.dispose?.()
    gapEventsOwnedByCell = true
    await startupEvents.stop()
    if (dispatchCells.size === 0) {
      permissionBridge.disarmEvaluateWitness?.()
    } else {
      for (const cell of dispatchCells) cell.disarmEvaluateWitness(generation)
    }
    for (const registration of registrations.reverse()) {
      await registration.dispose().catch(() => {})
    }
    for (const cell of dispatchCells) await cell.retire(generation).catch(() => {})
  }
}
