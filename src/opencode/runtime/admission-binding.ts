import { isForeignObservedChildBinding, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { settingsRefusalMessage } from "../../continuation-provenance"
import { isDeliverableKind, readConsumedStamp } from "../native-inputs"
import type { NativeSessionParentage } from "../../core/permission-policy"
import type { OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import { isForeignSessionTainted } from "./admission-abort"
import { bindingKeyFor, readSessionBindingDocument, BINDING_PREFIX } from "./binding-format"
import { settlementObserved, reconcileAmbiguous, reconcilePauseMessage } from "./binding-recovery"
import { evictForeignBinding } from "./foreign-subagents"
import { admitForeignExecutedChild, attachForeignReplayStream } from "./foreign-subagent-continuation"
import { admitPermissionScope } from "./admission-policy"
import { verifyServingEngineCoverage } from "./engine-policy"
import type { RetryInvocation } from "./engine-retry"
import { journal } from "./journal"
import { interruptible, stoppedError } from "./language-stream"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

export const recoverBinding = async (runtime: ProviderRuntime, input: {
  readonly childSessionID: string
  readonly signal: AbortSignal
  readonly release: () => void
  readonly retry: RetryInvocation
  readonly rawStamp: unknown
  // Resolved before recovery (ADR-018C): a bound row recorded under a
  // different positively resolved active account rotates fresh instead of
  // pausing on the old trajectory's interrupted state. Absent (missing or
  // corrupt auth evidence) never counts as a switch — pauses hold.
  readonly activeAuthAccountId?: string
}) => {
  const { childSessionID, signal, release, retry, rawStamp, activeAuthAccountId } = input
  // NBR-02 (decision 114): one parentage read per admission, before any
  // binding read or foreign effect — a durable bound row proves foreign
  // ownership, never parentage. `child` admits to the child-only
  // `bindings/` keyspace (ADR-008); `root` admits to `root-bindings/`;
  // `unknown` (absent or failed read) fails closed.
  const parentage: NativeSessionParentage =
    runtime.options.sessionParentage === undefined
      ? { kind: "unknown", reason: "no session-parentage read is wired" }
      : await interruptible(
        runtime.options
          .sessionParentage(childSessionID)
          .catch(
            (error: unknown): NativeSessionParentage => ({
              kind: "unknown",
              reason: `session read failed: ${error instanceof Error ? error.message : String(error)}`,
            }),
          ),
        signal,
      )
  if (parentage.kind === "unknown") {
    release()
    journal(runtime, { event: "refused", reason: "session-parentage-unknown", session: childSessionID })
    return stoppedError(
      new Error(
        `native delegation: session ${childSessionID} parentage could not be verified — ${parentage.reason}; the delegation lifecycle fails closed on absent or unverifiable reads`,
      ),
    )
  }
  const key = bindingKeyFor(childSessionID, parentage.kind)
  // The admitted-keyspace cache populates ONLY after a stored row has
  // been validated for this session (harness + identity) or persisted
  // — a parentage read alone never writes it, so a corrupt or
  // mismatched row keeps its exact key in every diagnostic (F3).
  // Tool ownership transfers only after this driver claims admission.
  const read = readSessionBindingDocument(await interruptible(runtime.options.storage.get(key), signal))
  if (read.kind === "corrupt") {
    release()
    return stoppedError(new Error(`native delegation: unreadable session binding at ${key}`))
  }
  let bound: SessionBinding | undefined
  if (read.kind === "ok") {
    bound = read.binding
  } else if (parentage.kind === "root") {
    // NBR-02 legacy adoption: pre-42c2096 builds persisted real root
    // sessions under the child keyspace. A row that decodes and names
    // THIS session is copied once, verbatim, to `root-bindings/` —
    // `record`, not the reconstructed `binding`, so decoder defaults and
    // unmapped fields never rewrite the stored document; the legacy row
    // is left untouched. Continuity: a different harness is not a refusal —
    // it is a switch resolved below from the adopted row. A corrupt row
    // or one naming another session still refuses visibly: silently
    // minting a second trajectory beside an existing record is never safe.
    const legacyKey = `${BINDING_PREFIX}${childSessionID}`
    const legacy = readSessionBindingDocument(await interruptible(runtime.options.storage.get(legacyKey), signal))
    if (legacy.kind === "corrupt") {
      release()
      return stoppedError(new Error(`native delegation: unreadable session binding at ${legacyKey}`))
    }
    if (legacy.kind === "ok") {
      if (legacy.binding.childSessionID !== childSessionID) {
        release()
        journal(runtime, { event: "refused", reason: "identity-mismatch", session: childSessionID, storedChild: legacy.binding.childSessionID, foreignSession: legacy.binding.foreignSessionID })
        return stoppedError(new Error(`native delegation: binding at ${legacyKey} belongs to session ${legacy.binding.childSessionID}, not ${childSessionID} — refused`))
      }
      await interruptible(runtime.options.storage.set(key, legacy.record), signal)
      runtime.admittedKeys.set(childSessionID, key)
      journal(runtime, { event: "adopted-legacy-root-binding", session: childSessionID })
      bound = legacy.binding
    }
  }
  let recoveryNote: string | undefined
  let prePermission: Extract<Awaited<ReturnType<typeof admitPermissionScope>>, { readonly kind: "ready" }> | undefined
  if (bound !== undefined) {
    // Harness ownership (MH-10, REQ-HARN-04 + continuity): a row decoded
    // under another profile's id is a harness SWITCH, not an error. The
    // owning trajectory is never adopted, reconciled, prompted, cancelled
    // or replaced; this driver starts a fresh seeded trajectory (turn 0)
    // and the replaced row is preserved as a switched-out record by the
    // canonical write. Another child's row still refuses outright.
    const foreignHarness = bound.harness !== runtime.options.profile.id
    if (foreignHarness && bound.childSessionID !== childSessionID) {
      release()
      journal(runtime, { event: "refused", reason: "harness-mismatch", session: childSessionID, bindingHarness: bound.harness, profile: runtime.options.profile.id })
      return stoppedError(new Error(`native delegation: binding at ${key} belongs to harness "${bound.harness}", not this driver's "${runtime.options.profile.id}", and to session ${bound.childSessionID}, not ${childSessionID} — refused`))
    }
    // No settlement probe and no legacy-cursor pause apply to a switch:
    // this driver cannot read another harness's trajectory, and the old
    // row's local cursor gaps do not describe the new trajectory. The
    // switch verdict below seeds the complete history from the stamp.
    // One writer per foreign trajectory (REQ-NDEL-07/16). A record under
    // this child's key must name this child, and a trajectory another
    // child owns is refused — never adopted — before any reconcile, load,
    // policy write or sink. The claim below follows the check with no
    // await between them, so overlapping admissions cannot both pass.
    if (bound.childSessionID !== childSessionID) {
      release()
      journal(runtime, { event: "refused", reason: "identity-mismatch", session: childSessionID, storedChild: bound.childSessionID, foreignSession: bound.foreignSessionID })
      return stoppedError(new Error(`native delegation: binding at ${key} belongs to session ${bound.childSessionID}, not ${childSessionID} — refused`))
    }
    // The row is validated as THIS session's record under THIS harness —
    // only now may the admitted-keyspace cache name its key (F3). An
    // operational failure mark or an interrupted-init `pending` outcome
    // pauses every later admission below; a clean `refused` mark stays
    // usable for plain continuation (ND-29).
    runtime.admittedKeys.set(childSessionID, key)
    // NBR-07: a `foreignExecuted` record names no owned trajectory —
    // its `foreignSessionID` is the REPORTING session owned by the
    // parent row, so the trajectory guards below (writer ownership,
    // settlement reconcile, legacy-cursor) must not run against it;
    // the dedicated foreign-subagent admission gate owns the record
    // from here on.
    if (isOwnedTrajectoryBinding(bound)) {
      const owned: OwnedTrajectoryBinding = bound
      // ADR-018C rotation outranks the old trajectory's interrupted state:
      // when a positively resolved active account no longer matches the
      // bound row's account, the switch planner mints a fresh trajectory
      // under the new account and this row is preserved as switched-out —
      // the interrupted gates below would otherwise pause forever and
      // never reach the planner. The old trajectory is never prompted
      // again, so the no-duplicate fence holds; same-account interrupted
      // rows keep pausing as before. Absent/corrupt auth evidence resolves
      // to no account and never counts as a switch (fail closed).
      const accountSwitched = !foreignHarness &&
        activeAuthAccountId !== undefined &&
        (owned.accountId ?? "default") !== activeAuthAccountId
      const taintedSession = !foreignHarness && isForeignSessionTainted(runtime, childSessionID, owned.foreignSessionID)
      if (accountSwitched) {
        const bypassReason =
          owned.creationRefusal !== undefined || owned.creationAdmission === "pending"
            ? "interrupted-binding"
            : owned.turn > 0 && owned.consumedInputs === undefined
              ? "legacy-cursor"
              : undefined
        if (bypassReason !== undefined) {
          journal(runtime, {
            event: "account-switch-rotation",
            reason: bypassReason,
            session: childSessionID,
            foreignSession: owned.foreignSessionID,
            fromAccount: owned.accountId ?? "default",
            toAccount: activeAuthAccountId,
          })
        }
      }
      // A record marked by a failed creation admission stays blocked —
      // the foreign identity is preserved for recovery and diagnosis but
      // failed initialization can never re-present as an allowed
      // continuation (no attach, no prompt, no mediating read). Continuity: a
      // harness switch is independent of the old harness's init state, so
      // those marks cannot block the new trajectory.
      if (!foreignHarness && !accountSwitched && !taintedSession && bound.creationRefusal !== undefined) {
        release()
        journal(runtime, { event: "paused", reason: "creation-admission-failed", session: childSessionID, foreignSession: bound.foreignSessionID, refusal: bound.creationRefusal })
        return stoppedError(new Error(`native delegation: session binding for ${childSessionID} is bound to foreign session ${bound.foreignSessionID} whose creation admission failed — paused with no foreign effects (${bound.creationRefusal})`))
      }
      // A `pending` row is an interrupted initialization — the bound
      // marker persisted but the terminal outcome write never landed.
      // It pauses with zero foreign effects on the same driver and
      // across cold restart, and is never read as an admitted
      // continuation (F1).
      if (!foreignHarness && !accountSwitched && !taintedSession && bound.creationAdmission === "pending") {
        release()
        journal(runtime, { event: "paused", reason: "creation-admission-pending", session: childSessionID, foreignSession: bound.foreignSessionID })
        return stoppedError(new Error(`native delegation: session binding for ${childSessionID} is bound to foreign session ${bound.foreignSessionID} whose creation admission never completed — paused with no foreign effects`))
      }
      if (!foreignHarness && !taintedSession) {
        const owner = runtime.foreignToChild.getFor(bound.accountId, bound.foreignSessionID)
        if (owner !== undefined && owner !== childSessionID) {
          release()
          journal(runtime, { event: "refused", reason: "competing-writer", session: childSessionID, owner, foreignSession: bound.foreignSessionID })
          return stoppedError(new Error(`native delegation: foreign trajectory ${bound.foreignSessionID} is owned by child ${owner}; a second writer for ${childSessionID} is refused`))
        }
        runtime.foreignToChild.setFor(bound.accountId, bound.foreignSessionID, childSessionID)
        runtime.childAccountIds.set(childSessionID, bound.accountId)
      }
      // No account-switch bypass here: an unacknowledged turn reconciles
      // under the bound account first (its mount threads the old account);
      // only a settled/healed turn reaches the switch planner's rotation.
      if (!foreignHarness && !taintedSession && bound.turn > 0 && !settlementObserved(owned)) {
        const steerAmbiguous = runtime.steerTimeoutAmbiguous.get(childSessionID)
        if (steerAmbiguous !== undefined) {
          const wedgedLive =
            steerAmbiguous.foreignSessionID === owned.foreignSessionID &&
            steerAmbiguous.session !== undefined &&
            steerAmbiguous.slot.session === steerAmbiguous.session &&
            steerAmbiguous.session.alive
          if (wedgedLive) {
            release()
            journal(runtime, {
              event: "admission-paused",
              reason: "steer-timeout-shared-slot-live",
              session: childSessionID,
              foreignSession: owned.foreignSessionID,
              turn: owned.turn,
            })
            return stoppedError(
              new Error(
                `native delegation: child ${childSessionID} turn ${owned.turn} is paused as settlement-ambiguous per REQ-NDEL-10 while the shared engine slot finishes sibling work — no session/load, rotation, or resend will occur until the wedged slot recycles`,
              ),
            )
          }
          runtime.steerTimeoutAmbiguous.delete(childSessionID)
        }
        // Sent-not-acknowledged: the foreign side may already hold this
        // turn. A witnessed settlement heals its lost receipt first; the
        // rest enforce permission admission BEFORE any engine spawn or
        // session/load replay — never spawn/probe for a denied or unknown
        // scope, never resend a turn whose echo landed, never replace the
        // session (REQ-NDEL-10, ADR-009 Q1).
        const targetBound = owned
        const reconciled = await reconcileAmbiguous(runtime, targetBound, key, retry, {
          beforeForeignReconcile: async () => {
            const stampRead = readConsumedStamp(rawStamp)
            if (stampRead.kind !== "ok") {
              release()
              journal(runtime, { event: "paused", reason: `consumed-stamp-${stampRead.kind}`, session: childSessionID })
              return stoppedError(
                new Error(`native delegation: consumed-input stamp ${stampRead.kind === "absent" ? "missing" : "malformed"} — paused with no foreign effects`),
              )
            }
            const admitted = await admitPermissionScope(runtime, {
              stampRead,
              childSessionID,
              signal,
              bound: targetBound,
              parentage,
              release,
              stageActingAgent: false,
            })
            if (admitted.kind === "stopped") return admitted
            prePermission = admitted
            return {
              kind: "allowed" as const,
              preparedLaunch: admitted.preparedLaunch,
              pinnedLaunch: admitted.pinnedLaunch,
              authorizeServingSession: (servingSession) => {
                admitted.verifyServingPolicy(servingSession, targetBound)
                verifyServingEngineCoverage(
                  runtime,
                  servingSession,
                  childSessionID,
                  admitted.scope,
                  targetBound.scopePolicy,
                  admitted.permissionSelection.mode,
                  admitted.scopedCoverage,
                  parentage.kind,
                )
              },
            }
          },
        })
        if (reconciled.kind === "stopped") {
          return reconciled
        }
        if (reconciled.kind === "fresh-fallback") {
          const evicted = evictForeignBinding(runtime, targetBound.foreignSessionID, childSessionID, targetBound.accountId, true)
          if (evicted !== undefined) await evicted
          bound = undefined
          prePermission = undefined
        } else if (reconciled.kind === "healed") {
          bound = reconciled.binding
          if (reconciled.recovery !== undefined) {
            const answered = reconciled.recovery.evidence === "assistant-tail"
            recoveryNote = `[recovered] turn ${reconciled.recovery.turn} settled from the foreign trajectory (${answered ? "assistant answer replayed" : "no answer recorded"})`
          }
        } else {
          const reconcileDrift = runtime.refusedForeign.getFor(bound.accountId, bound.foreignSessionID)
          release()
          journal(runtime, { event: "admission-paused", reason: reconciled.reason, proof: reconciled.proof, phase: reconciled.phase, session: childSessionID, foreignSession: bound.foreignSessionID, turn: bound.turn })
          return stoppedError(
            new Error(
              reconcilePauseMessage(childSessionID, reconciled, bound.turn, runtime.options.profile.id) +
              (reconcileDrift === undefined ? "" : ` (${settingsRefusalMessage(childSessionID, bound.foreignSessionID, reconcileDrift.drifts)})`),
            ),
          )
        }
      }
      if (bound !== undefined && !foreignHarness && !accountSwitched && !taintedSession && bound.turn > 0 && bound.consumedInputs === undefined) {
        // A pre-amendment delivered binding cannot reconstruct its consumed
        // set — delivered and merely-present inputs are indistinguishable
        // in the replay. Pause visibly; never bulk-replay history, never
        // treat the unknown set as all-new (ADR-008). A switch instead
        // treats the whole stamp history as owed (`priorCursor: []`).
        release()
        journal(runtime, { event: "paused", reason: "legacy-binding-without-consumed-cursor", session: childSessionID, turn: bound.turn })
        return stoppedError(new Error(`native delegation: child binding for ${childSessionID} predates consumed-input tracking — paused until reconciled, no replay`))
      }
    }
  }

  // ADR-15D: record owned same-harness trajectory accounts (including
  // explicit `undefined` for default-CLI) so watchers never fall back to
  // the ambient engine account, without clobbering parent or cross-harness ids.
  if (bound !== undefined && isOwnedTrajectoryBinding(bound) && bound.harness === runtime.options.profile.id) {
    runtime.sessionAccountIds.setFor(bound.accountId, bound.foreignSessionID, bound.accountId)
  }
  return { kind: "ready" as const, parentage, key, bound, recoveryNote, prePermission }
}

export { attachForeignReplayStream }

export const hasIndependentDeliverable = (
  stamp: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>["stamp"],
  promptId: string | undefined,
): boolean =>
  stamp.rows.some((row) => isDeliverableKind(row.kind) && row.id !== promptId) ||
  (Array.isArray(stamp.folded) && stamp.folded.some((entry) => entry.id !== promptId))

export const verifyConsumedInputs = async (runtime: ProviderRuntime, input: {
  readonly rawStamp: unknown
  readonly release: () => void
  readonly releaseRequestClaim: () => void
  readonly markReplayStream: () => void
  readonly signal: AbortSignal
  readonly claim: string
  readonly childSessionID: string
  readonly bound: SessionBinding | undefined
  readonly key: string
  readonly call?: { readonly prompt: LanguageModelV3Prompt }
}) => {
  const { rawStamp, release, releaseRequestClaim, markReplayStream, signal, claim, childSessionID, bound, key, call } = input
  // The sent-not-acked pause above precedes any extraction or dedup.
  // Every primary admission then requires the genuine stamped ids —
  // missing or malformed means a visible pause with zero foreign
  // new/load/prompt effects; no content-derived identity substitutes.
  const stampRead = readConsumedStamp(rawStamp)
  if (stampRead.kind !== "ok") {
    release()
    journal(runtime, { event: "paused", reason: `consumed-stamp-${stampRead.kind}`, session: childSessionID })
    return stoppedError(new Error(`native delegation: consumed-input stamp ${stampRead.kind === "absent" ? "missing" : "malformed"} — paused with no foreign effects`))
  }
  if (bound !== undefined && isForeignObservedChildBinding(bound)) {
    return admitForeignExecutedChild(runtime, {
      stampRead,
      release,
      releaseRequestClaim,
      markReplayStream,
      signal,
      claim,
      childSessionID,
      bound,
      sub: bound.foreignSubagent,
      key,
      ...(call === undefined ? {} : { prompt: call.prompt }),
    }, hasIndependentDeliverable)
  }
  return { kind: "ready" as const, stampRead, bound, foreignResume: false }
}
