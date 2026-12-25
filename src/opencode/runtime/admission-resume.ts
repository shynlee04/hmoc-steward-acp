import {
  type ContinuationDriftVerdict,
  type FrozenCreationSettings,
  frozenCreationSettings,
  settingsRefusalMessage,
} from "../../continuation-provenance"
import { currentSettingsView } from "../../core/native-binding"
import { type readConsumedStamp, resumeMarkerRows } from "../native-inputs"
import { assertNever } from "../../core/permission-policy"
import {
  resumePauseNonce,
  resumePauseMessage,
  resumeOffers,
  pausedFacets,
  refrozenApplied,
  evaluateResumeVerdict,
} from "../../resume-policy"
import type { OwnedTrajectoryBinding } from "../provider-types"
import type { TurnAuthorityHandle } from "./admission-authority"
import { persistBinding } from "./binding-storage"
import { initConfigWrite } from "./creation-settings"
import type { RuntimeServingSession } from "./engine-session"
import { journal } from "./journal"
import { refusalStream, errorStream, noteStream } from "./language-stream"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3StreamResult } from "@ai-sdk/provider"

export const resumePauseGate = async (runtime: ProviderRuntime, input: {
  readonly actor: "root" | "child"
  readonly childSessionID: string
  readonly stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly deliveredIds: Set<string>
  readonly targetKey: string
  readonly session: RuntimeServingSession
  readonly authority?: TurnAuthorityHandle
}, pausedBinding: OwnedTrajectoryBinding, paused: Extract<ContinuationDriftVerdict, { readonly kind: "unconfirmed" }>): Promise<LanguageModelV3StreamResult> => {
  const { childSessionID, stampRead, deliveredIds, targetKey, session, authority } = input
  const sid = pausedBinding.foreignSessionID
  const accountId = pausedBinding.accountId
  const nonce = resumePauseNonce(sid, paused)
  const pauseText = (frozen: FrozenCreationSettings, verdict: Extract<ContinuationDriftVerdict, { readonly kind: "unconfirmed" }>, note?: string): string =>
    resumePauseMessage({
      actor: input.actor,
      childSessionID,
      foreignSessionID: sid,
      frozen,
      verdict,
      catalog: runtime.sessionCatalogs.getFor(accountId, sid),
      offers: resumeOffers(frozen, verdict, runtime.sessionCatalogs.getFor(accountId, sid)),
      nonce: resumePauseNonce(sid, verdict),
    }) + (note === undefined ? "" : `\n${note}`)
  const consumed = new Set(pausedBinding.consumedInputs ?? [])
  // ND-34: a control artifact counts only when its durable row
  // actually reached the wire this request — a pruned stamped row is
  // undelivered and can never silently resolve a pause.
  const markers = resumeMarkerRows(stampRead.stamp.rows.filter((row) => deliveredIds.has(row.id)), consumed)
  const persistResolved = async (ids: readonly string[], applied?: OwnedTrajectoryBinding["currentApplied"]): Promise<void> => {
    const nextBinding: OwnedTrajectoryBinding = {
      ...pausedBinding,
      consumedInputs: [...(pausedBinding.consumedInputs ?? []), ...ids],
      ...(applied === undefined ? {} : { currentApplied: applied }),
    }
    const nextView = currentSettingsView(nextBinding)
    const appliedModel = nextView.creationApplied?.model ?? runtime.sessionCatalogs.getFor(accountId, sid)?.model?.currentValue ?? pausedBinding.creationCatalog?.model
    const appliedThinking = nextBinding.currentApplied?.thinkingCleared === true ? undefined : nextView.creationApplied?.thinking
    const nextTransportRef =
      applied !== undefined && appliedModel !== undefined
        ? (appliedThinking !== undefined ? `${appliedModel}#${appliedThinking}` : appliedModel)
        : nextBinding.currentTransportRef
    await persistBinding(runtime, targetKey, {
      ...nextBinding,
      ...(nextTransportRef === undefined ? {} : { currentTransportRef: nextTransportRef }),
    }, authority?.guard())
  }
  const stillPaused = async (
    frozen: FrozenCreationSettings,
    verdict: Extract<ContinuationDriftVerdict, { readonly kind: "unconfirmed" }>,
    outcome: string,
    ids: readonly string[],
    note: string,
  ): Promise<LanguageModelV3StreamResult> => {
    runtime.unconfirmedForeign.setFor(accountId, sid, verdict)
    if (ids.length > 0) await persistResolved(ids)
    journal(runtime, { event: "resume-resolution", outcome, childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn, pause: resumePauseNonce(sid, verdict) })
    return { stream: refusalStream(new Error(pauseText(frozen, verdict, note))) }
  }
  const writeJournal = (row: { readonly facet: string; readonly choice: string; readonly requested: string; readonly outcome: string; readonly confirmed?: string; readonly message?: string }): void => {
    journal(runtime, { event: "resume-write", ...row, childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn })
  }
  if (markers.length === 0) {
    journal(runtime, { event: "resume-pause", childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn, pause: nonce, drifts: paused.drifts, unverified: paused.unverified })
    return { stream: refusalStream(new Error(pauseText(frozenCreationSettings(currentSettingsView(pausedBinding)), paused))) }
  }
  if (markers.length > 1 || markers[0]!.control.kind === "invalid") {
    const ambiguous = markers.length > 1
    return stillPaused(frozenCreationSettings(currentSettingsView(pausedBinding)), paused, ambiguous ? "ambiguous" : "invalid", markers.map((marker) => marker.row.id), ambiguous
      ? `ambiguous resolution — send exactly one native-resume control message`
      : `invalid resolution — a native-resume artifact must name pause, choice and (for choose-other) facet + value`)
  }
  const { row: markerRow, control } = markers[0]!
  if (control.kind !== "resolution") throw new Error("unreachable")
  const resolution = control.resolution
  if (resolution.pause !== nonce) {
    return stillPaused(frozenCreationSettings(currentSettingsView(pausedBinding)), paused, "stale", [markerRow.id], `stale resolution — it answers pause ${resolution.pause}; this pause is ${nonce}`)
  }
  if (resolution.choice === "abort") {
    await persistResolved([markerRow.id])
    journal(runtime, { event: "resume-resolution", outcome: "aborted", choice: "abort", childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn })
    return { stream: errorStream(new Error(`native delegation: continuation paused — aborted by the caller; zero prompts sent and the session stays paused (pause ${nonce})`)) }
  }
  if (resolution.choice === "accept-live") {
    const catalog = runtime.sessionCatalogs.getFor(accountId, sid)
    const frozen = frozenCreationSettings(currentSettingsView(pausedBinding))
    if (!resumeOffers(frozen, paused, catalog).acceptLive) {
      return stillPaused(frozen, paused, "not-offered", [markerRow.id], `accept-live is not offered — not every frozen facet is positively observed`)
    }
    let applied = pausedBinding.currentApplied
    const frozenTo: string[] = []
    for (const facet of pausedFacets(paused)) {
      // Guaranteed by the acceptLive offer: every paused facet is
      // positively observed in the live catalog.
      const observed = catalog?.[facet]?.currentValue
      if (observed === undefined) throw new Error(`native delegation: accept-live offered without a live ${facet} claim — invariant violated`)
      applied = refrozenApplied(applied, facet, observed)
      frozenTo.push(`${facet} "${observed}"`)
    }
    await persistResolved([markerRow.id], applied)
    runtime.unconfirmedForeign.deleteFor(accountId, sid)
    journal(runtime, { event: "resume-resolution", outcome: "resolved", choice: "accept-live", childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn })
    return { stream: noteStream(`native delegation: resume resolved — frozen settings re-bound to the observed live ${frozenTo.join(", ")}; the next prompt proceeds`, "resume-resolved") }
  }
  if (resolution.choice === "choose-other") {
    const catalog = runtime.sessionCatalogs.getFor(accountId, sid)
    const frozen = frozenCreationSettings(currentSettingsView(pausedBinding))
    const facet = resolution.facet
    const liveFacet = catalog?.[facet]
    if (!pausedFacets(paused).includes(facet)) {
      return stillPaused(frozen, paused, "not-paused-facet", [markerRow.id], `choose-other names ${facet}, which is not among the paused facets`)
    }
    if (liveFacet === undefined || liveFacet.values.length === 0) {
      return stillPaused(frozen, paused, "unadvertised-facet", [markerRow.id], `choose-other names ${facet}, which advertises no values`)
    }
    if (!liveFacet.values.includes(resolution.value)) {
      return stillPaused(frozen, paused, "unadvertised-value", [markerRow.id], `choose-other picked "${resolution.value}" for ${facet}, which the live catalog does not advertise`)
    }
    let confirmed: string | undefined
    try {
      confirmed = await initConfigWrite(runtime, session, childSessionID, sid, liveFacet.optionId, resolution.value, accountId, true)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      writeJournal({ facet, choice: "choose-other", requested: resolution.value, outcome: "refused", message })
      return stillPaused(frozen, paused, "write-refused", [markerRow.id], `choose-other write for ${facet} was refused: ${message}`)
    }
    writeJournal({ facet, choice: "choose-other", requested: resolution.value, outcome: confirmed === resolution.value ? "confirmed" : confirmed === undefined ? "unconfirmed" : "misconfirmed", ...(confirmed === undefined ? {} : { confirmed }) })
    if (confirmed !== resolution.value) {
      const after = evaluateResumeVerdict(frozen, runtime.sessionCatalogs.getFor(accountId, sid))
      if (after.kind !== "unconfirmed") {
        if (after.kind === "refused") {
          runtime.unconfirmedForeign.deleteFor(accountId, sid)
          runtime.refusedForeign.setFor(accountId, sid, after)
          await persistResolved([markerRow.id])
          journal(runtime, { event: "resume-resolution", outcome: "escalated-refused", childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn })
          return { stream: errorStream(new Error(settingsRefusalMessage(childSessionID, sid, after.drifts))) }
        }
        runtime.unconfirmedForeign.deleteFor(accountId, sid)
        await persistResolved([markerRow.id])
        journal(runtime, { event: "resume-resolution", outcome: "resolved", choice: "choose-other", childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn })
        return { stream: noteStream(`native delegation: resume resolved — the catalog's own answer left every frozen facet clean; the next prompt proceeds`, "resume-resolved") }
      }
      return stillPaused(frozen, after, "write-unconfirmed", [markerRow.id], confirmed === undefined
        ? `choose-other write for ${facet} returned no confirmed value — the facet stays unconfirmed`
        : `choose-other write for ${facet} was answered with a different value "${confirmed}" — the pick was not honoured`)
    }
    const applied = refrozenApplied(pausedBinding.currentApplied, facet, confirmed)
    await persistResolved([markerRow.id], applied)
    const refrozenBinding = currentSettingsView({ ...pausedBinding, currentApplied: applied })
    const afterFrozen = frozenCreationSettings(refrozenBinding)
    const after = evaluateResumeVerdict(afterFrozen, runtime.sessionCatalogs.getFor(accountId, sid))
    if (after.kind === "refused") {
      runtime.unconfirmedForeign.deleteFor(accountId, sid)
      runtime.refusedForeign.setFor(accountId, sid, after)
      journal(runtime, { event: "resume-resolution", outcome: "escalated-refused", childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn })
      return { stream: errorStream(new Error(settingsRefusalMessage(childSessionID, sid, after.drifts))) }
    }
    if (after.kind === "unconfirmed") {
      return stillPaused(afterFrozen, after, "resolved-facet", [], `choose-other re-froze ${facet} to "${confirmed}" — the remaining paused facets are named again below`)
    }
    runtime.unconfirmedForeign.deleteFor(accountId, sid)
    journal(runtime, { event: "resume-resolution", outcome: "resolved", choice: "choose-other", facet, value: confirmed, childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn })
    return { stream: noteStream(`native delegation: resume resolved — ${facet} re-frozen to "${confirmed}" from the live catalog's advertised values; the next prompt proceeds`, "resume-resolved") }
  }
  if (resolution.choice === "restore") {
    const catalog = runtime.sessionCatalogs.getFor(accountId, sid)
    const frozen = frozenCreationSettings(currentSettingsView(pausedBinding))
    const offers = resumeOffers(frozen, paused, catalog)
    if (offers.restore.length === 0) {
      return stillPaused(frozen, paused, "not-offered", [markerRow.id], `restore is not offered — no paused facet carries a confirmed frozen value`)
    }
    for (const { facet, target } of offers.restore) {
      const liveFacet = runtime.sessionCatalogs.getFor(accountId, sid)?.[facet]
      if (liveFacet === undefined || (liveFacet.values.length > 0 && !liveFacet.values.includes(target))) {
        writeJournal({ facet, choice: "restore", requested: target, outcome: "unadvertised" })
        continue
      }
      try {
        const confirmed = await initConfigWrite(runtime, session, childSessionID, sid, liveFacet.optionId, target, accountId, true)
        writeJournal({ facet, choice: "restore", requested: target, outcome: confirmed === target ? "confirmed" : confirmed === undefined ? "unconfirmed" : "misconfirmed", ...(confirmed === undefined ? {} : { confirmed }) })
      } catch (error) {
        writeJournal({ facet, choice: "restore", requested: target, outcome: "refused", message: error instanceof Error ? error.message : String(error) })
      }
    }
    const after = evaluateResumeVerdict(frozen, runtime.sessionCatalogs.getFor(accountId, sid))
    if (after.kind === "refused") {
      runtime.unconfirmedForeign.deleteFor(accountId, sid)
      runtime.refusedForeign.setFor(accountId, sid, after)
      await persistResolved([markerRow.id])
      journal(runtime, { event: "resume-resolution", outcome: "escalated-refused", childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn })
      return { stream: errorStream(new Error(settingsRefusalMessage(childSessionID, sid, after.drifts))) }
    }
    if (after.kind === "unconfirmed") {
      return stillPaused(frozen, after, "restore-unconfirmed", [markerRow.id], `restore ran one confirmed-write attempt per paused facet and the catalog still cannot confirm`)
    }
    runtime.unconfirmedForeign.deleteFor(accountId, sid)
    await persistResolved([markerRow.id])
    journal(runtime, { event: "resume-resolution", outcome: "resolved", choice: "restore", childSession: childSessionID, foreignSession: sid, turn: pausedBinding.turn })
    return { stream: noteStream(`native delegation: resume resolved — the frozen settings were restored and confirmed against the re-read catalog; the next prompt proceeds`, "resume-resolved") }
  }
  return assertNever(resolution.choice)
}
