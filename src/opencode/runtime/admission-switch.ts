import { splitCompositeSelection } from "../../core/model-ref"
import { currentSettingsView, isForeignObservedChildBinding, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { assertNever, type NativeSessionParentage } from "../../core/permission-policy"
import { planTrajectoryTransition, type TrajectoryTransitionDecision } from "../../core/trajectory-transition-planner"
import type { readConsumedStamp } from "../native-inputs"
import type { NativeSelectionStamp } from "../selection-provenance"
import { buildLiveCatalogSnapshot, type SwitchVerdict } from "../native-switch"
import type { SessionBinding } from "../provider-types"
import { isForeignSessionTainted } from "./admission-abort"
import { latestBarrierInHistory } from "./admission-inputs"
import { PENDING_SWITCH_PREFIX, readSessionBindingDocument, switchedOutKeyFor } from "./binding-format"
import { isRefusedPreSendPendingSwitch, pendingSwitchVerifiable } from "./binding-recovery"
import { persistBinding } from "./binding-storage"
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
    readonly formatError: (preserveKey: string, detail: string, replacedHarness: string) => string
  },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: Error }> => {
  const { childSessionID, candidate, signal, reason, rejectCorrupt, formatError } = input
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
    // A row already preserved at this exact trajectory key is immutable history.
    const existing = await interruptible(runtime.options.storage.get(preserveKey), signal)
    if (existing === undefined) {
      await interruptible(runtime.options.storage.set(preserveKey, candidate.record), signal)
      wrote = true
    }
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
}) => {
  const { call, childSessionID, signal, release, key, selectionStamp } = input
  let { bound } = input
  const requestedModel = headerValue(call.headers, NATIVE_DELEGATION_MODEL_HEADER)
  // NBR-06 (decision 115) + session continuity: an idle bound trajectory
  // rebinds as a FRESH foreign session when the requested identity differs
  // — a foreign-harness record is a switch (never a refusal and never a
  // reconcile of the other harness's trajectory), a differing explicit
  // model selection is a model switch. The bound trajectory is never
  // mutated in place; the seed is the stamp's verified transcript plus
  // every prior consumed id, delivered exactly once. A same-binding
  // admission keeps the delta planner.
  // The switch signal is the wire ref (`x-steward-model-id`) — the
  // explicitSelection CLAIM carries a public continuation's supplied
  // selection for zero-write mediation only, never a switch (the tool
  // forwards the child's own ref on that seam).
  const wireModel = requestedModel !== undefined && requestedModel !== runtime.delegateModel ? requestedModel : undefined
  // F2 recovery: reconcile a leftover switch candidate before the
  // verdict reads `bound` — the seam's paused outcomes release the
  // admission claim here, its resolved bound is the canonical row.
  const pendingSwitchKey = `${PENDING_SWITCH_PREFIX}${childSessionID}`
  const priorForeignSessionID = bound?.foreignSessionID
  // Continuity: when the canonical row names ANOTHER harness this admission
  // is a switch. A pending candidate is resumed only when THIS driver minted
  // it against the current canonical row — an interrupted switch this
  // driver can still verify. A candidate from the previous harness, or one
  // whose predecessor names a trajectory no longer canonical, is preserved
  // untouched and journaled: switching away and back must not wedge on it.
  const harnessSwitch = bound !== undefined && bound.harness !== runtime.options.profile.id
  const pendingCandidate = harnessSwitch
    ? readSessionBindingDocument(await interruptible(runtime.options.storage.get(pendingSwitchKey), signal))
    : undefined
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
      formatError: (pendingPreserveKey, detail, replacedHarness) =>
        `native delegation: harness switch ${replacedHarness} -> ${runtime.options.profile.id} cannot preserve ${pendingPreserveKey} — refused before any foreign effects (${detail})`,
    })
    if (!preserved.ok) {
      release()
      return { kind: "stopped" as const, result: { stream: errorStream(preserved.error) } }
    }
  }
  const pendingReconcile: { kind: "resolved"; bound: SessionBinding | undefined } | { kind: "paused"; error: Error } =
    harnessSwitch && !resumablePending
      ? { kind: "resolved", bound }
      : await runtime.reconcilePendingSwitch({
          childSessionID,
          pendingSwitchKey,
          canonicalKey: key,
          bound,
          readCandidate: async () => readSessionBindingDocument(await interruptible(runtime.options.storage.get(pendingSwitchKey), signal)),
          persistCanonical: (key, binding) => persistBinding(runtime, key, binding),
        })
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
    const occupant = readSessionBindingDocument(await interruptible(runtime.options.storage.get(pendingSwitchKey), signal))
    if (isRefusedPreSendPendingSwitch(occupant)) {
      await interruptible(runtime.options.storage.remove(pendingSwitchKey).catch(() => {}), signal)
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
