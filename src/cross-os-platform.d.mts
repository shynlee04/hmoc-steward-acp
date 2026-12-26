// Type declarations for src/cross-os-platform.mjs — the single contract the
// TypeScript foundation facade (./cross-os-platform.ts) and the packaged
// Node installer share. Keep in sync with the .mjs exports.

// ---- F1: supported-target identity ----
export type SupportedTargetKey = "darwin-arm64" | "darwin-x64" | "linux-x64" | "linux-arm64" | "win32-x64" | "win32-arm64"
export const SUPPORTED_TARGETS: readonly SupportedTargetKey[]
export function isWindowsPlatform(platform?: string): boolean
export function isDarwinPlatform(platform?: string): boolean
export function isWslEnvironment(ctx?: CrossOsEnv): boolean
export function resolveSupportedTarget(platform?: string, arch?: string): SupportedTargetKey | undefined
// Fail-closed: undefined for any target outside SUPPORTED_TARGETS.
export function platformOfTarget(target: string): "darwin" | "linux" | "win32" | undefined

export interface CrossOsEnv {
  readonly platform: string
  // Always populated by resolveCrossOsEnv (override or process.arch).
  readonly arch: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly homedir?: string
}
export function resolveCrossOsEnv(overrides?: {
  platform?: string
  arch?: string
  env?: Readonly<Record<string, string | undefined>>
  homedir?: string
}): CrossOsEnv

export interface PathModule {
  join(...segments: string[]): string
  resolve(...segments: string[]): string
  normalize(path: string): string
  isAbsolute(path: string): boolean
  relative(from: string, to: string): string
  dirname(path: string): string
  basename(path: string, suffix?: string): string
  extname(path: string): string
  parse(path: string): { root: string; dir: string; base: string; ext: string; name: string }
  sep: string
  delimiter: string
}
export function pathFor(platform?: string): PathModule
export function normalizePlatformRoot(value: string, platform?: string): string
export function isStrictPathDescendant(candidate: string, root: string, platform?: string): boolean
export function isHostPlatformFs(platform?: string): boolean
export function assertHostPlatformFs(platform: string, caller: string): void
export function envVar(env: Readonly<Record<string, string | undefined>>, name: string, platform?: string): string | undefined
export function mergePlatformEnv(
  base: Readonly<Record<string, string | undefined>>,
  override?: Readonly<Record<string, string | undefined>>,
  platform?: string,
): Record<string, string | undefined>
export function isReservedHarnessEnvKey(key: string): boolean
export function mergeExplicitHarnessEnv(
  base: Readonly<Record<string, string | undefined>>,
  override?: Readonly<Record<string, string | undefined>>,
  platform?: string,
): Record<string, string | undefined>
export function windowsAppDataEnv(accountDir: string, platform?: string): Readonly<Record<string, string>>

// ---- F2: roots, dirs, tilde ----
export function resolveHome(ctx: CrossOsEnv): string
export interface OsDirs {
  readonly home: string
  readonly config: string
  readonly data: string
}
export function resolveOsDirs(ctx: CrossOsEnv): OsDirs
export function normalizePathSlashes(value: string, platform?: string): string
export function expandHomePath(value: string, ctx: CrossOsEnv): string
export function hasPathSeparator(value: string, platform?: string): boolean
export function isAbsolutePathToken(value: string, platform?: string): boolean
export function isRootOnlyToken(value: string, platform?: string): boolean
// Canonical workspace identity for scope comparison (CS-SEAM-01): win32
// folds separators to `/` and lowercases the drive letter; POSIX applies
// posix.normalize only — a backslash stays a literal filename byte.
export function workspaceIdentity(value: string, platform?: string): string
// The lexical identity a host permission match sees for one path (MH-47):
// host `Wildcard.match` folds `\\`→`/` unconditionally and runs "si" on
// win32 — a full-path case fold — POSIX stays case-exact.
export function hostMatchIdentity(value: string, platform?: string): string
export type ManagedCellarManager =
  | "homebrew-cellar"
  | "devin-versions"
  | "nvm"
  | "fnm"
  | "mise"
  | "volta"
  | "scoop"
export interface ManagedCellarUpgradeMatch {
  readonly manager: ManagedCellarManager
  readonly managerRoot: string
  readonly packageKey: string
  readonly previousVersionSegment: string
  readonly nextVersionSegment: string
  readonly relativeTail: string
}
export function isManagedCellarUpgradePath(
  previousRealpath: string,
  nextRealpath: string,
  platform?: string,
): ManagedCellarUpgradeMatch | undefined
// OPENCODE_CONFIG_DIR → XDG config shape → win32 host APPDATA existence
// probe. For a non-host target the XDG primary returns verbatim.
export function resolveGlobalOpenCodeConfigDir(overrides?: Partial<CrossOsEnv>): string

// ---- F10: file URI -> path conversion ----
// Decodes file:// URIs to OS paths; non-"file://" input passes through unchanged.
export function fileUriToPath(uriOrPath: string, platform?: string): string
export function validateFileUriToPath(
  raw: string,
  platform?: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly detail: string }

// ---- F3: PATH/PATHEXT search and spec-declared fallbacks ----
export function splitPathList(value: string, platform?: string): string[]
export function isTrustedSearchRoot(dir: string, platform?: string): boolean
export function pathExtensions(env: Readonly<Record<string, string | undefined>>, platform?: string): string[]
export function explicitExecutableCandidates(command: string, cwd: string, ctx: CrossOsEnv): string[]
export function pathSearchCandidates(command: string, cwd: string, ctx: CrossOsEnv): string[]
// One declared fallback member: `base` roots at the resolved home or the
// Windows `%LOCALAPPDATA%` root (expanded per target — `localAppData`
// emits nothing off win32); `relPath` is a POSIX-or-Windows relative path
// under that base; `extensions` are win32 verbatim suffixes (PATHEXT-
// derived lowercase suffixes apply when undeclared).
export interface FallbackSpec {
  readonly base: "home" | "localAppData"
  readonly relPath: string
  readonly extensions?: readonly string[]
}
export function expandFallbackCandidates(specs: readonly FallbackSpec[], ctx: CrossOsEnv): string[]

// ---- F4: executable verification ----
export interface StatLike {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  isFIFO(): boolean
  isSocket(): boolean
  isBlockDevice(): boolean
  isCharacterDevice(): boolean
  readonly mode: number
  readonly mtimeMs?: number
  readonly ctimeMs?: number
  readonly size?: number
  readonly dev?: number | bigint
  readonly ino?: number | bigint
}
// Nanosecond-precision stat for the identity-cache key — the real fs
// surface is statSync(path, { bigint: true }); fakes may omit it (identity
// digests then recompute every read).
export interface StatNsLike {
  readonly dev?: bigint
  readonly ino?: bigint
  readonly size?: bigint
  readonly mtimeNs?: bigint
  readonly ctimeNs?: bigint
}
export interface PlatformIo {
  lstat?(path: string): StatLike
  stat?(path: string): StatLike
  statNs?(path: string): StatNsLike
  access?(path: string, mode: number): void
  chmod?(path: string, mode: number): void
  readHead?(path: string, bytes: number): Uint8Array
  readFile?(path: string): Uint8Array
  readdir?(path: string): readonly string[]
  realpath?(path: string): string
}
export type ExecutableFailureReason = "missing" | "not_regular" | "not_executable" | "malformed_header" | "symlink_loop"
export type ExecutableCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ExecutableFailureReason; readonly cause?: unknown }
export function probeExecutableFile(filePath: string, ctx?: CrossOsEnv, io?: PlatformIo): ExecutableCheck
export function verifyExecutableFile(filePath: string, ctx?: CrossOsEnv, io?: PlatformIo): ExecutableCheck
export function realPathOf(filePath: string, ctx?: CrossOsEnv, io?: PlatformIo): string
export interface ProbeFailure {
  readonly target: string
  readonly reason: ExecutableFailureReason
  readonly cause?: unknown
}
export interface ProbeResult {
  readonly resolved?: string
  readonly failures: readonly ProbeFailure[]
  readonly unknownCause?: unknown
}
export function probeExecutableCandidates(candidates: readonly string[], ctx?: CrossOsEnv, io?: PlatformIo): ProbeResult
export function executableCandidates(command: string, cwd: string, ctx: CrossOsEnv, extraTargets?: readonly string[]): string[]
export interface ExecutableSearch extends ProbeResult {
  readonly candidates: readonly string[]
}
export function findExecutable(
  command: string,
  cwd: string,
  ctx?: CrossOsEnv,
  options?: { readonly extraTargets?: readonly string[]; readonly io?: PlatformIo },
): ExecutableSearch

// ---- F5: two-level artifact integrity ----
export function computeBytesSha256(bytes: Uint8Array): string
export function computeFileSha256(filePath: string, io?: PlatformIo): string
export type IntegrityCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly member?: string; readonly cause?: unknown }
export function verifyArchiveSha256(archiveBytes: Uint8Array, expectedSha256: string): IntegrityCheck
export interface ArtifactMember {
  readonly name: string
  readonly sha256: string
}
export interface InstalledTargetManifest {
  readonly binary: ArtifactMember
  readonly companions?: readonly ArtifactMember[]
}
export interface IntegrityVerdict {
  readonly ok: boolean
  readonly reason?: string
  readonly member?: string
  readonly cause?: unknown
  readonly verified?: readonly string[]
}
export function verifyInstalledTargetIntegrity(
  dir: string,
  manifest: InstalledTargetManifest,
  ctx?: CrossOsEnv,
  io?: PlatformIo,
): IntegrityVerdict

// ---- F5b: artifact identity ----
// `type` (not `interface`) so the identity documents stay assignable to the
// storage Json domain — interfaces carry no implicit index signature.
export type ArtifactDependencyIdentity = {
  readonly path: string
  readonly realpath: string | null
  readonly sha256: string | null
}
export type ArtifactIdentity = {
  readonly path: string
  readonly realpath: string
  readonly sha256: string
  readonly dependencies: readonly ArtifactDependencyIdentity[]
}
export function readArtifactIdentity(
  filePath: string,
  dependencies?: readonly string[],
  io?: PlatformIo,
): ArtifactIdentity
export function verifyArtifactIdentity(
  frozen: ArtifactIdentity,
  io?: PlatformIo,
): { readonly ok: boolean; readonly reason?: string; readonly cause?: unknown }

// ---- F6: managed artifact layout ----
export function resolveManagedArtifactDir(
  dataDir: string,
  pluginId: string,
  artifactId: string,
  version: string,
  platform?: string,
): string
// `binaryName` is caller-declared — vendor binary naming is a profile or
// installer fact, never this seam's.
export function resolveManagedAcpBinaryPath(installDir: string, binaryName: string): string

// ---- F7: bounded fixed-root-member ZIP reading ----
export interface ZipMember {
  readonly name: string
  readonly bytes: Uint8Array
}
export function extractFixedZipMembers(
  archiveBytes: Uint8Array,
  names: readonly string[],
  limits?: { readonly maxMemberBytes?: number; readonly maxTotalBytes?: number },
): ZipMember[]
export interface TarGzExtractLimits {
  readonly maxMemberBytes?: number
  readonly maxTotalBytes?: number
  readonly maxDecompressedBytes?: number
  readonly expectedArchiveSha256?: string
}
export function extractFixedTarGzMembers(
  archiveBytes: Uint8Array,
  names: readonly string[],
  limits?: TarGzExtractLimits,
): ZipMember[]

export interface AtomicRenameOptions {
  readonly platform?: string
  readonly ctx?: Partial<CrossOsEnv>
  readonly maxAttempts?: number
  readonly baseDelayMs?: number
  readonly rename?: (src: string, dest: string) => void
  readonly sleep?: (ms: number) => void
}
export function atomicRenameWithRetry(src: string, dest: string, options?: AtomicRenameOptions): void

export interface AtomicRenameAsyncOptions {
  readonly platform?: string
  readonly ctx?: Partial<CrossOsEnv>
  readonly maxAttempts?: number
  readonly baseDelayMs?: number
  readonly rename?: (src: string, dest: string) => Promise<void>
  readonly sleep?: (ms: number) => Promise<void>
}
export function atomicRenameWithRetryAsync(src: string, dest: string, options?: AtomicRenameAsyncOptions): Promise<void>

export interface ReadRegularFileOptions {
  readonly maxBytes?: number
  readonly platform?: string
}
export function readRegularFileNoFollow(filePath: string, options?: ReadRegularFileOptions): Promise<Uint8Array>

export interface CopyRegularFileNoFollowOptions {
  readonly mode?: number
  readonly platform?: string
  readonly skipIfExists?: boolean
}
export function copyRegularFileNoFollow(
  sourcePath: string,
  destPath: string,
  options?: CopyRegularFileNoFollowOptions,
): Promise<"written" | "skipped">

// ---- F8: subprocess spawn argv ----
export function resolveCommandProcessor(ctx?: CrossOsEnv, io?: PlatformIo): string
export function normalizeSpawnArgv(
  argv: readonly string[],
  ctx?: CrossOsEnv,
  io?: PlatformIo,
  commandProcessor?: string,
): readonly string[]

// ---- F9: subprocess tree termination ----
export interface SubprocessHandle {
  readonly pid?: number
  readonly exited: Promise<unknown>
  readonly stdin?: { end(): unknown }
  kill(signal?: number | NodeJS.Signals): void
}
// MH-46: a reap reports what it actually proved — never a silent void.
// `cleared:true` means every observed process is verifiably gone;
// `cleared:false` names live `survivors` or reports `reason:"unobserved"`
// when the tree could not be enumerated at all (leader already exited and
// its pid may be reused, census timed out, or no pid exists).
export type ProcessReapReceipt =
  | { readonly cleared: true; readonly escalated: boolean; readonly survivors: readonly [] }
  | {
      readonly cleared: false
      readonly escalated: boolean
      readonly survivors: readonly number[]
      readonly reason: "survivors" | "unobserved"
    }
// kill(pid, 0) / kill(-pgid, 0) liveness — "dead" only on ESRCH; EPERM and
// odd errors read "alive" so nothing unverifiable is claimed cleared.
export type ProcessProbe = "alive" | "dead"
export interface ProcessIdentity {
  readonly startedAt: string
  readonly command: string
}
export function probeProcess(pid: number): ProcessProbe
export function probeProcessGroup(pgid: number): ProcessProbe
// Signals one owned pid — never a negative-pid group blast, never init/self.
export function signalProcess(pid: number, signal: number | NodeJS.Signals): void
// The only legitimate negative-pid signal — callers pass a group minted
// by this plugin's own record at a detached spawn; never a heuristic blast.
export function signalProcessGroup(pgid: number, signal: number | NodeJS.Signals): void
export function listProcessGroupMembers(pgid: number): Promise<readonly number[]>
export type ProbeCommandRunner = (
  file: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
) => Promise<{ readonly ok: boolean; readonly code?: string; readonly stdout: string }>
// POSIX `ps`-backed identity (lstart + verbatim command) or Windows CIM
// `Get-CimInstance Win32_Process`. Returns undefined when unavailable so
// unprobeable records fail closed instead of signalling a reused pid.
export function probeProcessIdentity(
  pid: number,
  env?: Readonly<Record<string, string | undefined>>,
  platform?: string,
  runCommand?: ProbeCommandRunner,
): Promise<ProcessIdentity | undefined>
export function terminateSubprocess(
  proc: SubprocessHandle,
  options?: {
    readonly graceMs?: number
    // Per-stage bound on every external op (taskkill awaits, the POSIX
    // descendant census, the group-member listing) — a never-settling
    // stage can no longer hold teardown open (MH-28 P-6).
    readonly stageMs?: number
    // Post-escalation settle bound — teardown returns on proof or deadline.
    readonly settleMs?: number
    readonly ctx?: Partial<CrossOsEnv>
    readonly runTaskkill?: (argv: readonly string[]) => Promise<unknown>
    // POSIX owned-tree ops — the descendant census and per-pid signal are
    // injectable so tests never spawn or signal real processes.
    readonly listDescendants?: (pid: number) => Promise<readonly number[]>
    readonly signalPid?: (pid: number, signal: number | NodeJS.Signals) => void
    // MH-46 verification + group-ownership ops. `probePid`/`probeGroup`
    // decide "alive" vs "dead"; `processGroupId` switches the reap to the
    // owned process group (the census that survives a dead leader).
    readonly probePid?: (pid: number) => ProcessProbe
    readonly processGroupId?: number
    readonly probeGroup?: (pgid: number) => ProcessProbe
    readonly signalGroup?: (pgid: number, signal: number | NodeJS.Signals) => void
    readonly listGroupMembers?: (pgid: number) => Promise<readonly number[]>
  },
): Promise<ProcessReapReceipt>

// ---- Managed install offer contract ----
export interface ManagedInstallOffer {
  readonly url: string
  readonly version: string
  readonly sha256: string
  readonly destination: string
  readonly target: string
  readonly binary: string
  readonly members: readonly ArtifactMember[]
  readonly verificationLevel?: "archive" | "archive-and-members"
}

// ---- F11: bounded version probe + macOS desktop plist evidence (SET-24) ----
// What the spawn runner observed: exitCode null on spawn failure, signal
// kill or timeout; `timedOut`/`failed` name the verdict the caller maps.
export interface VersionSpawnOutcome {
  readonly exitCode: number | null
  readonly stdout: string
  readonly timedOut?: boolean
  readonly failed?: unknown
}
export type VersionSpawnRunner = (argv: readonly string[], timeoutMs: number) => Promise<VersionSpawnOutcome>
export type VersionSpawnResult =
  | { readonly ok: true; readonly exitCode: number; readonly stdout: string }
  | {
      readonly ok: false
      readonly exitCode: number | null
      readonly stdout: string
      readonly reason: "timeout" | "spawn-failed" | "nonzero-exit"
    }
// One executable + argv, stdout only, hard timeout, never throws.
// `spawn` injects the runner so tests never exec a real binary; argv is
// normalized through the target's spawn-argv rules. The awaited verdict
// holds its own deadline (the loop stays alive until the bound resolves,
// so node cannot exit 13 mid-probe); once it lands nothing stays ref'd —
// a wedged child still cannot pin shutdown.
export function versionSpawn(
  executable: string,
  argv?: readonly string[],
  options?: {
    readonly timeoutMs?: number
    readonly ctx?: Partial<CrossOsEnv>
    readonly io?: PlatformIo
    readonly spawn?: VersionSpawnRunner
  },
): Promise<VersionSpawnResult>

export interface DesktopAppEvidence {
  readonly app: string
  readonly bundleId: string | null
  readonly version: string | null
}
// `evidence` = at least one OpenCode* bundle observed; `unknown` = no
// pinned evidence surface (non-darwin) or no plist evidence read — the
// verdict is never "not installed".
export type DesktopProbe =
  | { readonly status: "evidence"; readonly apps: readonly DesktopAppEvidence[] }
  | {
      readonly status: "unknown"
      readonly reason: "no-desktop-evidence" | "no-desktop-evidence-surface"
      readonly apps: readonly DesktopAppEvidence[]
    }
export function probeOpenCodeDesktop(ctx?: CrossOsEnv, io?: PlatformIo): DesktopProbe
export function probeLinuxCaBundle(ctx?: CrossOsEnv, io?: PlatformIo): string | undefined
