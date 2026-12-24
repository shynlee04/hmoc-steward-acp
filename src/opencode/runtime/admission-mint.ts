import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import type { planSeed, readConsumedStamp } from "../native-inputs"
import type { AdmittedPermissionModeSelection } from "../../core/mode-policy"
import { assertNever, type NativeScopePolicy, type NativeSessionParentage } from "../../core/permission-policy"
import type { CanonicalHarnessSession, NativeCreationPolicy, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import type { AdmissionBindingCursor, connectAdmissionEngine } from "./admission-engine"
import { preservePendingSwitchOccupant, type TrajectorySwitchCause } from "./admission-switch"
import { readSessionBindingDocument } from "./binding-format"
import { persistBinding } from "./binding-storage"
import { boundSelectionFor, isBridgeEnabled, mintBridgeGrant, bridgeSeedText } from "./bridge-grants"
import { retireBridgeLedger } from "./bridge-turn"
import { recordCatalogObservation } from "./catalog-evidence"
import { dropSessionCatalog, learnSession } from "./catalog-state"
import { detectForeignCompactionCapability } from "./compaction-sync"
import { systemPromptModeFor } from "../../harnesses/v1-session"
import { creationProvenance, admitInitSettings, CreationAdmissionRefusal } from "./creation-settings"
import { markAccountAuthVerified, notifyAuthEpochAdvance, rejectSessionAuth } from "./engine-auth"
import { TrajectoryAdmissionRefusal, observedServingVersion, type HarnessPolicyUpgradeReceipt } from "./engine-policy"
import { evictForeignBinding } from "./foreign-subagents"
import { openForkOrNewSession, resolveMintedForkModeState } from "./fork-session"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import { closeSessionMcpBridge, openRuntimeSessionMcpBridge } from "./mcp-bridge-session"
import { verifyLivePermissionPosture } from "./mode-settings"
import { failoverInitOnQuota } from "./quota-failover"
import { promptProjection } from "./request-markers"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"

export const mintFreshTrajectory = async (runtime: ProviderRuntime, input: {
  readonly plan: Extract<ReturnType<typeof planSeed>, { kind: "deliver" }>
  readonly parentage: Exclude<NativeSessionParentage, { kind: "unknown" }>
  readonly isSwitch: boolean
  readonly pendingSwitchKey: string
  readonly signal: AbortSignal
  readonly childSessionID: string
  readonly bound: SessionBinding | undefined
  readonly foreignResume: boolean
  readonly key: string
  readonly admittedPolicy: NativeScopePolicy
  readonly operatorSection: OwnedTrajectoryBinding["operator"]
  readonly roleSystemText?: string
  readonly call?: LanguageModelV3CallOptions
  readonly stampRead?: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly switchCause: TrajectorySwitchCause | undefined
  readonly targetKey: string
  readonly requestedModel: string | undefined
  readonly explicitModel: string | undefined
  readonly prefetchedCreationPolicy: { readonly policy?: NativeCreationPolicy; readonly error?: unknown } | undefined
  readonly requestTag: string | undefined
  readonly digest: string
  readonly text: string
  readonly driverNotes: string[]
  readonly cursor: AdmissionBindingCursor
  readonly forkParentSessionID?: string
  readonly serving: Awaited<ReturnType<typeof connectAdmissionEngine>>
  readonly qualifiesPlanUpgrade?: (servingEngine: Pick<CanonicalHarnessSession, "provenance">) => boolean
  readonly permissionSelection: AdmittedPermissionModeSelection
  readonly initialBindingFields?: {
    readonly currentModeAgent?: string
    readonly lastSyncedBarrierID?: string
    readonly promotedFromForeignObserved?: boolean
  }
}): Promise<{
  readonly sent: OwnedTrajectoryBinding
  readonly prior: OwnedTrajectoryBinding
  readonly effectiveModel: string | undefined
  readonly text: string
  readonly replayedInputs?: readonly string[]
  readonly harnessPolicyUpgrade?: HarnessPolicyUpgradeReceipt
}> => {
  const { plan, parentage, isSwitch, pendingSwitchKey, signal, childSessionID, bound, foreignResume, key,
    admittedPolicy, operatorSection, switchCause, targetKey, requestedModel, explicitModel,
    prefetchedCreationPolicy, requestTag, digest, text, driverNotes, cursor, forkParentSessionID, serving } = input
  const ownedBound = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const { session } = serving
  const hostSessionId = isSwitch ? targetKey : childSessionID
  const requireClaim = (): void => {
    if (runtime.inFlight.get(childSessionID)?.signal !== signal) throw new Error("native delegation: session admission superseded")
  }
  const persistMint = (binding: OwnedTrajectoryBinding): Promise<void> => {
    requireClaim()
    return persistBinding(runtime, targetKey, binding)
  }
  if (isSwitch) {
    // Preserve any leftover pending-switch occupant before foreign work so
    // overwriting pending-switch/ never loses an unpromoted candidate.
    const occupant = readSessionBindingDocument(await interruptible(runtime.options.storage.get(pendingSwitchKey), signal))
    const preserved = await preservePendingSwitchOccupant(runtime, {
      childSessionID,
      candidate: occupant,
      signal,
      reason: "foreign-leftover-overwrite",
      rejectCorrupt: true,
      formatError: (pendingPreserveKey, detail) =>
        `native delegation: switch mint for ${childSessionID} cannot preserve ${pendingPreserveKey} — refused before any foreign effects (${detail})`,
    })
    if (!preserved.ok) throw preserved.error
  }
  // A fresh foreign trajectory under the canonical key retires the dead
  // incarnation's ledger before the new session exists — its calls can
  // never answer into the recreated conversation.
  if (!isSwitch && (bound === undefined || foreignResume)) retireBridgeLedger(runtime, key, ownedBound?.bridge?.nonce)
  runtime.enginePool.unbindHost(hostSessionId)
  const mcp = await openRuntimeSessionMcpBridge(runtime, session, {
    bridgeKey: hostSessionId,
    parentSessionID: childSessionID,
    ...(serving.accountId === undefined ? {} : { accountId: serving.accountId }),
  })
  const closeOpenedMcp = async (): Promise<void> => {
    if (mcp.bridge === undefined) return
    if (runtime.mcpBridges.get(hostSessionId) === mcp.bridge) {
      await closeSessionMcpBridge(runtime, hostSessionId)
    } else {
      await mcp.bridge.close().catch(() => {})
    }
  }
  const derivedRoleSystemText =
    input.roleSystemText ??
    (() => {
      if (input.call === undefined && input.stampRead === undefined) return undefined
      const rows = input.call === undefined ? [] : promptProjection(input.call.prompt)
      const baseline = rows[0]?.role === "system" ? rows[0].text : ""
      const parts = [baseline, ...(input.stampRead?.stamp.role.updates ?? [])].filter((part) => part.trim() !== "")
      return parts.length > 0 ? parts.join("\n\n") : undefined
    })()
  const systemPromptParts = [derivedRoleSystemText, operatorSection?.text].filter(
    (part): part is string => part !== undefined && part.trim() !== "",
  )
  const systemPromptText = systemPromptParts.length > 0 ? systemPromptParts.join("\n\n") : undefined
  const viaMeta = runtime.options.profile.dialect.sessionSystemPromptMeta !== undefined
  const systemPromptMode = viaMeta ? undefined : systemPromptModeFor(session.capabilities?.initialized)
  const systemPromptForSession = viaMeta || systemPromptMode !== undefined ? systemPromptText : undefined
  const operatorDeliveredViaMeta = operatorSection !== undefined && systemPromptForSession !== undefined
  const newSessionInput =
    mcp.mcpServers !== undefined || systemPromptForSession !== undefined
      ? {
          ...(mcp.mcpServers === undefined ? {} : { mcpServers: mcp.mcpServers }),
          ...(systemPromptForSession === undefined ? {} : { systemPrompt: systemPromptForSession }),
          ...(systemPromptMode === undefined || systemPromptForSession === undefined ? {} : { systemPromptMode }),
        }
      : undefined
  try {
  // A foreign-executed child used its parent's foreign session, so it cannot attach to that id.
  const opened = await openForkOrNewSession(runtime, {
    serving, hostSessionId, childSessionID, isSwitch, signal, forkParentSessionID, newSessionInput,
    call: input.call, stampRead: input.stampRead, fallbackText: text, operatorSection,
    admittedPolicy, permissionSelection: input.permissionSelection,
    ...(input.qualifiesPlanUpgrade === undefined ? {} : { qualifiesPlanUpgrade: input.qualifiesPlanUpgrade }),
  })
  requireClaim()
  const created = opened.created
  const effectiveConsumedInputs = opened.deliveryConsumedInputs ?? plan.consumedInputs
  const effectiveCatchUpRows = opened.forkedFrom === undefined
    ? undefined
    : [...new Set([...(opened.forkedFrom.catchUpRows ?? []), ...(opened.deliveryCatchUpRows ?? [])])]
  const createdObs = created.observation ?? {}
  const createdAt = new Date().toISOString()
  const servingSlot = serving.slot
  const effectiveAccountId = servingSlot.accountId
  if (createdObs.latestAuthStatus?.state === "unauthenticated") {
    runtime.enginePool.unbindHost(hostSessionId, created.sessionId, servingSlot.accountKey)
    recordCatalogObservation(runtime, "session/new", session, created.sessionId, childSessionID, createdObs, createdAt, effectiveAccountId, true)
    throw await rejectSessionAuth(runtime, effectiveAccountId)
  }
  // A minted id carrying another child's claim is a recycled foreign
  // id — reclaimable ONLY as dead-lifetime residue: unattached on this
  // engine, no live turn or sink, its claim's child not in flight. A
  // live hit is a genuinely ambiguous duplicate the wire cannot split
  // — refuse before any state mutation, and never compensate with a
  // cancel/delete on the id (that would hit the live owner's session).
  // A dead-lifetime reclaim evicts the bogus claim's routing state and
  // rebinds to the real owner, journaled — never a silent remap.
  const staleClaim = runtime.foreignToChild.getFor(effectiveAccountId, created.sessionId)
  if (
    runtime.isForeignAttached(effectiveAccountId, created.sessionId, true) ||
    runtime.activeForeignTurns.hasFor(effectiveAccountId, created.sessionId) ||
    runtime.sinks.hasFor(effectiveAccountId, created.sessionId) ||
    (staleClaim !== undefined && staleClaim !== childSessionID && runtime.inFlight.has(staleClaim))
  ) {
    runtime.enginePool.unbindHost(hostSessionId, created.sessionId, servingSlot.accountKey)
    throw new Error(
      `native delegation: session/new returned foreign session ${created.sessionId} still live on this engine${staleClaim === undefined || staleClaim === childSessionID ? "" : ` under child ${staleClaim}`} — refusing colliding session takeover`,
    )
  }
  const releasedPriorBinding = staleClaim === undefined ? undefined : evictForeignBinding(runtime, created.sessionId, staleClaim, effectiveAccountId, true)
  if (staleClaim !== undefined && staleClaim !== childSessionID) {
    journal(runtime, { event: "foreign-session-reclaimed", session: childSessionID, priorClaim: staleClaim, foreignSession: created.sessionId })
    runtime.enforcedScopes.deleteFor(effectiveAccountId, created.sessionId)
  }
  dropSessionCatalog(runtime, created.sessionId, effectiveAccountId, true)
  learnSession(runtime, created.sessionId, createdObs, "session/new", effectiveAccountId, true)
  const createdCatalog = runtime.sessionCatalogs.getFor(effectiveAccountId, created.sessionId)
  const mintedMode = resolveMintedForkModeState({
    profile: runtime.options.profile,
    parentage,
    isSwitch,
    admittedPolicy,
    ownedBound,
    priorCursor: cursor.prior,
    opened,
    createdModeId: createdCatalog?.mode?.currentModeId,
    createdAvailableModes: createdCatalog?.mode?.availableModeIds ?? [],
  })
  const { planScope, baselineModeId, boundBaselineModeId, boundScopePolicy, hasPendingForkOverride } = mintedMode
  cursor.forkModeProvenance = mintedMode.forkModeProvenance
  const stage2 = verifyLivePermissionPosture(runtime, created.sessionId, {
    selection: input.permissionSelection,
  }, effectiveAccountId, true)
  if (!stage2.ok) {
    dropSessionCatalog(runtime, created.sessionId, effectiveAccountId, true)
    runtime.enginePool.unbindHost(hostSessionId, created.sessionId, servingSlot.accountKey)
    journal(runtime, {
      event: "refused",
      reason: stage2.reason,
      session: childSessionID,
      ...(planScope ? { agent: "plan", denied: ["edit"], uncovered: ["edit"] } : {}),
    })
    throw new TrajectoryAdmissionRefusal(
      `native delegation: ${stage2.detail}`,
      planScope ? "plan-mode-refused" : "scope-refused",
    )
  }
  const recoveredEpoch = await markAccountAuthVerified(runtime, effectiveAccountId)
  requireClaim()
  runtime.sessionAccountIds.setFor(effectiveAccountId, created.sessionId, effectiveAccountId)
  recordCatalogObservation(runtime, "session/new", session, created.sessionId, childSessionID, createdObs, createdAt, effectiveAccountId, true)
  if (recoveredEpoch !== undefined) {
    await runtime.evidenceQueue
    await notifyAuthEpochAdvance(runtime, recoveredEpoch)
  }
  if (releasedPriorBinding !== undefined) await releasedPriorBinding
  requireClaim()
  runtime.enginePool.attachForeign(servingSlot, created.sessionId)
  runtime.foreignToChild.setFor(effectiveAccountId, created.sessionId, childSessionID)
  runtime.childAccountIds.set(childSessionID, effectiveAccountId)
  // The bound marker lands with its init provenance BEFORE any policy
  // write runs — a failed half-init keeps the record, and a later
  // admission never reapplies the refused snapshot (ND-29).
  const needsCreationInit =
    explicitModel !== undefined ||
    prefetchedCreationPolicy?.error !== undefined ||
    prefetchedCreationPolicy?.policy?.model !== undefined ||
    prefetchedCreationPolicy?.policy?.thinking !== undefined ||
    (prefetchedCreationPolicy === undefined && runtime.options.creationPolicy !== undefined)
  const servingVersion = observedServingVersion(session)
  const supportsCompact = detectForeignCompactionCapability(runtime, created.sessionId, undefined, undefined, effectiveAccountId, true).kind !== "none"
  const initFields = input.initialBindingFields
  const fresh: OwnedTrajectoryBinding = {
    kind: "owned-trajectory",
    version: 1,
    harness: runtime.options.profile.id,
    childSessionID,
    foreignSessionID: created.sessionId,
    turn: 0,
    phase: "bound",
    digest: "",
    foreignAck: null,
    ...(signal.aborted && !needsCreationInit ? {} : { creationAdmission: "pending" as const }),
    creationCatalog: creationProvenance(runtime, "session/new", createdObs.configOptions, createdAt),
    scopePolicy: boundScopePolicy,
    ...(effectiveAccountId === undefined ? {} : { accountId: effectiveAccountId }),
    ...(boundBaselineModeId === undefined ? {} : { baselineModeId: boundBaselineModeId }),
    ...(supportsCompact ? { supportsCompact: true } : {}),
    ...(initFields?.currentModeAgent === undefined ? {} : { currentModeAgent: initFields.currentModeAgent }),
    ...(initFields?.lastSyncedBarrierID === undefined ? {} : { lastSyncedBarrierID: initFields.lastSyncedBarrierID }),
    ...(initFields?.promotedFromForeignObserved === true ? { promotedFromForeignObserved: true } : {}),
    // Decision 155 + ADR-014 (ADR-C): freeze serving artifact + version for downgrade checks.
    ...((serving.harnessOwnedPolicy || (input.qualifiesPlanUpgrade?.(session) ?? false)) &&
    session.provenance?.identity !== undefined &&
    servingSlot.sessionPinnedArtifact === undefined
      ? {
          harnessPolicy: {
            harness: runtime.options.profile.id,
            acpBinary: session.provenance.identity,
            ...(servingVersion === undefined ? {} : { version: servingVersion }),
            ...(session.provenance.package === undefined ? {} : { package: session.provenance.package }),
          },
        }
      : {}),
    ...(operatorSection === undefined ? {} : { operator: operatorSection }),
    ...(systemPromptForSession === undefined || derivedRoleSystemText === undefined ? {} : { roleSystemText: derivedRoleSystemText }),
    ...(operatorDeliveredViaMeta ? { operatorDelivery: { digest: operatorSection.digest } } : {}),
    ...(bound === undefined || switchCause === undefined
      ? {}
      : { switchPredecessor: { foreignSessionID: bound.foreignSessionID, turn: bound.turn } }),
  }
  cursor.prior = fresh
  try {
    await persistMint(fresh)
  } catch (error) {
    if (runtime.foreignToChild.getFor(effectiveAccountId, created.sessionId) === childSessionID) {
      runtime.foreignToChild.deleteFor(effectiveAccountId, created.sessionId)
      runtime.childAccountIds.delete(childSessionID)
      runtime.sessionAccountIds.deleteFor(effectiveAccountId, created.sessionId)
    }
    runtime.enginePool.detachForeign(created.sessionId, servingSlot.accountKey)
    runtime.enginePool.unbindHost(hostSessionId, created.sessionId, servingSlot.accountKey)
    throw error
  }
  signal.throwIfAborted()
  // Init-only settings: validated against the fresh creation catalog
  // and written here — before any other config write or task prompt.
  // A clean catalog refusal propagates unmarked (the bound record
  // stays usable — ND-29); an operational failure stamps
  // `creationRefusal` onto the persisted record so a later admission
  // pauses instead of re-presenting the failed init as admitted.
  let applied: OwnedTrajectoryBinding["creationApplied"]
  let quotaFailover: OwnedTrajectoryBinding["quotaFailover"]
  const persistPartialApplied = async (partial: NonNullable<OwnedTrajectoryBinding["creationApplied"]>): Promise<void> => {
    const partialAdmitted: OwnedTrajectoryBinding = { ...fresh, creationApplied: partial }
    cursor.prior = partialAdmitted
    await persistMint(partialAdmitted)
  }
  try {
    applied = await admitInitSettings(runtime, session, hostSessionId, created.sessionId, childSessionID, requestedModel, explicitModel, persistPartialApplied, prefetchedCreationPolicy, requestTag, effectiveAccountId, true)
  } catch (err) {
    const initFailover = await failoverInitOnQuota(runtime, {
      error: err,
      parentage: parentage.kind,
      session,
      hostSessionId,
      foreignSessionID: created.sessionId,
      childSessionID,
      targetKey,
      requestedModel,
      explicitModel,
      prefetchedCreationPolicy,
      requestTag,
      onPartialApplied: persistPartialApplied,
    })
    let rollbackReason: string | undefined
    switch (initFailover.kind) {
      case "applied":
        applied = initFailover.applied
        quotaFailover = initFailover.quotaFailover
        driverNotes.push(initFailover.note)
        break
      case "rollback-failed":
        rollbackReason = initFailover.reason
        break
      case "not-applicable":
        break
      default:
        assertNever(initFailover)
    }
    if (initFailover.kind !== "applied") {
      // NBR-09: a failed switch candidate's created session must never
      // keep owning the child — every claim the attempt minted is
      // evicted before the refused/marked row lands under its own key.
      // A quota-failover rollback failure makes that eviction mandatory
      // for a NON-switch candidate too: the half-switched live session
      // no longer matches any durable row, so it must not stay attached
      // in `attached`/`foreignToChild`/`sessionBridge`.
      if (isSwitch || rollbackReason !== undefined) {
        evictForeignBinding(runtime, created.sessionId, childSessionID, effectiveAccountId, true)
        runtime.enginePool.unbindHost(hostSessionId, created.sessionId, servingSlot.accountKey)
        journal(runtime, {
          event: isSwitch ? "evicted-switch-candidate" : "evicted-failed-init-session",
          session: childSessionID,
          foreignSession: created.sessionId,
          ...(rollbackReason === undefined ? {} : { reason: rollbackReason }),
        })
      }
      // A clean catalog refusal lands the durable `refused` outcome —
      // distinct from interrupted init (`pending`) and operational
      // failure (`creationRefusal`); the record stays usable for plain
      // continuation under the not-a-poison-pill contract (ND-29).
      const priorOwned = cursor.prior !== undefined && isOwnedTrajectoryBinding(cursor.prior) ? cursor.prior : fresh
      if (err instanceof CreationAdmissionRefusal) {
        const refused: OwnedTrajectoryBinding = { ...priorOwned, creationAdmission: "refused" }
        cursor.prior = refused
        await persistMint(refused).catch(() => { })
        throw err
      }
      const marked: OwnedTrajectoryBinding = {
        ...priorOwned,
        creationRefusal: `creation-admission-failed: ${err instanceof Error ? err.message : String(err)}${rollbackReason === undefined ? "" : `; failover rollback failed: ${rollbackReason}`}`,
      }
      cursor.prior = marked
      await persistMint(marked)
      if (rollbackReason !== undefined) {
        throw new Error(
          `native delegation: quota failover for ${childSessionID} could not restore its prior model/effort after a partial init write — refusing the half-switched session (${rollbackReason})`,
          { cause: err },
        )
      }
      throw err
    }
  }
  const catalogAfterInit = runtime.sessionCatalogs.getFor(effectiveAccountId, created.sessionId)
  const initModel = applied?.model ?? catalogAfterInit?.model?.currentValue
  const initThinking = applied?.thinking ?? catalogAfterInit?.thinking?.currentValue
  const currentTransportRef = initModel !== undefined
    ? (initThinking !== undefined ? `${initModel}#${initThinking}` : initModel)
    : requestedModel
  const admitted: OwnedTrajectoryBinding = {
    ...(applied === undefined ? fresh : { ...fresh, creationApplied: applied }),
    ...(quotaFailover === undefined ? {} : { quotaFailover }),
    creationAdmission: "admitted",
    ...(requestedModel === undefined ? {} : { creationTransportRef: requestedModel }),
    ...(currentTransportRef === undefined ? {} : { currentTransportRef }),
    ...(operatorSection === undefined ? {} : { operator: operatorSection }),
  }
  cursor.prior = admitted
  try {
    await persistMint(admitted)
  } catch (error) {
    if (isSwitch) {
      evictForeignBinding(runtime, created.sessionId, childSessionID, effectiveAccountId, true)
      runtime.enginePool.unbindHost(hostSessionId, created.sessionId, servingSlot.accountKey)
    }
    throw error
  }
  const effectiveModel = runtime.sessionCatalogs.getFor(effectiveAccountId, created.sessionId)?.model?.currentValue
  if (effectiveModel !== undefined) {
    const recheck = await runtime.switchSupport.seedContextBound(childSessionID, effectiveModel, prefetchedCreationPolicy?.policy, effectiveAccountId)
    const estimate = Math.ceil(plan.text.length / 4)
    if (recheck !== undefined && estimate > recheck.tokens) {
      if (isSwitch) {
        evictForeignBinding(runtime, created.sessionId, childSessionID, effectiveAccountId, true)
        runtime.enginePool.unbindHost(hostSessionId, created.sessionId, servingSlot.accountKey)
        await runtime.options.storage.remove(pendingSwitchKey).catch(() => { })
        journal(runtime, { event: "evicted-switch-candidate", session: childSessionID, foreignSession: created.sessionId })
      } else {
        const refused: OwnedTrajectoryBinding = { ...admitted, creationAdmission: "refused" }
        cursor.prior = refused
        await persistMint(refused).catch(() => { })
      }
      journal(runtime, {
        event: "paused",
        reason: `oversized-transcript-seed-${recheck.source}-post-admission`,
        session: childSessionID,
        estimate,
        bound: recheck.tokens,
      })
      throw new Error(`native delegation: transcript seed for ${childSessionID} is ~${estimate} tokens against the confirmed model's ${recheck.tokens}-token ${recheck.source} bound — paused after admission, prior trajectory preserved`)
    }
  }
  const boundSelection = boundSelectionFor(runtime, created.sessionId, effectiveAccountId, true)
  let freshBridge: OwnedTrajectoryBinding["bridge"]
  try {
    freshBridge = isBridgeEnabled(runtime.options.bridge) ? (admitted.bridge ?? (await mintBridgeGrant(runtime, childSessionID, boundSelection))) : admitted.bridge
  } catch (error) {
    if (isSwitch) {
      evictForeignBinding(runtime, created.sessionId, childSessionID, effectiveAccountId, true)
      runtime.enginePool.unbindHost(hostSessionId, created.sessionId, servingSlot.accountKey)
    }
    throw error
  }
  const seeded = bridgeSeedText(runtime, freshBridge, childSessionID, opened.deliveryText, boundSelection, {
    suppressInstructions: mcp.bridge !== undefined,
  })
  const sourceDispositions = ownedBound?.inputDispositions ?? opened.forkedFrom?.inputDispositions
  const retainedDispositions: Record<string, NonNullable<OwnedTrajectoryBinding["inputDispositions"]>[string]> = {}
  if (sourceDispositions !== undefined) {
    for (const id of effectiveConsumedInputs) {
      const d = sourceDispositions[id]
      if (d !== undefined && d !== "completed") retainedDispositions[id] = d
    }
  }
  const sentHarnessPolicy = opened.upgradedFrom !== undefined && admitted.harnessPolicy !== undefined
    ? { ...admitted.harnessPolicy, upgradedFrom: opened.upgradedFrom }
    : admitted.harnessPolicy
  const harnessPolicyUpgrade = opened.upgradedFrom !== undefined && sentHarnessPolicy !== undefined
    ? { realpath: sentHarnessPolicy.acpBinary.realpath, fromSha256: opened.upgradedFrom.sha256, toSha256: sentHarnessPolicy.acpBinary.sha256 }
    : undefined
  const effectiveOperatorDelivery =
    opened.deliveryOperatorDelivery ?? plan.operatorDelivery ?? (operatorDeliveredViaMeta ? { digest: operatorSection.digest } : undefined)
  const sentAdmitted: OwnedTrajectoryBinding = hasPendingForkOverride
    ? (() => {
        const { baselineModeId: _pendingBaseline, ...rest } = admitted
        return { ...rest, scopePolicy: admittedPolicy, ...(baselineModeId === undefined ? {} : { baselineModeId }) }
      })()
    : admitted
  return {
    sent: {
      ...sentAdmitted, turn: 1, phase: "sent", digest, sentText: seeded.text, consumedInputs: effectiveConsumedInputs,
      ...(sentHarnessPolicy === undefined ? {} : { harnessPolicy: sentHarnessPolicy }),
      ...(Object.keys(retainedDispositions).length === 0 ? {} : { inputDispositions: retainedDispositions }),
      ...(effectiveCatchUpRows === undefined || effectiveCatchUpRows.length === 0 ? {} : { catchUpRows: effectiveCatchUpRows }),
      roleDelivery: plan.roleDelivery,
      ...(effectiveOperatorDelivery === undefined ? {} : { operatorDelivery: effectiveOperatorDelivery }),
      ...(seeded.bridge === undefined ? {} : { bridge: seeded.bridge }),
    },
    prior: admitted,
    effectiveModel,
    text: seeded.text,
    ...(opened.deliveryReplayedInputs === undefined ? {} : { replayedInputs: opened.deliveryReplayedInputs }),
    ...(harnessPolicyUpgrade === undefined ? {} : { harnessPolicyUpgrade }),
  }
  } catch (error) {
    await closeOpenedMcp()
    throw error
  }
}
