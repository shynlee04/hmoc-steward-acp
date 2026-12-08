// Pure reconciliation plan: given the freshest stored auth document and a
// host `/connect` snapshot, decide the next document, which connect-backed
// accounts left the host, and the in-memory key material that belongs to
// the survivors. All I/O (host queries, directory allocation, KV commit and
// cleanup) stays in the bridge so this module can be reasoned about and
// tested without a host.
import {
  accountAuthStatusOf,
  connectCredentialIdOf,
  type AccountAuthStatus,
  type AuthAccountRecord,
  type AuthStateDocument,
  type OAuthBinaryKind,
} from "./harness-auth-state"

export interface ReconcileConnectionSnapshot {
  readonly credentialId: string
  readonly label: string
  readonly oauthBinaryKind: OAuthBinaryKind
  readonly stewardAccountId?: string
  readonly metaAccountDir?: string
  readonly isolated: boolean
  readonly resolvedKey?: string
  readonly allocatedDir?: string
  readonly resolveFailed?: true
}

export interface HarnessReconcileSnapshot {
  readonly harnessId: string
  readonly displayName: string
  readonly connections: readonly ReconcileConnectionSnapshot[]
  readonly activeCredentialId?: string
  readonly knownAuthEpoch?: number
}

export interface HarnessReconcileOptions {
  readonly preferOpenCodeActive: boolean
  readonly recordedAt: string
  readonly hydratedKeys: ReadonlyMap<string, string>
}

export interface HarnessReconcilePlan {
  readonly write: ((nextEpoch: number) => AuthStateDocument) | undefined
  readonly membershipOrAuthChanged: boolean
  readonly externalEpochAdvanced: boolean
  readonly prevEpoch: number
  readonly removedAccounts: readonly AuthAccountRecord[]
  readonly connectKeys: ReadonlyMap<string, string>
  readonly scrubAccountIds: readonly string[]
  readonly secretRotated: boolean
  readonly secretsHydrated: boolean
}

export const makeCredentialAccountId = (credentialId: string): string => {
  const safe = credentialId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 48)
  return `acct_oc_${safe.length > 0 ? safe : "default"}`
}

const sameAccountList = (
  left: readonly AuthAccountRecord[],
  right: readonly AuthAccountRecord[],
  includeMetadata: boolean,
): boolean => {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (a === undefined || b === undefined) return false
    if (a.accountId !== b.accountId || a.accountDir !== b.accountDir || a.oauthBinaryKind !== b.oauthBinaryKind || a.authStatus !== b.authStatus) {
      return false
    }
    if (includeMetadata && (a.label !== b.label || connectCredentialIdOf(a) !== connectCredentialIdOf(b))) return false
  }
  return true
}

export const planHarnessReconciliation = (
  prev: AuthStateDocument | undefined,
  snapshot: HarnessReconcileSnapshot,
  opts: HarnessReconcileOptions,
): HarnessReconcilePlan => {
  const existingAccounts = prev?.accounts ?? []
  const existingByCredId = new Map<string, AuthAccountRecord>()
  const existingByAccountId = new Map<string, AuthAccountRecord>()
  for (const account of existingAccounts) {
    existingByAccountId.set(account.accountId, account)
    const credentialId = connectCredentialIdOf(account)
    if (credentialId !== undefined) existingByCredId.set(credentialId, account)
  }
  const externalEpochAdvanced =
    prev !== undefined && snapshot.knownAuthEpoch !== undefined && prev.authEpoch > snapshot.knownAuthEpoch
  const connectKeys = new Map<string, string>()
  const scrubAccountIds: string[] = []
  let secretRotated = false
  let secretsHydrated = false

  if (snapshot.connections.length === 0 && existingByCredId.size === 0) {
    return {
      write: undefined,
      membershipOrAuthChanged: false,
      externalEpochAdvanced,
      prevEpoch: prev?.authEpoch ?? 0,
      removedAccounts: [],
      connectKeys,
      scrubAccountIds,
      secretRotated: false,
      secretsHydrated: false,
    }
  }

  const claimedAccountIds = new Set<string>()
  const syncedAccounts: AuthAccountRecord[] = []
  let activeCredAccountId: string | undefined
  let activeCredIsNew = false
  for (const conn of snapshot.connections) {
    const metaMatch =
      conn.stewardAccountId !== undefined && !claimedAccountIds.has(conn.stewardAccountId)
        ? existingByAccountId.get(conn.stewardAccountId)
        : undefined
    const matched = existingByCredId.get(conn.credentialId) ?? metaMatch
    const accountId = matched?.accountId ?? makeCredentialAccountId(conn.credentialId)
    claimedAccountIds.add(accountId)
    const accountDir = matched?.accountDir ?? conn.metaAccountDir ?? (conn.isolated ? conn.allocatedDir : undefined)
    let rotatedKey = false
    if (conn.resolvedKey !== undefined) {
      connectKeys.set(accountId, conn.resolvedKey)
      const hydrated = opts.hydratedKeys.get(accountId)
      if (hydrated === undefined) {
        scrubAccountIds.push(accountId)
        secretsHydrated = true
      } else if (hydrated !== conn.resolvedKey) {
        secretRotated = true
        rotatedKey = true
      }
    } else if (conn.resolveFailed === true) {
      // A transient host resolve failure must not evict a live hydrated key:
      // the next successful reconcile still compares against it for rotation.
      const hydrated = opts.hydratedKeys.get(accountId)
      if (hydrated !== undefined) connectKeys.set(accountId, hydrated)
    }
    const authStatus: AccountAuthStatus | undefined =
      conn.oauthBinaryKind === "external"
        ? (matched === undefined ? "pending-login" : matched.authStatus)
        : rotatedKey
          ? "verified"
          : matched?.authStatus
    syncedAccounts.push({
      accountId,
      label: conn.label.trim() || matched?.label || `${snapshot.displayName} (${accountId.slice(-6)})`,
      recordedAt: matched?.recordedAt ?? opts.recordedAt,
      oauthBinaryKind: conn.oauthBinaryKind,
      ...(authStatus === undefined ? {} : { authStatus }),
      ownership: { kind: "opencode-connect", credentialId: conn.credentialId },
      ...(accountDir === undefined ? {} : { accountDir }),
    })
    if (conn.credentialId === snapshot.activeCredentialId) {
      activeCredAccountId = accountId
      activeCredIsNew = !existingByCredId.has(conn.credentialId)
    }
  }

  const activeCredIds = new Set(snapshot.connections.map((entry) => entry.credentialId))
  const removedAccounts = existingAccounts.filter((entry) => {
    const credentialId = connectCredentialIdOf(entry)
    return credentialId !== undefined && !activeCredIds.has(credentialId) && !claimedAccountIds.has(entry.accountId)
  })
  const preservedLocal = existingAccounts.filter(
    (entry) => connectCredentialIdOf(entry) === undefined && !claimedAccountIds.has(entry.accountId),
  )
  const nextAccounts = [...preservedLocal, ...syncedAccounts]
  const existingActive = prev?.activeAccountId === undefined ? undefined : existingByAccountId.get(prev.activeAccountId)
  const keepLocalActive =
    !opts.preferOpenCodeActive && !activeCredIsNew &&
    existingActive !== undefined && connectCredentialIdOf(existingActive) === undefined &&
    nextAccounts.some((entry) => entry.accountId === existingActive.accountId)
  const nextActiveAccountId = keepLocalActive && existingActive !== undefined
    ? existingActive.accountId
    : activeCredAccountId ??
      (prev?.activeAccountId !== undefined && nextAccounts.some((entry) => entry.accountId === prev.activeAccountId)
        ? prev.activeAccountId
        : nextAccounts[0]?.accountId)
  const removedOnlyExternal =
    prev?.state === "signed-in" && removedAccounts.length > 0 &&
    removedAccounts.every((entry) => entry.oauthBinaryKind === "external")
  const hasVerifiedAccount = nextAccounts.some((entry) => accountAuthStatusOf(entry) === "verified")
  const nextState: "signed-in" | "signed-out" =
    hasVerifiedAccount || removedOnlyExternal ? "signed-in" : "signed-out"
  const membershipOrAuthChanged =
    secretRotated ||
    (prev?.state ?? "signed-out") !== nextState ||
    prev?.activeAccountId !== nextActiveAccountId ||
    !sameAccountList(existingAccounts, nextAccounts, false)
  const metadataChanged = !sameAccountList(existingAccounts, nextAccounts, true)
  const write = !membershipOrAuthChanged && !metadataChanged
    ? undefined
    : (nextEpoch: number): AuthStateDocument => ({
      v: 1,
      harness: snapshot.harnessId,
      state: nextState,
      authEpoch: membershipOrAuthChanged ? nextEpoch : (prev?.authEpoch ?? 0),
      recordedAt: opts.recordedAt,
      ...(nextActiveAccountId === undefined ? {} : { activeAccountId: nextActiveAccountId }),
      ...(nextAccounts.length > 0 ? { accounts: nextAccounts } : {}),
    })

  return {
    write,
    membershipOrAuthChanged,
    externalEpochAdvanced,
    prevEpoch: prev?.authEpoch ?? 0,
    removedAccounts,
    connectKeys,
    scrubAccountIds,
    secretRotated,
    secretsHydrated,
  }
}
