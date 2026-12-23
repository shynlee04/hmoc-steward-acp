// Harness Profile data (REQ-HARN-03, decision 81): the only module outside
// the wire dialect that may spell a Harness's literals — the Registry and
// config-resolution modules stay id-free, reading every fixed identity off
// the profile objects they are handed. A profile is data plus small
// adapters; shared driver logic never moves in here.
import {
  ACP_SESSION_MODE_URI_PREFIX,
  INTERACTIVE_ASK_CLASSES,
  permissionModesFor,
  type HarnessPermissionMetadata,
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
}

export const DEFAULT_HARNESS_OUTPUT_LIMIT = 16_384

export const ACTIVE_HARNESS_IDS = [
  "devin",
  "antigravity",
  "claude-acp",
  "cursor",
  "github-copilot",
] as const

export type ActiveHarnessId = (typeof ACTIVE_HARNESS_IDS)[number]

const ACTIVE_HARNESS_PROVIDERS = {
  devin: "devin",
  antigravity: "antigravity",
  "claude-acp": "claude-acp",
  cursor: "cursor",
  "github-copilot": "github-copilot-acp",
} as const satisfies Readonly<Record<ActiveHarnessId, string>>

type ActiveProviderId<H extends ActiveHarnessId> = (typeof ACTIVE_HARNESS_PROVIDERS)[H]

type BuiltinHarnessProfileMap = {
  readonly [H in ActiveHarnessId]: HarnessProfile & {
    readonly id: H
    readonly provider: ActiveProviderId<H>
  }
}

type BuiltinHarnessProfile = BuiltinHarnessProfileMap[ActiveHarnessId]

type OptionalKeys<T extends object> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? K : never
}[keyof T]

// Built-in profile exhaustiveness helper: every optional key of `T` must be
// supplied with a non-undefined value or explicitly named in `Omitted`
// (forbidding defined values via `?: never`; under `exactOptionalPropertyTypes:
// false`, absent own keys for omitted fields are enforced by the AST and
// runtime `Object.hasOwn` guards in `test/locality-boundaries.test.ts`).
type ExhaustiveOptionalDecisions<
  T extends object,
  Omitted extends OptionalKeys<T> = never,
> = Required<Omit<T, Omitted>> & {
  readonly [K in Omitted]?: never
}

type BuiltinMcpBridgeDecision<Omitted extends OptionalKeys<HarnessCapabilityDecisions>> =
  "mcpBridge" extends Omitted
    ? { readonly mcpBridge?: never }
    : { readonly mcpBridge: Required<NonNullable<HarnessCapabilityDecisions["mcpBridge"]>> }

export interface HarnessCapabilityDecisions {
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
  // carries it (e.g., quarantined or opt-in harnesses — no auto-enable).
  // Undeclared means every registered id keeps its default-rank seat.
  readonly defaultRank?: boolean
  // ADR-20A: conservative `ModelInfo.limit.output` default used when a projected
  // model is enabled and no observed wire/catalog output limit is present.
  // `limit.context` remains strictly evidence-backed (`0` when unobserved).
  readonly defaultOutputLimit?: number
  readonly clientFsTakeover?: ClientFsTakeoverQualification
  // ADR-021: profile-owned per-tool `_meta` attached to every tool advertised
  // by Steward's loopback MCP bridge (`tools/list`), keeping vendor eager-load
  // hints strictly inside harness profiles and out of `src/opencode/mcp-bridge/**`.
  readonly mcpBridge?: {
    readonly toolMeta?: Readonly<Record<string, unknown>>
  }
}

export type BuiltinHarnessProfileDeclaration<
  H extends ActiveHarnessId,
  OmittedCapabilities extends OptionalKeys<HarnessCapabilityDecisions> = never,
  OmittedSupplyChain extends OptionalKeys<HarnessSupplyChainPolicy> = never,
> = Omit<
  HarnessProfile,
  "id" | "provider" | "permissionMetadata" | keyof HarnessCapabilityDecisions | "supplyChain"
> & {
  readonly id: H
  readonly provider: ActiveProviderId<H>
  readonly permissionMetadata: HarnessPermissionMetadata
  readonly supplyChain: ExhaustiveOptionalDecisions<HarnessSupplyChainPolicy, OmittedSupplyChain>
} & Omit<ExhaustiveOptionalDecisions<HarnessCapabilityDecisions, OmittedCapabilities>, "mcpBridge"> &
  BuiltinMcpBridgeDecision<OmittedCapabilities>

export interface HarnessProfile extends HarnessCapabilityDecisions {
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
  readonly permissionMetadata?: HarnessPermissionMetadata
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

export interface ApiKeyBootstrapSettings {
  readonly relativePath: string
  readonly payload: Readonly<Record<string, unknown>>
}

export interface InteractiveOAuthSpec {
  readonly label: string
  readonly missingUrlError?: string
}

export interface AccountIsolationSpec {
  readonly canonicalEnvVar: string
  readonly envVars: readonly string[]
  readonly populateEnvVars?: readonly string[]
  readonly signInLabel?: string
  readonly mountLayout?: IsolatedMountLayout
  readonly storeLabel?: string
  readonly sharedKeychainPlatforms?: readonly string[]
  readonly apiKeyBootstrapSettings?: ApiKeyBootstrapSettings
  readonly interactiveOAuth?: InteractiveOAuthSpec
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


const liveModeLabels = (profile: Pick<HarnessProfile, "delegatedMode" | "permissionMetadata">): string => {
  const metadata = profile.permissionMetadata
  const readOnlyQaModes =
    metadata?.askingPosture.kind === "none" ? (metadata.askingPosture.readOnlyQa?.modes ?? []) : []
  const modes = [
    metadata?.delegatedMode ?? profile.delegatedMode,
    ...(metadata?.delegatedModes ?? []),
    ...(metadata?.planMode === undefined ? [] : [metadata.planMode]),
    ...(metadata?.planModes ?? []),
  ]
  const labels = [
    ...modes
      .map((mode) => mode.trim())
      .filter((mode) => mode !== "" && !mode.toLowerCase().includes("bypass")),
    ...readOnlyQaModes
      .map((mode) => mode.trim())
      .filter((mode) => mode !== "")
      .map((mode) => `read-only ${mode}`),
  ]
  const unique = [...new Set(labels)]
  if (unique.length <= 1) return unique[0] ?? profile.delegatedMode
  if (unique.length === 2) return `${unique[0]} or ${unique[1]}`
  return `${unique.slice(0, -1).join(", ")}, or ${unique.at(-1)}`
}

export const askingRefusalMessage = (
  profile: Pick<HarnessProfile, "id" | "delegatedMode" | "permissionMetadata">,
  reason: "edit-ask-without-asking-mode" | "devin-acp-lacks-edit-asking-mode",
  agent: string,
  source: string,
  offending: readonly string[],
): string => reason === "devin-acp-lacks-edit-asking-mode"
  ? `native delegation: role "${agent}" requests prompted action mediation on [${offending.join(", ")}], but ${profile.id} ACP advertises no asking/mediation mode for prompted actions — ` +
    `refused before any foreign work, mode assertion or session/prompt rather than auto-approving prompted actions ` +
    `(${reason}); use one of ${profile.id}'s live modes (${liveModeLabels(profile)})`
  : `native delegation: role "${agent}" asks for edits (${source}) but ${profile.id} has no asking mode — ` +
    `refused before any foreign work, mode assertion or session/prompt rather than auto-approving edits under ${profile.delegatedMode}`

const DEVIN_PERMISSION_METADATA: HarnessPermissionMetadata = Object.freeze({
  harnessId: "devin",
  delegatedMode: "accept-edits",
  delegatedModes: Object.freeze(["accept-edits", "smart", "bypass"]),
  planMode: "plan",
  planModes: Object.freeze(["plan"]),
  readOnlyQaModes: Object.freeze([]),
  autoApprovingModes: Object.freeze(["accept-edits", "smart", "bypass"]),
  askingPosture: Object.freeze({
    kind: "none",
    reason: "devin-acp-lacks-edit-asking-mode",
    readOnlyQa: Object.freeze({
      modes: Object.freeze(["ask"]),
      coveredDenyClasses: Object.freeze(["edit", "shell"]),
      requiresLiveModeVerification: true,
    }),
  }),
})

const CLAUDE_ACP_PERMISSION_METADATA: HarnessPermissionMetadata = Object.freeze({
  harnessId: "claude-acp",
  delegatedMode: "default",
  // Default first: candidates precede the primary in modeCandidateList,
  // so "auto" here would win over the profile's declared default mode.
  delegatedModes: Object.freeze(["default", "auto"]),
  planMode: "plan",
  planModes: Object.freeze(["plan"]),
  readOnlyQaModes: Object.freeze([]),
  autoApprovingModes: Object.freeze(["auto", "acceptEdits", "bypassPermissions"]),
  askingPosture: Object.freeze({
    kind: "mode",
    askingMode: "default",
    askingModes: Object.freeze(["default"]),
    coveredAskClasses: INTERACTIVE_ASK_CLASSES,
    requiresLiveModeVerification: false,
  }),
})

const CURSOR_PERMISSION_METADATA: HarnessPermissionMetadata = Object.freeze({
  harnessId: "cursor",
  delegatedMode: "agent",
  delegatedModes: Object.freeze(["agent", "default"]),
  planMode: "plan",
  planModes: Object.freeze(["plan"]),
  readOnlyQaModes: Object.freeze(["ask"]),
  autoApprovingModes: Object.freeze(["auto", "accept-edits", "yolo", "bypass"]),
  askingPosture: Object.freeze({
    kind: "default-interactive",
    coveredAskClasses: INTERACTIVE_ASK_CLASSES,
  }),
})

const GITHUB_COPILOT_PERMISSION_METADATA: HarnessPermissionMetadata = Object.freeze({
  harnessId: "github-copilot",
  delegatedMode: "default",
  delegatedModes: Object.freeze([`${ACP_SESSION_MODE_URI_PREFIX}agent`, "agent", "default"]),
  planMode: "plan",
  planModes: Object.freeze([`${ACP_SESSION_MODE_URI_PREFIX}plan`, "plan"]),
  readOnlyQaModes: Object.freeze([]),
  autoApprovingModes: Object.freeze([`${ACP_SESSION_MODE_URI_PREFIX}autopilot`, "autopilot", "auto", "on"]),
  askingPosture: Object.freeze({
    kind: "permissions-facet",
    facet: Object.freeze({ id: "allow_all", askingValue: "off" }),
    coveredAskClasses: INTERACTIVE_ASK_CLASSES,
  }),
})

export const devinProfile: BuiltinHarnessProfileMap["devin"] = {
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
  ...permissionModesFor(DEVIN_PERMISSION_METADATA),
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
  defaultOutputLimit: DEFAULT_HARNESS_OUTPUT_LIMIT,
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
    providerName: "Devin",
    modelName: "Devin delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Devin: runs it in a native Devin ACP session (the foreign session's own default model) and streams the result back as this child session.",
  },
} satisfies BuiltinHarnessProfileDeclaration<
  "devin",
  | "parameterizedModelPicker"
  | "subagentQuotaFailover"
  | "crossAccountLoadPatterns"
  | "defaultRank"
  | "clientFsTakeover"
  | "mcpBridge",
  "autoDownloadAllowed" | "unverifiedDownloadRefusal" | "pinnedArchives" | "defaultRuntimeVariant"
>

const CLAUDE_ACP_VERSION = "0.118.1"
const CLAUDE_ACP_PACKAGE = `@agentclientprotocol/claude-agent-acp@${CLAUDE_ACP_VERSION}`
const CURSOR_ACP_VERSION = "2026.12.10"
const COPILOT_CLI_VERSION = "1.0.129"
const COPILOT_CLI_PACKAGE = `@github/copilot@${COPILOT_CLI_VERSION}`
const COPILOT_LS_PACKAGE = "@github/copilot-language-server@1.582.0"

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

export const claudeAcpProfile: BuiltinHarnessProfileMap["claude-acp"] = {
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
    acpPackage: "@agentclientprotocol/claude-agent-acp",
    bundledCliPackages: ["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/claude-code"],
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
  ...permissionModesFor(CLAUDE_ACP_PERMISSION_METADATA),
  harnessOwnedPolicy: true,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["effort", "thought_level", "thinking"],
  effortVocabulary: ["low", "medium", "high", "xhigh", "max"],
  effortSelection: "strict-facet",
  defaultOutputLimit: DEFAULT_HARNESS_OUTPUT_LIMIT,
  mcpBridge: { toolMeta: { "anthropic/alwaysLoad": true } },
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
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-darwin-arm64.zip",
        sha256: "70b58429c886114e06c808ae7f3fa5367999920d2859eceaff6321aa431cabf0",
      },
      "darwin-x86_64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-darwin-x64.zip",
        sha256: "e3a36cbbeb9bd322ece5c8acd032a07858ad50a3a2f6b26a796caf1d8d7c54a5",
      },
      "linux-aarch64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-linux-arm64.tar.gz",
        sha256: "fe94ba58d0057920098b038c367af9ccf8bdc129cdaaf4f158876b22a54907bb",
      },
      "linux-x86_64": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-linux-x64.tar.gz",
        sha256: "803c87cf98d0b4e2b2ac14bf7d29b8c95618df77f6be6bf6b6d1170ec6b568d3",
      },
      "linux-aarch64-musl": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-linux-arm64-musl.tar.gz",
        sha256: "61078c8cdcb82e9ace63b7ab7ba6910e2b5d526069ca95c0ab8615f3d93d771b",
      },
      "linux-x86_64-musl": {
        cmd: "./claude-agent-acp",
        archive: "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.118.1/claude-agent-acp-linux-x64-musl.tar.gz",
        sha256: "a8da9bcf2ef1d717641e1f81a1a5b68747affe0fa0c4271a2a14eed629fd833c",
      },
    },
  },
  copy: {
    signIn: "claude auth login",
    signOut: "claude auth logout",
    install: `install ${CLAUDE_ACP_PACKAGE} or set CLAUDE_ACP_BIN`,
    providerName: "Claude Agent ACP",
    modelName: "Claude Agent ACP delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Claude Agent ACP: runs it in a native Claude ACP session (the foreign session's own default model) and streams the result back as this child session.",
  },
} satisfies BuiltinHarnessProfileDeclaration<
  "claude-acp",
  "parameterizedModelPicker" | "subagentQuotaFailover" | "crossAccountLoadPatterns" | "defaultRank",
  "unverifiedDownloadRefusal" | "defaultRuntimeVariant"
>

export const cursorProfile: BuiltinHarnessProfileMap["cursor"] = {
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
  ...permissionModesFor(CURSOR_PERMISSION_METADATA),
  harnessOwnedPolicy: true,
  modelFacet: true,
  parameterizedModelPicker: true,
  effortOptionIds: ["reasoning_effort", "effort", "thought_level", "thinking"],
  defaultOutputLimit: DEFAULT_HARNESS_OUTPUT_LIMIT,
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
    providerName: "Cursor / Grok Build",
    modelName: "Cursor / Grok Build delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Cursor / Grok Build: runs it in a native Cursor / Grok Build ACP session (the foreign session's own default model) and streams the result back as this child session.",
  },
} satisfies BuiltinHarnessProfileDeclaration<
  "cursor",
  | "thinkingFacet"
  | "effortVocabulary"
  | "effortSelection"
  | "subagentQuotaFailover"
  | "crossAccountLoadPatterns"
  | "defaultRank"
  | "clientFsTakeover"
  | "mcpBridge",
  "pinnedArchives" | "defaultRuntimeVariant"
>

export const githubCopilotProfile: BuiltinHarnessProfileMap["github-copilot"] = {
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
  ...permissionModesFor(GITHUB_COPILOT_PERMISSION_METADATA),
  harnessOwnedPolicy: true,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["reasoning_effort", "effort", "thought_level", "thinking"],
  effortVocabulary: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  effortSelection: "strict-facet",
  defaultOutputLimit: DEFAULT_HARNESS_OUTPUT_LIMIT,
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
    providerName: "GitHub Copilot",
    modelName: "GitHub Copilot delegate (foreign session default)",
    agentDescription:
      "Delegate a task to GitHub Copilot: runs it in a native Copilot ACP session (the foreign session's own default model) and streams the result back as this child session.",
  },
} satisfies BuiltinHarnessProfileDeclaration<
  "github-copilot",
  | "parameterizedModelPicker"
  | "subagentQuotaFailover"
  | "crossAccountLoadPatterns"
  | "defaultRank"
  | "clientFsTakeover"
  | "mcpBridge",
  "autoDownloadAllowed" | "unverifiedDownloadRefusal" | "pinnedArchives"
>

// Active profiles: Devin, Antigravity, Claude Agent ACP, Cursor, and GitHub Copilot.
// Freebuff remains quarantined under `legacy/` and is never imported by active source.
export const REGISTERED_PROFILE_BY_ID: BuiltinHarnessProfileMap = Object.freeze({
  devin: devinProfile,
  antigravity: antigravityProfile,
  "claude-acp": claudeAcpProfile,
  cursor: cursorProfile,
  "github-copilot": githubCopilotProfile,
})

const builtinProfiles: readonly BuiltinHarnessProfile[] = ACTIVE_HARNESS_IDS.map(
  (id) => REGISTERED_PROFILE_BY_ID[id],
)

export const REGISTERED_PROFILES: readonly HarnessProfile[] = Object.freeze(builtinProfiles)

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

const PROFILE_BY_COMMAND: ReadonlyMap<string, HarnessProfile> = new Map(
  REGISTERED_PROFILES.flatMap((profile) =>
    profile.launch.defaultCommand !== undefined ? [[profile.launch.defaultCommand, profile] as const] : [],
  ),
)

export const isProprietaryClosedCli = (harnessId: string): boolean =>
  (PROFILE_BY_ID.get(canonicalHarnessOptionId(harnessId)) ?? PROFILE_BY_COMMAND.get(harnessId))
    ?.supplyChain?.proprietaryClosedCli ?? false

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
