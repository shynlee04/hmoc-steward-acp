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
import { isPackageRunnerBinary, isUnifiedGrokBuildPath, matchingHomeFallback, matchesCommandBasename, stripEnvKeys } from "../launch-command-match"
import { resolveExecutable } from "../launch-resolution"
import { PACKAGE_NAME, PACKAGE_VERSION } from "../package-version"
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

const waitForInitializeResult = async (
  stream: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<boolean> => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = Date.now() + timeoutMs
  try {
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now()
      const next = await Promise.race([
        reader.read(),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), remaining) }),
      ])
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
      if (next === undefined || next.done) return false
      buffer += decoder.decode(next.value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        if (line.trim() === "") continue
        let frame: unknown
        try { frame = JSON.parse(line) } catch { continue }
        if (typeof frame !== "object" || frame === null || Array.isArray(frame)) continue
        if (Reflect.get(frame, "id") !== 1 || Reflect.get(frame, "method") !== undefined) continue
        if (Reflect.get(frame, "error") !== undefined) return false
        const result = Reflect.get(frame, "result")
        if (result !== undefined && result !== null) return true
      }
    }
    return false
  } catch {
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    reader.releaseLock()
  }
}

export const defaultAcpLogout: AcpLogoutRunner = async ({ argv, cwd, env, timeoutMs }) => {
  const proc = bunSpawn([...argv], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => { void terminateSubprocess(proc, { graceMs: 500 }) }, timeoutMs)
  try {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION } } })}\n`)
    const initialized = await waitForInitializeResult(proc.stdout, timeoutMs)
    if (!initialized) throw new Error("ACP logout: initialize did not return a successful result")
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "logout", params: {} })}\n`)
    proc.stdin.end()
    let exitTimer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([proc.exited, new Promise((resolve) => { exitTimer = setTimeout(() => resolve(undefined), timeoutMs) })])
    if (exitTimer !== undefined) clearTimeout(exitTimer)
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
      const bin = probeCmd(profile.launch.defaultCommand, matchingHomeFallback(profile.launch.homeFallback, profile.launch.defaultCommand))
      return bin === undefined ? undefined : [bin, ...spec.args]
    }
    case "grok-or-cursor": {
      if (resolvedBin !== undefined) {
        const base = p.basename(resolvedBin)
        const targetReal = await realpath(resolvedBin).catch(() => resolvedBin)
        if (isUnifiedGrokBuildPath(resolvedBin, osEnv.platform) || isUnifiedGrokBuildPath(targetReal, osEnv.platform)) {
          if (/^grok(?:\.(?:exe|cmd|ps1))?$/i.test(base)) return [resolvedBin, ...spec.args]
          const grokBin = probeCmd("grok", matchingHomeFallback(profile.launch.homeFallback, "grok"))
          if (grokBin !== undefined) return [grokBin, ...spec.args]
          return hasInjectedRunner ? ["grok", ...spec.args] : undefined
        }
        return [resolvedBin, ...spec.args]
      }
      const candidates = [...new Set([profile.launch.defaultCommand, ...(profile.launch.commands ?? [])])].filter(
        (cmd): cmd is string => cmd !== undefined,
      )
      for (const cmd of candidates) {
        const bin = probeCmd(cmd, matchingHomeFallback(profile.launch.homeFallback, cmd))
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
    if (spec.requiresIsolatedDir === true && accountDir === undefined) return false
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
    const acpPrefix = spec.acpArgs !== undefined && spec.acpArgs.length > 0 ? spec.acpArgs : ["acp"]
    const argv = normalizeSpawnArgv([bin, ...acpPrefix, ...(mount.extraArgs ?? [])], osEnv)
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
