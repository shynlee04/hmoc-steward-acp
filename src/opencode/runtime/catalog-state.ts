import { configFrameOrder, type ConfigOption, type LoadSessionResult, type SessionUpdate } from "../../acp"
import { takeCatalogUpdates } from "../../acp-frames"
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
  readonly frameOrder?: number
  readonly acknowledged?: "session/set_mode"
  readonly acknowledgedMode?: string
}

export const emptySessionCatalog = (): ForeignSessionCatalog => ({ rawConfigOptions: [], otherOptions: new Map() })

// A mode-only change preserves the permission choices, not the previous mode's selected value.
export const invalidatePermissionValue = (catalog: ForeignSessionCatalog): ForeignSessionCatalog => {
  if (catalog.permissions?.currentValue === undefined) return catalog
  const { currentValue: _previous, ...permissions } = catalog.permissions
  return { ...catalog, permissions }
}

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
  frameOrder?: number,
): void => {
  mapSet(runtime.modeProvenance, foreignSessionID, {
    source, observation: ++runtime.modeObservationSeq,
    ...(frameOrder === undefined ? {} : { frameOrder }),
  }, accountId, scoped)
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
  const priorMode = previous.mode?.currentModeId
  const inherited = silentOptions && priorMode !== undefined && mode?.currentModeId !== priorMode
    ? invalidatePermissionValue(previous)
    : previous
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
    ...(learned.permissions === undefined
      ? silentOptions && inherited.permissions !== undefined ? { permissions: inherited.permissions } : {}
      : { permissions: learned.permissions }),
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
  const updates = takeCatalogUpdates(result)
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
  for (const update of updates) learnCatalogUpdate(runtime, foreignSessionID, update, accountId, scoped)
  return mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped) ?? merged
}

// Each ACP v1 options list replaces every option-derived facet. A permissions-only
// response cannot roll a newer current_mode_update back to the session/new snapshot.
const learnOptions = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  configOptions: readonly ConfigOption[],
  source: "config_option_update" | "session/set_config_option",
  accountId: string | undefined,
  scoped: boolean,
): void => {
  const previous = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped) ?? emptySessionCatalog()
  const learned = mergeConfigOptionsIntoCatalog(previous, configOptions, runtime.options.profile)
  const currentModeId = previous.mode?.currentModeId
  const observed = mapGet(runtime.modeProvenance, foreignSessionID, accountId, scoped)
  const independent = learned.mode?.source === "modes" || observed?.source === "current_mode_update"
  const merged: ForeignSessionCatalog = independent && learned.mode?.optionId === undefined && currentModeId !== undefined
    ? { ...learned, mode: {
        source: learned.mode?.source ?? "configOptions",
        availableModeIds: learned.mode?.availableModeIds ?? [],
        currentModeId,
      } }
    : learned
  mapSet(runtime.sessionCatalogs, foreignSessionID, merged, accountId, scoped)
  noteForeignCurrent(runtime, foreignSessionID, merged, accountId, scoped)
  if (merged.mode?.optionId !== undefined) {
    noteModeObservation(runtime, foreignSessionID, source, accountId, scoped)
  } else if (merged.mode === undefined) {
    mapDelete(runtime.modeProvenance, foreignSessionID, accountId, scoped)
  }
}

export const learnConfigUpdate = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  configOptions: ReadonlyArray<ConfigOption> | undefined,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  if (configOptions !== undefined) learnOptions(runtime, foreignSessionID, configOptions, "config_option_update", accountId, scoped)
}

export const learnCatalogUpdate = (
  runtime: ProviderRuntime,
  sessionId: string,
  update: SessionUpdate,
  accountId: string | undefined,
  scoped: boolean,
): void => {
  if (update.sessionUpdate === "config_option_update") {
    learnConfigUpdate(runtime, sessionId, update.configOptions, accountId, scoped)
  } else if (update.sessionUpdate === "current_mode_update" && update.currentModeId !== undefined) {
    const catalog = mapGet(runtime.sessionCatalogs, sessionId, accountId, scoped) ?? emptySessionCatalog()
    const priorMode = mapGet(runtime.modeProvenance, sessionId, accountId, scoped)?.acknowledgedMode ?? catalog.mode?.currentModeId
    mapSet(runtime.sessionCatalogs, sessionId, {
      ...(priorMode === update.currentModeId ? catalog : invalidatePermissionValue(catalog)),
      mode: {
        source: catalog.mode?.source ?? "configOptions",
        ...(catalog.mode?.optionId === undefined ? {} : { optionId: catalog.mode.optionId }),
        availableModeIds: catalog.mode?.availableModeIds ?? [],
        currentModeId: update.currentModeId,
      },
    }, accountId, scoped)
    noteModeObservation(runtime, sessionId, "current_mode_update", accountId, scoped, configFrameOrder(update))
  }
}

const appliedResponses = new WeakSet<object>()
export const wasAppliedOnReceipt = (response: unknown): boolean =>
  typeof response === "object" && response !== null && appliedResponses.has(response)

export const adoptWriteResponse = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  responseOptions: ReadonlyArray<ConfigOption>,
  accountId?: string,
  scoped = accountId !== undefined,
  response?: object,
): void => {
  if (response !== undefined) appliedResponses.add(response)
  learnOptions(runtime, foreignSessionID, responseOptions, "session/set_config_option", accountId, scoped)
}
