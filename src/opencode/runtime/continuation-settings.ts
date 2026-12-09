import { AcpError } from "../../acp"
import { resolveSessionEffortChoices } from "../../acp-session-core"
import { currentSettingsView } from "../../core/native-binding"
import type { SwitchVerdict } from "../native-switch"
import { refrozenApplied } from "../../resume-policy"
import type { OwnedTrajectoryBinding } from "../provider-types"
import type { RuntimeServingSession } from "./engine-session"
import { initConfigWrite } from "./creation-settings"
import { journal } from "./journal"
import { type ProviderRuntime, recordModelDefaultEffort } from "./state"

// ND-54 (REQ-NDEL-08): the in-place settings write for a bound same-
// Harness session. Runs at the idle admission boundary after attach —
// model slot first, then the effort facet revalidated against the
// POST-WRITE catalog (a model write may replace the advertised choices).
// Every write goes through the shared confirmed-write primitive and its
// returned currentValue; a refused, unconfirmed or contradicted write is
// a `fallback` — the caller converts the admission to the existing
// fresh-trajectory switch. A selection the live catalog never advertised
// is `refused` before any write; a confirmed facet refreezes the
// binding's current-settings record while creation provenance stays
// immutable.
export const writeInPlaceSettings = async (
  runtime: ProviderRuntime,
  session: Pick<RuntimeServingSession, "provenance" | "setConfigOption">,
  hostSessionId: string,
  foreignSessionID: string,
  childSessionID: string,
  selection: Extract<SwitchVerdict, { readonly kind: "in-place" }>,
  requested: string | undefined,
  bound: OwnedTrajectoryBinding,
  options?: { readonly deferEffortCheck?: boolean },
): Promise<
  | { readonly kind: "applied"; readonly applied: OwnedTrajectoryBinding["currentApplied"] }
  | { readonly kind: "refused"; readonly error: Error }
  | { readonly kind: "fallback"; readonly cause: string; readonly landed: readonly { readonly facet: "model" | "thinking"; readonly value: string }[]; readonly unobservedWrite?: true }
> => {
  const note = (row: Record<string, unknown>): void => {
    journal(runtime, { event: "in-place-write", childSession: childSessionID, foreignSession: foreignSessionID, ...row })
  }
  const view = currentSettingsView(bound)
  const accountId = bound.accountId
  const priorModel = view.creationApplied?.model ?? bound.creationCatalog?.model
  const attemptModelRollback = async (): Promise<string> => {
    if (priorModel === undefined || priorModel === selection.resolvedModel) return ""
    const liveModel = runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.model
    if (liveModel === undefined || !liveModel.values.includes(priorModel)) {
      note({ facet: "model", requested: priorModel, outcome: "rollback-failed", reason: "prior-unadvertised" })
      return `; model rollback to "${priorModel}" could not run (left at "${selection.resolvedModel ?? "?"}")`
    }
    try {
      const confirmed = await initConfigWrite(runtime, session, hostSessionId, foreignSessionID, liveModel.optionId, priorModel, accountId, true)
      if (confirmed === priorModel) {
        note({ facet: "model", requested: priorModel, outcome: "rollback-ok" })
        return `; model rolled back to "${priorModel}"`
      }
      note({ facet: "model", requested: priorModel, outcome: "rollback-failed", confirmed: confirmed ?? null })
      return `; model rollback to "${priorModel}" unconfirmed (left at "${confirmed ?? selection.resolvedModel ?? "?"}")`
    } catch (rollbackError) {
      note({ facet: "model", requested: priorModel, outcome: "rollback-failed", message: rollbackError instanceof Error ? rollbackError.message : String(rollbackError) })
      return `; model rollback to "${priorModel}" failed (left at "${selection.resolvedModel ?? "?"}")`
    }
  }
  const writeFacet = async (
    facet: "model" | "thinking",
    target: string,
    wrote: boolean,
  ): Promise<
    | { readonly kind: "confirmed"; readonly confirmed: string }
    | { readonly kind: "refused"; readonly error: Error }
    | { readonly kind: "fallback"; readonly cause: string; readonly applied?: string }
    | { readonly kind: "skipped" }
  > => {
    const live = runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.[facet]
    if (live === undefined || !live.values.includes(target)) {
      const advertised = live === undefined ? "the bound session advertises no such facet" : live.values.join(", ")
      note({ facet, requested: target, outcome: "refused", reason: facet === "thinking" ? "unadvertised-variant" : "unadvertised" })
      const rollbackNote = wrote && facet === "thinking" ? await attemptModelRollback() : ""
      return {
        kind: "refused",
        error: new Error(
          `native delegation: selection '${requested ?? target}' for bound child ${childSessionID} is ${facet === "thinking" ? `unadvertised-variant '${target}'` : `not advertised by the bound session's live catalog`} (${advertised})${rollbackNote}`,
        ),
      }
    }
    if (live.currentValue === target) return { kind: "skipped" }
    let confirmed: string | undefined
    try {
      confirmed = await initConfigWrite(runtime, session, hostSessionId, foreignSessionID, live.optionId, target, accountId, true)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      note({ facet, requested: target, outcome: "refused", message })
      // Decision 178: JSON-RPC -32602 explicitly marks an unsupported/invalid selection
      // and must refuse visibly rather than silently starting a fresh trajectory.
      if (error instanceof AcpError && error.code === -32602) {
        const rollbackNote = wrote && facet === "thinking" ? await attemptModelRollback() : ""
        return {
          kind: "refused",
          error: new Error(
            `native delegation: selection '${requested ?? target}' for bound child ${childSessionID} was rejected as invalid (${message})${rollbackNote}`,
          ),
        }
      }
      return { kind: "fallback", cause: `the ${facet} write to "${target}" was refused (${message})` }
    }
    if (confirmed !== target) {
      note({ facet, requested: target, outcome: confirmed === undefined ? "unconfirmed" : "misconfirmed", ...(confirmed === undefined ? {} : { confirmed }) })
      return {
        kind: "fallback",
        cause: confirmed === undefined
          ? `the ${facet} write to "${target}" returned no confirmed value`
          : `the ${facet} write to "${target}" was answered with "${confirmed}" — the pick was not honoured`,
        // A misconfirmed write still changed the session — the observed
        // value is a real foreign effect the receipt must name.
        ...(confirmed === undefined ? {} : { applied: confirmed }),
      }
    }
    note({ facet, requested: target, outcome: "confirmed", confirmed })
    return { kind: "confirmed", confirmed }
  }
  let applied = bound.currentApplied
  let wrote = false
  const landed: { readonly facet: "model" | "thinking"; readonly value: string }[] = []
  const partial = (cause: string, unobserved: boolean): { readonly kind: "fallback"; readonly cause: string; readonly landed: readonly { readonly facet: "model" | "thinking"; readonly value: string }[]; readonly unobservedWrite?: true } => ({
    kind: "fallback",
    cause: `${cause}${landed.length === 0 ? "" : `; the bound session's ${landed.map((w) => `${w.facet} was left at "${w.value}"`).join(", ")}`}`,
    landed,
    ...(unobserved && landed.length === 0 ? { unobservedWrite: true as const } : {}),
  })
  const clearAppliedThinking = (): void => {
    const { thinking: _dropped, receipts: currentReceipts, ...rest } = applied ?? {}
    applied = {
      ...rest,
      thinkingCleared: true as const,
      ...(currentReceipts?.model === undefined ? {} : { receipts: { model: currentReceipts.model } }),
    }
  }
  if (selection.resolvedModel !== undefined) {
    const outcome = await writeFacet("model", selection.resolvedModel, wrote)
    if (outcome.kind === "refused") return outcome
    if (outcome.kind === "fallback") {
      if (outcome.applied !== undefined) landed.push({ facet: "model", value: outcome.applied })
      return partial(outcome.cause, outcome.applied === undefined)
    }
    if (outcome.kind === "confirmed" || outcome.kind === "skipped") {
      if (outcome.kind === "confirmed") {
        applied = refrozenApplied(applied, "model", outcome.confirmed)
        landed.push({ facet: "model", value: outcome.confirmed })
        wrote = true
        const postModelThinking = runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.thinking?.currentValue
        if (
          postModelThinking !== undefined &&
          (selection.resolvedEffort === undefined || postModelThinking !== selection.resolvedEffort)
        ) {
          recordModelDefaultEffort(runtime, foreignSessionID, outcome.confirmed, postModelThinking, accountId, true)
        }
      } else if (applied?.model !== selection.resolvedModel) {
        applied = refrozenApplied(applied, "model", selection.resolvedModel)
      }
      if (selection.resolvedEffort === undefined) {
        const postThinking = runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.thinking
        const priorThinking =
          applied?.thinking ??
          applied?.receipts?.thinking?.applied ??
          view.creationApplied?.thinking ??
          view.creationApplied?.receipts?.thinking?.applied
        if (selection.carriedEffort !== undefined && postThinking !== undefined && postThinking.values.includes(selection.carriedEffort)) {
          const carryOutcome = await writeFacet("thinking", selection.carriedEffort, wrote)
          if (carryOutcome.kind === "confirmed") {
            applied = refrozenApplied(applied, "thinking", carryOutcome.confirmed)
            landed.push({ facet: "thinking", value: carryOutcome.confirmed })
            wrote = true
          } else if (carryOutcome.kind === "skipped") {
            applied = refrozenApplied(applied, "thinking", selection.carriedEffort)
          } else if (carryOutcome.kind === "fallback") {
            if (carryOutcome.applied !== undefined) landed.push({ facet: "thinking", value: carryOutcome.applied })
            return partial(carryOutcome.cause, carryOutcome.applied === undefined)
          } else {
            return carryOutcome
          }
        } else if (priorThinking !== undefined && postThinking?.currentValue !== undefined) {
          applied = refrozenApplied(applied, "thinking", postThinking.currentValue)
        } else if (postThinking === undefined || priorThinking !== undefined) {
          clearAppliedThinking()
        }
      }
    }
  }
  if (selection.resolvedEffort !== undefined) {
    const postCatalog = runtime.sessionCatalogs.getFor(accountId, foreignSessionID)
    const postThinking = postCatalog?.thinking
    const skipFacetlessIdEncoded =
      selection.outcome?.effortClaim?.kind === "id-encoded" && postThinking === undefined
    if (skipFacetlessIdEncoded) {
      if ((applied?.thinking ?? view.creationApplied?.thinking) !== undefined) clearAppliedThinking()
    } else {
      if (options?.deferEffortCheck === true && postThinking === undefined) {
        const postModelId = postCatalog?.model?.currentValue ?? selection.resolvedModel ?? view.creationApplied?.model
        const vendorChoices =
          postModelId === undefined
            ? undefined
            : resolveSessionEffortChoices({
                profile: runtime.options.profile,
                advertisedModelIds: postCatalog?.model?.values ?? [],
                currentModelId: postModelId,
                currentThinkingValues: undefined,
                vendorCatalog: postCatalog?.vendorCatalog,
                requestedModelId: postModelId,
                requestedVariant: selection.resolvedEffort,
              })(postModelId)
        if (vendorChoices !== undefined && !vendorChoices.includes(selection.resolvedEffort)) {
          note({ facet: "thinking", requested: selection.resolvedEffort, outcome: "refused", reason: "unadvertised-variant" })
          const rollbackNote = wrote ? await attemptModelRollback() : ""
          return {
            kind: "refused",
            error: new Error(
              `native delegation: selection '${requested ?? selection.resolvedEffort}' for bound child ${childSessionID} is unadvertised-variant '${selection.resolvedEffort}' (${vendorChoices.join(", ")})${rollbackNote}`,
            ),
          }
        }
        note({ facet: "thinking", requested: selection.resolvedEffort, outcome: "fallback", reason: "missing-post-model-effort-facet" })
        return partial(`the thinking facet was unavailable after switching model to "${postModelId ?? "?"}"`, !wrote)
      }
      const outcome = await writeFacet("thinking", selection.resolvedEffort, wrote)
      if (outcome.kind === "refused") return outcome
      if (outcome.kind === "fallback") {
        if (outcome.applied !== undefined) landed.push({ facet: "thinking", value: outcome.applied })
        return partial(outcome.cause, outcome.applied === undefined)
      }
      if (outcome.kind === "confirmed") {
        applied = refrozenApplied(applied, "thinking", outcome.confirmed)
        landed.push({ facet: "thinking", value: outcome.confirmed })
        wrote = true
      } else if (outcome.kind === "skipped") {
        applied = refrozenApplied(applied, "thinking", selection.resolvedEffort)
      }
    }
  }
  return { kind: "applied", applied }
}
