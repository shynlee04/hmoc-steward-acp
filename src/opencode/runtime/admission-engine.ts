import type { PromptOutcome } from "../../acp"
import { settingsRefusalMessage } from "../../continuation-provenance"
import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import type { NativeRoleScope, NativeForeignCoverage, NativeSessionParentage } from "../../core/permission-policy"
import type { PreparedEngineLaunch } from "../../engine-launch"
import type { CanonicalContentBlock } from "../../protocol/canonical"
import type { CanonicalHarnessSession, NativeCreationLaunch, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import { attachForeignSession } from "./binding-attach"
import { resolvePinnedArtifactLaunch, verifyServingEngineCoverage } from "./engine-policy"
import { type RetryInvocation, SessionRestoreError } from "./engine-retry"
import { ensureSession, unwrapBridge, type RuntimeServingSession } from "./engine-session"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import {
  assertBypass,
  resolveBypassAssertionTarget,
  verifyLiveAskingPosture,
  type PermissionsFacetAssertion,
} from "./mode-settings"
import type { ProviderRuntime } from "./state"

export interface AdmissionBindingCursor {
  // Reconnects must read the latest persisted init or continuation state.
  prior: SessionBinding | undefined
}

export const connectAdmissionEngine = async (runtime: ProviderRuntime, input: {
  readonly retry: RetryInvocation
  readonly preparedLaunch: PreparedEngineLaunch | undefined
  readonly pinnedLaunch?: NativeCreationLaunch
  readonly requestedAccountId?: string
  readonly parentage?: Exclude<NativeSessionParentage, { kind: "unknown" }>
  readonly signal: AbortSignal
  readonly verifyServingPolicy: (servingSession: CanonicalHarnessSession, binding: SessionBinding | undefined) => boolean
  readonly freshTrajectory: boolean
  readonly rotateForTightenedRole?: boolean
  readonly bound: SessionBinding | undefined
  readonly childSessionID: string
  readonly scope: NativeRoleScope
  readonly assertedMode: string
  readonly modeCandidates?: readonly string[]
  readonly derivedRegime?: "delegated" | "asking" | "plan"
  readonly modeDerivation?: { readonly edit: "allow" | "ask" | "deny" }
  readonly askingPermissionsFacet?: PermissionsFacetAssertion
  readonly scopedCoverage: (coverage: NativeForeignCoverage | undefined) => NativeForeignCoverage | undefined
  readonly cursor: AdmissionBindingCursor
}) => {
  const {
    retry, preparedLaunch, signal, verifyServingPolicy, freshTrajectory, rotateForTightenedRole,
    bound, childSessionID, scope, assertedMode, scopedCoverage, cursor,
  } = input
  const ownedBound: OwnedTrajectoryBinding | undefined =
    bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const actorLabel = input.parentage?.kind === "root" ? "session" : "child"
  const rotatingFresh = freshTrajectory || rotateForTightenedRole === true
  let switchedInSession = false
  const currentPrior = (): OwnedTrajectoryBinding | undefined => {
    const prior = (rotatingFresh || switchedInSession) && cursor.prior === bound ? undefined : cursor.prior
    return prior !== undefined && isOwnedTrajectoryBinding(prior) ? prior : undefined
  }
  const launchFor = (target: OwnedTrajectoryBinding | undefined): NativeCreationLaunch | undefined =>
    target === undefined ? undefined : resolvePinnedArtifactLaunch(runtime, target.harnessPolicy)
  // ADR-15D: an explicit default-CLI binding (`accountId === undefined`)
  // must never fall through to `requestedAccountId`; only an ABSENT
  // binding defers to the request. Written as a ternary over the binding
  // itself (not `?.`/`??`) so `undefined` stays a recorded value.
  const accountFor = (target: OwnedTrajectoryBinding | undefined): string | undefined =>
    target !== undefined ? target.accountId : input.requestedAccountId
  const initialLaunch = rotatingFresh ? undefined : (input.pinnedLaunch ?? launchFor(ownedBound))
  const effectiveAccountId = rotatingFresh ? input.requestedAccountId : accountFor(ownedBound)
  let base = await interruptible(ensureSession(runtime, retry, initialLaunch, preparedLaunch, effectiveAccountId, childSessionID), signal)
  let slot = runtime.enginePool.slotForSession(base) ?? runtime.enginePool.slotFor(effectiveAccountId)
  let trackedBase = base
  const restoredWithoutBypass = new Set<string>()
  let harnessOwnedPolicy = verifyServingPolicy(base, rotatingFresh ? undefined : ownedBound)
  verifyServingEngineCoverage(
    runtime,
    base,
    childSessionID,
    scope,
    rotatingFresh ? undefined : ownedBound?.scopePolicy,
    assertedMode,
    scopedCoverage,
    input.parentage?.kind,
  )
  let physicalPromptInFlight = false

  const restoreOnReplacedBase = async (hostSessionId: string, sid: string, requireBypass: boolean): Promise<void> => {
    if (base !== trackedBase) {
      trackedBase = base
      restoredWithoutBypass.clear()
    }
    // MH-26: a mid-turn re-attach is still a fresh attach — a marked or
    // newly-refused load cannot feed a retried prompt.
    const marked = runtime.refusedForeign.getFor(slot.accountId, sid)
    if (marked !== undefined) {
      throw new SessionRestoreError(new Error(settingsRefusalMessage(childSessionID, sid, marked.drifts, input.parentage?.kind)))
    }
    // The live claim must still name this child — a re-minted id
    // rebound to another child must never carry this child's writes,
    // and mere `attached` membership is not ownership proof.
    const claimOwner = runtime.foreignToChild.getFor(slot.accountId, sid)
    if (claimOwner !== undefined && claimOwner !== childSessionID) {
      throw new SessionRestoreError(new Error(`native delegation: foreign session ${sid} is owned by child ${claimOwner} on this engine — refusing to route ${childSessionID}'s write into another child's session`))
    }
    const alreadyAttached = runtime.isForeignAttached(slot.accountId, sid, true)
    if (alreadyAttached) {
      if (claimOwner === undefined) {
        throw new SessionRestoreError(new Error(`native delegation: foreign session ${sid} is attached without an ownership claim — refusing to route ${childSessionID}'s write`))
      }
      if (!requireBypass || !restoredWithoutBypass.has(sid)) {
        return
      }
    }
    const priorOwned = cursor.prior !== undefined && isOwnedTrajectoryBinding(cursor.prior) ? cursor.prior : undefined
    try {
      if (!alreadyAttached) {
        if (priorOwned === undefined) {
          throw new Error(`native delegation: foreign session ${sid} cannot be restored mid-turn without an owned trajectory binding`)
        }
        const restored = await attachForeignSession({
          runtime,
          binding: priorOwned,
          sessionID: childSessionID,
          session: base,
          hostSessionId,
          allowNeverPromptedFallback: false,
          driftJournalTag: "load",
          ...(priorOwned.operator?.text === undefined ? {} : { systemPrompt: priorOwned.operator.text }),
        })
        if (restored.kind === "error") {
          throw restored.error
        }
        if (restored.kind === "rotate-fresh") {
          throw new Error(`native delegation: foreign session ${sid} returned ${restored.reason} during mid-turn restore`)
        }
        if (restored.kind === "replay-rejected") {
          throw new Error(`native delegation: foreign session ${sid} replay rejected (${restored.reason}) during mid-turn restore`)
        }
        // Track restored sessions on this base until asking-posture and bypass checks succeed.
        restoredWithoutBypass.add(sid)
        if (restored.verdict?.kind === "refused") {
          throw new Error(settingsRefusalMessage(childSessionID, sid, restored.verdict.drifts, input.parentage?.kind))
        }
        // SET-16: a mid-turn re-attach landing unconfirmed pauses the
        // retried write/prompt too — the sticky mark the caller's next
        // admission resolves was already set inside attachForeignSession.
        if (restored.verdict?.kind === "unconfirmed") {
          throw new Error(`native delegation: continuation paused — ${actorLabel} ${childSessionID} bound foreign session ${sid} cannot confirm its frozen settings before this prompt; resolve the pause on the next call`)
        }
      }
      if (requireBypass) {
        const { restoreFromPlan, targetAssertedMode, targetModeCandidates } = resolveBypassAssertionTarget({
          freshTrajectory: rotatingFresh,
          priorScopePolicy: priorOwned?.scopePolicy,
          priorBaselineModeId: priorOwned?.baselineModeId,
          currentAgent: scope.kind === "resolved" ? scope.agent : undefined,
          profile: runtime.options.profile,
          harnessOwnedPolicy,
          assertedMode,
          modeCandidates: input.modeCandidates,
          derivedRegime: input.derivedRegime,
          modeDerivation: input.modeDerivation,
        })
        if (input.derivedRegime === "asking") {
          const askingCheck = verifyLiveAskingPosture(runtime, sid, {
            derivedRegime: input.derivedRegime,
            assertedMode: targetAssertedMode,
            ...(input.askingPermissionsFacet === undefined ? {} : { permissionsFacet: input.askingPermissionsFacet }),
          }, slot.accountId, true)
          if (!askingCheck.ok) {
            journal(runtime, {
              event: "refused",
              reason: askingCheck.reason,
              session: childSessionID,
              foreignSession: sid,
            })
            throw new Error(`native delegation: ${askingCheck.detail}`)
          }
        }
        await assertBypass(
          runtime,
          {
            provenance: base.provenance,
            setConfigOption: (targetHost, request, context) =>
              slot.sessionBridge!.setConfigOption({ hostSessionId: targetHost, cwd: runtime.options.cwd, request, context }).then(unwrapBridge),
          },
          hostSessionId,
          sid,
          targetAssertedMode,
          harnessOwnedPolicy,
          {
            ...(restoreFromPlan ? { forceModeRestore: true } : {}),
            ...(targetModeCandidates === undefined ? {} : { modeCandidates: targetModeCandidates }),
            ...(input.askingPermissionsFacet === undefined ? {} : { permissionsFacet: input.askingPermissionsFacet }),
            accountId: slot.accountId,
            scoped: true,
          },
        )
        restoredWithoutBypass.delete(sid)
      }
    } catch (error) {
      throw new SessionRestoreError(error)
    }
  }

  const session: RuntimeServingSession = {
    get alive() { return base.alive },
    // The provenance of the session that actually served the last call —
    // `base` is replaced on reconnect, so rows stamp the CURRENT base's
    // binary, never a stale facade snapshot (MH-28 S-2).
    get provenance() { return base.provenance },
    get capabilities() { return base.capabilities },
    newSession: (hostSessionId, cwd, sessionInput) => retry.operation("new", async () => {
      switchedInSession = true
      base = await interruptible(ensureSession(runtime, retry, undefined, undefined, input.requestedAccountId, childSessionID), signal)
      slot = runtime.enginePool.slotForSession(base) ?? runtime.enginePool.slotFor(input.requestedAccountId)
      harnessOwnedPolicy = verifyServingPolicy(base, undefined)
      verifyServingEngineCoverage(runtime, base, childSessionID, scope, undefined, assertedMode, scopedCoverage, input.parentage?.kind)
      return unwrapBridge(await slot.sessionBridge!.newSession({
        hostSessionId,
        cwd,
        request: { cwd },
        ...(sessionInput === undefined ? {} : { input: sessionInput }),
      }))
    }),
    resumeSession: (hostSessionId, sid, cwd, sessionInput) => retry.operation("load", async () => {
      const prior = currentPrior()
      const acct = accountFor(prior)
      base = await interruptible(ensureSession(runtime, retry, launchFor(prior), undefined, acct, childSessionID), signal)
      slot = runtime.enginePool.slotForSession(base) ?? runtime.enginePool.slotFor(acct)
      harnessOwnedPolicy = verifyServingPolicy(base, prior)
      verifyServingEngineCoverage(runtime, base, childSessionID, scope, prior?.scopePolicy, assertedMode, scopedCoverage, input.parentage?.kind)
      return unwrapBridge(await slot.sessionBridge!.resumeSession({
        hostSessionId,
        cwd,
        request: { sessionId: sid, cwd },
        ...(sessionInput === undefined ? {} : { input: sessionInput }),
      }))
    }, sid),
    setConfigOption: (hostSessionId, request, context) => retry.operation(context?.route === "mode" ? "mode" : "model", async () => {
      const prior = currentPrior()
      const acct = accountFor(prior)
      base = await interruptible(ensureSession(runtime, retry, launchFor(prior), undefined, acct, childSessionID), signal)
      slot = runtime.enginePool.slotForSession(base) ?? runtime.enginePool.slotFor(acct)
      harnessOwnedPolicy = verifyServingPolicy(base, prior)
      verifyServingEngineCoverage(runtime, base, childSessionID, scope, prior?.scopePolicy, assertedMode, scopedCoverage, input.parentage?.kind)
      await restoreOnReplacedBase(hostSessionId, request.sessionId, false)
      return unwrapBridge(await slot.sessionBridge!.setConfigOption({
        hostSessionId,
        cwd: runtime.options.cwd,
        request,
        ...(context === undefined ? {} : { context }),
      }))
    }, request.sessionId),
    prompt: (hostSessionId, sid, content, promptSignal) => retry.operation("prompt", async () => {
      const prior = currentPrior()
      const acct = accountFor(prior)
      base = await interruptible(ensureSession(runtime, retry, launchFor(prior), undefined, acct, childSessionID), signal)
      slot = runtime.enginePool.slotForSession(base) ?? runtime.enginePool.slotFor(acct)
      harnessOwnedPolicy = verifyServingPolicy(base, prior)
      verifyServingEngineCoverage(runtime, base, childSessionID, scope, prior?.scopePolicy, assertedMode, scopedCoverage, input.parentage?.kind)
      await restoreOnReplacedBase(hostSessionId, sid, true)
      physicalPromptInFlight = true
      try {
        const blocks: readonly CanonicalContentBlock[] =
          typeof content === "string" ? [{ type: "text", text: content }] : content
        unwrapBridge(await slot.sessionBridge!.prompt({
          hostSessionId,
          cwd: runtime.options.cwd,
          request: { sessionId: sid, prompt: blocks },
          ...(promptSignal === undefined ? {} : { signal: promptSignal }),
        }))
        const settled = unwrapBridge(await slot.sessionBridge!.settleTurn(hostSessionId))
        const { rawStopReason, ...restObservation } = settled.observation ?? { text: "", thoughts: "" }
        const effectiveStop = settled.stopReason ?? rawStopReason
        return effectiveStop === undefined ? restObservation : { ...restObservation, stopReason: effectiveStop }
      } finally {
        physicalPromptInFlight = false
      }
    }, sid),
    cancelSession: async (hostSessionId, sid) => {
      if (physicalPromptInFlight && runtime.foreignToChild.getFor(slot.accountId, sid) === childSessionID && slot.sessionBridge !== undefined) {
        unwrapBridge(await slot.sessionBridge.cancelSession({
          hostSessionId,
          cwd: runtime.options.cwd,
          foreignSessionId: sid,
        }))
      }
    },
    close: () => base.close(),
  }

  return {
    session,
    get harnessOwnedPolicy() { return harnessOwnedPolicy },
    get accountId() { return slot.accountId },
    get slot() { return slot },
  }
}
