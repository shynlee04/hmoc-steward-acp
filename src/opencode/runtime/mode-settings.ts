import {
  decodeConfigOptionsResponse,
  executeConfirmedConfigWrite,
  findCatalogFacet,
  type ForeignSessionCatalog,
} from "../../acp-session-core"
import {
  isModeMatching,
  isPlanAgentScope,
  isPrimaryExecuteAgent,
  modeCandidateList,
  withVendorPlanModeCoverage,
} from "../../core/mode-policy"
import {
  evaluateAskingCoverageSupport,
  INTERACTIVE_ASK_CLASSES,
  withAskingModeCoverage,
  withBridgeSubagentCoverage,
  type NativeForeignCoverage,
  type NativeScopePolicy,
} from "../../core/permission-policy"
import { assertDelegatedMode, resolveProfileMode, type HarnessProfile } from "../../harness-profile"
import { recordCatalogObservation } from "./catalog-evidence"
import { type ModeObservationSource, emptySessionCatalog, adoptWriteResponse, noteModeObservation } from "./catalog-state"
import { type RuntimeServingSession, terminalForeignFailure } from "./engine-session"
import { journal } from "./journal"
import { mapGet, mapHas, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

export interface PermissionsFacetAssertion {
  readonly id: string
  readonly value: string
}

interface BypassAssertionTarget {
  readonly restoreFromPlan: boolean
  readonly targetAssertedMode: string
  readonly targetModeCandidates: readonly string[] | undefined
}

export const resolveBypassAssertionTarget = (input: {
  readonly freshTrajectory: boolean
  readonly priorScopePolicy: NativeScopePolicy | undefined
  readonly priorBaselineModeId: string | undefined
  readonly currentAgent: string | undefined
  readonly profile: Pick<HarnessProfile, "planMode" | "planModes" | "delegatedMode" | "delegatedModes">
  readonly harnessOwnedPolicy: boolean
  readonly assertedMode: string
  readonly modeCandidates?: readonly string[]
  readonly derivedRegime?: "delegated" | "asking" | "plan"
  readonly modeDerivation?: { readonly edit: "allow" | "ask" | "deny" }
}): BypassAssertionTarget => {
  const restoreFromPlan =
    !input.freshTrajectory &&
    isPlanAgentScope(input.priorScopePolicy) &&
    input.currentAgent !== undefined &&
    isPrimaryExecuteAgent(input.currentAgent)
  const planCandidates = modeCandidateList(input.profile.planMode, input.profile.planModes)
  const delegatedCandidates = modeCandidateList(input.profile.delegatedMode, input.profile.delegatedModes)
  const restoreBaseline =
    input.priorBaselineModeId !== undefined && !isModeMatching(input.priorBaselineModeId, planCandidates)
      ? input.priorBaselineModeId
      : undefined
  const restoringBaseline =
    restoreFromPlan &&
    (input.harnessOwnedPolicy ||
      (input.derivedRegime !== "asking" &&
        (input.modeDerivation !== undefined
          ? input.modeDerivation.edit === "allow"
          : isModeMatching(input.assertedMode, delegatedCandidates))))
  return {
    restoreFromPlan,
    targetAssertedMode: restoringBaseline
      ? (restoreBaseline ?? input.profile.delegatedMode)
      : input.assertedMode,
    targetModeCandidates: restoringBaseline
      ? (restoreBaseline !== undefined ? [restoreBaseline] : delegatedCandidates)
      : input.modeCandidates,
  }
}

const livePermissionsFacetOf = (
  catalog: ForeignSessionCatalog | undefined,
  profile: HarnessProfile,
): { readonly optionId: string; readonly currentValue?: string; readonly values: readonly string[] } | undefined => {
  if (catalog === undefined) return undefined
  if (catalog.permissions !== undefined) return catalog.permissions
  const raw = findCatalogFacet(catalog.rawConfigOptions, "permissions", profile)
  if (raw === undefined) return undefined
  return {
    optionId: raw.id,
    ...(raw.currentValue === undefined ? {} : { currentValue: raw.currentValue }),
    values: (raw.options ?? []).map((opt) => opt.value),
  }
}

export const verifyLiveAskingPosture = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  input: {
    readonly derivedRegime?: "delegated" | "asking" | "plan"
    readonly assertedMode?: string
    readonly permissionsFacet?: PermissionsFacetAssertion
  },
  accountId?: string,
  scoped = accountId !== undefined,
): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly detail: string } => {
  if (input.derivedRegime !== "asking") return { ok: true }
  const catalog = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)
  const availableModeIds = catalog?.mode?.availableModeIds ?? []
  const facet = input.permissionsFacet
  if (facet !== undefined) {
    const liveFacet = livePermissionsFacetOf(catalog, runtime.options.profile)
    if (liveFacet === undefined || liveFacet.optionId !== facet.id || !liveFacet.values.includes(facet.value)) {
      return {
        ok: false,
        reason: "asking-permissions-facet-unadvertised",
        detail:
          `${runtime.options.profile.id} live session omits required permissions facet ` +
          `${facet.id}=${facet.value} needed for host-mediated ask coverage`,
      }
    }
  }
  const mode = input.assertedMode ?? runtime.options.profile.askingMode ?? runtime.options.profile.delegatedMode
  const support = evaluateAskingCoverageSupport({
    harness: runtime.options.profile.id,
    mode,
    permissionMediationAvailable: true,
    availableModeIds,
    ...(facet === undefined ? {} : { permissionsFacetValue: facet.value }),
  })
  if (support.kind !== "supported") {
    return {
      ok: false,
      reason: support.reason,
      detail:
        support.reason === "asking-mode-unadvertised"
          ? `${runtime.options.profile.id} live session does not advertise ${mode} mode (${support.reason})`
          : `${runtime.options.profile.id} live session cannot satisfy asking posture (${support.reason})`,
    }
  }
  return { ok: true }
}

export const buildScopedCoverage = (
  runtime: ProviderRuntime,
  input: {
    readonly planTarget: boolean
    readonly regime: "delegated" | "asking" | "plan"
    readonly mode: string
    readonly availableModes: readonly string[] | undefined
    readonly liveCatalog: ForeignSessionCatalog | undefined
    readonly permissionsFacet: PermissionsFacetAssertion | undefined
    readonly autoBridgeReady: boolean
    readonly grantEnabled: boolean
  },
) => (coverage: NativeForeignCoverage | undefined): NativeForeignCoverage | undefined => {
  const permissionMediationAvailable = runtime.options.permissionBridge !== undefined
  const withPlan = input.planTarget
    ? withVendorPlanModeCoverage(coverage, {
        harness: runtime.options.profile.id,
        planMode: runtime.options.profile.planMode,
        ...(runtime.options.profile.planModes === undefined ? {} : { planModes: runtime.options.profile.planModes }),
        permissionMediationAvailable: runtime.fsCapable && permissionMediationAvailable,
        ...(input.availableModes === undefined ? {} : { availableModeIds: input.availableModes }),
      })
    : coverage
  // Pre-spawn there is no live catalog to read modes from, so profile
  // candidates stand in provisionally; verifyLiveAskingPosture re-checks
  // against the real advertised modes after session/new. The provisional
  // flag keeps that evidence honest instead of claiming live verification.
  const stageAvailableModes =
    input.availableModes ??
    (input.regime === "asking" ? modeCandidateList(input.mode, runtime.options.profile.askingModes) : undefined)
  const provisionalModes = input.availableModes === undefined && input.regime === "asking"
  const stagePermissionsFacet = (() => {
    if (input.permissionsFacet === undefined) return undefined
    if (input.liveCatalog === undefined) return input.permissionsFacet
    const live = livePermissionsFacetOf(input.liveCatalog, runtime.options.profile)
    if (
      live === undefined ||
      live.optionId !== input.permissionsFacet.id ||
      !live.values.includes(input.permissionsFacet.value)
    ) {
      return undefined
    }
    return input.permissionsFacet
  })()
  return withAskingModeCoverage(
    withBridgeSubagentCoverage(withPlan, {
      bridgeOptionEnabled:
        runtime.options.bridge === true ||
        runtime.options.bridge === "same-provider" ||
        input.autoBridgeReady,
      grantEnabled: input.grantEnabled,
    }),
    input.regime === "asking"
      ? {
          harness: runtime.options.profile.id,
          mode: input.mode,
          // No-bridge drivers keep the intentionally narrow edit-only
          // channel (foreign asks still settle through the driver bridge);
          // the evaluator's mediation gate stays at its default here.
          provisional: provisionalModes,
          actions: permissionMediationAvailable ? INTERACTIVE_ASK_CLASSES : ["edit"],
          denyInterception: false,
          ...(stageAvailableModes === undefined ? {} : { availableModeIds: stageAvailableModes }),
          ...(stagePermissionsFacet === undefined ? {} : { permissionsFacet: stagePermissionsFacet }),
        }
      : undefined,
  )
}

// Effective delegated mode policy and its provenance, derived from the
// attachment's evidence: an observed current bypass value or a still-valid
// acknowledged switch. Undefined means policy is not established. This is
// the journal's `policy_provenance` vocabulary.
type BypassPolicyProvenance =
  | { readonly kind: "observed"; readonly source: ModeObservationSource }
  | { readonly kind: "acknowledged"; readonly via: "session/set_mode" }
  | { readonly kind: "harness-owned" }

// The driver-side read of the shared catalog + provenance: an observed
// current bypass value, or a still-valid `session/set_mode` acknowledgment
// riding the current observation. Undefined means policy is not
// established and the caller must prove it on the wire.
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
    return prov.acknowledgedMode === delegatedMode ? { kind: "acknowledged", via: prov.acknowledged } : undefined
  }
  if (entry.mode.currentModeId === delegatedMode) {
    // Mode evidence always pairs a provenance note; the fallback cannot
    // fire under the pairing invariant and stays the honest weakest claim.
    return { kind: "observed", source: prov?.source ?? "session/load" }
  }
  return undefined
}

// Delegated-mode policy proof (ADR-009): the shared confirmed-write
// executor drives the write — `session/set_mode` for modes-sourced
// catalogs, `session/set_config_option` for facet-sourced ones, with the
// proven unsupported-method fallback between them — then confirms bypass
// from the relearned catalog or the standard-ack. A tagged mode report
// that lands around the write stays the authoritative post-write state:
// it must itself report the delegated mode, else the policy fails.
// Decision 155: a Harness-owned admission (exact artifact qualification,
// no explicit restriction) writes no mode at all and reports the honest
// provenance instead of inventing observed/acknowledged evidence. The
// serving-identity gate is evaluated separately before every foreign touch;
// this flag carries that verdict for the current engine.
export const assertBypass = async (
  runtime: ProviderRuntime,
  session: Pick<RuntimeServingSession, "provenance" | "setConfigOption">,
  hostSessionId: string,
  foreignSessionID: string,
  delegatedMode: string,
  harnessOwned: boolean,
  options?: {
    readonly forceModeRestore?: boolean
    readonly modeCandidates?: readonly string[]
    readonly permissionsFacet?: PermissionsFacetAssertion
    readonly accountId?: string
    readonly scoped?: boolean
  },
): Promise<BypassPolicyProvenance> => {
  const effectiveScoped = options?.scoped ?? options?.accountId !== undefined
  const accountId = options?.accountId
  const facet = options?.permissionsFacet
  if (harnessOwned && options?.forceModeRestore !== true && facet === undefined) return { kind: "harness-owned" }
  const sendConfig = async (
    sessionId: string,
    configId: string,
    value: string,
    route: "mode" | "option",
  ): Promise<unknown> => {
    let observed: unknown
    await session.setConfigOption(
      hostSessionId,
      { sessionId, configId, type: "id", value },
      { route, observe: (response) => { observed = response } },
    )
    return observed
  }
  const assertPermissionsFacet = async (): Promise<void> => {
    if (facet === undefined) return
    const live = livePermissionsFacetOf(mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped), runtime.options.profile)
    if (live === undefined || live.optionId !== facet.id || !live.values.includes(facet.value)) {
      throw new Error(`foreign session does not advertise permissions option ${facet.id}=${facet.value}`)
    }
    if (live.currentValue === facet.value) return
    const observed = await sendConfig(foreignSessionID, live.optionId, facet.value, "option")
    const decoded = decodeConfigOptionsResponse(observed)
    if (decoded.kind === "malformed") {
      throw new Error(`permissions option ${facet.id} write returned malformed configOptions: ${decoded.detail}`)
    }
    if (decoded.kind === "options") {
      adoptWriteResponse(runtime, foreignSessionID, decoded.configOptions, accountId, effectiveScoped)
      recordCatalogObservation(
        runtime,
        "session/set_config_option",
        session,
        foreignSessionID,
        mapGet(runtime.foreignToChild, foreignSessionID, accountId, effectiveScoped),
        { configOptions: decoded.configOptions },
        new Date().toISOString(),
        accountId,
        effectiveScoped,
      )
      const after = livePermissionsFacetOf(mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped), runtime.options.profile)
      if (after?.currentValue !== facet.value) {
        throw new Error(`permissions option ${facet.id} reported "${after?.currentValue ?? "unknown"}" after writing "${facet.value}"`)
      }
      return
    }
    const latest = livePermissionsFacetOf(mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped), runtime.options.profile)
    if (latest?.currentValue !== facet.value) {
      throw new Error(
        `permissions option ${facet.id} write "${facet.value}" was not confirmed on the wire (observed "${latest?.currentValue ?? "unknown"}")`,
      )
    }
  }
  try {
    const entry = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped)
    const availableModes = entry?.mode?.availableModeIds ?? []
    const resolvedMode = resolveProfileMode(availableModes, delegatedMode, options?.modeCandidates)
    const targetMode = resolvedMode ?? delegatedMode
    // The mode catalog must exist AND advertise the delegated mode before
    // any write — the same visible refusal, sourced from the profile.
    assertDelegatedMode(runtime.options.profile, availableModes, targetMode)
    const existing = bypassEvidence(runtime, foreignSessionID, targetMode, accountId, effectiveScoped)
    if (existing !== undefined) {
      await assertPermissionsFacet()
      return existing
    }
    const provenanceBefore = mapGet(runtime.modeProvenance, foreignSessionID, accountId, effectiveScoped)
    const inputCatalog = entry ?? emptySessionCatalog()
    const writeCatalog =
      provenanceBefore?.acknowledged !== undefined &&
      provenanceBefore.acknowledgedMode !== undefined &&
      inputCatalog.mode !== undefined &&
      inputCatalog.mode.currentModeId !== provenanceBefore.acknowledgedMode
        ? { ...inputCatalog, mode: { ...inputCatalog.mode, currentModeId: provenanceBefore.acknowledgedMode } }
        : inputCatalog
    const outcome = await executeConfirmedConfigWrite({
      engine: {
        setMode: (sessionId, modeId) => sendConfig(sessionId, "mode", modeId, "mode"),
        setConfigOption: (sessionId, configId, value) => sendConfig(sessionId, configId, value, "option"),
      },
      sessionId: foreignSessionID,
      profile: runtime.options.profile,
      catalog: writeCatalog,
      desired: {},
      requireBypass: { bypassModeIds: [targetMode] },
      // A dropped catalog means the attachment was recycled or re-bound —
      // this write's session is stale.
      isCurrent: () => mapHas(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped),
    })
    if (outcome.kind === "unconfirmed") {
      // An rpc-failure outcome carries the original typed error — rethrow
      // it so the catch below applies the same terminal-verbatim /
      // wrap-the-rest contract the pre-shared-executor path had: foreign
      // fields (code/wireMessage/failureClass) survive on the surfaced
      // error instead of being flattened into a string (ND-22).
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
    // A tagged mode report around the write is the authoritative
    // post-write state and must itself confirm bypass (a load landing
    // mid-write is the attach window, not a tagged change).
    const provenanceAfter = mapGet(runtime.modeProvenance, foreignSessionID, accountId, effectiveScoped)
    const latestMode = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped)?.mode
    if (
      provenanceAfter !== undefined &&
      provenanceAfter.observation !== provenanceBefore?.observation &&
      provenanceAfter.source !== "session/load"
    ) {
      if (latestMode?.currentModeId !== targetMode) {
        throw new Error(`foreign session reported mode '${latestMode?.currentModeId ?? "unknown"}' after the ${targetMode} write`)
      }
      await assertPermissionsFacet()
      return { kind: "observed", source: provenanceAfter.source }
    }
    // Adopt the write response's complete-catalog relearn — the same
    // full-replacement carrier as `adoptWriteResponse`: facets it omitted
    // were removed on the wire, never resurrected (MH-28 P-2). A
    // modes-only acknowledgment run relearned nothing (same catalog
    // reference).
    if (outcome.catalog !== writeCatalog) {
      const notifiedDuringWrite =
        mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, effectiveScoped)?.rawConfigOptions !==
        inputCatalog.rawConfigOptions
      adoptWriteResponse(runtime, foreignSessionID, outcome.catalog.rawConfigOptions, accountId, effectiveScoped)
      if (!notifiedDuringWrite) {
        recordCatalogObservation(
          runtime,
          "session/set_config_option",
          session,
          foreignSessionID,
          mapGet(runtime.foreignToChild, foreignSessionID, accountId, effectiveScoped),
          { configOptions: outcome.catalog.rawConfigOptions },
          new Date().toISOString(),
          accountId,
          effectiveScoped,
        )
      }
    }
    await assertPermissionsFacet()
    if (outcome.bypass?.evidence === "observed") {
      // The confirming observation arrived on the write's own response.
      const source = outcome.appliedWrites.find((write) => write.role === "mode")?.method ?? "session/set_config_option"
      noteModeObservation(runtime, foreignSessionID, source, accountId, effectiveScoped)
      return { kind: "observed", source }
    }
    // Successful standard acknowledgment (possibly `{}`): the switch is
    // proven; the observed values stay exactly as last reported.
    if (provenanceAfter !== undefined) {
      mapSet(
        runtime.modeProvenance,
        foreignSessionID,
        { ...provenanceAfter, acknowledged: "session/set_mode", acknowledgedMode: targetMode },
        accountId,
        effectiveScoped,
      )
    } else {
      mapSet(
        runtime.modeProvenance,
        foreignSessionID,
        { source: "session/set_mode", observation: ++runtime.modeObservationSeq, acknowledged: "session/set_mode", acknowledgedMode: targetMode },
        accountId,
        effectiveScoped,
      )
    }
    return { kind: "acknowledged", via: "session/set_mode" }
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
