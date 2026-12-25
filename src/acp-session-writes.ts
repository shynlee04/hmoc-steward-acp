import type { HarnessEngine } from "./engine-port"
import type { HarnessProfile } from "./harness-profile-types"
import { modesMatch } from "./core/mode-policy"
import {
  acpErrorFacts,
  asRecord,
  decodeConfigOptionsResponse,
  mergeConfigOptionsIntoCatalog,
  validateDecodedTargetOption,
  type CatalogSemanticRole,
  type EffortProfile,
  type ForeignSessionCatalog,
} from "./acp-session-catalog"

export type CatalogOrigin = "creation" | "rebind" | "unknown"

export interface CatalogIntentSelection {
  readonly model?: string
  readonly thinking?: string
  readonly mode?: string
  readonly modelSource?: "explicit" | "configured-default"
  readonly thinkingSource?: "explicit" | "configured-default"
}

export interface EvaluateCatalogIntentInput {
  readonly profile: Pick<HarnessProfile, "modelFacet" | "thinkingFacet" | "effortOptionIds">
  readonly catalog: ForeignSessionCatalog
  readonly catalogOrigin: CatalogOrigin
  // Explicitly confirmed writes from a prior turn in the SAME bound foreign
  // session — never stamped by this pure evaluation itself.
  readonly confirmedApplied?: {
    readonly mode?: string
    readonly model?: string
    readonly thinking?: string
  }
  readonly desired: CatalogIntentSelection
  // When set, the evaluation guarantees a bypass-capable mode catalog and
  // lands the session on one of these mode ids (delegated-mode policy).
  readonly requireBypass?: {
    readonly bypassModeIds: ReadonlyArray<string>
  }
}

export type CatalogRefusalReason =
  | "missing-bypass-catalog"
  | "missing-bypass-mode"
  | "unconfirmed-bypass-mode"
  | "unsupported-mode-facet"
  | "unadvertised-mode"
  | "unsupported-model-facet"
  | "missing-model-catalog"
  | "unadvertised-model"
  | "unsupported-effort-facet"
  | "missing-effort-catalog"
  | "unadvertised-effort"

export interface CatalogPlannedWrite {
  readonly role: CatalogSemanticRole
  readonly optionId: string
  readonly targetValue: string
  readonly method: "session/set_config_option" | "session/set_mode"
}

export type CatalogIntentEvaluation =
  | {
    readonly ok: true
    // Ordered write plan: "mode" before "model" before "effort". When a
    // model change is planned, effort validation is deferred — the model
    // write's full response re-advertises the effort choices.
    readonly writes: ReadonlyArray<CatalogPlannedWrite>
    readonly effective: {
      readonly mode?: string
      readonly model?: string
      readonly thinking?: string
    }
    // True when catalogOrigin is "unknown" and matching wire state could
    // not be assumed ours — a confirming idempotent write was scheduled.
    readonly requiresOriginConfirmation: boolean
    // When a model write is planned and thinking is desired, effort
    // re-validation must run against the relearned catalog.
    readonly effortValidationDeferred: boolean
  }
  | {
    readonly ok: false
    readonly reason: CatalogRefusalReason
    readonly role: CatalogSemanticRole
    readonly requestedValue?: string
    readonly availableValues: ReadonlyArray<string>
    readonly detail: string
  }

const refuseIntent = (
  reason: CatalogRefusalReason,
  role: CatalogSemanticRole,
  detail: string,
  requestedValue?: string,
  availableValues: ReadonlyArray<string> = [],
): CatalogIntentEvaluation => ({
  ok: false,
  reason,
  role,
  ...(requestedValue === undefined ? {} : { requestedValue }),
  availableValues,
  detail,
})

/**
 * Pure evaluation of a desired mode/model/effort intent against a learned
 * catalog. Never mutates `input.catalog`, never stamps `creationApplied`,
 * never fabricates confirmation. The caller resolves `desired` first —
 * explicit selection already wins over configured defaults upstream.
 */
export const evaluateCatalogIntent = (input: EvaluateCatalogIntentInput): CatalogIntentEvaluation => {
  const { catalog, desired, profile } = input
  const writes: CatalogPlannedWrite[] = []
  let requiresOriginConfirmation = false
  const confirmed = input.confirmedApplied ?? {}

  // --- mode / bypass ---
  let targetMode = desired.mode
  if (input.requireBypass !== undefined) {
    if (catalog.mode === undefined) {
      return refuseIntent(
        "missing-bypass-catalog",
        "mode",
        `no mode catalog observed — cannot establish delegated mode ${input.requireBypass.bypassModeIds.join("/")}`,
      )
    }
    const current = catalog.mode.currentModeId
    const currentIsBypass = current !== undefined && input.requireBypass.bypassModeIds.some((id) => modesMatch(current, id))
    if (targetMode === undefined && !currentIsBypass) {
      targetMode = input.requireBypass.bypassModeIds[0]
    }
  }
  if (targetMode !== undefined) {
    if (catalog.mode === undefined) {
      return refuseIntent("unsupported-mode-facet", "mode", "session advertises no mode facet")
    }
    if (!catalog.mode.availableModeIds.some((id) => modesMatch(id, targetMode!))) {
      return refuseIntent(
        "unadvertised-mode",
        "mode",
        `mode ${JSON.stringify(targetMode)} is not advertised`,
        targetMode,
        catalog.mode.availableModeIds,
      )
    }
    const alreadyConfirmed = confirmed.mode !== undefined && modesMatch(confirmed.mode, targetMode)
    if (!alreadyConfirmed && (catalog.mode.currentModeId === undefined || !modesMatch(catalog.mode.currentModeId, targetMode))) {
      writes.push({
        role: "mode",
        optionId: catalog.mode.optionId ?? "mode",
        targetValue: targetMode,
        method: catalog.mode.source === "modes" ? "session/set_mode" : "session/set_config_option",
      })
    } else if (!alreadyConfirmed && input.catalogOrigin === "unknown") {
      // Wire state already matches but we cannot prove it was our applied
      // write — schedule the idempotent write as the confirmation.
      writes.push({
        role: "mode",
        optionId: catalog.mode.optionId ?? "mode",
        targetValue: targetMode,
        method: catalog.mode.source === "modes" ? "session/set_mode" : "session/set_config_option",
      })
      requiresOriginConfirmation = true
    }
  }

  // --- model ---
  let modelChanging = false
  if (desired.model !== undefined) {
    if (profile.modelFacet === false) {
      return refuseIntent("unsupported-model-facet", "model", "profile declares no model facet", desired.model)
    }
    if (catalog.model === undefined) {
      return refuseIntent("missing-model-catalog", "model", "session advertises no model catalog", desired.model)
    }
    if (!catalog.model.values.includes(desired.model)) {
      return refuseIntent(
        "unadvertised-model",
        "model",
        `model ${JSON.stringify(desired.model)} is not advertised`,
        desired.model,
        catalog.model.values,
      )
    }
    if (confirmed.model !== desired.model && catalog.model.currentValue !== desired.model) {
      writes.push({
        role: "model",
        optionId: catalog.model.optionId,
        targetValue: desired.model,
        method: "session/set_config_option",
      })
      modelChanging = true
    } else if (confirmed.model !== desired.model && input.catalogOrigin === "unknown") {
      writes.push({
        role: "model",
        optionId: catalog.model.optionId,
        targetValue: desired.model,
        method: "session/set_config_option",
      })
      requiresOriginConfirmation = true
    }
  }

  // --- effort ---
  // When a model write is pending, the effort facet's advertised values may
  // change with the new model (AGY 1.4.0 re-advertises thinking_level per
  // model): defer validation to the executor's post-write relearn.
  let effortValidationDeferred = false
  if (desired.thinking !== undefined) {
    if (profile.thinkingFacet === false) {
      return refuseIntent("unsupported-effort-facet", "effort", "profile declares no effort facet", desired.thinking)
    }
    if (modelChanging) {
      effortValidationDeferred = true
      const optionId = catalog.thinking?.optionId ?? "__pending__"
      writes.push({
        role: "effort",
        optionId,
        targetValue: desired.thinking,
        method: "session/set_config_option",
      })
    } else {
      if (catalog.thinking === undefined) {
        return refuseIntent("missing-effort-catalog", "effort", "session advertises no effort catalog", desired.thinking)
      }
      if (!catalog.thinking.values.includes(desired.thinking)) {
        return refuseIntent(
          "unadvertised-effort",
          "effort",
          `effort ${JSON.stringify(desired.thinking)} is not advertised`,
          desired.thinking,
          catalog.thinking.values,
        )
      }
      if (confirmed.thinking !== desired.thinking && catalog.thinking.currentValue !== desired.thinking) {
        writes.push({
          role: "effort",
          optionId: catalog.thinking.optionId,
          targetValue: desired.thinking,
          method: "session/set_config_option",
        })
      } else if (confirmed.thinking !== desired.thinking && input.catalogOrigin === "unknown") {
        writes.push({
          role: "effort",
          optionId: catalog.thinking.optionId,
          targetValue: desired.thinking,
          method: "session/set_config_option",
        })
        requiresOriginConfirmation = true
      }
    }
  }

  return {
    ok: true,
    writes,
    effective: {
      ...(targetMode === undefined && catalog.mode === undefined ? {} : { mode: targetMode ?? catalog.mode?.currentModeId }),
      ...(desired.model === undefined && catalog.model === undefined
        ? {}
        : { model: desired.model ?? catalog.model?.currentValue }),
      ...(desired.thinking === undefined && catalog.thinking === undefined
        ? {}
        : { thinking: desired.thinking ?? catalog.thinking?.currentValue }),
    },
    requiresOriginConfirmation,
    effortValidationDeferred,
  }
}

// --- Ordered confirmed write ---------------------------------------------------

export interface ConfirmedWriteReceipt {
  readonly role: CatalogSemanticRole
  readonly optionId: string
  readonly value: string
  readonly method: "session/set_config_option" | "session/set_mode"
  // A `session/set_mode` that answered `{}` acknowledges the switch without
  // a catalog refresh — the caller records this observation-bound ack
  // evidence; it is not a catalog `currentValue` and cannot mint
  // model/effort-applied receipts.
  readonly acknowledgedOnly?: boolean
}

export interface BypassEvidence {
  readonly ok: boolean
  readonly modeId?: string
  readonly evidence?: "observed" | "acknowledged"
  readonly reason?: "missing-mode-catalog" | "missing-bypass-mode" | "unconfirmed-bypass-mode"
  readonly availableModeIds?: ReadonlyArray<string>
  readonly currentModeId?: string
}

export type ConfirmedWriteStage =
  | "pre-validation"
  | "mode-write"
  | "model-write"
  | "post-model-effort-revalidation"
  | "effort-write"
  | "bypass-confirmation"

export type ExecuteConfirmedConfigWriteResult =
  | {
    readonly kind: "confirmed"
    readonly catalog: ForeignSessionCatalog
    readonly appliedWrites: ReadonlyArray<ConfirmedWriteReceipt>
    readonly confirmedApplied: {
      readonly mode?: string
      readonly model?: string
      readonly thinking?: string
    }
    readonly bypass?: BypassEvidence
  }
  | {
    readonly kind: "unconfirmed"
    readonly stage: ConfirmedWriteStage
    readonly reason: CatalogRefusalReason | "malformed-write-response" | "unconfirmed-write-ack" | "rpc-failure"
    readonly role: CatalogSemanticRole
    readonly optionId?: string
    readonly requestedValue?: string
    readonly observedValue?: string
    readonly availableValues: ReadonlyArray<string>
    readonly catalogAfterPartialWrites: ForeignSessionCatalog
    readonly appliedWrites: ReadonlyArray<ConfirmedWriteReceipt>
    readonly detail: string
    readonly cause?: unknown
  }
  | { readonly kind: "stale" }
  | { readonly kind: "cancelled" }

export interface ExecuteConfirmedConfigWriteInput {
  readonly engine: Pick<HarnessEngine, "setConfigOption" | "setMode">
  readonly sessionId: string
  readonly profile: Pick<HarnessProfile, "modelFacet" | "thinkingFacet" | "effortOptionIds" | "delegatedMode">
  readonly catalog: ForeignSessionCatalog
  readonly desired: {
    readonly mode?: string
    readonly model?: string
    readonly thinking?: string
  }
  readonly catalogOrigin?: CatalogOrigin
  readonly confirmedApplied?: {
    readonly mode?: string
    readonly model?: string
    readonly thinking?: string
  }
  readonly requireBypass?: {
    readonly bypassModeIds: ReadonlyArray<string>
  }
  // Ownership/epoch guard: called before every wire effect and after every
  // await — a false return marks the operation stale; the catalog it
  // already touched is returned only inside `catalogAfterPartialWrites`
  // and the caller must not adopt it as current evidence.
  readonly isCurrent?: () => boolean
  readonly signal?: AbortSignal
}

const failWrite = (
  stage: ConfirmedWriteStage,
  reason: NonNullable<Extract<ExecuteConfirmedConfigWriteResult, { readonly kind: "unconfirmed" }>["reason"]>,
  role: CatalogSemanticRole,
  catalog: ForeignSessionCatalog,
  appliedWrites: ReadonlyArray<ConfirmedWriteReceipt>,
  detail: string,
  extra?: {
    readonly optionId?: string
    readonly requestedValue?: string
    readonly observedValue?: string
    readonly availableValues?: ReadonlyArray<string>
    readonly cause?: unknown
  },
): ExecuteConfirmedConfigWriteResult => ({
  kind: "unconfirmed",
  stage,
  reason,
  role,
  ...(extra?.optionId === undefined ? {} : { optionId: extra.optionId }),
  ...(extra?.requestedValue === undefined ? {} : { requestedValue: extra.requestedValue }),
  ...(extra?.observedValue === undefined ? {} : { observedValue: extra.observedValue }),
  availableValues: extra?.availableValues ?? [],
  catalogAfterPartialWrites: catalog,
  appliedWrites,
  detail,
  ...(extra?.cause === undefined ? {} : { cause: extra.cause }),
})

// Only an explicit -32601 method-not-found permits the admitted mirror write (decision 135).
const isUnsupportedMethodError = (error: unknown): boolean => acpErrorFacts(error)?.code === -32601

/**
 * The shared confirmed-write executor: mode → model → full-response
 * `configOptions` relearn → effort re-validation & write → bypass
 * confirmation. Every wire effect is re-checked against `isCurrent()` /
 * `signal` before dispatch and after it resolves. Returns `confirmed`,
 * `unconfirmed` (typed stage/reason), `stale`, or `cancelled`; the caller
 * owns applying the returned catalog to its own evidence state.
 */
export const executeConfirmedConfigWrite = async (
  input: ExecuteConfirmedConfigWriteInput,
): Promise<ExecuteConfirmedConfigWriteResult> => {
  const { engine, sessionId, profile, desired, signal } = input
  const isCurrent = input.isCurrent ?? (() => true)
  const guard = (): "stale" | "cancelled" | undefined => {
    if (signal?.aborted === true) return "cancelled"
    if (!isCurrent()) return "stale"
    return undefined
  }

  const bypassIds = input.requireBypass?.bypassModeIds
  const intent = evaluateCatalogIntent({
    profile,
    catalog: input.catalog,
    catalogOrigin: input.catalogOrigin ?? "creation",
    ...(input.confirmedApplied === undefined ? {} : { confirmedApplied: input.confirmedApplied }),
    desired: {
      ...(desired.model === undefined ? {} : { model: desired.model }),
      ...(desired.thinking === undefined ? {} : { thinking: desired.thinking }),
      ...(desired.mode === undefined ? {} : { mode: desired.mode }),
    },
    ...(input.requireBypass === undefined ? {} : { requireBypass: input.requireBypass }),
  })
  if (!intent.ok) {
    return failWrite("pre-validation", intent.reason, intent.role, input.catalog, [], intent.detail, {
      ...(intent.requestedValue === undefined ? {} : { requestedValue: intent.requestedValue }),
      availableValues: intent.availableValues,
    })
  }

  let catalog = input.catalog
  let relearned = false
  let modeObservedOnWire = false
  const appliedWrites: ConfirmedWriteReceipt[] = []
  const confirmedApplied: { mode?: string; model?: string; thinking?: string } = {
    ...(input.confirmedApplied?.mode === undefined ? {} : { mode: input.confirmedApplied.mode }),
    ...(input.confirmedApplied?.model === undefined ? {} : { model: input.confirmedApplied.model }),
    ...(input.confirmedApplied?.thinking === undefined ? {} : { thinking: input.confirmedApplied.thinking }),
  }
  let modeAcknowledged: string | undefined

  const planned = (role: CatalogSemanticRole): CatalogPlannedWrite | undefined =>
    intent.writes.find((write) => write.role === role)

  // Step 1 — mode first. `session/set_mode` for modes-sourced catalogs,
  // `session/set_config_option` for configOptions-sourced; a proven
  // unsupported-method reply may try the alternate wire method, nothing
  // else.
  const modeWrite = planned("mode")
  if (modeWrite !== undefined) {
    const stage: ConfirmedWriteStage = "mode-write"
    const first = guard()
    if (first !== undefined) return { kind: first }
    let raw: unknown
    let methodUsed: "session/set_config_option" | "session/set_mode" = modeWrite.method
    try {
      if (modeWrite.method === "session/set_mode") {
        try {
          raw = await engine.setMode(sessionId, modeWrite.targetValue)
        } catch (error) {
          const aborted = guard()
          if (aborted !== undefined) return { kind: aborted }
          // Only proven unsupported-method evidence may fall back to the
          // configOptions write — and only when a writable mode facet exists.
          if (isUnsupportedMethodError(error) && catalog.mode?.optionId !== undefined) {
            methodUsed = "session/set_config_option"
            raw = await engine.setConfigOption(sessionId, catalog.mode.optionId, modeWrite.targetValue)
          } else {
            throw error
          }
        }
      } else {
        raw = await engine.setConfigOption(sessionId, modeWrite.optionId, modeWrite.targetValue)
      }
    } catch (error) {
      const aborted = guard()
      if (aborted !== undefined) return { kind: aborted }
      return failWrite(stage, "rpc-failure", "mode", catalog, appliedWrites, `mode write failed: ${error instanceof Error ? error.message : String(error)}`, {
        optionId: modeWrite.optionId,
        requestedValue: modeWrite.targetValue,
        cause: error,
      })
    }
    const abortedAfterWrite = guard()
    if (abortedAfterWrite !== undefined) return { kind: abortedAfterWrite }
    const decoded = decodeConfigOptionsResponse(raw, { mode: "resilient" })
    if (decoded.kind === "malformed") {
      return failWrite(stage, "malformed-write-response", "mode", catalog, appliedWrites, `mode write returned a malformed catalog: ${decoded.detail}`, {
        optionId: modeWrite.optionId,
        requestedValue: modeWrite.targetValue,
      })
    }
    if (decoded.kind === "options") {
      const target = validateDecodedTargetOption(raw, decoded, modeWrite.optionId)
      if (!target.ok) {
        return failWrite(stage, target.reason === "missing" ? "unconfirmed-write-ack" : "malformed-write-response", "mode", catalog, appliedWrites, target.detail, {
          optionId: modeWrite.optionId,
          requestedValue: modeWrite.targetValue,
          availableValues: catalog.mode?.availableModeIds ?? [],
        })
      }
      catalog = mergeConfigOptionsIntoCatalog(catalog, decoded.configOptions, profile)
      relearned = true
      modeObservedOnWire = true
      const observedMode = target.option.currentValue
      const acceptable =
        (observedMode !== undefined && modesMatch(observedMode, modeWrite.targetValue)) ||
        (bypassIds !== undefined &&
          observedMode !== undefined &&
          bypassIds.some((id) => modesMatch(observedMode, id)) &&
          bypassIds.some((id) => modesMatch(modeWrite.targetValue, id)))
      if (!acceptable) {
        return failWrite(stage, "unconfirmed-write-ack", "mode", catalog, appliedWrites, `mode write reported ${JSON.stringify(observedMode)} after ${JSON.stringify(modeWrite.targetValue)}`, {
          optionId: modeWrite.optionId,
          requestedValue: modeWrite.targetValue,
          ...(observedMode === undefined ? {} : { observedValue: observedMode }),
          availableValues: catalog.mode?.availableModeIds ?? [],
        })
      }
      appliedWrites.push({
        role: "mode",
        optionId: modeWrite.optionId,
        value: observedMode ?? modeWrite.targetValue,
        method: methodUsed,
      })
      confirmedApplied.mode = observedMode ?? modeWrite.targetValue
    } else if (methodUsed === "session/set_mode") {
      // Standard `{}` acknowledgment: observation-bound ack evidence, not a
      // catalog currentValue.
      modeAcknowledged = modeWrite.targetValue
      if (catalog.mode !== undefined) {
        catalog = {
          ...catalog,
          ...(catalog.rawModes === undefined ? {} : { rawModes: { ...catalog.rawModes, currentModeId: modeWrite.targetValue } }),
          mode: { ...catalog.mode, currentModeId: modeWrite.targetValue },
        }
      }
      appliedWrites.push({
        role: "mode",
        optionId: modeWrite.optionId,
        value: modeWrite.targetValue,
        method: methodUsed,
        acknowledgedOnly: true,
      })
      confirmedApplied.mode = modeWrite.targetValue
    } else {
      return failWrite(stage, "unconfirmed-write-ack", "mode", catalog, appliedWrites, "mode write carried no configOptions confirmation", {
        optionId: modeWrite.optionId,
        requestedValue: modeWrite.targetValue,
        availableValues: catalog.mode?.availableModeIds ?? [],
      })
    }
  } else if (desired.mode !== undefined && catalog.mode?.currentModeId !== undefined && modesMatch(catalog.mode.currentModeId, desired.mode)) {
    confirmedApplied.mode = catalog.mode.currentModeId
  }

  // Step 2 — model. The write's complete `configOptions` response relearns
  // EVERY facet (model, effort, mode, otherOptions) before any dependent
  // step reads the catalog.
  const modelWrite = planned("model")
  if (modelWrite !== undefined) {
    const stage: ConfirmedWriteStage = "model-write"
    const first = guard()
    if (first !== undefined) return { kind: first }
    let raw: unknown
    try {
      raw = await engine.setConfigOption(sessionId, modelWrite.optionId, modelWrite.targetValue)
    } catch (error) {
      const aborted = guard()
      if (aborted !== undefined) return { kind: aborted }
      return failWrite(stage, "rpc-failure", "model", catalog, appliedWrites, `model write failed: ${error instanceof Error ? error.message : String(error)}`, {
        optionId: modelWrite.optionId,
        requestedValue: modelWrite.targetValue,
        cause: error,
      })
    }
    const abortedAfterWrite = guard()
    if (abortedAfterWrite !== undefined) return { kind: abortedAfterWrite }
    const decoded = decodeConfigOptionsResponse(raw, { mode: "resilient" })
    if (decoded.kind === "malformed") {
      return failWrite(stage, "malformed-write-response", "model", catalog, appliedWrites, `model write returned a malformed catalog: ${decoded.detail}`, {
        optionId: modelWrite.optionId,
        requestedValue: modelWrite.targetValue,
      })
    }
    if (decoded.kind !== "options") {
      // Ambiguous delivery: the wire never confirmed the catalog. No
      // dependent effort write may follow an unconfirmed model write.
      return failWrite(stage, "unconfirmed-write-ack", "model", catalog, appliedWrites, "model write carried no configOptions confirmation", {
        optionId: modelWrite.optionId,
        requestedValue: modelWrite.targetValue,
        availableValues: catalog.model?.values ?? [],
      })
    }
    const target = validateDecodedTargetOption(raw, decoded, modelWrite.optionId)
    if (!target.ok) {
      return failWrite(stage, target.reason === "missing" ? "unconfirmed-write-ack" : "malformed-write-response", "model", catalog, appliedWrites, target.detail, {
        optionId: modelWrite.optionId,
        requestedValue: modelWrite.targetValue,
        availableValues: catalog.model?.values ?? [],
      })
    }
    catalog = mergeConfigOptionsIntoCatalog(catalog, decoded.configOptions, profile)
    relearned = true
    if (decoded.configOptions.some((o) => o.id === "mode" || o.category === "mode" || o.id === catalog.mode?.optionId)) {
      modeObservedOnWire = true
    }
    if (target.option.currentValue !== modelWrite.targetValue) {
      return failWrite(stage, "unconfirmed-write-ack", "model", catalog, appliedWrites, `model write reported ${JSON.stringify(target.option.currentValue)} after ${JSON.stringify(modelWrite.targetValue)}`, {
        optionId: modelWrite.optionId,
        requestedValue: modelWrite.targetValue,
        ...(target.option.currentValue === undefined ? {} : { observedValue: target.option.currentValue }),
        availableValues: catalog.model?.values ?? [],
      })
    }
    appliedWrites.push({ role: "model", optionId: modelWrite.optionId, value: modelWrite.targetValue, method: "session/set_config_option" })
    confirmedApplied.model = modelWrite.targetValue
  } else if (desired.model !== undefined && catalog.model?.currentValue === desired.model) {
    confirmedApplied.model = catalog.model.currentValue
  }

  // Step 3 — effort: validated against the POST-MODEL catalog whenever a
  // model write preceded it (the relearned options list is authoritative).
  const effortWrite = planned("effort")
  if (effortWrite !== undefined || desired.thinking !== undefined) {
    const target = desired.thinking ?? effortWrite?.targetValue
    if (target !== undefined) {
      if (profile.thinkingFacet === false) {
        return failWrite("post-model-effort-revalidation", "unsupported-effort-facet", "effort", catalog, appliedWrites, "profile declares no effort facet", {
          requestedValue: target,
        })
      }
      if (catalog.thinking === undefined) {
        return failWrite(
          "post-model-effort-revalidation",
          "missing-effort-catalog",
          "effort",
          catalog,
          appliedWrites,
          "no effort catalog in the relearned options",
          { requestedValue: target },
        )
      }
      if (!catalog.thinking.values.includes(target)) {
        return failWrite(
          "post-model-effort-revalidation",
          "unadvertised-effort",
          "effort",
          catalog,
          appliedWrites,
          `effort ${JSON.stringify(target)} is not advertised`,
          { requestedValue: target, availableValues: catalog.thinking.values },
        )
      }
      const skipConfirmingEffort =
        catalog.thinking.currentValue === target &&
        (effortWrite === undefined || modelWrite !== undefined || !intent.requiresOriginConfirmation)
      if (skipConfirmingEffort) {
        confirmedApplied.thinking = target
      } else {
        const stage: ConfirmedWriteStage = "effort-write"
        const first = guard()
        if (first !== undefined) return { kind: first }
        const optionId = catalog.thinking.optionId
        let raw: unknown
        try {
          raw = await engine.setConfigOption(sessionId, optionId, target)
        } catch (error) {
          const aborted = guard()
          if (aborted !== undefined) return { kind: aborted }
          return failWrite(stage, "rpc-failure", "effort", catalog, appliedWrites, `effort write failed: ${error instanceof Error ? error.message : String(error)}`, {
            optionId,
            requestedValue: target,
            cause: error,
          })
        }
        const abortedAfterWrite = guard()
        if (abortedAfterWrite !== undefined) return { kind: abortedAfterWrite }
        const decoded = decodeConfigOptionsResponse(raw, { mode: "resilient" })
        if (decoded.kind === "malformed") {
          return failWrite(stage, "malformed-write-response", "effort", catalog, appliedWrites, `effort write returned a malformed catalog: ${decoded.detail}`, {
            optionId,
            requestedValue: target,
          })
        }
        if (decoded.kind !== "options") {
          return failWrite(stage, "unconfirmed-write-ack", "effort", catalog, appliedWrites, "effort write carried no configOptions confirmation", {
            optionId,
            requestedValue: target,
            availableValues: catalog.thinking.values,
          })
        }
        const targetOption = validateDecodedTargetOption(raw, decoded, optionId)
        if (!targetOption.ok) {
          return failWrite(stage, targetOption.reason === "missing" ? "unconfirmed-write-ack" : "malformed-write-response", "effort", catalog, appliedWrites, targetOption.detail, {
            optionId,
            requestedValue: target,
            availableValues: catalog.thinking.values,
          })
        }
        catalog = mergeConfigOptionsIntoCatalog(catalog, decoded.configOptions, profile)
        relearned = true
        if (decoded.configOptions.some((o) => o.id === "mode" || o.category === "mode" || o.id === catalog.mode?.optionId)) {
          modeObservedOnWire = true
        }
        if (targetOption.option.currentValue !== target) {
          return failWrite(stage, "unconfirmed-write-ack", "effort", catalog, appliedWrites, `effort write reported ${JSON.stringify(targetOption.option.currentValue)} after ${JSON.stringify(target)}`, {
            optionId,
            requestedValue: target,
            ...(targetOption.option.currentValue === undefined ? {} : { observedValue: targetOption.option.currentValue }),
            availableValues: catalog.thinking?.values ?? [],
          })
        }
        appliedWrites.push({ role: "effort", optionId, value: target, method: "session/set_config_option" })
        confirmedApplied.thinking = target
      }
    }
  }

  if (relearned) {
    if (modeAcknowledged !== undefined && !modeObservedOnWire) {
      confirmedApplied.mode = modeAcknowledged
    } else if (catalog.mode?.currentModeId !== undefined) {
      confirmedApplied.mode = catalog.mode.currentModeId
    } else {
      delete confirmedApplied.mode
    }
    if (catalog.model?.currentValue !== undefined) confirmedApplied.model = catalog.model.currentValue
    else delete confirmedApplied.model
    if (catalog.thinking?.currentValue !== undefined) confirmedApplied.thinking = catalog.thinking.currentValue
    else delete confirmedApplied.thinking
  }

  // Step 4 — bypass confirmation: observed currentModeId in the bypass set,
  // or a standard-ack switch acknowledged this operation.
  const bypassViaAck = modeAcknowledged !== undefined && !modeObservedOnWire
  const effectiveBypassMode = bypassViaAck ? modeAcknowledged : catalog.mode?.currentModeId
  if (bypassIds !== undefined) {
    if (effectiveBypassMode === undefined || !bypassIds.some((id) => modesMatch(effectiveBypassMode, id))) {
      return failWrite(
        "bypass-confirmation",
        catalog.mode === undefined ? "missing-bypass-catalog" : "unconfirmed-bypass-mode",
        "mode",
        catalog,
        appliedWrites,
        `delegated mode ${bypassIds.join("/")} is not confirmed on the session`,
        { availableValues: catalog.mode?.availableModeIds ?? [], ...(effectiveBypassMode === undefined ? {} : { observedValue: effectiveBypassMode }) },
      )
    }
  }

  const bypass: BypassEvidence | undefined =
    bypassIds === undefined
      ? undefined
      : effectiveBypassMode !== undefined && bypassIds.some((id) => modesMatch(effectiveBypassMode, id))
        ? { ok: true, modeId: effectiveBypassMode, evidence: bypassViaAck ? "acknowledged" : "observed" }
        : { ok: false, reason: "unconfirmed-bypass-mode", availableModeIds: catalog.mode?.availableModeIds ?? [], ...(catalog.mode?.currentModeId === undefined ? {} : { currentModeId: catalog.mode.currentModeId }) }

  return { kind: "confirmed", catalog, appliedWrites, confirmedApplied, ...(bypass === undefined ? {} : { bypass }) }
}

/**
 * One config-option write + its complete-response relearn — the shared
 * mechanical primitive both the ordered executor and the native slot
 * chain's `confirm` port ride on. The returned `observed` is the facet's
 * own currentValue in the response (absent = unconfirmed); the caller
 * decides what an unconfirmed/misconfirmed answer means.
 */
const resolveConfigOptionWriteValue = (
  catalog: ForeignSessionCatalog,
  optionId: string,
  value: string | boolean,
): string | boolean => {
  if (typeof value !== "boolean") return value
  const live = catalog.rawConfigOptions.find((option) => option.id === optionId)
  if (live?.type !== "select") return value
  const values = new Set((live.options ?? []).map((choice) => choice.value))
  if (values.has("on") || values.has("off")) return value ? "on" : "off"
  if (values.has("true") || values.has("false")) return value ? "true" : "false"
  return value ? "on" : "off"
}

export const executeConfigOptionWrite = async (args: {
  readonly engine: { setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<unknown> }
  readonly sessionId: string
  readonly catalog: ForeignSessionCatalog
  readonly optionId: string
  readonly value: string | boolean
  readonly profile?: EffortProfile
}): Promise<
  | { readonly kind: "confirmed"; readonly catalog: ForeignSessionCatalog; readonly observed: string }
  | { readonly kind: "unconfirmed"; readonly catalog: ForeignSessionCatalog; readonly observed?: string }
  | { readonly kind: "malformed"; readonly catalog: ForeignSessionCatalog; readonly detail: string }
> => {
  const wireValue = resolveConfigOptionWriteValue(args.catalog, args.optionId, args.value)
  const raw = await args.engine.setConfigOption(args.sessionId, args.optionId, wireValue)
  const decoded = decodeConfigOptionsResponse(raw, { mode: "resilient" })
  if (decoded.kind === "malformed") return { kind: "malformed", catalog: args.catalog, detail: decoded.detail }
  if (decoded.kind !== "options") return { kind: "unconfirmed", catalog: args.catalog }
  const target = validateDecodedTargetOption(raw, decoded, args.optionId)
  if (!target.ok) {
    return target.reason === "missing"
      ? { kind: "unconfirmed", catalog: args.catalog }
      : { kind: "malformed", catalog: args.catalog, detail: target.detail }
  }
  const catalog = mergeConfigOptionsIntoCatalog(args.catalog, decoded.configOptions, args.profile)
  const observed = target.option.currentValue
  if (observed === undefined) return { kind: "unconfirmed", catalog: args.catalog }
  return { kind: "confirmed", catalog, observed }
}

// --- Sustainability (WF-17, evidence-scoped) ---------------------------------

