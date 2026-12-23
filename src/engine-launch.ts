// Neutral engine-launch leaf: the one owner of Harness ACP engine spawning.
// It imports no host plugin, delegation driver, or Harness profile module.
import { existsSync, readFileSync } from "node:fs"
import { Acp, bindExplicitSpawnEnv, markPreparedSpawnEnv, scrubSpawnEnv, stripLoaderEnv } from "./acp"
import { asPlainRecord } from "./protocol/plain-record"
import { stripIsolatedAccountEnv } from "./acp-frames"
import type { CatalogBinaryStamp } from "./acp-session-core"
import { catalogBinaryStampEqual } from "./acp-session-core"
import type { EngineSpawnInput } from "./engine-port"
import {
  LaunchResolutionError,
  replacePackageSpecInArgv,
  resolveAcpProvenance,
  resolveLaunch,
  selectLaunchCandidate,
  verifyManagedLaunchTarget,
  type AcpBinaryProvenance,
  type BundledCliIdentity,
  type ConfiguredLaunch,
  type ExecutableTarget,
  type LaunchOutcome,
  type LaunchResolution,
  type LaunchSpec,
} from "./launch-resolution"
import {
  isWindowsPlatform,
  mergeExplicitHarnessEnv,
  pathFor,
  probeLinuxCaBundle,
  readArtifactIdentity,
  realPathOf,
  resolveCommandProcessor,
  resolveCrossOsEnv,
  verifyArtifactIdentity,
  verifyExecutableFile,
  workspaceIdentity,
  type CrossOsEnv,
  type PlatformIo,
} from "./cross-os-platform"
import { stripEnvKeys } from "./launch-command-match"
import type { WireDialect } from "./wire-dialect"

// The narrowed structural view the factory actually reads — a profile's
// launch contract, wire dialect and install copy, never the
// delegation-shaped rest of HarnessProfile (which satisfies this view
// structurally without the leaf naming it).
export interface EngineLaunchView {
  readonly id: string
  readonly launch: LaunchSpec
  readonly dialect: WireDialect
  readonly copy: { readonly install: string }
  readonly accountIsolation?: { readonly envVars?: readonly string[] }
}

export interface EngineFsTakeoverEvidence {
  readonly harness: string
  readonly acpBinary: CatalogBinaryStamp
  readonly readTextFile?: boolean
  readonly writeTextFile?: boolean
  readonly evidence: string
}

export interface FsTakeoverProfileView {
  readonly id: string
  readonly launch?: {
    readonly defaultCommand?: string
    readonly acpVersion?: string
    readonly acpPackage?: string
  }
  readonly clientFsTakeover?: {
    readonly readTextFile: boolean
    readonly writeTextFile: boolean
    readonly evidence: string
  }
}

interface ParsedFloorVersion {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[] | null
}

const PRERELEASE_ID_RE = /^[0-9A-Za-z-]+$/
const DIGITS_ONLY_RE = /^\d+$/
const BUILD_META_SUFFIX_RE = /\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/
const SEMVER_WITH_PRERELEASE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

const parseSemverWithPrerelease = (raw: string): ParsedFloorVersion | undefined => {
  const trimmed = raw.trim()
  if (trimmed === "") return undefined
  const withoutBuild = trimmed.replace(BUILD_META_SUFFIX_RE, "")
  if (withoutBuild.includes("+")) return undefined
  const match = SEMVER_WITH_PRERELEASE_RE.exec(withoutBuild)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined
  let prerelease: readonly string[] | null = null
  if (match[4] !== undefined) {
    const parts = match[4].split(".")
    if (parts.some((part) => part === "" || !PRERELEASE_ID_RE.test(part))) return undefined
    prerelease = parts
  }
  return { major, minor, patch, prerelease }
}

const comparePrereleaseIdentifiers = (left: readonly string[], right: readonly string[]): number => {
  const len = Math.min(left.length, right.length)
  for (let i = 0; i < len; i += 1) {
    const a = left[i]!
    const b = right[i]!
    if (a === b) continue
    const aNum = DIGITS_ONLY_RE.test(a)
    const bNum = DIGITS_ONLY_RE.test(b)
    if (aNum && bNum) {
      const aBig = BigInt(a)
      const bBig = BigInt(b)
      if (aBig !== bBig) return aBig > bBig ? 1 : -1
      continue
    }
    if (aNum) return -1
    if (bNum) return 1
    return a > b ? 1 : -1
  }
  return left.length === right.length ? 0 : left.length > right.length ? 1 : -1
}

const compareParsedFloorVersion = (left: ParsedFloorVersion, right: ParsedFloorVersion): number => {
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  if (left.prerelease === null && right.prerelease === null) return 0
  if (left.prerelease === null) return 1
  if (right.prerelease === null) return -1
  return comparePrereleaseIdentifiers(left.prerelease, right.prerelease)
}

const versionAtLeastFloor = (declared: string, floor: string | undefined): boolean => {
  if (floor === undefined) return false
  const actual = parseSemverWithPrerelease(declared)
  const minimum = parseSemverWithPrerelease(floor)
  if (actual === undefined || minimum === undefined) return false
  return compareParsedFloorVersion(actual, minimum) >= 0
}

const normalizeManifestRelPath = (raw: string): string | undefined => {
  const trimmed = raw.trim().replaceAll("\\", "/")
  if (trimmed === "" || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) return undefined
  const stripped = trimmed.replace(/^(?:\.\/)+/, "")
  if (stripped === "") return undefined
  const segments = stripped.split("/").filter((seg) => seg !== "" && seg !== ".")
  if (segments.length === 0 || segments.some((seg) => seg === "..")) return undefined
  return segments.join("/")
}

const readManifestJson = (manifestPath: string, io: PlatformIo | undefined): Record<string, unknown> | undefined => {
  try {
    let rawText: string
    if (io !== undefined) {
      if (io.readFile === undefined) return undefined
      rawText = new TextDecoder().decode(io.readFile(manifestPath))
    } else {
      if (!existsSync(manifestPath)) return undefined
      rawText = readFileSync(manifestPath, "utf8")
    }
    return asPlainRecord(JSON.parse(rawText))
  } catch {
    return undefined
  }
}

const foldIdentityForPlatform = (value: string, platform: string): string => {
  const norm = workspaceIdentity(value, platform)
  return isWindowsPlatform(platform) ? norm.toLowerCase() : norm
}

// A direct local install qualifies only when its symlink-resolved realpath
// lives inside the exact pinned package and that package's manifest names the
// same package, carries a valid version (including prereleases strictly above
// floor) at or above the floor, and points its bin entry at this very file.
// Renamed wrappers, wrong-scope packages, below-floor prereleases, and path
// traversal bin targets fail closed.
const manifestBindsExecutable = (
  resolvedExecutable: string,
  expectedPackage: string,
  floor: string,
  ctx: CrossOsEnv,
  io: PlatformIo | undefined,
): boolean => {
  const p = pathFor(ctx.platform)
  const win = isWindowsPlatform(ctx.platform)
  let dir = p.dirname(resolvedExecutable)
  for (let depth = 0; depth < 16; depth += 1) {
    const rawRel = p.relative(dir, resolvedExecutable).replaceAll("\\", "/")
    const relative = normalizeManifestRelPath(rawRel)
    if (relative !== undefined && !relative.split("/").includes("node_modules")) {
      const manifest = readManifestJson(p.join(dir, "package.json"), io)
      if (
        manifest !== undefined &&
        manifest["name"] === expectedPackage &&
        typeof manifest["version"] === "string" &&
        versionAtLeastFloor(manifest["version"], floor)
      ) {
        const bin = manifest["bin"]
        const binTargets = typeof bin === "string"
          ? [bin]
          : bin !== null && typeof bin === "object" && !Array.isArray(bin)
            ? Object.values(bin).filter((value): value is string => typeof value === "string")
            : []
        const relCmp = win ? relative.toLowerCase() : relative
        const matched = binTargets.some((target) => {
          const normalized = normalizeManifestRelPath(target)
          if (normalized === undefined) return false
          return (win ? normalized.toLowerCase() : normalized) === relCmp
        })
        if (matched) return true
      }
    }
    const parent = p.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return false
}

// Genuine-proof gate for client-fs takeover: a frozen artifact identity or
// a canonical-looking basename certifies nothing about which binary is
// running. Certification requires a digest-verified managed source, an
// exact pinned package spec at a valid version at or above the floor, or a
// symlink-resolved realpath bound to that package's manifest bin + version.
const hasGenuineFsBinaryProof = (
  profile: FsTakeoverProfileView,
  provenance: AcpBinaryProvenance,
  resolvedExecutable: string,
  ctx: CrossOsEnv,
  io: PlatformIo | undefined,
): boolean => {
  const floor = profile.launch?.acpVersion
  if (provenance.version !== null && !versionAtLeastFloor(provenance.version, floor)) return false
  if (provenance.package !== undefined) {
    const expectedPackage = profile.launch?.acpPackage
    if (expectedPackage === undefined || floor === undefined) return false
    const match = /^((?:@[^/@]+\/)?[^@/]+)@([^@/]+)$/.exec(provenance.package.trim())
    return match !== null && match[1] === expectedPackage && versionAtLeastFloor(match[2] ?? "", floor)
  }
  if (provenance.source === "managed") return true
  const expectedPackage = profile.launch?.acpPackage
  if (expectedPackage === undefined || floor === undefined) return false
  return manifestBindsExecutable(resolvedExecutable, expectedPackage, floor, ctx, io)
}

export const buildProductionFsTakeoverEvidence = (
  profile: FsTakeoverProfileView,
  provenance: AcpBinaryProvenance | undefined,
  hostAdmitted: boolean,
  osTarget?: ExecutableTarget & { readonly env?: NodeJS.ProcessEnv },
): EngineFsTakeoverEvidence | undefined => {
  const qualification = profile.clientFsTakeover
  if (
    qualification === undefined ||
    !hostAdmitted ||
    provenance === undefined ||
    provenance.path === null ||
    provenance.identity === undefined ||
    provenance.packageRunnerFallback === true
  ) {
    return undefined
  }
  const ctx = resolveCrossOsEnv({
    platform: osTarget?.platform,
    arch: osTarget?.arch,
    homedir: osTarget?.homedir,
    ...(osTarget?.env === undefined ? {} : { env: osTarget.env }),
  })
  let resolvedExecutable: string
  try {
    resolvedExecutable = realPathOf(provenance.path, ctx, osTarget?.io)
  } catch {
    return undefined
  }
  if (
    foldIdentityForPlatform(resolvedExecutable, ctx.platform) !==
    foldIdentityForPlatform(provenance.identity.realpath, ctx.platform)
  ) {
    return undefined
  }
  if (!verifyExecutableFile(resolvedExecutable, ctx, osTarget?.io).ok) {
    return undefined
  }
  if (!hasGenuineFsBinaryProof(profile, provenance, resolvedExecutable, ctx, osTarget?.io)) {
    return undefined
  }
  return {
    harness: profile.id,
    acpBinary: {
      path: resolvedExecutable,
      version: provenance.version,
      identity: provenance.identity,
      ...(provenance.package === undefined ? {} : { package: provenance.package }),
    },
    readTextFile: qualification.readTextFile,
    writeTextFile: qualification.writeTextFile,
    evidence: qualification.evidence,
  }
}

export interface PreparedForeignCoverageChannel {
  readonly id: string
  readonly actions: readonly string[]
  readonly evidence: string
  readonly askMediation?: "host-owned"
}

export interface PreparedForeignCoverage {
  readonly channels: readonly PreparedForeignCoverageChannel[]
  readonly notes: readonly string[]
}

// The same shape the driver's NativeSpawnEngine accepts
// (native-delegation.ts): the shared engine-port spawn input plus a
// verified frozen launch claim for bound-child engine reconnection and
// optional evidenced client fs/* takeover inputs.
export interface EngineLaunchInput extends EngineSpawnInput {
  readonly launch?: Extract<LaunchOutcome, { readonly kind: "resolved" }>
  readonly hostPermissionAssertAvailable?: boolean
  readonly fsTakeoverEvidence?: EngineFsTakeoverEvidence
  readonly requestTimeoutMs?: number
  readonly extraArgs?: readonly string[]
  readonly osTarget?: ExecutableTarget
  readonly allowExplicitLookupOverrideStrip?: boolean
}

export interface PreparedEngineLaunch {
  readonly acpBinaryProvenance: CatalogBinaryStamp & {
    readonly bundledCli?: readonly BundledCliIdentity[]
  }
  readonly clientCapabilities: {
    readonly fs: {
      readonly readTextFile: boolean
      readonly writeTextFile: boolean
    }
    readonly plan?: boolean
    readonly subagents?: boolean
  }
  readonly foreignCoverage: PreparedForeignCoverage
  readonly commandProcessor?: string
  readonly resolvedLaunch?: Extract<LaunchOutcome, { readonly kind: "resolved" }>
  readonly spawn: () => Promise<Acp>
}

const isBatchWrapperTarget = (target: string | undefined): boolean =>
  target !== undefined && /\.(cmd|bat)$/i.test(target)

export const resolveLaunchCommandProcessor = (
  launched: string,
  argv0: string | undefined,
  ctx: CrossOsEnv,
  io?: PlatformIo,
): string | undefined => {
  if (!isWindowsPlatform(ctx.platform)) return undefined
  if (!isBatchWrapperTarget(launched) && !isBatchWrapperTarget(argv0)) return undefined
  return resolveCommandProcessor(ctx, io)
}

function rewordLaunchError(
  view: EngineLaunchView,
  error: unknown,
  launchCtx?: CrossOsEnv,
  launchEnv?: Readonly<Record<string, string>>,
): never {
  const hasCustomInstallCopy =
    view.launch.defaultCommand === undefined ||
    view.launch.managedInstall !== undefined ||
    view.launch.managedInstallFor !== undefined
  if (error instanceof LaunchResolutionError && (error.reason === "missing" || error.reason === "non-executable") && hasCustomInstallCopy) {
    const linuxManagedAbsent =
      launchCtx?.platform === "linux" &&
      view.launch.managedInstallFor !== undefined &&
      view.launch.managedInstallFor(launchEnv ?? {}, view.launch.managedInstall, launchCtx) === undefined
    const cmd = view.launch.defaultCommand ?? view.id
    const acpEntry = launchCtx !== undefined ? view.launch.argv(cmd, undefined, launchCtx.platform).join(" ") : cmd
    const guidance = linuxManagedAbsent
      ? `${view.copy.install} (Linux has no per-member managed fallback; install \`${acpEntry}\` on PATH or set ${view.launch.envOverride} / harnesses.${view.id}.bin)`
      : view.copy.install
    throw new LaunchResolutionError(
      error.data.command,
      error.data.failures,
      error.cause,
      `LOCAL ${view.id} startup: ${JSON.stringify(error.data.command)} is ${error.reason}; checked ${error.data.checkedLocations.join(", ")}. ${guidance}`,
    )
  }
  throw error
}

function resolveEffectiveFsDecision(
  view: Pick<EngineLaunchView, "id">,
  provenance: CatalogBinaryStamp,
  input: Pick<EngineLaunchInput, "events" | "hostPermissionAssertAvailable" | "fsTakeoverEvidence" | "clientCapabilities">,
  platform?: string,
): {
  readonly clientCapabilities: {
    readonly fs: {
      readonly readTextFile: boolean
      readonly writeTextFile: boolean
    }
    readonly plan?: boolean
    readonly subagents?: boolean
  }
  readonly foreignCoverage: PreparedForeignCoverage
} {
  const evidence = input.fsTakeoverEvidence
  const hasHostAssert = input.hostPermissionAssertAvailable === true
  const normalizePath = (value: string): string => {
    const norm = workspaceIdentity(value, platform)
    return isWindowsPlatform(platform) ? norm.toLowerCase() : norm
  }
  const stampMatches =
    evidence !== undefined &&
    evidence.harness === view.id &&
    evidence.acpBinary.identity !== undefined &&
    catalogBinaryStampEqual(evidence.acpBinary, provenance, normalizePath) &&
    evidence.evidence.trim() !== ""

  const requestedRead = input.clientCapabilities?.fs?.readTextFile !== false
  const requestedWrite = input.clientCapabilities?.fs?.writeTextFile !== false
  const readTextFile =
    stampMatches &&
    hasHostAssert &&
    requestedRead &&
    evidence.readTextFile === true &&
    typeof input.events.onReadTextFile === "function"
  const writeTextFile =
    stampMatches &&
    hasHostAssert &&
    requestedWrite &&
    evidence.writeTextFile === true &&
    typeof input.events.onWriteTextFile === "function"

  const actions: string[] = []
  if (readTextFile) actions.push("read")
  if (writeTextFile) actions.push("edit")
  if (readTextFile || writeTextFile) actions.push("external_directory")

  const channels: PreparedForeignCoverageChannel[] =
    actions.length > 0 && evidence !== undefined
      ? [
          {
            id: "client-fs",
            actions: Object.freeze(actions),
            evidence: evidence.evidence,
            askMediation: "host-owned",
          },
        ]
      : []

  const notes: string[] =
    channels.length > 0
      ? [
          `${view.id}: client capabilities advertise fs:{readTextFile:${String(readTextFile)},writeTextFile:${String(writeTextFile)}} terminal:false under verified artifact ${provenance.path}`,
        ]
      : [
          `${view.id}: client capabilities advertise fs:false terminal:false — no evidenced client fs/terminal takeover applies to selected acpBinary ${provenance.path}; residual session/request_permission asks are agent-discretion and never a pre-action boundary`,
        ]

  const plan = input.clientCapabilities?.plan === true && typeof input.events.onUpdate === "function"
  const subagents = input.clientCapabilities?.subagents === true && typeof input.events.onUpdate === "function"
  return {
    clientCapabilities: Object.freeze({
      fs: Object.freeze({
        readTextFile,
        writeTextFile,
      }),
      ...(plan ? { plan: true } : {}),
      ...(subagents ? { subagents: true } : {}),
    }),
    foreignCoverage: Object.freeze({
      channels: Object.freeze(channels),
      notes: Object.freeze(notes),
    }),
  }
}

export const resolveLiveEngineFsCoverage = (
  view: Pick<EngineLaunchView, "id">,
  engine: {
    readonly acpBinaryProvenance?: CatalogBinaryStamp
    readonly clientCapabilities?: {
      readonly fs: {
        readonly readTextFile: boolean
        readonly writeTextFile: boolean
      }
      readonly plan?: boolean
      readonly subagents?: boolean
    }
  },
  input: Pick<EngineLaunchInput, "events" | "hostPermissionAssertAvailable" | "fsTakeoverEvidence">,
): PreparedForeignCoverage => {
  if (engine.acpBinaryProvenance === undefined || engine.clientCapabilities === undefined) {
    return Object.freeze({
      channels: Object.freeze([]),
      notes: Object.freeze([
        `${view.id}: client capabilities advertise fs:false terminal:false — live engine carries no recorded acpBinaryProvenance or clientCapabilities; residual session/request_permission asks are agent-discretion and never a pre-action boundary`,
      ]),
    })
  }
  return resolveEffectiveFsDecision(view, engine.acpBinaryProvenance, {
    events: input.events,
    hostPermissionAssertAvailable: input.hostPermissionAssertAvailable,
    fsTakeoverEvidence: input.fsTakeoverEvidence,
    clientCapabilities: engine.clientCapabilities,
  }).foreignCoverage
}

const pinnedArtifactLaunches = new WeakSet<object>()

export const markPinnedArtifactLaunch = <T extends object>(launch: T): T => {
  pinnedArtifactLaunches.add(launch)
  return launch
}

export interface PreparedProfileLaunchEnv {
  readonly launchEnv: Record<string, string>
  readonly launchCtx: CrossOsEnv
}

const hasLaunchEnvKey = (envMap: Readonly<Record<string, string | undefined>>, key: string, platform: string): boolean => {
  if (envMap[key] !== undefined) return true
  if (!isWindowsPlatform(platform)) return false
  const upper = key.toUpperCase()
  return Object.entries(envMap).some(([k, v]) => v !== undefined && k.toUpperCase() === upper)
}

const withLinuxCaDefaults = (
  launchEnv: Record<string, string>,
  launchCtx: CrossOsEnv,
  osTarget?: ExecutableTarget,
): { readonly launchEnv: Record<string, string>; readonly launchCtx: CrossOsEnv } => {
  if (launchCtx.platform !== "linux") return { launchEnv, launchCtx }
  if (launchEnv.SSL_CERT_FILE !== undefined || launchEnv.NODE_EXTRA_CA_CERTS !== undefined) {
    return { launchEnv, launchCtx }
  }
  const caBundle = probeLinuxCaBundle(launchCtx, osTarget?.io)
  if (caBundle === undefined) return { launchEnv, launchCtx }
  const enriched = { ...launchEnv, SSL_CERT_FILE: caBundle, NODE_EXTRA_CA_CERTS: caBundle }
  return {
    launchEnv: enriched,
    launchCtx: resolveCrossOsEnv({
      platform: osTarget?.platform,
      arch: osTarget?.arch,
      homedir: osTarget?.homedir,
      env: enriched,
    }),
  }
}

// The one launch-env preparation every spawn path shares: loader/secret
// scrub, dialect defaults, isolated-account stripping, explicit harness env
// binding, and Linux CA defaults. Auth flows that spawn a vendor CLI
// directly (Antigravity OAuth) route through here so no ambient secret,
// missing CA bundle, or missing dialect default can leak into that spawn.
export const prepareProfileLaunchEnv = (
  view: EngineLaunchView,
  env: NodeJS.ProcessEnv,
  extraEnv: Readonly<Record<string, string>> | undefined,
  isolateAccount: boolean,
  osTarget?: ExecutableTarget,
): PreparedProfileLaunchEnv => {
  const scrubbedEnv = stripLoaderEnv(scrubSpawnEnv({ ...env }, view.dialect))
  const baseCtx = resolveCrossOsEnv({
    platform: osTarget?.platform,
    arch: osTarget?.arch,
    homedir: osTarget?.homedir,
    env: scrubbedEnv,
  })
  const baseScrubbedEnv = isolateAccount
    ? stripIsolatedAccountEnv(scrubbedEnv, view.accountIsolation?.envVars ?? [], baseCtx.platform)
    : scrubbedEnv
  const dialectDefaults = view.dialect.defaultSpawnEnv
  const missingDefaults =
    dialectDefaults === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(dialectDefaults).filter(
            ([key]) =>
              !hasLaunchEnvKey(baseScrubbedEnv, key, baseCtx.platform) &&
              (extraEnv === undefined || !hasLaunchEnvKey(extraEnv, key, baseCtx.platform)),
          ),
        )
  const effectiveExtra =
    missingDefaults !== undefined && Object.keys(missingDefaults).length > 0
      ? { ...missingDefaults, ...extraEnv }
      : extraEnv
  const merged =
    effectiveExtra === undefined
      ? { ...baseScrubbedEnv }
      : mergeExplicitHarnessEnv(baseScrubbedEnv, effectiveExtra, baseCtx.platform)
  const cleaned = Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  const withCa = withLinuxCaDefaults(
    cleaned,
    resolveCrossOsEnv({
      platform: osTarget?.platform,
      arch: osTarget?.arch,
      homedir: osTarget?.homedir,
      env: cleaned,
    }),
    osTarget,
  )
  const boundEnv = effectiveExtra === undefined ? withCa.launchEnv : bindExplicitSpawnEnv(withCa.launchEnv, effectiveExtra)
  return { launchEnv: markPreparedSpawnEnv(boundEnv), launchCtx: withCa.launchCtx }
}

export const prepareProfileEngine = (
  view: EngineLaunchView,
  configured?: string | ((accountId?: string) => ConfiguredLaunch),
  env: NodeJS.ProcessEnv = process.env,
  extraEnv?: Readonly<Record<string, string>> | ((accountId?: string) => Readonly<Record<string, string>>),
  shouldIsolateAccount?: (accountId: string) => boolean,
): ((input: EngineLaunchInput) => PreparedEngineLaunch) => {
  // MH-25 (REQ-HARN-08, PROH-11): the shared helper scrubs the caller's
  // environment once before candidate selection, PATH resolution and child
  // spawn so no stripped variable can steer executable lookup or leak into
  // the foreign ACP subprocess.
  const effectiveEnv = (
    accountId?: string,
    osTarget?: ExecutableTarget,
  ): { readonly launchEnv: Record<string, string>; readonly launchCtx: CrossOsEnv } => {
    const isolateAccount = accountId !== undefined && (shouldIsolateAccount === undefined || shouldIsolateAccount(accountId))
    const resolvedExtra = typeof extraEnv === "function" ? extraEnv(accountId) : extraEnv
    return prepareProfileLaunchEnv(view, env, resolvedExtra, isolateAccount, osTarget)
  }
  const assertExecutable = (bin: string, launched: string, launchCtx: CrossOsEnv, io?: PlatformIo): void => {
    const verify = verifyExecutableFile(launched, launchCtx, io)
    if (!verify.ok) {
      throw new LaunchResolutionError(
        bin,
        [{ target: launched, reason: verify.reason === "missing" ? "missing" : "non-executable", cause: verify.cause }],
        verify.cause,
        undefined,
        { displayName: view.dialect.displayName, envOverride: view.launch.envOverride },
      )
    }
  }
  const assertManagedIntegrity = (
    bin: string,
    launched: string,
    launchEnv: Record<string, string>,
    identityPath?: string,
    osTarget?: ExecutableTarget,
  ): boolean => {
    const candidates = identityPath !== undefined && identityPath !== launched ? [identityPath, launched] : [launched]
    for (const candidate of candidates) {
      const managedCheck = verifyManagedLaunchTarget(view.launch, candidate, launchEnv, osTarget)
      if (managedCheck.kind === "failed") {
        const member = managedCheck.member === undefined ? "" : ` member=${managedCheck.member}`
        const detail = managedCheck.detail === undefined ? "" : `; detail ${managedCheck.detail}`
        throw new LaunchResolutionError(
          bin,
          [{ target: managedCheck.target, reason: "integrity", cause: managedCheck.cause }],
          managedCheck.cause,
          `${view.id}: managed artifact integrity verification failed${member}${detail}; refusing foreign startup`,
        )
      }
      if (managedCheck.kind === "verified") return true
    }
    return false
  }
  return (input: EngineLaunchInput): PreparedEngineLaunch => {
    const { launchEnv, launchCtx } = effectiveEnv(input.accountId, input.osTarget)
    const frozen = input.launch
    let bin: string
    let resolved: LaunchResolution
    if (frozen !== undefined) {
      bin = frozen.executable
      if (pinnedArtifactLaunches.has(frozen) && typeof configured === "function") {
        const configuredLaunch = configured(input.accountId)
        const discovered = frozen.identity?.path ?? frozen.executable
        const baseArgv = view.launch.variantArgv !== undefined
          ? view.launch.variantArgv(frozen.executable, configuredLaunch.runtimeVariant, discovered, launchCtx.platform)
          : view.launch.argv(frozen.executable, discovered, launchCtx.platform)
        const rebuilt = configuredLaunch.extraArgs !== undefined && configuredLaunch.extraArgs.length > 0
          ? [...baseArgv, ...configuredLaunch.extraArgs]
          : baseArgv
        // Pinned package wins over current runtimeVariant on cold restart.
        const argv = frozen.package === undefined ? rebuilt : replacePackageSpecInArgv(rebuilt, frozen.package)
        resolved = { source: "default", outcome: { ...frozen, argv } }
      } else {
        resolved = { source: "default", outcome: frozen }
      }
    } else {
      const configuredLaunch = typeof configured === "function" ? configured(input.accountId) : { optionBin: configured }
      const hasExplicitOptionBin = configuredLaunch.optionBin !== undefined && configuredLaunch.optionBin.trim() !== ""
      const lookupEnv =
        input.allowExplicitLookupOverrideStrip === true && hasExplicitOptionBin
          ? stripEnvKeys(launchEnv, [view.launch.envOverride, ...(view.launch.envOverrideAliases ?? [])], launchCtx.platform)
          : launchEnv
      const selected = selectLaunchCandidate(view.launch, configuredLaunch, lookupEnv, input.osTarget)
      if (selected === undefined) throw new Error(`${view.id}: no launch command — ${view.copy.install}`)
      bin = selected.command
      resolved = resolveLaunch(view.launch, configuredLaunch, input.cwd, lookupEnv, input.osTarget)
    }
    try {
      if (resolved.outcome.kind !== "resolved") {
        const failure = resolved.outcome
        if (failure.reason === "integrity") {
          const check = failure.checked.at(-1)
          const member = check?.member === undefined ? "" : ` member=${check.member}`
          const detail = check?.detail === undefined ? "" : `; detail ${check.detail}`
          throw new LaunchResolutionError(
            bin,
            [{ target: check?.target ?? bin, reason: "integrity", cause: resolved.cause }],
            resolved.cause,
            `${view.id}: managed artifact integrity verification failed${member}${detail}; refusing foreign startup`,
          )
        }
        const failures = failure.checked.map((check) => ({
          target: check.target,
          reason: check.reason === "non-executable" ? "non-executable" as const : "missing" as const,
          cause: resolved.cause,
        }))
        throw new LaunchResolutionError(
          bin,
          failures,
          resolved.cause,
          undefined,
          { displayName: view.dialect.displayName, envOverride: view.launch.envOverride },
        )
      }
      let launched = resolved.outcome.executable
      let managedVerified = false
      if (frozen !== undefined) {
        assertExecutable(bin, launched, launchCtx, input.osTarget?.io)
        if (frozen.identity !== undefined) {
          const verdict = verifyArtifactIdentity(frozen.identity, input.osTarget?.io)
          if (!verdict.ok) {
            throw new LaunchResolutionError(
              bin,
              [{ target: launched, reason: "integrity", cause: verdict.cause }],
              verdict.cause,
              `${view.id}: artifact changed since launch was resolved; refusing foreign startup`,
            )
          }
        }
        managedVerified = assertManagedIntegrity(bin, launched, launchEnv, frozen.identity?.path, input.osTarget)
      } else {
        launched = realPathOf(launched, launchCtx, input.osTarget?.io)
        assertExecutable(bin, launched, launchCtx, input.osTarget?.io)
      }
      const identity = resolved.outcome.identity ?? readArtifactIdentity(
        launched,
        view.launch.artifactDependencies?.(launched) ?? [],
        input.osTarget?.io,
      )
      const acpBinarySource =
        resolved.outcome.acpBinarySource ?? (frozen !== undefined && managedVerified ? "managed" : undefined)
      const acpBinaryVersion =
        resolved.outcome.acpBinaryVersion !== undefined
          ? resolved.outcome.acpBinaryVersion
          : (frozen !== undefined && managedVerified
            ? (view.launch.acpVersionForTarget?.(launchCtx.platform, launchCtx.arch) ?? view.launch.acpVersion ?? null)
            : undefined)
      const bundledCli = resolved.outcome.bundledCli
      const launch: Extract<LaunchOutcome, { readonly kind: "resolved" }> = {
        kind: "resolved",
        executable: launched,
        argv: resolved.outcome.argv,
        identity,
        ...(resolved.outcome.package === undefined ? {} : { package: resolved.outcome.package }),
        ...(acpBinarySource === undefined ? {} : { acpBinarySource }),
        ...(acpBinaryVersion === undefined ? {} : { acpBinaryVersion }),
        ...(bundledCli === undefined ? {} : { bundledCli }),
      }
      const provenance = resolveAcpProvenance(view.launch, launch)
      const acpBinaryProvenance: PreparedEngineLaunch["acpBinaryProvenance"] = Object.freeze({
        path: launched,
        version: provenance.version,
        identity,
        ...(provenance.package === undefined ? {} : { package: provenance.package }),
        ...(provenance.bundledCli === undefined ? {} : { bundledCli: provenance.bundledCli }),
      })
      const commandProcessor = resolveLaunchCommandProcessor(launched, launch.argv[0], launchCtx, input.osTarget?.io)
      const preparedArgv = Object.freeze([
        ...launch.argv,
        ...(input.extraArgs ?? []),
      ])
      const decision = resolveEffectiveFsDecision(view, acpBinaryProvenance, input, launchCtx.platform)

      return Object.freeze({
        acpBinaryProvenance,
        clientCapabilities: decision.clientCapabilities,
        foreignCoverage: decision.foreignCoverage,
        resolvedLaunch: launch,
        ...(commandProcessor !== undefined ? { commandProcessor } : {}),
        spawn: async () => {
          try {
            assertExecutable(bin, launched, launchCtx, input.osTarget?.io)
            const verdict = verifyArtifactIdentity(identity, input.osTarget?.io)
            if (!verdict.ok) {
              throw new LaunchResolutionError(
                bin,
                [{ target: launched, reason: "integrity", cause: verdict.cause }],
                verdict.cause,
                `${view.id}: artifact changed since launch was resolved; refusing foreign startup`,
              )
            }
            assertManagedIntegrity(bin, launched, launchEnv, identity.path, input.osTarget)
            if (commandProcessor !== undefined && !verifyExecutableFile(commandProcessor, launchCtx, input.osTarget?.io).ok) {
              throw new Error(`${view.id}: pinned Windows command processor (cmd.exe) changed since launch was resolved`)
            }
            return await Acp.spawn({
              argv: preparedArgv,
              cwd: input.cwd,
              autoApprove: false,
              events: input.events,
              clientCapabilities: decision.clientCapabilities,
              dialect: view.dialect,
              spec: view.launch,
              env: launchEnv,
              acpBinaryProvenance,
              commandProcessor,
              ...(input.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: input.requestTimeoutMs }),
            })
          } catch (error) {
            return rewordLaunchError(view, error, launchCtx, launchEnv)
          }
        },
      })
    } catch (error) {
      return rewordLaunchError(view, error, launchCtx, launchEnv)
    }
  }
}

// New-child cold launches carry the call's resolved launch from its verified
// claim. The accessor is only for a bound child's engine reconnection. An
// already-running engine retains its executable until it closes.
export const spawnProfileEngine = (
  view: EngineLaunchView,
  configured?: string | (() => ConfiguredLaunch),
  env: NodeJS.ProcessEnv = process.env,
  extraEnv?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>),
): ((input: EngineLaunchInput) => Promise<Acp>) => {
  const prepare = prepareProfileEngine(view, configured, env, extraEnv)
  return async (input) => prepare(input).spawn()
}
