import { splitCompositeSelection } from "../../core/model-ref"
import { currentSettingsView, isForeignObservedChildBinding, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { assertNever, type NativeSessionParentage } from "../../core/permission-policy"
import { planTrajectoryTransition, type TrajectoryTransitionDecision } from "../../core/trajectory-transition-planner"
import { TurnAuthorityRevokedError } from "../../core/turn-authority"
import type { readConsumedStamp } from "../native-inputs"
import type { NativeSelectionStamp } from "../selection-provenance"
import { buildLiveCatalogSnapshot, type SwitchVerdict } from "../native-switch"
import type { SessionBinding } from "../provider-types"
import { isForeignSessionTainted } from "./admission-abort"
import type { TurnAuthorityHandle } from "./admission-authority"
import { latestBarrierInHistory } from "./admission-inputs"
import { PENDING_SWITCH_PREFIX, readSessionBindingDocument, switchedOutKeyFor } from "./binding-format"
import { isRefusedPreSendPendingSwitch, pendingSwitchVerifiable, settlementObserved } from "./binding-recovery"
import {
  persistBinding,
  preserveBindingCopy,
  promotePendingSwitchBinding,
  readBindingKey,
  removeBindingKey,
  StorageDurabilityUncertainError,
} from "./binding-storage"
import { promoteBridgeLedger, retireBridgeLedger } from "./bridge-turn"
import { journal } from "./journal"
import { interruptible, errorStream } from "./language-stream"
import { closeSessionMcpBridge, promoteSessionMcpBridge } from "./mcp-bridge-session"
import { headerValue, NATIVE_DELEGATION_MODEL_HEADER } from "./request-markers"
import { mapHas } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"

export type TrajectorySwitchCause =
  | "harness"
  | "account-switch"
  | "model"
  | "compaction"
  | "mode"
  | "role-tightened"
  | "tainted-session"

export const preservePendingSwitchOccupant = async (
  runtime: ProviderRuntime,
  input: {
    readonly childSessionID: string
    readonly candidate: ReturnType<typeof readSessionBindingDocument>
    readonly signal: AbortSignal
    readonly reason: "foreign-harness-switch" | "foreign-leftover-overwrite"
    readonly rejectCorrupt?: boolean
    readonly authority?: TurnAuthorityHandle
    readonly formatError: (preserveKey: string, detail: string, replacedHarness: string) => string
  },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: Error }> => {
  const { childSessionID, candidate, signal, reason, rejectCorrupt, authority, formatError } = input
  if (candidate.kind === "absent") return { ok: true }
  if (candidate.kind === "corrupt") {
    if (rejectCorrupt === true) {
      return {
        ok: false,
        error: new Error(
          `native delegation: switch mint for ${childSessionID} cannot read the pending row it would replace — refused before any foreign effects`,
        ),
      }
    }
    journal(runtime, {
      event: "pending-switch-preserved",
      session: childSessionID,
      reason,
      harness: "corrupt",
    })
    return { ok: true }
  }
  const preserveKey = switchedOutKeyFor(
    childSessionID,
    `pending-${candidate.binding.harness}`,
    candidate.binding.foreignSessionID,
  )
  let wrote = false
  try {
    const copied = await interruptible(
      preserveBindingCopy(runtime, {
        sourceKey: `${PENDING_SWITCH_PREFIX}${childSessionID}`,
        preserveKey,
        fallbackRecord: candidate.record,
        ...(authority === undefined ? {} : { checkAuthority: authority.owns, turnKey: authority.key }),
      }),
      signal,
    )
    wrote = copied.wrote
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    journal(runtime, {
      event: "switch",
      outcome: "preserve-refused",
      session: childSessionID,
      replacedHarness: candidate.binding.harness,
      harness: runtime.options.profile.id,
      key: preserveKey,
    })
    return { ok: false, error: new Error(formatError(preserveKey, detail, candidate.binding.harness)) }
  }
  if (wrote) {
    journal(runtime, {
      event: "pending-switch-preserved",
      session: childSessionID,
      reason,
      harness: candidate.binding.harness,
    })
  }
  return { ok: true }
}

export const planTrajectorySwitch = async (runtime: ProviderRuntime, input: {
  readonly call: LanguageModelV3CallOptions
  readonly childSessionID: string
  readonly bound: SessionBinding | undefined
  readonly signal: AbortSignal
  readonly release: () => void
  readonly key: string
  readonly selectionStamp?: NativeSelectionStamp
  readonly parentage?: Exclude<NativeSessionParentage, { kind: "unknown" }>
  readonly stampRead?: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly foreignResume?: boolean
  readonly activeAuthAccountId?: string
  readonly authority?: TurnAuthorityHandle
}) => {
  const { call, childSessionID, signal, release, key, selectionStamp, authority } = input
  let { bound } = input
  const requestedModel = headerValue(call.headers, NATIVE_DELEGATION_MODEL_HEADER)
  const wireModel = requestedModel !== undefined && requestedModel !== runtime.delegateModel ? requestedModel : undefined
  const pendingSwitchKey = `${PENDING_SWITCH_PREFIX}${childSessionID}`
  const priorForeignSessionID = bound?.foreignSessionID
  const harnessSwitch = bound !== undefined && bound.harness !== runtime.options.profile.id
  let pendingCandidate: ReturnType<typeof readSessionBindingDocument> | undefined
  if (harnessSwitch) {
    try {
      pendingCandidate = readSessionBindingDocument(await interruptible(readBindingKey(runtime, pendingSwitchKey), signal))
    } catch (error) {
      if (error instanceof StorageDurabilityUncertainError) {
        release()
        return { kind: "stopped" as const, result: { stream: errorStream(error) } }
      }
      throw error
    }
  }
  const resumablePending =
    harnessSwitch &&
    pendingCandidate !== undefined &&
    pendingCandidate.kind === "ok" &&
    pendingSwitchVerifiable(pendingCandidate.binding, bound, runtime.options.profile.id)
  if (harnessSwitch && !resumablePending && pendingCandidate !== undefined && pendingCandidate.kind !== "absent") {
    const preserved = await preservePendingSwitchOccupant(runtime, {
      childSessionID,
      candidate: pendingCandidate,
      signal,
      reason: "foreign-harness-switch",
      ...(authority === undefined ? {} : { authority }),
      formatError: (pendingPreserveKey, detail, replacedHarness) =>
        `native delegation: harness switch ${replacedHarness} -> ${runtime.options.profile.id} cannot preserve ${pendingPreserveKey} — refused before any foreign effects (${detail})`,
    })
    if (!preserved.ok) {
      release()
      return { kind: "stopped" as const, result: { stream: errorStream(preserved.error) } }
    }
  }
  let pendingReconcile: { kind: "resolved"; bound: SessionBinding | undefined } | { kind: "paused"; error: Error }
  try {
    pendingReconcile =
      harnessSwitch && !resumablePending
        ? { kind: "resolved", bound }
        : await runtime.reconcilePendingSwitch({
            childSessionID,
            pendingSwitchKey,
            canonicalKey: key,
            bound,
            readCandidate: async () => readSessionBindingDocument(await interruptible(readBindingKey(runtime, pendingSwitchKey), signal)),
            persistCanonical: (targetKey, binding) =>
              isOwnedTrajectoryBinding(binding)
                ? promotePendingSwitchBinding(runtime, {
                    canonicalKey: targetKey,
                    pendingSwitchKey,
                    candidate: binding,
                    ...(binding.switchPredecessor === undefined ? {} : { expectedPredecessor: binding.switchPredecessor }),
                    ...(authority === undefined ? {} : { checkAuthority: authority.owns, turnKey: authority.key }),
                  })
                : persistBinding(runtime, targetKey, binding, authority?.guard(pendingSwitchKey)),
            removeRow: async (targetKey) => {
              try {
                await removeBindingKey(runtime, targetKey, authority?.guard(pendingSwitchKey))
              } catch (error) {
                if (error instanceof TurnAuthorityRevokedError || error instanceof StorageDurabilityUncertainError) throw error
              }
            },
            settlementObserved: (candidate) => isOwnedTrajectoryBinding(candidate) && settlementObserved(candidate),
          })
  } catch (error) {
    if (error instanceof StorageDurabilityUncertainError) {
      release()
      return { kind: "stopped" as const, result: { stream: errorStream(error) } }
    }
    throw error
  }
  if (pendingReconcile.kind === "paused") {
    release()
    return { kind: "stopped" as const, result: { stream: errorStream(pendingReconcile.error) } }
  }
  bound = pendingReconcile.bound
  // A resolved pending switch either promoted its candidate or discarded
  // it. The pending key's in-flight ledger follows the row it resolved
  // to — migrated when the candidate's foreign session won, buried when
  // the candidate was discarded. An ordinary stream finds nothing under
  // the pending key and both paths are no-ops.
  if (bound !== undefined && bound.foreignSessionID !== priorForeignSessionID) {
    promoteBridgeLedger(runtime, pendingSwitchKey, key)
    await promoteSessionMcpBridge(runtime, pendingSwitchKey, childSessionID)
  } else {
    retireBridgeLedger(runtime, pendingSwitchKey)
    await closeSessionMcpBridge(runtime, pendingSwitchKey)
  }
  const ownedBound = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const accountSwitch =
    ownedBound !== undefined &&
    ownedBound.harness === runtime.options.profile.id &&
    (ownedBound.accountId ?? "default") !== (input.activeAuthAccountId ?? "default")
  const taintedSession =
    ownedBound !== undefined &&
    ownedBound.harness === runtime.options.profile.id &&
    isForeignSessionTainted(runtime, childSessionID, ownedBound.foreignSessionID)
  const stickyPausedOrRefused =
    !accountSwitch &&
    !taintedSession &&
    bound !== undefined &&
    bound.harness === runtime.options.profile.id &&
    (mapHas(runtime.refusedForeign, bound.foreignSessionID, ownedBound?.accountId, ownedBound !== undefined) ||
      mapHas(runtime.unconfirmedForeign, bound.foreignSessionID, ownedBound?.accountId, ownedBound !== undefined))
  let switchVerdict: SwitchVerdict = ownedBound === undefined || stickyPausedOrRefused || accountSwitch || taintedSession
    ? { kind: "none" }
    : await runtime.switchSupport.resolveSwitchVerdict({
      bound: currentSettingsView(ownedBound),
      wireModel,
      observed: runtime.sessionCatalogs.getFor(ownedBound.accountId, ownedBound.foreignSessionID),
      explicitOrigin: selectionStamp?.origin === "explicit-model",
    })
  // F3: an unverifiable switch target pauses BEFORE any foreign effect —
  // a bare alias against no catalog can never spawn a fresh trajectory
  // on a guess; the bound trajectory stays exactly as it was.
  if (switchVerdict.kind === "unverifiable") {
    release()
    journal(runtime, { event: "paused", reason: "unverifiable-switch-target", session: childSessionID, model: wireModel ?? null })
    return { kind: "stopped" as const, result: {
      stream: errorStream(
        new Error(`native delegation: model selection ${wireModel ?? "?"} cannot be verified against the bound trajectory's catalog or frozen provenance — paused with no foreign effects`),
      ),
    } }
  }
  const hostBarrierID = input.stampRead === undefined ? undefined : latestBarrierInHistory(input.stampRead.stamp.history)
  const targetModeAgent =
    input.stampRead?.stamp.role.agent ??
    ownedBound?.currentModeAgent ??
    (ownedBound?.scopePolicy?.posture === "resolved" ? ownedBound.scopePolicy.agent : undefined) ??
    "build"
  let switchCause: TrajectorySwitchCause | undefined =
    switchVerdict.kind === "switch" ? switchVerdict.cause : undefined
  let inPlace: Extract<SwitchVerdict, { readonly kind: "in-place" }> | undefined
  let deferEffortCheck = false
  let transitionDecision: TrajectoryTransitionDecision | undefined

  if (
    taintedSession &&
    !accountSwitch &&
    bound !== undefined &&
    bound.harness === runtime.options.profile.id
  ) {
    switchCause = "tainted-session"
    switchVerdict = { kind: "switch", cause: "model" }
  } else if (
    bound !== undefined &&
    !isForeignObservedChildBinding(bound) &&
    input.foreignResume !== true &&
    !stickyPausedOrRefused &&
    switchVerdict.kind !== "refused"
  ) {
    const view = currentSettingsView(bound)
    const currentWireModel = view.creationApplied?.model ?? bound.creationCatalog?.model ?? ""
    const currentEffort =
      view.currentApplied?.thinkingCleared === true
        ? undefined
        : (view.creationApplied?.thinking ?? bound.creationCatalog?.thinking)
    const currentTransportRef =
      bound.currentTransportRef ??
      (currentWireModel === "" ? (bound.creationTransportRef ?? "") : (currentEffort !== undefined ? `${currentWireModel}#${currentEffort}` : currentWireModel))
    const currentModeAgent =
      bound.currentModeAgent ??
      (bound.scopePolicy?.posture === "resolved" ? bound.scopePolicy.agent : undefined) ??
      "build"
    const syncedBarrierID =
      hostBarrierID !== undefined && runtime.syncedInPlaceBarriers.getFor(bound.accountId, bound.foreignSessionID)?.has(hostBarrierID)
        ? hostBarrierID
        : bound.lastSyncedBarrierID
    const isQuotaForwarded =
      bound.quotaFailover !== undefined &&
      wireModel !== undefined &&
      wireModel === bound.creationTransportRef &&
      selectionStamp?.origin !== "explicit-model"
    let targetWireModel = currentWireModel
    let targetEffort = currentEffort
    let targetTransportRef = currentTransportRef
    if (wireModel !== undefined && !isQuotaForwarded && (switchVerdict.kind !== "none" || accountSwitch)) {
      if (switchVerdict.kind === "in-place") {
        targetWireModel = switchVerdict.resolvedModel ?? currentWireModel
        if (switchVerdict.resolvedEffort !== undefined) {
          targetEffort = switchVerdict.resolvedEffort
        } else if (switchVerdict.resolvedModel !== undefined) {
          // Bare model switch: carriedEffort is best-effort carry (handled by writeInPlaceSettings
          // and cleared cleanly on effort-less targets), NOT an explicit requested effort.
          targetEffort = undefined
        }
        targetTransportRef =
          targetWireModel !== ""
            ? (targetEffort !== undefined ? `${targetWireModel}#${targetEffort}` : targetWireModel)
            : wireModel
      } else {
        const parsed = splitCompositeSelection(wireModel)
        targetWireModel = parsed.id
        targetEffort = parsed.variant
        targetTransportRef = wireModel
      }
    }
    const observed = runtime.sessionCatalogs.getFor(bound.accountId, bound.foreignSessionID)
    transitionDecision = planTrajectoryTransition({
      parentage: input.parentage?.kind === "root" ? "root" : "child",
      attachment: runtime.isForeignAttached(bound.accountId, bound.foreignSessionID, true) ? "warm" : "cold",
      bound: {
        harness: bound.harness,
        foreignSessionID: bound.foreignSessionID,
        creationTransportRef: bound.creationTransportRef ?? "",
        currentTransportRef,
        currentModeAgent,
        currentWireModel,
        ...(currentEffort === undefined ? {} : { currentEffort }),
        ...(syncedBarrierID === undefined ? {} : { lastSyncedBarrierID: syncedBarrierID }),
        ...(ownedBound?.accountId === undefined ? {} : { accountId: ownedBound.accountId }),
      },
      requested: {
        harness: runtime.options.profile.id,
        targetTransportRef,
        targetWireModel,
        ...(targetEffort === undefined ? {} : { targetEffort }),
        targetModeAgent,
        selectionOrigin:
          selectionStamp?.origin === "explicit-model"
            ? "explicit"
            : selectionStamp?.origin === "inherited-parent-model" || selectionStamp?.origin === "named-agent-model"
              ? "inherited"
              : "unknown",
        ...(hostBarrierID === undefined ? {} : { hostBarrierID }),
        roleTransition: "same",
        hasForeignRoleCoverage: true,
        ...(input.activeAuthAccountId === undefined ? {} : { accountId: input.activeAuthAccountId }),
      },
      ...(observed === undefined
        ? {}
        : {
            liveCatalog: buildLiveCatalogSnapshot({
              profile: runtime.options.profile,
              observed,
              ...(bound.baselineModeId === undefined ? {} : { baselineModeId: bound.baselineModeId }),
            }),
          }),
    })
    switch (transitionDecision.kind) {
      case "rotate-fresh": {
        switchCause =
          bound.harness !== runtime.options.profile.id
            ? "harness"
            : transitionDecision.cause === "account-switch"
              ? "account-switch"
              : transitionDecision.cause === "compaction"
                ? "compaction"
                : transitionDecision.cause === "mode-switch"
                  ? "mode"
                  : transitionDecision.cause === "role-tightened"
                    ? "role-tightened"
                    : "model"
        if (switchVerdict.kind !== "switch") {
          const resolvedModel =
            switchVerdict.kind === "in-place"
              ? switchVerdict.resolvedModel
              : accountSwitch && wireModel === undefined
                ? undefined
                : targetWireModel !== "" ? targetWireModel : undefined
          switchVerdict = {
            kind: "switch",
            cause: switchCause === "harness" ? "harness" : "model",
            ...(resolvedModel === undefined ? {} : { resolvedModel }),
          }
        }
        break
      }
      case "switch-in-place": {
        switchCause = undefined
        deferEffortCheck = transitionDecision.deferEffortCheck
        if (transitionDecision.writeModel !== undefined || transitionDecision.writeEffort !== undefined) {
          inPlace = {
            kind: "in-place",
            ...(transitionDecision.writeModel === undefined ? {} : { resolvedModel: transitionDecision.writeModel }),
            ...(transitionDecision.writeEffort === undefined ? {} : { resolvedEffort: transitionDecision.writeEffort }),
            ...(switchVerdict.kind === "in-place" && switchVerdict.carriedEffort !== undefined
              ? { carriedEffort: switchVerdict.carriedEffort }
              : {}),
            ...(switchVerdict.kind === "in-place" && switchVerdict.outcome !== undefined
              ? { outcome: switchVerdict.outcome }
              : {}),
          }
        }
        break
      }
      case "refuse": {
        release()
        journal(runtime, {
          event: "paused",
          reason: transitionDecision.reason,
          session: childSessionID,
          foreignSession: bound.foreignSessionID,
          model: wireModel ?? null,
          message: transitionDecision.message,
        })
        return {
          kind: "stopped" as const,
          result: { stream: errorStream(new Error(transitionDecision.message)) },
        }
      }
      case "stay-warm":
      case "attach-cold":
        switchCause = undefined
        break
      default:
        assertNever(transitionDecision)
    }
  }
  // ND-54: an advertised same-Harness model/effort difference applies in
  // place on the bound session — never while a `pending-switch/`
  // candidate is unresolved, where no in-place write may run.
  if (inPlace !== undefined) {
    let occupant: ReturnType<typeof readSessionBindingDocument>
    try {
      occupant = readSessionBindingDocument(await interruptible(readBindingKey(runtime, pendingSwitchKey), signal))
    } catch (error) {
      if (error instanceof StorageDurabilityUncertainError) {
        release()
        return { kind: "stopped" as const, result: { stream: errorStream(error) } }
      }
      throw error
    }
    if (isRefusedPreSendPendingSwitch(occupant)) {
      await interruptible(removeBindingKey(runtime, pendingSwitchKey, authority?.guard(pendingSwitchKey)).catch(() => {}), signal)
    } else if (occupant.kind !== "absent") {
      release()
      journal(runtime, {
        event: "in-place-write",
        childSession: childSessionID,
        foreignSession: bound?.foreignSessionID ?? null,
        requested: wireModel ?? null,
        outcome: "blocked",
        reason: "unresolved-pending-switch",
      })
      return { kind: "stopped" as const, result: {
        stream: errorStream(
          new Error(
            `native delegation: model selection ${wireModel ?? "?"} for bound child ${childSessionID} cannot apply in place — a pending switch candidate is unresolved`,
          ),
        ),
      } }
    }
  }
  return {
    kind: "ready" as const,
    requestedModel,
    bound,
    wireModel,
    pendingSwitchKey,
    switchVerdict,
    switchCause,
    inPlace,
    deferEffortCheck,
    hostBarrierID,
    targetModeAgent,
    transitionDecision,
  }
}
