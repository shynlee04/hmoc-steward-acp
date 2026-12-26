import type { Plugin } from "@opencode/plugin"
import { pathFor, resolveCrossOsEnv, type CrossOsEnv } from "../cross-os-platform"
import type { HarnessProfile } from "../harness-profile"
import { harnessUiDescriptor } from "../harness-ui-descriptors"
import { isPlainRecord } from "../protocol/plain-record"
import { createAccountDirOps, type AccountDirFs } from "./account-dir-ops"
import {
  boundedJournalMessage, connectCredentialIdOf, isOAuthBinaryKind, isSafeAccountDirSegment, readAuthState,
  reconcileAuthState, withAuthHarnessLock, type AuthAccountRecord, type AuthJournalSink, type AuthStateDocument,
  type AuthStateStorage, type OAuthBinaryKind,
} from "./harness-auth-state"
import {
  makeCredentialAccountId, planHarnessReconciliation, type HarnessReconcilePlan, type ReconcileConnectionSnapshot,
} from "./native-integration-reconcile"
import { surfaceExternalIsolatedLoginGuidance } from "./oauth-login-probe"
import { allAccountSecretKeys, canonicalApiKeyVar, type OAuthIntegrationController } from "./oauth-integration"
import type { ProviderSettingsStore } from "./provider-settings-store"

type IntegrationDomain = Plugin.Context["integration"]
type CredentialDomain = Plugin.Context["credential"]
type IntegrationEditor = Parameters<Parameters<IntegrationDomain["transform"]>[0]>[0]
type MethodRegistration = Parameters<IntegrationEditor["method"]["update"]>[0]
type OAuthMethodReg = Extract<MethodRegistration, { readonly method: { readonly type: "oauth" } }>
type OAuthAuth = Awaited<ReturnType<OAuthMethodReg["authorize"]>>
type OAuthCred = Awaited<ReturnType<Extract<OAuthAuth, { readonly mode: "code" }>["callback"]>>
type OAuthMethodID = OAuthCred["methodID"]
type FormFields = NonNullable<Extract<MethodRegistration, { readonly method: { readonly type: "key" } }>["method"]["form"]>
type IntegrationInfo = Awaited<ReturnType<IntegrationDomain["get"]>>["data"]
type ConnectionInfo = IntegrationInfo["connections"][number]
type CredentialConnection = Extract<ConnectionInfo, { type: "credential" }>

const OAUTH_METHOD_ID = "oauth-personal"
const EXTERNAL_METHOD_ID = "cli-session"
const OAUTH_MANAGED_EXPIRES_MS = 4_102_444_800_000
const MIRROR_SUPPRESS_TTL_MS = 2_000

const stringProp = (obj: unknown, key: string): string | undefined => {
  const value = isPlainRecord(obj) ? obj[key] : undefined
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}
const isolatedProp = (obj: unknown): boolean => {
  const raw = isPlainRecord(obj) ? obj["isolatedProfile"] : undefined
  return raw === true || raw === "isolated" || raw === "true"
}
const populateKeyEnv = (profile: HarnessProfile, keyVar: string, value: string): Readonly<Record<string, string>> => {
  const vars = profile.accountIsolation?.populateEnvVars
  const targetVars = vars !== undefined && vars.length > 0 ? vars : [keyVar]
  return Object.fromEntries(targetVars.map((envName) => [envName, value]))
}
const isOAuthMethodID = (value: string): value is OAuthMethodID => value.trim().length > 0
const isIntegrationInfo = (value: unknown): value is IntegrationInfo =>
  isPlainRecord(value) && typeof value["id"] === "string" && Array.isArray(value["connections"])
const isCredentialConnection = (conn: ConnectionInfo): conn is CredentialConnection => conn.type === "credential"
const unwrapIntegrationInfo = (raw: unknown): IntegrationInfo | undefined =>
  isIntegrationInfo(raw) ? raw : isPlainRecord(raw) && isIntegrationInfo(raw["data"]) ? raw["data"] : undefined
const unwrapIntegrationList = (raw: unknown): readonly IntegrationInfo[] =>
  (Array.isArray(raw) ? raw : isPlainRecord(raw) && Array.isArray(raw["data"]) ? raw["data"] : []).filter(isIntegrationInfo)
const cleanProviderDisplayName = (profile: HarnessProfile): string =>
  profile.copy.providerName.replace(/\s*\(native delegation\)\s*$/i, "").trim() || profile.dialect.displayName
const apiKeyMethodLabel = (profile: HarnessProfile, cleanName: string): string => {
  const label = harnessUiDescriptor(profile.id).authMethodOptions.find((o) => o.value === "api-key")?.label
  return label !== undefined && label !== "API key" ? label : `${cleanName} API key`
}
const isolatedProfileForm = (defaultIsolated: boolean): FormFields => [{
  key: "isolatedProfile", type: "string", title: "CLI credential directory mode",
  description: "Choose isolated per-account directory or shared global CLI profile.",
  default: defaultIsolated ? "isolated" : "global",
  options: [
    { value: "isolated", label: "Isolated per-account directory", description: "Mount a dedicated config directory per account." },
    { value: "global", label: "Shared global CLI profile", description: "Reuse the default system CLI login and ambient environment." },
  ],
}]

export interface NativeIntegrationBridge {
  readonly registered: boolean
  setExcluded(harnessId: string, excluded: boolean): void
  handleEvent(event: unknown): Promise<boolean>
  mirrorSwitchAccount(harnessId: string, accountId: string): Promise<void>
  reconcileHarness(harnessId: string, preferOpenCodeActive?: boolean): Promise<void>
  reconcileAll(preferOpenCodeActive?: boolean): Promise<void>
  reportAccountAuthStatus(
    harnessId: string,
    accountId: string,
    status: { readonly status: "needs_auth"; readonly message: string; readonly url?: string } | undefined,
  ): Promise<void>
  resolvedAccountEnv(harnessId: string, accountId: string): Readonly<Record<string, string>> | undefined
  dispose(): Promise<void>
}

export interface NativeIntegrationBridgeDeps {
  readonly profiles: readonly HarnessProfile[]
  readonly isExcluded?: (harnessId: string) => boolean
  readonly integration?: Partial<IntegrationDomain>
  readonly credential?: Partial<CredentialDomain>
  readonly storage: AuthStateStorage
  readonly settingsStore: ProviderSettingsStore
  readonly oauth: OAuthIntegrationController
  readonly resolveBinary: (harnessId: string) => string | null
  readonly knownAuthEpoch?: (harnessId: string) => number
  readonly syncLaunchCache?: (harnessId: string, doc: AuthStateDocument | undefined) => Promise<void>
  readonly onReconciled: (harnessId: string, authEpoch: number, authChanged: boolean) => Promise<void>
  readonly osEnv?: CrossOsEnv
  readonly fs?: AccountDirFs
  readonly bridgeJournal?: AuthJournalSink
}

export const createNativeIntegrationBridge = async (deps: NativeIntegrationBridgeDeps): Promise<NativeIntegrationBridge> => {
  const osEnv = deps.osEnv ?? resolveCrossOsEnv()
  const p = pathFor(osEnv.platform)
  const accountDirs = createAccountDirOps({
    osEnv, profiles: deps.profiles, accountsRootFor: (harnessId) => deps.oauth.accountsRootFor(harnessId),
    caller: "native-integration-bridge",
    ...(deps.fs === undefined ? {} : { fs: deps.fs }),
    ...(deps.bridgeJournal === undefined ? {} : { bridgeJournal: deps.bridgeJournal }),
  })
  const profileByHarness = new Map<string, HarnessProfile>()
  const profileByProvider = new Map<string, HarnessProfile>()
  for (const profile of deps.profiles) {
    profileByHarness.set(profile.id, profile)
    profileByProvider.set(profile.provider, profile)
  }

  const integration = deps.integration
  const credential = deps.credential
  const pendingBridgeAttempts = new Map<string, string>()
  const mirrorSuppression = new Map<string, { readonly credentialId: string; readonly expiresAt: number }>()
  const inFlightActivations = new Set<string>()
  // `/connect` API keys live here only: the host already owns the
  // credential, so Steward keeps zero disk copies (`provider-secrets.json`
  // is Steward-local account space).
  const connectSecrets = new Map<string, string>()
  const excludedOverrides = new Map<string, boolean>()
  let disposed = false

  const isExcluded = (harnessId: string): boolean => {
    const override = excludedOverrides.get(harnessId)
    if (override !== undefined) return override
    return deps.isExcluded?.(harnessId) === true
  }
  const setExcluded = (harnessId: string, excluded: boolean): void => {
    excludedOverrides.set(harnessId, excluded)
  }
  const connectCacheKey = (harnessId: string, accountId: string): string => `${harnessId}\0${accountId}`
  const harnessPrefix = (harnessId: string): string => `${harnessId}\0`
  const resolveConnectEnv = (harnessId: string, accountId: string): Readonly<Record<string, string>> | undefined => {
    if (isExcluded(harnessId)) return undefined
    const secret = connectSecrets.get(connectCacheKey(harnessId, accountId))
    const profile = profileByHarness.get(harnessId)
    if (secret === undefined || profile === undefined) return undefined
    const resolvedBin = deps.resolveBinary(profile.id)
    const targetVar = canonicalApiKeyVar(profile, { ...(resolvedBin === null ? {} : { resolvedBin }), platform: osEnv.platform })
    return populateKeyEnv(profile, targetVar, secret)
  }

  const journalFailure = (row: Record<string, unknown>, error: unknown): void => {
    try {
      deps.bridgeJournal?.({ ...row, message: boundedJournalMessage(error) })
    } catch {
      // A journal sink must never break reconciliation.
    }
  }

  const cancelPendingAttempt = async (harnessId: string, attemptId: string): Promise<void> => {
    await deps.oauth.cancel({ harnessId, attemptId }).catch(accountDirs.onCleanupError(harnessId, "cancel-pending-attempt"))
  }

  const registerHarnessIntegration = (editor: IntegrationEditor, profile: HarnessProfile): void => {
    const cleanName = cleanProviderDisplayName(profile)
    editor.update(profile.provider, (entry) => {
      entry.name = cleanName
    })

    const oauthMethod = profile.accountIsolation?.interactiveOAuth
    if (oauthMethod !== undefined) {
      editor.method.update({
        integrationID: profile.provider,
        method: { id: OAUTH_METHOD_ID, type: "oauth", label: oauthMethod.label },
        authorize: async () => {
          const prevAttempt = pendingBridgeAttempts.get(profile.id)
          if (prevAttempt !== undefined) {
            pendingBridgeAttempts.delete(profile.id)
            await cancelPendingAttempt(profile.id, prevAttempt)
          }
          const started = await deps.oauth.start({ harnessId: profile.id, methodId: OAUTH_METHOD_ID })
          if (started.url === undefined) {
            await cancelPendingAttempt(profile.id, started.attemptId)
            throw new Error(oauthMethod.missingUrlError ?? `${cleanName} OAuth did not return an authorization URL`)
          }
          pendingBridgeAttempts.set(profile.id, started.attemptId)
          return {
            mode: "code",
            url: started.url,
            instructions: started.instructions ?? "Open the URL, approve sign-in, and paste the authorization code.",
            callback: async (code: string) => {
              try {
                const account = await deps.oauth.complete({ harnessId: profile.id, attemptId: started.attemptId, codeOrRedirect: code })
                const doc = await readAuthState(deps.storage, profile.id)
                const record = (doc?.accounts ?? []).find((entry) => entry.accountId === account.accountId)
                if (!isOAuthMethodID(OAUTH_METHOD_ID)) throw new Error("Invalid OAuth method ID")
                return {
                  type: "oauth",
                  methodID: OAUTH_METHOD_ID,
                  refresh: "steward-managed",
                  access: account.accountId,
                  expires: OAUTH_MANAGED_EXPIRES_MS,
                  metadata: {
                    stewardAccountId: account.accountId,
                    stewardLabel: account.label,
                    ...(record?.accountDir === undefined ? {} : { accountDir: record.accountDir }),
                    ...(record?.oauthBinaryKind === undefined ? {} : { oauthBinaryKind: record.oauthBinaryKind }),
                  },
                }
              } finally {
                if (pendingBridgeAttempts.get(profile.id) === started.attemptId) pendingBridgeAttempts.delete(profile.id)
              }
            },
          }
        },
        label: (cred) => stringProp(cred.metadata, "stewardLabel"),
      })
    }

    editor.method.update({
      integrationID: profile.provider,
      method: { type: "key", label: apiKeyMethodLabel(profile, cleanName), form: isolatedProfileForm(false) },
    })
    editor.method.update({
      integrationID: profile.provider,
      method: { id: EXTERNAL_METHOD_ID, type: "external", label: `Use vendor CLI login (${profile.accountIsolation?.signInLabel ?? profile.copy.signIn})`, form: isolatedProfileForm(false) },
    })
  }

  let transformRegistration: { dispose(): void | Promise<void> } | undefined
  if (typeof integration?.transform === "function") {
    transformRegistration = await integration.transform((editor) => {
      for (const profile of deps.profiles) {
        if (!isExcluded(profile.id)) registerHarnessIntegration(editor, profile)
      }
    })
  }

  const fetchIntegrationInfo = async (provider: string): Promise<IntegrationInfo | undefined> => {
    if (typeof integration?.get === "function") {
      try {
        const unwrapped = unwrapIntegrationInfo(await integration.get({ integrationID: provider }))
        if (unwrapped !== undefined) return unwrapped
      } catch (error) { journalFailure({ event: "integration-lookup-failed", integration: provider, step: "get" }, error) }
    }
    if (typeof integration?.list === "function") {
      try { return unwrapIntegrationList(await integration.list()).find((entry) => entry.id === provider) }
      catch (error) { journalFailure({ event: "integration-lookup-failed", integration: provider, step: "list" }, error) }
    }
    return undefined
  }

  const inferOAuthBinaryKind = (
    profile: HarnessProfile,
    conn: CredentialConnection,
    resolved: Awaited<ReturnType<IntegrationDomain["connection"]["resolve"]>>,
    metadata: unknown,
    existing: AuthAccountRecord | undefined,
  ): OAuthBinaryKind => {
    if (resolved?.type === "key" || conn.method === "key") return "api-key"
    if (resolved?.type === "external" || conn.method === "external") return "external"
    const metaKind = stringProp(metadata, "oauthBinaryKind")
    if (isOAuthBinaryKind(metaKind)) return metaKind
    if (existing?.oauthBinaryKind !== undefined) return existing.oauthBinaryKind
    const mountLayout = profile.accountIsolation?.mountLayout
    if (mountLayout !== undefined) {
      const bin = deps.resolveBinary(profile.id) ?? profile.launch.defaultCommand ?? ""
      const classified = mountLayout.classifyBinaryVariant(bin, osEnv.platform)
      if (classified !== undefined) return classified
    }
    return "vendor-cli"
  }

  const reconcileHarnessLocked = async (harnessId: string, preferOpenCodeActive = false): Promise<void> => {
    if (disposed || integration === undefined || isExcluded(harnessId)) return
    const profile = profileByHarness.get(harnessId)
    if (profile === undefined) return
    const info = await fetchIntegrationInfo(profile.provider)
    if (info === undefined) return
    const scrubKeys = allAccountSecretKeys(profile)
    const credentialConnections = info.connections.filter(isCredentialConnection)
    const hasActiveLookup = typeof integration.connection?.active === "function"
    const activeConn = hasActiveLookup
      ? await integration.connection!.active!(profile.provider).catch((error) => {
        journalFailure({ event: "integration-resolve-failed", harness: profile.id, step: "active-connection" }, error)
        return undefined
      })
      : undefined
    const activeCredentialId =
      activeConn?.type === "credential" ? activeConn.id : hasActiveLookup ? undefined : credentialConnections[0]?.id

    // Stage 1: snapshot the host and allocate only directories that do not
    // exist yet. No deletion or secret mutation happens in this stage.
    const prefix = harnessPrefix(profile.id)
    const preDoc = await readAuthState(deps.storage, profile.id)
    const preAccounts = preDoc?.accounts ?? []
    const allocatedDirs: string[] = []
    const rollbackAllocatedDirs = async (): Promise<void> => {
      for (const dir of allocatedDirs) {
        await accountDirs.removeIsolatedAccountDirSafe(profile.id, dir, { step: "rollback-allocation", accountId: p.basename(dir) })
      }
    }
    const connections: ReconcileConnectionSnapshot[] = []
    const planned: { current?: HarnessReconcilePlan } = {}
    let updatedDoc: AuthStateDocument | undefined
    try {
      for (const conn of credentialConnections) {
        let resolveFailed: true | undefined
        const resolved = typeof integration.connection?.resolve === "function"
          ? await integration.connection.resolve(conn).catch((error) => {
            journalFailure({ event: "integration-resolve-failed", harness: profile.id, credentialId: conn.id }, error)
            resolveFailed = true
            return undefined
          })
          : undefined
        const metadata = resolved === undefined ? undefined : Reflect.get(resolved, "metadata")
        const configuration = resolved === undefined ? undefined : Reflect.get(resolved, "configuration")
        const stewardAccountId = stringProp(metadata, "stewardAccountId")
        const preMatched =
          preAccounts.find((entry) => connectCredentialIdOf(entry) === conn.id) ??
          preAccounts.find((entry) => stewardAccountId !== undefined && entry.accountId === stewardAccountId)
        const oauthBinaryKind = inferOAuthBinaryKind(profile, conn, resolved, metadata, preMatched)
        const requiresApiKeyBootstrap =
          profile.accountIsolation?.apiKeyBootstrapSettings !== undefined && oauthBinaryKind === "api-key"
        const isolated = isolatedProp(metadata) || isolatedProp(configuration) || requiresApiKeyBootstrap
        const metaDir = stringProp(metadata, "accountDir")
        const metaAccountDir = metaDir !== undefined && isSafeAccountDirSegment(metaDir) ? metaDir : undefined
        let allocatedDir: string | undefined
        if (preMatched?.accountDir === undefined && metaAccountDir === undefined && isolated) {
          const allocatedPath = await accountDirs.ensureIsolatedAccountDir(profile.id, makeCredentialAccountId(conn.id))
          allocatedDir = p.basename(allocatedPath)
          allocatedDirs.push(allocatedPath)
        }
        if (requiresApiKeyBootstrap) {
          const targetSegment = preMatched?.accountDir ?? metaAccountDir ?? allocatedDir
          if (targetSegment !== undefined) {
            await accountDirs.writeApiKeyBootstrapSettings(profile.id, p.join(accountDirs.accountsRootFor(profile.id), targetSegment))
          }
        }
        connections.push({
          credentialId: conn.id, label: conn.label, oauthBinaryKind,
          ...(stewardAccountId === undefined ? {} : { stewardAccountId }), ...(metaAccountDir === undefined ? {} : { metaAccountDir }), isolated,
          ...(resolved?.type === "key" && resolved.key.trim().length > 0 ? { resolvedKey: resolved.key } : {}),
          ...(allocatedDir === undefined ? {} : { allocatedDir }), ...(resolveFailed === undefined ? {} : { resolveFailed }),
        })
      }
      const hydratedKeys = new Map<string, string>()
      for (const [cacheKey, value] of connectSecrets) {
        if (cacheKey.startsWith(prefix)) hydratedKeys.set(cacheKey.slice(prefix.length), value)
      }

      // Stage 2: plan against the freshest stored document under the Tier 2 KV lock.
      if (disposed) { await rollbackAllocatedDirs(); return }
      updatedDoc = await reconcileAuthState(deps.storage, profile.id, (prev, nextEpoch) => {
        const plan = planHarnessReconciliation(prev, {
          harnessId: profile.id, displayName: cleanProviderDisplayName(profile), connections,
          ...(activeCredentialId === undefined ? {} : { activeCredentialId }),
          ...(deps.knownAuthEpoch === undefined ? {} : { knownAuthEpoch: deps.knownAuthEpoch(profile.id) }),
        }, { preferOpenCodeActive, recordedAt: new Date().toISOString(), hydratedKeys })
        planned.current = plan
        return plan.write?.(nextEpoch)
      })
    } catch (error) {
      await rollbackAllocatedDirs()
      throw error
    }
    const plan = planned.current
    if (plan === undefined) return

    // Stage 3: KV committed. Reconcile in-memory `/connect` keys and best-effort cleanup.
    if (disposed) { connectSecrets.clear(); return }
    const liveAccountIds = new Set(plan.connectKeys.keys())
    for (const cacheKey of [...connectSecrets.keys()]) {
      if (cacheKey.startsWith(prefix) && !liveAccountIds.has(cacheKey.slice(prefix.length))) connectSecrets.delete(cacheKey)
    }
    for (const [accountId, value] of plan.connectKeys) {
      connectSecrets.set(connectCacheKey(profile.id, accountId), value)
    }
    // Synchronize launch cache inside Tier 1 lock immediately after KV commit.
    await deps.syncLaunchCache?.(profile.id, updatedDoc)
    for (const account of updatedDoc?.accounts ?? []) {
      if (account.oauthBinaryKind !== "external" || account.accountDir === undefined) continue
      await surfaceExternalIsolatedLoginGuidance({ profile, resolvedBin: deps.resolveBinary(profile.id), accountDir: p.join(accountDirs.accountsRootFor(profile.id), account.accountDir), platform: osEnv.platform, reportStatus: (message) => reportAccountAuthStatus(profile.id, account.accountId, { status: "needs_auth", message }), journal: deps.bridgeJournal }).catch((error) => journalFailure({ event: "external-isolated-login-guidance-failed", harness: profile.id, accountId: account.accountId }, error))
    }
    for (const accountId of plan.scrubAccountIds) {
      for (const secretKey of scrubKeys) {
        await deps.settingsStore.removeAccountSecret(profile.id, accountId, secretKey).catch(accountDirs.onCleanupError(profile.id, "scrub-legacy-secret", accountId))
      }
    }
    for (const removed of plan.removedAccounts) {
      await deps.oauth.cleanupRemovedConnectAccount(profile.id, removed).catch(accountDirs.onCleanupError(profile.id, "remove-connect-account", removed.accountId))
    }
    // Stage 4: publish the committed epoch.
    if (disposed) return
    if (plan.write !== undefined && updatedDoc !== undefined) {
      const authChanged = plan.membershipOrAuthChanged || plan.externalEpochAdvanced ||
        (deps.knownAuthEpoch !== undefined && updatedDoc.authEpoch > deps.knownAuthEpoch(profile.id))
      await deps.onReconciled(profile.id, updatedDoc.authEpoch, authChanged)
      return
    }
    if (plan.externalEpochAdvanced) await deps.onReconciled(profile.id, plan.prevEpoch, true)
    else if (plan.secretsHydrated) await deps.onReconciled(profile.id, plan.prevEpoch, false)
  }

  const reconcileHarness = (harnessId: string, preferOpenCodeActive = false): Promise<void> =>
    isExcluded(harnessId)
      ? Promise.resolve()
      : withAuthHarnessLock(deps.storage, harnessId, () => reconcileHarnessLocked(harnessId, preferOpenCodeActive))

  const reconcileAll = async (preferOpenCodeActive = true): Promise<void> => {
    for (const profile of deps.profiles) {
      if (isExcluded(profile.id)) continue
      await reconcileHarness(profile.id, preferOpenCodeActive).catch((error) => {
        journalFailure({ event: "reconcile-failed", harness: profile.id }, error)
      })
    }
  }

  const reportAccountAuthStatus: NativeIntegrationBridge["reportAccountAuthStatus"] = async (
    harnessId, accountId, status,
  ) => {
    if (disposed || isExcluded(harnessId) || typeof integration?.connection?.status !== "function") return
    const profile = profileByHarness.get(harnessId)
    if (profile === undefined) return
    const doc = await readAuthState(deps.storage, profile.id).catch(() => undefined)
    const target = (doc?.accounts ?? []).find((entry) => entry.accountId === accountId)
    const credId = target === undefined ? undefined : connectCredentialIdOf(target)
    if (credId === undefined) return
    const info = await fetchIntegrationInfo(profile.provider)
    const connection = info?.connections.find((entry) => entry.type === "credential" && entry.id === credId)
    if (connection === undefined) return
    await integration.connection.status({ integrationID: profile.provider, connection, status }).catch((error) => {
      journalFailure({ event: "connection-status-failed", harness: profile.id, accountId }, error)
    })
  }

  const isSuppressedSwitchEcho = (provider: string, credId: string | undefined): boolean => {
    if (credId === undefined) return false
    if (inFlightActivations.has(credId)) return true
    const entry = mirrorSuppression.get(provider)
    if (entry === undefined) return false
    if (Date.now() > entry.expiresAt) { mirrorSuppression.delete(provider); return false }
    if (entry.credentialId === credId) { mirrorSuppression.delete(provider); return true }
    return false
  }

  const handleEvent = async (event: unknown): Promise<boolean> => {
    if (disposed || !isPlainRecord(event)) return false
    const eventType = event["type"]
    if (eventType !== "credential.updated" && eventType !== "credential.switched" && eventType !== "credential.removed") return false
    const data = isPlainRecord(event["data"]) ? event["data"] : undefined
    const integrationId = stringProp(data, "integrationID")
    const credentialId = stringProp(data, "credentialID")
    if (integrationId !== undefined) {
      const profile = profileByProvider.get(integrationId)
      if (profile === undefined || isExcluded(profile.id)) return false
      if (eventType === "credential.switched" && isSuppressedSwitchEcho(integrationId, credentialId)) return true
      await reconcileHarness(profile.id, eventType === "credential.switched")
      return true
    }
    await reconcileAll(eventType === "credential.switched")
    return true
  }

  const mirrorSwitchAccount = async (harnessId: string, accountId: string): Promise<void> => {
    if (disposed || isExcluded(harnessId) || typeof credential?.activate !== "function") return
    const profile = profileByHarness.get(harnessId)
    if (profile === undefined) return
    const doc = await readAuthState(deps.storage, profile.id)
    const target = (doc?.accounts ?? []).find((entry) => entry.accountId === accountId)
    const targetCredId = target === undefined ? undefined : connectCredentialIdOf(target)
    if (targetCredId === undefined) return
    inFlightActivations.add(targetCredId)
    mirrorSuppression.set(profile.provider, { credentialId: targetCredId, expiresAt: Date.now() + MIRROR_SUPPRESS_TTL_MS })
    try {
      await credential.activate({ credentialID: targetCredId })
    } catch (error) {
      mirrorSuppression.delete(profile.provider)
      journalFailure({ event: "credential-activate-failed", harness: profile.id, credentialId: targetCredId }, error)
    } finally {
      inFlightActivations.delete(targetCredId)
    }
  }

  const dispose = async (): Promise<void> => {
    disposed = true
    connectSecrets.clear()
    for (const [harnessId, attemptId] of [...pendingBridgeAttempts.entries()]) {
      pendingBridgeAttempts.delete(harnessId)
      await cancelPendingAttempt(harnessId, attemptId)
    }
    await transformRegistration?.dispose()
  }

  return {
    registered: transformRegistration !== undefined,
    setExcluded,
    handleEvent, mirrorSwitchAccount, reconcileHarness, reconcileAll, reportAccountAuthStatus, resolvedAccountEnv: resolveConnectEnv, dispose,
  }
}
