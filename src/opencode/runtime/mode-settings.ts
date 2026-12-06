import { executeConfirmedConfigWrite } from "../../acp-session-core"
import { assertDelegatedMode } from "../../harness-profile"
import { recordCatalogObservation } from "./catalog-evidence"
import { type ModeObservationSource, emptySessionCatalog, adoptWriteResponse, noteModeObservation } from "./catalog-state"
import { type RuntimeServingSession, terminalForeignFailure } from "./engine-session"
import { journal } from "./journal"
import type { ProviderRuntime } from "./state"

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
const bypassEvidence = (runtime: ProviderRuntime, foreignSessionID: string, delegatedMode: string): BypassPolicyProvenance | undefined => {
  const entry = runtime.sessionCatalogs.get(foreignSessionID)
  if (entry?.mode === undefined) return undefined
  const prov = runtime.modeProvenance.get(foreignSessionID)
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
  options?: { readonly forceModeRestore?: boolean },
): Promise<BypassPolicyProvenance> => {
  if (harnessOwned && options?.forceModeRestore !== true) return { kind: "harness-owned" }
  try {
    const entry = runtime.sessionCatalogs.get(foreignSessionID)
    // The mode catalog must exist AND advertise the delegated mode before
    // any write — the same visible refusal, sourced from the profile.
    assertDelegatedMode(runtime.options.profile, entry?.mode?.availableModeIds ?? [], delegatedMode)
    const existing = bypassEvidence(runtime, foreignSessionID, delegatedMode)
    if (existing !== undefined) return existing
    const provenanceBefore = runtime.modeProvenance.get(foreignSessionID)
    const inputCatalog = entry ?? emptySessionCatalog()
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
    const outcome = await executeConfirmedConfigWrite({
      engine: {
        setMode: (sessionId, modeId) => sendConfig(sessionId, "mode", modeId, "mode"),
        setConfigOption: (sessionId, configId, value) => sendConfig(sessionId, configId, value, "option"),
      },
      sessionId: foreignSessionID,
      profile: runtime.options.profile,
      catalog: inputCatalog,
      desired: {},
      requireBypass: { bypassModeIds: [delegatedMode] },
      // A dropped catalog means the attachment was recycled or re-bound —
      // this write's session is stale.
      isCurrent: () => runtime.sessionCatalogs.has(foreignSessionID),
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
      throw new Error(`delegated mode ${delegatedMode} write reported ${outcome.kind} — the attachment moved during the policy write`)
    }
    // A tagged mode report around the write is the authoritative
    // post-write state and must itself confirm bypass (a load landing
    // mid-write is the attach window, not a tagged change).
    const provenanceAfter = runtime.modeProvenance.get(foreignSessionID)
    const latestMode = runtime.sessionCatalogs.get(foreignSessionID)?.mode
    if (
      provenanceAfter !== undefined &&
      provenanceAfter.observation !== provenanceBefore?.observation &&
      provenanceAfter.source !== "session/load"
    ) {
      if (latestMode?.currentModeId !== delegatedMode) {
        throw new Error(`foreign session reported mode '${latestMode?.currentModeId ?? "unknown"}' after the ${delegatedMode} write`)
      }
      return { kind: "observed", source: provenanceAfter.source }
    }
    // Adopt the write response's complete-catalog relearn — the same
    // full-replacement carrier as `adoptWriteResponse`: facets it omitted
    // were removed on the wire, never resurrected (MH-28 P-2). A
    // modes-only acknowledgment run relearned nothing (same catalog
    // reference).
    if (outcome.catalog !== inputCatalog) {
      const notifiedDuringWrite = runtime.sessionCatalogs.get(foreignSessionID)?.rawConfigOptions !== inputCatalog.rawConfigOptions
      adoptWriteResponse(runtime, foreignSessionID, outcome.catalog.rawConfigOptions)
      if (!notifiedDuringWrite) {
        recordCatalogObservation(
          runtime,
          "session/set_config_option",
          session,
          foreignSessionID,
          runtime.foreignToChild.get(foreignSessionID),
          { configOptions: outcome.catalog.rawConfigOptions },
          new Date().toISOString(),
        )
      }
    }
    if (outcome.bypass?.evidence === "observed") {
      // The confirming observation arrived on the write's own response.
      const source = outcome.appliedWrites.find((write) => write.role === "mode")?.method ?? "session/set_config_option"
      noteModeObservation(runtime, foreignSessionID, source)
      return { kind: "observed", source }
    }
    // Successful standard acknowledgment (possibly `{}`): the switch is
    // proven; the observed values stay exactly as last reported.
    if (provenanceAfter !== undefined) {
      runtime.modeProvenance.set(foreignSessionID, { ...provenanceAfter, acknowledged: "session/set_mode", acknowledgedMode: delegatedMode })
    } else {
      runtime.modeProvenance.set(foreignSessionID, { source: "session/set_mode", observation: ++runtime.modeObservationSeq, acknowledged: "session/set_mode", acknowledgedMode: delegatedMode })
    }
    return { kind: "acknowledged", via: "session/set_mode" }
  } catch (error) {
    const message = `native delegation: ${delegatedMode} policy failed for foreign session ${foreignSessionID}: ${error instanceof Error ? error.message : String(error)}`
    journal(runtime, {
      event: "session-policy-error",
      childSession: runtime.foreignToChild.get(foreignSessionID) ?? null,
      foreignSession: foreignSessionID,
      message,
    })
    if (terminalForeignFailure(error)) throw error
    throw new Error(message)
  }
}
