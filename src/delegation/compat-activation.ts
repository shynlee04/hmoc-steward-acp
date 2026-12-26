import { readdir, readFile } from "node:fs/promises"
import { normalizeWorkspaceIdentity } from "../core/catalog-evidence"
import {
  envVar,
  isHostPlatformFs,
  pathFor,
  resolveOsDirs,
  type CrossOsEnv,
} from "../cross-os-platform"
import type { HarnessProfile } from "../harness-profile-types"
import { isCompatibilityProfile } from "../harnesses/registry"
import { readAuthState } from "../opencode/harness-auth-state"
import type {
  ProviderSettingsDocument,
  ProviderSettingsReadResult,
  ProviderSettingsStore,
} from "../opencode/provider-settings-store"
import { PLUGIN_ID } from "../process-ownership"
import { resolveOptionsBin, type ParsedSetupOptions } from "../project-options"
import { asPlainRecord, isPlainRecord } from "../protocol/plain-record"
import type { ProviderConfigSource, ProviderScope } from "../protocol/provider-rpc"

export type CompatActivationSignal =
  | "options-override"
  | "launch-env"
  | "settings-kv"
  | "auth-state"
  | "integration-connection"
  | "account-artifacts"
  | "agent-reference"

export type CompatActivationDecision =
  | { readonly kind: "tier-1" }
  | {
      readonly kind: "active"
      readonly reason: "explicit-opt-in" | "legacy-signal"
      readonly source?: ProviderConfigSource
      readonly signal?: CompatActivationSignal
      readonly globalActive: boolean
      readonly globalLegacyActive?: boolean
    }
  | {
      readonly kind: "inactive"
      readonly reason: "explicit-opt-out" | "default-off" | "unreadable-settings"
      readonly source?: ProviderConfigSource
      readonly globalLegacyActive?: boolean
    }

export interface EvaluateCompatActivationsDeps {
  readonly profiles: readonly HarnessProfile[]
  readonly setupOptions: ParsedSetupOptions
  readonly settingsStore: ProviderSettingsStore
  readonly activeScope: Extract<ProviderScope, { readonly kind: "project" }>
  readonly storage: { readonly get: (key: string) => Promise<unknown> }
  readonly activeConnection?: (integrationID: string) => Promise<unknown>
  readonly listAgents?: () => Promise<readonly unknown[]>
  readonly osEnv: CrossOsEnv
  readonly launchEnv: NodeJS.ProcessEnv
}

const hasOptionsIntent = (options: ParsedSetupOptions, profile: HarnessProfile): boolean => {
  if (resolveOptionsBin(options, profile.id, profile.options.bin) !== undefined) return true
  const overlay =
    options.harnesses !== undefined && Object.hasOwn(options.harnesses, profile.id)
      ? options.harnesses[profile.id]
      : undefined
  return overlay?.bridge !== undefined
}

const hasLaunchEnvIntent = (
  profile: HarnessProfile,
  launchEnv: NodeJS.ProcessEnv,
  platform: string,
): boolean => {
  const keys = [profile.launch.envOverride, ...(profile.launch.envOverrideAliases ?? [])]
  for (const key of keys) {
    const val = envVar(launchEnv, key, platform)
    if (typeof val === "string" && val.trim() !== "") return true
  }
  return false
}

const hasPositiveKvIntent = (doc: ProviderSettingsDocument | undefined, harnessId: string): boolean => {
  if (doc === undefined) return false
  const rec = Object.hasOwn(doc.overrides, harnessId) ? doc.overrides[harnessId] : undefined
  if (rec !== undefined) {
    if (rec.enabled === false) return false
    // Raw `rec.enabled === true` is handled exclusively via resolved effective
    // overrides so a fingerprint-invalidated toggle can never resurrect here.
    if (typeof rec.binaryPath === "string" && rec.binaryPath.trim() !== "") return true
    if (rec.bridgeMode !== undefined) return true
  }
  return doc.env.some(
    (entry) =>
      entry.envScope.kind === "harness" &&
      entry.envScope.harnessId === harnessId &&
      entry.hasValue &&
      (entry.isSecret || typeof entry.value === "string"),
  )
}

const isSavedConnection = (conn: unknown): boolean => {
  const rec = asPlainRecord(conn)
  if (rec === undefined) return false
  if (rec["type"] === "credential") return true
  return typeof rec["id"] === "string" && rec["id"].trim() !== "" && rec["type"] !== "env"
}

const readSecretEntries = async (
  osEnv: CrossOsEnv,
): Promise<Readonly<Record<string, string>>> => {
  if (!isHostPlatformFs(osEnv.platform)) return {}
  const p = pathFor(osEnv.platform)
  const filePath = p.join(resolveOsDirs(osEnv).data, PLUGIN_ID, "provider-secrets.json")
  try {
    const raw: unknown = JSON.parse(await readFile(filePath, "utf8"))
    if (!isPlainRecord(raw) || raw["v"] !== 1 || !isPlainRecord(raw["entries"])) return {}
    const entries: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw["entries"])) {
      if (key !== "__proto__" && key !== "constructor" && key !== "prototype" && typeof value === "string" && value.length > 0) {
        entries[key] = value
      }
    }
    return entries
  } catch {
    return {}
  }
}

const hasAccountDirEntries = async (osEnv: CrossOsEnv, harnessId: string): Promise<boolean> => {
  if (!isHostPlatformFs(osEnv.platform)) return false
  const p = pathFor(osEnv.platform)
  const dir = p.join(resolveOsDirs(osEnv).data, PLUGIN_ID, "accounts", harnessId)
  try {
    const entries = await readdir(dir)
    return entries.some((name) => name !== ".DS_Store")
  } catch {
    return false
  }
}

const hasHarnessSecretKey = (
  entries: Readonly<Record<string, string>>,
  harnessId: string,
): boolean => {
  const accountPrefix = `account\0${harnessId}\0`
  const legacyPrefix = `account:${harnessId}:`
  const harnessSegment = `\0harness:${harnessId}\0`
  for (const key of Object.keys(entries)) {
    if (key.startsWith(accountPrefix) || key.startsWith(legacyPrefix) || key.includes(harnessSegment)) {
      return true
    }
  }
  return false
}

const agentReferencesProvider = (row: unknown, providerId: string): boolean => {
  const rec = asPlainRecord(row)
  if (rec === undefined) return false
  if (rec["providerID"] === providerId) return true
  const model = rec["model"]
  if (typeof model === "string") {
    return model === providerId || model.startsWith(`${providerId}/`)
  }
  const modelRec = asPlainRecord(model)
  return modelRec?.["providerID"] === providerId
}

export const evaluateCompatActivations = async (
  deps: EvaluateCompatActivationsDeps,
): Promise<ReadonlyMap<string, CompatActivationDecision>> => {
  const decisions = new Map<string, CompatActivationDecision>()
  let globalReadPromise: Promise<ProviderSettingsReadResult> | undefined
  let projectReadPromise: Promise<ProviderSettingsReadResult> | undefined
  let secretEntriesPromise: Promise<Readonly<Record<string, string>>> | undefined
  let agentRowsPromise: Promise<readonly unknown[]> | undefined

  const readGlobalResult = (): Promise<ProviderSettingsReadResult> =>
    (globalReadPromise ??= deps.settingsStore
      .readScopeResult({ kind: "global" })
      .catch((cause: unknown): ProviderSettingsReadResult => ({ kind: "unreadable", cause })))
  const readProjectResult = (): Promise<ProviderSettingsReadResult> =>
    (projectReadPromise ??= deps.settingsStore
      .readScopeResult(deps.activeScope)
      .catch((cause: unknown): ProviderSettingsReadResult => ({ kind: "unreadable", cause })))
  const loadSecrets = (): Promise<Readonly<Record<string, string>>> =>
    (secretEntriesPromise ??= readSecretEntries(deps.osEnv))
  const loadAgents = (): Promise<readonly unknown[]> =>
    (agentRowsPromise ??= deps.listAgents === undefined
      ? Promise.resolve([])
      : deps.listAgents().catch(() => []))

  const detectGlobalLegacySignal = async (
    profile: HarnessProfile,
    globalDoc: ProviderSettingsDocument,
  ): Promise<CompatActivationSignal | undefined> => {
    if (hasLaunchEnvIntent(profile, deps.launchEnv, deps.osEnv.platform)) return "launch-env"
    if (hasPositiveKvIntent(globalDoc, profile.id)) return "settings-kv"
    const authDoc = await readAuthState(deps.storage, profile.id).catch(() => undefined)
    if (
      authDoc !== undefined &&
      (authDoc.state === "signed-in" || (authDoc.accounts !== undefined && authDoc.accounts.length > 0))
    ) {
      return "auth-state"
    }
    if (deps.activeConnection !== undefined) {
      const activeConn = await deps.activeConnection(profile.provider).catch(() => undefined)
      if (isSavedConnection(activeConn)) return "integration-connection"
    }
    if ((await hasAccountDirEntries(deps.osEnv, profile.id)) || hasHarnessSecretKey(await loadSecrets(), profile.id)) {
      return "account-artifacts"
    }
    return undefined
  }

  for (const profile of deps.profiles) {
    if (!isCompatibilityProfile(profile)) {
      decisions.set(profile.id, { kind: "tier-1" })
      continue
    }
    const [globalRead, projectRead, detailResult] = await Promise.all([
      readGlobalResult(),
      readProjectResult(),
      deps.settingsStore
        .getEffectiveOverrideResult(deps.activeScope, profile.id)
        .catch((cause: unknown) => ({ kind: "unreadable" as const, scope: "project" as const, cause })),
    ])
    if (
      globalRead.kind === "unreadable" ||
      projectRead.kind === "unreadable" ||
      detailResult.kind === "unreadable"
    ) {
      decisions.set(profile.id, { kind: "inactive", reason: "unreadable-settings" })
      continue
    }
    const detail = detailResult.value
    if (detail.override.enabled === true) {
      const globalSignal =
        detail.sources.enabled === "project-kv" || detail.sources.enabled === "declarative"
          ? await detectGlobalLegacySignal(profile, globalRead.doc)
          : undefined
      decisions.set(profile.id, {
        kind: "active",
        reason: "explicit-opt-in",
        source: detail.sources.enabled,
        globalActive: detail.sources.enabled === "global-kv" || globalSignal !== undefined,
        ...(globalSignal === undefined ? {} : { globalLegacyActive: true }),
      })
      continue
    }
    if (detail.override.enabled === false) {
      const globalSignal =
        detail.sources.enabled === "project-kv" || detail.sources.enabled === "declarative"
          ? await detectGlobalLegacySignal(profile, globalRead.doc)
          : undefined
      decisions.set(profile.id, {
        kind: "inactive",
        reason: "explicit-opt-out",
        source: detail.sources.enabled,
        ...(globalSignal === undefined ? {} : { globalLegacyActive: true }),
      })
      continue
    }

    const globalSignal = await detectGlobalLegacySignal(profile, globalRead.doc)
    if (globalSignal !== undefined) {
      decisions.set(profile.id, {
        kind: "active",
        reason: "legacy-signal",
        signal: globalSignal,
        globalActive: true,
        globalLegacyActive: true,
      })
      continue
    }

    if (hasOptionsIntent(deps.setupOptions, profile)) {
      decisions.set(profile.id, {
        kind: "active",
        reason: "legacy-signal",
        signal: "options-override",
        globalActive: false,
      })
      continue
    }

    if (hasPositiveKvIntent(projectRead.doc, profile.id)) {
      decisions.set(profile.id, {
        kind: "active",
        reason: "legacy-signal",
        signal: "settings-kv",
        globalActive: false,
      })
      continue
    }

    const agentRows = await loadAgents()
    if (agentRows.some((row) => agentReferencesProvider(row, profile.provider))) {
      decisions.set(profile.id, {
        kind: "active",
        reason: "legacy-signal",
        signal: "agent-reference",
        globalActive: false,
      })
      continue
    }

    decisions.set(profile.id, { kind: "inactive", reason: "default-off" })
  }
  return decisions
}

export interface CompatRuntimeHooks {
  readonly profileFor: (harnessId: string) => HarnessProfile | undefined
  readonly isCollided?: (harnessId: string) => boolean
  readonly isMounted: (harnessId: string) => boolean
  readonly resolveLiveEnabled: (harnessId: string) => boolean
  readonly checkCollision: (profile: HarnessProfile) => Promise<void>
  readonly addStewardProvider: (providerId: string) => void
  readonly removeStewardProvider: (providerId: string) => void
  readonly addMountedProfile: (profile: HarnessProfile) => void
  readonly removeMountedProfile: (harnessId: string) => void
  readonly hydrateProfileBeforeMount: (profile: HarnessProfile) => Promise<void>
  readonly mountProfile: (profile: HarnessProfile) => Promise<{
    readonly armEvaluateWitness: () => void
    readonly rollback?: () => Promise<void>
  }>
  readonly cancelActiveWork?: (harnessId: string) => Promise<void> | void
  readonly setIntegrationExcluded: (harnessId: string, excluded: boolean) => void
  readonly reloadIntegration: () => Promise<void>
  readonly reconcileHarness: (harnessId: string) => Promise<void>
  readonly reloadAgents: () => Promise<void>
  readonly reloadProviders: () => Promise<void>
  readonly catchUpDiscovery: (profile: HarnessProfile) => Promise<void>
  readonly onMountError?: (profile: HarnessProfile, error: unknown) => Promise<void> | void
}

export interface CompatTransactionContext {
  readonly reconcile: (options?: { readonly isRollback?: boolean }) => Promise<{ readonly handled: boolean }>
}

export interface CompatLifecycleCoordinator {
  isInactive(harnessId: string): boolean
  defaultEnabledFor(profile: HarnessProfile, scope: ProviderScope): boolean
  bindRuntime(hooks: CompatRuntimeHooks): void
  runHarnessTransaction<T>(
    harnessId: string,
    op: (tx: CompatTransactionContext) => Promise<T>,
    options?: { readonly supersedesActiveMount?: boolean },
  ): Promise<T>
  reconcileCompatState(
    harnessId: string,
    options?: { readonly isRollback?: boolean },
  ): Promise<{ readonly handled: boolean }>
}

const combineRollbackError = (primary: unknown, rollback: unknown, label: string): Error => {
  const primaryMsg = primary instanceof Error ? primary.message : String(primary)
  const rollbackMsg = rollback instanceof Error ? rollback.message : String(rollback)
  return new Error(`${primaryMsg} (${label}: ${rollbackMsg})`, {
    cause: { primary, rollback },
  })
}

const runStepSequence = async (
  steps: ReadonlyArray<() => Promise<void>>,
  continueOnError: boolean,
): Promise<void> => {
  let firstError: unknown
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      if (!continueOnError) throw error
      firstError ??= error
    }
  }
  if (firstError !== undefined) throw firstError
}

export const createCompatLifecycleCoordinator = (deps: {
  readonly decisions: ReadonlyMap<string, CompatActivationDecision>
  readonly activeWorkspaceId: string
  readonly platform: string
}): CompatLifecycleCoordinator => {
  const inactiveCompat = new Set<string>()
  const legacyActive = new Set<string>()
  const globalLegacyActive = new Set<string>()
  const harnessQueues = new Map<string, Promise<void>>()
  const activeTransactions = new Map<string, { supersededByDisable: boolean }>()
  const supersededAbortedMounts = new Set<string>()
  const supersededSkippedDiscovery = new Set<string>()
  const pendingCollisionCompensation = new Set<string>()
  let runtimeHooks: CompatRuntimeHooks | undefined

  const compensateCollision = async (
    hooks: CompatRuntimeHooks,
    harnessId: string,
  ): Promise<void> => {
    pendingCollisionCompensation.add(harnessId)
    await runStepSequence(
      [
        () => hooks.reloadIntegration(),
        () => hooks.reloadAgents(),
      ],
      true,
    )
    pendingCollisionCompensation.delete(harnessId)
  }

  for (const [id, decision] of deps.decisions) {
    if (decision.kind === "inactive") {
      inactiveCompat.add(id)
      if (decision.globalLegacyActive === true) globalLegacyActive.add(id)
    } else if (decision.kind === "active") {
      if (decision.reason === "legacy-signal") {
        legacyActive.add(id)
        if (decision.globalActive) globalLegacyActive.add(id)
      } else if (decision.globalLegacyActive === true) {
        globalLegacyActive.add(id)
      }
    }
  }

  const reconcileCompatStateUnlocked = async (
    harnessId: string,
    options: { readonly isRollback?: boolean } | undefined,
    isSuperseded: () => boolean,
  ): Promise<{ readonly handled: boolean }> => {
    const hooks = runtimeHooks
    if (hooks === undefined) return { handled: false }
    const isRollback = options?.isRollback === true
    if (hooks.isCollided?.(harnessId) === true) {
      if (!isRollback && hooks.resolveLiveEnabled(harnessId)) {
        throw new Error(`Provider "${harnessId}" collided with an external provider`)
      }
      if (pendingCollisionCompensation.has(harnessId)) {
        await compensateCollision(hooks, harnessId)
      }
      return { handled: true }
    }
    const profile = hooks.profileFor(harnessId)
    if (profile === undefined || !isCompatibilityProfile(profile)) return { handled: false }

    const desiredActive = hooks.resolveLiveEnabled(harnessId)
    const wasInactive = inactiveCompat.has(harnessId)
    if (!desiredActive) {
      supersededAbortedMounts.delete(harnessId)
      supersededSkippedDiscovery.delete(harnessId)
      const wasMounted = hooks.isMounted(harnessId)
      inactiveCompat.add(harnessId)
      hooks.removeStewardProvider(profile.provider)
      hooks.removeMountedProfile(harnessId)
      hooks.setIntegrationExcluded(harnessId, true)
      await runStepSequence(
        [
          ...(wasMounted && hooks.cancelActiveWork !== undefined
            ? [async () => { await hooks.cancelActiveWork?.(harnessId) }]
            : []),
          () => hooks.reloadIntegration(),
          () => hooks.reloadAgents(),
          () => hooks.reloadProviders(),
        ],
        isRollback,
      )
      return { handled: true }
    }

    let freshMount:
      | { readonly armEvaluateWitness: () => void; readonly rollback?: () => Promise<void> }
      | undefined
    if (!hooks.isMounted(harnessId)) {
      await hooks.checkCollision(profile)
      inactiveCompat.delete(harnessId)
      hooks.addStewardProvider(profile.provider)
      try {
        await hooks.hydrateProfileBeforeMount(profile)
        freshMount = await hooks.mountProfile(profile)
        if (!hooks.resolveLiveEnabled(harnessId) || isSuperseded()) {
          const abortedBySpeculativeDisable = isSuperseded() && hooks.resolveLiveEnabled(harnessId)
          await freshMount.rollback?.()
          inactiveCompat.add(harnessId)
          hooks.removeStewardProvider(profile.provider)
          hooks.removeMountedProfile(harnessId)
          hooks.setIntegrationExcluded(harnessId, true)
          if (abortedBySpeculativeDisable) supersededAbortedMounts.add(harnessId)
          await runStepSequence(
            [
              () => hooks.reloadIntegration(),
              () => hooks.reloadAgents(),
              () => hooks.reloadProviders(),
            ],
            true,
          )
          return { handled: true }
        }
        freshMount.armEvaluateWitness()
      } catch (error) {
        const cleanupErrors: unknown[] = []
        try {
          await freshMount?.rollback?.()
        } catch (rollbackErr) {
          cleanupErrors.push(rollbackErr)
        }
        inactiveCompat.add(harnessId)
        hooks.removeStewardProvider(profile.provider)
        hooks.removeMountedProfile(harnessId)
        hooks.setIntegrationExcluded(harnessId, true)
        await hooks.onMountError?.(profile, error)
        if (hooks.isCollided?.(harnessId) === true) {
          try {
            await compensateCollision(hooks, harnessId)
          } catch (compErr) {
            cleanupErrors.push(compErr)
          }
        }
        if (cleanupErrors.length > 0) {
          const detail = cleanupErrors.length === 1
            ? cleanupErrors[0]
            : new Error(cleanupErrors.map((e) => (e instanceof Error ? e.message : String(e))).join("; "))
          throw combineRollbackError(error, detail, "mount rollback failed")
        }
        throw error
      }
    } else {
      if (wasInactive) {
        await hooks.checkCollision(profile)
      }
      inactiveCompat.delete(harnessId)
      hooks.addStewardProvider(profile.provider)
      hooks.addMountedProfile(profile)
    }

    try {
      hooks.setIntegrationExcluded(harnessId, false)
      await runStepSequence(
        [
          () => hooks.reloadIntegration(),
          () => hooks.reconcileHarness(harnessId),
          () => hooks.reloadAgents(),
          () => hooks.reloadProviders(),
        ],
        isRollback,
      )
    } catch (error) {
      const cleanupErrors: unknown[] = []
      if (freshMount !== undefined) {
        try {
          await freshMount.rollback?.()
        } catch (rollbackErr) {
          cleanupErrors.push(rollbackErr)
        }
      }
      const applyRollbackState = (): void => {
        inactiveCompat.add(harnessId)
        hooks.removeStewardProvider(profile.provider)
        hooks.removeMountedProfile(harnessId)
        hooks.setIntegrationExcluded(harnessId, true)
      }
      const compensatedBefore = freshMount !== undefined || (wasInactive && !isRollback)
      if (compensatedBefore) {
        applyRollbackState()
      }
      await hooks.onMountError?.(profile, error)
      if (hooks.isCollided?.(harnessId) === true) {
        if (!compensatedBefore) applyRollbackState()
        try {
          await compensateCollision(hooks, harnessId)
        } catch (compErr) {
          cleanupErrors.push(compErr)
        }
      }
      if (cleanupErrors.length > 0) {
        const detail = cleanupErrors.length === 1
          ? cleanupErrors[0]
          : new Error(cleanupErrors.map((e) => (e instanceof Error ? e.message : String(e))).join("; "))
        throw combineRollbackError(error, detail, "mount rollback failed")
      }
      throw error
    }

    supersededAbortedMounts.delete(harnessId)
    if (!isRollback && (freshMount !== undefined || wasInactive) && hooks.resolveLiveEnabled(harnessId)) {
      if (!isSuperseded()) {
        supersededSkippedDiscovery.delete(harnessId)
        await hooks.catchUpDiscovery(profile)
      } else {
        supersededSkippedDiscovery.add(harnessId)
      }
    }
    return { handled: true }
  }

  const runHarnessTransaction = <T>(
    harnessId: string,
    op: (tx: CompatTransactionContext) => Promise<T>,
    options?: { readonly supersedesActiveMount?: boolean },
  ): Promise<T> => {
    if (options?.supersedesActiveMount === true) {
      const active = activeTransactions.get(harnessId)
      if (active !== undefined) active.supersededByDisable = true
    }
    const previous = harnessQueues.get(harnessId) ?? Promise.resolve()
    const execute = async (): Promise<T> => {
      const state = { supersededByDisable: false }
      activeTransactions.set(harnessId, state)
      let reconciled = false
      const recoverSupersededIfNeeded = async (): Promise<void> => {
        if (reconciled) return
        const needsMount = supersededAbortedMounts.has(harnessId)
        const needsDiscovery = supersededSkippedDiscovery.has(harnessId)
        if (!needsMount && !needsDiscovery) return
        supersededAbortedMounts.delete(harnessId)
        supersededSkippedDiscovery.delete(harnessId)
        if (runtimeHooks?.resolveLiveEnabled(harnessId) !== true) return
        if (needsMount) {
          await reconcileCompatStateUnlocked(harnessId, undefined, () => state.supersededByDisable)
        } else if (needsDiscovery) {
          const profile = runtimeHooks.profileFor(harnessId)
          if (profile !== undefined && isCompatibilityProfile(profile) && !state.supersededByDisable) {
            await runtimeHooks.catchUpDiscovery(profile)
          }
        }
      }
      try {
        const result = await op({
          reconcile: async (reconcileOpts) => {
            reconciled = true
            return reconcileCompatStateUnlocked(harnessId, reconcileOpts, () => state.supersededByDisable)
          },
        })
        await recoverSupersededIfNeeded()
        return result
      } catch (error) {
        try {
          await recoverSupersededIfNeeded()
        } catch (recoveryError) {
          throw combineRollbackError(error, recoveryError, "superseded mount recovery failed")
        }
        throw error
      } finally {
        if (activeTransactions.get(harnessId) === state) activeTransactions.delete(harnessId)
      }
    }
    const run = previous.then(execute, execute)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    harnessQueues.set(harnessId, settled)
    void settled.finally(() => {
      if (harnessQueues.get(harnessId) === settled) harnessQueues.delete(harnessId)
    })
    return run
  }

  return {
    isInactive: (harnessId) => inactiveCompat.has(harnessId),
    defaultEnabledFor: (profile, scope) => {
      if (!isCompatibilityProfile(profile)) return true
      if (
        scope.kind === "project" &&
        normalizeWorkspaceIdentity(scope.directory, deps.platform) === deps.activeWorkspaceId
      ) {
        return legacyActive.has(profile.id)
      }
      return globalLegacyActive.has(profile.id)
    },
    bindRuntime: (hooks) => {
      runtimeHooks = hooks
    },
    runHarnessTransaction,
    reconcileCompatState: (harnessId, options) =>
      runHarnessTransaction(harnessId, (tx) => tx.reconcile(options)),
  }
}
