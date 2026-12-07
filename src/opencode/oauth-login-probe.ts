// Isolated manual-login verification probe (ADR-17A): executes a bounded
// zero-prompt ACP `initialize` + `session/new` (and `session/close` when
// advertised) under the target account's isolated environment before
// `oauth-integration.ts` commits `"signed-in"`. Zero sync `node:fs`.
import { realpath } from "node:fs/promises"
import { Acp, bindExplicitSpawnEnv, markPreparedSpawnEnv, scrubSpawnEnv, stripLoaderEnv } from "../acp"
import {
  isWindowsPlatform,
  mergeExplicitHarnessEnv,
  pathFor,
  type CrossOsEnv,
} from "../cross-os-platform"
import type { HarnessProfile } from "../harness-profile"
import { resolveLaunch } from "../launch-resolution"
import {
  boundedJournalMessage,
  resolveIsolatedAccountMount,
  type OAuthBinaryKind,
} from "./harness-auth-state"

const DEFAULT_LOGIN_PROBE_TIMEOUT_MS = 15_000
const GROK_BINARY_BASENAME_RE = /^(?:grok|agent-host)(?:\.(?:exe|cmd|ps1))?$/i
const GROK_BIN_SEGMENT_RE = /[/\\]\.grok[/\\]bin[/\\]/i

export const isLegacyAgyServerBinary = (binaryPath: string, platform: string): boolean =>
  /^agy_acp_server/i.test(pathFor(platform).basename(binaryPath))

const isUnifiedGrokBuildPath = (binaryPath: string, platform: string): boolean => {
  const base = pathFor(platform).basename(binaryPath)
  return GROK_BINARY_BASENAME_RE.test(base) || GROK_BIN_SEGMENT_RE.test(binaryPath)
}

export const resolveManualSignInCommand = async (
  profile: HarnessProfile,
  resolvedBin: string | null,
  platform: string,
): Promise<readonly string[]> => {
  const base = resolvedBin === null ? "" : pathFor(platform).basename(resolvedBin)
  if (profile.id === "claude-acp") return ["claude", "auth", "login"]
  if (profile.id === "github-copilot") {
    if (resolvedBin !== null && /^copilot(?:\.(?:exe|cmd|ps1))?$/i.test(base)) {
      return [resolvedBin, "auth", "login"]
    }
    const runner = profile.launch.argv("npx").filter((arg) => arg !== "--acp")
    return [...runner, "auth", "login"]
  }
  if (profile.id === "antigravity") {
    if (resolvedBin !== null && isLegacyAgyServerBinary(resolvedBin, platform)) return [resolvedBin, "--login"]
    if (resolvedBin !== null && /^agy(?:\.(?:exe|cmd|ps1))?$/i.test(base)) return [resolvedBin, "auth", "login"]
    return ["agy", "auth", "login"]
  }
  if (profile.id === "cursor") {
    if (resolvedBin !== null) {
      const targetReal = await realpath(resolvedBin).catch(() => resolvedBin)
      if (isUnifiedGrokBuildPath(resolvedBin, platform) || isUnifiedGrokBuildPath(targetReal, platform)) {
        if (/^grok(?:\.(?:exe|cmd|ps1))?$/i.test(base)) return [resolvedBin, "login"]
        return ["grok", "login"]
      }
      return [resolvedBin, "login"]
    }
    return ["cursor-agent", "login"]
  }
  const bin = resolvedBin ?? profile.launch.defaultCommand ?? profile.id
  return [bin, ...(profile.signInAction?.args ?? ["auth", "login"])]
}

const stripEnvKeys = (
  envMap: Record<string, string | undefined>,
  keys: readonly string[],
  platform: string,
): void => {
  if (keys.length === 0) return
  if (!isWindowsPlatform(platform)) {
    for (const key of keys) delete envMap[key]
    return
  }
  const upper = new Set(keys.map((key) => key.toUpperCase()))
  for (const key of Object.keys(envMap)) {
    if (upper.has(key.toUpperCase())) delete envMap[key]
  }
}

const hasEnvKey = (
  envMap: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: string,
): boolean => {
  if (envMap[key] !== undefined) return true
  if (!isWindowsPlatform(platform)) return false
  const upper = key.toUpperCase()
  return Object.entries(envMap).some(([k, v]) => v !== undefined && k.toUpperCase() === upper)
}

export interface ManualAccountAuthProbeInput {
  readonly profile: HarnessProfile
  readonly resolvedBin: string | null
  readonly cwd: string
  readonly osEnv: CrossOsEnv
  readonly baseEnv: NodeJS.ProcessEnv
  readonly settingsEnv: Readonly<Record<string, string>>
  readonly accountDir?: string
  readonly oauthBinaryKind: OAuthBinaryKind
  readonly runtimeVariant?: "cli" | "language-server"
  readonly timeoutMs?: number
}

export type ManualAccountAuthProber = (input: ManualAccountAuthProbeInput) => Promise<void>

export const probeManualAccountAuth: ManualAccountAuthProber = async (input) => {
  const { profile, resolvedBin, cwd, osEnv, baseEnv, settingsEnv, accountDir, oauthBinaryKind, runtimeVariant } = input
  const scrubbed = stripLoaderEnv(scrubSpawnEnv({ ...baseEnv }, profile.dialect))
  const isolated = accountDir !== undefined
  const strippedSettings: Record<string, string> = { ...settingsEnv }
  const isoVars = profile.accountIsolation?.envVars ?? []
  if (isolated) {
    stripEnvKeys(scrubbed, isoVars, osEnv.platform)
    stripEnvKeys(strippedSettings, isoVars, osEnv.platform)
  }

  const lookupBase: Record<string, string> = {}
  for (const [k, v] of Object.entries(osEnv.env)) {
    if (v !== undefined) lookupBase[k] = v
  }
  const lookupEnv = mergeExplicitHarnessEnv(
    mergeExplicitHarnessEnv(lookupBase, scrubbed, osEnv.platform),
    strippedSettings,
    osEnv.platform,
  )
  if (isolated) stripEnvKeys(lookupEnv, isoVars, osEnv.platform)
  const hasExplicitBin = resolvedBin !== null && resolvedBin.trim() !== ""
  if (hasExplicitBin) {
    stripEnvKeys(
      lookupEnv,
      [profile.launch.envOverride, ...(profile.launch.envOverrideAliases ?? [])],
      osEnv.platform,
    )
  }

  const launch = resolveLaunch(
    profile.launch,
    {
      ...(hasExplicitBin ? { optionBin: resolvedBin } : {}),
      ...(runtimeVariant === undefined ? {} : { runtimeVariant }),
    },
    cwd,
    lookupEnv,
    { platform: osEnv.platform, arch: osEnv.arch, homedir: osEnv.homedir },
  )
  if (launch.outcome.kind !== "resolved") {
    throw new Error(`${profile.id}: sign-in verification failed (CLI launch unresolved: ${launch.outcome.reason})`)
  }
  const bin = launch.outcome.executable

  const runningAgyBinaryKind: "agy-cli" | "agy-par" | undefined =
    profile.id === "antigravity"
      ? (isLegacyAgyServerBinary(bin, osEnv.platform) || (hasExplicitBin && isLegacyAgyServerBinary(resolvedBin, osEnv.platform))
        ? "agy-par"
        : "agy-cli")
      : undefined
  const mount = resolveIsolatedAccountMount({
    harnessId: profile.id,
    accountDir,
    oauthBinaryKind,
    runningAgyBinaryKind,
    runningBinaryLabel: bin,
    platform: osEnv.platform,
  })
  if (!mount.ok) throw new Error(mount.reason)

  const defaults = profile.dialect.defaultSpawnEnv
  const missingDefaults: Record<string, string> = {}
  if (defaults !== undefined) {
    for (const [k, v] of Object.entries(defaults)) {
      if (!hasEnvKey(scrubbed, k, osEnv.platform) && !hasEnvKey(strippedSettings, k, osEnv.platform)) {
        missingDefaults[k] = v
      }
    }
  }
  const extra: Record<string, string> = {
    ...missingDefaults,
    ...strippedSettings,
    ...mount.env,
  }
  const merged = mergeExplicitHarnessEnv(scrubbed, extra, osEnv.platform)
  const cleaned = Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  const preparedEnv = markPreparedSpawnEnv(bindExplicitSpawnEnv(cleaned, extra))

  const rawArgv = mount.extraArgs !== undefined && mount.extraArgs.length > 0
    ? [...launch.outcome.argv, ...mount.extraArgs]
    : [...launch.outcome.argv]
  const timeoutMs = input.timeoutMs ?? DEFAULT_LOGIN_PROBE_TIMEOUT_MS

  let client: Acp | undefined
  try {
    client = await Acp.spawn({
      argv: rawArgv,
      cwd,
      autoApprove: false,
      dialect: profile.dialect,
      spec: profile.launch,
      env: preparedEnv,
      requestTimeoutMs: timeoutMs,
    })
    const session = await client.newSession(cwd, [])
    if (session.sessionId.trim() === "") {
      throw new Error("session/new returned an empty sessionId")
    }
    await client.closeSessionIfAdvertised(session.sessionId).catch(() => false)
  } catch (error) {
    throw new Error(
      `${profile.id}: sign-in verification failed (${boundedJournalMessage(error)}); complete login in your terminal and try again`,
    )
  } finally {
    if (client !== undefined) await client.close().catch(() => undefined)
  }
}
