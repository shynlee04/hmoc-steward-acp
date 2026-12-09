// Recorded per-Harness sign-in KV document (`auth-state/<harnessId>`): honesty
// about auth without storing credential material (MH-25, REQ-HARN-08).
// Uses `type` aliases (not `interface`) to satisfy Schema.Json for ctx.storage.
import { createScopedLockPool } from "../core/scoped-lock"
import { isWindowsPlatform, pathFor } from "../cross-os-platform"
import { REGISTERED_PROFILES, type IsolatedMountLayout } from "../harness-profile"
import { isPlainRecord } from "../protocol/plain-record"
import { sanitizeUrlsInText } from "./native-observation-format"

export type OAuthBinaryKind = "agy-cli" | "agy-par" | "vendor-cli" | "api-key" | "external"
export type AccountAuthStatus = "verified" | "pending-login" | "auth-failed"

export const isOAuthBinaryKind = (value: unknown): value is OAuthBinaryKind =>
  value === "agy-cli" || value === "agy-par" || value === "vendor-cli" || value === "api-key" || value === "external"

const isAccountAuthStatus = (value: unknown): value is AccountAuthStatus =>
  value === "verified" || value === "pending-login" || value === "auth-failed"

export type AccountOwnership =
  | { readonly kind: "opencode-connect"; readonly credentialId: string }
  | { readonly kind: "steward-local" }

export type AuthAccountRecord = {
  readonly accountId: string
  readonly label: string
  readonly recordedAt: string
  readonly accountDir?: string
  readonly oauthBinaryKind?: OAuthBinaryKind
  readonly authStatus?: AccountAuthStatus
  readonly ownership: AccountOwnership
}

export const accountAuthStatusOf = (record: AuthAccountRecord): AccountAuthStatus =>
  record.authStatus ?? "verified"

export const resolveActiveAuthAccountId = (doc: AuthStateDocument | undefined): string | undefined => {
  if (doc?.activeAccountId === undefined) return undefined
  if (doc.accounts === undefined) return doc.state === "signed-in" ? doc.activeAccountId : undefined
  const active = doc.accounts.find((entry) => entry.accountId === doc.activeAccountId)
  if (active === undefined) return undefined
  if (doc.state === "signed-in") return active.accountId
  // Pending-login and auth-failed accounts stay targeted so retries and
  // probes hit that account instead of silently falling back to ambient CLI.
  return active.authStatus === "pending-login" || active.authStatus === "auth-failed" ? active.accountId : undefined
}

export const connectCredentialIdOf = (record: AuthAccountRecord): string | undefined =>
  record.ownership.kind === "opencode-connect" ? record.ownership.credentialId : undefined

export const ownershipOfCredential = (credentialId: string | undefined): AccountOwnership => {
  const trimmed = credentialId?.trim()
  return trimmed === undefined || trimmed === ""
    ? { kind: "steward-local" }
    : { kind: "opencode-connect", credentialId: trimmed }
}

export type AuthJournalSink = (row: Record<string, unknown>) => void

export const boundedJournalMessage = (error: unknown): string =>
  sanitizeUrlsInText(error instanceof Error ? error.message : String(error)).slice(0, 300)

export type AuthStateDocument = {
  readonly v: 1
  readonly harness: string
  readonly state: "signed-in" | "signed-out"
  readonly recordedAt: string
  readonly authEpoch: number
  readonly activeAccountId?: string
  readonly accounts?: readonly AuthAccountRecord[]
}

const AUTH_STATE_PREFIX = "auth-state/"
const authStateKey = (harnessId: string): string => `${AUTH_STATE_PREFIX}${harnessId}`

// Tier 1 serializes whole auth workflows (start/complete/logout/reconcile)
// per Harness; Tier 2 serializes the KV read-merge-write itself. Callers
// always take Tier 1 before Tier 2, so the hierarchy cannot deadlock.
const authWorkflowLocks = createScopedLockPool()
const authWriteLocks = createScopedLockPool()
const scopedFallbackEpochs = new Map<string, Map<string, number>>()
const weakFallbackEpochs = new WeakMap<object, Map<string, number>>()

export const isSafeAccountDirSegment = (segment: string): boolean =>
  segment !== "" &&
  segment !== "." &&
  segment !== ".." &&
  !segment.includes("/") &&
  !segment.includes("\\") &&
  !/[\0\p{Cc}]/u.test(segment)

const parseOwnership = (rawOwnership: unknown, legacyCredentialId: unknown): AccountOwnership | undefined => {
  let legacy: string | undefined
  if (legacyCredentialId !== undefined) {
    if (typeof legacyCredentialId !== "string" || legacyCredentialId.trim() === "") return undefined
    legacy = legacyCredentialId
  }
  if (rawOwnership === undefined) {
    // Backward-compatible pre-Wave-3 KV row: a credential id means the
    // host owns it, absence means Steward-local.
    return legacy === undefined ? { kind: "steward-local" } : { kind: "opencode-connect", credentialId: legacy }
  }
  if (!isPlainRecord(rawOwnership)) return undefined
  const kind = Reflect.get(rawOwnership, "kind")
  if (kind === "steward-local") return legacy === undefined ? { kind: "steward-local" } : undefined
  if (kind !== "opencode-connect") return undefined
  const credentialId = Reflect.get(rawOwnership, "credentialId")
  if (typeof credentialId !== "string" || credentialId.trim() === "") return undefined
  if (legacy !== undefined && legacy !== credentialId) return undefined
  return { kind: "opencode-connect", credentialId }
}

// "default" is reserved for the ambient (undefined) account everywhere
// (engine pool slots, granular denies, switch planner) — a named account
// with that id would alias the ambient CLI. ":" and control chars are
// rejected because secret-store keys join fields with delimiters.
const isValidAccountId = (accountId: string): boolean =>
  accountId.trim() !== "" &&
  accountId === accountId.trim() &&
  accountId !== "default" &&
  !/[:\u0000-\u001f\u007f]/.test(accountId)

const parseAccountRecord = (raw: unknown): AuthAccountRecord | undefined => {
  if (!isPlainRecord(raw)) return undefined
  const accountId = Reflect.get(raw, "accountId")
  const label = Reflect.get(raw, "label")
  const recordedAt = Reflect.get(raw, "recordedAt")
  const accountDir = Reflect.get(raw, "accountDir")
  const oauthBinaryKind = Reflect.get(raw, "oauthBinaryKind")
  const authStatus = Reflect.get(raw, "authStatus")
  const ownership = parseOwnership(Reflect.get(raw, "ownership"), Reflect.get(raw, "credentialId"))
  if (typeof accountId !== "string" || !isValidAccountId(accountId)) return undefined
  if (typeof label !== "string" || label.trim() === "") return undefined
  if (typeof recordedAt !== "string" || recordedAt.trim() === "") return undefined
  if (accountDir !== undefined && (typeof accountDir !== "string" || !isSafeAccountDirSegment(accountDir))) return undefined
  if (oauthBinaryKind !== undefined && !isOAuthBinaryKind(oauthBinaryKind)) return undefined
  if (authStatus !== undefined && !isAccountAuthStatus(authStatus)) return undefined
  if (ownership === undefined) return undefined
  return {
    accountId,
    label,
    recordedAt,
    ...(typeof accountDir === "string" ? { accountDir } : {}),
    ...(oauthBinaryKind === undefined ? {} : { oauthBinaryKind }),
    ...(authStatus === undefined ? {} : { authStatus }),
    ownership,
  }
}

// Strict boundary decode: a record that fails shape or names another
// Harness is undecodable — read back as absent (unknown sign-in state),
// never trusted into a `signed-in` verdict. Missing `authEpoch` on legacy
// `v: 1` records defaults to `0`; unknown fields are tolerated without
// throwing while keeping stored documents free of credentials (RC-01).
export const parseAuthState = (raw: unknown): AuthStateDocument | undefined => {
  if (!isPlainRecord(raw)) return undefined
  const v = Reflect.get(raw, "v")
  const harness = Reflect.get(raw, "harness")
  const state = Reflect.get(raw, "state")
  const recordedAt = Reflect.get(raw, "recordedAt")
  const rawEpoch = Reflect.get(raw, "authEpoch")
  const rawActive = Reflect.get(raw, "activeAccountId")
  const rawAccounts = Reflect.get(raw, "accounts")
  if (v !== 1) return undefined
  if (typeof harness !== "string" || harness === "") return undefined
  if (state !== "signed-in" && state !== "signed-out") return undefined
  if (typeof recordedAt !== "string") return undefined
  let authEpoch = 0
  if (rawEpoch !== undefined) {
    if (typeof rawEpoch !== "number" || !Number.isSafeInteger(rawEpoch) || rawEpoch < 0) return undefined
    authEpoch = rawEpoch
  }
  let accounts: AuthAccountRecord[] | undefined
  if (rawAccounts !== undefined) {
    if (!Array.isArray(rawAccounts)) return undefined
    accounts = []
    for (const entry of rawAccounts) {
      // Fail closed (locked by wave3a): any malformed record — including a
      // legacy reserved "default" id — discards the whole document rather
      // than presenting a partial account set as authoritative.
      const parsed = parseAccountRecord(entry)
      if (parsed === undefined) return undefined
      accounts.push(parsed)
    }
  }
  const activeAccountId =
    typeof rawActive === "string" && isValidAccountId(rawActive) &&
    (accounts === undefined || accounts.some((entry) => entry.accountId === rawActive))
      ? rawActive
      : undefined
  return {
    v: 1,
    harness,
    state,
    recordedAt,
    authEpoch,
    ...(activeAccountId === undefined ? {} : { activeAccountId }),
    ...(accounts === undefined ? {} : { accounts }),
  }
}

export interface AuthStateStorage {
  readonly get?: (key: string) => Promise<unknown>
  readonly set: (key: string, value: AuthStateDocument) => Promise<void>
  readonly lockScope?: string
}

const fallbackEpochsFor = (storage: AuthStateStorage): Map<string, number> => {
  const scope = storage.lockScope
  if (typeof scope === "string" && scope !== "") {
    let perHarness = scopedFallbackEpochs.get(scope)
    if (perHarness === undefined) scopedFallbackEpochs.set(scope, (perHarness = new Map()))
    return perHarness
  }
  let perHarness = weakFallbackEpochs.get(storage)
  if (perHarness === undefined) weakFallbackEpochs.set(storage, (perHarness = new Map()))
  return perHarness
}

export const withAuthHarnessLock = <T>(
  storage: Pick<AuthStateStorage, "lockScope"> & object,
  harnessId: string,
  fn: () => Promise<T>,
): Promise<T> => authWorkflowLocks.run(storage, harnessId, fn)

export const readAuthState = async (
  storage: { readonly get?: (key: string) => Promise<unknown> },
  harnessId: string,
): Promise<AuthStateDocument | undefined> => {
  if (typeof storage.get !== "function") return undefined
  const doc = parseAuthState(await storage.get(authStateKey(harnessId)))
  return doc?.harness === harnessId ? doc : undefined
}

const enqueueAuthMutation = (
  storage: AuthStateStorage,
  harnessId: string,
  build: (prior: AuthStateDocument | undefined, nextEpoch: number) => AuthStateDocument | undefined,
  minEpoch?: number,
): Promise<AuthStateDocument | undefined> =>
  authWriteLocks.run(storage, harnessId, async () => {
    const key = authStateKey(harnessId)
    let prior: AuthStateDocument | undefined
    if (typeof storage.get === "function") {
      try {
        const parsed = parseAuthState(await storage.get(key))
        if (parsed && parsed.harness === harnessId) prior = parsed
      } catch {
        // Fallback to in-memory epoch tracking when get fails
      }
    }
    const perStorage = fallbackEpochsFor(storage)
    const prevEpoch = prior?.authEpoch ?? 0
    const trackedEpoch = perStorage.get(harnessId) ?? 0
    // A successfully read document is authoritative; the in-memory tracker
    // only supplies monotonicity when the KV read is absent or failed.
    const baseEpoch = prior === undefined ? Math.max(prevEpoch, trackedEpoch) : prevEpoch
    const nextEpoch =
      typeof minEpoch === "number" && Number.isSafeInteger(minEpoch) && minEpoch > baseEpoch
        ? minEpoch
        : baseEpoch + 1
    const doc = build(prior, nextEpoch)
    if (doc === undefined) return prior
    await storage.set(key, doc)
    perStorage.set(harnessId, doc.authEpoch)
    return doc
  })

const enqueueAuthWrite = (
  storage: AuthStateStorage,
  harnessId: string,
  build: (prior: AuthStateDocument | undefined, nextEpoch: number) => AuthStateDocument,
  minEpoch?: number,
): Promise<AuthStateDocument> =>
  enqueueAuthMutation(storage, harnessId, build, minEpoch).then((doc) => {
    if (doc === undefined) throw new Error(`${harnessId}: auth-state write returned no document`)
    return doc
  })

export const reconcileAuthState = (
  storage: AuthStateStorage,
  harnessId: string,
  mutate: (prior: AuthStateDocument | undefined, nextEpoch: number) => AuthStateDocument | undefined,
): Promise<AuthStateDocument | undefined> => enqueueAuthMutation(storage, harnessId, mutate)

export const recordAuthState = (
  storage: AuthStateStorage,
  harnessId: string,
  state: AuthStateDocument["state"],
  minEpoch?: number,
): Promise<AuthStateDocument> =>
  enqueueAuthWrite(
    storage,
    harnessId,
    (prior, nextEpoch) => ({
      v: 1,
      harness: harnessId,
      state,
      recordedAt: new Date().toISOString(),
      authEpoch: nextEpoch,
      ...(prior?.activeAccountId === undefined ? {} : { activeAccountId: prior.activeAccountId }),
      ...(prior?.accounts === undefined ? {} : { accounts: prior.accounts }),
    }),
    minEpoch,
  )

export const addOrActivateAccount = (
  storage: AuthStateStorage,
  harnessId: string,
  account: AuthAccountRecord,
): Promise<AuthStateDocument> => {
  if (!isValidAccountId(account.accountId)) {
    throw new Error(`${harnessId}: invalid accountId "${account.accountId}" — "default" is reserved for the ambient account and ":"/control characters are not allowed`)
  }
  return enqueueAuthWrite(storage, harnessId, (prior, nextEpoch) => {
    const existing = (prior?.accounts ?? []).filter((entry) => entry.accountId !== account.accountId)
    return {
      v: 1,
      harness: harnessId,
      state: "signed-in",
      recordedAt: account.recordedAt,
      authEpoch: nextEpoch,
      activeAccountId: account.accountId,
      accounts: [...existing, account],
    }
  })
}

export const switchActiveAccount = (
  storage: AuthStateStorage,
  harnessId: string,
  accountId: string,
): Promise<AuthStateDocument> =>
  enqueueAuthWrite(storage, harnessId, (prior, nextEpoch) => {
    const accounts = prior?.accounts ?? []
    if (!accounts.some((entry) => entry.accountId === accountId)) {
      throw new Error(`${harnessId}: unknown account "${accountId}"`)
    }
    const hasVerified = accounts.some((entry) => accountAuthStatusOf(entry) === "verified")
    return {
      v: 1,
      harness: harnessId,
      state: hasVerified ? "signed-in" : "signed-out",
      recordedAt: new Date().toISOString(),
      authEpoch: nextEpoch,
      activeAccountId: accountId,
      accounts,
    }
  })

export const setAccountAuthStatus = (
  storage: AuthStateStorage,
  harnessId: string,
  accountId: string,
  authStatus: AccountAuthStatus,
  options?: { readonly bumpEpoch?: boolean; readonly minEpoch?: number },
): Promise<AuthStateDocument | undefined> =>
  enqueueAuthMutation(storage, harnessId, (prior, nextEpoch) => {
    const existing = prior?.accounts ?? []
    const idx = existing.findIndex((entry) => entry.accountId === accountId)
    if (idx < 0 || prior === undefined) return undefined
    const nextAccounts = existing.map((entry, i) => (i === idx ? { ...entry, authStatus } : entry))
    const hasVerified = nextAccounts.some((entry) => accountAuthStatusOf(entry) === "verified")
    const nextState: AuthStateDocument["state"] = hasVerified ? "signed-in" : "signed-out"
    const stateChanged = prior.state !== nextState
    // Effective-status transitions bump the epoch only for the ACTIVE
    // account (or when overall state flips): a sibling flip must not
    // recycle unrelated healthy slots via the harness-wide epoch, and a
    // legacy undefined status already reads as "verified".
    const statusChanged = accountAuthStatusOf(existing[idx]!) !== authStatus
    const transitionBumpsEpoch = stateChanged || (statusChanged && prior.activeAccountId === accountId)
    const epoch =
      options?.bumpEpoch === false
        ? prior.authEpoch
        : options?.bumpEpoch === true || transitionBumpsEpoch
          ? nextEpoch
          : prior.authEpoch
    if (existing[idx]!.authStatus === authStatus && !stateChanged && epoch === prior.authEpoch) return undefined
    return { ...prior, state: nextState, authEpoch: epoch, recordedAt: new Date().toISOString(), accounts: nextAccounts }
  }, options?.minEpoch)

export const removeAccountAndRecordSignOut = (
  storage: AuthStateStorage,
  harnessId: string,
  accountId?: string,
): Promise<AuthStateDocument> =>
  enqueueAuthWrite(storage, harnessId, (prior, nextEpoch) => {
    const existing = prior?.accounts ?? []
    const remaining =
      accountId === undefined ? [] : existing.filter((entry) => entry.accountId !== accountId)
    const nextActive =
      accountId === undefined
        ? undefined
        : prior?.activeAccountId === accountId
          ? remaining[0]?.accountId
          : prior?.activeAccountId
    const hasVerified = remaining.some((entry) => accountAuthStatusOf(entry) === "verified")
    return {
      v: 1,
      harness: harnessId,
      state: nextActive !== undefined && hasVerified ? "signed-in" : "signed-out",
      recordedAt: new Date().toISOString(),
      authEpoch: nextEpoch,
      ...(nextActive === undefined ? {} : { activeAccountId: nextActive }),
      ...(remaining.length === 0 ? {} : { accounts: remaining }),
    }
  })

export const renameAccount = async (
  storage: AuthStateStorage,
  harnessId: string,
  accountId: string,
  label: string,
): Promise<AuthAccountRecord> => {
  const trimmed = label.trim()
  if (trimmed === "" || /[\0\p{Cc}]/u.test(trimmed)) {
    throw new Error(`${harnessId}: account label must be a non-empty string without control characters`)
  }
  let updatedAccount: AuthAccountRecord | undefined
  await enqueueAuthWrite(storage, harnessId, (prior) => {
    const existing = prior?.accounts ?? []
    const idx = existing.findIndex((entry) => entry.accountId === accountId)
    if (idx < 0 || prior === undefined) {
      throw new Error(`${harnessId}: unknown account "${accountId}"`)
    }
    const nextAccount: AuthAccountRecord = { ...existing[idx]!, label: trimmed }
    updatedAccount = nextAccount
    const nextAccounts = existing.map((entry, i) => (i === idx ? nextAccount : entry))
    return {
      ...prior,
      accounts: nextAccounts,
    }
  })
  if (updatedAccount === undefined) throw new Error(`${harnessId}: unknown account "${accountId}"`)
  return updatedAccount
}

export const resolveAccountDirFor = (
  doc: AuthStateDocument | undefined,
  accountId: string | undefined,
  accountsRoot: string,
  platform?: string,
): string | undefined => {
  if (doc === undefined || accountId === undefined) return undefined
  const active = (doc.accounts ?? []).find((entry) => entry.accountId === accountId)
  if (active?.accountDir === undefined || !isSafeAccountDirSegment(active.accountDir)) return undefined
  return pathFor(platform).join(accountsRoot, active.accountDir)
}

export type IsolatedAccountMount =
  | { readonly ok: true; readonly env: Readonly<Record<string, string>>; readonly extraArgs?: readonly string[] }
  | { readonly ok: false; readonly reason: string }

export const resolveIsolatedAccountMount = (input: {
  readonly harnessId: string
  readonly accountDir: string | undefined
  readonly mountLayout?: IsolatedMountLayout
  readonly oauthBinaryKind?: OAuthBinaryKind
  readonly runningAgyBinaryKind?: "agy-cli" | "agy-par"
  readonly runningBinaryLabel?: string
  readonly accountLabel?: string
  readonly platform?: string
}): IsolatedAccountMount => {
  const { harnessId, accountDir } = input
  if (accountDir === undefined) return { ok: true, env: {} }
  const p = pathFor(input.platform)
  const winEnv: Readonly<Record<string, string>> = isWindowsPlatform(input.platform)
    ? { APPDATA: p.join(accountDir, "appdata"), LOCALAPPDATA: p.join(accountDir, "localappdata") }
    : {}
  const xdgEnv = { XDG_CONFIG_HOME: p.join(accountDir, "config"), XDG_DATA_HOME: p.join(accountDir, "data"), ...winEnv }
  const layout = input.mountLayout ?? REGISTERED_PROFILES.find((entry) => entry.id === harnessId)?.accountIsolation?.mountLayout
  if (layout === undefined) return { ok: true, env: xdgEnv }
  if (layout.mode === "claude-config-dir") return { ok: true, env: { CLAUDE_CONFIG_DIR: accountDir, ...winEnv } }
  if (layout.mode === "copilot-home-xdg") return { ok: true, env: { COPILOT_HOME: accountDir, ...xdgEnv } }
  if (layout.mode === "cursor-grok-xdg") return { ok: true, env: { CURSOR_CONFIG_DIR: accountDir, GROK_HOME: accountDir, ...xdgEnv } }
  if (layout.mode === "xdg-all") {
    return { ok: true, env: xdgEnv, ...(layout.extraArgs?.length ? { extraArgs: layout.extraArgs } : {}) }
  }
  const _exhaustive: "agy-dual" = layout.mode
  void _exhaustive
  const running = input.runningAgyBinaryKind ?? "agy-cli"
  const stored = input.oauthBinaryKind
  if ((stored === "agy-cli" && running === "agy-par") || (stored === "agy-par" && running === "agy-cli")) {
    const acct = input.accountLabel ?? "active account"
    const binNote = input.runningBinaryLabel ? ` (${input.runningBinaryLabel})` : ""
    return {
      ok: false,
      reason: `${harnessId}: account "${acct}" was signed in with "${stored}" OAuth storage, which conflicts with the active "${running}" binary${binNote}. Switch the Antigravity binary back to "${stored}" or reconnect this account via /connect or /acp-harnesses.`,
    }
  }
  if (running === "agy-par") return { ok: true, env: { GEMINI_HOME: accountDir, AGY_ACP_FORCE_FILE_STORAGE: "1", ...winEnv } }
  return {
    ok: true,
    env: { ...winEnv },
    extraArgs: ["--gemini-dir", accountDir, ...(layout.xdgDataSuffix ? ["--app-data-dir", layout.xdgDataSuffix] : [])],
  }
}
