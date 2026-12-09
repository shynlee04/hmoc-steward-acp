// Isolated manual-login verification probe (ADR-17A): executes a bounded
// zero-prompt ACP `initialize` + `session/new` (and `session/close` when
// advertised) under the target account's isolated environment via
// `prepareProfileEngine` before `oauth-integration.ts` commits `"signed-in"`.
import { realpath } from "node:fs/promises"
import { scrubSpawnEnv, stripLoaderEnv, type Acp } from "../acp"
import {
  isWindowsPlatform,
  mergeExplicitHarnessEnv,
  mergePlatformEnv,
  pathFor,
  type CrossOsEnv,
} from "../cross-os-platform"
import { prepareProfileEngine } from "../engine-launch"
import type { HarnessCliCommandSpec, HarnessProfile } from "../harness-profile"
import type { ConfiguredLaunch, ExecutableTarget } from "../launch-resolution"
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

const isUnifiedGrokBuildPath = (binaryPath: string, platform: string): boolean => {
  const base = pathFor(platform).basename(binaryPath)
  return GROK_BINARY_BASENAME_RE.test(base) || GROK_BIN_SEGMENT_RE.test(binaryPath)
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const matchesCommandBasename = (basename: string, command: string): boolean =>
  new RegExp(`^${escapeRegExp(command)}(?:\\.(?:exe|cmd|ps1))?$`, "i").test(basename)

const isPackageRunnerBinary = (binaryPath: string, platform: string): boolean => {
  const base = pathFor(platform).basename(binaryPath).toLowerCase()
  return (
    base === "npx" ||
    base === "npx.cmd" ||
    base === "npx.exe" ||
    base === "npx.ps1" ||
    base === "npx-cli.js" ||
    base === "npx-cli" ||
    base === "bunx" ||
    base === "bunx.cmd" ||
    base === "bunx.exe" ||
    base === "bunx.ps1"
  )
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
  readonly osTarget?: ExecutableTarget
}

export type ManualAccountAuthProber = (input: ManualAccountAuthProbeInput) => Promise<void>

export const probeManualAccountAuth: ManualAccountAuthProber = async (input) => {
  const { profile, resolvedBin, cwd, osEnv, baseEnv, settingsEnv, accountDir, oauthBinaryKind, runtimeVariant } = input
  const isolated = accountDir !== undefined
  const isoVars = profile.accountIsolation?.envVars ?? []
  const strippedSettings: Record<string, string> = { ...settingsEnv }
  if (isolated) stripEnvKeys(strippedSettings, isoVars, osEnv.platform)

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
  const cleanExtra = Object.fromEntries(
    Object.entries(extra).filter((entry): entry is [string, string] => entry[1] !== undefined),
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
  } catch (error) {
    throw new Error(
      `${profile.id}: sign-in verification failed (${boundedJournalMessage(error)}); complete login in your terminal and try again`,
    )
  } finally {
    if (client !== undefined) await client.close().catch(() => undefined)
  }
}
