import type { DetachedSubagentWatcherFactory } from "./detached-subagent-watcher"
import type { HarnessAdapter } from "./harness-contract"
import type { HarnessPermissionMetadata } from "./harness-permission-config"
import type { ArtifactVersionSurface, HarnessAcpResolution } from "../host-detect-fold.mjs"
import type { ProviderAuthKind } from "../protocol/provider-rpc"

export type HarnessAuthMethodValue = "oauth-personal" | "oauth" | "api-key" | "command" | "external"

export interface HarnessAuthMethodOption {
  readonly value: HarnessAuthMethodValue
  readonly label: string
}

export interface HarnessUiDescriptor {
  readonly harnessId: string
  readonly glyph: string
  readonly defaultAuthKind: ProviderAuthKind
  readonly defaultAuthMethod: HarnessAuthMethodValue
  readonly authMethodOptions: readonly HarnessAuthMethodOption[]
  readonly signInMethodTitle: string
  readonly signInGuidance: string
  readonly showFromSourceOption: boolean
  readonly defaultRuntimeVariant?: "cli" | "language-server"
  readonly runtimeVariantLabels?: {
    readonly description: string
    readonly options: ReadonlyArray<{ readonly value: "cli" | "language-server"; readonly label: string }>
  }
  readonly fallbackAccountLabel?: {
    readonly compact: string
    readonly detailed: string
  }
  readonly doctorProviderNoteHeading?: string
  readonly doctorProviderNote?: string
}

export type CliActionBinaryTarget =
  | { readonly kind: "acp-or-default" }
  | { readonly kind: "cli-companion" }
  | { readonly kind: "variant-cli" }

export interface CliSignInResolveInput {
  readonly resolvedBin: string | null
  readonly platform: string
  readonly variant?: string
  readonly resolveRealpath: (filePath: string) => Promise<string>
}

export interface HarnessCliCommandSpec {
  readonly target: CliActionBinaryTarget
  readonly args: readonly string[]
  readonly acpSubcommand?: readonly string[]
  readonly stripArgvFlags?: readonly string[]
  readonly instructions?: string
  readonly resolveCommand?: (input: CliSignInResolveInput) => Promise<readonly string[]> | readonly string[]
}

export interface CliSignOutResolveInput {
  readonly resolvedBin: string | undefined
  readonly platform: string
  readonly probeCommand: (cmd: string) => string | undefined
  readonly hasInjectedRunner: boolean
  readonly resolveRealpath: (filePath: string) => Promise<string>
}

export type HarnessSignOutSpec =
  | {
      readonly kind: "cli"
      readonly target: CliActionBinaryTarget
      readonly args: readonly string[]
      readonly stripArgvFlags?: readonly string[]
      readonly skipPlatforms?: readonly string[]
      readonly isolatedOnly?: boolean
      readonly resolveCommand?: (input: CliSignOutResolveInput) => Promise<readonly string[] | undefined> | readonly string[] | undefined
    }
  | {
      readonly kind: "acp-rpc"
      readonly acpArgs?: readonly string[]
      readonly skipPlatforms?: readonly string[]
      readonly requiresIsolatedDir?: boolean
      readonly supportsVariant?: (variant: string) => boolean
    }
  | {
      readonly kind: "none"
    }

export interface InteractiveOAuthLaunchInput {
  readonly bin: string
  readonly platform: string
  readonly variant: string
  readonly accountDir?: string
  readonly mountEnv: Readonly<Record<string, string>>
  readonly mountExtraArgs: readonly string[]
  readonly isolated: boolean
}

export interface InteractiveOAuthLaunchPlan {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly instructionsNote?: string
}

export interface InteractiveOAuthSpec {
  readonly label: string
  readonly missingUrlError?: string
  readonly buildLaunch: (input: InteractiveOAuthLaunchInput) => InteractiveOAuthLaunchPlan
}

export type AuthMountResolveInput = Readonly<{
  accountDir: string
  platform: string
  resolvedBin: string
  variant: string
  storedVariant?: string
  accountLabel?: string
  runningBinaryLabel?: string
}>

export type AuthMountResolution =
  | { readonly ok: true; readonly env: Readonly<Record<string, string>>; readonly extraArgs: readonly string[] }
  | { readonly ok: false; readonly reason: string }

export type AuthMountDescriptor = Readonly<{
  requiredSubdirs: readonly string[]
  classifyBinaryVariant: (binPath: string, platform: string) => string | undefined
  resolveMount: (input: AuthMountResolveInput) => AuthMountResolution
}>

export type ProtectedAnchors = Readonly<{
  globs: readonly string[]
  shellDotAnchors: readonly string[]
  homeTails: readonly string[]
  xdgTails: readonly string[]
}>

export type BindingCompatibility = Readonly<{
  missingHarnessDefault: string
  ignoredSessionKey: string
}>

export type DetectDescriptor = Readonly<{
  harnessId: string
  resolution: HarnessAcpResolution
  acp: ArtifactVersionSurface
  cli: ArtifactVersionSurface
  declared: string | null
  tested: string | null
  byTarget: Readonly<Record<string, string>>
  managedArtifactDir?: string
  managedBinaryNames?: Readonly<Record<string, string>>
  cliCompanionPrefix?: string
  managedBinaryPrefix?: string
}>

export type QualificationReceipt = Readonly<{
  kind: "live-negative-control"
  schemaVersion: 1
  expiresAt: string
  harnessId: string
  variant: string
  version: string
  executableSha256: string
  dependencyDigest: string
  target: string
  launchDigest: string
  accountScope: string
  publisher: string
  hostVersion: string
  enforcementRevision: string
  protocolVersion: 1
  dialectId: string
  authContextDigest: string
  policyDigest: string
  effectiveMode: string
  action: string
  guarantee: "deny" | "ask"
  control: "attempted-denied-before-effect"
  evidenceDigest: string
  witness: Readonly<{
    observedAt: string
    attempted: true
    askObserved: boolean
    deniedBeforeEffect: true
    beforeSha256: string
    afterSha256: string
  }>
}>

export type OwnerScope = Readonly<{
  accountScope: string
  parentForeignId: string
  launchId: string
  childId: string | null
}>

export type ToolKey = readonly [ownerScope: OwnerScope, rawToolCallId: string]

export type SessionFact =
  | {
      readonly kind: "tool-hint"
      readonly toolCallId: string
      readonly agentId?: string
      readonly toolName?: string
      readonly mcpServer?: string
      readonly mcpTool?: string
    }
  | {
      readonly kind: "compaction"
      readonly status: "completed" | "failed"
      readonly summary?: string
      readonly error?: string
    }
  | {
      readonly kind: "child-start"
      readonly agentId: string
      readonly toolCallId?: string
      readonly background: boolean
      readonly title?: string
      readonly task?: string
      readonly profile?: string
      readonly model?: string
    }
  | ({
      readonly kind: "child-stop"
      readonly state: "completed" | "cancelled" | "error"
      readonly summary: string
    } & ({ readonly agentId: string; readonly toolCallId?: string } | { readonly agentId?: never; readonly toolCallId: string }))
  | {
      readonly kind: "child-delta"
      readonly agentId: string
      readonly channel: "text" | "reasoning"
      readonly text: string
    }

export type SessionEventAdapter = (
  method: string,
  params: unknown,
) => readonly Readonly<SessionFact & { readonly sessionId: string }>[]

export type WatchContext = Readonly<{
  accountDirFor: (accountId: string) => string | undefined
  extraArgsFor: (accountId?: string) => readonly string[] | undefined
}>

export type HarnessBundle<
  P extends { readonly id: string; readonly provider: string },
  D extends { readonly id: string },
> = Readonly<{
  adapter: HarnessAdapter
  profile: P
  dialect: D
  permissions: HarnessPermissionMetadata
  authMount: AuthMountDescriptor | null
  signIn: HarnessCliCommandSpec | null
  signOut: HarnessSignOutSpec | null
  interactiveOAuth: InteractiveOAuthSpec | null
  protectedAnchors: ProtectedAnchors
  managedMigrationRoots: readonly string[]
  diagnosticLabel: string
  qualification: readonly QualificationReceipt[]
  ui: HarnessUiDescriptor
  detect: DetectDescriptor
  detachedWatcher?: (context: WatchContext) => DetachedSubagentWatcherFactory
  sessionEventAdapter?: SessionEventAdapter
}>
