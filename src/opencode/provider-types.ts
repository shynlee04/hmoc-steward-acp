import type { Acp, AcpJsonObject, InitializeResult, AcpEvents, AcpError, LoadSessionResult, McpServerEntry, PromptOutcome } from "../acp"
import type { CatalogEvidence, CatalogBinaryStamp } from "../acp-session-core"
import type { CrossOsEnv } from "../cross-os-platform"
import type { CreationAppliedChannel } from "../continuation-provenance"
import type { DetachedSubagentWatcherFactory } from "../core/detached-subagent-watcher"
import type { SessionEventAdapter } from "../core/harness-bundle"
import type { HarnessSession, ObservedSessionClient } from "../core/harness-session"
import type {
  ForeignObservedChildBindingDocument,
  OwnedTrajectoryBindingDocument,
  SessionBindingDocument,
  SessionBindingReadOf,
  VerbatimBindingOf,
} from "../core/native-binding"
import type { BridgeGrantRecord, BridgeCatalog, BridgeContinuationRead } from "./bridge/request"
import type { ForeignAskStage } from "./foreign-permission"
import type { GranularDenyDocument } from "../core/granular-deny-store"
import type { GranularDenyStore } from "./granular-deny-kv"
import type { AuthStateDocument } from "./harness-auth-state"
import type { NativeAskResult } from "./host-permission"
import type { NativeCheckpoint } from "./native-checkpoint"
import type { ForeignSubagentRecord, NativeForeignChildrenPort } from "./native-subagent-children"
import type {
  NativeScopePolicy,
  HarnessPolicyPin,
  NativeForeignEffectVerdict,
  HarnessOwnedPolicyEvidence,
  NativeRoleScope,
  NativeSessionParentage,
  NativeForeignCoverage,
} from "../core/permission-policy"
import type { NativeSelectionReceipt } from "./selection-provenance"
import type { WorkspaceGuard } from "./workspace-guard"
import type { HostFormBridge } from "./form-bridge"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../engine-launch"
import type { HarnessEngine, SpawnEngine } from "../engine-port"
import type { HarnessProfile } from "../harness-profile"
import type { LaunchOutcome } from "../launch-resolution"
import type { OperatorInstructions } from "../operator-instructions"
import type { LanguageModelV3 } from "@ai-sdk/provider"

export interface NativeDelegationStore {
  get(key: string): Promise<unknown>
  set(key: string, value: SessionBinding | CatalogEvidence | AuthStateDocument | VerbatimBinding | GranularDenyDocument): Promise<void>
  remove(key: string): Promise<void>
  // Wave 3: implementations that serialize writes across processes publish the
  // lock scope they own so concurrent drivers cannot interleave a read-modify-write.
  readonly lockScope?: string
}

export type OwnedTrajectoryBinding = OwnedTrajectoryBindingDocument<
  BridgeGrantRecord,
  NativeScopePolicy,
  HarnessPolicyPin
>

export type ForeignObservedChildBinding = ForeignObservedChildBindingDocument<ForeignSubagentRecord>

export type SessionBinding = SessionBindingDocument<
  BridgeGrantRecord,
  NativeScopePolicy,
  HarnessPolicyPin,
  ForeignSubagentRecord
>

export type SessionBindingRead = SessionBindingReadOf<
  BridgeGrantRecord,
  NativeScopePolicy,
  HarnessPolicyPin,
  ForeignSubagentRecord
>

export type VerbatimBinding = VerbatimBindingOf<BridgeGrantRecord, NativeScopePolicy, HarnessPolicyPin, ForeignSubagentRecord>

export interface HostPermissionAsked {
  readonly sessionID: string
  readonly requestID: string
  readonly gateId?: string
  readonly sourceMessageID?: string
  readonly hostSaveAllowed?: boolean
  readonly hostRequiredFresh?: boolean
}

export interface HostPermissionReply {
  readonly sessionID?: string
  readonly requestID: string
  readonly reply: "once" | "always" | "reject"
  readonly origin?: "user" | "policy" | "auto"
}

export interface HostPermissionEvaluate {
  readonly sessionID?: string
  readonly metadata?: Record<string, unknown>
  readonly effect: string
}

export interface NativePermissionBridge {
  readonly ask: (input: {
    readonly id: string
    readonly sessionID: string
    readonly agent?: string
    readonly action: string
    readonly resources: readonly string[]
    readonly save?: readonly string[]
    readonly metadata: Record<string, unknown>
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly id: string }
  }) => Promise<NativeAskResult>
  readonly stage?: (input: ForeignAskStage) => string
  readonly unstage?: (token: string) => void
  readonly reject?: (input: { readonly sessionID: string; readonly requestID: string }) => Promise<void>
  readonly observeAsked?: (event: HostPermissionAsked) => void
  readonly observeReplied?: (event: HostPermissionReply) => void
  readonly observeEvaluate?: (event: HostPermissionEvaluate) => void
  readonly armEvaluateWitness?: () => void
  readonly disarmEvaluateWitness?: () => void
  readonly hasPending?: () => boolean
  readonly reconcile?: (sessionIDs?: readonly string[]) => Promise<void>
  readonly evaluateWitnessed?: (token: string) => boolean
}

export type ChildRouteLifetime = "bound-to-parent-turn" | "independent-detached"

export interface NativeDelegationEvents extends AcpEvents {
  // Only an evidenced pre-action channel may call this enforcement hook.
  readonly onForeignEffect?: (input: {
    readonly sessionId: string
    readonly action: string
    readonly resource: string
  }) => Promise<NativeForeignEffectVerdict>
}

export type NativeRetryOperation = "connect" | "new" | "load" | "mode" | "model" | "prompt"

export interface NativeRetryScope {
  readonly invocationID: string
  readonly childSessionID: string
  readonly foreignSessionID?: string
  readonly operation: NativeRetryOperation
  readonly physicalAttempt: number
}

export type NativeRetryAssessment = {
  readonly delivery: { readonly kind: "unknown" } | {
    readonly kind: "rejected"
    readonly response: AcpError
    readonly evidence: string
  }
  // A verified delay constraint, never an unvalidated vendor hint.
  readonly retryAfterMs?: number
}

export interface NativeRetryClock {
  readonly now: () => number
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>
}

export interface NativeCreationPolicy {
  readonly model?: string
  readonly thinking?: string
  // Frozen on creation; a bound turn reuses the binding's instructions.
  readonly instructions?: OperatorInstructions
  // Verified against the transcript seed before a foreign session is created.
  readonly contextLimits?: Readonly<Record<string, number>>
}

export type NativeCreationLaunch = Extract<LaunchOutcome, { readonly kind: "resolved" }>

export type NativeSpawnEngine = (input: Parameters<SpawnEngine>[0] & {
  readonly launch?: NativeCreationLaunch
}) => ReturnType<SpawnEngine>

export type NativePrepareEngine = (input: Parameters<SpawnEngine>[0] & {
  readonly launch?: NativeCreationLaunch
}) => PreparedEngineLaunch

export type CanonicalSessionClientCapabilities = Pick<Acp, "clientCapabilities" | "initialized"> & {
  readonly launchedArgv?: readonly string[]
}

export interface OpenCodeSubagentPermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

export interface OpenCodeSubagentAgentInfo {
  readonly id: string
  readonly mode?: string
  readonly hidden?: boolean
  readonly providerID?: string
  readonly modelID?: string
  readonly variant?: string
  readonly description?: string
  readonly permissions?: readonly OpenCodeSubagentPermissionRule[]
}

export interface OpenCodeSubagentCallInput {
  readonly parentSessionID: string
  readonly agent: string
  readonly description: string
  readonly prompt: string
  readonly model?: string
  readonly background?: boolean
  readonly sessionID?: string
}

export type SubagentActivityPhase =
  | "starting"
  | "thinking"
  | "streaming"
  | "running-tool"
  | "compacting"
  | "retrying"
  | "idle"

export interface SubagentActivityMeta {
  readonly active: boolean
  readonly phase: SubagentActivityPhase
  readonly elapsedSeconds: number
  readonly lastActivitySecondsAgo: number
  readonly stepCount: number
  readonly activeTools: readonly string[]
  readonly completedToolCount: number
  readonly totalToolCount: number
  readonly lastToolName?: string
  readonly reasoningCount: number
  readonly textChars: number
}

export interface SubagentActivitySnapshot extends SubagentActivityMeta {
  readonly sessionID: string
  readonly status: "running" | "completed" | "error" | "interrupted"
  readonly output: string
}

export interface OpenCodeSubagentCallResult {
  readonly sessionID?: string
  readonly status: "completed" | "running" | "error"
  readonly output: string
  readonly activity?: SubagentActivityMeta
}

export interface OpenCodeSubagentCancelInput {
  readonly parentSessionID: string
  readonly sessionIDs: readonly string[]
}

export interface OpenCodeSubagentCancelResult {
  readonly status: "running" | "error" | "cancelled" | "completed"
  readonly children: readonly SubagentActivitySnapshot[]
}

export interface OpenCodeSubagentPort {
  readonly listAgents: (sessionID: string) => Promise<readonly OpenCodeSubagentAgentInfo[]>
  readonly executeSubagent: (
    input: OpenCodeSubagentCallInput,
    signal: AbortSignal,
  ) => Promise<OpenCodeSubagentCallResult>
  readonly cancelSubagents?: (
    input: OpenCodeSubagentCancelInput,
    signal?: AbortSignal,
  ) => Promise<OpenCodeSubagentCancelResult>
}

export interface HostToolMetadata {
  readonly id: string
  readonly codemode?: boolean
  readonly namespace?: string
}

export interface BridgedHostToolDefinition {
  readonly name: string
  readonly description?: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  readonly _meta?: Readonly<Record<string, unknown>>
}

export type ParkedCloseReason = "cancelled" | "steered" | "compacted" | "closed" | "tainted"

export interface ParkedHostToolCallRequest {
  readonly callId: string
  readonly toolName: string
  readonly arguments: unknown
  readonly serializedInput: string
  readonly resolveHttpResponse: (result: { readonly text: string; readonly isError: boolean }) => void
  readonly closeHttpResponse: (reason: ParkedCloseReason) => void
}

export type HostMcpServersRead =
  | { readonly kind: "known"; readonly servers: readonly string[] }
  | { readonly kind: "unreadable" }
  | { readonly kind: "unsupported" }

export type BridgeHttpCallOutcome = "pending" | "ok" | "error"

export interface BridgeHttpCallRecord {
  readonly callId: string
  readonly toolName: string
  readonly argsKey: string
  outcome: BridgeHttpCallOutcome
  consumed: boolean
}

export interface ParkedHostToolBridgeHooks {
  readonly listTools: () => readonly BridgedHostToolDefinition[]
  readonly onToolCall: (request: ParkedHostToolCallRequest) => void | Promise<void>
  readonly onClientDisconnect?: (info: { readonly callId: string; readonly toolName: string }) => void
  readonly onHttpListToolsObserved?: () => void
}

export interface ParkedFlightTimingOptions {
  readonly batchWindowMs?: number
  readonly warnAfterMs?: number
  readonly now?: () => number
  readonly schedule?: (fn: () => void, ms: number) => () => void
}

export interface SessionMcpBridge {
  readonly url: string
  readonly port: number
  readonly token: string
  readonly mcpServerEntry: McpServerEntry
  // ADR-021: abort only in-flight HTTP JSON-RPC handlers pre-response without
  // closing the loopback listener or interrupting already-launched async children.
  readonly cancelInFlight?: (reason?: Error) => void
  readonly setParkedTools?: (tools: readonly BridgedHostToolDefinition[]) => void
  readonly listParkedToolNames?: () => readonly string[]
  readonly close: () => Promise<void>
}

export type CanonicalHarnessSession = HarnessSession<
  Partial<CanonicalSessionClientCapabilities>,
  ObservedSessionClient<
    {
      readonly mcpServers?: readonly McpServerEntry[]
      readonly systemPrompt?: string
      readonly meta?: AcpJsonObject
      readonly preferResume?: boolean
      readonly forkFromSessionId?: string
      readonly signal?: AbortSignal
    },
    LoadSessionResult,
    Omit<PromptOutcome, "stopReason"> & { readonly rawStopReason?: string }
  > & {
    readonly forkSession?: (
      request: {
        readonly sessionId: string
        readonly cwd: string
        readonly mcpServers?: readonly McpServerEntry[]
        readonly systemPrompt?: string
      },
      input?: {
        readonly mcpServers?: readonly McpServerEntry[]
        readonly systemPrompt?: string
        readonly meta?: AcpJsonObject
        readonly signal?: AbortSignal
      },
    ) => Promise<{
      readonly sessionId: string
      readonly observation: LoadSessionResult
      readonly configOptions?: readonly import("../protocol/canonical").CanonicalConfigOption[]
    }>
    readonly compactSession?: (sessionId: string, signal?: AbortSignal) => Promise<unknown>
    readonly clearToolCallFacts?: (sessionId: string) => void
  }
>

export type OpenHarnessSession = (
  input: EngineLaunchInput,
  prepared?: PreparedEngineLaunch,
) => Promise<CanonicalHarnessSession>

export interface ServedDelegateCall {
  readonly selection?: string
}

export interface NativeDelegationDriverOptions {
  readonly profile: HarnessProfile
  readonly cwd: string
  readonly crossOsEnv?: CrossOsEnv
  readonly storage: NativeDelegationStore
  readonly spawnEngine: NativeSpawnEngine
  // Resolve artifact identity and enforcement coverage before spawning.
  readonly prepareEngine?: NativePrepareEngine
  readonly openSession?: OpenHarnessSession
  // Only a matching serving artifact and unrestricted intent can skip the mode assertion.
  readonly harnessPolicyEvidence?: HarnessOwnedPolicyEvidence
  readonly workspaceGuard?: WorkspaceGuard
  readonly permissionBridge?: NativePermissionBridge
  readonly granularDenyStore?: GranularDenyStore
  readonly listHostMcpServers?: () => Promise<readonly string[] | undefined>
  readonly listHostTools?: () => Promise<readonly HostToolMetadata[] | undefined>
  readonly formBridge?: HostFormBridge
  readonly bridgeJournal?: (entry: Record<string, unknown>) => void
  readonly onSelection?: (receipt: NativeSelectionReceipt) => void
  readonly bridge?: boolean | "same-provider" | "same-provider-auto"
  readonly isEnabled?: () => boolean
  readonly subagentPort?: OpenCodeSubagentPort
  readonly parkedHostTools?: (input: {
    readonly childSessionID: string
    readonly call?: import("@ai-sdk/provider").LanguageModelV3CallOptions
  }) => readonly BridgedHostToolDefinition[] | Promise<readonly BridgedHostToolDefinition[]>
  readonly parkedFlightTiming?: ParkedFlightTimingOptions
  readonly detachedChildWatcher?: DetachedSubagentWatcherFactory
  readonly sessionEventAdapter?: SessionEventAdapter
  readonly detachedChildPollMs?: number
  readonly holdEmptySubagentSpawnAck?: boolean
  readonly foreignReplayUnattachedTimeoutMs?: number
  readonly subagentAskGraceMs?: number
  readonly subagentBootstrapWaitMs?: number
  // Evaluated at each grant mint, using host parentage to test the bound.
  readonly bridgeMaxDepth?: number | (() => number | undefined | Promise<number | undefined>)
  readonly bridgeCatalog?: (sessionID: string) => Promise<BridgeCatalog>
  readonly bridgeContinuation?: (sessionID: string) => Promise<BridgeContinuationRead>
  // Read fresh on admission. An unreadable scope is distinct from absent intent.
  readonly roleScope?: (input: {
    readonly sessionID: string
    readonly agentID: string
  }) => Promise<NativeRoleScope>
  // Each admission verifies parentage before choosing a root or child binding key.
  readonly sessionParentage?: (sessionID: string) => Promise<NativeSessionParentage>
  readonly foreignChildren?: NativeForeignChildrenPort
  readonly foreignCoverage?: NativeForeignCoverage
  // Supplies delivery evidence. Unknown delivery never authorizes prompt resubmission.
  readonly assessFailure?: (input: NativeRetryScope & { readonly error: unknown }) => NativeRetryAssessment
  readonly retryClock?: NativeRetryClock
  readonly creationPolicy?: NativeCreationPolicy | ((childSessionID: string, requestID?: string) => NativeCreationPolicy | undefined | Promise<NativeCreationPolicy | undefined>)
  readonly freshTrajectoryPolicy?: (childSessionID: string, requestID?: string) => Promise<void>
  // An aborted or refused admission releases only a claim with its request provenance.
  readonly releaseClaim?: (childSessionID: string, requestID?: string) => void
  readonly consumePendingSteer?: (sessionID: string, deliveredRowIds: ReadonlySet<string>) => boolean
  // Match only rows served by this prompt; consume at the durable send boundary.
  readonly servedCalls?: (
    childSessionID: string,
    deliveredUserTexts: readonly string[],
  ) => {
    readonly matched: readonly ServedDelegateCall[]
    readonly consume: () => void
  }
  readonly onAuthEpochChange?: (harnessId: string, authEpoch: number) => void | Promise<void>
  readonly onAccountAuthStatus?: (
    harnessId: string,
    accountId: string,
    status: { readonly status: "needs_auth"; readonly message: string } | undefined,
  ) => void | Promise<void>
  // Publish after the serialized durable catalog write.
  readonly onCatalogObservation?: (evidence: CatalogEvidence) => void | Promise<void>
  // The reply channel must survive generation teardown while a permission card is open.
  readonly ensureWorkEvents?: () => Promise<void>
  readonly onQuiescent?: () => void
  readonly onClosed?: () => void
}

export type NativeChildInspection =
  | { readonly kind: "unbound" }
  | { readonly kind: "corrupt"; readonly key?: string }
  | {
    readonly kind: "bound"
    readonly foreignSessionID: string
    readonly phase: OwnedTrajectoryBinding["phase"]
    readonly turn: number
    readonly busy: boolean
    readonly inFlight?: "admission" | "executing"
    readonly eligibleLocalAck: boolean
    readonly paused: boolean
    readonly creationApplied?: CreationAppliedChannel
    readonly pendingSwitch?: string
    readonly correlation: {
      readonly childSessionID: string
      readonly foreignSessionID: string
      readonly turn: number
    }
  }

export interface NativeDelegationDriver extends LanguageModelV3 {
  close(): Promise<void>
  hostPermissionAsked?(event: HostPermissionAsked): void
  hostPermissionReply(reply: HostPermissionReply): void
  hostPermissionEvaluate?(event: HostPermissionEvaluate): void
  armPermissionEvaluateWitness?(): void
  disarmPermissionEvaluateWitness?(): void
  reconcilePendingPermissions?(): Promise<void>
  // Read-only local projection for compaction; it never starts or contacts an engine.
  childCheckpoint(childSessionID: string): Promise<NativeCheckpoint>
  childInspection(childSessionID: string): Promise<NativeChildInspection>
  childState(childSessionID: string): Promise<"busy" | "paused-ambiguous" | "settled" | "unknown">
  inFlightClaim(childSessionID: string): "admission" | "executing" | undefined
  hasConsumedActiveInput?(childSessionID: string, inboxID: string): boolean
  preemptTurn?(childSessionID: string, options?: { readonly emitCancelFinish?: boolean }): Promise<void>
  interruptSession?(childSessionID: string, terminalSeq?: number): Promise<void>
  observeAuthEpoch?(authEpoch: number): Promise<void> | void
  refreshEnvironment?(): Promise<void>
  onAuthEpochAdvance?(listener: (harnessId: string, authEpoch: number) => void | Promise<void>): () => void
  ownsChild(childSessionID: string): boolean
  hasActiveForegroundSubagents?(childSessionID: string): boolean
  forgetSession?(childSessionID: string): Promise<void> | void
  reconcileStorageDurability?(childSessionID: string): Promise<boolean>
  noteChildTerminal?(childSessionID: string): void
  isIdle(): boolean
  hasRetirementHold?(): boolean
  hasActiveParkedFlight?(childSessionID: string): boolean
  retire(): Promise<void>
  dropPermissionReplies(): void
  cancelWork?(): Promise<void>
}
