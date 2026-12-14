import type { Acp, AcpJsonObject, InitializeResult, AcpEvents, AcpError, LoadSessionResult, McpServerEntry, PromptOutcome } from "../acp"
import type { CatalogEvidence, CatalogBinaryStamp } from "../acp-session-core"
import type { CrossOsEnv } from "../cross-os-platform"
import type { CreationAppliedChannel } from "../continuation-provenance"
import type { DetachedSubagentWatcherFactory } from "../core/detached-subagent-watcher"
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
import type { NativeFsAssertInput } from "./native-fs"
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
import type { EngineFsTakeoverEvidence, EngineLaunchInput, PreparedEngineLaunch } from "../engine-launch"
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
  readonly hostPermissionAssertAvailable?: boolean
  readonly fsTakeoverEvidence?: EngineFsTakeoverEvidence
}) => PreparedEngineLaunch

export type CanonicalSessionClientCapabilities = Pick<Acp, "clientCapabilities" | "initialized">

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
}

export interface SubagentActivitySnapshot extends SubagentActivityMeta {
  readonly sessionID: string
  readonly status: "running" | "completed" | "error" | "interrupted"
  readonly output: string
}

export interface OpenCodeSubagentWaitOptions {
  /** Aborts ONLY on explicit user/parent cancellation (Esc / bridge close). */
  readonly signal?: AbortSignal
  /** Aborts when the HTTP MCP transport disconnects. Detaches waiter without interrupting child. */
  readonly detachSignal?: AbortSignal
  /** Safe per-call transport wait slice in ms. Yields status="running" without interrupting child. */
  readonly waitSliceMs?: number
  /** Invoked with a promise that resolves when a detached/sliced foreground child finishes. */
  readonly onDetachedPending?: (pending: Promise<void>) => void
}

export interface OpenCodeSubagentCallResult {
  readonly sessionID?: string
  readonly status: "completed" | "running" | "error"
  readonly output: string
  readonly activity?: SubagentActivityMeta
}

export interface OpenCodeSubagentWaitInput {
  readonly parentSessionID: string
  readonly sessionIDs: readonly string[]
  readonly mode?: "any" | "all"
  readonly waitMs: number
  readonly cancel?: boolean
}

export interface OpenCodeSubagentWaitResult {
  readonly status: "completed" | "running" | "error"
  readonly children: readonly SubagentActivitySnapshot[]
}

export interface OpenCodeSubagentPort {
  readonly listAgents: (sessionID: string) => Promise<readonly OpenCodeSubagentAgentInfo[]>
  readonly executeSubagent: (
    input: OpenCodeSubagentCallInput,
    signal: AbortSignal,
    options?: OpenCodeSubagentWaitOptions,
  ) => Promise<OpenCodeSubagentCallResult>
  readonly waitSubagents?: (
    input: OpenCodeSubagentWaitInput,
    options?: OpenCodeSubagentWaitOptions,
  ) => Promise<OpenCodeSubagentWaitResult>
}

export interface SessionMcpBridge {
  readonly url: string
  readonly port: number
  readonly token: string
  readonly mcpServerEntry: McpServerEntry
  readonly hasActiveForegroundCalls?: () => boolean
  // ADR-15A: abort every in-flight MCP call without closing the loopback
  // server, so `Esc` unblocks a foreground wait and the next turn reuses it.
  readonly cancelInFlight?: (reason?: Error) => void
  readonly close: () => Promise<void>
}

export type CanonicalHarnessSession = HarnessSession<
  Partial<CanonicalSessionClientCapabilities>,
  ObservedSessionClient<
    { readonly mcpServers?: readonly McpServerEntry[]; readonly systemPrompt?: string; readonly meta?: AcpJsonObject },
    LoadSessionResult,
    Omit<PromptOutcome, "stopReason"> & { readonly rawStopReason?: string }
  > & {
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
  readonly fsTakeoverEvidence?: EngineFsTakeoverEvidence | (() => EngineFsTakeoverEvidence | undefined)
  // Only a matching serving artifact and unrestricted intent can skip the mode assertion.
  readonly harnessPolicyEvidence?: HarnessOwnedPolicyEvidence
  readonly assertPermission?: (input: NativeFsAssertInput) => Promise<void>
  readonly workspaceGuard?: WorkspaceGuard
  readonly permissionBridge?: NativePermissionBridge
  readonly granularDenyStore?: GranularDenyStore
  readonly listHostMcpServers?: () => Promise<readonly string[] | undefined>
  readonly formBridge?: HostFormBridge
  readonly bridgeJournal?: (entry: Record<string, unknown>) => void
  readonly onSelection?: (receipt: NativeSelectionReceipt) => void
  readonly bridge?: boolean | "same-provider" | "same-provider-auto"
  readonly subagentPort?: OpenCodeSubagentPort
  readonly detachedChildWatcher?: DetachedSubagentWatcherFactory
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
  preemptTurn?(childSessionID: string, options?: { readonly emitCancelFinish?: boolean }): Promise<void>
  observeAuthEpoch?(authEpoch: number): Promise<void> | void
  refreshEnvironment?(): Promise<void>
  onAuthEpochAdvance?(listener: (harnessId: string, authEpoch: number) => void | Promise<void>): () => void
  ownsChild(childSessionID: string): boolean
  hasActiveForegroundSubagents?(childSessionID: string): boolean
  forgetSession?(childSessionID: string): Promise<void> | void
  isIdle(): boolean
  hasRetirementHold?(): boolean
  retire(): Promise<void>
  dropPermissionReplies(): void
  cancelWork?(): Promise<void>
}
