import { realpath } from "node:fs/promises"
import { spawn as bunSpawn } from "bun"
import {
  expandFallbackCandidates,
  isWindowsPlatform,
  mergeExplicitHarnessEnv,
  normalizeSpawnArgv,
  pathFor,
  terminateSubprocess,
  type CrossOsEnv,
  type FallbackSpec,
} from "../cross-os-platform"
import type { HarnessProfile, HarnessSignOutSpec } from "../harness-profile"
import { resolveExecutable } from "../launch-resolution"
import { resolveIsolatedAccountMount, type AuthAccountRecord } from "./harness-auth-state"
import { isLegacyAgyServerBinary } from "./oauth-login-probe"

export type AcpLogoutRunner = (input: {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly timeoutMs: number
}) => Promise<void>

export type CliLogoutRunner = (input: {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly timeoutMs: number
}) => Promise<void>

const DEFAULT_LOGOUT_TIMEOUT_MS = 5_000
const GROK_BINARY_BASENAME_RE = /^(?:grok|agent-host)(?:\.(?:exe|cmd|ps1))?$/i
const GROK_BIN_SEGMENT_RE = /[/\\]\.grok[/\\]bin[/\\]/i

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const matchesCommandBasename = (basename: string, command: string): boolean =>
  new RegExp(`^${escapeRegExp(command)}(?:\\.(?:exe|cmd|ps1))?$`, "i").test(basename)

const matchingHomeFallback = (
  homeFallback: readonly FallbackSpec[] | undefined,
  command: string,
): readonly FallbackSpec[] | undefined => {
  if (homeFallback === undefined || homeFallback.length === 0) return undefined
  const filtered = homeFallback.filter((entry) => {
    const leaf = entry.relPath.split(/[\\/]/).pop() ?? ""
    return matchesCommandBasename(leaf, command)
  })
  return filtered.length > 0 ? filtered : undefined
}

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

const isUnifiedGrokBuildPath = (binaryPath: string, platform: string): boolean => {
  const base = pathFor(platform).basename(binaryPath)
  return GROK_BINARY_BASENAME_RE.test(base) || GROK_BIN_SEGMENT_RE.test(binaryPath)
}

const stripEnvKeys = (
  envMap: Record<string, string>,
  keys: readonly string[],
  platform: string,
): Record<string, string> => {
  if (keys.length === 0) return envMap
  const next = { ...envMap }
  if (!isWindowsPlatform(platform)) {
    for (const key of keys) delete next[key]
    return next
  }
  const upper = new Set(keys.map((key) => key.toUpperCase()))
  for (const key of Object.keys(next)) {
    if (upper.has(key.toUpperCase())) delete next[key]
  }
  return next
}

const buildIsolatedLogoutEnv = (
  baseEnv: Record<string, string>,
  profile: HarnessProfile,
  mountEnv: Readonly<Record<string, string>>,
  platform: string,
): Record<string, string> => {
  const scrubbedBase = stripEnvKeys(baseEnv, profile.accountIsolation?.envVars ?? [], platform)
  const merged = mergeExplicitHarnessEnv(scrubbedBase, mountEnv, platform)
  return Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
}

export const defaultAcpLogout: AcpLogoutRunner = async ({ argv, cwd, env, timeoutMs }) => {
  const proc = bunSpawn([...argv], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => { void terminateSubprocess(proc, { graceMs: 500 }) }, timeoutMs)
  try {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "hmoc-steward-oc-devin", version: "0.1.0" } } })}\n`)
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "logout", params: {} })}\n`)
    proc.stdin.end()
    await Promise.race([proc.exited, new Promise((resolve) => setTimeout(resolve, timeoutMs))])
  } catch {
    // Best-effort logout before local profile directory removal.
  } finally {
    clearTimeout(timer)
    await terminateSubprocess(proc, { graceMs: 500 }).catch(() => undefined)
  }
}

const defaultCliLogout: CliLogoutRunner = async ({ argv, cwd, env, timeoutMs }) => {
  const proc = bunSpawn([...argv], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => { void terminateSubprocess(proc, { graceMs: 500 }) }, timeoutMs)
  try {
    await Promise.race([proc.exited, new Promise((resolve) => setTimeout(resolve, timeoutMs))])
  } catch {
    // Best-effort logout before local profile directory removal.
  } finally {
    clearTimeout(timer)
    await terminateSubprocess(proc, { graceMs: 500 }).catch(() => undefined)
  }
}

const resolveCliLogoutCommand = async (input: {
  readonly profile: HarnessProfile
  readonly spec: Extract<HarnessSignOutSpec, { readonly kind: "cli" }>
  readonly resolvedBin: string | undefined
  readonly cwd: string
  readonly osEnv: CrossOsEnv
  readonly baseEnv: Record<string, string>
  readonly hasInjectedRunner: boolean
}): Promise<readonly string[] | undefined> => {
  const { profile, spec, resolvedBin, cwd, osEnv, baseEnv, hasInjectedRunner } = input
  const p = pathFor(osEnv.platform)
  const lookupEnv: NodeJS.ProcessEnv = { ...osEnv.env, ...baseEnv }
  const probeCmd = (cmd: string, homeFallback?: readonly FallbackSpec[]): string | undefined => {
    try {
      const extraTargets =
        homeFallback === undefined || homeFallback.length === 0
          ? []
          : expandFallbackCandidates(homeFallback, osEnv)
      return resolveExecutable(
        cmd,
        cwd,
        lookupEnv,
        { platform: osEnv.platform, arch: osEnv.arch, homedir: osEnv.homedir },
        { extraTargets },
      )
    } catch {
      return undefined
    }
  }

  switch (spec.target.kind) {
    case "cli-companion": {
      const companion = profile.launch.cliCompanion
      if (companion === undefined) return undefined
      const bin = probeCmd(companion.command, companion.homeFallback)
      return bin === undefined ? undefined : [bin, ...spec.args]
    }
    case "acp-or-default": {
      if (resolvedBin !== undefined) return [resolvedBin, ...spec.args]
      if (profile.launch.defaultCommand === undefined) return undefined
      const bin = probeCmd(profile.launch.defaultCommand, profile.launch.homeFallback)
      return bin === undefined ? undefined : [bin, ...spec.args]
    }
    case "grok-or-cursor": {
      if (resolvedBin !== undefined) {
        const base = p.basename(resolvedBin)
        const targetReal = await realpath(resolvedBin).catch(() => resolvedBin)
        if (isUnifiedGrokBuildPath(resolvedBin, osEnv.platform) || isUnifiedGrokBuildPath(targetReal, osEnv.platform)) {
          if (/^grok(?:\.(?:exe|cmd|ps1))?$/i.test(base)) return [resolvedBin, ...spec.args]
          const grokBin = probeCmd("grok", profile.launch.homeFallback)
          if (grokBin !== undefined) return [grokBin, ...spec.args]
          return hasInjectedRunner ? ["grok", ...spec.args] : undefined
        }
        return [resolvedBin, ...spec.args]
      }
      const candidates = [...new Set([profile.launch.defaultCommand, ...(profile.launch.commands ?? [])])].filter(
        (cmd): cmd is string => cmd !== undefined,
      )
      for (const cmd of candidates) {
        const bin = probeCmd(cmd, cmd === profile.launch.defaultCommand ? profile.launch.homeFallback : undefined)
        if (bin !== undefined) return [bin, ...spec.args]
      }
      return undefined
    }
    case "variant-cli": {
      const defaultCmd = profile.launch.variantCommand?.("cli") ?? profile.launch.defaultCommand ?? profile.id
      const stripFlags = new Set(spec.stripArgvFlags ?? [])
      if (resolvedBin !== undefined) {
        if (matchesCommandBasename(p.basename(resolvedBin), defaultCmd)) {
          return [resolvedBin, ...spec.args]
        }
        if (isPackageRunnerBinary(resolvedBin, osEnv.platform)) {
          const runnerArgv = profile.launch.argv(resolvedBin).filter((arg) => !stripFlags.has(arg))
          return [...runnerArgv, ...spec.args]
        }
      }
      const directBin = probeCmd(defaultCmd, matchingHomeFallback(profile.launch.homeFallback, defaultCmd))
      if (directBin !== undefined) return [directBin, ...spec.args]
      for (const runnerCmd of profile.launch.fallbackCommands ?? []) {
        const runnerBin = probeCmd(runnerCmd)
        if (runnerBin !== undefined) {
          const runnerArgv = profile.launch.argv(runnerBin).filter((arg) => !stripFlags.has(arg))
          return [...runnerArgv, ...spec.args]
        }
      }
      return undefined
    }
    default: {
      const unreachable: never = spec.target
      throw new Error(`${profile.id}: unsupported sign-out target ${String(unreachable)}`)
    }
  }
}

export interface ExecuteProfileSignOutInput {
  readonly profile: HarnessProfile
  readonly account: AuthAccountRecord
  readonly accountDir: string | undefined
  readonly resolvedBin: string | undefined
  readonly cwd: string
  readonly osEnv: CrossOsEnv
  readonly baseEnv: Record<string, string>
  readonly runAcpLogout: AcpLogoutRunner
  readonly runCliLogout?: CliLogoutRunner
  readonly onCleanupError: (harnessId: string, step: string, accountId?: string) => (error: unknown) => void
}

export const executeProfileSignOut = async (input: ExecuteProfileSignOutInput): Promise<boolean> => {
  const { profile, account, accountDir, resolvedBin, cwd, osEnv, baseEnv, runAcpLogout, runCliLogout, onCleanupError } = input
  if (account.accountDir === undefined || accountDir === undefined) return false
  if (account.oauthBinaryKind === "api-key") return false
  const spec = profile.signOutAction
  if (spec === undefined || spec.kind === "none") return false

  if (spec.kind === "acp-rpc") {
    if (spec.skipPlatforms?.includes(osEnv.platform)) return false
    const bin = resolvedBin ?? profile.launch.defaultCommand
    if (bin === undefined || isLegacyAgyServerBinary(bin, osEnv.platform)) return false
    const mount = resolveIsolatedAccountMount({
      harnessId: profile.id,
      mountLayout: profile.accountIsolation?.mountLayout,
      accountDir,
      oauthBinaryKind: account.oauthBinaryKind,
      runningAgyBinaryKind: "agy-cli",
      platform: osEnv.platform,
    })
    if (!mount.ok) return false
    const argv = normalizeSpawnArgv([bin, "acp", ...(mount.extraArgs ?? [])], osEnv)
    const isolatedEnv = buildIsolatedLogoutEnv(baseEnv, profile, mount.env, osEnv.platform)
    await runAcpLogout({
      argv,
      cwd,
      env: isolatedEnv,
      timeoutMs: DEFAULT_LOGOUT_TIMEOUT_MS,
    }).catch(onCleanupError(profile.id, "acp-logout", account.accountId))
    return true
  }

  if (spec.skipPlatforms?.includes(osEnv.platform)) return false
  if (spec.isolatedOnly !== false && accountDir === undefined) return false
  const mount = resolveIsolatedAccountMount({
    harnessId: profile.id,
    mountLayout: profile.accountIsolation?.mountLayout,
    accountDir,
    oauthBinaryKind: account.oauthBinaryKind,
    platform: osEnv.platform,
  })
  if (!mount.ok || Object.keys(mount.env).length === 0) return false

  const cmd = await resolveCliLogoutCommand({
    profile,
    spec,
    resolvedBin,
    cwd,
    osEnv,
    baseEnv,
    hasInjectedRunner: runCliLogout !== undefined,
  })
  if (cmd === undefined) return false

  const isolatedEnv = buildIsolatedLogoutEnv(baseEnv, profile, mount.env, osEnv.platform)
  const argv = normalizeSpawnArgv(cmd, osEnv)
  const cliLogout = runCliLogout ?? defaultCliLogout
  await cliLogout({
    argv,
    cwd,
    env: isolatedEnv,
    timeoutMs: DEFAULT_LOGOUT_TIMEOUT_MS,
  }).catch(onCleanupError(profile.id, "cli-logout", account.accountId))
  return true
}
