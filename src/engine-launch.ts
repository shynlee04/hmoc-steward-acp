// Neutral engine-launch leaf: the one owner of Harness ACP engine spawning.
// It imports no host plugin, delegation driver, or Harness profile module.
import { Acp, bindExplicitSpawnEnv, markPreparedSpawnEnv, scrubSpawnEnv, stripLoaderEnv } from "./acp"
import { stripIsolatedAccountEnv } from "./acp-frames"
import type { CatalogBinaryStamp } from "./acp-session-core"
import type { InitializeResult } from "./acp-types"
import {
  evaluateTrustedQualification,
  QUALIFICATION_DIGESTS,
  type BundleQualificationVerifier,
  type ClientFsAction,
  type RouteQualificationContext,
  type RouteQualificationEnv,
  type RouteQualificationInput,
} from "./core/qualification-receipt"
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
  type CrossOsEnv,
  type PlatformIo,
} from "./cross-os-platform"
import { stripEnvKeys } from "./launch-command-match"
import type { WireDialect } from "./wire-dialect-core"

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

export interface PreparedForeignCoverageChannel {
  readonly id: string
  readonly actions: readonly string[]
  readonly evidence: string
  readonly askMediation?: "host-owned"
  readonly denyInterception?: boolean
  readonly denyActions?: readonly string[]
}

export interface PreparedForeignCoverage {
  readonly channels: readonly PreparedForeignCoverageChannel[]
  readonly notes: readonly string[]
}

// The same shape the driver's NativeSpawnEngine accepts
// (native-delegation.ts): the shared engine-port spawn input plus a
// verified frozen launch claim for bound-child engine reconnection and
// trusted bundle qualification verifier inputs.
export interface EngineLaunchInput extends EngineSpawnInput {
  readonly launch?: Extract<LaunchOutcome, { readonly kind: "resolved" }>
  readonly hostPermissionAssertAvailable?: boolean
  // Untrusted legacy caller assertion field — accepted structurally for
  // negative forgery tests, never trusted to confer client-fs coverage.
  readonly fsTakeoverEvidence?: EngineFsTakeoverEvidence
  readonly qualificationVerifier?: BundleQualificationVerifier
  readonly qualificationRoute?: RouteQualificationInput
  readonly requestTimeoutMs?: number
  readonly extraArgs?: readonly string[]
  readonly osTarget?: ExecutableTarget
  readonly allowExplicitLookupOverrideStrip?: boolean
}

export interface PreparedEngineLaunch {
  readonly acpBinaryProvenance: CatalogBinaryStamp & {
    readonly bundledCli?: readonly BundledCliIdentity[]
  }
  readonly preparedArgv?: readonly string[]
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

const computeMeasuredDependencyDigest = (
  provenance: CatalogBinaryStamp,
  route: RouteQualificationContext,
  platform: string | undefined,
): string | undefined => {
  const deps = provenance.identity?.dependencies ?? []
  try {
    if (route.dependencyEntries !== undefined) {
      if (deps.length > 0) {
        const entryHashes = new Set(route.dependencyEntries.map(([, sha]) => sha))
        if (deps.some((dep) => dep.sha256 === null || !entryHashes.has(dep.sha256))) return undefined
      }
      return QUALIFICATION_DIGESTS.dependency(route.dependencyEntries)
    }
    if (deps.length === 0) return QUALIFICATION_DIGESTS.dependency([])
    const p = pathFor(platform)
    const baseDir = p.dirname(provenance.identity?.realpath ?? provenance.path)
    const derived: Array<readonly [string, string]> = []
    for (const dep of deps) {
      if (dep.realpath === null || dep.sha256 === null) return undefined
      const rel = p.relative(baseDir, dep.realpath).replaceAll("\\", "/")
      if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) return undefined
      derived.push([`dep/${rel}`, dep.sha256])
    }
    return QUALIFICATION_DIGESTS.dependency(derived)
  } catch {
    return undefined
  }
}

function resolveEffectiveFsDecision(
  view: Pick<EngineLaunchView, "id">,
  provenance: CatalogBinaryStamp,
  argv: readonly string[],
  input: Pick<
    EngineLaunchInput,
    "events" | "hostPermissionAssertAvailable" | "qualificationVerifier" | "qualificationRoute" | "clientCapabilities"
  >,
  options?: {
    readonly platform?: string
    readonly packageRunnerFallback?: boolean
    readonly initialized?: InitializeResult
  },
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
  const hasHostAssert = input.hostPermissionAssertAvailable === true
  const resolvedBin = provenance.identity?.realpath
  const route =
    typeof input.qualificationRoute === "function"
      ? resolvedBin === undefined
        ? undefined
        : input.qualificationRoute({ resolvedBin, argv, provenanceVersion: provenance.version })
      : input.qualificationRoute
  const protocolVersion = options?.initialized?.protocolVersion ?? route?.protocolVersion ?? 1

  let askActions: readonly ClientFsAction[] = []
  let denyActions: readonly ClientFsAction[] = []
  let matchedEvidenceDigests: readonly string[] = []

  if (
    hasHostAssert &&
    options?.packageRunnerFallback !== true &&
    input.qualificationVerifier !== undefined &&
    route !== undefined &&
    provenance.identity !== undefined &&
    resolvedBin !== undefined &&
    protocolVersion === 1
  ) {
    const depDigest = computeMeasuredDependencyDigest(provenance, route, options?.platform)
    let launchDigest: string | undefined
    try {
      const effectiveArgv = argv.length > 0 ? argv : (route.argv ?? [])
      launchDigest = QUALIFICATION_DIGESTS.launch({
        target: route.target,
        variant: route.variant,
        resolvedBin,
        argv: effectiveArgv,
        envPairs: route.envPairs ?? [],
        mountArgs: route.mountArgs ?? [],
      })
    } catch {
      launchDigest = undefined
    }
    if (depDigest !== undefined && launchDigest !== undefined) {
      const liveHandshakeVer = options?.initialized?.agentInfo?.version?.trim()
      const measuredVersion =
        liveHandshakeVer !== undefined && liveHandshakeVer.length > 0
          ? liveHandshakeVer
          : (route.versionOverride ?? provenance.version)
      const decision = evaluateTrustedQualification(input.qualificationVerifier, {
        harnessId: view.id,
        variant: route.variant,
        version: measuredVersion,
        executableSha256: provenance.identity.sha256,
        dependencyDigest: depDigest,
        target: route.target,
        launchDigest,
        accountScope: route.accountScope,
        publisher: route.publisher,
        hostVersion: route.hostVersion,
        enforcementRevision: route.enforcementRevision,
        protocolVersion,
        dialectId: route.dialectId,
        authContextDigest: route.authContextDigest,
        policyDigest: route.policyDigest,
        effectiveMode: route.effectiveMode,
        now: route.now,
      })
      if (decision.status === "qualified") {
        askActions = decision.askActions
        denyActions = decision.denyActions
        matchedEvidenceDigests = decision.matchedEvidenceDigests
      }
    }
  }

  const allMatched = new Set<ClientFsAction>([...askActions, ...denyActions])
  const requestedRead = input.clientCapabilities?.fs?.readTextFile !== false
  const requestedWrite = input.clientCapabilities?.fs?.writeTextFile !== false
  const hasReadCallback = typeof input.events.onReadTextFile === "function"
  const hasWriteCallback = typeof input.events.onWriteTextFile === "function"
  const externalDirectoryBacked =
    hasHostAssert &&
    requestedRead &&
    requestedWrite &&
    allMatched.has("external_directory") &&
    hasReadCallback &&
    hasWriteCallback
  const readTextFile =
    hasHostAssert &&
    requestedRead &&
    hasReadCallback &&
    (allMatched.has("read") || externalDirectoryBacked)
  const writeTextFile =
    hasHostAssert &&
    requestedWrite &&
    hasWriteCallback &&
    (allMatched.has("edit") || externalDirectoryBacked)

  const filterBacked = (actions: readonly ClientFsAction[]): readonly ClientFsAction[] =>
    actions.filter((action) =>
      action === "read" ? readTextFile : action === "edit" ? writeTextFile : readTextFile && writeTextFile,
    )
  const effectiveAsk = filterBacked(askActions)
  const effectiveDeny = filterBacked(denyActions)

  const channels: PreparedForeignCoverageChannel[] =
    effectiveAsk.length > 0 || effectiveDeny.length > 0
      ? [
          {
            id: "client-fs",
            actions: Object.freeze(effectiveAsk.length > 0 ? [...effectiveAsk] : [...effectiveDeny]),
            evidence: `trusted-qualification-receipt:${matchedEvidenceDigests.join(",")}`,
            ...(effectiveAsk.length > 0 ? { askMediation: "host-owned" as const } : {}),
            denyInterception: effectiveDeny.length > 0,
            denyActions: Object.freeze([...effectiveDeny]),
          },
        ]
      : []

  const notes: string[] =
    channels.length > 0
      ? [
          `${view.id}: client capabilities advertise fs:{readTextFile:${String(readTextFile)},writeTextFile:${String(writeTextFile)}} terminal:false under trusted qualification receipt for ${provenance.path}`,
        ]
      : [
          `${view.id}: client capabilities advertise fs:false terminal:false — no trusted qualification receipt covers selected acpBinary ${provenance.path}; residual session/request_permission asks are agent-discretion and never a pre-action boundary`,
        ]

  const plan = input.clientCapabilities?.plan === true && typeof input.events.onUpdate === "function"
  const subagents = input.clientCapabilities?.subagents === true && typeof input.events.onUpdate === "function"
  return {
    clientCapabilities: Object.freeze({
      fs: Object.freeze({ readTextFile, writeTextFile }),
      ...(plan ? { plan: true } : {}),
      ...(subagents ? { subagents: true } : {}),
    }),
    foreignCoverage: Object.freeze({
      channels: Object.freeze(channels),
      notes: Object.freeze(notes),
    }),
  }
}

export const buildRouteQualificationContext = (input: {
  readonly harnessId: string
  readonly dialectId: string
  readonly platform: string
  readonly arch: string
  readonly authEpoch: number
  readonly accountId?: string
  readonly effectiveMode: string | undefined
  readonly orderedRules: readonly (readonly [string, string, "allow" | "deny" | "ask"])[]
  readonly protectedPaths: readonly string[]
  readonly independentChannels: readonly string[]
  readonly env: RouteQualificationEnv
  readonly resolvedBin: string
  readonly argv?: readonly string[]
  readonly versionOverride?: string
  readonly fallbackVariant?: string
}): RouteQualificationContext | undefined => {
  if (input.effectiveMode === undefined || input.effectiveMode.trim() === "" || input.effectiveMode === "unknown") {
    return undefined
  }
  const accountScope = input.env.accountScope?.(input.accountId) ?? (input.accountId ?? "default")
  const auth = input.env.authContext?.({
    ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
    authEpoch: input.authEpoch,
    resolvedBin: input.resolvedBin,
    platform: input.platform,
  })
  const variant = auth?.variant ?? input.fallbackVariant ?? ""
  if (variant.trim() === "") return undefined
  try {
    const authContextDigest = QUALIFICATION_DIGESTS.authContext({
      harnessId: input.harnessId,
      accountScope,
      authEpoch: input.authEpoch,
      storedVariant: auth?.storedVariant ?? null,
      mountIdentity: auth?.mountIdentity ?? null,
    })
    const policyDigest = QUALIFICATION_DIGESTS.policy({
      effectiveMode: input.effectiveMode,
      orderedRules: input.orderedRules,
      protectedPaths: input.protectedPaths,
      channels: input.independentChannels,
    })
    return {
      target: `${input.platform}-${input.arch}`,
      variant,
      accountScope,
      publisher: input.env.publisher,
      hostVersion: input.env.hostVersion,
      enforcementRevision: input.env.enforcementRevision,
      protocolVersion: 1,
      dialectId: input.dialectId,
      authContextDigest,
      policyDigest,
      effectiveMode: input.effectiveMode,
      now: input.env.now?.() ?? new Date().toISOString(),
      ...(input.argv === undefined ? {} : { argv: input.argv }),
      ...(auth?.dependencyEntries === undefined ? {} : { dependencyEntries: auth.dependencyEntries }),
      ...(auth?.envPairs === undefined ? {} : { envPairs: auth.envPairs }),
      ...(auth?.mountArgs === undefined ? {} : { mountArgs: auth.mountArgs }),
      ...(input.versionOverride !== undefined
        ? { versionOverride: input.versionOverride }
        : auth?.version !== undefined
          ? { versionOverride: auth.version }
          : {}),
    }
  } catch {
    return undefined
  }
}

export const mergeIndependentForeignCoverage = (
  base: { readonly channels: readonly PreparedForeignCoverageChannel[] } | undefined,
  fsCoverage: PreparedForeignCoverage,
): { readonly channels: readonly PreparedForeignCoverageChannel[]; readonly notes?: readonly string[] } => {
  const independent = (base?.channels ?? []).filter((c) => c.id !== "client-fs")
  return independent.length === 0
    ? fsCoverage
    : { channels: [...independent, ...fsCoverage.channels], notes: fsCoverage.notes }
}

export const advertisedFsExceedsCoverage = (
  caps: { readonly fs?: { readonly readTextFile: boolean; readonly writeTextFile: boolean } } | undefined,
  coverage: { readonly channels: readonly PreparedForeignCoverageChannel[] },
): boolean => {
  const fs = caps?.fs
  if (fs === undefined || (!fs.readTextFile && !fs.writeTextFile)) return false
  const channel = coverage.channels.find((c) => c.id === "client-fs")
  if (channel === undefined) return true
  const actions = new Set([...channel.actions, ...(channel.denyActions ?? [])])
  return (
    (fs.readTextFile && !actions.has("read") && !actions.has("external_directory")) ||
    (fs.writeTextFile && !actions.has("edit") && !actions.has("external_directory"))
  )
}

export const resolveLiveEngineFsCoverage = (
  view: Pick<EngineLaunchView, "id">,
  engine: {
    readonly acpBinaryProvenance?: CatalogBinaryStamp
    readonly launchedArgv?: readonly string[]
    readonly initialized?: InitializeResult
    readonly clientCapabilities?: {
      readonly fs: {
        readonly readTextFile: boolean
        readonly writeTextFile: boolean
      }
      readonly plan?: boolean
      readonly subagents?: boolean
    }
  },
  input: Pick<
    EngineLaunchInput,
    "events" | "hostPermissionAssertAvailable" | "fsTakeoverEvidence" | "qualificationVerifier" | "qualificationRoute"
  >,
  platform?: string,
): PreparedForeignCoverage => {
  if (engine.acpBinaryProvenance === undefined || engine.clientCapabilities === undefined) {
    return Object.freeze({
      channels: Object.freeze([]),
      notes: Object.freeze([
        `${view.id}: client capabilities advertise fs:false terminal:false — live engine carries no recorded acpBinaryProvenance or clientCapabilities; residual session/request_permission asks are agent-discretion and never a pre-action boundary`,
      ]),
    })
  }
  return resolveEffectiveFsDecision(
    view,
    engine.acpBinaryProvenance,
    engine.launchedArgv ?? [],
    {
      events: input.events,
      hostPermissionAssertAvailable: input.hostPermissionAssertAvailable,
      qualificationVerifier: input.qualificationVerifier,
      qualificationRoute: input.qualificationRoute,
      clientCapabilities: engine.clientCapabilities,
    },
    {
      platform,
      initialized: engine.initialized,
    },
  ).foreignCoverage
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
  const boundEnv = effectiveExtra === undefined ? withCa.launchEnv : bindExplicitSpawnEnv(withCa.launchEnv, effectiveExtra, baseCtx.platform)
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
      const decision = resolveEffectiveFsDecision(view, acpBinaryProvenance, preparedArgv, input, {
        platform: launchCtx.platform,
        packageRunnerFallback: resolved.outcome.resolvedViaPackageRunner === true,
      })

      return Object.freeze({
        acpBinaryProvenance,
        preparedArgv,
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
