import type { AvailableCommand, LoadSessionResult, PromptOutcome, SessionUpdate, UpdateMeta } from "../../acp"
import { type ForeignSessionCatalog, catalogEvidenceKey, extractOptionCatalogMetadata, findCatalogFacet } from "../../acp-session-core"
import { currentSettingsView, isOwnedTrajectoryBinding } from "../../core/native-binding"
import type { ForeignCurrentClaim, ContinuationDriftVerdict } from "../../continuation-provenance"
import { resolveCrossOsEnv, type ArtifactIdentity } from "../../cross-os-platform"
import type { ConfigWriteContext } from "../../core/harness-session"
import type { SessionBridge } from "../../core/session-bridge"
import type { BridgePending } from "../bridge/request"
import type { NativeLiveTurn } from "../native-fs"
import {
  createForeignSubagentReplayRegistry,
  type ForeignSubagentReplayRegistry,
} from "../foreign-subagent-replay"
import type { ForeignSubagentTracker } from "../native-subagent-children"
import { createPendingSwitchReconcile, createSwitchSupport } from "../native-switch"
import { createGranularDenyKvStore, type GranularDenyStore } from "../granular-deny-kv"
import { foreignPermissionFloor, type NativePermissionRule } from "../../core/permission-policy"
import type { ToolBridge, ToolProjection } from "../../core/tool-bridge"
import type { V1SessionInput } from "../../harnesses/v1-session"
import type {
  CanonicalNewSessionResponse,
  CanonicalResumeSessionResponse,
  CanonicalTurnSettlement,
} from "../../protocol/canonical"
import type {
  CanonicalHarnessSession,
  NativeRetryClock,
  NativeDelegationDriverOptions,
  NativeDelegationEvents,
  OwnedTrajectoryBinding,
  SessionBinding,
  SessionMcpBridge,
} from "../provider-types"
import { writeEvidenceRow } from "./catalog-evidence"
import type { ModeProvenance } from "./catalog-state"
import { buildEngineEvents } from "./engine-events"
import { createWorkspaceEnginePool, type WorkspaceEnginePool } from "./engine-pool"
import { evictForeignBinding } from "./foreign-subagents"
import { journal } from "./journal"
import { settleIdle } from "./lifecycle"
import type { NativeAskSettlement, NativeOutcomeDetail } from "./permission-outcomes"
import { createPermissionRouter, type PermissionRouter } from "./permission-router"
import { createSessionOwnershipRegistry, type SessionOwnershipRegistry } from "./session-ownership"

export type RuntimeSessionBridge = SessionBridge<
  V1SessionInput,
  CanonicalNewSessionResponse & { readonly observation?: LoadSessionResult },
  CanonicalResumeSessionResponse & { readonly observation?: LoadSessionResult },
  CanonicalTurnSettlement & { readonly observation?: Omit<PromptOutcome, "stopReason"> & { readonly rawStopReason?: string } },
  ConfigWriteContext
>

export type TurnCallbackSource = "permission" | "fs-read" | "fs-write"

export type FsGateReply = {
  readonly reply: "once" | "always" | "reject"
  readonly source: "user" | "policy" | "lifecycle"
}

export class ProviderRuntime {
  readonly options: NativeDelegationDriverOptions
  private _attached = new Set<string>()
  readonly enginePool: WorkspaceEnginePool
  knownAuthEpoch = 0
  readonly admissionAccountIds = new Map<string, string | undefined>()
  readonly authEpochListeners = new Set<(harnessId: string, authEpoch: number) => void | Promise<void>>()
  readonly sinks = new Map<string, (update: SessionUpdate, meta: UpdateMeta, projection?: ToolProjection) => void>()
  readonly turnAcceptance = new Map<string, (source: TurnCallbackSource) => void>()
  readonly inFlight = new Map<string, ChildTurnClaim>()
  readonly activeForeignTurns = new Map<string, NativeLiveTurn>()
  readonly settlingTurns = new Map<string, Promise<void>>()
  readonly foreignReplayChannels: ForeignSubagentReplayRegistry
  activeTurnSeq = 0
  fsAskSeq = 0
  readonly fsCapable: boolean
  readonly foreignToChild = new Map<string, string>()
  readonly toolBridges = new Map<string, ToolBridge>()
  readonly mcpBridges = new Map<string, SessionMcpBridge>()
  readonly subagentsByForeign = new Map<string, ForeignSubagentTracker>()
  // A recorded `undefined` is an EXPLICIT default-CLI binding, distinct
  // from an absent entry (no recorded binding): readers must use
  // `has()` before falling back to the ambient engine account.
  readonly sessionAccountIds = new Map<string, string | undefined>()
  readonly subagentSessionToParent = new Map<string, { readonly parentForeignSessionId: string; readonly agentId: string }>()
  readonly subagentDeltas = new Map<string, { copilot: string; acp: string }>()
  readonly toolCallHints = new Map<string, Map<string, { readonly toolName?: string; readonly mcpServer?: string; readonly mcpTool?: string }>>()
  readonly releasingSubagents = new Set<Promise<void>>()
  readonly admittedKeys = new Map<string, string>()
  readonly bridgeNonceOwner = new Map<string, string>()
  readonly bridgeEmittedTurn = new Map<string, number>()
  readonly bridgePendings = new Map<string, BridgePending>()
  readonly settledTurns = new Map<string, OwnedTrajectoryBinding>()
  readonly sessionCatalogs = new Map<string, ForeignSessionCatalog>()
  readonly modelDefaultEfforts = new Map<string, Map<string, string | undefined>>()
  readonly foreignCurrents = new Map<string, ForeignCurrentClaim>()
  readonly refusedForeign = new Map<string, Extract<ContinuationDriftVerdict, { readonly kind: "refused" }>>()
  readonly unconfirmedForeign = new Map<string, Extract<ContinuationDriftVerdict, { readonly kind: "unconfirmed" }>>()
  readonly servingWitnesses = new Map<string, { readonly model?: string; readonly thinking?: string; readonly observedAt: string }>()
  readonly modeProvenance = new Map<string, ModeProvenance>()
  modeObservationSeq = 0
  readonly evidenceHarness: string
  readonly evidenceKey: string
  evidenceQueue: Promise<void> = Promise.resolve()
  readonly pendingByRequest = new Map<string, {
    readonly foreignSessionID: string
    readonly childSessionID: string
    readonly turnId: string
    readonly toolCall: string
    readonly identity: string
    readonly isSubagent?: boolean
    readonly waiters: Array<(settled: NativeAskSettlement) => void>
    readonly gateWaiters: Map<string, (verdict: { readonly reply: "once" | "always" | "reject"; readonly source: "user" | "policy" }) => void>
  }>()
  readonly pendingByGate = new Map<string, string>()
  readonly fsGateWaiters = new Map<string, { readonly sessionID: string; readonly resolve: (verdict: FsGateReply) => void }>()
  readonly settledAsks = new Map<string, { readonly foreignSessionID: string; readonly turnId: string; readonly toolCall: string; readonly reply: "once" | "always" | "reject"; readonly detail?: NativeOutcomeDetail; readonly identity: string }>()
  readonly hostDecidedToolCalls = new Map<string, Set<string>>()
  readonly journaledReachability = new Map<string, Set<string>>()
  readonly crossOsEnv = resolveCrossOsEnv()
  readonly noteCollectors = new Map<string, (detail: NativeOutcomeDetail) => void>()
  readonly notedAsks = new Set<string>()
  readonly activeStreams = new Set<() => Promise<void>>()
  readonly admissionPreempters = new Map<string, () => Promise<void>>()
  readonly deletedSessions = new Set<string>()
  readonly publishedContextLimits = new Map<string, number>()
  readonly foreignCommands = new Map<string, readonly AvailableCommand[]>()
  readonly compactionWaiters = new Map<string, CompactionWaiter>()
  readonly compactionLocks = new Map<string, Promise<void>>()
  readonly steeringChildren = new Set<string>()
  readonly steerQueues = new Map<string, Promise<void>>()
  readonly activeReplayStreams = new Set<() => Promise<void>>()
  readonly journalSinkFailures = new Set<string>()
  readonly activeSelectionReceipts = new Set<string>()
  readonly reconcilePendingSwitch: ReturnType<typeof createPendingSwitchReconcile>
  readonly preservedCanonicalSwitches = new Set<string>()
  readonly bindingWrites = new Map<string, Promise<void>>()
  retiring = false
  closeStarted = false
  closePromise: Promise<void> | undefined
  readonly clock: NativeRetryClock
  readonly permissionFloor: ReturnType<typeof foreignPermissionFloor>
  readonly granularDenies: GranularDenyStore
  readonly enforcedScopes = new Map<string, readonly NativePermissionRule[]>()
  readonly actingAgents = new Map<string, string>()
  readonly delegateModel: string
  readonly presentedErrors = new WeakSet<Error>()
  readonly switchSupport: ReturnType<typeof createSwitchSupport>
  readonly permissionRouter: PermissionRouter
  readonly events: NativeDelegationEvents
  readonly ownershipRegistry: SessionOwnershipRegistry
  readonly activeOwnershipTurns = new Map<string, { readonly childSessionID: string; readonly turnId: string; readonly signal?: AbortSignal }>()
  readonly turnFrontierIds = new Map<string, ReadonlySet<string>>()
  readonly syncedInPlaceBarriers = new Map<string, Set<string>>()
  readonly unregisterOwnershipEviction: () => void

  constructor(
    options: NativeDelegationDriverOptions,
    overrides?: { readonly ownershipRegistry?: SessionOwnershipRegistry },
  ) {
    this.options = options
    this.enginePool = createWorkspaceEnginePool(options.cwd, this._attached)
    this.ownershipRegistry = overrides?.ownershipRegistry ?? createSessionOwnershipRegistry()
    this.foreignReplayChannels = createForeignSubagentReplayRegistry({
      ...(options.foreignReplayUnattachedTimeoutMs === undefined
        ? {}
        : { unattachedTimeoutMs: options.foreignReplayUnattachedTimeoutMs }),
      onUnattachedTimeout: (childSessionID, foreignSessionID, toolCallId) => {
        journal(this, {
          event: "foreign-subagent-replay-unattached-timeout",
          session: childSessionID,
          foreignSession: foreignSessionID,
          toolCallId,
        })
      },
      onIdleChange: () => {
        settleIdle(this)
      },
    })
    this.fsCapable = this.options.permissionBridge !== undefined || this.options.assertPermission !== undefined
    this.evidenceHarness = this.options.profile.id
    this.evidenceKey = catalogEvidenceKey(this.evidenceHarness)
    this.reconcilePendingSwitch = createPendingSwitchReconcile({
      profile: options.profile,
      journal: (entry) => journal(this, entry),
      removeRow: (key) => options.storage.remove(key),
      claimForeignBinding: (foreignSessionID, childSessionID) => this.foreignToChild.set(foreignSessionID, childSessionID),
      evictForeignBinding: (foreignSessionID, childSessionID) => evictForeignBinding(this, foreignSessionID, childSessionID),
    })
    this.clock = this.options.retryClock ?? {
      now: () => performance.now(),
      wait: async (ms, signal) => {
        for (let remaining = ms; remaining > 0;) {
          const chunk = Math.min(remaining, 2_147_483_647)
          await new Promise<void>((resolve, reject) => {
            signal.throwIfAborted()
            const abort = (): void => { clearTimeout(timer); reject(signal.reason) }
            const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve() }, chunk)
            signal.addEventListener("abort", abort, { once: true })
          })
          remaining -= chunk
        }
      },
    }
    this.permissionFloor = foreignPermissionFloor(this.options.cwd)
    this.granularDenies =
      this.options.granularDenyStore ??
      createGranularDenyKvStore(this.options.storage, { platform: this.crossOsEnv.platform })
    this.delegateModel = this.options.profile.sentinelModel
    this.switchSupport = createSwitchSupport({
      profile: options.profile,
      cwd: options.cwd,
      evidenceKey: this.evidenceKey,
      storage: options.storage,
      journal: (entry) => journal(this, entry),
      live: () => ({
        running: this.session !== undefined,
        acpBinaryProvenance: this.session?.provenance,
        boundAuthEpoch: this.boundAuthEpoch,
        knownAuthEpoch: this.knownAuthEpoch,
      }),
      sessionCatalogs: this.sessionCatalogs,
      writeEvidenceRow: (row) => writeEvidenceRow(this, row),
      evidenceQueue: () => this.evidenceQueue,
    })
    this.permissionRouter = createPermissionRouter(this)
    this.events = buildEngineEvents(this)
    this.unregisterOwnershipEviction = this.ownershipRegistry.registerEvictionListener(
      options.profile.id,
      (sessionID) => {
        if (this.closeStarted) return
        const replay = this.foreignReplayChannels.get(sessionID)
        if (
          this.inFlight.has(sessionID) ||
          this.settlingTurns.has(sessionID) ||
          (replay !== undefined && !replay.isDisposed()) ||
          [...this.activeForeignTurns.values()].some((turn) => turn.nativeSessionID === sessionID)
        ) {
          return
        }
        for (const [foreignID, childID] of [...this.foreignToChild.entries()]) {
          if (childID === sessionID) {
            void evictForeignBinding(this, foreignID, sessionID)
          }
        }
        this.admittedKeys.delete(sessionID)
        this.actingAgents.delete(sessionID)
        this.settledTurns.delete(sessionID)
        this.steeringChildren.delete(sessionID)
        this.foreignReplayChannels.unregister(sessionID)
      },
    )
  }

  get session(): CanonicalHarnessSession | undefined { return this.enginePool.currentSession() }
  set session(value: CanonicalHarnessSession | undefined) { this.enginePool.setCurrentSession(value) }
  get sessionStarting(): Promise<CanonicalHarnessSession> | undefined { return this.enginePool.currentStarting() }
  set sessionStarting(value: Promise<CanonicalHarnessSession> | undefined) { this.enginePool.setCurrentStarting(value) }
  get sessionBridge(): RuntimeSessionBridge | undefined { return this.enginePool.currentBridge() }
  set sessionBridge(value: RuntimeSessionBridge | undefined) { this.enginePool.setCurrentBridge(value) }
  get sessionPinnedArtifact(): ArtifactIdentity | undefined { return this.enginePool.currentPinnedArtifact() }
  set sessionPinnedArtifact(value: ArtifactIdentity | undefined) { this.enginePool.setCurrentPinnedArtifact(value) }
  get boundAccountId(): string | undefined { return this.enginePool.currentBoundAccountId() }
  set boundAccountId(value: string | undefined) { this.enginePool.setCurrentBoundAccountId(value) }
  get boundAuthEpoch(): number { return this.enginePool.currentBoundAuthEpoch() }
  set boundAuthEpoch(value: number) { this.enginePool.setCurrentBoundAuthEpoch(value) }
  get pendingAuthRecycle(): boolean { return this.enginePool.currentPendingAuthRecycle() }
  set pendingAuthRecycle(value: boolean) { this.enginePool.setCurrentPendingAuthRecycle(value) }
  get attached(): Set<string> { return this._attached }
  set attached(value: Set<string>) {
    this._attached = value
    this.enginePool.replaceSharedAttached(value)
  }
}

type ChildTurnClaim =
  | { readonly phase: "admission"; readonly digest: string; readonly signal: AbortSignal; readonly turnId?: string }
  | { readonly phase: "executing"; readonly digest: string; readonly signal: AbortSignal; readonly turnId?: string }
  | { readonly phase: "compaction"; readonly signal: AbortSignal; readonly turnId?: string }

export interface CompactionWaiter {
  readonly startedAt: number
  onSummaryChunk(update: SessionUpdate): void
  onCompactionUpdate(update: SessionUpdate): void
  onUsageUpdate(update: SessionUpdate, meta: UpdateMeta): void
  onMessageChunk?(update: SessionUpdate, meta: UpdateMeta): void
}

const driverRuntimes = new WeakMap<object, ProviderRuntime>()

export const registerDriverRuntime = (driver: object, runtime: ProviderRuntime): void => {
  driverRuntimes.set(driver, runtime)
}

export const runtimeForDriver = (driver: object): ProviderRuntime | undefined => driverRuntimes.get(driver)

export const recordModelDefaultEffort = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  modelID: string,
  effort: string | undefined,
): void => {
  if (effort === undefined || modelID === "") return
  let byModel = runtime.modelDefaultEfforts.get(foreignSessionID)
  if (byModel === undefined) {
    byModel = new Map()
    runtime.modelDefaultEfforts.set(foreignSessionID, byModel)
  }
  byModel.set(modelID, effort)
}

export const resolveCatalogDefaultEffort = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  effectiveModel: string | undefined,
  bound: SessionBinding | undefined,
  requestedVariant?: string,
): string | undefined => {
  if (effectiveModel === undefined || effectiveModel === runtime.options.profile.sentinelModel) {
    return undefined
  }
  const catalog = runtime.sessionCatalogs.get(foreignSessionID)
  const modelOption = findCatalogFacet(catalog?.rawConfigOptions, "model")
  const modelCatalog = modelOption === undefined ? undefined : extractOptionCatalogMetadata(modelOption)
  const rowDefault = modelCatalog?.rows.find((row) => row.key === effectiveModel)?.defaultEffort
  if (rowDefault !== undefined) return rowDefault

  const recordedDefault = runtime.modelDefaultEfforts.get(foreignSessionID)?.get(effectiveModel)
  if (recordedDefault !== undefined) return recordedDefault

  const owned = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  if (owned?.creationCatalog?.model === effectiveModel && owned.creationCatalog.thinking !== undefined) {
    return owned.creationCatalog.thinking
  }
  if (
    owned?.creationCatalog?.thinking !== undefined &&
    (catalog?.thinking !== undefined
      ? catalog.thinking.values.includes(owned.creationCatalog.thinking)
      : catalog === undefined || catalog.model?.currentValue !== effectiveModel)
  ) {
    return owned.creationCatalog.thinking
  }
  const hasAppliedThinkingOverride =
    owned !== undefined && currentSettingsView(owned).creationApplied?.thinking !== undefined
  if (requestedVariant === undefined && !hasAppliedThinkingOverride) {
    return catalog?.thinking?.currentValue
  }
  return undefined
}
