// Harness Profile data (REQ-HARN-03, decision 81): the only module outside
// the wire dialect that may spell a Harness's literals — the Registry and
// config-resolution modules stay id-free, reading every fixed identity off
// the profile objects they are handed. A profile is data plus small
// adapters; shared driver logic never moves in here.
import {
  HARNESS_PERMISSION_METADATA,
  harnessPermissionMetadataFor,
  type HarnessPermissionsFacetConfig,
} from "./core/harness-permission-config"
import { modeCandidateList, resolveAdvertisedMode } from "./core/mode-policy"
import type { LaunchSpec } from "./launch-resolution"
import type { WireDialect } from "./wire-dialect"
import { claudeAcpDialect, copilotDialect, cursorDialect, devinDialect } from "./wire-dialect"
import { antigravityProfile } from "./harness-antigravity"

// Flat `ctx.options` keys this profile declares. Resolution reads the
// declared names — the option-key mapping is profile metadata, never a
// per-id literal branch in config resolution.
export interface HarnessOptionKeys {
  readonly model?: string
  readonly thinking?: string
  readonly bin?: string
}

// User-facing copy: sign-in and install guidance quoted verbatim where the
// host surfaces a Harness's own failure path, plus the registration-row
// labels the per-profile unit stamps (REQ-HARN-04): provider display name,
// sentinel-model display name, internal agent description and the
// `delegate-<id>` tool description — each the verbatim copy the row
// carried before it was profile-owned.
export interface HarnessCopy {
  readonly signIn: string
  readonly signOut?: string
  readonly install: string
  readonly providerName: string
  readonly modelName: string
  readonly agentDescription: string
  readonly toolDescription: string
}

export interface HarnessProfile {
  readonly id: string
  // REQ-HARN-33: the canonical OpenCode Provider ID is the Harness id itself
  // (`devin`, `antigravity`, …). Declared as plain data: the coordinated
  // cutover moved every profile together, and no shared module may re-spell a
  // Harness's namespace.
  readonly provider: string
  // Historical Provider IDs this profile still resolves for stored bytes
  // (ADR-012 alias amendment). Each is published as an enabled canonical alias
  // whose model rows are deprecated, so persisted `<id>-native/...` refs keep
  // reaching the canonical driver while every picker omits the rows. Never a
  // second active namespace: no new Steward-owned selection is admitted on
  // one. Optional so synthetic test profiles stay complete without it.
  readonly historicalProviders?: readonly string[]
  readonly sentinelModel: string
  readonly internalAgent: string
  readonly badge: string
  readonly options: HarnessOptionKeys
  readonly launch: LaunchSpec
  readonly dialect: WireDialect
  readonly delegatedMode: string
  // Ordered candidate vendor mode IDs (bare slugs or full ACP mode URIs) for
  // delegated execution, interactive asking, and read-only planning.
  readonly delegatedModes?: readonly string[]
  // REQ-NDEL-06 2026-11-12: the advertised vendor mode under which each
  // foreign edit raises `session/request_permission`, asserted when the
  // Role agent's effective `edit` rule is `ask`. Declared only where the
  // vendor mode catalog evidences such a mode; absent refuses `edit: ask`.
  readonly askingMode?: string
  readonly askingModes?: readonly string[]
  // ADR-014 (ADR-C): the advertised vendor read-only/planning mode ID,
  // admitted as pre-action `edit` coverage (`vendor-plan-mode`) only after
  // two-stage proof (profile declaration + live `availableModeIds` check)
  // paired with `session/request_permission` mediation.
  readonly planMode?: string
  readonly planModes?: readonly string[]
  // First-class ACP `category: "permissions"` config option (e.g. Copilot
  // `allow_all`) whose `askingValue` enforces interactive ask mediation.
  readonly permissionsFacet?: HarnessPermissionsFacetConfig
  // REQ-HM-08 (MH-87): this Harness decides and executes its own tools, and
  // the selected executable's own permission policy governs a new
  // conversation. Undeclared keeps the legacy delegated-mode assertion for a
  // new trajectory; `true` qualifies a new unrestricted admission as
  // Harness-owned at the serving artifact's measured identity, so no
  // permission mode is written at start or reattach. An explicit host
  // restriction still takes the enforce-or-refuse path: Steward never treats
  // a vendor policy as enforcement of intent it cannot prove.
  readonly harnessOwnedPolicy?: boolean
  // Whether the Harness's catalog exposes a selectable primary model
  // facet / an effort (thinking) facet. Undeclared means supported — the
  // shared core matches the semantic wire ids ("model"; the profile's
  // effortOptionIds then the effort categories); an explicit `false`
  // declares the Harness exposes no such facet so the core refuses
  // cleanly instead of writing blind.
  readonly modelFacet?: boolean
  readonly thinkingFacet?: boolean
  readonly parameterizedModelPicker?: boolean
  // Ordered semantic effort option ids this Harness may advertise
  // (Antigravity 1.4.0 `thinking_level`, Devin `thought_level`, generic
  // `thinking`). `findCatalogFacet(..., "effort", profile)` tries these
  // before the wire `category` fallback — callers never hardcode a
  // literal id.
  readonly effortOptionIds?: readonly string[]
  // The verified semantic effort order for this Harness, lowest to highest
  // (MH-58, REQ-HARN-26): Devin's documented `thought_level` ladder
  // `low < medium < high < xhigh < max`. It is the only rank the
  // `<stem>-<effort>` encoded-tier grammar and the nearest-higher/
  // nearest-lower substitution walk may use — a wire `choices` array is
  // presentation order and never establishes rank. Undeclared means the
  // Harness has no evidenced tier grammar: `model#variant` then resolves
  // through the same-model effort facet only.
  readonly effortVocabulary?: readonly string[]
  // How `resolveModelSelection` interprets `model#effort` and `<stem>-<tier>` ids.
  // `"encoded-tier-ladder"` (default when `effortVocabulary` is declared, e.g. Devin)
  // walks encoded-tier aliases and nearest-higher/lower substitutions.
  // `"strict-facet"` (Antigravity) keeps `effortVocabulary` strictly for live vendor
  // catalog composition and admits `#effort` ONLY through the requested model's own
  // advertised effort facet — never stripping `<stem>-<tier>` or substituting tiers.
  readonly effortSelection?: "strict-facet" | "encoded-tier-ladder"
  // Decision 180: profile-owned `<modelId>[#<effort>]` failover target for verified
  // child subagent sessions that hit terminal foreign quota/credit exhaustion before
  // turn side effects. Undeclared disables automatic subagent quota failover.
  readonly subagentQuotaFailover?: string
  // Vendor-specific error patterns that identify a cross-account / store-mismatch
  // failure on `session/load`.
  readonly crossAccountLoadPatterns?: readonly RegExp[]
  // `false` declares a registered-but-opt-in Harness: it resolves a view
  // and answers explicit selectors, but the unconfigured rank order never
  // carries it (FB-01 Freebuff — no auto-enable, no fallback seat).
  // Undeclared means every registered id keeps its default-rank seat.
  readonly defaultRank?: boolean
  readonly observation: {
    readonly tool: string
    readonly metaKey: string
    readonly permissionPrefix: string
  }
  // A Harness with plugin-driven sign-in records signed-in state in its own
  // document and preflight gates on it; one without (external sign-in) never
  // becomes permanently unavailable after an auth failure.
  readonly pluginSignIn: boolean
  readonly accountIsolation?: AccountIsolationSpec
  readonly signInAction?: HarnessCliCommandSpec
  readonly signOutAction?: HarnessSignOutSpec
  readonly copy: HarnessCopy
  readonly configAliases?: readonly string[]
  readonly supplyChain?: HarnessSupplyChainPolicy
  readonly clientFsTakeover?: ClientFsTakeoverQualification
}

export interface ClientFsTakeoverQualification {
  readonly readTextFile: boolean
  readonly writeTextFile: boolean
  readonly evidence: string
}

export type CliActionBinaryTarget =
  | { readonly kind: "acp-or-default" }
  | { readonly kind: "cli-companion" }
  | { readonly kind: "variant-cli" }
  | { readonly kind: "grok-or-cursor" }

export interface HarnessCliCommandSpec {
  readonly target: CliActionBinaryTarget
  readonly args: readonly string[]
  readonly legacyServerArgs?: readonly string[]
  readonly acpSubcommand?: readonly string[]
  readonly stripArgvFlags?: readonly string[]
  readonly instructions?: string
}

export type HarnessSignOutSpec =
  | {
      readonly kind: "cli"
      readonly target: CliActionBinaryTarget
      readonly args: readonly string[]
      readonly stripArgvFlags?: readonly string[]
      readonly skipPlatforms?: readonly string[]
      readonly isolatedOnly?: boolean
    }
  | {
      readonly kind: "acp-rpc"
      readonly acpArgs?: readonly string[]
      readonly skipPlatforms?: readonly string[]
      readonly requiresIsolatedDir?: boolean
    }
  | {
      readonly kind: "none"
    }

export interface IsolatedMountLayout {
  readonly mode:
    | "xdg-all"
    | "claude-config-dir"
    | "copilot-home-xdg"
    | "cursor-grok-xdg"
    | "agy-dual"
  readonly requiredSubdirs: readonly string[]
  readonly extraArgs?: readonly string[]
  readonly xdgDataSuffix?: string
}

export interface AccountIsolationSpec {
  readonly canonicalEnvVar: string
  readonly envVars: readonly string[]
  readonly populateEnvVars?: readonly string[]
  readonly signInLabel?: string
  readonly mountLayout?: IsolatedMountLayout
  readonly storeLabel?: string
  readonly sharedKeychainPlatforms?: readonly string[]
}

export interface PinnedArchiveArtifact {
  readonly cmd: string
  readonly archive: string
  readonly sha256: string
}

export interface HarnessSupplyChainPolicy {
  readonly autoDownloadAllowed?: boolean
  readonly unverifiedDownloadRefusal?: string
  readonly pinnedArchives?: Readonly<Record<string, PinnedArchiveArtifact>>
  readonly proprietaryClosedCli?: boolean
  readonly supportsOpenSourceUpdate?: boolean
  readonly defaultRuntimeVariant?: "cli" | "language-server"
}

// Delegated-mode assertion (REQ-HARN-03): the profile's delegated mode must
// appear in the foreign-advertised mode catalog before any mode write —
// the same visible refusal the driver performs today, parameterized on the
// profile so no Harness literal survives in shared code.
export const resolveProfileMode = (
  advertisedModes: readonly string[],
  primary: string | undefined,
  candidates?: readonly string[],
): string | undefined => resolveAdvertisedMode(advertisedModes, modeCandidateList(primary, candidates))

export const assertDelegatedMode = (
  profile: HarnessProfile,
  advertisedModes: readonly string[],
  mode: string,
): void => {
  if (resolveAdvertisedMode(advertisedModes, mode) === undefined) {
    throw new Error(`foreign session does not advertise ${mode} mode`)
  }
}


export type AskingPostureDerivation =
  | {
    readonly kind: "mode"
    readonly mode: string
    readonly regime: "delegated" | "asking"
    readonly modeCandidates: readonly string[]
    readonly permissionsFacet?: { readonly id: string; readonly value: string }
  }
  | { readonly kind: "refuse"; readonly reason: "edit-ask-without-asking-mode" }

export const deriveAskingPosture = (input: {
  readonly edit: "allow" | "ask" | "deny"
  readonly askClasses: readonly string[]
  readonly permissionMediationAvailable: boolean
  readonly profile: Pick<
    HarnessProfile,
    "id" | "delegatedMode" | "delegatedModes" | "askingMode" | "askingModes" | "permissionsFacet"
  >
}): AskingPostureDerivation => {
  const { edit, askClasses, permissionMediationAvailable, profile } = input
  const meta = harnessPermissionMetadataFor(profile.id)
  const delegatedCandidates = modeCandidateList(profile.delegatedMode, profile.delegatedModes ?? meta?.delegatedModes)
  const needsAnyAsk = permissionMediationAvailable && askClasses.length > 0
  const needsEditAsk = edit === "ask"
  if (!needsAnyAsk && !needsEditAsk) {
    return { kind: "mode", mode: profile.delegatedMode, regime: "delegated", modeCandidates: delegatedCandidates }
  }
  const facet = profile.permissionsFacet ?? meta?.permissionsFacet
  if (facet !== undefined) {
    const mode = profile.askingMode ?? profile.delegatedMode
    const modeCandidates = modeCandidateList(mode, profile.askingModes ?? profile.delegatedModes ?? meta?.delegatedModes)
    return {
      kind: "mode",
      mode,
      regime: "asking",
      modeCandidates,
      permissionsFacet: { id: facet.id, value: facet.askingValue },
    }
  }
  if (profile.askingMode !== undefined) {
    const modeCandidates = modeCandidateList(profile.askingMode, profile.askingModes ?? meta?.askingModes)
    return { kind: "mode", mode: profile.askingMode, regime: "asking", modeCandidates }
  }
  if (meta?.askingPosture.kind === "default-interactive") {
    return { kind: "mode", mode: profile.delegatedMode, regime: "asking", modeCandidates: delegatedCandidates }
  }
  if (needsEditAsk) return { kind: "refuse", reason: "edit-ask-without-asking-mode" }
  return { kind: "mode", mode: profile.delegatedMode, regime: "delegated", modeCandidates: delegatedCandidates }
}

const permissionModesFor = (id: string) => {
  const meta = HARNESS_PERMISSION_METADATA[id]
  return meta === undefined
    ? {}
    : {
      delegatedModes: meta.delegatedModes,
      planModes: meta.planModes,
      ...(meta.askingModes.length > 0 ? { askingModes: meta.askingModes } : {}),
      ...(meta.permissionsFacet === undefined ? {} : { permissionsFacet: meta.permissionsFacet }),
    }
}

export const devinProfile: HarnessProfile = {
  id: "devin",
  provider: "devin",
  historicalProviders: ["devin-native"],
  sentinelModel: "nd-delegate",
  internalAgent: "devin-delegate",
  badge: "Devin · ",
  options: { bin: "devin_bin" },
  launch: {
    envOverride: "DEVIN_BIN",
    precedence: "configured-first",
    defaultCommand: "devin",
    // The canonical Devin CLI install candidates: POSIX `~/.local/bin/
    // devin`; Windows `~/.local/bin/devin.{exe,cmd}` (the installed .exe
    // plus its .cmd launcher shim, not arbitrary PATHEXT), the
    // WF-18-measured `%LOCALAPPDATA%\devin\cli\bin\devin.exe`, and the
    // WindowsApps execution alias.
    homeFallback: [
      { base: "home", relPath: ".local/bin/devin", extensions: [".exe", ".cmd"] },
      { base: "localAppData", relPath: "devin/cli/bin/devin.exe" },
      { base: "localAppData", relPath: "Microsoft/WindowsApps/devin.exe" },
    ],
    cliCompanion: {
      command: "devin",
      homeFallback: [
        { base: "home", relPath: ".local/bin/devin", extensions: [".exe", ".cmd"] },
        { base: "localAppData", relPath: "devin/cli/bin/devin.exe" },
        { base: "localAppData", relPath: "Microsoft/WindowsApps/devin.exe" },
      ],
    },
    argv: (bin) => [bin, "acp"],
  },
  dialect: devinDialect,
  delegatedMode: "accept-edits",
  askingMode: "normal",
  planMode: "plan",
  ...permissionModesFor("devin"),
  // REQ-HM-08 (MH-87): a new unrestricted conversation keeps the selected
  // executable's own permission posture (`~/.config/devin/` global plus
  // project `.devin/` granularity). Steward writes no mode unless an explicit
  // host restriction has to be enforced.
  harnessOwnedPolicy: true,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["thought_level", "thinking_level", "thinking"],
  effortVocabulary: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
  effortSelection: "encoded-tier-ladder",
  observation: { tool: "devin-observation", metaKey: "devin", permissionPrefix: "devin-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "WINDSURF_API_KEY",
    envVars: ["WINDSURF_API_KEY", "DEVIN_API_KEY"],
    signInLabel: "devin auth login",
    mountLayout: {
      mode: "xdg-all",
      requiredSubdirs: ["config", "data"],
      extraArgs: ["--process-model", "in-process"],
    },
  },
  signInAction: { target: { kind: "acp-or-default" }, args: ["auth", "login"] },
  signOutAction: {
    kind: "cli",
    target: { kind: "acp-or-default" },
    args: ["auth", "logout"],
    isolatedOnly: true,
  },
  supplyChain: {
    proprietaryClosedCli: true,
    supportsOpenSourceUpdate: false,
  },
  copy: {
    signIn: "devin auth login",
    signOut: "devin auth logout",
    install: "install the Devin CLI or set DEVIN_BIN",
    providerName: "Devin (native delegation)",
    modelName: "Devin delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Devin: runs it in a native Devin ACP session (the foreign session's own default model) and streams the result back as this child session.",
    toolDescription:
      "Delegate a task to Devin in a genuine native child session. Foreground (default) waits for its result; background returns promptly and the host notifies the parent when it finishes. Continue using the returned OpenCode child sessionID, never a Devin ID. Independent tasks may overlap in either mode.",
  },
}

const CLAUDE_ACP_VERSION = "0.115.1"
const CLAUDE_ACP_PACKAGE = `@agentclientprotocol/claude-agent-acp@${CLAUDE_ACP_VERSION}`
const CURSOR_ACP_VERSION = "2026.12.04"
const COPILOT_CLI_VERSION = "1.0.122"
const COPILOT_CLI_PACKAGE = `@github/copilot@${COPILOT_CLI_VERSION}`
const COPILOT_LS_PACKAGE = "@github/copilot-language-server@1.578.0"

const commandBasenameLower = (bin: string): string => (bin.split(/[\\/]/).pop() ?? "").toLowerCase()

// Runner-name sets mirror packageTokenIndex (launch-resolution): bare,
// .cmd/.exe/.ps1 shims, and canonicalized npx-cli.js all count.
const isNpxCommand = (bin: string): boolean => {
  const base = commandBasenameLower(bin)
  return base === "npx" || base === "npx.cmd" || base === "npx.exe" || base === "npx.ps1" || base === "npx-cli.js" || base === "npx-cli"
}

const isBunxCommand = (bin: string): boolean => {
  const base = commandBasenameLower(bin)
  return base === "bunx" || base === "bunx.cmd" || base === "bunx.exe" || base === "bunx.ps1"
}

const packageRunnerArgv = (
  bin: string,
  pkg: string,
  extra: readonly string[],
  discovered?: string,
): readonly string[] => {
  if (isNpxCommand(bin) || (discovered !== undefined && isNpxCommand(discovered))) {
    return [bin, "-y", pkg, ...extra]
  }
  if (isBunxCommand(bin)) return [bin, pkg, ...extra]
  if (discovered !== undefined && isBunxCommand(discovered)) return [bin, "x", pkg, ...extra]
  return [bin, ...extra]
}

const copilotArgvFor = (
  bin: string,
  runtimeVariant: "cli" | "language-server" | undefined,
  discovered?: string,
): readonly string[] => {
  const pkg = runtimeVariant === "language-server" ? COPILOT_LS_PACKAGE : COPILOT_CLI_PACKAGE
  return packageRunnerArgv(bin, pkg, ["--acp"], discovered)
}

export const claudeAcpProfile: HarnessProfile = {
  id: "claude-acp",
  provider: "claude-acp",
  historicalProviders: ["claude-native", "claude"],
  sentinelModel: "nd-delegate",
  internalAgent: "claude-acp-delegate",
  badge: "Claude · ",
  options: { bin: "claude_bin" },
  launch: {
    envOverride: "CLAUDE_ACP_BIN",
    envOverrideAliases: ["CLAUDE_CODE_ACP"],
    precedence: "env-first",
    acpVersion: CLAUDE_ACP_VERSION,
    defaultCommand: "claude-agent-acp",
    fallbackCommands: ["npx"],
    homeFallback: [
      { base: "home", relPath: ".local/bin/claude-agent-acp", extensions: [".exe", ".cmd"] },
    ],
    cliCompanion: {
      command: "claude",
      homeFallback: [
        { base: "home", relPath: ".local/bin/claude", extensions: [".exe", ".cmd"] },
        { base: "home", relPath: ".claude/local/claude", extensions: [".exe", ".cmd"] },
      ],
    },
    argv: (bin, discovered) => packageRunnerArgv(bin, CLAUDE_ACP_PACKAGE, [], discovered),
  },
  dialect: claudeAcpDialect,
  delegatedMode: "default",
  ...permissionModesFor("claude-acp"),
  askingMode: "default",
  planMode: "plan",
  harnessOwnedPolicy: true,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["effort", "thought_level", "thinking"],
  effortVocabulary: ["low", "medium", "high", "xhigh", "max"],
  effortSelection: "strict-facet",
  observation: { tool: "claude-acp-observation", metaKey: "claude-acp", permissionPrefix: "claude-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "ANTHROPIC_API_KEY",
    envVars: ["ANTHROPIC_API_KEY"],
    signInLabel: "claude auth login",
    mountLayout: {
      mode: "claude-config-dir",
      requiredSubdirs: [],
    },
  },
  signInAction: { target: { kind: "cli-companion" }, args: ["auth", "login"] },
  signOutAction: {
    kind: "cli",
    target: { kind: "cli-companion" },
    args: ["auth", "logout"],
    isolatedOnly: true,
  },
  configAliases: ["claude"],
  clientFsTakeover: {
    readTextFile: true,
    writeTextFile: true,
    evidence: "claude-agent-acp routes workspace fs/read_text_file and fs/write_text_file through host-mediated client FS handlers",
  },
  supplyChain: {
    autoDownloadAllowed: true,
    proprietaryClosedCli: false,
    supportsOpenSourceUpdate: true,
    pinnedArchives: {
      "darwin-aarch64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.115.1/claude-agent-acp-darwin-arm64.zip",
        sha256: "7f2e4e0ab0a6aebccf1a1cf361b32ebc57a98c9f5098e2966beedebca55451b1",
      },
      "darwin-x86_64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.115.1/claude-agent-acp-darwin-x64.zip",
        sha256: "284fd393a93d295890e07daa4264e8a1efb285cad73ba158674fe314f14f8c5e",
      },
      "linux-aarch64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.115.1/claude-agent-acp-linux-arm64.tar.gz",
        sha256: "d3592c8a45222e90e6e9f906761cbaf8a803b7eab3cc6840017af912c8cfcf77",
      },
      "linux-x86_64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.115.1/claude-agent-acp-linux-x64.tar.gz",
        sha256: "a0b1b4e23c3472643cd0bd82097ec19ff3e83296e46cd09fa46cd8be0a9c2436",
      },
      "linux-aarch64-musl": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.115.1/claude-agent-acp-linux-arm64-musl.tar.gz",
        sha256: "1fb4a11a1a57772550a8aed8653c5cd5eb1e80a863f3ba17cab363516d736f01",
      },
      "linux-x86_64-musl": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.115.1/claude-agent-acp-linux-x64-musl.tar.gz",
        sha256: "24ff2f81e808fffb34700abaf6cc685026bb48e35fdb0bcc705ea5da21e2a698",
      },
    },
  },
  copy: {
    signIn: "claude auth login",
    signOut: "claude auth logout",
    install: `install ${CLAUDE_ACP_PACKAGE} or set CLAUDE_ACP_BIN`,
    providerName: "Claude Agent ACP (native delegation)",
    modelName: "Claude Agent ACP delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Claude Agent ACP: runs it in a native Claude ACP session (the foreign session's own default model) and streams the result back as this child session.",
    toolDescription:
      "Delegate a task to Claude Agent ACP in a genuine native child session. Foreground (default) waits for its result; background returns promptly and the host notifies the parent when it finishes. Continue using the returned OpenCode child sessionID, never a Claude session ID. Independent tasks may overlap in either mode.",
  },
}

export const cursorProfile: HarnessProfile = {
  id: "cursor",
  provider: "cursor",
  historicalProviders: ["cursor-native"],
  sentinelModel: "nd-delegate",
  internalAgent: "cursor-delegate",
  badge: "Cursor · ",
  options: { bin: "cursor_bin" },
  configAliases: ["grok-build", "grok"],
  launch: {
    envOverride: "CURSOR_AGENT_BIN",
    envOverrideAliases: ["GROK_AGENT_BIN"],
    precedence: "env-first",
    acpVersion: CURSOR_ACP_VERSION,
    defaultCommand: "cursor-agent",
    commands: ["cursor-agent", "agent", "grok"],
    homeFallback: [
      { base: "home", relPath: ".local/bin/cursor-agent", extensions: [".exe", ".cmd"] },
      { base: "home", relPath: ".grok/bin/agent-host", extensions: [".exe", ".cmd"] },
      { base: "home", relPath: ".local/bin/grok", extensions: [".exe", ".cmd"] },
    ],
    cliCompanion: {
      command: "cursor-agent",
      homeFallback: [
        { base: "home", relPath: ".local/bin/cursor-agent", extensions: [".exe", ".cmd"] },
        { base: "home", relPath: ".grok/bin/agent-host", extensions: [".exe", ".cmd"] },
        { base: "home", relPath: ".local/bin/grok", extensions: [".exe", ".cmd"] },
      ],
    },
    argv: (bin) => [bin, "acp"],
  },
  dialect: cursorDialect,
  delegatedMode: "agent",
  planMode: "plan",
  // No profile askingMode: metadata posture is default-interactive, and
  // deriveAskingPosture falls back to the delegated mode as asking mode.
  ...permissionModesFor("cursor"),
  harnessOwnedPolicy: true,
  modelFacet: true,
  parameterizedModelPicker: true,
  effortOptionIds: ["reasoning_effort", "effort", "thought_level", "thinking"],
  observation: { tool: "cursor-observation", metaKey: "cursor", permissionPrefix: "cursor-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "XAI_API_KEY",
    envVars: ["CURSOR_API_KEY", "XAI_API_KEY"],
    populateEnvVars: ["CURSOR_API_KEY", "XAI_API_KEY"],
    signInLabel: "grok login / cursor-agent login",
    mountLayout: {
      mode: "cursor-grok-xdg",
      requiredSubdirs: ["config", "data"],
    },
  },
  signInAction: { target: { kind: "grok-or-cursor" }, args: ["login"] },
  signOutAction: {
    kind: "cli",
    target: { kind: "grok-or-cursor" },
    args: ["logout"],
    isolatedOnly: true,
  },
  supplyChain: {
    autoDownloadAllowed: false,
    proprietaryClosedCli: true,
    supportsOpenSourceUpdate: false,
    unverifiedDownloadRefusal:
      "CS-SEC-03: Cursor / Grok Build upstream ACP registry omits archive sha256; install cursor-agent or grok locally or pin an operator-verified digest receipt.",
  },
  copy: {
    signIn: "grok login (or cursor-agent login)",
    signOut: "grok logout (or cursor-agent logout)",
    install: "install Cursor / Grok Build CLI (cursor-agent / grok) or set CURSOR_AGENT_BIN / GROK_AGENT_BIN",
    providerName: "Cursor / Grok Build (native delegation)",
    modelName: "Cursor / Grok Build delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Cursor / Grok Build: runs it in a native Cursor / Grok Build ACP session (the foreign session's own default model) and streams the result back as this child session.",
    toolDescription:
      "Delegate a task to Cursor / Grok Build in a genuine native child session. Foreground (default) waits for its result; background returns promptly and the host notifies the parent when it finishes. Continue using the returned OpenCode child sessionID, never a Cursor session ID. Independent tasks may overlap in either mode.",
  },
}

export const githubCopilotProfile: HarnessProfile = {
  id: "github-copilot",
  // OpenCode V2 ships a built-in first-party `"github-copilot"` HTTP/API provider
  // (`@opencode/ai/providers/openai/responses`), so the ACP Harness claims
  // `"github-copilot-acp"` and leaves `"github-copilot"` untouched.
  provider: "github-copilot-acp",
  sentinelModel: "nd-delegate",
  internalAgent: "github-copilot-delegate",
  badge: "Copilot · ",
  options: { bin: "copilot_bin" },
  launch: {
    envOverride: "COPILOT_ACP_BIN",
    precedence: "env-first",
    acpVersion: COPILOT_CLI_VERSION,
    defaultCommand: "copilot",
    variantCommand: (runtimeVariant) => (runtimeVariant === "language-server" ? "copilot-language-server" : "copilot"),
    fallbackCommands: ["npx"],
    homeFallback: [
      { base: "home", relPath: ".local/bin/copilot", extensions: [".exe", ".cmd"] },
      { base: "home", relPath: ".local/bin/copilot-language-server", extensions: [".exe", ".cmd"] },
    ],
    argv: (bin, discovered) => copilotArgvFor(bin, "cli", discovered),
    variantArgv: (bin, runtimeVariant, discovered) => copilotArgvFor(bin, runtimeVariant, discovered),
  },
  dialect: copilotDialect,
  delegatedMode: "default",
  askingMode: "default",
  planMode: "plan",
  ...permissionModesFor("github-copilot"),
  askingModes: HARNESS_PERMISSION_METADATA["github-copilot"]!.delegatedModes,
  harnessOwnedPolicy: true,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["reasoning_effort", "effort", "thought_level", "thinking"],
  effortVocabulary: ["low", "medium", "high", "xhigh"],
  effortSelection: "strict-facet",
  observation: { tool: "github-copilot-observation", metaKey: "github-copilot", permissionPrefix: "github-copilot-" },
  pluginSignIn: true,
  accountIsolation: {
    canonicalEnvVar: "COPILOT_GITHUB_TOKEN",
    envVars: ["COPILOT_GITHUB_TOKEN", "GH_COPILOT_TOKEN", "GITHUB_COPILOT_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
    signInLabel: "copilot login",
    mountLayout: {
      mode: "copilot-home-xdg",
      requiredSubdirs: ["config", "data"],
    },
    sharedKeychainPlatforms: ["darwin"],
  },
  signInAction: {
    target: { kind: "variant-cli" },
    args: ["login"],
    stripArgvFlags: ["--acp"],
  },
  signOutAction: {
    kind: "cli",
    target: { kind: "variant-cli" },
    args: ["logout"],
    stripArgvFlags: ["--acp"],
    skipPlatforms: ["darwin"],
    isolatedOnly: true,
  },
  supplyChain: {
    proprietaryClosedCli: true,
    supportsOpenSourceUpdate: false,
    defaultRuntimeVariant: "cli",
  },
  copy: {
    signIn: "sign in with GitHub Copilot",
    signOut: "copilot logout",
    install: `install ${COPILOT_CLI_PACKAGE} or set COPILOT_ACP_BIN`,
    providerName: "GitHub Copilot (native delegation)",
    modelName: "GitHub Copilot delegate (foreign session default)",
    agentDescription:
      "Delegate a task to GitHub Copilot: runs it in a native Copilot ACP session (the foreign session's own default model) and streams the result back as this child session.",
    toolDescription:
      "Delegate a task to GitHub Copilot in a genuine native child session. Foreground (default) waits for its result; background returns promptly and the host notifies the parent when it finishes. Continue using the returned OpenCode child sessionID, never a Copilot session ID. Independent tasks may overlap in either mode.",
  },
}

// Active profiles: Devin, Antigravity, Claude Agent ACP, Cursor, and GitHub Copilot.
// Freebuff remains quarantined under `legacy/` and is never imported by active source.
export const REGISTERED_PROFILES: readonly HarnessProfile[] = Object.freeze([
  devinProfile,
  antigravityProfile,
  claudeAcpProfile,
  cursorProfile,
  githubCopilotProfile,
])

export const RUNTIME_PROFILES: readonly HarnessProfile[] = REGISTERED_PROFILES

// Small active metadata for quarantined Harnesses so retired-name diagnostics,
// saved-option parsing, and historical-provider refusals stay honest without
// importing any module under `legacy/`.
export interface QuarantinedHarnessMetadata {
  readonly id: string
  readonly provider: string
  readonly historicalProviders: readonly string[]
  readonly options: HarnessOptionKeys
}

export const QUARANTINED_HARNESS_METADATA: readonly QuarantinedHarnessMetadata[] = Object.freeze([
  Object.freeze({
    id: "freebuff",
    provider: "freebuff",
    historicalProviders: Object.freeze(["freebuff-native"]),
    options: Object.freeze({ model: "freebuff_model", thinking: "freebuff_effort", bin: "freebuff_bin" }),
  }),
])

// Every Provider ID a profile answers to: its canonical namespace first, then
// the historical aliases it still resolves. One derivation for registration,
// dispatch and refusal — never a second spelling elsewhere.
export const providerIDsOf = (
  profile: Pick<HarnessProfile, "provider" | "historicalProviders">,
): readonly string[] => [profile.provider, ...(profile.historicalProviders ?? [])]

// Stored selections may carry a declared provider prefix. The alias grammar
// stays with the profile that declares it, never in a consumer.
export const providerPrefixesOf = (
  profile: Pick<HarnessProfile, "provider" | "historicalProviders">,
): readonly string[] => providerIDsOf(profile).map((providerID) => `${providerID}/`)

export type HistoricalProviderOwner = Pick<HarnessProfile, "id" | "provider" | "historicalProviders">

// Whether `providerID` names a historical alias of an active or quarantined
// Harness — the new-selection refusal predicate. Returns the owning metadata
// so callers can name the canonical namespace or report that the Harness is
// not registered in this build.
export const historicalOwnerOf = (
  providerID: string,
  profiles: readonly HistoricalProviderOwner[] = [...REGISTERED_PROFILES, ...QUARANTINED_HARNESS_METADATA],
): HistoricalProviderOwner | undefined =>
  profiles.find((profile) => (profile.historicalProviders ?? []).includes(providerID))

const PROFILE_BY_ID: ReadonlyMap<string, HarnessProfile> = new Map(
  REGISTERED_PROFILES.map((profile) => [profile.id, profile] as const),
)

const CONFIG_ALIAS_TO_CANONICAL: ReadonlyMap<string, string> = new Map(
  REGISTERED_PROFILES.flatMap((profile) =>
    (profile.configAliases ?? []).map((alias) => [alias, profile.id] as const),
  ),
)

export const canonicalHarnessOptionId = (id: string): string =>
  CONFIG_ALIAS_TO_CANONICAL.get(id) ?? id

export const isProprietaryClosedCli = (harnessId: string): boolean =>
  PROFILE_BY_ID.get(harnessId)?.supplyChain?.proprietaryClosedCli ?? harnessId === "agy"

export const supportsOpenSourceUpdate = (harnessId: string): boolean =>
  harnessId === "steward" || (PROFILE_BY_ID.get(harnessId)?.supplyChain?.supportsOpenSourceUpdate ?? false)

export const defaultRuntimeVariantFor = (harnessId: string): "cli" | "language-server" | undefined =>
  PROFILE_BY_ID.get(harnessId)?.supplyChain?.defaultRuntimeVariant

export interface ReservedHarnessSource {
  readonly id: string
  readonly provider: string
  readonly historicalProviders?: readonly string[]
  readonly configAliases?: readonly string[]
}

export const reservedHarnessIdsFromProfiles = (
  profiles: readonly ReservedHarnessSource[] = REGISTERED_PROFILES,
  quarantined: readonly ReservedHarnessSource[] = QUARANTINED_HARNESS_METADATA,
): ReadonlySet<string> => {
  const ids = new Set<string>()
  for (const entry of [...profiles, ...quarantined]) {
    for (const raw of [entry.id, entry.provider, ...(entry.historicalProviders ?? []), ...(entry.configAliases ?? [])]) {
      const normalized = raw.trim()
      if (normalized !== "") ids.add(normalized)
    }
  }
  return ids
}
