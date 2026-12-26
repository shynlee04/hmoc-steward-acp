import type { Plugin } from "@opencode/plugin"
import { parseDurableSeq, type InterruptSequenceDecision } from "../core/interrupt-sequencer"
import { asPlainRecord } from "../protocol/plain-record"
import type { HostFormBridge } from "../opencode/form-bridge"
import { boundedJournalMessage } from "../opencode/harness-auth-state"
import { dispatchHostPermissionEvent, type HostPermissionBridge } from "../opencode/host-permission"
import type { NativeIntegrationBridge } from "../opencode/native-integration-bridge"
import type { SessionOwnershipRegistry } from "../opencode/provider-adapter"
import type { ProviderDispatchCell } from "./dispatch-cell"
import { clearInboxSteerSession, handleInboxSteerEvent, type InboxSteerState } from "./inbox-steering"
import { safeReadSession, type ChildSteerPromptTarget } from "./native-registration"
import {
  type createStewardExecutionTracker,
  executionSequenceKindOf,
  isReplayedHostEvent,
  ownProp,
  providerIDOfRow,
} from "./steward-execution-tracker"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

export interface MountedEventHandlerDeps {
  readonly sessionApi: Pick<PluginContext["session"], "get">
  readonly stewardProviders: ReadonlySet<string>
  readonly ownershipRegistry: SessionOwnershipRegistry
  readonly executionTracker: ReturnType<typeof createStewardExecutionTracker>
  readonly inboxSteerState: InboxSteerState
  readonly dispatchCells: ReadonlySet<ProviderDispatchCell>
  readonly promptTargets: readonly ChildSteerPromptTarget[]
  readonly selectionEventObservers: ReadonlyArray<(event: unknown) => void>
  readonly forkParents: Map<string, string>
  readonly permissionBridge: Pick<HostPermissionBridge, "observeAsked" | "observeReplied" | "reconcile">
  readonly activeIntegrationBridge: Pick<NativeIntegrationBridge, "handleEvent">
  readonly formBridge?: Pick<HostFormBridge, "observeEvent">
  readonly bridgeJournal?: (entry: Record<string, unknown>) => void
}

const parentIDOfRow = (row: Readonly<Record<string, unknown>> | undefined): string | undefined => {
  const raw = row === undefined ? undefined : ownProp(row, "parentID")
  return typeof raw === "string" && raw.length > 0 ? raw : undefined
}

const isSessionRowIdleOrDeleted = (row: Readonly<Record<string, unknown>>): boolean => {
  const time = asPlainRecord(ownProp(row, "time"))
  if (time === undefined) return false
  const deleted = ownProp(time, "deleted")
  if (typeof deleted === "number") return true
  const busy = ownProp(time, "busy")
  const idle = ownProp(time, "idle")
  if (typeof idle === "number" && typeof busy === "number") return idle >= busy
  if (typeof idle === "number" && busy === undefined) return true
  return false
}

export const createMountedEventHandler = (deps: MountedEventHandlerDeps) => {
  const {
    sessionApi,
    stewardProviders,
    ownershipRegistry,
    executionTracker,
    inboxSteerState,
    dispatchCells,
    promptTargets,
    selectionEventObservers,
    forkParents,
    permissionBridge,
    activeIntegrationBridge,
    formBridge,
    bridgeJournal,
  } = deps

  const hasActiveStewardOwnership = (sessionID: string): boolean => {
    const s = ownershipRegistry.activeStateOf(sessionID)
    return s !== undefined && (s.activeTurn !== undefined || s.foregroundSubagents.size > 0 || s.foreignExecuted.size > 0)
  }

  const evictIfNativeUnowned = (sessionID: string, row: Readonly<Record<string, unknown>> | undefined): void => {
    if (hasActiveStewardOwnership(sessionID)) return
    const providerID = providerIDOfRow(row)
    if (providerID !== undefined && !stewardProviders.has(providerID)) {
      ownershipRegistry.evictOtherDrivers(sessionID, { kind: "native", providerID })
    }
  }

  const reconcileCarriedOverExecutions = async (): Promise<void> => {
    const carried = executionTracker.runningSessionIDs()
    for (const sessionID of carried) {
      const hasLiveCellTurn = [...dispatchCells].some((cell) =>
        cell.owners().some((owner) => owner.inFlightClaim(sessionID) !== undefined),
      )
      if (hasActiveStewardOwnership(sessionID) || hasLiveCellTurn) continue
      const row = await safeReadSession(sessionApi, sessionID)
      if (row === undefined) {
        executionTracker.clearRunning(sessionID)
        continue
      }
      const providerID = providerIDOfRow(row)
      if (providerID !== undefined && !stewardProviders.has(providerID)) {
        executionTracker.clearRunning(sessionID)
        evictIfNativeUnowned(sessionID, row)
        continue
      }
      if (isSessionRowIdleOrDeleted(row)) {
        executionTracker.clearRunning(sessionID)
      }
    }
  }

  const handleEvent = async (rawEvent: unknown): Promise<void> => {
    const event = asPlainRecord(rawEvent)
    if (event === undefined) return
    const rawType = ownProp(event, "type")
    const eventType = typeof rawType === "string" ? rawType : undefined
    if (eventType === undefined) return
    const isReplayed = isReplayedHostEvent(event)
    const parsedSeq = parseDurableSeq(event)
    // S4 ingress gate: drop invalid, replayed, and non-increasing events
    // before any observer, tracker mutation, await, wake, cancel, epoch, or permission action.
    if (isReplayed || parsedSeq.kind === "invalid") return
    const eventData = asPlainRecord(ownProp(event, "data"))
    const rawSessionID = eventData === undefined ? undefined : ownProp(eventData, "sessionID")
    const eventSessionID = typeof rawSessionID === "string" && rawSessionID.length > 0 ? rawSessionID : undefined
    const execSeqKind = executionSequenceKindOf(eventType)
    let seqDecision: Extract<InterruptSequenceDecision, { readonly kind: "accept" }> | undefined
    if (execSeqKind !== undefined && eventSessionID !== undefined) {
      const evaluated = executionTracker.evaluateEventSequence(eventSessionID, execSeqKind, parsedSeq, false)
      if (evaluated.kind === "drop") return
      seqDecision = evaluated
    } else if (
      eventType.startsWith("session.inbox.") &&
      eventSessionID !== undefined &&
      parsedSeq.kind === "valid" &&
      parsedSeq.seq <= (inboxSteerState.inboxSequences.get(eventSessionID) ?? -1)
    ) {
      return
    }
    for (const observe of selectionEventObservers) observe(rawEvent)
    if (formBridge?.observeEvent?.(rawEvent) === true) return
    if (await activeIntegrationBridge.handleEvent(rawEvent).catch((error: unknown) => {
      bridgeJournal?.({ event: "integration-event-failed", message: boundedJournalMessage(error) })
      return false
    })) return
    if (
      dispatchHostPermissionEvent({ type: eventType, data: ownProp(event, "data") }, {
        onAsked: (asked) => {
          permissionBridge.observeAsked?.(asked)
          for (const cell of dispatchCells) cell.deliverAsked(asked)
        },
        onReplied: (replied) => {
          permissionBridge.observeReplied?.(replied)
          for (const cell of dispatchCells) cell.deliverReply(replied)
        },
      })
    ) return
    if (eventType === "session.forked") {
      if (eventSessionID !== undefined) forkParents.delete(eventSessionID)
      return
    }
    if (eventType === "session.deleted") {
      if (eventSessionID === undefined) return
      executionTracker.onSessionDeleted(eventSessionID)
      clearInboxSteerSession(inboxSteerState, eventSessionID)
      forkParents.delete(eventSessionID)
      ownershipRegistry.forgetSession(eventSessionID)
      void permissionBridge.reconcile?.([eventSessionID]).catch((error: unknown) =>
        bridgeJournal?.({ event: "session-permission-cleanup-failed", session: eventSessionID, message: boundedJournalMessage(error) }),
      )
      for (const cell of dispatchCells) {
        void Promise.resolve(cell.forgetSession?.(eventSessionID)).catch((error: unknown) =>
          bridgeJournal?.({ event: "session-forget-failed", session: eventSessionID, message: boundedJournalMessage(error) }),
        )
      }
      return
    }
    if (eventType === "session.model.selected" || eventType === "session.step.started") {
      if (eventSessionID !== undefined) {
        const verdict = eventType === "session.step.started"
          ? executionTracker.onStepStarted(eventSessionID, providerIDOfRow(eventData), false)
          : executionTracker.onModelSelected(eventSessionID, providerIDOfRow(eventData), false)
        if (verdict === "native") evictIfNativeUnowned(eventSessionID, eventData)
      }
      return
    }
    if (
      handleInboxSteerEvent(
        rawEvent,
        promptTargets,
        inboxSteerState,
        (sessionID, error) => bridgeJournal?.({ event: "inbox-steer-error", session: sessionID, detail: error instanceof Error ? error.message : String(error) }),
        ownershipRegistry,
        {
          isSessionRunning: executionTracker.isRunning,
          onPreAdmissionSteer: executionTracker.recordPreAdmissionSteer,
          onInboxSettled: executionTracker.clearPreAdmissionSteer,
        },
      )
    ) return
    if (!eventType.startsWith("session.execution.") || eventSessionID === undefined) return
    if (eventType === "session.execution.started") {
      const syncOwned =
        hasActiveStewardOwnership(eventSessionID) ||
        [...dispatchCells].some((cell) => cell.driverFor(eventSessionID)?.ownsChild(eventSessionID) === true)
      const startToken = executionTracker.applyExecutionStarted(eventSessionID, syncOwned)
      const execRow = await safeReadSession(sessionApi, eventSessionID)
      let reconciled = false
      try {
        evictIfNativeUnowned(eventSessionID, execRow)
        reconciled = executionTracker.reconcileExecutionStartedRow(
          eventSessionID,
          startToken,
          execRow,
          hasActiveStewardOwnership(eventSessionID),
        )
      } finally {
        executionTracker.clearPendingStart(eventSessionID, startToken)
      }
      if (!reconciled) return
      const parentID = parentIDOfRow(execRow)
      if (
        parentID !== undefined &&
        !eventSessionID.startsWith("ses_fsub") &&
        (hasActiveStewardOwnership(parentID) || executionTracker.isRunning(parentID))
      ) {
        const execMeta = execRow === undefined ? undefined : asPlainRecord(ownProp(execRow, "metadata"))
        const isBackground =
          (eventData !== undefined && ownProp(eventData, "background") === true) ||
          (execMeta !== undefined && ownProp(execMeta, "background") === true) ||
          ownershipRegistry.isBackgroundSubagent(eventSessionID)
        if (!isBackground) ownershipRegistry.setForegroundSubagent(parentID, eventSessionID, true)
      }
      return
    }
    if (
      eventType !== "session.execution.succeeded" &&
      eventType !== "session.execution.failed" &&
      eventType !== "session.execution.interrupted" &&
      eventType !== "session.execution.cancelled" &&
      eventType !== "session.execution.deleted"
    ) {
      return
    }
    executionTracker.applyExecutionTerminal(eventSessionID)
    for (const cell of dispatchCells) {
      const hasParkedFlight = cell.owners().some((owner) => owner.hasActiveParkedFlight?.(eventSessionID) === true)
      if (seqDecision?.authorizeDurableInterrupt === true || hasParkedFlight) {
        void cell.interruptSession(eventSessionID, seqDecision?.seq).catch((error: unknown) =>
          bridgeJournal?.({ event: "session-interrupt-failed", session: eventSessionID, message: boundedJournalMessage(error) }),
        )
      }
    }
    for (const fgChild of [...(ownershipRegistry.activeStateOf(eventSessionID)?.foregroundSubagents ?? [])]) {
      ownershipRegistry.setForegroundSubagent(eventSessionID, fgChild, false)
    }
    const execRow = await safeReadSession(sessionApi, eventSessionID)
    evictIfNativeUnowned(eventSessionID, execRow)
    const parentID = parentIDOfRow(execRow)
    ownershipRegistry.clearBackgroundSubagent(eventSessionID)
    if (parentID !== undefined) ownershipRegistry.setForegroundSubagent(parentID, eventSessionID, false)
    for (const cell of dispatchCells) cell.deliverTerminal(parentID, eventSessionID)
  }

  return {
    handleEvent,
    reconcileCarriedOverExecutions,
    hasActiveStewardOwnership,
    evictIfNativeUnowned,
  }
}
