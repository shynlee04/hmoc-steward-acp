import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import type { AvailableCommand, LoadSessionResult, PromptOutcome, SessionUpdate, UpdateMeta } from "../../acp"
import { type ForeignSessionCatalog, catalogEvidenceKey } from "../../acp-session-core"
import { currentSettingsView, isOwnedTrajectoryBinding } from "../../core/native-binding"
import type { ForeignCurrentClaim, ContinuationDriftVerdict } from "../../continuation-provenance"
import { resolveCrossOsEnv, type ArtifactIdentity, type CrossOsEnv } from "../../cross-os-platform"
import type { ConfigWriteContext } from "../../core/harness-session"
import type { SessionBridge } from "../../core/session-bridge"
import type { BridgePending } from "../bridge/request"
import type { NativeLiveTurn } from "../native-live-turn"
import {
  createForeignSubagentReplayRegistry,
  type ForeignSubagentReplayRegistry,
} from "../foreign-subagent-replay"
import type { ForeignSubagentTracker } from "../native-subagent-children"
import { createPendingSwitchReconcile, createSwitchSupport } from "../native-switch"
import { createGranularDenyKvStore, type GranularDenyStore } from "../granular-deny-kv"
import { foreignPermissionFloor, type NativePermissionRule } from "../../core/permission-policy"
import { ALL_PROTECTED_ANCHORS } from "../../harnesses/registry"
import type { ToolBridge, ToolProjection } from "../../core/tool-bridge"
import type { V1SessionInput } from "../../harnesses/v1-session"
import type {
  CanonicalNewSessionResponse,
  CanonicalResumeSessionResponse,
  CanonicalTurnSettlement,
} from "../../protocol/canonical"
import type {
  BridgeHttpCallRecord,
  CanonicalHarnessSession,
  ChildRouteLifetime,
  HostMcpServersRead,
  NativeRetryClock,
  NativeDelegationDriverOptions,
  NativeDelegationEvents,
  OwnedTrajectoryBinding,
  SessionBinding,
  SessionMcpBridge,
} from "../provider-types"
import type { OwnerScope } from "../tool-owner"
import { writeEvidenceRow } from "./catalog-evidence"
import type { ModeProvenance } from "./catalog-state"
import { buildEngineEvents } from "./engine-events"
import { createWorkspaceEnginePool, type EnginePoolSlot, type WorkspaceEnginePool } from "./engine-pool"
import { evictForeignBinding } from "./foreign-subagents"
import { journal } from "./journal"
import { settleIdle } from "./lifecycle"
import { createParkedFlightRegistry, type ParkedFlightRegistry } from "./parked-flight"
import type { NativeAskSettlement, NativeOutcomeDetail } from "./permission-outcomes"
import { createPermissionRouter, type PermissionRouter } from "./permission-router"
import { AccountPartitionedMap, accountKeyOf, mapGet, mapSet } from "./runtime-account-maps"
import { createSessionOwnershipRegistry, type SessionOwnershipRegistry } from "./session-ownership"

export type RuntimeSessionBridge = SessionBridge<
  V1SessionInput,
  CanonicalNewSessionResponse & { readonly observation?: LoadSessionResult },
  CanonicalResumeSessionResponse & { readonly observation?: LoadSessionResult },
  CanonicalTurnSettlement & { readonly observation?: Omit<PromptOutcome, "stopReason"> & { readonly rawStopReason?: string } },
  ConfigWriteContext
>

export type TurnCallbackSource = "permission"

export class ProviderRuntime {
  readonly options: NativeDelegationDriverOptions
  private _attached = new Set<string>()
  readonly enginePool: WorkspaceEnginePool
  knownAuthEpoch = 0
  environmentEpoch = 0
  readonly admissionAccountIds = new Map<string, string | undefined>()
  readonly authEpochListeners = new Set<(harnessId: string, authEpoch: number) => void | Promise<void>>()
  readonly sinks = new AccountPartitionedMap<(update: SessionUpdate, meta: UpdateMeta, projection?: ToolProjection) => void>()
  readonly turnAcceptance = new AccountPartitionedMap<(source: TurnCallbackSource) => void>()
  readonly inFlight = new Map<string, ChildTurnClaim>()
  readonly activeForeignTurns = new AccountPartitionedMap<NativeLiveTurn>()
  readonly settlingTurns = new Map<string, Promise<void>>()
  readonly foreignReplayChannels: ForeignSubagentReplayRegistry
  activeTurnSeq = 0
  readonly foreignToChild = new AccountPartitionedMap<string>()
  readonly childAccountIds = new Map<string, string | undefined>()
  readonly toolBridges = new AccountPartitionedMap<ToolBridge>()
  readonly mcpBridges = new Map<string, SessionMcpBridge>()
  readonly bridgeExposesSubagent = new WeakMap<SessionMcpBridge, boolean>()
  cachedHostMcpState: HostMcpServersRead | undefined = undefined
  hostMcpStateSeq = 0
  committedHostMcpStateSeq = 0
  readonly bridgeListToolsListeners = new WeakMap<SessionMcpBridge, Set<() => void>>()
  readonly bridgeHttpCallRecords = new WeakMap<SessionMcpBridge, BridgeHttpCallRecord[]>()
  readonly subagentsByForeign = new AccountPartitionedMap<ForeignSubagentTracker>()
  // A recorded `undefined` is an EXPLICIT default-CLI binding, distinct
  // from an absent entry (no recorded binding): readers must use
  // `has()` / `hasFor()` before falling back to the ambient engine account.
  readonly sessionAccountIds = new AccountPartitionedMap<string | undefined>()
  readonly subagentSessionToParent = new AccountPartitionedMap<{
    readonly parentForeignSessionId: string
    readonly agentId: string
    readonly launchId?: string
  }>()
  readonly subagentDeltas = new AccountPartitionedMap<{ sessionEvent: string; acp: string }>()
  readonly toolCallHints = new AccountPartitionedMap<Map<string, { readonly toolName?: string; readonly mcpServer?: string; readonly mcpTool?: string; readonly conflicted?: boolean }>>()
  readonly releasingSubagents = new Set<Promise<void>>()
  readonly admittedKeys = new Map<string, string>()
  readonly bridgeNonceOwner = new Map<string, string>()
  readonly bridgeEmittedTurn = new Map<string, number>()
  readonly bridgePendings = new Map<string, BridgePending>()
  readonly settledTurns = new Map<string, OwnedTrajectoryBinding>()
  readonly sessionCatalogs = new AccountPartitionedMap<ForeignSessionCatalog>()
  readonly modelDefaultEfforts = new AccountPartitionedMap<Map<string, string | undefined>>()
  readonly foreignCurrents = new AccountPartitionedMap<ForeignCurrentClaim>()
  readonly refusedForeign = new AccountPartitionedMap<Extract<ContinuationDriftVerdict, { readonly kind: "refused" }>>()
  readonly unconfirmedForeign = new AccountPartitionedMap<Extract<ContinuationDriftVerdict, { readonly kind: "unconfirmed" }>>()
  readonly servingWitnesses = new AccountPartitionedMap<{ readonly model?: string; readonly thinking?: string; readonly observedAt: string }>()
  readonly modeProvenance = new AccountPartitionedMap<ModeProvenance>()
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
    readonly accountId?: string
    readonly scoped?: boolean
    readonly isSubagent?: boolean
    readonly turnGeneration?: number
    readonly routeLifetime?: ChildRouteLifetime
    readonly ownerScope?: OwnerScope
    readonly waiters: Array<(settled: NativeAskSettlement) => void>
    readonly gateWaiters: Map<string, (verdict: { readonly reply: "once" | "always" | "reject"; readonly source: "user" | "policy" }) => void>
  }>()
  readonly pendingByGate = new Map<string, string>()
  readonly settledAsks = new AccountPartitionedMap<{ readonly foreignSessionID: string; readonly turnId: string; readonly toolCall: string; readonly reply: "once" | "always" | "reject"; readonly detail?: NativeOutcomeDetail; readonly identity: string }>()
  readonly hostDecidedToolCalls = new Map<string, Set<string>>()
  readonly journaledReachability = new Map<string, Set<string>>()
  readonly crossOsEnv: CrossOsEnv
  readonly noteCollectors = new AccountPartitionedMap<(detail: NativeOutcomeDetail) => void>()
  readonly notedAsks = new Set<string>()
  readonly activeStreams = new Set<() => Promise<void>>()
  readonly admissionPreempters = new Map<
    string,
    (options?: { readonly emitCancelFinish?: boolean; readonly forceTimeoutError?: Error }) => Promise<void>
  >()
  readonly activeTurnTimeouters = new Map<string, (error: Error, deadlineMs: number) => Promise<void>>()
  readonly steerTimeoutAmbiguous = new Map<
    string,
    {
      readonly foreignSessionID: string
      readonly slot: EnginePoolSlot
      readonly session: CanonicalHarnessSession | undefined
    }
  >()
  readonly deletedSessions = new Set<string>()
  readonly publishedContextLimits = new AccountPartitionedMap<number>()
  readonly foreignCommands = new AccountPartitionedMap<readonly AvailableCommand[]>()
  readonly compactionWaiters = new AccountPartitionedMap<CompactionWaiter>()
  readonly compactionLocks = new AccountPartitionedMap<Promise<void>>()
  readonly steeringChildren = new Set<string>()
  readonly steerQueues = new Map<string, Promise<void>>()
  readonly activeReplayStreams = new Set<() => Promise<void>>()
  readonly journalSinkFailures = new Set<string>()
  readonly activeSelectionReceipts = new Set<string>()
  readonly reconcilePendingSwitch: ReturnType<typeof createPendingSwitchReconcile>
  readonly preservedCanonicalSwitches = new Set<string>()
  retiring = false
  closeStarted = false
  closePromise: Promise<void> | undefined
  readonly clock: NativeRetryClock
  readonly permissionFloor: ReturnType<typeof foreignPermissionFloor>
  readonly granularDenies: GranularDenyStore
  readonly enforcedScopes = new AccountPartitionedMap<readonly NativePermissionRule[]>()
  readonly actingAgents = new Map<string, string>()
  readonly delegateModel: string
  readonly presentedErrors = new WeakSet<Error>()
  readonly switchSupport: ReturnType<typeof createSwitchSupport>
  readonly permissionRouter: PermissionRouter
  readonly events: NativeDelegationEvents
  readonly ownershipRegistry: SessionOwnershipRegistry
  readonly activeOwnershipTurns = new AccountPartitionedMap<{ readonly childSessionID: string; readonly turnId: string; readonly generation?: number; readonly signal?: AbortSignal }>()
  readonly turnFrontierIds = new AccountPartitionedMap<ReadonlySet<string>>()
  readonly syncedInPlaceBarriers = new AccountPartitionedMap<Set<string>>()
  readonly activeAdmissionCalls = new Map<string, LanguageModelV3CallOptions>()
  readonly parkedFlights: ParkedFlightRegistry
  readonly unregisterOwnershipEviction: () => void
  unregisterBackgroundClear: () => void = () => {}

  constructor(
    options: NativeDelegationDriverOptions,
    overrides?: { readonly ownershipRegistry?: SessionOwnershipRegistry },
  ) {
    this.options = options
    this.crossOsEnv = options.crossOsEnv ?? resolveCrossOsEnv()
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
        this.notifyIdle()
      },
    })
    this.evidenceHarness = this.options.profile.id
    this.evidenceKey = catalogEvidenceKey(this.evidenceHarness)
    this.reconcilePendingSwitch = createPendingSwitchReconcile({
      profile: options.profile,
      journal: (entry) => journal(this, entry),
      claimForeignBinding: (foreignSessionID, childSessionID, accountId) => {
        this.foreignToChild.setFor(accountId, foreignSessionID, childSessionID)
        this.childAccountIds.set(childSessionID, accountId)
      },
      evictForeignBinding: (foreignSessionID, childSessionID, accountId) => evictForeignBinding(this, foreignSessionID, childSessionID, accountId),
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
    this.permissionFloor = foreignPermissionFloor(this.options.cwd, this.crossOsEnv.platform, ALL_PROTECTED_ANCHORS)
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
      live: (accountId) => {
        if (accountId === undefined) {
          return {
            running: this.session !== undefined,
            acpBinaryProvenance: this.session?.provenance,
            boundAuthEpoch: this.boundAuthEpoch,
            knownAuthEpoch: this.knownAuthEpoch,
            boundAccountId: this.boundAccountId,
          }
        }
        const slot = this.enginePool.peekSlot(accountId)
        return {
          running: slot?.session !== undefined,
          acpBinaryProvenance: slot?.session?.provenance,
          boundAuthEpoch: slot?.boundAuthEpoch ?? this.knownAuthEpoch,
          knownAuthEpoch: this.knownAuthEpoch,
          boundAccountId: slot?.accountId ?? accountId,
        }
      },
      sessionCatalogs: this.sessionCatalogs,
      sessionCatalogFor: (foreignSessionID, accountId) => this.sessionCatalogs.getFor(accountId, foreignSessionID),
      writeEvidenceRow: (row) => writeEvidenceRow(this, row),
      evidenceQueue: () => this.evidenceQueue,
    })
    this.permissionRouter = createPermissionRouter(this)
    this.parkedFlights = createParkedFlightRegistry({
      ...(options.parkedFlightTiming === undefined ? {} : { timing: options.parkedFlightTiming }),
      onLongWaitWarning: (info) => {
        journal(this, {
          event: "parked-flight-long-wait",
          childSession: info.identity.childSessionID,
          hostSessionId: info.identity.hostSessionId,
          normalizedAccountId: info.identity.normalizedAccountId,
          authorityGen: info.authorityGen,
          parkedMs: info.parkedMs,
          toolNames: info.calls.map((call) => call.toolName),
          callIds: info.calls.map((call) => call.callId),
        })
      },
      onClientDisconnect: (info) => {
        journal(this, {
          event: "parked-flight-client-disconnected",
          childSession: info.identity.childSessionID,
          hostSessionId: info.identity.hostSessionId,
          normalizedAccountId: info.identity.normalizedAccountId,
          authorityGen: info.authorityGen,
          callId: info.callId,
          toolName: info.toolName,
        })
      },
    })
    this.events = buildEngineEvents(this)
    this.unregisterOwnershipEviction = this.ownershipRegistry.registerEvictionListener(
      options.profile.id,
      (sessionID) => {
        if (this.closeStarted) return
        const replay = this.foreignReplayChannels.get(sessionID)
        if (
          this.inFlight.has(sessionID) ||
          this.settlingTurns.has(sessionID) ||
          this.parkedFlights.isActiveFor(sessionID) ||
          (replay !== undefined && !replay.isDisposed()) ||
          [...this.activeForeignTurns.values()].some((turn) => turn.nativeSessionID === sessionID)
        ) {
          return
        }
        for (const [accountKey, foreignID, childID] of this.foreignToChild.scopedEntries()) {
          if (childID === sessionID) {
            void evictForeignBinding(this, foreignID, sessionID, accountKey)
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

  notifyIdle(): void {
    settleIdle(this)
  }

  isForeignAttached(accountId: string | undefined, foreignSessionID: string, scoped = accountId !== undefined): boolean {
    const hasSlotAttachment = this.enginePool.allSlots().some((slot) => slot.attached.has(foreignSessionID))
    if (hasSlotAttachment) {
      return scoped
        ? this.enginePool.slotForForeign(foreignSessionID, accountKeyOf(accountId)) !== undefined
        : this.enginePool.slotForForeign(foreignSessionID) !== undefined
    }
    return this._attached.has(foreignSessionID)
  }
}

type ChildTurnClaim =
  | {
      readonly phase: "admission"
      readonly digest: string
      readonly signal: AbortSignal
      readonly turnId?: string
      readonly generation?: number
      readonly attemptId?: string
      readonly inputIds?: ReadonlySet<string>
    }
  | {
      readonly phase: "executing"
      readonly digest: string
      readonly signal: AbortSignal
      readonly turnId?: string
      readonly generation?: number
      readonly attemptId?: string
      readonly inputIds?: ReadonlySet<string>
    }
  | { readonly phase: "compaction"; readonly signal: AbortSignal; readonly turnId?: string; readonly generation?: number }

export interface CompactionWaiter {
  readonly startedAt: number
  onSummaryChunk(update: SessionUpdate): void
  onCompactionUpdate(update: SessionUpdate): void
  onUsageUpdate(update: SessionUpdate, meta: UpdateMeta): void
  onMessageChunk?(update: SessionUpdate, meta: UpdateMeta): void
  onToolUpdate?(update: SessionUpdate, meta: UpdateMeta): void
}

declare global {
  var __hmocStewardDriverRuntimesV1: WeakMap<object, ProviderRuntime> | undefined
}

const driverRuntimes = (globalThis.__hmocStewardDriverRuntimesV1 ??= new WeakMap())

export const registerDriverRuntime = (driver: object, runtime: ProviderRuntime): void => {
  driverRuntimes.set(driver, runtime)
}

export const runtimeForDriver = (driver: object): ProviderRuntime | undefined => driverRuntimes.get(driver)

export const recordModelDefaultEffort = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  modelID: string,
  effort: string | undefined,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  if (effort === undefined || modelID === "") return
  let byModel = mapGet(runtime.modelDefaultEfforts, foreignSessionID, accountId, scoped)
  if (byModel === undefined) {
    byModel = new Map()
    mapSet(runtime.modelDefaultEfforts, foreignSessionID, byModel, accountId, scoped)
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
  const owned = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const scoped = owned !== undefined
  const accountId = owned?.accountId
  const catalog = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)

  const recordedDefault = mapGet(runtime.modelDefaultEfforts, foreignSessionID, accountId, scoped)?.get(effectiveModel)
  if (recordedDefault !== undefined) return recordedDefault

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
