import { randomUUID } from "node:crypto"
import { spawn as bunSpawn } from "bun"
import { scrubSpawnEnv, stripLoaderEnv } from "../acp"
import {
  isWindowsPlatform, normalizeSpawnArgv, pathFor,
  resolveCrossOsEnv, terminateSubprocess, type CrossOsEnv,
} from "../cross-os-platform"
import { prepareProfileLaunchEnv, resolveLaunchCommandProcessor } from "../engine-launch"
import type { HarnessProfile } from "../harness-profile-types"
import type { ProviderAccountView } from "../protocol/provider-rpc"
import { createAccountDirOps, type AccountDirFs } from "./account-dir-ops"
import {
  addOrActivateAccount, connectCredentialIdOf, ownershipOfCredential, readAuthState, removeAccountAndRecordSignOut,
  renameAccount as renameStoredAccount, resolveIsolatedAccountMount, switchActiveAccount, withAuthHarnessLock,
  type AccountOwnership, type AuthAccountRecord, type AuthJournalSink, type AuthStateDocument, type AuthStateStorage, type OAuthBinaryKind,
} from "./harness-auth-state"
import {
  formatShellCmd, probeManualAccountAuth, resolveManualSignInCommand, type ManualAccountAuthProber,
} from "./oauth-login-probe"
import { defaultAcpLogout, executeProfileSignOut, type AcpLogoutRunner, type CliLogoutRunner } from "./oauth-signout"
import type { ProviderSettingsStore } from "./provider-settings-store"

export type { AcpLogoutRunner, CliLogoutRunner }

export interface AuthSpawnResult {
  readonly pid?: number
  readonly stdin?: { write(chunk: string): unknown; end(): unknown }
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  readonly exited: Promise<number | null>
  kill(signal?: number | NodeJS.Signals): void
}

export type AuthProcessSpawner = (input: { readonly argv: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) => AuthSpawnResult
export type OAuthAccountFs = AccountDirFs

export interface AuthStartResult {
  readonly attemptId: string
  readonly harnessId: string
  readonly mode: "auto" | "code" | "command" | "key" | "external"
  readonly status: "pending" | "signed-in"
  readonly url?: string
  readonly instructions?: string
  readonly command?: readonly string[]
  readonly copyCommand?: string
  readonly account?: ProviderAccountView
}

export interface AuthStartInput {
  readonly harnessId: string
  readonly methodId?: string
  readonly label?: string
  readonly apiKey?: string
  readonly isolatedProfile?: boolean
  readonly credentialId?: string
}

export interface OAuthIntegrationController {
  start(input: AuthStartInput): Promise<AuthStartResult>
  complete(input: { readonly harnessId: string; readonly attemptId: string; readonly codeOrRedirect?: string }): Promise<ProviderAccountView>
  cancel(input: { readonly harnessId: string; readonly attemptId?: string }): Promise<boolean>
  switchAccount(input: { readonly harnessId: string; readonly accountId: string }): Promise<ProviderAccountView>
  renameAccount(input: { readonly harnessId: string; readonly accountId: string; readonly label: string }): Promise<ProviderAccountView>
  logout(input: { readonly harnessId: string; readonly accountId?: string; readonly authority?: LogoutAuthority }): Promise<boolean>
  cleanupRemovedConnectAccount(harnessId: string, account: AuthAccountRecord): Promise<void>
  dispose(): Promise<void>
  accountsRootFor(harnessId: string): string
}

// Who asked for the sign-out decides what may be removed: the host's own
// OAuth revoke may tear down a `/connect` account; the user surface must
// fail closed on host-owned accounts (plugins have no `credential.remove`).
export type LogoutAuthority = { readonly kind: "user-surface" } | { readonly kind: "integration-revoke" }

interface PendingAttempt {
  readonly attemptId: string; readonly harnessId: string; readonly accountId: string; readonly label: string
  readonly accountDir?: string; readonly oauthBinaryKind: OAuthBinaryKind; readonly ownership: AccountOwnership
  readonly mode: AuthStartResult["mode"]; readonly submitCode?: (code: string) => Promise<void>
  readonly markCommitted?: () => void; readonly abortCleanup: () => Promise<void>
}

const URL_LINE_RE = /https:\/\/[^\s"'<>]+/
const URL_COMPLETE_RE = /(https:\/\/[^\s"'<>]+)(?=[\s"'<>])/
const DEFAULT_START_TIMEOUT_MS = 15_000
const DEFAULT_COMPLETE_TIMEOUT_MS = 30_000

const defaultSpawner: AuthProcessSpawner = ({ argv, cwd, env }) => {
  const proc = bunSpawn([...argv], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  return {
    pid: proc.pid,
    stdin: { write: (chunk) => proc.stdin.write(chunk), end: () => proc.stdin.end() },
    stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: (signal) => proc.kill(signal),
  }
}

const readStreamUntilUrl = async (streams: readonly ReadableStream<Uint8Array>[], timeoutMs: number): Promise<string | undefined> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const decoder = new TextDecoder()
  let found: string | undefined
  let onAbort!: () => void
  const abortPromise = new Promise<{ readonly done: true; readonly value: undefined }>((resolve) => {
    onAbort = () => resolve({ done: true, value: undefined })
    controller.signal.addEventListener("abort", onAbort, { once: true })
  })
  const captureUrl = (url: string): void => {
    found = url
    controller.abort()
  }
  const readOne = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = stream.getReader()
    let buffer = ""
    try {
      while (!controller.signal.aborted && found === undefined) {
        const next = await Promise.race([reader.read(), abortPromise])
        if (next.done) {
          const eofMatch = URL_LINE_RE.exec(buffer + decoder.decode())
          if (eofMatch !== null) captureUrl(eofMatch[0])
          break
        }
        buffer += decoder.decode(next.value, { stream: true })
        const match = URL_COMPLETE_RE.exec(buffer)
        if (match?.[1] !== undefined) { captureUrl(match[1]); break }
        if (buffer.length > 8_192) {
          const keep = buffer.lastIndexOf("https://")
          buffer = keep >= 0 && buffer.length - keep <= 4_096 ? buffer.slice(keep) : buffer.slice(-2_048)
        }
      }
    } catch { /* Ignore aborted stream reads. */ } finally { reader.releaseLock() }
  }
  try {
    await Promise.all(streams.map(readOne))
    return found
  } finally {
    clearTimeout(timer)
    controller.signal.removeEventListener("abort", onAbort)
  }
}

const toAccountView = (record: AuthAccountRecord, activeAccountId: string | undefined): ProviderAccountView => ({
  accountId: record.accountId, label: record.label, active: record.accountId === activeAccountId,
  recordedAt: record.recordedAt, ownership: record.ownership.kind,
  ...(record.authStatus === undefined ? {} : { authStatus: record.authStatus }),
})
export const canonicalApiKeyVar = (profile: HarnessProfile, target?: { readonly resolvedBin?: string; readonly platform: string }): string =>
  (target === undefined ? undefined : profile.accountIsolation?.resolveApiKeyEnvVar?.(target)) ??
  profile.accountIsolation?.canonicalEnvVar ?? `${profile.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`
export const allAccountSecretKeys = (profile: HarnessProfile): readonly string[] =>
  [...new Set([canonicalApiKeyVar(profile), ...(profile.accountIsolation?.envVars ?? [])])]

export const createOAuthIntegrationController = (deps: {
  readonly profiles: readonly HarnessProfile[]
  readonly storage: AuthStateStorage
  readonly settingsStore: ProviderSettingsStore
  readonly cwd: string
  readonly resolveBinary: (harnessId: string) => string | null
  readonly onAuthChanged: (harnessId: string, authEpoch: number) => Promise<void>
  readonly syncLaunchCache?: (harnessId: string, doc: AuthStateDocument | undefined) => Promise<void>
  readonly onAccountSwitched?: (harnessId: string, accountId: string) => Promise<void>
  readonly accountsRoot?: string
  readonly osEnv?: CrossOsEnv
  readonly fs?: OAuthAccountFs
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly spawnProcess?: AuthProcessSpawner
  readonly runAcpLogout?: AcpLogoutRunner
  readonly runCliLogout?: CliLogoutRunner
  readonly probeManualAuth?: ManualAccountAuthProber
  readonly startTimeoutMs?: number
  readonly completeTimeoutMs?: number
  readonly bridgeJournal?: AuthJournalSink
}): OAuthIntegrationController => {
  const osEnv = deps.osEnv ?? resolveCrossOsEnv()
  const p = pathFor(osEnv.platform)
  const accountDirs = createAccountDirOps({
    osEnv, caller: "oauth-integration", profiles: deps.profiles,
    ...(deps.accountsRoot === undefined ? {} : { accountsRoot: deps.accountsRoot }),
    ...(deps.fs === undefined ? {} : { fs: deps.fs }),
    ...(deps.bridgeJournal === undefined ? {} : { bridgeJournal: deps.bridgeJournal }),
  })
  const spawner = deps.spawnProcess ?? defaultSpawner
  const acpLogout = deps.runAcpLogout ?? defaultAcpLogout
  const verifyManualAuth = deps.probeManualAuth ?? probeManualAccountAuth
  const startTimeoutMs = deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
  const completeTimeoutMs = deps.completeTimeoutMs ?? DEFAULT_COMPLETE_TIMEOUT_MS
  const pendingAttempts = new Map<string, PendingAttempt>()

  const profileFor = (harnessId: string): HarnessProfile => {
    const profile = deps.profiles.find((entry) => entry.id === harnessId)
    if (profile === undefined) throw new Error(`Unknown harness "${harnessId}"`)
    return profile
  }
  const scrubbedEnv = (profile: HarnessProfile): Record<string, string> => stripLoaderEnv(scrubSpawnEnv({ ...(deps.baseEnv ?? process.env) }, profile.dialect))
  const stopProc = (proc: AuthSpawnResult): Promise<unknown> =>
    terminateSubprocess(proc, { graceMs: 500, ctx: osEnv }).catch(() => undefined)
  const commitAccount = async (harnessId: string, record: AuthAccountRecord): Promise<ProviderAccountView> => {
    const doc = await addOrActivateAccount(deps.storage, harnessId, record)
    await deps.syncLaunchCache?.(harnessId, doc)
    await deps.onAuthChanged(harnessId, doc.authEpoch)
    return toAccountView(record, doc.activeAccountId)
  }
  const cleanupAccountArtifacts = async (profile: HarnessProfile, account: AuthAccountRecord): Promise<void> => {
    for (const secretKey of allAccountSecretKeys(profile)) {
      await deps.settingsStore.removeAccountSecret(profile.id, account.accountId, secretKey).catch(accountDirs.onCleanupError(profile.id, "remove-account-secret", account.accountId))
    }
    if (account.accountDir === undefined) return
    const accountDir = p.join(accountDirs.accountsRootFor(profile.id), account.accountDir)
    const bin = deps.resolveBinary(profile.id) ?? undefined
    await executeProfileSignOut({
      profile, account, accountDir, resolvedBin: bin, cwd: deps.cwd, osEnv, baseEnv: scrubbedEnv(profile),
      runAcpLogout: acpLogout, ...(deps.runCliLogout === undefined ? {} : { runCliLogout: deps.runCliLogout }),
      onCleanupError: accountDirs.onCleanupError,
    })
    await accountDirs.removeIsolatedAccountDirSafe(profile.id, accountDir, { accountId: account.accountId })
  }

  const startInteractiveOAuth = async (
    profile: HarnessProfile, accountId: string, label: string, attemptId: string, ownership: AccountOwnership, isolated: boolean,
  ): Promise<{ readonly result: AuthStartResult; readonly attempt: PendingAttempt }> => {
    const oauthSpec = profile.accountIsolation?.interactiveOAuth
    if (oauthSpec === undefined) throw new Error(`${profile.dialect.displayName} does not declare interactive OAuth`)
    const bin = deps.resolveBinary(profile.id) ?? profile.launch.defaultCommand
    if (bin === undefined) throw new Error(`${profile.dialect.displayName} login binary is not configured or installed`)
    const accountDir = isolated ? await accountDirs.ensureIsolatedAccountDir(profile.id, accountId) : undefined
    let proc: AuthSpawnResult | undefined
    let committed = false
    const cleanupDir = async (): Promise<void> => {
      if (!committed && accountDir !== undefined) await accountDirs.removeIsolatedAccountDirSafe(profile.id, accountDir, { accountId })
    }
    try {
      const mountLayout = profile.accountIsolation?.mountLayout
      const variant = mountLayout?.classifyBinaryVariant(bin, osEnv.platform) ?? "vendor-cli"
      const mount = isolated && accountDir !== undefined
        ? resolveIsolatedAccountMount({
            harnessId: profile.id, mountLayout, accountDir, resolvedBin: bin, runningBinaryVariant: variant, runningBinaryLabel: bin, platform: osEnv.platform,
          })
        : { ok: true as const, env: {} }
      if (!mount.ok) throw new Error(mount.reason)
      const launchPlan = oauthSpec.buildLaunch({
        bin, platform: osEnv.platform, variant,
        ...(accountDir === undefined ? {} : { accountDir }),
        mountEnv: mount.env, mountExtraArgs: mount.extraArgs ?? [], isolated,
      })
      const { launchEnv: env } = prepareProfileLaunchEnv(profile, deps.baseEnv ?? process.env, launchPlan.env, true, { platform: osEnv.platform, arch: osEnv.arch, homedir: osEnv.homedir })
      const commandProcessor = resolveLaunchCommandProcessor(bin, launchPlan.argv[0] ?? bin, osEnv)
      proc = spawner({ argv: normalizeSpawnArgv(launchPlan.argv, osEnv, undefined, commandProcessor), cwd: deps.cwd, env })
      const url = await readStreamUntilUrl([proc.stdout, proc.stderr], startTimeoutMs)
      if (url === undefined) throw new Error(`${profile.dialect.displayName} login did not emit an OAuth authorization URL within timeout`)
      const activeProc = proc
      const abortCleanup = async (): Promise<void> => {
        await stopProc(activeProc)
        await cleanupDir()
      }
      const submitCode = async (code: string): Promise<void> => {
        let codeSubmitted = false
        let completeTimer: ReturnType<typeof setTimeout> | undefined
        try {
          if (code.trim() === "") throw new Error("Authorization code cannot be empty")
          activeProc.stdin?.write(`${code.trim()}\n`)
          activeProc.stdin?.end()
          const exitCode = await Promise.race([
            activeProc.exited,
            new Promise<never>((_, reject) => { completeTimer = setTimeout(() => reject(new Error(`${profile.dialect.displayName} login timed out waiting for completion`)), completeTimeoutMs) }),
          ])
          if (exitCode !== 0) throw new Error(`${profile.dialect.displayName} login failed with exit code ${String(exitCode)}`)
          codeSubmitted = true
        } finally {
          if (completeTimer !== undefined) clearTimeout(completeTimer)
          if (!codeSubmitted) await abortCleanup()
        }
      }
      const note = launchPlan.instructionsNote ?? ""
      return {
        result: { attemptId, harnessId: profile.id, mode: "code", status: "pending", url, instructions: `Open the URL in your browser, approve sign-in, and paste the authorization code.${note}` },
        attempt: { attemptId, harnessId: profile.id, accountId, label, ...(accountDir === undefined ? {} : { accountDir }), oauthBinaryKind: variant, mode: "code", ownership, submitCode, markCommitted: () => { committed = true }, abortCleanup },
      }
    } catch (error) {
      if (proc !== undefined) await stopProc(proc)
      await cleanupDir()
      throw error
    }
  }

  const startLocked = async (input: AuthStartInput): Promise<AuthStartResult> => {
    const profile = profileFor(input.harnessId)
    if (pendingAttempts.has(profile.id)) throw new Error(`${profile.id}: sign-in is already in progress`)
    const accountId = `acct_${randomUUID().slice(0, 12)}`
    const label = input.label?.trim() || `${profile.dialect.displayName} (${accountId.slice(-6)})`
    const attemptId = `auth_${randomUUID().slice(0, 12)}`
    if (input.methodId === "api-key" || (input.apiKey !== undefined && input.apiKey !== "")) {
      if (input.apiKey === undefined || input.apiKey.trim() === "") throw new Error(`${profile.id}: API key must not be empty`)
      const apiKeyValue = input.apiKey
      const ownership = ownershipOfCredential(input.credentialId)
      let secretWritten = false
      let accountDir: string | undefined
      let disposableVerifyDir: string | undefined
      try {
        const requiresApiKeyBootstrap = profile.accountIsolation?.apiKeyBootstrapSettings !== undefined
        if (input.isolatedProfile === true || requiresApiKeyBootstrap) {
          accountDir = await accountDirs.ensureIsolatedAccountDir(profile.id, accountId)
          if (requiresApiKeyBootstrap) await accountDirs.writeApiKeyBootstrapSettings(profile.id, accountDir)
        } else {
          disposableVerifyDir = await accountDirs.ensureIsolatedAccountDir(profile.id, `${accountId}-verify`)
        }
        const settingsEnv = await deps.settingsStore.resolveHarnessEnv(profile.id, deps.cwd).catch((): Record<string, string> => ({}))
        const override = await deps.settingsStore.getEffectiveOverride({ kind: "project", directory: deps.cwd }, profile.id).catch(() => undefined)
        const resolvedBin = deps.resolveBinary(profile.id)
        const targetVar = canonicalApiKeyVar(profile, { ...(resolvedBin === null ? {} : { resolvedBin }), platform: osEnv.platform })
        const secretEnv = Object.fromEntries((profile.accountIsolation?.populateEnvVars ?? [targetVar]).map((varName) => [varName, apiKeyValue]))
        await verifyManualAuth({ profile, resolvedBin, cwd: deps.cwd, osEnv, baseEnv: deps.baseEnv ?? process.env, settingsEnv, oauthBinaryKind: "api-key", timeoutMs: startTimeoutMs, secretEnv, accountDir: accountDir ?? disposableVerifyDir, ...(override?.runtimeVariant === undefined ? {} : { runtimeVariant: override.runtimeVariant }) })
        if (disposableVerifyDir !== undefined) {
          await accountDirs.removeIsolatedAccountDirSafe(profile.id, disposableVerifyDir, { accountId, step: "remove-verify-dir" })
          disposableVerifyDir = undefined
        }
        if (ownership.kind === "steward-local") {
          await deps.settingsStore.setAccountSecret(profile.id, accountId, canonicalApiKeyVar(profile), apiKeyValue)
          secretWritten = true
        }
        const account = await commitAccount(profile.id, {
          accountId, label, recordedAt: new Date().toISOString(), oauthBinaryKind: "api-key", authStatus: "verified", ownership,
          ...(accountDir === undefined ? {} : { accountDir: p.basename(accountDir) }),
        })
        return { attemptId, harnessId: profile.id, mode: "key", status: "signed-in", account }
      } catch (error) {
        if (secretWritten) await deps.settingsStore.removeAccountSecret(profile.id, accountId, canonicalApiKeyVar(profile)).catch(accountDirs.onCleanupError(profile.id, "rollback-account-secret", accountId))
        if (accountDir !== undefined) await accountDirs.removeIsolatedAccountDirSafe(profile.id, accountDir, { accountId })
        if (disposableVerifyDir !== undefined) await accountDirs.removeIsolatedAccountDirSafe(profile.id, disposableVerifyDir, { accountId, step: "remove-verify-dir" })
        throw error
      }
    }
    if (profile.accountIsolation?.interactiveOAuth !== undefined && profile.pluginSignIn && input.methodId !== "command" && input.methodId !== "external") {
      const { result, attempt } = await startInteractiveOAuth(profile, accountId, label, attemptId, ownershipOfCredential(input.credentialId), input.isolatedProfile !== false)
      pendingAttempts.set(profile.id, attempt)
      return result
    }
    const resolvedBin = deps.resolveBinary(profile.id)
    const effectiveCommand = await resolveManualSignInCommand(profile, resolvedBin, osEnv.platform)
    const mode: AuthStartResult["mode"] = input.methodId === "external" ? "external" : "command"
    const shouldIsolate = mode === "command" ? input.isolatedProfile !== false : input.isolatedProfile === true
    const accountDir = shouldIsolate ? await accountDirs.ensureIsolatedAccountDir(profile.id, accountId) : undefined
    const mountLayout = profile.accountIsolation?.mountLayout
    const runningBinaryVariant = mountLayout?.classifyBinaryVariant(resolvedBin ?? profile.launch.defaultCommand ?? "", osEnv.platform)
    const oauthBinaryKind: OAuthBinaryKind = mode === "external" ? "external" : (runningBinaryVariant ?? "vendor-cli")
    let committed = false
    const abortCleanup = async (): Promise<void> => {
      if (!committed) await accountDirs.removeIsolatedAccountDirSafe(profile.id, accountDir, { accountId })
    }
    pendingAttempts.set(profile.id, {
      attemptId, harnessId: profile.id, accountId, label, oauthBinaryKind, mode, ownership: ownershipOfCredential(input.credentialId),
      ...(accountDir === undefined ? {} : { accountDir }), markCommitted: () => { committed = true }, abortCleanup,
    })
    const mount = resolveIsolatedAccountMount({
      harnessId: profile.id, mountLayout, accountDir, oauthBinaryKind, resolvedBin: resolvedBin ?? "", platform: osEnv.platform,
      ...(runningBinaryVariant === undefined ? {} : { runningBinaryVariant }),
    })
    const mountEnv = mount.ok ? mount.env : {}
    const loginCommand: readonly string[] =
      mount.ok && mount.extraArgs !== undefined && mount.extraArgs.length > 0 && profile.signInAction?.acpSubcommand !== undefined
        ? (effectiveCommand.at(-1) === "--login"
            ? [...effectiveCommand.slice(0, -1), ...mount.extraArgs, "--login"]
            : [...effectiveCommand, ...mount.extraArgs])
        : effectiveCommand
    const copyCommand = formatShellCmd(mountEnv, loginCommand, osEnv.platform)
    const skipKeychainWarning =
      runningBinaryVariant !== undefined &&
      (profile.accountIsolation?.sharedKeychainSkipVariants?.includes(runningBinaryVariant) ?? false)
    const keychainNote = (profile.accountIsolation?.sharedKeychainPlatforms?.includes(osEnv.platform) ?? false) && !skipKeychainWarning
      ? (profile.signOutAction !== undefined && profile.signOutAction.kind !== "none" && profile.signOutAction.skipPlatforms?.includes(osEnv.platform)
        ? " Note: macOS Keychain credentials may be shared across isolated directories for this CLI, and single-account sign-out skips Keychain revocation."
        : " Note: macOS Keychain credentials may be shared across isolated directories for this CLI.")
      : ""
    const baseInstructions = profile.signInAction?.instructions ?? (isWindowsPlatform(osEnv.platform)
      ? `Run in PowerShell: "${formatShellCmd(mountEnv, loginCommand, osEnv.platform, "powershell")}" (or in cmd.exe: "${formatShellCmd(mountEnv, loginCommand, osEnv.platform, "cmd")}"), then confirm completion.`
      : `Run "${copyCommand}" in your terminal, then confirm completion.`)
    return {
      attemptId, harnessId: profile.id, mode, status: "pending", instructions: `${baseInstructions}${keychainNote}`, copyCommand,
      ...(mode === "command" ? { command: loginCommand } : {}),
    }
  }

  const completeLocked = async (input: { readonly harnessId: string; readonly attemptId: string; readonly codeOrRedirect?: string }): Promise<ProviderAccountView> => {
    const profile = profileFor(input.harnessId)
    const pending = pendingAttempts.get(profile.id)
    if (pending === undefined || pending.attemptId !== input.attemptId) {
      throw new Error(`${profile.id}: no matching pending sign-in attempt "${input.attemptId}"`)
    }
    try {
      if (pending.submitCode !== undefined) {
        await pending.submitCode(input.codeOrRedirect ?? "")
      } else {
        const settingsEnv = await deps.settingsStore.resolveHarnessEnv(profile.id, deps.cwd)
        const override = await deps.settingsStore.getEffectiveOverride({ kind: "project", directory: deps.cwd }, profile.id).catch(() => undefined)
        await verifyManualAuth({
          profile, resolvedBin: deps.resolveBinary(profile.id), cwd: deps.cwd, osEnv, baseEnv: deps.baseEnv ?? process.env, settingsEnv,
          oauthBinaryKind: pending.oauthBinaryKind, timeoutMs: startTimeoutMs,
          ...(pending.accountDir === undefined ? {} : { accountDir: pending.accountDir }),
          ...(override?.runtimeVariant === undefined ? {} : { runtimeVariant: override.runtimeVariant }),
        })
      }
      const view = await commitAccount(profile.id, {
        accountId: pending.accountId, label: pending.label, recordedAt: new Date().toISOString(),
        oauthBinaryKind: pending.oauthBinaryKind, ownership: pending.ownership,
        ...(pending.accountDir === undefined ? {} : { accountDir: p.basename(pending.accountDir) }),
      })
      pending.markCommitted?.()
      return view
    } catch (error) {
      await pending.abortCleanup()
      throw error
    } finally {
      pendingAttempts.delete(profile.id)
    }
  }

  const cancelLocked = async (input: { readonly harnessId: string; readonly attemptId?: string }): Promise<boolean> => {
    const pending = pendingAttempts.get(input.harnessId)
    if (pending === undefined || (input.attemptId !== undefined && pending.attemptId !== input.attemptId)) return false
    pendingAttempts.delete(input.harnessId)
    await pending.abortCleanup()
    return true
  }

  const logoutLocked = async (input: { readonly harnessId: string; readonly accountId?: string; readonly authority?: LogoutAuthority }): Promise<boolean> => {
    const profile = profileFor(input.harnessId)
    const authority = input.authority ?? { kind: "user-surface" }
    if (authority.kind === "integration-revoke" && input.accountId === undefined) {
      throw new Error(`${profile.id}: integration revoke requires an account to remove`)
    }
    const existing = await readAuthState(deps.storage, profile.id)
    const targetAccounts = input.accountId !== undefined
      ? (existing?.accounts ?? []).filter((entry) => entry.accountId === input.accountId)
      : (existing?.accounts ?? [])
    if (authority.kind === "user-surface") {
      const connectManaged = targetAccounts.find((entry) => connectCredentialIdOf(entry) !== undefined)
      if (connectManaged !== undefined) {
        throw new Error(input.accountId === undefined
          ? `${profile.id}: sign-in includes account "${connectManaged.label}" connected via OpenCode /connect; sign out Steward-local accounts individually, or remove the /connect account in OpenCode /connect or Settings AccountMenu.`
          : `${profile.id}: account "${connectManaged.label}" is connected via OpenCode /connect; disconnect it in OpenCode /connect or Settings AccountMenu so OpenCode revokes its stored credential.`)
      }
    }
    await cancelLocked({ harnessId: profile.id })
    // Commit the removal before vendor cleanup so a cleanup failure can
    // never resurrect a signed-out account on the next reconcile.
    const doc = await removeAccountAndRecordSignOut(deps.storage, profile.id, input.accountId)
    await deps.syncLaunchCache?.(profile.id, doc)
    await deps.onAuthChanged(profile.id, doc.authEpoch)
    for (const account of targetAccounts) {
      await cleanupAccountArtifacts(profile, account)
    }
    return true
  }

  return {
    accountsRootFor: accountDirs.accountsRootFor,
    start: (input) => withAuthHarnessLock(deps.storage, input.harnessId, () => startLocked(input)),
    complete: (input) => withAuthHarnessLock(deps.storage, input.harnessId, () => completeLocked(input)),
    cancel: (input) => withAuthHarnessLock(deps.storage, input.harnessId, () => cancelLocked(input)),
    switchAccount: async (input) => {
      // Tier 1 covers only the committed switch; the mirror callback runs
      // outside it so a re-entrant auth read cannot deadlock the workflow.
      const switched = await withAuthHarnessLock(deps.storage, input.harnessId, async () => {
        const profile = profileFor(input.harnessId)
        const doc = await switchActiveAccount(deps.storage, profile.id, input.accountId)
        await deps.syncLaunchCache?.(profile.id, doc)
        await deps.onAuthChanged(profile.id, doc.authEpoch)
        const active = (doc.accounts ?? []).find((entry) => entry.accountId === doc.activeAccountId)
        if (active === undefined) throw new Error(`${profile.id}: active account missing`)
        return { harnessId: profile.id, accountId: active.accountId, view: toAccountView(active, doc.activeAccountId) }
      })
      await deps.onAccountSwitched?.(switched.harnessId, switched.accountId)
      return switched.view
    },
    renameAccount: (input) =>
      withAuthHarnessLock(deps.storage, input.harnessId, async () => {
        const profile = profileFor(input.harnessId)
        const existing = await readAuthState(deps.storage, profile.id)
        const target = (existing?.accounts ?? []).find((entry) => entry.accountId === input.accountId)
        if (target !== undefined && connectCredentialIdOf(target) !== undefined) {
          throw new Error(`${profile.id}: account "${target.label}" is connected via OpenCode /connect; rename it in OpenCode /connect or Settings AccountMenu (Steward only receives a credential activation signal from the host, not a credential update).`)
        }
        const updated = await renameStoredAccount(deps.storage, profile.id, input.accountId, input.label)
        const doc = await readAuthState(deps.storage, profile.id)
        return toAccountView(updated, doc?.activeAccountId)
      }),
    logout: (input) => withAuthHarnessLock(deps.storage, input.harnessId, () => logoutLocked(input)),
    cleanupRemovedConnectAccount: async (harnessId, account) => {
      const profile = profileFor(harnessId)
      await cleanupAccountArtifacts(profile, account)
    },
    dispose: async () => {
      for (const [id, pending] of [...pendingAttempts.entries()]) {
        pendingAttempts.delete(id)
        await pending.abortCleanup().catch(accountDirs.onCleanupError(pending.harnessId, "abort-cleanup", pending.accountId))
      }
    },
  }
}
