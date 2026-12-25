import { configFrameOrder, type ConfigOption } from "../../acp"
import { isCleanNonModeConfigOptionsAck } from "../../acp-legacy-writes"
import { decodeConfigOptionsResponse, executeConfirmedConfigWrite, findCatalogFacet, hasAmbiguousDuplicateConfigOption, validateDecodedTargetOption, type ForeignSessionCatalog } from "../../acp-session-core"
import { evaluateVendorPlanModeStage, isModeMatching, isPlanAgentScope, isPrimaryExecuteAgent, modeCandidateList, modesMatch, withVendorPlanModeCoverage, type AdmittedPermissionModeSelection } from "../../core/mode-policy"
import { evaluateAskingCoverageSupport, INTERACTIVE_ASK_CLASSES, withAskingModeCoverage, withBridgeSubagentCoverage, withDenyOnlyModeCoverage, type NativeForeignCoverage, type NativeScopePolicy, type NativeSessionParentage } from "../../core/permission-policy"
import { assertDelegatedMode, resolveProfileMode, type HarnessProfile } from "../../harness-profile"
import { recordCatalogObservation } from "./catalog-evidence"
import { type ModeObservationSource, emptySessionCatalog, adoptWriteResponse, invalidatePermissionValue, noteModeObservation, wasAppliedOnReceipt } from "./catalog-state"
import { type RuntimeServingSession, terminalForeignFailure } from "./engine-session"
import { journal } from "./journal"
import { mapGet, mapHas, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

interface PermissionsFacetAssertion { readonly id: string; readonly value: string }

const follows = (later: number | undefined, earlier: number | undefined): boolean => later !== undefined && earlier !== undefined && later > earlier

interface BypassAssertionTarget {
  readonly restoreFromPlan: boolean
  readonly restoringBaseline: boolean
  readonly targetAssertedMode: string
  readonly targetModeCandidates: readonly string[] | undefined
}

type BaselineModeProfile = Pick<
  HarnessProfile,
  "planMode" | "planModes" | "delegatedMode" | "delegatedModes" | "askingMode" | "askingModes" | "permissionMetadata"
>

export const nonExecuteBaselineCandidates = (profile: BaselineModeProfile): readonly string[] => {
  const meta = profile.permissionMetadata
  const delegated = modeCandidateList(profile.delegatedMode, profile.delegatedModes)
  const askingOnly = modeCandidateList(meta?.askingPosture.kind === "mode" ? meta.askingPosture.askingMode : profile.askingMode, meta?.askingPosture.kind === "mode" ? meta.askingPosture.askingModes : profile.askingModes)
    .filter((mode) => !isModeMatching(mode, delegated))
  return modeCandidateList(profile.planMode, [
    ...(profile.planModes ?? []),
    ...(meta?.readOnlyQaModes ?? []),
    ...(meta?.askingPosture.kind === "none" ? (meta.askingPosture.readOnlyQa?.modes ?? []) : []),
    ...askingOnly,
  ])
}

export const resolveBypassAssertionTarget = (input: {
  readonly freshTrajectory: boolean
  readonly parentage: Exclude<NativeSessionParentage, { kind: "unknown" }>["kind"]
  readonly priorScopePolicy: NativeScopePolicy | undefined
  readonly priorBaselineModeId: string | undefined
  readonly currentAgent: string | undefined
  readonly liveCurrentModeId?: string
  readonly profile: BaselineModeProfile
  readonly harnessOwnedPolicy: boolean
  readonly permissionSelection: AdmittedPermissionModeSelection
  readonly modeDerivation?: { readonly edit: "allow" | "ask" | "deny" }
}): BypassAssertionTarget => {
  const { permissionSelection: selection } = input
  const planCandidates = modeCandidateList(input.profile.planMode, input.profile.planModes)
  const nonExecuteCandidates = nonExecuteBaselineCandidates(input.profile)
  const liveInPlanMode = input.liveCurrentModeId !== undefined && isModeMatching(input.liveCurrentModeId, planCandidates)
  const priorWasPlan = isPlanAgentScope(input.priorScopePolicy)
  const priorExecuteBaseline =
    input.priorBaselineModeId !== undefined && !isModeMatching(input.priorBaselineModeId, nonExecuteCandidates)
  const restoreFromPlan =
    input.parentage === "root" &&
    input.currentAgent !== undefined &&
    isPrimaryExecuteAgent(input.currentAgent) &&
    ((!input.freshTrajectory && priorWasPlan) || (liveInPlanMode && (priorWasPlan || priorExecuteBaseline)))
  const delegatedCandidates = modeCandidateList(input.profile.delegatedMode, input.profile.delegatedModes)
  const restoreBaseline = !input.freshTrajectory && priorExecuteBaseline ? input.priorBaselineModeId : undefined
  const restoringBaseline =
    restoreFromPlan &&
    selection.kind === "delegated" &&
    (input.harnessOwnedPolicy ||
      (input.modeDerivation !== undefined
        ? input.modeDerivation.edit === "allow"
        : isModeMatching(selection.mode, delegatedCandidates)))
  return {
    restoreFromPlan,
    restoringBaseline,
    targetAssertedMode: restoringBaseline ? (restoreBaseline ?? input.profile.delegatedMode) : selection.mode,
    targetModeCandidates: restoringBaseline ? (restoreBaseline !== undefined ? [restoreBaseline] : delegatedCandidates) : selection.modeCandidates,
  }
}

const livePermissionsFacetOf = (
  catalog: ForeignSessionCatalog | undefined,
  profile: HarnessProfile,
): { readonly optionId: string; readonly type?: string; readonly currentValue?: string; readonly values: readonly string[] } | undefined => {
  if (catalog === undefined) return undefined
  if (catalog.permissions !== undefined) return catalog.permissions
  const raw = findCatalogFacet(catalog.rawConfigOptions, "permissions", profile)
  if (raw === undefined) return undefined
  return {
    optionId: raw.id,
    ...(raw.type === undefined ? {} : { type: raw.type }),
    ...(raw.currentValue === undefined ? {} : { currentValue: raw.currentValue }),
    values: (raw.options ?? []).map((opt) => opt.value),
  }
}

export const verifyLivePermissionPosture = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  input: { readonly selection: AdmittedPermissionModeSelection },
  accountId?: string,
  scoped = accountId !== undefined,
): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly detail: string } => {
  const { selection } = input
  if (selection.kind === "delegated") return { ok: true }
  const profile = runtime.options.profile
  const metadata = profile.permissionMetadata
  const catalog = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)
  const availableModeIds = catalog?.mode?.availableModeIds
  if (selection.kind === "plan") {
    const planMode = metadata?.planMode ?? profile.planMode
    const planModes = metadata?.planModes ?? profile.planModes
    const stage2 = evaluateVendorPlanModeStage({
      harness: profile.id,
      ...(planMode === undefined ? {} : { planMode }),
      ...(planModes === undefined ? {} : { planModes }),
      permissionMediationAvailable: runtime.fsCapable && runtime.options.permissionBridge !== undefined,
      availableModeIds: availableModeIds ?? [],
    })
    return stage2.kind === "admitted" ? { ok: true } : { ok: false, reason: stage2.reason, detail: stage2.detail }
  }
  if (selection.kind === "read-only-mode") {
    const matched = availableModeIds !== undefined
      ? resolveProfileMode(availableModeIds, selection.mode, selection.modeCandidates)
      : undefined
    return matched !== undefined
      ? { ok: true }
      : {
          ok: false,
          reason: "asking-mode-unadvertised",
          detail: `${profile.id} live session does not advertise ${selection.mode} mode for read-only Q&A (asking-mode-unadvertised)`,
        }
  }
  const facet = selection.permissionsFacet
  if (facet !== undefined) {
    const liveFacet = livePermissionsFacetOf(catalog, profile)
    if (liveFacet === undefined || liveFacet.optionId !== facet.id || !liveFacet.values.includes(facet.value)) {
      return {
        ok: false,
        reason: "asking-permissions-facet-unadvertised",
        detail: `${profile.id} live session omits required permissions facet ${facet.id}=${facet.value} needed for host-mediated ask coverage`,
      }
    }
  }
  const mode = availableModeIds !== undefined && availableModeIds.length > 0
    ? (resolveProfileMode(availableModeIds, selection.mode, selection.modeCandidates) ?? selection.mode)
    : selection.mode
  const support = evaluateAskingCoverageSupport({
    harness: profile.id,
    metadata,
    mode,
    permissionMediationAvailable: true,
    ...(availableModeIds === undefined && facet === undefined ? {} : { availableModeIds: availableModeIds ?? [] }),
    ...(facet === undefined ? {} : { permissionsFacetValue: facet.value }),
  })
  return support.kind === "supported"
    ? { ok: true }
    : {
        ok: false,
        reason: support.reason,
        detail: support.reason === "asking-mode-unadvertised"
          ? `${profile.id} live session does not advertise ${mode} mode (${support.reason})`
          : `${profile.id} live session cannot satisfy asking posture (${support.reason})`,
      }
}

export const buildScopedCoverage = (
  runtime: ProviderRuntime,
  input: {
    readonly selection: AdmittedPermissionModeSelection
    readonly availableModes: readonly string[] | undefined
    readonly liveCatalog: ForeignSessionCatalog | undefined
    readonly autoBridgeReady: boolean
    readonly grantEnabled: boolean
  },
) => (coverage: NativeForeignCoverage | undefined): NativeForeignCoverage | undefined => {
  const { selection } = input
  const profile = runtime.options.profile
  const metadata = profile.permissionMetadata
  const permissionMediationAvailable = runtime.options.permissionBridge !== undefined
  const withPlan = selection.kind === "plan"
    ? withVendorPlanModeCoverage(coverage, { harness: profile.id, verdict: selection.planVerdict })
    : coverage
  // Pre-spawn candidates stay provisional until verifyLivePermissionPosture runs after session/new.
  const resolvedMode = input.availableModes?.length
    ? (resolveProfileMode(input.availableModes, selection.mode, selection.modeCandidates) ?? selection.mode)
    : selection.mode
  const stageAvailableModes =
    input.availableModes ?? (selection.kind === "asking" ? modeCandidateList(resolvedMode, profile.askingModes) : undefined)
  const permissionsFacet = selection.kind === "asking" ? selection.permissionsFacet : undefined
  const stagePermissionsFacet = (() => {
    if (permissionsFacet === undefined) return undefined
    if (input.liveCatalog === undefined) return permissionsFacet
    const live = livePermissionsFacetOf(input.liveCatalog, profile)
    return live !== undefined && live.optionId === permissionsFacet.id && live.values.includes(permissionsFacet.value)
      ? permissionsFacet
      : undefined
  })()
  const withAsking = withAskingModeCoverage(
    withBridgeSubagentCoverage(withPlan, {
      bridgeOptionEnabled:
        runtime.options.bridge === true || runtime.options.bridge === "same-provider" || input.autoBridgeReady,
      grantEnabled: input.grantEnabled,
    }),
    selection.kind === "asking"
      ? {
          harness: profile.id,
          metadata,
          mode: resolvedMode,
          provisional: input.availableModes === undefined,
          actions: permissionMediationAvailable ? INTERACTIVE_ASK_CLASSES : ["edit"],
          denyInterception: false,
          ...(stageAvailableModes === undefined ? {} : { availableModeIds: stageAvailableModes }),
          ...(stagePermissionsFacet === undefined ? {} : { permissionsFacet: stagePermissionsFacet }),
        }
      : undefined,
  )
  return withDenyOnlyModeCoverage(withAsking, {
    harness: profile.id,
    selection,
    ...(metadata === undefined ? {} : { metadata }),
  })
}

// Effective delegated mode policy and provenance (journal `policy_provenance`).
type BypassPolicyProvenance =
  | { readonly kind: "observed"; readonly source: ModeObservationSource }
  | { readonly kind: "acknowledged"; readonly via: "session/set_mode" }
  | { readonly kind: "harness-owned" }

// Observed current mode or valid `session/set_mode` ack; undefined requires wire proof.
const bypassEvidence = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  delegatedMode: string,
  accountId?: string,
  scoped = accountId !== undefined,
): BypassPolicyProvenance | undefined => {
  const entry = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)
  if (entry?.mode === undefined) return undefined
  const prov = mapGet(runtime.modeProvenance, foreignSessionID, accountId, scoped)
  if (prov?.acknowledged !== undefined && prov.acknowledgedMode !== undefined) {
    return modesMatch(prov.acknowledgedMode, delegatedMode) ? { kind: "acknowledged", via: prov.acknowledged } : undefined
  }
  if (entry.mode.currentModeId !== undefined && modesMatch(entry.mode.currentModeId, delegatedMode)) {
  // Observed mode values are authoritative; fallback is only the weakest pairing.
    return { kind: "observed", source: prov?.source ?? "session/load" }
  }
  return undefined
}

// Confirmed-write executor handles session/set_mode and set_config_option with
// unsupported-method fallback; harness-owned admissions skip mode writes.
export const assertBypass = async (
  runtime: ProviderRuntime,
  session: Pick<RuntimeServingSession, "provenance" | "setConfigOption">,
  hostSessionId: string,
  foreignSessionID: string,
  delegatedMode: string,
  harnessOwned: boolean,
  options?: {
    readonly forceModeRestore?: boolean
    readonly restricted?: boolean
    readonly modeCandidates?: readonly string[]
    readonly permissionsFacet?: PermissionsFacetAssertion
    readonly onConfirmed?: (verify: () => void, confirmedMode: string) => void
    readonly accountId?: string
    readonly scoped?: boolean
  },
): Promise<BypassPolicyProvenance> => {
  const effectiveScoped = options?.scoped ?? options?.accountId !== undefined
  const accountId = options?.accountId
  const facet = options?.permissionsFacet
  if (harnessOwned && options?.forceModeRestore !== true && facet === undefined) return { kind: "harness-owned" }
  let lastResponse: unknown
  const sendConfig = async (
    sessionId: string,
    configId: string,
    value: string | boolean,
    route: "mode" | "option",
  ): Promise<unknown> => {
    lastResponse = undefined
    await session.setConfigOption(
      hostSessionId,
      typeof value === "boolean"
        ? { sessionId, configId, type: "boolean", value }
        : { sessionId, configId, type: "id", value },
      { route, observe: (response) => { lastResponse = response } },
    )
    return lastResponse
  }
  const assertPermissionsFacet = async (): Promise<void> => {
    if (facet === undefined) return
    const before = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped)
    const live = livePermissionsFacetOf(before, runtime.options.profile)
    if (live === undefined || live.optionId !== facet.id || !live.values.includes(facet.value)) {
      throw new Error(`foreign session does not advertise permissions option ${facet.id}=${facet.value}`)
    }
    if (live.currentValue === facet.value) return
    const wireValue: string | boolean =
      live.type === "boolean" && (facet.value === "true" || facet.value === "false") ? facet.value === "true" : facet.value
    const priorMode = mapGet(runtime.modeProvenance, foreignSessionID, accountId, effectiveScoped)
    const observed = await sendConfig(foreignSessionID, live.optionId, wireValue, "option")
    const decoded = decodeConfigOptionsResponse(observed, { mode: "resilient" })
    if (decoded.kind === "malformed") throw new Error(`permissions option ${facet.id} write returned malformed configOptions: ${decoded.detail}`)
    if (decoded.kind === "options") {
      const target = validateDecodedTargetOption(observed, decoded, facet.id)
      if (!target.ok || target.option.currentValue !== facet.value) {
        throw new Error(`permissions option ${facet.id} write did not confirm "${facet.value}" (${target.ok ? `observed "${target.option.currentValue ?? "unknown"}"` : target.detail})`)
      }
      if (wasAppliedOnReceipt(observed)) return
      const latestOptions = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped)?.rawConfigOptions
      if (latestOptions === undefined) throw new Error(`permissions option ${facet.id} lost its attachment`)
      const mode = mapGet(runtime.modeProvenance, foreignSessionID, accountId, effectiveScoped)
      const replyOrder = configFrameOrder(observed)
      if (mode?.source === "current_mode_update" && mode.observation !== priorMode?.observation &&
        !follows(replyOrder, mode.frameOrder)) return
      if (latestOptions !== before?.rawConfigOptions && !follows(replyOrder, configFrameOrder(latestOptions))) return
      adoptWriteResponse(runtime, foreignSessionID, decoded.configOptions, accountId, effectiveScoped)
      recordCatalogObservation(runtime, "session/set_config_option", session, foreignSessionID, mapGet(runtime.foreignToChild, foreignSessionID, accountId, effectiveScoped), { configOptions: decoded.configOptions }, new Date().toISOString(), accountId, effectiveScoped)
      return
    }
    const latest = livePermissionsFacetOf(mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped), runtime.options.profile)
    if (latest?.optionId !== facet.id || latest.currentValue !== facet.value) {
      throw new Error(`permissions option ${facet.id} write "${facet.value}" was not confirmed on the wire (observed "${latest?.currentValue ?? "unknown"}")`)
    }
  }
  try {
    const entry = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped)
    const availableModes = entry?.mode?.availableModeIds ?? []
    const observedMode = entry?.mode?.currentModeId
    const meta = runtime.options.profile.permissionMetadata
    const restricted = options?.restricted === true
    const autoApproving = meta?.autoApprovingModes ?? []
    const candidates = options?.modeCandidates === undefined || !restricted
      ? options?.modeCandidates
      : options.modeCandidates.filter((mode) => !isModeMatching(mode, autoApproving))
    const keepObserved = options?.forceModeRestore !== true && observedMode !== undefined &&
      candidates !== undefined && availableModes.some((id) => modesMatch(id, observedMode)) && isModeMatching(observedMode, candidates)
    const targetMode = (keepObserved ? observedMode : resolveProfileMode(availableModes, delegatedMode, candidates)) ?? delegatedMode
    if (restricted && isModeMatching(targetMode, autoApproving) && !isModeMatching(targetMode, meta?.delegatedMode)) {
      throw new Error(`restricted delegated route refuses auto-approving mode '${targetMode}'`)
    }
    // Mode catalog must advertise the target mode before any write.
    assertDelegatedMode(runtime.options.profile, availableModes, targetMode)
    const confirmedPosture = (): BypassPolicyProvenance => {
      const latest = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped)
      const evidence = bypassEvidence(runtime, foreignSessionID, targetMode, accountId, effectiveScoped)
      if (evidence === undefined || !latest?.mode?.availableModeIds.some((id) => modesMatch(id, targetMode))) {
        throw new Error(`foreign session no longer confirms mode ${targetMode}`)
      }
      if (facet === undefined) return evidence
      const current = livePermissionsFacetOf(latest, runtime.options.profile)
      if (current?.optionId !== facet.id || current.currentValue !== facet.value || !current.values.includes(facet.value)) {
        throw new Error(`permissions option ${facet.id}=${facet.value} no longer confirmed for mode ${targetMode}`)
      }
      return evidence
    }
    const confirmPosture = async (): Promise<BypassPolicyProvenance> => {
      if (facet !== undefined) await assertPermissionsFacet()
      const evidence = confirmedPosture()
      const modes = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped)?.mode?.availableModeIds ?? []
      const confirmedMode = modes.find((id) => id.trim() === targetMode) ?? modes.find((id) => modesMatch(id, targetMode)) ?? targetMode
      options?.onConfirmed?.(confirmedPosture, confirmedMode)
      return evidence
    }
    const existing = bypassEvidence(runtime, foreignSessionID, targetMode, accountId, effectiveScoped)
    if (existing !== undefined) return await confirmPosture()
    const provenanceBefore = mapGet(runtime.modeProvenance, foreignSessionID, accountId, effectiveScoped)
    const inputCatalog = entry ?? emptySessionCatalog()
    const unconfirmed = invalidatePermissionValue(inputCatalog)
    if (unconfirmed !== inputCatalog) {
      mapSet(runtime.sessionCatalogs, foreignSessionID, unconfirmed, accountId, effectiveScoped)
    }
    const writeCatalog =
      provenanceBefore?.acknowledged !== undefined &&
      provenanceBefore.acknowledgedMode !== undefined &&
      inputCatalog.mode !== undefined &&
      (inputCatalog.mode.currentModeId === undefined ||
        !modesMatch(inputCatalog.mode.currentModeId, provenanceBefore.acknowledgedMode))
        ? { ...inputCatalog, mode: { ...inputCatalog.mode, currentModeId: provenanceBefore.acknowledgedMode } }
        : inputCatalog
    let setModeNonModeOptions: readonly ConfigOption[] | undefined
    const outcome = await executeConfirmedConfigWrite({
      engine: {
        setMode: async (sessionId, modeId) => {
          setModeNonModeOptions = undefined
          const response = await sendConfig(sessionId, "mode", modeId, "mode")
          const decoded = decodeConfigOptionsResponse(response, { mode: "resilient" })
          if (decoded.kind === "options" && hasAmbiguousDuplicateConfigOption(decoded)) {
            throw new Error("session/set_mode returned ambiguous duplicate configOptions")
          }
          if (isCleanNonModeConfigOptionsAck(response, decoded, writeCatalog.mode?.optionId ?? "mode", runtime.options.profile)) {
            setModeNonModeOptions = decoded.configOptions
            return {}
          }
          return response
        },
        setConfigOption: (sessionId, configId, value) => sendConfig(sessionId, configId, value, "option"),
      },
      sessionId: foreignSessionID,
      profile: runtime.options.profile,
      catalog: writeCatalog,
      desired: {},
      requireBypass: { bypassModeIds: [targetMode] },
      // Dropped catalog means the attachment was recycled or re-bound.
      isCurrent: () => mapHas(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped),
    })
    if (outcome.kind === "unconfirmed") {
      // Rethrow typed rpc cause so foreign error metadata survives (ND-22).
      if (outcome.cause !== undefined) throw outcome.cause
      throw new Error(
        `${outcome.detail} (stage ${outcome.stage}, ${outcome.reason}` +
        `${outcome.requestedValue === undefined ? "" : `, requested ${JSON.stringify(outcome.requestedValue)}`}` +
        `${outcome.observedValue === undefined ? "" : `, observed ${JSON.stringify(outcome.observedValue)}`}` +
        `${outcome.availableValues.length === 0 ? "" : `, advertised ${outcome.availableValues.join(", ")}`})`,
      )
    }
    if (outcome.kind !== "confirmed") {
      throw new Error(`delegated mode ${targetMode} write reported ${outcome.kind} — the attachment moved during the policy write`)
    }
    // Tagged post-write mode reports override the write response (ignore mid-write load).
    const provenanceAfter = mapGet(runtime.modeProvenance, foreignSessionID, accountId, effectiveScoped)
    const latest = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped)
    if (latest === undefined) throw new Error(`mode ${targetMode} lost its attachment`)
    const latestMode = latest.mode
    const notifiedDuringWrite = latest.rawConfigOptions !== inputCatalog.rawConfigOptions
    const replyOrder = configFrameOrder(lastResponse)
    const optionsOrder = configFrameOrder(latest.rawConfigOptions)
    const modeOrder = provenanceAfter?.source === "current_mode_update" ? provenanceAfter.frameOrder : optionsOrder
    const newerObservation = provenanceAfter !== undefined &&
      provenanceAfter.observation !== provenanceBefore?.observation &&
      provenanceAfter.source !== "session/load" &&
      !follows(replyOrder, modeOrder)
    const appliedOnReceipt = wasAppliedOnReceipt(lastResponse)
    const responseObservedMode = appliedOnReceipt && outcome.bypass?.evidence === "observed"
    if (newerObservation || responseObservedMode) {
      if (latestMode?.currentModeId === undefined || !modesMatch(latestMode.currentModeId, targetMode)) {
        throw new Error(`foreign session reported mode '${latestMode?.currentModeId ?? "unknown"}' after the ${targetMode} write`)
      }
      return await confirmPosture()
    }
    // An empty mode ack updates the mode view but carries no new permission evidence.
    const appliedOptions = outcome.catalog.rawConfigOptions !== writeCatalog.rawConfigOptions
      ? outcome.catalog.rawConfigOptions
      : !appliedOnReceipt ? setModeNonModeOptions : undefined
    if (appliedOptions !== undefined) {
      if (notifiedDuringWrite && !follows(replyOrder, optionsOrder)) {
        throw new Error(`mode ${targetMode} confirmation superseded by new options${facet === undefined ? "" : ` for ${facet.id}`}`)
      }
      adoptWriteResponse(runtime, foreignSessionID, appliedOptions, accountId, effectiveScoped)
      recordCatalogObservation(
        runtime,
        "session/set_config_option",
        session,
        foreignSessionID,
        mapGet(runtime.foreignToChild, foreignSessionID, accountId, effectiveScoped),
        { configOptions: appliedOptions },
        new Date().toISOString(),
        accountId,
        effectiveScoped,
      )
    } else if (!appliedOnReceipt && notifiedDuringWrite && !follows(optionsOrder, replyOrder)) {
      mapSet(runtime.sessionCatalogs, foreignSessionID, invalidatePermissionValue(latest), accountId, effectiveScoped)
    }
    if (outcome.bypass?.evidence === "observed") {
      // The confirming observation arrived on the write's own response.
      const source = outcome.appliedWrites.find((write) => write.role === "mode")?.method ?? "session/set_config_option"
      noteModeObservation(runtime, foreignSessionID, source, accountId, effectiveScoped)
      return await confirmPosture()
    }
    if (
      meta?.requireObservedExitFromAuto === true && !isModeMatching(targetMode, meta.autoApprovingModes) &&
      (latestMode?.currentModeId === undefined || (!modesMatch(latestMode.currentModeId, targetMode) && isModeMatching(latestMode.currentModeId, meta.autoApprovingModes)))
    ) {
      throw new Error(`foreign session did not confirm leaving auto-approving mode '${latestMode?.currentModeId ?? "unknown"}' for '${targetMode}'`)
    }
    if (provenanceAfter !== undefined) {
      mapSet(runtime.modeProvenance, foreignSessionID, { ...provenanceAfter, acknowledged: "session/set_mode", acknowledgedMode: targetMode }, accountId, effectiveScoped)
    } else {
      mapSet(runtime.modeProvenance, foreignSessionID, { source: "session/set_mode", observation: ++runtime.modeObservationSeq, acknowledged: "session/set_mode", acknowledgedMode: targetMode }, accountId, effectiveScoped)
    }
    return await confirmPosture()
  } catch (error) {
    const message = `native delegation: ${delegatedMode} policy failed for foreign session ${foreignSessionID}: ${error instanceof Error ? error.message : String(error)}`
    journal(runtime, {
      event: "session-policy-error",
      childSession: mapGet(runtime.foreignToChild, foreignSessionID, accountId, effectiveScoped) ?? null,
      foreignSession: foreignSessionID,
      message,
    })
    if (terminalForeignFailure(error, runtime.options.profile.crossAccountLoadPatterns)) throw error
    throw new Error(message)
  }
}
