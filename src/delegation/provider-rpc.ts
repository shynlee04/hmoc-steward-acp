import type { Plugin } from "@opencode/plugin"
import { scrubSpawnEnv, stripLoaderEnv } from "../acp"
import { normalizeWorkspaceIdentity } from "../core/catalog-evidence"
import { redactDiagnosticText } from "../core/conflict-diagnostics.mjs"
import {
  isWindowsPlatform,
  pathFor,
  resolveCrossOsEnv,
  resolveHome,
  verifyExecutableFile,
  type CrossOsEnv,
} from "../cross-os-platform"
import type { HarnessProfile } from "../harness-profile"
import { resolveLaunch, type AcpBinaryProvenance } from "../launch-resolution"
import type { GranularDenyStore } from "../opencode/granular-deny-kv"
import { readAuthState } from "../opencode/harness-auth-state"
import type { OAuthIntegrationController } from "../opencode/oauth-integration"
import { ProviderSettingsUnreadableError, type ProviderSettingsStore } from "../opencode/provider-settings-store"
import {
  STEWARD_PROVIDER_RPC,
  type ProviderBridgeMode,
  type ProviderScope,
  type ProviderSummaryView,
  type ProvidersChangedEvent,
} from "../protocol/provider-rpc"
import { formatRpcErrorText } from "../protocol/provider-ui-format"
import {
  buildBuiltinProviderSummary,
  buildCustomProviderSummary,
  hasLiveCatalogAuth,
} from "./provider-rpc-summary"

export { hasLiveCatalogAuth }

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
type RpcDomain = PluginContext["rpc"]
type StewardRpcRegistration = {
  readonly events: {
    readonly emit: (name: "providers.changed", data: ProvidersChangedEvent) => Promise<void>
  }
  dispose(): Promise<void>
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
  readonly resolveDetectedFor: (profile: HarnessProfile) => string | null
  readonly resolveBridgeFor: (profile: HarnessProfile, override?: ProviderBridgeMode) => ProviderBridgeMode
  readonly resolveDefaultEnabled?: (profile: HarnessProfile, scope: ProviderScope) => boolean
  readonly isCollided?: (harnessId: string) => boolean
  readonly onEnabledChanged?: (
    harnessId: string,
    options?: { readonly isRollback?: boolean },
  ) => Promise<{ readonly handled?: boolean } | void>
  readonly refreshLiveOverride?: (harnessId: string) => Promise<void>
  readonly runHarnessTransaction?: <T>(
    harnessId: string,
    op: (tx: {
      readonly reconcile: (options?: { readonly isRollback?: boolean }) => Promise<{ readonly handled?: boolean } | void>
    }) => Promise<T>,
    options?: { readonly supersedesActiveMount?: boolean },
  ) => Promise<T>
  readonly onCatalogInvalidate: (harnessId: string, reason?: "environment") => Promise<void>
  readonly onProviderReload: () => Promise<void>
  readonly resolveAuthEpoch?: (harnessId: string) => number
  readonly osEnv?: CrossOsEnv
  readonly launchEnv?: NodeJS.ProcessEnv
  readonly granularDenyStore?: GranularDenyStore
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
  const redactOpts = { homeDir: resolveHome(osEnv), env: osEnv.env, platform: osEnv.platform }
  const safeRpcErrorText = (cause: unknown): string =>
    redactDiagnosticText(formatRpcErrorText(cause), redactOpts)
  const launchEnv = deps.launchEnv ?? process.env
  const probedVersionCache = new Map<string, string | null>()
  const localHarnessQueues = new Map<string, Promise<void>>()
  let registration: StewardRpcRegistration | undefined

  const runSerializedHarnessTx = <T>(
    harnessId: string,
    op: (reconcile: (options?: { readonly isRollback?: boolean }) => Promise<{ readonly handled?: boolean } | void>) => Promise<T>,
    options?: { readonly supersedesActiveMount?: boolean },
  ): Promise<T> => {
    if (deps.runHarnessTransaction !== undefined) {
      return deps.runHarnessTransaction(harnessId, (tx) => op(tx.reconcile), options)
    }
    const previous = localHarnessQueues.get(harnessId) ?? Promise.resolve()
    const execute = (): Promise<T> =>
      op((reconcileOpts) => deps.onEnabledChanged?.(harnessId, reconcileOpts) ?? Promise.resolve(undefined))
    const run = previous.then(execute, execute)
    const settled = run.then(() => undefined, () => undefined)
    localHarnessQueues.set(harnessId, settled)
    void settled.finally(() => {
      if (localHarnessQueues.get(harnessId) === settled) localHarnessQueues.delete(harnessId)
    })
    return run
  }

  const affectsActiveWorkspace = (scope: ProviderScope): boolean =>
    scope.kind === "global" ||
    normalizeWorkspaceIdentity(scope.directory, osEnv.platform) === normalizeWorkspaceIdentity(deps.cwd, osEnv.platform)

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

  const summaryCtx = {
    cwd: deps.cwd,
    osEnv,
    launchEnv,
    settingsStore: deps.settingsStore,
    storage: deps.storage,
    acpBinary: deps.acpBinary,
    resolveDetectedFor: deps.resolveDetectedFor,
    resolveBridgeFor: deps.resolveBridgeFor,
    ...(deps.resolveDefaultEnabled === undefined ? {} : { resolveDefaultEnabled: deps.resolveDefaultEnabled }),
    ...(deps.resolveAuthEpoch === undefined ? {} : { resolveAuthEpoch: deps.resolveAuthEpoch }),
    probedVersionCache,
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
    const affected = deps.profiles.filter(
      (profile) => (harnessId === undefined || profile.id === harnessId) && deps.isCollided?.(profile.id) !== true,
    )
    if (affected.length === 0) return
    await Promise.all(affected.map((profile) => deps.onCatalogInvalidate(profile.id, "environment")))
    await deps.onProviderReload()
  }

  const resolveSummary = async (
    scope: ProviderScope,
    harnessId: string,
    options?: { readonly failOnUnreadable?: boolean },
  ): Promise<ProviderSummaryView> => {
    if (deps.isCollided?.(harnessId) === true) {
      throw new Error(`Provider "${harnessId}" collided with an external provider`)
    }
    const builtin = deps.profiles.find((entry) => entry.id === harnessId)
    if (builtin !== undefined) return buildBuiltinProviderSummary(summaryCtx, scope, builtin, options)
    const customs = await deps.settingsStore.listCustomProviders(scope)
    const custom = customs.find((entry) => entry.harnessId === harnessId)
    if (custom !== undefined) return buildCustomProviderSummary(summaryCtx, scope, custom, options)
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
          if (deps.isCollided?.(profile.id) === true) continue
          providers.push(await buildBuiltinProviderSummary(summaryCtx, input.scope, profile))
        }
        for (const custom of customs) {
          if (deps.isCollided?.(custom.harnessId) === true) continue
          if (deps.profiles.some((entry) => entry.id === custom.harnessId)) continue
          providers.push(await buildCustomProviderSummary(summaryCtx, input.scope, custom))
        }
        return {
          hostLabel: deps.hostLabel,
          lastCheckedAt: null,
          providers,
        }
      } catch (cause) {
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "list-failed" })
      }
    },

    "providers.setEnabled": async (input, ctx) => {
      try {
        const provider = await runSerializedHarnessTx(
          input.harnessId,
          async (reconcile) => {
            await resolveSummary(input.scope, input.harnessId)
            const effectiveCheck = await deps.settingsStore.getEffectiveOverrideResult(input.scope, input.harnessId)
            if (effectiveCheck.kind === "unreadable") {
              const badScope: ProviderScope = effectiveCheck.scope === "global" ? { kind: "global" } : input.scope
              throw new ProviderSettingsUnreadableError(badScope, effectiveCheck.cause)
            }
            if (input.scope.kind === "global") {
              const activeProjectScope: ProviderScope = { kind: "project", directory: deps.cwd }
              const activeCheck = await deps.settingsStore.getEffectiveOverrideResult(activeProjectScope, input.harnessId)
              if (activeCheck.kind === "unreadable") {
                const badScope: ProviderScope = activeCheck.scope === "global" ? { kind: "global" } : activeProjectScope
                throw new ProviderSettingsUnreadableError(badScope, activeCheck.cause)
              }
            }
            const priorRead = await deps.settingsStore.readScopeResult(input.scope)
            if (priorRead.kind === "unreadable") {
              throw new ProviderSettingsUnreadableError(input.scope, priorRead.cause)
            }
            const priorDoc = priorRead.doc
            const existedBefore = Object.hasOwn(priorDoc.overrides, input.harnessId)
            const priorEnabled = existedBefore ? priorDoc.overrides[input.harnessId]?.enabled : undefined
            const priorDeclarativeFingerprint = priorDoc.declarativeFingerprints?.[input.harnessId]?.["enabled"]
            const priorProjectFingerprints: Record<string, string> = {}
            for (const [projectKey, table] of Object.entries(priorDoc.projectDeclarativeFingerprints ?? {})) {
              const fp = table[input.harnessId]?.["enabled"]
              if (fp !== undefined) priorProjectFingerprints[projectKey] = fp
            }
            let writeToken: number | undefined
            if (deps.settingsStore.setEnabledWithToken !== undefined) {
              const res = await deps.settingsStore.setEnabledWithToken(input.scope, input.harnessId, input.enabled)
              writeToken = res.writeToken
            } else {
              await deps.settingsStore.setEnabled(input.scope, input.harnessId, input.enabled)
            }
            let handledByCompat = false
            try {
              await deps.refreshLiveOverride?.(input.harnessId)
              const hookResult = await reconcile()
              handledByCompat = hookResult?.handled === true
              if (!handledByCompat) {
                await deps.onCatalogInvalidate(input.harnessId)
                await deps.onProviderReload()
              }
              return await resolveSummary(input.scope, input.harnessId, { failOnUnreadable: true })
            } catch (cause) {
              const compensationErrors: unknown[] = []
              try {
                if (deps.settingsStore.restoreEnabledOverride !== undefined) {
                  await deps.settingsStore.restoreEnabledOverride(input.scope, input.harnessId, {
                    expectedEnabled: input.enabled,
                    ...(writeToken === undefined ? {} : { expectedWriteToken: writeToken }),
                    priorEnabled,
                    existedBefore,
                    ...(priorDeclarativeFingerprint === undefined ? {} : { priorDeclarativeFingerprint }),
                    ...(Object.keys(priorProjectFingerprints).length === 0 ? {} : { priorProjectFingerprints }),
                  })
                } else if (priorEnabled !== undefined) {
                  await deps.settingsStore.setEnabled(input.scope, input.harnessId, priorEnabled)
                  await deps.refreshLiveOverride?.(input.harnessId)
                }
              } catch (restoreErr) {
                compensationErrors.push(restoreErr)
              }
              try {
                const rollbackResult = await reconcile({ isRollback: true })
                if (rollbackResult?.handled !== true && !handledByCompat) {
                  await deps.onCatalogInvalidate(input.harnessId)
                  await deps.onProviderReload()
                }
              } catch (rollbackErr) {
                compensationErrors.push(rollbackErr)
              }
              if (compensationErrors.length > 0) {
                const primaryText = safeRpcErrorText(cause)
                const compText = compensationErrors.map((err) => safeRpcErrorText(err)).join("; ")
                throw new Error(`${primaryText} (rollback failed: ${compText})`, {
                  cause: { primary: cause, compensation: compensationErrors },
                })
              }
              throw cause
            }
          },
          { supersedesActiveMount: !input.enabled && affectsActiveWorkspace(input.scope) },
        )
        await emitChanged(input.scope, "settings", input.harnessId)
        return { provider }
      } catch (cause) {
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "set-enabled-failed", harnessId: input.harnessId })
      }
    },

    "providers.setBinaryPath": async (input, ctx) => {
      try {
        if (deps.isCollided?.(input.harnessId) === true) {
          throw new Error(`Provider "${input.harnessId}" collided with an external provider`)
        }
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
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "set-binary-failed", harnessId: input.harnessId })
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
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "set-bridge-failed", harnessId: input.harnessId })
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
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "env-set-failed" })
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
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "env-remove-failed" })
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
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "auth-start-failed", harnessId: input.harnessId })
      }
    },

    "providers.auth.complete": async (input, ctx) => {
      try {
        const account = await deps.oauth.complete(input)
        await emitChanged({ kind: "global" }, "auth", input.harnessId)
        return { harnessId: input.harnessId, status: "signed-in" as const, account }
      } catch (cause) {
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "auth-complete-failed", harnessId: input.harnessId })
      }
    },

    "providers.auth.cancel": async (input, ctx) => {
      try {
        const cancelled = await deps.oauth.cancel(input)
        return { harnessId: input.harnessId, cancelled }
      } catch (cause) {
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "auth-cancel-failed", harnessId: input.harnessId })
      }
    },

    "providers.auth.switchAccount": async (input, ctx) => {
      try {
        const activeAccount = await deps.oauth.switchAccount(input)
        await emitChanged({ kind: "global" }, "auth", input.harnessId)
        return { harnessId: input.harnessId, activeAccount }
      } catch (cause) {
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "auth-switch-failed", harnessId: input.harnessId })
      }
    },

    "providers.auth.renameAccount": async (input, ctx) => {
      try {
        const account = await deps.oauth.renameAccount(input)
        await emitChanged({ kind: "global" }, "auth", input.harnessId)
        return { harnessId: input.harnessId, account }
      } catch (cause) {
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "auth-rename-failed", harnessId: input.harnessId })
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
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "auth-logout-failed", harnessId: input.harnessId })
      }
    },

    "providers.permissions.listDenies": async (input, ctx) => {
      try {
        const denies = deps.granularDenyStore === undefined ? [] : await deps.granularDenyStore.list(resolveDenyFilter(input))
        return { denies }
      } catch (cause) {
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "list-denies-failed" })
      }
    },

    "providers.permissions.clearDeny": async (input, ctx) => {
      try {
        const removed = deps.granularDenyStore === undefined ? false : await deps.granularDenyStore.clear(input.id)
        if (removed) await emitChanged({ kind: "global" }, "permissions")
        return { removed }
      } catch (cause) {
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "clear-deny-failed" })
      }
    },

    "providers.permissions.clearAllDenies": async (input, ctx) => {
      try {
        const removedCount = deps.granularDenyStore === undefined ? 0 : await deps.granularDenyStore.clearAll(resolveDenyFilter(input))
        if (removedCount > 0) await emitChanged(input.scope ?? { kind: "global" }, "permissions", input.harnessId)
        return { removedCount }
      } catch (cause) {
        return ctx.error("rejected", safeRpcErrorText(cause), { code: "clear-all-denies-failed" })
      }
    },
  })
  registration = reg
  return {
    dispose: () => reg.dispose(),
    notifyChanged: emitChanged,
  }
}
