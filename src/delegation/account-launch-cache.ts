import { stripIsolatedAccountEnv } from "../acp-frames"
import type { CrossOsEnv } from "../cross-os-platform"
import type { HarnessProfile } from "../harness-profile-types"
import type { ConfiguredLaunch } from "../launch-resolution"
import {
  resolveAccountDirFor,
  resolveActiveAuthAccountId,
  resolveIsolatedAccountMount,
} from "../opencode/harness-auth-state"
import type { AccountOwnership, AuthAccountRecord, AuthStateDocument, OAuthBinaryKind } from "../opencode/harness-auth-state"

// One account's launch evidence as the composition root recorded it.
// `secretValue` / `secretEnv` holds Steward-local secret evidence only;
// host-owned `/connect` secrets resolve live on demand via `resolvedConnectEnv`.
export type CachedAccountLaunch = {
  readonly label: string
  readonly ownership: AccountOwnership["kind"]
  readonly accountDir?: string
  readonly oauthBinaryKind?: OAuthBinaryKind
  readonly secretValue?: string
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
  readonly effectiveBinaryFor: (harnessId: string) => string | undefined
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

  const targetApiKeyEnvFor = (
    profile: HarnessProfile | undefined,
    secret: string,
    resolvedBin?: string,
  ): Readonly<Record<string, string>> | undefined => {
    const iso = profile?.accountIsolation
    if (iso === undefined) return undefined
    const targetKey = iso.resolveApiKeyEnvVar?.({
      ...(resolvedBin === undefined ? {} : { resolvedBin }),
      platform: deps.osEnv.platform,
    }) ?? iso.canonicalEnvVar
    const vars = iso.populateEnvVars
    const targetVars = vars !== undefined && vars.length > 0 ? vars : [targetKey]
    return Object.fromEntries(targetVars.map((envName) => [envName, secret]))
  }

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
    const profile = profileFor(harnessId)
    const mountLayout = profile?.accountIsolation?.mountLayout
    const resolvedBin =
      typeof explicitBin === "string" && explicitBin !== ""
        ? explicitBin
        : deps.effectiveBinaryFor(harnessId)
    const runningBinaryVariant =
      mountLayout !== undefined && resolvedBin !== undefined
        ? mountLayout.classifyBinaryVariant(resolvedBin, deps.osEnv.platform)
        : undefined
    const mount = resolveIsolatedAccountMount({
      harnessId,
      accountDir,
      mountLayout,
      oauthBinaryKind: cached?.oauthBinaryKind,
      ...(resolvedBin === undefined ? {} : { resolvedBin }),
      ...(runningBinaryVariant === undefined ? {} : { runningBinaryVariant }),
      runningBinaryLabel: resolvedBin,
      accountLabel: cached?.label,
      platform: deps.osEnv.platform,
    })
    if (!mount.ok) throw new Error(mount.reason)
    return mount
  }

  const effectiveSecretEnvFor = (
    profile: HarnessProfile | undefined,
    harnessId: string,
    accountId: string,
    cached: CachedAccountLaunch,
    resolvedBin?: string,
  ): Readonly<Record<string, string>> | undefined => {
    if (cached.ownership === "opencode-connect") {
      const resolved = deps.resolvedConnectEnv(harnessId, accountId)
      if (resolved === undefined) return undefined
      const entries = Object.entries(resolved)
      if (entries.length === 0) return undefined
      const iso = profile?.accountIsolation
      if (iso?.resolveApiKeyEnvVar !== undefined && entries.length === 1) {
        const [onlyKey, onlyVal] = entries[0]!
        if (iso.envVars.includes(onlyKey)) {
          return targetApiKeyEnvFor(profile, onlyVal, resolvedBin)
        }
      }
      return resolved
    }
    if (cached.secretValue !== undefined) {
      return targetApiKeyEnvFor(profile, cached.secretValue, resolvedBin) ?? cached.secretEnv
    }
    return cached.secretEnv
  }

  const resolveAccountEnv = (harnessId: string, accountId?: string) => {
    if (accountId === undefined) return { isolated: false }
    const profile = profileFor(harnessId)
    const { cached, accountDir } = resolveAccountCacheEntry(harnessId, accountId)
    const resolvedBin = deps.effectiveBinaryFor(harnessId)
    const secretEnv = cached === undefined ? undefined : effectiveSecretEnvFor(profile, harnessId, accountId, cached, resolvedBin)
    const isolated = cached === undefined || accountDir !== undefined || cached.oauthBinaryKind === "api-key" ||
      (secretEnv !== undefined && Object.keys(secretEnv).length > 0)
    return { isolated, secretEnv }
  }

  const extraEnvFor = (harnessId: string, accountId?: string): Record<string, string> => {
    const profile = profileFor(harnessId)
    const { isolated, secretEnv } = resolveAccountEnv(harnessId, accountId)
    const settingsEnv = deps.settingsStore.cachedHarnessEnv(harnessId)
    const inheritedEnv = isolated
      ? stripIsolatedAccountEnv(settingsEnv, profile?.accountIsolation?.envVars ?? [], deps.osEnv.platform)
      : settingsEnv
    const mount = resolveAccountMount(harnessId, undefined, accountId)
    return { ...inheritedEnv, ...(profile === undefined ? undefined : secretEnv), ...mount.env }
  }

  const localSecretEnvFor = async (
    profile: HarnessProfile | undefined,
    harnessId: string,
    account: AuthAccountRecord,
  ): Promise<{ readonly secretValue: string; readonly secretEnv: Readonly<Record<string, string>> } | undefined> => {
    const iso = profile?.accountIsolation
    if (account.ownership.kind !== "steward-local" || iso === undefined) return undefined
    const lookupKeys = [...new Set([iso.canonicalEnvVar, ...iso.envVars])]
    let secret: string | undefined
    for (const candidateKey of lookupKeys) {
      const found = await deps.settingsStore.getAccountSecret(harnessId, account.accountId, candidateKey)
      if (found !== undefined && found !== "") {
        secret = found
        break
      }
    }
    if (secret === undefined) return undefined
    const secretEnv = targetApiKeyEnvFor(profile, secret, deps.effectiveBinaryFor(harnessId))
    return secretEnv === undefined ? undefined : { secretValue: secret, secretEnv }
  }

  const applyAuthState = async (harnessId: string, recorded: AuthStateDocument | undefined): Promise<void> => {
    const accountsRoot = deps.accountsRootFor(harnessId)
    const profile = profileFor(harnessId)
    const nextActiveAccountId = resolveActiveAuthAccountId(recorded)
    const nextEntries: Array<readonly [string, CachedAccountLaunch]> = []
    for (const account of recorded?.accounts ?? []) {
      const accountDir = resolveAccountDirFor(recorded, account.accountId, accountsRoot, deps.osEnv.platform)
      const localSecret = await localSecretEnvFor(profile, harnessId, account)
      nextEntries.push([
        keyOf(harnessId, account.accountId),
        {
          label: account.label,
          ownership: account.ownership.kind,
          ...(accountDir === undefined ? {} : { accountDir }),
          ...(account.oauthBinaryKind === undefined ? {} : { oauthBinaryKind: account.oauthBinaryKind }),
          ...(localSecret === undefined ? {} : { secretValue: localSecret.secretValue, secretEnv: localSecret.secretEnv }),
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
    accountIsolatesEnv: (harnessId, accountId) => resolveAccountEnv(harnessId, accountId).isolated,
    extraEnvFor,
  }
}
