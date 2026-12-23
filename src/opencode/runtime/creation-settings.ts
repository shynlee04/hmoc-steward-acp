import type { ConfigOption, ConfigOptionChoice } from "../../acp"
import {
  findCatalogFacet,
  executeConfigOptionWrite,
  resolveModelSelection,
  resolveSessionEffortChoices,
} from "../../acp-session-core"
import {
  type ForeignCurrentClaim,
  type FrozenAppliedReceipts,
  type FrozenFacetReceipt,
  buildFacetReceipt,
  modelReceiptExtras,
} from "../../continuation-provenance"
import { splitCompositeSelection } from "../../core/model-ref"
import type { NativeCreationPolicy, OwnedTrajectoryBinding } from "../provider-types"
import type { RuntimeServingSession } from "./engine-session"
import { recordCatalogObservation } from "./catalog-evidence"
import { emptySessionCatalog, adoptWriteResponse, wasAppliedOnReceipt } from "./catalog-state"
import { journal } from "./journal"
import { mapGet, mapSet } from "./runtime-account-maps"
import { type ProviderRuntime, recordModelDefaultEffort } from "./state"

// A CLEAN catalog admission verdict — the fresh wire catalog refused the
// requested selection (not-advertised, unadvertised-variant, contradictory
// effort, no-advertised-catalog). Distinct from an operational init
// failure — a deferred policy error, a claim read that faulted, a
// transport fault, a half-applied write — which marks the bound record's
// `creationRefusal` and blocks later admissions. A clean refusal keeps the
// record usable: a later PLAIN admission continues on foreign defaults
// (ND-29's not-a-poison-pill contract) while the refused selection itself
// stays refused — it never minted `creationTransportRef`, so it can never
// echo as admitted transport.
export class CreationAdmissionRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CreationAdmissionRefusal"
  }
}

// The raw observed facet values of the admission that first bound the
// child — provenance, never a copy of current foreign settings. SET-02:
// `observedAt` is the shared wire moment (the same stamp the catalog
// evidence row carries) and `choices` the advertised option values —
// both additive; a pre-SET-02 record without them stays valid.
export const creationProvenance = (
  runtime: ProviderRuntime,
  source: "session/new",
  configOptions: ReadonlyArray<ConfigOption> | undefined,
  observedAt: string,
): NonNullable<OwnedTrajectoryBinding["creationCatalog"]> => {
  const modelFacet = findCatalogFacet(configOptions, "model")
  const thinkingFacet = findCatalogFacet(configOptions, "effort", runtime.options.profile)
  const model = modelFacet?.currentValue
  const thinking = thinkingFacet?.currentValue
  const modelChoices = modelFacet?.options?.map((choice: ConfigOptionChoice) => choice.value).filter((value: string) => value.length > 0)
  const thinkingChoices = thinkingFacet?.options?.map((choice: ConfigOptionChoice) => choice.value).filter((value: string) => value.length > 0)
  return {
    source,
    observedAt,
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(modelChoices === undefined && thinkingChoices === undefined
      ? {}
      : {
        choices: {
          ...(modelChoices === undefined ? {} : { model: modelChoices }),
          ...(thinkingChoices === undefined ? {} : { thinking: thinkingChoices }),
        },
      }),
  }
}

// One init write through the shared `executeConfigOptionWrite` primitive +
// its complete-response learn. Only the response's own facet currentValue
// confirms the write — a foreign side that canonicalizes is reported as it
// answered (REQ-NDEL-08); a malformed or absent carrier is not a
// confirmation and yields undefined.
export const initConfigWrite = async (
  runtime: ProviderRuntime,
  session: Pick<RuntimeServingSession, "provenance" | "setConfigOption">,
  hostSessionId: string,
  foreignSessionID: string,
  configId: string,
  desired: string | boolean,
  accountId?: string,
  scoped = accountId !== undefined,
): Promise<string | undefined> => {
  const base = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped) ?? emptySessionCatalog()
  let observed: unknown
  const result = await executeConfigOptionWrite({
    engine: {
      setConfigOption: async (sessionId, optionId, value) => {
        await session.setConfigOption(
          hostSessionId,
          typeof value === "boolean"
            ? { sessionId, configId: optionId, type: "boolean", value }
            : { sessionId, configId: optionId, type: "id", value },
          { route: "option", observe: (response) => { observed = response } },
        )
        return observed
      },
    },
    sessionId: foreignSessionID,
    catalog: base,
    optionId: configId,
    value: desired,
    profile: runtime.options.profile,
  })
  // Every facet of the complete response is learned — a dependent mode
  // or thinking change here must reach the final policy revalidation
  // (ADR-009) and the thinking revalidation below. A non-catalog or
  // malformed response carries nothing to learn.
  if (result.kind === "malformed") return undefined
  if (wasAppliedOnReceipt(observed)) {
    const current = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)
    return current?.rawConfigOptions.find((option) => option.id === configId)?.currentValue
  }
  if (result.catalog !== base) {
    const notifiedDuringWrite =
      mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)?.rawConfigOptions !== base.rawConfigOptions
    adoptWriteResponse(runtime, foreignSessionID, result.catalog.rawConfigOptions, accountId, scoped)
    if (!notifiedDuringWrite) {
      recordCatalogObservation(
        runtime,
        "session/set_config_option",
        session,
        foreignSessionID,
        mapGet(runtime.foreignToChild, foreignSessionID, accountId, scoped),
        { configOptions: result.catalog.rawConfigOptions },
        new Date().toISOString(),
        accountId,
        scoped,
      )
    }
  }
  return result.observed
}

// Creation admission applies one explicit `model[#effort]` selection or a
// direct policy value. Every write is confirmed against the fresh catalog.
// There is no configured fallback chain or startup-value restoration.
export const admitInitSettings = async (
  runtime: ProviderRuntime,
  session: Pick<RuntimeServingSession, "provenance" | "setConfigOption">,
  hostSessionId: string,
  foreignSessionID: string,
  childSessionID: string,
  rawRequested: string | undefined,
  nativeExplicit: string | undefined,
  onPartialApplied?: (partial: NonNullable<OwnedTrajectoryBinding["creationApplied"]>) => Promise<void>,
  prefetchedPolicy?: { readonly policy?: NativeCreationPolicy; readonly error?: unknown },
  requestID?: string,
  accountId?: string,
  scoped = accountId !== undefined,
): Promise<OwnedTrajectoryBinding["creationApplied"]> => {
  const effectiveAccountId = accountId !== undefined ? accountId : runtime.childAccountIds.get(childSessionID)
  const effectiveScoped = scoped || runtime.childAccountIds.has(childSessionID)
  if (prefetchedPolicy?.error !== undefined) throw prefetchedPolicy.error
  const policy = prefetchedPolicy !== undefined
    ? prefetchedPolicy.policy
    : typeof runtime.options.creationPolicy === "function"
      ? await runtime.options.creationPolicy(childSessionID, requestID)
      : runtime.options.creationPolicy
  const requested = nativeExplicit ?? policy?.model
  const selection = requested === undefined ? undefined : splitCompositeSelection(requested)
  const reject = (facet: "model" | "thinking", requested: string, reason: string, advertised?: readonly string[]): never => {
    journal(runtime, {
      event: `${facet}-reject`,
      childSession: childSessionID,
      foreignSession: foreignSessionID,
      requested,
      reason,
      ...(advertised === undefined ? {} : { advertised }),
    })
    const detail =
      `native delegation: ${facet} '${requested}' requested for child ${childSessionID} failed creation admission — ${reason}` +
      (advertised === undefined ? "" : ` (${advertised.join(", ")})`)
    throw new CreationAdmissionRefusal(detail)
  }
  if (selection !== undefined && (selection.id === "" || selection.variant === "" || selection.variant?.includes("#"))) {
    return reject("model", requested ?? selection.id, "malformed-selection")
  }
  if (runtime.options.profile.thinkingFacet === false) {
    if (policy?.thinking !== undefined) return reject("thinking", policy.thinking, "profile has no thinking facet")
    if (selection?.variant !== undefined) return reject("thinking", selection.variant, "unadvertised-variant — profile has no effort facet")
  }
  const modelCatalog = () => mapGet(runtime.sessionCatalogs, foreignSessionID, effectiveAccountId, effectiveScoped)?.model
  const write = (configId: string, value: string) =>
    initConfigWrite(runtime, session, hostSessionId, foreignSessionID, configId, value, effectiveAccountId, effectiveScoped)
  const updatePostWriteCurrent = (facet: "model" | "thinking", confirmed: string | undefined): void => {
    const existing = mapGet(runtime.foreignCurrents, foreignSessionID, effectiveAccountId, effectiveScoped)
    const next: ForeignCurrentClaim = {
      ...(facet === "model"
        ? confirmed === undefined ? {} : { model: confirmed }
        : existing?.model === undefined ? {} : { model: existing.model }),
      ...(facet === "thinking"
        ? confirmed === undefined ? {} : { thinking: confirmed }
        : existing?.thinking === undefined ? {} : { thinking: existing.thinking }),
    }
    if (next.model === undefined && next.thinking === undefined) {
      if (effectiveScoped) runtime.foreignCurrents.deleteFor(effectiveAccountId, foreignSessionID)
      else runtime.foreignCurrents.delete(foreignSessionID)
    } else {
      mapSet(runtime.foreignCurrents, foreignSessionID, next, effectiveAccountId, effectiveScoped)
    }
  }
  const repairReadback = (facet: "model" | "thinking", effective: string | undefined): void => {
    const catalog = mapGet(runtime.sessionCatalogs, foreignSessionID, effectiveAccountId, effectiveScoped)
    const learned = catalog?.[facet]
    if (catalog === undefined || learned === undefined || learned.currentValue === effective) return
    mapSet(
      runtime.sessionCatalogs,
      foreignSessionID,
      { ...catalog, [facet]: { ...learned, currentValue: effective } },
      effectiveAccountId,
      effectiveScoped,
    )
  }
  const applied: { model?: string; thinking?: string; receipts?: FrozenAppliedReceipts } = {}
  const receipts: { model?: FrozenFacetReceipt; thinking?: FrozenFacetReceipt } = {}
  const settleEffort = async (desired: string): Promise<void> => {
    const thinking = mapGet(runtime.sessionCatalogs, foreignSessionID, effectiveAccountId, effectiveScoped)?.thinking
    if (thinking === undefined || !thinking.values.includes(desired)) {
      return reject(
        "thinking",
        desired,
        thinking === undefined ? "no-advertised-catalog" : "not-advertised",
        thinking?.values,
      )
    }
    if (thinking.currentValue === desired) {
      receipts.thinking = buildFacetReceipt(desired, desired)
      return
    }
    const previous = thinking.currentValue ?? null
    const confirmed = await write(thinking.optionId, desired)
    const effective = confirmed ?? thinking.currentValue
    repairReadback("thinking", effective)
    if (confirmed !== undefined) updatePostWriteCurrent("thinking", confirmed)
    else if (thinking.currentValue !== undefined) updatePostWriteCurrent("thinking", thinking.currentValue)
    const receipt = buildFacetReceipt(desired, confirmed)
    receipts.thinking = receipt
    journal(runtime, {
      event: "thinking",
      childSession: childSessionID,
      foreignSession: foreignSessionID,
      requested: desired,
      effective: confirmed ?? previous ?? null,
      applied: true,
      confirmed: confirmed === desired,
      appliedState: receipt.appliedState,
      previous,
    })
    if (confirmed !== desired) {
      await onPartialApplied?.({
        ...(applied.model === undefined ? {} : { model: applied.model }),

        receipts: { ...receipts },
      })
      return reject("thinking", desired, confirmed === undefined ? "unconfirmed" : `misconfirmed (observed '${confirmed}')`, thinking.values)
    }
    applied.thinking = desired
  }
  if (selection !== undefined) {
    const sessionCatalog = mapGet(runtime.sessionCatalogs, foreignSessionID, effectiveAccountId, effectiveScoped)
    const advertisedModels = sessionCatalog?.model?.values
    if (advertisedModels === undefined) return reject("model", requested ?? selection.id, "no-advertised-catalog")
    const immutableCurrent =
      advertisedModels.length === 0
        ? sessionCatalog?.model?.currentValue
        : undefined
    if (immutableCurrent !== undefined && selection.id === immutableCurrent) {
      const desiredEffort = selection.variant ?? policy?.thinking
      if (desiredEffort !== undefined) {
        const thinking = mapGet(runtime.sessionCatalogs, foreignSessionID, effectiveAccountId, effectiveScoped)?.thinking
        if (thinking === undefined || !thinking.values.includes(desiredEffort)) {
          return reject(
            "thinking",
            desiredEffort,
            thinking === undefined ? "no-advertised-catalog" : "not-advertised",
            thinking?.values,
          )
        }
      }
      repairReadback("model", immutableCurrent)
      updatePostWriteCurrent("model", immutableCurrent)
      const receipt: FrozenFacetReceipt = {
        ...buildFacetReceipt(immutableCurrent, immutableCurrent),
        requested: selection.id,
      }
      receipts.model = receipt
      applied.model = immutableCurrent
      journal(runtime, {
        event: "model",
        childSession: childSessionID,
        foreignSession: foreignSessionID,
        requested: immutableCurrent,
        effective: immutableCurrent,
        applied: false,
      })
      if (desiredEffort !== undefined) await settleEffort(desiredEffort)
    } else {
      const effortChoices = resolveSessionEffortChoices({
        profile: runtime.options.profile,
        advertisedModelIds: advertisedModels,
        currentModelId: sessionCatalog?.model?.currentValue,
        currentThinkingValues: sessionCatalog?.thinking?.values,
        vendorCatalog: sessionCatalog?.vendorCatalog,
        requestedModelId: selection.id,
        requestedVariant: selection.variant,
      })
      const outcome = resolveModelSelection(
        runtime.options.profile,
        selection.id,
        selection.variant,
        advertisedModels,
        effortChoices,
      )
      if (outcome.kind === "unsupported") {
        if (outcome.reason === "unknown-effort" || outcome.reason === "unadvertised-effort") {
          const targetChoices = effortChoices(selection.id)
          const reason =
            outcome.reason === "unadvertised-effort" && targetChoices === undefined
              ? "no-advertised-catalog"
              : outcome.reason
          return reject("thinking", selection.variant ?? selection.id, reason, targetChoices)
        }
        return reject("model", selection.id, outcome.reason, advertisedModels)
      }
      const target = outcome.wireModelId
      const model = modelCatalog()
      if (model === undefined) return reject("model", selection.id, "no-advertised-catalog")
      const previous = model.currentValue ?? null
      let confirmed = target
      let wrote = false
      if (model.currentValue !== target) {
        wrote = true
        const observed = await write(model.optionId, target)
        if (observed === undefined) {
          await onPartialApplied?.({
            receipts: { model: buildFacetReceipt(target, undefined) },
          })
          return reject("model", selection.id, "unconfirmed", modelCatalog()?.values)
        }
        if (observed !== target) {
          await onPartialApplied?.({
            model: observed,
            receipts: { model: buildFacetReceipt(target, observed) },
          })
          return reject("model", selection.id, `misconfirmed (observed '${observed}')`, modelCatalog()?.values)
        }
        confirmed = observed
        const desiredEffort =
          outcome.effortClaim?.kind === "facet" ||
          (outcome.effortClaim?.kind === "id-encoded" &&
            mapGet(runtime.sessionCatalogs, foreignSessionID, effectiveAccountId, effectiveScoped)?.thinking !== undefined)
            ? outcome.effortClaim.value
            : outcome.effortClaim === undefined
              ? policy?.thinking
              : undefined
        const postModelThinking =
          mapGet(runtime.sessionCatalogs, foreignSessionID, effectiveAccountId, effectiveScoped)?.thinking?.currentValue
        if (postModelThinking !== undefined && (desiredEffort === undefined || postModelThinking !== desiredEffort)) {
          recordModelDefaultEffort(
            runtime,
            foreignSessionID,
            confirmed,
            postModelThinking,
            effectiveAccountId,
            effectiveScoped,
          )
        }
      }
      repairReadback("model", confirmed)
      updatePostWriteCurrent("model", confirmed)
      const receipt: FrozenFacetReceipt = {
        ...buildFacetReceipt(target, confirmed),
        requested: selection.id,
        ...modelReceiptExtras(outcome),
      }
      receipts.model = receipt
      applied.model = confirmed
      journal(runtime, {
        event: "model",
        childSession: childSessionID,
        foreignSession: foreignSessionID,
        requested: target,
        effective: confirmed,
        applied: wrote,
        ...(wrote ? { confirmed: true, appliedState: receipt.appliedState, previous } : {}),
        ...modelReceiptExtras(outcome),
      })
      if (outcome.effortClaim?.kind === "facet") await settleEffort(outcome.effortClaim.value)
      else if (outcome.effortClaim?.kind === "id-encoded") {
        // An explicit id-encoded effort settles on the selected session's own
        // live facet after the model write's relearn. A facetless row carries
        // its tier in the id alone (no invented write); a live facet that
        // cannot express the request keeps the strict refusal.
        if (mapGet(runtime.sessionCatalogs, foreignSessionID, effectiveAccountId, effectiveScoped)?.thinking !== undefined) {
          await settleEffort(outcome.effortClaim.value)
        }
      } else if (outcome.effortClaim === undefined && policy?.thinking !== undefined) await settleEffort(policy.thinking)
    }
  } else {
    const fresh = modelCatalog()
    if (fresh !== undefined) {
      journal(runtime, {
        event: "model",
        childSession: childSessionID,
        foreignSession: foreignSessionID,
        requested: rawRequested ?? null,
        effective: fresh.currentValue ?? null,
        applied: false,
      })
    }
    if (policy?.thinking !== undefined) await settleEffort(policy.thinking)
  }
  if (receipts.model !== undefined || receipts.thinking !== undefined) applied.receipts = receipts
  return applied.model === undefined && applied.thinking === undefined && applied.receipts === undefined
    ? undefined
    : applied
}
