// Antigravity Harness Profile data (REQ-HARN-06): every fixed identity for
// Google's ACP server lives here — the literals, the launch contract and
// the pinned registry entry the managed install is versioned by. This
// module is the only place outside the wire dialect that spells these
// values; shared code reads them off the profile object it is handed.
// Target/OS semantics and artifact identity come from the cross-os
// platform seam — never re-derived here.
import {
  isWindowsPlatform,
  pathFor,
  resolveManagedAcpBinaryPath,
  resolveManagedArtifactDir,
  resolveOsDirs,
  resolveCrossOsEnv,
  resolveSupportedTarget,
  type ArtifactMember,
  type CrossOsEnv,
  type ManagedInstallOffer,
} from "./cross-os-platform"
import { DEFAULT_EFFORT_OPTION_IDS } from "./acp-session-core"
import type { HarnessProfile } from "./harness-profile"
import { antigravityDialect } from "./wire-dialect"

// The ACP registry entry at witness 8770ebd64bc41c175e5eeca90270ca9fa2dc14c0
// (`antigravity-acp/agent.json`, version 1.4.3, release tag
// `v2026.10.24-8770ebd`): `cmd` is the archive's server binary name per
// platform key and `args` the platform's tail argv — linux alone carries
// `--uid=`. `archive`/`sha256`/`members` feed the doctor's install offer
// (MH-03/MH-28): `sha256` is the ARCHIVE digest (level one, now the
// registry-published digest, verified by download) and `members` are the
// self-computed per-member digests (level two, vendor publishes none).
// Only the four supported targets carry measured digests — the linux rows
// exist upstream but are unmeasured, so they offer no install and stay
// refused. The win32-arm64 binary is a measured x64 server + ARM64 helper
// pair; the digests record that fact without claiming same-architecture
// execution.
export const ANTIGRAVITY_REGISTRY = {
  version: "1.4.3",
  witness: "8770ebd64bc41c175e5eeca90270ca9fa2dc14c0",
  registryTag: "v2026.10.24-8770ebd",
  platforms: {
    "darwin-aarch64": {
      cmd: "./agy_acp_server.par",
      args: [],
      archive: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.3-darwin-arm64.zip",
      sha256: "c57db0a9b8b712daa9c3c17cdb990a61842ea569f279e8bd79d7aa85a303b20b",
      members: [
        { name: "agy_acp_server.par", sha256: "1251927db3e21f3d693fd042d6890d82f65eb00587e97f1f3d8f0d798e7f0954" },
        { name: "localharness_external", sha256: "9e8fdc6e20a3262ca0a771850ca4a8414ca839a642cc964ec5c547cc2c33c200" },
      ],
    },
    "darwin-x86_64": {
      cmd: "./agy_acp_server.par",
      args: [],
      archive: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.3-darwin-x86_64.zip",
      sha256: "9392dbbdad7f0663dbfb5a0bf641297b0cf80d2ee9cd2d49a616bbbc7378731d",
      members: [
        { name: "agy_acp_server.par", sha256: "d51eea5bdb2c5fa2ca37c21bafcbba1eb89fb6b287489b0c2795c64f3b96ee33" },
        { name: "localharness_external", sha256: "0c000ad3f4c1ded5fc72b23a8c5816205a09e6d8f0957c9ea548221273e0efd9" },
      ],
    },
    "linux-x86_64": {
      version: "1.5.2",
      cmd: "./agy_acp_server.par",
      args: ["--uid="],
      archive: "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-x86_64.zip",
      sha256: "99dd8612450805011619d7b8447ce374c289e00549d8557f36790e1dd6256852",
      verificationLevel: "archive" as const,
    },
    "linux-aarch64": {
      version: "1.5.2",
      cmd: "./agy_acp_server.par",
      args: ["--uid="],
      archive: "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-arm64.zip",
      sha256: "e729e05ef54ef0763e48900032466b47fa7c9939cde257f93ba49410ab577acb",
      verificationLevel: "archive" as const,
    },
    "windows-x86_64": {
      cmd: "./agy_acp_server.exe",
      args: [],
      archive: "https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.3-windows-x86_64.zip",
      sha256: "54c2e16378d9a4952e1da70e355f3c33c4f284308d6de48ab3e6e34a127bd325",
      members: [
        { name: "agy_acp_server.exe", sha256: "012c6ec50e11e4d452b43e3b68fbbe2e8c88af8b11d0766e4d2d8e75b447d8e2" },
        { name: "localharness_external.exe", sha256: "4d10117211a26059be464eb427eb69bc948b4363a82729059560a705e11d6932" },
      ],
    },
    "windows-aarch64": {
      cmd: "./agy_acp_server.exe",
      args: [],
      archive: "https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.3-windows-arm64.zip",
      sha256: "fcd46431ad33d3b510ce0b98fe7b43d095bd8b3f1c363ee2d57faa7ee981c7bb",
      members: [
        { name: "agy_acp_server.exe", sha256: "4757a4459044010bfdd4748fac463ad4185369a4d3bd60757492c610406adf6c" },
        { name: "localharness_external.exe", sha256: "3d18dc3b5235f35df07bc5847cbc6238bf1b28901f6129947b9f86094aad8386" },
      ],
    },
  },
} as const

export type AntigravityPlatform = keyof (typeof ANTIGRAVITY_REGISTRY)["platforms"]

// A registry row: `sha256` (archive digest) and `members` (per-member
// digests) are optional — only the four measured supported targets carry
// them; unmeasured rows exist upstream but can never produce an offer.
export interface AntigravityPlatformRow {
  readonly version?: string
  readonly cmd: string
  readonly args: readonly string[]
  readonly archive: string
  readonly sha256?: string
  readonly members?: readonly ArtifactMember[]
  readonly verificationLevel?: "archive" | "archive-and-members"
}

const platformKey = (platform: string, architecture: string): AntigravityPlatform | undefined => {
  const os = platform === "darwin" || platform === "linux" ? platform : platform === "win32" ? "windows" : undefined
  const arch = architecture === "arm64" ? "aarch64" : architecture === "x64" ? "x86_64" : undefined
  return os === undefined || arch === undefined ? undefined : `${os}-${arch}`
}

// Unsupported platforms have no registry/install row. An explicit binary
// may still launch, but never acquires another platform's archive or digest.
export const antigravityPlatform = (
  platform?: string,
  architecture?: string,
): AntigravityPlatformRow | undefined => {
  const ctx = resolveCrossOsEnv({ platform, arch: architecture })
  const key = platformKey(ctx.platform, ctx.arch)
  return key === undefined ? undefined : ANTIGRAVITY_REGISTRY.platforms[key]
}

// The plugin-owned install root under the resolved OpenCode user data
// directory (WF-15: `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`
// — XDG-shaped on every platform), versioned by the pinned registry
// version — the doctor's install writes here and nowhere else.
export const antigravityManagedRoot = (
  env: NodeJS.ProcessEnv = process.env,
  platform?: string,
  homedir?: string,
  architecture?: string,
): string => {
  const ctx = resolveCrossOsEnv({ platform, arch: architecture, env, homedir })
  const version = antigravityPlatform(ctx.platform, ctx.arch)?.version ?? ANTIGRAVITY_REGISTRY.version
  return resolveManagedArtifactDir(
    resolveOsDirs(ctx).data,
    "hivemind-steward-oc-devin", "antigravity-acp",
    version,
    ctx.platform,
  )
}

// The managed install offer for the given target: Darwin and Windows carry
// measured archive+member digests (1.4.3) and are launch-selectable. Linux
// rows carry archive-level digests only (no measured members), so the
// managed artifact can never be selected at launch — no offer is made
// there instead of an install that resolves to nothing.
export const antigravityInstallOffer = (
  env: NodeJS.ProcessEnv = process.env,
  platform?: string,
  architecture?: string,
): ManagedInstallOffer | undefined => {
  const ctx = resolveCrossOsEnv({ platform, arch: architecture, env })
  const target = resolveSupportedTarget(ctx.platform, ctx.arch)
  const row = antigravityPlatform(ctx.platform, ctx.arch)
  if (target === undefined || row === undefined || typeof row.sha256 !== "string" || row.members === undefined) return undefined
  const version = row.version ?? ANTIGRAVITY_REGISTRY.version
  const verificationLevel = row.verificationLevel ?? "archive-and-members"
  return {
    url: row.archive,
    version,
    sha256: row.sha256,
    destination: antigravityManagedRoot(env, ctx.platform, ctx.homedir, ctx.arch),
    target,
    binary: resolveAntigravityBinaryName(ctx.platform),
    members: row.members ?? [],
    verificationLevel,
  }
}

// Antigravity's managed-artifact naming lives on the vendor profile, not
// the platform seam: the per-OS `agy_acp_server` binary, the bundled
// `localharness_external` companion whose bytes co-define the managed
// artifact's identity, and the registry entry's `cmd`+`args` argv shape.
// Platform facts stay seam-resolved — callers pass a `CrossOsEnv` platform.
export const resolveAntigravityBinaryName = (platform: string): string =>
  isWindowsPlatform(platform) ? "agy_acp_server.exe" : "agy_acp_server.par"

const resolveAntigravityCompanionName = (platform: string): string =>
  isWindowsPlatform(platform) ? "localharness_external.exe" : "localharness_external"

const hostPlatform = (): string => resolveCrossOsEnv({}).platform
const targetPlatformOfPath = (filePath: string): string =>
  filePath.includes("\\") || /^[A-Za-z]:/.test(filePath) ? "win32" : hostPlatform()
const managedBinFor = (
  env: NodeJS.ProcessEnv = process.env,
  target?: Pick<CrossOsEnv, "platform" | "arch" | "homedir">,
): string | undefined => {
  const ctx = resolveCrossOsEnv({ platform: target?.platform, arch: target?.arch, env, homedir: target?.homedir })
  const row = antigravityPlatform(ctx.platform, ctx.arch)
  if (row?.members === undefined) return undefined
  return resolveManagedAcpBinaryPath(
    antigravityManagedRoot(env, ctx.platform, ctx.homedir, ctx.arch),
    resolveAntigravityBinaryName(ctx.platform),
  )
}
const managedBin = managedBinFor()

export const antigravityProfile: HarnessProfile = {
  id: "antigravity",
  provider: "antigravity",
  historicalProviders: ["antigravity-native"],
  sentinelModel: "nd-delegate",
  internalAgent: "antigravity-delegate",
  badge: "Antigravity · ",
  options: { bin: "antigravity_bin" },
  supplyChain: {
    proprietaryClosedCli: true,
    supportsOpenSourceUpdate: false,
  },
  launch: {
    envOverride: "AGY_ACP_BIN",
    precedence: "env-first",
    // env override → antigravity_bin option → `agy` on PATH / declared
    // install locations → plugin-owned managed `agy_acp_server.{par,exe}` fallback.
    defaultCommand: "agy",
    homeFallback: [
      { base: "home", relPath: ".local/bin/agy", extensions: [".exe", ".cmd"] },
      { base: "localAppData", relPath: "agy/bin/agy.exe" },
      { base: "localAppData", relPath: "Microsoft/WindowsApps/agy.exe" },
    ],
    ...(managedBin === undefined ? {} : { managedInstall: managedBin }),
    managedInstallFor: (env, currentManagedInstall, ctx) =>
      currentManagedInstall !== managedBin ? currentManagedInstall : managedBinFor(env, ctx),
    // The managed artifact's identity includes its bundled companion —
    // both Windows targets ship localharness_external.exe, both Darwin
    // targets ship localharness_external. A same-version helper overwrite
    // is a different artifact, never a refresh of the frozen identity.
    artifactDependencies: (executable) => {
      const targetPlatform = targetPlatformOfPath(executable)
      const pathApi = pathFor(targetPlatform)
      if (!/^agy_acp_server/.test(pathApi.basename(executable).toLowerCase())) return []
      return [pathApi.join(pathApi.dirname(executable), resolveAntigravityCompanionName(targetPlatform))]
    },
    // MH-28/P-3: the managed selection is reusable only when its install
    // tree still hashes to the registry's measured member digests — the
    // same pins the install wrote and the doctor's integrity check runs.
    // An unmeasured target returns no manifest, and the managed selection
    // refuses rather than resolving unmeasured bytes.
    managedManifest: (platform, arch) => {
      const row = antigravityPlatform(platform, arch)
      if (row?.members === undefined) return undefined
      return { binary: resolveAntigravityBinaryName(platform), members: row.members }
    },
    acpVersion: ANTIGRAVITY_REGISTRY.version,
    acpVersionForTarget: (platform, arch) => antigravityPlatform(platform, arch)?.version ?? ANTIGRAVITY_REGISTRY.version,
    cliCompanion: { command: "agy" },
    // Official `agy` CLI and wrappers (including symlinks named `agy` pointing
    // to another binary name) enter ACP via `acp`; canonical `agy_acp_server.*`
    // and test binaries run directly with platform registry args.
    argv: (bin, discovered, targetPlatform) => {
      const resolvedPlatform = targetPlatform ?? targetPlatformOfPath(bin)
      const canonicalBase = pathFor(resolvedPlatform).basename(bin).toLowerCase()
      if (/^agy_acp_server/.test(canonicalBase)) {
        return [bin, ...(antigravityPlatform(resolvedPlatform)?.args ?? [])]
      }
      const discoveredBase = discovered === undefined
        ? undefined
        : pathFor(targetPlatform ?? targetPlatformOfPath(discovered)).basename(discovered).toLowerCase()
      if (/^agy(?:$|[.-])/.test(canonicalBase) || (discoveredBase !== undefined && /^agy(?:$|[.-])/.test(discoveredBase))) {
        return [bin, "acp"]
      }
      return [bin, ...(antigravityPlatform(resolvedPlatform)?.args ?? [])]
    },
  },
  dialect: antigravityDialect,
  // The delegated lane never runs the vendor's auto-approve modes: the pinned
  // server's `_permission_handler` returns allow for every tool under `yolo`
  // and for file edits under `auto_edit`, so the host card and the per-Harness
  // `permissionPolicy` would never be consulted. `default` is the advertised
  // "Default permission prompt flow" (WF-11 modes frame), the mode whose asks
  // reach `client.request_permission`.
  delegatedMode: "default",
  // `default` already raises the host card for edits, so an effective
  // `edit: allow` and `edit: ask` both resolve to it.
  askingMode: "default",
  planMode: "plan",
  // REQ-HM-08 (MH-87): a new unrestricted conversation keeps the selected
  // executable's own permission posture — the owner's `toolPermission`,
  // `allowNonWorkspaceAccess` and permission rules load from the CLI's own
  // settings. Steward writes no mode unless an explicit host restriction has
  // to be enforced.
  harnessOwnedPolicy: true,
  modelFacet: true,
  // Antigravity ACP 1.4.0 advertises the effort facet on `configOptions`
  // (`effortOptionIds` resolves its wire option id) — native delegation
  // observes it into `catalog-evidence/antigravity` and admits deliberate
  // `provider/model#variant` effort selections after post-model relearn.
  thinkingFacet: true,
  // The shared default order already names Antigravity's spelling first —
  // declared explicitly so the facet contract survives a default change.
  effortOptionIds: DEFAULT_EFFORT_OPTION_IDS,
  effortVocabulary: ["fast", "low", "medium", "high", "xhigh", "max"],
  effortSelection: "strict-facet",
  subagentQuotaFailover: "gemini-4-hydrogen#xhigh",
  crossAccountLoadPatterns: [/gemini_home/i],
  observation: { tool: "antigravity-observation", metaKey: "antigravity", permissionPrefix: "antigravity-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "GEMINI_API_KEY",
    envVars: ["GEMINI_API_KEY"],
    signInLabel: "agy acp --login",
    storeLabel: "account/GEMINI_HOME store",
    mountLayout: {
      mode: "agy-dual",
      requiredSubdirs: [],
      xdgDataSuffix: "antigravity-acp",
    },
    sharedKeychainPlatforms: ["darwin"],
  },
  signInAction: {
    target: { kind: "acp-or-default" },
    args: ["acp", "--login"],
    legacyServerArgs: ["--login"],
    acpSubcommand: ["acp", "--login"],
  },
  signOutAction: {
    kind: "acp-rpc",
    acpArgs: ["acp", "--gemini-dir"],
    skipPlatforms: ["darwin"],
    requiresIsolatedDir: true,
  },
  copy: {
    signIn: "sign in with Antigravity",
    signOut: "sign out in /acp-harnesses (or OpenCode /connect)",
    install: "install the Antigravity CLI or set AGY_ACP_BIN",
    providerName: "Antigravity (native delegation)",
    modelName: "Antigravity delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Antigravity: runs it in a native Antigravity ACP session (the foreign session's own default model) and streams the result back as this child session.",
    toolDescription:
      "Delegate a task to Antigravity in a genuine native child session. Foreground (default) waits for its result; background returns promptly and the host notifies the parent when it finishes. Continue using the returned OpenCode child sessionID, never an Antigravity ID. Independent tasks may overlap in either mode.",
  },
}
