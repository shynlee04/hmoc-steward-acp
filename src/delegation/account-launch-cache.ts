import { isWindowsPlatform } from "../cross-os-platform"
import type { CrossOsEnv } from "../cross-os-platform"
import type { HarnessProfile } from "../harness-profile"
import type { ConfiguredLaunch } from "../launch-resolution"
import {
  resolveAccountDirFor,
  resolveActiveAuthAccountId,
  resolveIsolatedAccountMount,
} from "../opencode/harness-auth-state"
import type { AccountOwnership, AuthAccountRecord, AuthStateDocument, OAuthBinaryKind } from "../opencode/harness-auth-state"
import { isLegacyAgyServer } from "../opencode/oauth-integration"

// One account's launch evidence as the composition root recorded it.
// `secretEnv` holds Steward-local `{ [canonicalEnvVar]: secret }` pairs only;
// host-owned `/connect` secrets resolve live on demand via `resolvedConnectEnv`.
export type CachedAccountLaunch = {
  readonly label: string
  readonly ownership: AccountOwnership["kind"]
  readonly accountDir?: string
  readonly oauthBinaryKind?: OAuthBinaryKind
  readonly secretEnv?: Readonly<Record<string, string>>
}

export interface AccountLaunchCacheDeps {
  readonly profiles: readonly HarnessProfile[]
  readonly osEnv: CrossOsEnv
  readonly settingsStore: {
    cachedHarnessEnv(harnessId: string): Readonly<Record<string, string>>
    getAccountSecret(harnessId: string, accountId: string, key: string): Promise<string | undefined>
  }
  readonly accountsRootFor: (harnessId: string) => string
  readonly baseLaunchFor: (profile: HarnessProfile, explicitBin?: string | null) => ConfiguredLaunch
  readonly effectiveAgyBin: () => string
  // In-memory `/connect` secrets only: zero disk I/O on the account path.
  readonly resolvedConnectEnv: (harnessId: string, accountId: string) => Readonly<Record<string, string>> | undefined
}

export interface AccountLaunchCache {
  activeAccountId(harnessId: string): string | undefined
  accountDirFor(harnessId: string, accountId: string): string | undefined
  syncFromAuthState(harnessId: string, recorded: AuthStateDocument | undefined): Promise<void>
  configuredLaunchFor(profile: HarnessProfile, explicitBin?: string | null, accountId?: string): ConfiguredLaunch
  accountIsolatesEnv(harnessId: string, accountId?: string): boolean
  extraEnvFor(harnessId: string, accountId?: string): Record<string, string>
}

export const createAccountLaunchCache = (deps: AccountLaunchCacheDeps): AccountLaunchCache => {
  const activeAccountIds: Record<string, string | undefined> = {}
  const cache = new Map<string, CachedAccountLaunch>()
  const syncChains = new Map<string, Promise<void>>()
  const keyOf = (harnessId: string, accountId: string): string => `${harnessId}\0${accountId}`

  const profileFor = (harnessId: string): HarnessProfile | undefined =>
    deps.profiles.find((profile) => profile.id === harnessId)

  // ADR-15D: an undefined accountId is the default CLI. It never inherits
  // the active `/connect` account's directory or credentials; only an
  // explicit account id resolves cached launch evidence.
  const resolveAccountCacheEntry = (harnessId: string, accountId?: string): {
    readonly cached?: CachedAccountLaunch
    readonly accountDir?: string
  } => {
    if (accountId === undefined) return { cached: undefined, accountDir: undefined }
    const cached = cache.get(keyOf(harnessId, accountId))
    return {
      cached,
      ...(cached?.accountDir === undefined ? {} : { accountDir: cached.accountDir }),
    }
  }

  const resolveAccountMount = (harnessId: string, explicitBin?: string | null, accountId?: string) => {
    const { cached, accountDir } = resolveAccountCacheEntry(harnessId, accountId)
    const agyBin = harnessId === "antigravity"
      ? (typeof explicitBin === "string" && explicitBin !== "" ? explicitBin : deps.effectiveAgyBin())
      : undefined
    const runningAgyBinaryKind: "agy-cli" | "agy-par" | undefined =
      harnessId === "antigravity" && agyBin !== undefined
        ? (isLegacyAgyServer(agyBin, deps.osEnv.platform) ? "agy-par" : "agy-cli")
        : undefined
    const profile = profileFor(harnessId)
    const mount = resolveIsolatedAccountMount({
      harnessId,
      accountDir,
      mountLayout: profile?.accountIsolation?.mountLayout,
      oauthBinaryKind: cached?.oauthBinaryKind,
      runningAgyBinaryKind,
      runningBinaryLabel: agyBin,
      accountLabel: cached?.label,
      platform: deps.osEnv.platform,
    })
    if (!mount.ok) throw new Error(mount.reason)
    return mount
  }

  const effectiveSecretEnvFor = (
    harnessId: string,
    accountId: string,
    cached: CachedAccountLaunch,
  ): Readonly<Record<string, string>> | undefined => {
    if (cached.ownership === "opencode-connect") {
      const resolved = deps.resolvedConnectEnv(harnessId, accountId)
      return resolved !== undefined && Object.keys(resolved).length > 0 ? resolved : undefined
    }
    return cached.secretEnv
  }

  const stripProfileEnvVars = (envMap: Record<string, string>, envVars: readonly string[]): void => {
    if (envVars.length === 0) return
    if (!isWindowsPlatform(deps.osEnv.platform)) {
      for (const v of envVars) delete envMap[v]
      return
    }
    const stripUpper = new Set(envVars.map((v) => v.toUpperCase()))
    for (const key of Object.keys(envMap)) {
      if (stripUpper.has(key.toUpperCase())) delete envMap[key]
    }
  }

  const accountIsolatesEnv = (harnessId: string, accountId?: string): boolean => {
    if (accountId === undefined) return false
    const { cached, accountDir } = resolveAccountCacheEntry(harnessId, accountId)
    if (cached === undefined || accountDir !== undefined) return true
    const secretEnv = effectiveSecretEnvFor(harnessId, accountId, cached)
    return cached.oauthBinaryKind === "api-key" || (secretEnv !== undefined && Object.keys(secretEnv).length > 0)
  }

  const extraEnvFor = (harnessId: string, accountId?: string): Record<string, string> => {
    const envMap = { ...deps.settingsStore.cachedHarnessEnv(harnessId) }
    const profile = profileFor(harnessId)
    const { cached } = resolveAccountCacheEntry(harnessId, accountId)
    const secretEnv = accountId !== undefined && cached !== undefined
      ? effectiveSecretEnvFor(harnessId, accountId, cached)
      : undefined
    if (profile !== undefined && (accountIsolatesEnv(harnessId, accountId) || secretEnv !== undefined)) {
      stripProfileEnvVars(envMap, profile.accountIsolation?.envVars ?? [])
      if (secretEnv !== undefined) Object.assign(envMap, secretEnv)
    }
    const mount = resolveAccountMount(harnessId, undefined, accountId)
    return Object.keys(mount.env).length > 0 ? { ...envMap, ...mount.env } : envMap
  }

  const localSecretEnvFor = async (
    profile: HarnessProfile | undefined,
    harnessId: string,
    account: AuthAccountRecord,
    keyName: string | undefined,
  ): Promise<Readonly<Record<string, string>> | undefined> => {
    if (account.ownership.kind !== "steward-local" || keyName === undefined) return undefined
    const secret = await deps.settingsStore.getAccountSecret(harnessId, account.accountId, keyName)
    if (secret === undefined || secret === "") return undefined
    const vars = profile?.accountIsolation?.populateEnvVars
    const targetVars = vars !== undefined && vars.length > 0 ? vars : [keyName]
    return Object.fromEntries(targetVars.map((envName) => [envName, secret]))
  }

  const applyAuthState = async (harnessId: string, recorded: AuthStateDocument | undefined): Promise<void> => {
    const accountsRoot = deps.accountsRootFor(harnessId)
    const profile = profileFor(harnessId)
    const keyName = profile?.accountIsolation?.canonicalEnvVar
    const nextActiveAccountId = resolveActiveAuthAccountId(recorded)
    const nextEntries: Array<readonly [string, CachedAccountLaunch]> = []
    for (const account of recorded?.accounts ?? []) {
      const accountDir = resolveAccountDirFor(recorded, account.accountId, accountsRoot, deps.osEnv.platform)
      const secretEnv = await localSecretEnvFor(profile, harnessId, account, keyName)
      nextEntries.push([
        keyOf(harnessId, account.accountId),
        {
          label: account.label,
          ownership: account.ownership.kind,
          ...(accountDir === undefined ? {} : { accountDir }),
          ...(account.oauthBinaryKind === undefined ? {} : { oauthBinaryKind: account.oauthBinaryKind }),
          ...(secretEnv === undefined ? {} : { secretEnv }),
        },
      ])
    }
    // Atomic synchronous swap: readers never observe a half-cleared cache or
    // mismatched activeAccountId while Steward-local secrets are loading.
    activeAccountIds[harnessId] = nextActiveAccountId
    const prefix = `${harnessId}\0`
    for (const key of [...cache.keys()]) {
      if (key.startsWith(prefix)) cache.delete(key)
    }
    for (const [key, entry] of nextEntries) {
      cache.set(key, entry)
    }
  }

  // Per-Harness serialization: a credential event and an account switch can
  // overlap, and a half-applied cache would either leak a prior secret or
  // spawn an isolated account with none.
  const syncFromAuthState = (harnessId: string, recorded: AuthStateDocument | undefined): Promise<void> => {
    const prior = syncChains.get(harnessId) ?? Promise.resolve()
    const next = prior.then(() => applyAuthState(harnessId, recorded), () => applyAuthState(harnessId, recorded))
    syncChains.set(harnessId, next.then(() => undefined, () => undefined))
    return next
  }

  return {
    activeAccountId: (harnessId) => activeAccountIds[harnessId],
    accountDirFor: (harnessId, accountId) => resolveAccountCacheEntry(harnessId, accountId).accountDir,
    syncFromAuthState,
    configuredLaunchFor: (profile, explicitBin, accountId): ConfiguredLaunch => {
      const base = deps.baseLaunchFor(profile, explicitBin)
      const mount = resolveAccountMount(profile.id, explicitBin, accountId)
      return {
        ...base,
        ...(mount.extraArgs === undefined ? {} : { extraArgs: mount.extraArgs }),
      }
    },
    accountIsolatesEnv,
    extraEnvFor,
  }
}
