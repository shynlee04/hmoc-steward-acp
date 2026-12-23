// Isolated manual-login verification probe (ADR-17A): executes a bounded
// zero-prompt ACP `initialize` + `session/new` (and `session/close` when
// advertised) under the target account's isolated environment via
// `prepareProfileEngine` before `oauth-integration.ts` commits `"signed-in"`.
import { realpath } from "node:fs/promises"
import { scrubSpawnEnv, stripLoaderEnv, type Acp } from "../acp"
import { stripIsolatedAccountEnv } from "../acp-frames"
import { sessionAuthVerifiedFor } from "../core/discovery-helpers"
import {
  isWindowsPlatform,
  mergeExplicitHarnessEnv,
  mergePlatformEnv,
  pathFor,
  type CrossOsEnv,
} from "../cross-os-platform"
import { prepareProfileEngine } from "../engine-launch"
import type { HarnessCliCommandSpec, HarnessProfile } from "../harness-profile"
import { isPackageRunnerBinary, isUnifiedGrokBuildPath, matchesCommandBasename } from "../launch-command-match"
import type { ConfiguredLaunch, ExecutableTarget } from "../launch-resolution"
import {
  boundedJournalMessage,
  resolveIsolatedAccountMount,
  type OAuthBinaryKind,
} from "./harness-auth-state"

const DEFAULT_LOGIN_PROBE_TIMEOUT_MS = 15_000

export const isLegacyAgyServerBinary = (binaryPath: string, platform: string): boolean =>
  /^agy_acp_server/i.test(pathFor(platform).basename(binaryPath))

export const formatShellCmd = (
  env: Readonly<Record<string, string>>,
  cmd: readonly string[],
  platform: string,
  windowsShell: "powershell" | "cmd" = "powershell",
): string => {
  const entries = Object.entries(env)
  if (isWindowsPlatform(platform)) {
    if (windowsShell === "powershell") {
      const q = (s: string): string => `'${s.replaceAll("'", "''")}'`
      return `${entries.length > 0 ? `${entries.map(([k, v]) => `$env:${k}=${q(v)}`).join("; ")}; ` : ""}& ${cmd.map(q).join(" ")}`
    }
    const q = (s: string): string => (/[\s"&|<>^()]/.test(s) ? `"${s.replaceAll('"', '\\"')}"` : s)
    return `${entries.length > 0 ? `${entries.map(([k, v]) => `set "${k}=${v}"`).join(" && ")} && ` : ""}${cmd.map(q).join(" ")}`
  }
  const q = (s: string): string => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`)
  return `${entries.length > 0 ? `${entries.map(([k, v]) => `${k}=${q(v)}`).join(" ")} ` : ""}${cmd.map(q).join(" ")}`
}

export const resolveManualSignInCommand = async (
  profile: HarnessProfile,
  resolvedBin: string | null,
  platform: string,
): Promise<readonly string[]> => {
  const spec: HarnessCliCommandSpec = profile.signInAction ?? {
    target: { kind: "acp-or-default" },
    args: ["auth", "login"],
  }
  const base = resolvedBin === null ? "" : pathFor(platform).basename(resolvedBin)
  switch (spec.target.kind) {
    case "cli-companion": {
      const companion = profile.launch.cliCompanion?.command ?? profile.launch.defaultCommand ?? profile.id
      return [companion, ...spec.args]
    }
    case "variant-cli": {
      const defaultCmd = profile.launch.variantCommand?.("cli") ?? profile.launch.defaultCommand ?? profile.id
      if (resolvedBin !== null && matchesCommandBasename(base, defaultCmd)) {
        return [resolvedBin, ...spec.args]
      }
      const runner =
        resolvedBin !== null && isPackageRunnerBinary(resolvedBin, platform)
          ? resolvedBin
          : (profile.launch.fallbackCommands?.[0] ?? defaultCmd)
      const stripFlags = new Set(spec.stripArgvFlags ?? [])
      const runnerArgv = profile.launch.argv(runner).filter((arg) => !stripFlags.has(arg))
      return [...runnerArgv, ...spec.args]
    }
    case "grok-or-cursor": {
      if (resolvedBin !== null) {
        const targetReal = await realpath(resolvedBin).catch(() => resolvedBin)
        if (isUnifiedGrokBuildPath(resolvedBin, platform) || isUnifiedGrokBuildPath(targetReal, platform)) {
          if (/^grok(?:\.(?:exe|cmd|ps1))?$/i.test(base)) return [resolvedBin, ...spec.args]
          return ["grok", ...spec.args]
        }
        return [resolvedBin, ...spec.args]
      }
      return [profile.launch.defaultCommand ?? profile.id, ...spec.args]
    }
    case "acp-or-default": {
      if (spec.legacyServerArgs !== undefined && resolvedBin !== null && isLegacyAgyServerBinary(resolvedBin, platform)) {
        return [resolvedBin, ...spec.legacyServerArgs]
      }
      if (spec.acpSubcommand !== undefined) {
        const companionCmd = profile.launch.cliCompanion?.command ?? profile.launch.defaultCommand ?? profile.id
        if (resolvedBin !== null && matchesCommandBasename(base, companionCmd)) {
          return [resolvedBin, ...spec.acpSubcommand]
        }
        return [companionCmd, ...spec.acpSubcommand]
      }
      const bin = resolvedBin ?? profile.launch.defaultCommand ?? profile.id
      return [bin, ...spec.args]
    }
    default: {
      const unreachable: never = spec.target
      throw new Error(`${profile.id}: unsupported sign-in target ${String(unreachable)}`)
    }
  }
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
  readonly secretEnv?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly osTarget?: ExecutableTarget
}

export type ManualAccountAuthProber = (input: ManualAccountAuthProbeInput) => Promise<void>

const buildExternalIsolatedLoginCommand = async (
  profile: HarnessProfile,
  resolvedBin: string | null,
  accountDir: string,
  platform: string,
  oauthBinaryKind: OAuthBinaryKind = "external",
): Promise<string> => {
  const mount = resolveIsolatedAccountMount({
    harnessId: profile.id, mountLayout: profile.accountIsolation?.mountLayout, accountDir, oauthBinaryKind, platform,
  })
  if (!mount.ok) throw new Error(mount.reason)
  const mountEnv = mount.env
  const effectiveCommand = await resolveManualSignInCommand(profile, resolvedBin, platform)
  const loginCommand: readonly string[] =
    mount.ok && mount.extraArgs !== undefined && mount.extraArgs.length > 0 && profile.signInAction?.acpSubcommand !== undefined
      ? (effectiveCommand.at(-1) === "--login"
          ? [...effectiveCommand.slice(0, -1), ...mount.extraArgs, "--login"]
          : [...effectiveCommand, ...mount.extraArgs])
      : effectiveCommand
  return formatShellCmd(mountEnv, loginCommand, platform)
}

export const surfaceExternalIsolatedLoginGuidance = async (input: {
  readonly profile: HarnessProfile
  readonly resolvedBin: string | null
  readonly accountDir: string
  readonly platform: string
  readonly oauthBinaryKind?: OAuthBinaryKind
  readonly reportStatus: (message: string) => Promise<void>
  readonly journal?: (row: Record<string, unknown>) => void
}): Promise<void> => {
  const copyCommand = await buildExternalIsolatedLoginCommand(input.profile, input.resolvedBin, input.accountDir, input.platform, input.oauthBinaryKind)
  const message = `Run "${copyCommand}" in your terminal to sign in to the isolated directory.`
  await input.reportStatus(message)
  input.journal?.({
    event: "external-isolated-login-guidance",
    harness: input.profile.id,
    accountDir: pathFor(input.platform).basename(input.accountDir),
    copyCommand,
    message,
  })
}

export const probeManualAccountAuth: ManualAccountAuthProber = async (input) => {
  const { profile, resolvedBin, cwd, osEnv, baseEnv, settingsEnv, accountDir, oauthBinaryKind, runtimeVariant, secretEnv } = input
  const isolated = accountDir !== undefined
  const isoVars = profile.accountIsolation?.envVars ?? []
  const strippedSettings: Record<string, string> = isolated
    ? stripIsolatedAccountEnv(settingsEnv, isoVars, osEnv.platform)
    : { ...settingsEnv }

  const scrubbedBase = stripLoaderEnv(scrubSpawnEnv({ ...baseEnv }, profile.dialect))
  const lookupBase: Record<string, string> = {}
  for (const [k, v] of Object.entries(osEnv.env)) {
    if (v !== undefined) lookupBase[k] = v
  }
  const mergedBase = mergePlatformEnv(lookupBase, scrubbedBase, osEnv.platform)
  const cleanBase = Object.fromEntries(
    Object.entries(mergedBase).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )

  const hasExplicitBin = resolvedBin !== null && resolvedBin.trim() !== ""
  const configured = (): ConfiguredLaunch => ({
    ...(hasExplicitBin ? { optionBin: resolvedBin } : {}),
    ...(runtimeVariant === undefined ? {} : { runtimeVariant }),
  })
  const osTarget: ExecutableTarget = input.osTarget ?? {
    platform: osEnv.platform,
    arch: osEnv.arch,
    homedir: osEnv.homedir,
  }
  const probeAccountId = isolated ? "manual-probe" : undefined
  const timeoutMs = input.timeoutMs ?? DEFAULT_LOGIN_PROBE_TIMEOUT_MS

  let preflight
  try {
    const preflightPrepare = prepareProfileEngine(
      profile,
      configured,
      cleanBase,
      strippedSettings,
      () => isolated,
    )
    preflight = preflightPrepare({
      cwd,
      events: {},
      ...(probeAccountId === undefined ? {} : { accountId: probeAccountId }),
      osTarget,
      allowExplicitLookupOverrideStrip: true,
    })
  } catch (error) {
    throw new Error(
      `${profile.id}: sign-in verification failed (${boundedJournalMessage(error)}); complete login in your terminal and try again`,
    )
  }

  const bin = preflight.acpBinaryProvenance.path ?? (hasExplicitBin ? resolvedBin : profile.launch.defaultCommand ?? profile.id)
  const runningAgyBinaryKind: "agy-cli" | "agy-par" | undefined =
    profile.accountIsolation?.mountLayout?.mode === "agy-dual"
      ? (isLegacyAgyServerBinary(bin, osEnv.platform) || (hasExplicitBin && isLegacyAgyServerBinary(resolvedBin, osEnv.platform))
        ? "agy-par"
        : "agy-cli")
      : undefined
  const mount = resolveIsolatedAccountMount({
    harnessId: profile.id,
    mountLayout: profile.accountIsolation?.mountLayout,
    accountDir,
    oauthBinaryKind,
    runningAgyBinaryKind,
    runningBinaryLabel: bin,
    platform: osEnv.platform,
  })
  if (!mount.ok) throw new Error(mount.reason)

  const extra = mergeExplicitHarnessEnv(strippedSettings, mount.env, osEnv.platform)
  const withSecret = secretEnv === undefined ? extra : mergeExplicitHarnessEnv(extra, secretEnv, osEnv.platform)
  const cleanExtra = Object.fromEntries(
    Object.entries(withSecret).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )

  let client: Acp | undefined
  try {
    const prepare = prepareProfileEngine(
      profile,
      configured,
      cleanBase,
      cleanExtra,
      () => isolated,
    )
    const prepared = prepare({
      cwd,
      events: {},
      ...(probeAccountId === undefined ? {} : { accountId: probeAccountId }),
      ...(preflight.resolvedLaunch === undefined ? {} : { launch: preflight.resolvedLaunch }),
      ...(mount.extraArgs === undefined ? {} : { extraArgs: mount.extraArgs }),
      requestTimeoutMs: timeoutMs,
      osTarget,
      allowExplicitLookupOverrideStrip: true,
    })
    client = await prepared.spawn()
    const session = await client.newSession(cwd, [])
    if (session.sessionId.trim() === "") {
      throw new Error("session/new returned an empty sessionId")
    }
    await client.closeSessionIfAdvertised(session.sessionId).catch(() => false)
    if (!sessionAuthVerifiedFor(session.latestAuthStatus, session.sessionId)) {
      throw new Error("session/new reported unauthenticated")
    }
  } catch (error) {
    throw new Error(
      `${profile.id}: sign-in verification failed (${boundedJournalMessage(error)}); complete login in your terminal and try again`,
    )
  } finally {
    if (client !== undefined) await client.close().catch(() => undefined)
  }
}
