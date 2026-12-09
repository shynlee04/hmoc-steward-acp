import type { ConfigOption, LoadSessionResult } from "../../acp"
import { type ForeignSessionCatalog, learnSessionCatalog, findCatalogFacet, mergeConfigOptionsIntoCatalog } from "../../acp-session-core"
import { foreignClaimFromCatalog, type ContinuationDriftVerdict } from "../../continuation-provenance"
import { journal } from "./journal"
import { mapDelete, mapGet, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

// The foreign session's observed config catalog (REQ-NDEL-08) is the SHARED
// `ForeignSessionCatalog` from the ACP session core (MH-28): facets resolve
// semantically and every complete-catalog relearn rides
// `learnSessionCatalog`/`mergeConfigOptionsIntoCatalog` — every carrier is
// a complete list per ACP v1, so a facet absent from a carrier is gone.
// `currentValue` is always the foreign-reported value —
// the driver never invents one; `values` is the only list a native model
// selection may pick from.
//
// What the shared projection deliberately does not carry — which wire
// operation last delivered authoritative mode evidence, a monotonic
// observation stamp for detecting tagged changes that land around a write,
// and a still-valid `session/set_mode` acknowledgment riding that
// observation — is driver bookkeeping held in `modeProvenance`, never a
// second catalog shape.

// Where the last authoritative mode evidence came from on the wire.
// Observed mode is journaled verbatim with this provenance, never
// relabeled as policy.
export type ModeObservationSource =
  | "session/new"
  | "session/load"
  | "session/set_mode"
  | "session/set_config_option"
  | "config_option_update"
  | "current_mode_update"

// Provenance stamped on the live mode evidence. `acknowledged` is a
// successful standard `session/set_mode` response (`{}` is valid ACP v1)
// riding THIS observation — the next authoritative mode observation
// replaces the record, and the acknowledgment goes with it.
export interface ModeProvenance {
  readonly source: ModeObservationSource
  readonly observation: number
  readonly acknowledged?: "session/set_mode"
  readonly acknowledgedMode?: string
}

export const emptySessionCatalog = (): ForeignSessionCatalog => ({ rawConfigOptions: [], otherOptions: new Map() })

const noteForeignCurrent = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  catalog: ForeignSessionCatalog | undefined,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const claim = foreignClaimFromCatalog(catalog)
  if (claim === undefined) mapDelete(runtime.foreignCurrents, foreignSessionID, accountId, scoped)
  else mapSet(runtime.foreignCurrents, foreignSessionID, claim, accountId, scoped)
}

// Every authoritative mode observation gets a new stamp; that alone
// invalidates an earlier set_mode acknowledgment on the same attachment
// (ADR-009 policy lifetime — the returned record carries no ack).
export const noteModeObservation = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  source: ModeObservationSource,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  mapSet(runtime.modeProvenance, foreignSessionID, { source, observation: ++runtime.modeObservationSeq }, accountId, scoped)
}

// Catalog state and its provenance are one attachment's evidence — they
// are dropped together so a recycled/re-attached session starts clean.
// The drift verdict rides the same lifetime: it was evaluated over that
// attachment's catalog, so a fresh load always re-evaluates honestly.
export const dropSessionCatalog = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  mapDelete(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)
  mapDelete(runtime.foreignCurrents, foreignSessionID, accountId, scoped)
  mapDelete(runtime.modeProvenance, foreignSessionID, accountId, scoped)
  mapDelete(runtime.refusedForeign, foreignSessionID, accountId, scoped)
  mapDelete(runtime.unconfirmedForeign, foreignSessionID, accountId, scoped)
  mapDelete(runtime.servingWitnesses, foreignSessionID, accountId, scoped)
}

export const clearSessionCatalogs = (runtime: ProviderRuntime): void => {
  runtime.sessionCatalogs.clear()
  runtime.foreignCurrents.clear()
  runtime.modeProvenance.clear()
  runtime.refusedForeign.clear()
  runtime.unconfirmedForeign.clear()
  runtime.servingWitnesses.clear()
}

// MH-26: every fresh attach re-evaluates the foreign-reported catalog
// against the binding's frozen creation provenance and journals the
// verdict — `clean`, `unconfirmed`, `refused` or `unknown`, never
// skipped. `attach` names which seam ran the load: a direct admission's
// `session/load`, a reconcile-driven load, or the sticky re-pause on an
// already-refused trajectory (`marked` — no second load ran, the
// recorded verdict rides).
export const journalDriftVerdict = (
  runtime: ProviderRuntime,
  attach: "load" | "reconcile" | "marked",
  foreignSessionID: string,
  childSessionID: string | undefined,
  verdict: ContinuationDriftVerdict,
  turn?: number,
): void => {
  journal(runtime, {
    event: "continuation-drift",
    attach,
    verdict: verdict.kind,
    childSession: childSessionID ?? null,
    foreignSession: foreignSessionID,
    ...(turn === undefined ? {} : { turn }),
    drifts: verdict.kind === "unknown" ? [] : verdict.drifts,
    unverified: verdict.unverified,
    ...(verdict.kind === "unknown" ? { reason: verdict.reason } : {}),
  })
}

// First learn of a session result through the shared core — the complete
// `configOptions` list plus an independent `modes` object. Provenance is
// stamped only when this carrier actually reported mode evidence; a
// result with none clears any carried-over record for the session id.
// Tagged updates landing DURING a session/new|load call are wire evidence
// too (the wire may deliver them before the response). The union: the
// response is the later, complete carrier and wins every field it
// reports; fields it stays silent on keep the tagged observation rather
// than being clobbered by absence — a `modes` object reporting no
// currentModeId fills the current from the tagged report, never a reset.
const mergeSessionEvidence = (
  previous: ForeignSessionCatalog,
  learned: ForeignSessionCatalog,
  result: {
    readonly configOptions?: ReadonlyArray<ConfigOption>
    readonly modes?: LoadSessionResult["modes"]
    readonly vendorCatalog?: LoadSessionResult["vendorCatalog"]
  },
): ForeignSessionCatalog => {
  const silentOptions = result.configOptions === undefined
  const mode =
    learned.mode === undefined ? previous.mode
      : learned.mode.currentModeId === undefined && previous.mode?.currentModeId !== undefined
        ? { ...learned.mode, currentModeId: previous.mode.currentModeId }
        : learned.mode
  const vendorCatalog = learned.vendorCatalog ?? previous.vendorCatalog
  return {
    rawConfigOptions: result.configOptions ?? previous.rawConfigOptions,
    ...(learned.rawModes === undefined
      ? previous.rawModes === undefined ? {} : { rawModes: previous.rawModes }
      : { rawModes: learned.rawModes }),
    ...(mode === undefined ? {} : { mode }),
    ...(learned.model === undefined
      ? silentOptions && previous.model !== undefined ? { model: previous.model } : {}
      : { model: learned.model }),
    ...(learned.thinking === undefined
      ? silentOptions && previous.thinking !== undefined ? { thinking: previous.thinking } : {}
      : { thinking: learned.thinking }),
    ...(vendorCatalog === undefined ? {} : { vendorCatalog }),
    otherOptions: silentOptions ? previous.otherOptions : learned.otherOptions,
  }
}

export const learnSession = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  result: {
    readonly configOptions?: ReadonlyArray<ConfigOption>
    readonly modes?: LoadSessionResult["modes"]
    readonly vendorCatalog?: LoadSessionResult["vendorCatalog"]
  },
  source: ModeObservationSource,
  accountId?: string,
  scoped = accountId !== undefined,
): ForeignSessionCatalog => {
  const previous = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)
  const learned = learnSessionCatalog(
    { configOptions: result.configOptions, modes: result.modes, vendorCatalog: result.vendorCatalog },
    runtime.options.profile,
  )
  const merged = previous === undefined ? learned : mergeSessionEvidence(previous, learned, result)
  mapSet(runtime.sessionCatalogs, foreignSessionID, merged, accountId, scoped)
  noteForeignCurrent(runtime, foreignSessionID, merged, accountId, scoped)
  if (result.modes !== undefined || findCatalogFacet(result.configOptions, "mode", runtime.options.profile) !== undefined) {
    noteModeObservation(runtime, foreignSessionID, source, accountId, scoped)
  } else if (merged.mode === undefined) {
    // The response carried no mode evidence and none survives from a
    // tagged observation either — provenance has nothing left to describe.
    mapDelete(runtime.modeProvenance, foreignSessionID, accountId, scoped)
  }
  return merged
}

// A `config_option_update` frame is a complete carrier like every other
// `configOptions` list per ACP v1 ("the full set of configuration options
// and their current values"): the frame replaces the catalog — facets it
// omits were removed on the wire and drop out; independent `modes`
// evidence survives. A frame without a list carries nothing to learn.
export const learnConfigUpdate = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  configOptions: ReadonlyArray<ConfigOption> | undefined,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  if (configOptions === undefined) return
  const merged = mergeConfigOptionsIntoCatalog(
    mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped) ?? emptySessionCatalog(),
    configOptions,
    runtime.options.profile,
  )
  mapSet(runtime.sessionCatalogs, foreignSessionID, merged, accountId, scoped)
  noteForeignCurrent(runtime, foreignSessionID, merged, accountId, scoped)
  if (findCatalogFacet(configOptions, "mode", runtime.options.profile) !== undefined) {
    noteModeObservation(runtime, foreignSessionID, "config_option_update", accountId, scoped)
  } else if (merged.mode === undefined) {
    // The complete frame retired every mode source — the provenance
    // record (and any ack riding it) has nothing left to describe.
    mapDelete(runtime.modeProvenance, foreignSessionID, accountId, scoped)
  }
  // A surviving independent `modes` catalog keeps its own provenance.
}

// A complete write response is a full catalog carrier (ACP v1): every
// facet it reports relearns, and every facet it omits was removed on the
// wire (MH-28 P-2). Observation order is the fence: the response
// supersedes whatever arrived before it on the wire, and a tagged
// `config_option_update` landing after it relearns on top through the
// same complete-carrier path. Independent `modes` evidence persists only
// while the response itself cannot retire it — a configOptions-only
// removal of a config-sourced mode facet removes the mode evidence and
// its provenance with it.
export const adoptWriteResponse = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  responseOptions: ReadonlyArray<ConfigOption>,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const merged = mergeConfigOptionsIntoCatalog(
    mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped) ?? emptySessionCatalog(),
    responseOptions,
    runtime.options.profile,
  )
  mapSet(runtime.sessionCatalogs, foreignSessionID, merged, accountId, scoped)
  noteForeignCurrent(runtime, foreignSessionID, merged, accountId, scoped)
  if (findCatalogFacet(responseOptions, "mode", runtime.options.profile) !== undefined) {
    noteModeObservation(runtime, foreignSessionID, "session/set_config_option", accountId, scoped)
  } else if (merged.mode === undefined) {
    // The complete response retired every mode source — the provenance
    // record (and any ack riding it) has nothing left to describe.
    mapDelete(runtime.modeProvenance, foreignSessionID, accountId, scoped)
  }
}
