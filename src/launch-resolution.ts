import { readFileSync } from "node:fs"
import { asPlainRecord } from "./protocol/plain-record"
import {
  envVar,
  executableCandidates,
  expandFallbackCandidates,
  pathFor,
  probeExecutableFile,
  readArtifactIdentity,
  realPathOf,
  resolveCrossOsEnv,
  verifyInstalledTargetIntegrity,
  type ArtifactIdentity,
  type ArtifactMember,
  type CrossOsEnv,
  type ExecutableFailureReason,
  type FallbackSpec,
  type IntegrityVerdict,
  type PlatformIo,
} from "./cross-os-platform"

interface UnavailableExecutable {
  readonly target: string
  readonly reason: "missing" | "non-executable" | "integrity"
  readonly cause: unknown
}

const causeDetail = (cause: unknown): string | undefined => {
  if (cause === undefined) return undefined
  const message = cause instanceof Error ? cause.message : String(cause)
  const normalized = message.replace(/\s+/g, " ").trim()
  if (normalized === "") return undefined
  return normalized.length > 500 ? `${normalized.slice(0, 497)}...` : normalized
}

// Errno from launching a present executable may refer to its interpreter.
// Only filesystem evidence about the selected file establishes permanence.
// The platform seam owns the per-OS stat/permission walk; this adapter keeps
// the public missing|non-executable vocabulary. A symlink loop remains an
// UNKNOWN here (raw cause, transient-eligible) exactly as the pre-seam
// ELOOP throw did — permanence requires regular-file evidence.
const unavailable = (target: string, ctx: CrossOsEnv, io: PlatformIo | undefined): UnavailableExecutable | undefined => {
  const probe = probeExecutableFile(target, ctx, io)
  if (probe.ok) return undefined
  if (probe.reason === "symlink_loop") throw probe.cause
  const reason: ExecutableFailureReason = probe.reason
  return {
    target,
    reason: reason === "missing" ? "missing" : "non-executable",
    cause: probe.cause,
  }
}

interface ProbeTargets {
  readonly resolved?: string
  readonly failures: readonly UnavailableExecutable[]
  readonly unknownCause?: { readonly cause: unknown }
}

// The target a lookup runs against: the process host by default, an
// injected cross-OS target for the seam's parameterized coverage. `io` is
// the optional filesystem surface — injected fakes never pretend to be a
// Windows machine on the test host.
export interface ExecutableTarget {
  readonly platform?: string
  readonly arch?: string
  readonly homedir?: string
  readonly io?: PlatformIo
}

const ctxFor = (env: NodeJS.ProcessEnv, target: ExecutableTarget | undefined): CrossOsEnv =>
  resolveCrossOsEnv({
    platform: target?.platform,
    arch: target?.arch,
    env,
    homedir: target?.homedir,
  })

// Shared stat walk: path-like commands check their resolved candidates;
// bare commands sweep the PATH/PATHEXT space plus caller-supplied extra
// targets. Each checked location is recorded — a lookup reports evidence,
// never a bare verdict. The candidate space and per-target probe both come
// from the platform seam.
const probeTargets = (
  command: string,
  cwd: string,
  ctx: CrossOsEnv,
  extraTargets: readonly string[],
  io: PlatformIo | undefined,
): ProbeTargets => {
  const targets = executableCandidates(command, cwd, ctx, extraTargets)
  const failures: UnavailableExecutable[] = []
  let unknownCause: { readonly cause: unknown } | undefined
  for (const target of targets) {
    try {
      const failure = unavailable(target, ctx, io)
      if (failure === undefined) return { resolved: target, failures }
      failures.push(failure)
    } catch (cause) { unknownCause ??= { cause } }
  }
  return { failures, ...(unknownCause === undefined ? {} : { unknownCause }) }
}

// Launch-failure label facts — the caller's dialect display name and the
// spec's env-override name, so a startup failure names the Harness actually
// being launched and never another vendor's CLI or env var.
export interface LaunchHints {
  readonly displayName?: string
  readonly envOverride?: string
}

export class LaunchResolutionError extends Error {
  readonly source = "LOCAL"
  readonly reason: UnavailableExecutable["reason"]
  readonly data: { readonly command: string; readonly checkedLocations: readonly string[]; readonly failures: readonly UnavailableExecutable[] }

  // `message` replaces the default copy verbatim — callers rewording the
  // install guidance (a profile whose harness installs differently) build a
  // FRESH error through this parameter, never mutate a caught instance.
  // `hints` parameterizes the default copy — an unhinted failure labels no
  // vendor at all.
  constructor(command: string, failures: readonly UnavailableExecutable[], cause: unknown = failures.at(-1)?.cause, message?: string, hints?: LaunchHints) {
    const reason = failures.at(-1)?.reason ?? "missing"
    const label = hints?.displayName === undefined ? "" : `${hints.displayName} `
    const installHint = hints?.displayName === undefined ? "the harness's ACP CLI" : `the ${hints.displayName} CLI`
    const overrideHint = hints?.envOverride ?? "the harness's binary env override"
    const detail = causeDetail(cause)
    super(message ?? `LOCAL ${label}startup: ${JSON.stringify(command)} is ${reason}${detail === undefined ? "" : `; detail ${detail}`}; checked ${failures.map((failure) => failure.target).join(", ")}. Install ${installHint}, make the selected file executable, or correct ${overrideHint} / the OpenCode host PATH.`, { cause })
    this.name = "LaunchResolutionError"
    this.reason = reason
    this.data = { command, checkedLocations: failures.map((failure) => failure.target), failures }
  }
}

export interface ExecutableLookupOptions {
  // Spec-declared fallback targets (from `declaredFallbackTargets`) — the
  // resolver itself owns no vendor search paths.
  readonly extraTargets?: readonly string[]
  readonly hints?: LaunchHints
}

export const resolveExecutable = (command: string, cwd: string, env: NodeJS.ProcessEnv, target?: ExecutableTarget, options?: ExecutableLookupOptions): string => {
  const ctx = ctxFor(env, target)
  const probe = probeTargets(command, cwd, ctx, options?.extraTargets ?? [], target?.io)
  if (probe.resolved !== undefined) return probe.resolved
  if (probe.unknownCause !== undefined) throw probe.unknownCause.cause
  throw new LaunchResolutionError(command, probe.failures, undefined, undefined, options?.hints)
}

const resolveEnvOverride = (
  spec: Pick<LaunchSpec, "envOverride" | "envOverrideAliases">,
  env: NodeJS.ProcessEnv,
  platform: string,
): string | undefined => {
  const primary = envVar(env, spec.envOverride, platform)
  if (primary !== undefined && primary !== "") return primary
  for (const alias of spec.envOverrideAliases ?? []) {
    const val = envVar(env, alias, platform)
    if (val !== undefined && val !== "") return val
  }
  return undefined
}

// A spec's declared fallback candidates for one selected command: expands
// `homeFallback` and appends `managedInstall` (when defined) only on the
// default command while the env override is unset.
export const declaredFallbackTargets = (
  spec: LaunchSpec,
  command: string,
  env: NodeJS.ProcessEnv,
  target?: ExecutableTarget,
): readonly string[] => {
  const ctx = ctxFor(env, target)
  const isVariantCommand =
    spec.variantCommand !== undefined &&
    (command === spec.variantCommand("cli") || command === spec.variantCommand("language-server"))
  if ((command !== spec.defaultCommand && !isVariantCommand) || resolveEnvOverride(spec, env, ctx.platform) !== undefined) {
    return []
  }
  const fallbackSpecs = isVariantCommand
    ? (spec.homeFallback ?? []).filter((entry) => {
        const leaf = entry.relPath.split(/[\\/]/).pop()?.toLowerCase() ?? ""
        const cmdLower = command.toLowerCase()
        return leaf === cmdLower || leaf.startsWith(`${cmdLower}.`)
      })
    : (spec.homeFallback ?? [])
  const homeTargets = fallbackSpecs.length === 0 ? [] : expandFallbackCandidates(fallbackSpecs, ctx)
  const managedTarget = command === spec.defaultCommand ? effectiveManagedInstall(spec, env, ctx) : undefined
  return managedTarget === undefined || homeTargets.includes(managedTarget)
    ? homeTargets
    : [...homeTargets, managedTarget]
}

export const rethrowLaunchError = (target: string, cause: unknown, env: NodeJS.ProcessEnv = process.env, targetEnv?: ExecutableTarget, hints?: LaunchHints): never => {
  // A second check can prove disappearance/permission loss between lookup and
  // spawn. Unknown checks and a still-executable file retain the launch error.
  const ctx = ctxFor(env, targetEnv)
  let failure: UnavailableExecutable | undefined
  try { failure = unavailable(target, ctx, targetEnv?.io) }
  catch { throw cause }
  if (failure !== undefined) throw new LaunchResolutionError(target, [failure], cause, undefined, hints)
  throw cause
}

// --- Profile-aware launch seam (REQ-HARN-03/18): one Harness's launch
// contract as data, resolved by the fact gatherer into a typed outcome the
// pure Registry snapshot then carries verbatim. Stat-only — no spawn, no
// engine, no process mutation.

export type AcpBinarySource = "options" | "doc" | "env" | "managed" | "path" | "home" | "default"

export interface BundledCliIdentity {
  readonly package: string
  readonly version: string
}

export interface AcpBinaryProvenance {
  readonly path: string | null
  readonly version: string | null
  readonly source: AcpBinarySource
  readonly bundledCli?: readonly BundledCliIdentity[]
  // The resolved artifact's frozen identity (realpath + digests + declared
  // dependencies) when the launch resolution could read it — scope-stamp
  // evidence that a same-version byte change can never impersonate.
  readonly identity?: ArtifactIdentity
  // The pinned package spec (`name@version`) the runner argv selects, when
  // the launch resolves through a package runner (npx/bunx). Two variants
  // can share one runner binary while selecting different packages — the
  // runner digest alone never distinguishes them, so scope stamps carry
  // the package separately from the runner identity.
  readonly package?: string
  // True when resolution fell back to an unconfigured package runner (e.g. npx)
  // rather than an installed local ACP binary — startup catalog discovery skips
  // unsolicited package downloads while on-demand turns can still invoke it.
  readonly packageRunnerFallback?: boolean
}

export type CliCompanionStatus = "present" | "missing" | "unconfigured"

export interface CliCompanionProvenance {
  readonly path: string | null
  readonly version: string | null
  readonly status: CliCompanionStatus
}

export interface CliCompanionSpec {
  readonly command: string
  readonly homeFallback?: readonly FallbackSpec[]
  readonly version?: string | null
}

export interface LaunchSpec {
  readonly envOverride: string
  readonly envOverrideAliases?: readonly string[]
  readonly precedence?: "configured-first" | "env-first"
  readonly managedInstall?: string
  readonly managedInstallFor?: (
    env: NodeJS.ProcessEnv,
    currentManagedInstall: string | undefined,
    ctx?: Pick<CrossOsEnv, "platform" | "arch" | "homedir">,
  ) => string | undefined
  readonly acpVersion?: string
  readonly acpVersionForTarget?: (platform: string, arch?: string) => string | undefined
  // Exact pinned package name (`@scope/name`) whose manifest bin entry and
  // declared version can certify a direct local install for client-fs
  // takeover; absent means no package proof is available for this Harness.
  readonly acpPackage?: string
  // Declared bundled CLI package names beside `acpPackage`; only these
  // manifests are read, and only when their declared name matches.
  readonly bundledCliPackages?: readonly string[]
  readonly defaultCommand?: string
  readonly commands?: readonly string[]
  readonly variantCommand?: (runtimeVariant: "cli" | "language-server" | undefined) => string | undefined
  readonly fallbackCommands?: readonly string[]
  // Spec-declared fallback candidates for the default command — each
  // member names a `home`/`localAppData` base and relative path so a
  // profile can declare its vendor's real install locations (including
  // Windows `%LOCALAPPDATA%` entries) without the resolver keying on a
  // command name.
  readonly homeFallback?: readonly FallbackSpec[]
  readonly cliCompanion?: CliCompanionSpec
  // Declared artifacts whose bytes co-define the executable's identity —
  // the managed server's bundled companions. A dependency change is the
  // same refusal as a main-artifact change.
  readonly artifactDependencies?: (executable: string) => readonly string[]
  // Measured registry pins for the managed artifact (MH-28/P-3): when the
  // managed install path is the resolved selection, the on-disk primary
  // and every member must hash to these digests before the artifact is
  // treated as reusable. `undefined` for an unmeasured target — a managed
  // artifact without pins is unverifiable and never resolves.
  readonly managedManifest?: (platform: string, arch: string) => {
    readonly binary: string
    readonly members: readonly ArtifactMember[]
  } | undefined
  readonly argv: (bin: string, discovered?: string, targetPlatform?: string) => readonly string[]
  readonly variantArgv?: (
    bin: string,
    runtimeVariant: "cli" | "language-server" | undefined,
    discovered?: string,
    targetPlatform?: string,
  ) => readonly string[]
}

// env/managed/default-command wins all stamp `default`; only the option and
// document bin facets carry their own source.
export type LaunchSource = "options" | "doc" | "default"

export interface LaunchCheck {
  readonly target: string
  // `integrity` (MH-28/P-3): the artifact exists and probes runnable, but
  // a managed selection failed its measured-pin verification — distinct
  // from absent/non-executable evidence so the refusal is named honestly.
  readonly reason: "missing" | "non-executable" | "integrity"
  readonly detail?: string
  readonly member?: string
}

export type LaunchOutcome =
  | {
    readonly kind: "resolved"
    // The canonical real path of the selected artifact — a bound child
    // keeps this path, so a later alias retarget can never steer it.
    readonly executable: string
    readonly argv: readonly string[]
    // Frozen byte identity (realpath + sha256 + dependencies) read at
    // resolution; spawn re-verifies it before any foreign startup.
    readonly identity?: ArtifactIdentity
    // Pinned package spec selected by a runner argv (`npx -y <pkg>`,
    // `bunx <pkg>` / `bunx x <pkg>`); absent for direct-binary launches.
    readonly package?: string
    readonly acpBinarySource?: AcpBinarySource
    readonly acpBinaryVersion?: string | null
    readonly bundledCli?: readonly BundledCliIdentity[]
    readonly resolvedViaFallbackCommand?: boolean
    readonly resolvedViaPackageRunner?: boolean
  }
  | { readonly kind: "failed"; readonly reason: LaunchCheck["reason"] | "unresolvable"; readonly checked: readonly LaunchCheck[] }

export interface LaunchResolution {
  readonly source: LaunchSource
  readonly outcome: LaunchOutcome
  readonly cause?: unknown
}

export interface ConfiguredLaunch {
  readonly optionBin?: string
  readonly docBin?: string
  readonly extraArgs?: readonly string[]
  readonly runtimeVariant?: "cli" | "language-server"
}

const effectiveManagedInstall = (spec: LaunchSpec, env: NodeJS.ProcessEnv, ctx: CrossOsEnv): string | undefined =>
  spec.managedInstallFor !== undefined ? spec.managedInstallFor(env, spec.managedInstall, ctx) : spec.managedInstall

const canonicalPath = (path: string, ctx: CrossOsEnv, io: PlatformIo | undefined): string | undefined => {
  try {
    return realPathOf(path, ctx, io)
  } catch {
    return undefined
  }
}

const selectedManagedPath = (
  spec: LaunchSpec,
  resolvedPath: string,
  env: NodeJS.ProcessEnv,
  ctx: CrossOsEnv,
  io: PlatformIo | undefined,
): string | undefined => {
  const managed = effectiveManagedInstall(spec, env, ctx)
  if (managed === undefined) return undefined
  const canonical = canonicalPath(resolvedPath, ctx, io)
  const canonicalManaged = canonicalPath(managed, ctx, io)
  return resolvedPath === managed || canonical !== undefined && (
    canonical === managed || canonical === canonicalManaged
  ) ? managed : undefined
}

const acpSourceOf = (
  spec: LaunchSpec,
  configured: ConfiguredLaunch,
  resolvedPath: string | null,
  env: NodeJS.ProcessEnv,
  target?: ExecutableTarget,
): AcpBinarySource => {
  const ctx = ctxFor(env, target)
  const envBin = resolveEnvOverride(spec, env, ctx.platform)
  const configuredSource: AcpBinarySource | undefined =
    configured.optionBin !== undefined ? "options" : configured.docBin !== undefined ? "doc" : undefined
  const envSource: AcpBinarySource | undefined = envBin !== undefined && envBin !== "" ? "env" : undefined
  const explicitSource = spec.precedence === "env-first" ? envSource ?? configuredSource : configuredSource ?? envSource
  if (explicitSource !== undefined) return explicitSource
  if (resolvedPath !== null) {
    if (selectedManagedPath(spec, resolvedPath, env, ctx, target?.io) !== undefined) return "managed"
    if (spec.defaultCommand !== undefined) {
      const homeTargets = spec.homeFallback === undefined || envBin !== undefined
        ? []
        : expandFallbackCandidates(spec.homeFallback, ctx)
      return homeTargets.some((candidate) =>
        candidate === resolvedPath || canonicalPath(candidate, ctx, target?.io) === resolvedPath
      ) ? "home" : "path"
    }
  }
  return spec.defaultCommand !== undefined
    ? "default"
    : effectiveManagedInstall(spec, env, ctx) !== undefined
      ? "managed"
      : "default"
}

// Both stat facts and engine launch select here. Profiles own env versus
// configured precedence; options always outrank the document. A selected
// missing candidate fails alone, never falling through to another source.
// The env override reads case-insensitively on Windows targets.
export const selectLaunchCandidate = (
  spec: LaunchSpec,
  configured: ConfiguredLaunch,
  env: NodeJS.ProcessEnv,
  target?: ExecutableTarget,
): { readonly command: string; readonly source: LaunchSource } | undefined => {
  const ctx = ctxFor(env, target)
  const configuredBin = configured.optionBin !== undefined
    ? { command: configured.optionBin, source: "options" as const }
    : configured.docBin !== undefined ? { command: configured.docBin, source: "doc" as const } : undefined
  const envBin = resolveEnvOverride(spec, env, ctx.platform)
  const override = envBin === undefined || envBin === "" ? undefined : { command: envBin, source: "default" as const }
  const selected = spec.precedence === "env-first" ? override ?? configuredBin : configuredBin ?? override
  if (selected !== undefined) return selected
  const command = spec.variantCommand?.(configured.runtimeVariant) ?? spec.defaultCommand ?? effectiveManagedInstall(spec, env, ctx)
  return command === undefined ? undefined : { command, source: "default" }
}

export type ManagedLaunchVerification =
  | { readonly kind: "not-managed" }
  | { readonly kind: "verified"; readonly managedPath: string }
  | { readonly kind: "failed"; readonly target: string; readonly member?: string; readonly detail?: string; readonly cause?: unknown }

export const verifyManagedLaunchTarget = (
  spec: LaunchSpec,
  resolvedPath: string,
  env: NodeJS.ProcessEnv,
  target?: ExecutableTarget,
): ManagedLaunchVerification => {
  const ctx = ctxFor(env, target)
  const managed = selectedManagedPath(spec, resolvedPath, env, ctx, target?.io)
  if (managed === undefined) return { kind: "not-managed" }
  const verdict = verifyManagedSelection(managed, spec, ctx, target?.io)
  if (verdict.ok) return { kind: "verified", managedPath: managed }
  return {
    kind: "failed",
    target: resolvedPath,
    ...(verdict.member === undefined ? {} : { member: verdict.member }),
    ...(verdict.cause === undefined ? {} : { detail: causeDetail(verdict.cause), cause: verdict.cause }),
  }
}

// Declared fallbacks (`homeFallback` + trailing `managedInstall`) apply only
// when no explicit override was selected.
// Positional package identity for runner argv forms (`npx -y <pkg>`,
// `bunx <pkg>`, `bunx x <pkg>`): the token the runner will fetch and exec.
// Returns undefined for direct-binary argv, where no package selection
// exists and the executable's own identity is the whole story.
const packageTokenIndex = (argv: readonly string[]): number => {
  // Runner argv forms survive executable canonicalization only in their
  // argument shape (`npx` realpaths to `npx-cli.js`, `bunx` to `bun`), so
  // detect the package position by shape first, then by runner name.
  const yIdx = argv.indexOf("-y", 1)
  if (yIdx > 0 && argv[yIdx + 1] !== undefined) return yIdx + 1
  if (argv[1] === "x") return 2
  const bin = (argv[0] ?? "").split(/[\\/]/).pop()?.toLowerCase()
  const arg1 = argv[1]
  if (arg1 === undefined || arg1.startsWith("-")) return -1
  if (bin === "npx" || bin === "npx.cmd" || bin === "npx.exe" || bin === "npx.ps1" || bin === "npx-cli.js" || bin === "npx-cli") return 1
  if (bin === "bunx" || bin === "bunx.cmd" || bin === "bunx.exe" || bin === "bunx.ps1") return 1
  return -1
}

export const packageSpecFromArgv = (argv: readonly string[]): string | undefined => {
  const index = packageTokenIndex(argv)
  if (index < 0) return undefined
  const token = argv[index]
  return token === undefined || token.startsWith("-") ? undefined : token
}

export const packageVersionFromSpec = (pkg: string): string | undefined => {
  const at = pkg.lastIndexOf("@")
  if (at <= 0) return undefined
  const version = pkg.slice(at + 1)
  return version.length > 0 && !version.includes("/") ? version : undefined
}

// Re-pin a runner argv to `pkg` in place (same token position); a
// direct-binary argv has no package token to replace and passes through.
export const replacePackageSpecInArgv = (
  argv: readonly string[],
  pkg: string,
): readonly string[] => {
  const index = packageTokenIndex(argv)
  if (index < 0 || argv[index] === undefined) return argv
  const next = [...argv]
  next[index] = pkg
  return next
}

export const resolveLaunch = (
  spec: LaunchSpec,
  configured: ConfiguredLaunch,
  cwd: string,
  env: NodeJS.ProcessEnv,
  target?: ExecutableTarget,
): LaunchResolution => {
  const ctx = ctxFor(env, target)
  const first = selectLaunchCandidate(spec, configured, env, target)
  if (first === undefined) return { source: "default", outcome: { kind: "failed", reason: "unresolvable", checked: [] } }
  const isUnconfiguredDefault =
    first.source === "default" &&
    configured.optionBin === undefined &&
    configured.docBin === undefined &&
    resolveEnvOverride(spec, env, ctx.platform) === undefined
  const fallbackTargets = first.source === "default"
    ? declaredFallbackTargets(spec, first.command, env, target)
    : []
  let probe = probeTargets(first.command, cwd, ctx, fallbackTargets, target?.io)
  let resolvedViaFallbackCommand = false
  let resolvedViaPackageRunner = false
  const commandCandidates = [...new Set(spec.commands ?? [])].filter((cmd) => cmd !== first.command)
  const packageCandidates = [...new Set(spec.fallbackCommands ?? [])].filter(
    (cmd) => cmd !== first.command && !commandCandidates.includes(cmd),
  )
  const fallbackCandidates = [
    ...commandCandidates.map((cmd) => ({ cmd, isPackageRunner: false })),
    ...packageCandidates.map((cmd) => ({ cmd, isPackageRunner: true })),
  ]
  if (probe.resolved === undefined && isUnconfiguredDefault && fallbackCandidates.length > 0) {
    for (const candidate of fallbackCandidates) {
      const nextProbe = probeTargets(candidate.cmd, cwd, ctx, [], target?.io)
      if (nextProbe.resolved !== undefined) {
        probe = nextProbe
        resolvedViaFallbackCommand = true
        resolvedViaPackageRunner = candidate.isPackageRunner
        break
      }
      probe = {
        ...probe,
        failures: [...probe.failures, ...nextProbe.failures],
        ...(nextProbe.unknownCause !== undefined && probe.unknownCause === undefined ? { unknownCause: nextProbe.unknownCause } : {}),
      }
    }
  }
  if (probe.resolved !== undefined) {
    // The resolved artifact's identity, not the raw command spelling, decides
    // whether the managed member pins apply. Explicit channels still pass the
    // integrity gate when they name that artifact, but only the default managed
    // channel may carry its declared version.
    const managedCheck = verifyManagedLaunchTarget(spec, probe.resolved, env, target)
    if (managedCheck.kind === "failed") {
      return {
        source: first.source,
        outcome: {
          kind: "failed",
          reason: "integrity",
          checked: [{
            target: managedCheck.target,
            reason: "integrity",
            ...(managedCheck.member === undefined ? {} : { member: managedCheck.member }),
            ...(managedCheck.detail === undefined ? {} : { detail: managedCheck.detail }),
          }],
        },
        cause: managedCheck.cause,
      }
    }
    // Freeze the artifact the launch was selected against: canonical path
    // + digest + declared dependencies. A resolution whose identity cannot
    // be read stays probe-evidenced (resolved, unfrozen) rather than
    // fabricating a digest it never computed.
    const executable = canonicalPath(probe.resolved, ctx, target?.io) ?? probe.resolved
    const acpBinarySource = acpSourceOf(spec, configured, executable, env, target)
    const identity = readIdentityQuietly(probe.resolved, {
      ...spec,
      artifactDependencies: (selected) => spec.artifactDependencies?.(realPathOf(selected, ctx, target?.io) ?? selected) ?? [],
    }, target?.io)
    const baseArgv = spec.variantArgv !== undefined
      ? spec.variantArgv(executable, configured.runtimeVariant, probe.resolved, ctx.platform)
      : spec.argv(executable, probe.resolved, ctx.platform)
    const finalArgv = configured.extraArgs !== undefined && configured.extraArgs.length > 0
      ? [...baseArgv, ...configured.extraArgs]
      : baseArgv
    // A runner-selected package is the serving artifact: stamp its pinned
    // spec and derive the serving version from it, never from the profile's
    // default-variant version (CLI vs language-server share one runner).
    const pkg = packageSpecFromArgv(finalArgv)
    const pkgVersion = pkg === undefined ? undefined : packageVersionFromSpec(pkg)
    const installedPackage =
      spec.acpPackage !== undefined && pkg === undefined && acpBinarySource !== "managed"
        ? detectInstalledPackageVersion(executable, spec.acpPackage, spec.bundledCliPackages, ctx, target?.io)
        : undefined
    return {
      source: first.source,
      outcome: {
        kind: "resolved",
        executable,
        argv: finalArgv,
        ...(identity === undefined ? {} : { identity }),
        ...(pkg === undefined ? {} : { package: pkg }),
        acpBinarySource,
        // Version is detection, not declaration: package tokens and
        // manifest-verified managed artifacts carry a version; a direct
        // local binary reports null (callers probe --version) so a pinned
        // profile constant never masquerades as the installed build.
        acpBinaryVersion: pkgVersion !== undefined
          ? pkgVersion
          : acpBinarySource === "managed"
            ? spec.acpVersionForTarget?.(ctx.platform, ctx.arch) ?? spec.acpVersion ?? null
            : installedPackage?.version ?? null,
        ...(installedPackage?.bundledCli === undefined ? {} : { bundledCli: installedPackage.bundledCli }),
        ...(resolvedViaFallbackCommand ? { resolvedViaFallbackCommand: true } : {}),
        ...(resolvedViaPackageRunner ? { resolvedViaPackageRunner: true } : {}),
      },
    }
  }
  const cause = probe.unknownCause?.cause ?? probe.failures.at(-1)?.cause
  return {
    source: first.source,
    outcome: {
      kind: "failed",
      reason: probe.unknownCause !== undefined ? "unresolvable" : (probe.failures.at(-1)?.reason ?? "unresolvable"),
      checked: probe.failures.map((failure) => ({
        target: failure.target,
        reason: failure.reason,
        ...(failure.cause === undefined ? {} : { detail: causeDetail(failure.cause) }),
      })),
    },
    ...(cause === undefined ? {} : { cause }),
  }
}

const readPackageBytes = (file: string, io: PlatformIo | undefined): Uint8Array | undefined => {
  try {
    if (io !== undefined) return io.readFile === undefined ? undefined : io.readFile(file)
    return readFileSync(file)
  } catch {
    return undefined
  }
}

const readPackageJson = (file: string, io: PlatformIo | undefined): Readonly<Record<string, unknown>> | undefined => {
  const bytes = readPackageBytes(file, io)
  if (bytes === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return asPlainRecord(parsed)
  } catch {
    return undefined
  }
}

const packageVersionField = (record: Readonly<Record<string, unknown>>): string | undefined => {
  const version = record["version"]
  return typeof version === "string" && version.trim() !== "" ? version.trim() : undefined
}

const readBundledPackageIdentities = (
  packageDir: string,
  declaredPackages: readonly string[],
  p: ReturnType<typeof pathFor>,
  io: PlatformIo | undefined,
): readonly BundledCliIdentity[] => {
  const bundled: BundledCliIdentity[] = []
  for (const expectedName of declaredPackages) {
    const manifest = readPackageJson(p.join(packageDir, "node_modules", ...expectedName.split("/"), "package.json"), io)
    if (manifest?.["name"] !== expectedName) continue
    const version = packageVersionField(manifest)
    if (version === undefined) continue
    bundled.push({ package: expectedName, version })
  }
  return bundled
}

// Detection-not-declaration: only profiles that declare `launch.acpPackage`
// may read installed package metadata. The executable is the canonical path
// resolved from the probe, so a later realpath race never throws here.
const detectInstalledPackageVersion = (
  executable: string,
  acpPackage: string,
  bundledCliPackages: readonly string[] | undefined,
  ctx: CrossOsEnv,
  io: PlatformIo | undefined,
): { readonly version: string; readonly bundledCli?: readonly BundledCliIdentity[] } | undefined => {
  const p = pathFor(ctx.platform)
  let dir = p.dirname(executable)
  for (let depth = 0; depth < 16; depth += 1) {
    const manifest = readPackageJson(p.join(dir, "package.json"), io)
    if (manifest?.["name"] === acpPackage) {
      const version = packageVersionField(manifest)
      if (version === undefined) return undefined
      const bundledCli = readBundledPackageIdentities(dir, bundledCliPackages ?? [], p, io)
      return { version, ...(bundledCli.length === 0 ? {} : { bundledCli }) }
    }
    const parent = p.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

// The frozen identity read: an artifact that vanished or went unreadable
// between probe and hash keeps the probe's evidence, never a forged claim.
const readIdentityQuietly = (
  executable: string,
  spec: LaunchSpec,
  io: PlatformIo | undefined,
): ArtifactIdentity | undefined => {
  try {
    return readArtifactIdentity(executable, spec.artifactDependencies?.(executable) ?? [], io)
  } catch {
    return undefined
  }
}

// The managed-selection pin check (MH-28/P-3): the resolved managed path's
// install tree must hash to the registry's measured member digests —
// primary plus every companion. A missing, corrupt, non-regular or
// unmeasured member refuses the resolution, so a managed artifact never
// launches on bytes nobody measured.
const verifyManagedSelection = (
  resolved: string,
  spec: LaunchSpec,
  ctx: CrossOsEnv,
  io: PlatformIo | undefined,
): IntegrityVerdict => {
  const manifest = spec.managedManifest?.(ctx.platform, ctx.arch)
  const p = pathFor(ctx.platform)
  const primary = manifest?.members.find((member) => member.name === p.basename(resolved))
  if (manifest === undefined || primary === undefined) {
    return { ok: false, reason: "unmeasured", cause: new Error("managed artifact has no measured member manifest") }
  }
  return verifyInstalledTargetIntegrity(
    p.dirname(resolved),
    { binary: primary, companions: manifest.members.filter((member) => member !== primary) },
    ctx,
    io,
  )
}

export const resolveAcpBinary = (
  spec: LaunchSpec,
  configured: ConfiguredLaunch,
  cwd: string,
  env: NodeJS.ProcessEnv,
  resolution?: LaunchResolution,
  target?: ExecutableTarget,
): AcpBinaryProvenance => {
  const resolved = resolution ?? resolveLaunch(spec, configured, cwd, env, target)
  const resolvedPath = resolved.outcome.kind === "resolved" ? resolved.outcome.executable : null
  const source = resolved.outcome.kind === "resolved" && resolved.outcome.acpBinarySource !== undefined
    ? resolved.outcome.acpBinarySource
    : acpSourceOf(spec, configured, resolvedPath, env, target)
  const provenance = resolveAcpProvenance(spec, resolved.outcome)
  const packageRunnerFallback = resolved.outcome.kind === "resolved" && resolved.outcome.resolvedViaPackageRunner === true
  return { ...provenance, source, ...(packageRunnerFallback ? { packageRunnerFallback: true } : {}) }
}

export const resolveDetectedBinaryPath = (
  spec: LaunchSpec,
  cwd: string,
  env: NodeJS.ProcessEnv,
  target?: ExecutableTarget,
  runtimeVariant?: "cli" | "language-server",
): string | null => {
  const resolution = resolveLaunch(spec, runtimeVariant === undefined ? {} : { runtimeVariant }, cwd, env, target)
  if (resolution.outcome.kind !== "resolved" || resolution.outcome.resolvedViaPackageRunner === true) {
    return null
  }
  return resolution.outcome.executable
}

export const resolveAcpProvenance = (
  spec: LaunchSpec,
  outcome: LaunchOutcome,
): Pick<AcpBinaryProvenance, "path" | "version" | "identity" | "package" | "bundledCli"> => {
  const resolvedPath = outcome.kind === "resolved" ? outcome.executable : null
  const identity = outcome.kind === "resolved" ? outcome.identity : undefined
  const identityField = identity === undefined ? {} : { identity }
  const pkg = outcome.kind === "resolved" ? outcome.package : undefined
  const packageField = pkg === undefined ? {} : { package: pkg }
  const carriedVersion = outcome.kind === "resolved" ? outcome.acpBinaryVersion : undefined
  const version = carriedVersion !== undefined ? carriedVersion : null
  const bundledCli = outcome.kind === "resolved" ? outcome.bundledCli : undefined
  return { path: resolvedPath, version, ...identityField, ...packageField, ...(bundledCli === undefined ? {} : { bundledCli }) }
}
