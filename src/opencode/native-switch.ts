import { AcpError } from "../acp"
import type { SessionUpdate } from "../acp"
import type { HarnessProfile } from "../harness-profile"
import {
  catalogEvidenceRowInScope,
  foldDirectPerModelEfforts,
  freshestCatalogFacetEvidence,
  parseCatalogEvidence,
  resolveModelSelection,
  resolveSessionEffortChoices,
} from "../acp-session-core"
import type {
  CatalogBinaryStamp,
  CatalogEvidenceObservation,
  ForeignSessionCatalog,
} from "../acp-session-core"
import { resolveCatalogContextLimit } from "../core/catalog-evidence"
import { resolveAdvertisedMode } from "../core/mode-policy"
import { splitCompositeSelection } from "../core/model-ref"
import type { LiveSessionCatalogSnapshot } from "../core/trajectory-transition-planner"
import { confirmedFrozenFacet, frozenCreationSettings } from "../continuation-provenance"
import type { SwitchBinding, SwitchVerdict } from "./native-switch-reconcile"

export {
  createPendingSwitchReconcile,
  type PendingSwitchRead,
  type PendingSwitchReconcile,
  type SwitchBinding,
  type SwitchCandidateBinding,
  type SwitchVerdict,
} from "./native-switch-reconcile"

// The one live-catalog snapshot builder: mode support resolves through
// resolveAdvertisedMode so URI-addressed catalogs (Copilot `#agent`/`#plan`)
// match bare-slug profile candidates and vice versa.
export const buildLiveCatalogSnapshot = (input: {
  readonly profile: HarnessProfile
  readonly observed: ForeignSessionCatalog | undefined
  readonly baselineModeId?: string
  readonly supportsCompact?: boolean
}): LiveSessionCatalogSnapshot | undefined => {
  const { profile, observed, baselineModeId } = input
  if (observed === undefined) return undefined
  const availableModeIds = observed.mode?.availableModeIds
  const primaryVendorMode = baselineModeId ?? profile.delegatedMode
  const planCandidates = profile.planModes ?? (profile.planMode === undefined ? [] : [profile.planMode])
  const executeCandidates = profile.delegatedModes ?? [profile.delegatedMode]
  return {
    supportsModelWrite: observed.model !== undefined,
    supportsThinkingWrite: observed.thinking !== undefined,
    supportsModeOption: availableModeIds !== undefined,
    supportsPlanMode:
      availableModeIds !== undefined &&
      resolveAdvertisedMode(availableModeIds, planCandidates) !== undefined,
    supportsExecuteMode:
      availableModeIds !== undefined &&
      primaryVendorMode !== "" &&
      (resolveAdvertisedMode(availableModeIds, primaryVendorMode) !== undefined ||
        resolveAdvertisedMode(availableModeIds, executeCandidates) !== undefined),
    ...(observed.model?.values === undefined ? {} : { modelOptions: observed.model.values }),
    ...(observed.thinking?.values === undefined ? {} : { thinkingOptions: observed.thinking.values }),
    ...(input.supportsCompact === undefined ? {} : { supportsCompact: input.supportsCompact }),
  }
}

export interface SwitchSupportDeps {
  readonly profile: HarnessProfile
  readonly cwd: string
  readonly evidenceKey: string
  readonly storage: { readonly get: (key: string) => Promise<unknown> }
  readonly journal: (entry: Record<string, unknown>) => void
  readonly live: (accountId?: string) => {
    readonly running: boolean
    readonly acpBinaryProvenance?: CatalogBinaryStamp
    readonly boundAuthEpoch: number
    readonly knownAuthEpoch: number
    readonly boundAccountId?: string
  }
  readonly sessionCatalogs: ReadonlyMap<string, ForeignSessionCatalog>
  readonly sessionCatalogFor?: (foreignSessionID: string, accountId?: string) => ForeignSessionCatalog | undefined
  readonly writeEvidenceRow: (row: CatalogEvidenceObservation) => void
  readonly evidenceQueue: () => Promise<void>
}

export const createSwitchSupport = (deps: SwitchSupportDeps) => {
  const evidenceModelFacet = async (
    foreignSessionID: string,
    childSessionID: string,
    accountId?: string,
  ): Promise<{
    readonly current?: string
    readonly choices?: readonly string[]
    readonly thinking?: readonly string[]
    readonly directEffortByModel?: ReadonlyMap<string, readonly string[]>
    readonly vendorCatalog?: CatalogEvidenceObservation["vendorCatalog"]
  } | undefined> => {
    const doc = parseCatalogEvidence(await deps.storage.get(deps.evidenceKey).catch(() => undefined))
    if (doc === undefined) return undefined
    const live = deps.live(accountId)
    const acpBinary = live.acpBinaryProvenance ?? doc.acpBinary
    const authEpoch = live.running ? live.boundAuthEpoch : (doc.authEpoch ?? live.knownAuthEpoch)
    const effectiveAccountId = accountId !== undefined ? accountId : live.boundAccountId
    const inScopeRows = doc.updates.filter(
      (row) =>
        row.foreignSessionID === foreignSessionID &&
        (row.childSessionID === undefined || row.childSessionID === childSessionID) &&
        row.harness !== undefined &&
        row.cwd !== undefined &&
        row.authEpoch !== undefined &&
        catalogEvidenceRowInScope(row, {
          harness: deps.profile.id,
          cwd: deps.cwd,
          ...(acpBinary === undefined ? {} : { acpBinary }),
          authEpoch,
          accountId: effectiveAccountId ?? "default",
        }),
    )
    const freshest = freshestCatalogFacetEvidence(inScopeRows)
    const directEffortByModel = foldDirectPerModelEfforts(inScopeRows)
    let vendorCatalog: CatalogEvidenceObservation["vendorCatalog"]
    for (let i = inScopeRows.length - 1; i >= 0; i--) {
      const row = inScopeRows[i]!
      if (row.vendorCatalog !== undefined) {
        vendorCatalog = row.vendorCatalog
        break
      }
      if (row.source === "session/new" || row.source === "session/load") break
    }
    if (freshest.model === undefined && freshest.thinking === undefined && vendorCatalog === undefined && directEffortByModel.size === 0) return undefined
    return {
      ...(freshest.model?.current === undefined ? {} : { current: freshest.model.current }),
      ...(freshest.model === undefined || freshest.model.choices.length === 0 ? {} : { choices: freshest.model.choices }),
      ...(freshest.thinking === undefined || freshest.thinking.choices.length === 0 ? {} : { thinking: freshest.thinking.choices }),
      ...(directEffortByModel.size === 0 ? {} : { directEffortByModel }),
      ...(vendorCatalog === undefined ? {} : { vendorCatalog }),
    }
  }

  const resolveSwitchVerdict = async (input: {
    readonly bound: SwitchBinding & { readonly currentApplied?: { readonly thinkingCleared?: true } }
    readonly wireModel: string | undefined
    readonly observed: ForeignSessionCatalog | undefined
    readonly explicitOrigin?: boolean
  }): Promise<SwitchVerdict> => {
    if (input.bound.harness !== deps.profile.id) return { kind: "switch", cause: "harness" }
    const wireModel = input.wireModel
    if (wireModel === undefined) return { kind: "none" }
    const frozen = frozenCreationSettings(input.bound)
    const receipts = input.bound.creationApplied?.receipts
    const sessionNewCatalog = input.bound.creationCatalog?.source === "session/new" ? input.bound.creationCatalog : undefined
    const durableModel = receipts?.model?.applied ?? input.bound.creationApplied?.model ?? sessionNewCatalog?.model
    const thinkingCleared = input.bound.currentApplied?.thinkingCleared === true
    const durableThinking = thinkingCleared
      ? undefined
      : receipts?.thinking?.applied ?? input.bound.creationApplied?.thinking ?? sessionNewCatalog?.thinking
    if (input.bound.quotaFailover !== undefined && wireModel === input.bound.creationTransportRef && input.explicitOrigin !== true) {
      return { kind: "none" }
    }
    const modelMatchesCreation =
      durableModel === undefined ||
      input.bound.creationCatalog?.model === undefined ||
      durableModel === input.bound.creationCatalog.model
    const fallbackCreationThinking =
      !thinkingCleared && modelMatchesCreation ? input.bound.creationCatalog?.thinking : undefined
    const needsEvidence =
      input.observed === undefined ||
      input.observed.model === undefined ||
      deps.profile.dialect.sessionVendorCatalog !== undefined
    const evidence = needsEvidence
      ? await evidenceModelFacet(input.bound.foreignSessionID, input.bound.childSessionID, input.bound.accountId)
      : undefined
    const rawCatalogValues =
      input.observed?.model?.values ?? input.bound.creationCatalog?.choices?.model ?? evidence?.choices
    const catalogValues =
      rawCatalogValues !== undefined && rawCatalogValues.length > 0 ? rawCatalogValues : undefined
    const boundModel =
      input.observed?.model?.currentValue ??
      durableModel ??
      evidence?.current ??
      input.bound.creationCatalog?.model
    const { id: requestedId, variant: requestedVariant } = splitCompositeSelection(wireModel)
    if (catalogValues === undefined) {
      if (boundModel !== undefined) {
        const boundVariant = durableThinking ?? fallbackCreationThinking
        if (requestedId === boundModel && (requestedVariant === undefined || requestedVariant === boundVariant)) {
          return { kind: "none" }
        }
        if (input.observed === undefined) return { kind: "switch", cause: "model" }
      }
      return { kind: "unverifiable" }
    }
    const currentThinkingValues = (() => {
      if (input.observed !== undefined) {
        return input.observed.thinking?.values ??
          (deps.profile.dialect.sessionVendorCatalog !== undefined && input.observed.model !== undefined ? [] : undefined)
      }
      if (evidence?.thinking !== undefined && (evidence.current === undefined || evidence.current === boundModel)) {
        return evidence.thinking
      }
      // creationCatalog.choices.thinking describes the startup model, never a
      // different post-init model on a per-model effort harness.
      if (
        input.bound.creationCatalog?.choices?.thinking !== undefined &&
        (deps.profile.dialect.sessionVendorCatalog === undefined ||
          boundModel === undefined ||
          input.bound.creationCatalog.model === boundModel)
      ) {
        return input.bound.creationCatalog.choices.thinking
      }
      return undefined
    })()
    const vendorCatalog = input.observed?.vendorCatalog ?? evidence?.vendorCatalog
    const effortChoices = resolveSessionEffortChoices({
      profile: deps.profile,
      advertisedModelIds: catalogValues,
      currentModelId: boundModel,
      currentThinkingValues,
      vendorCatalog,
      ...(evidence?.directEffortByModel === undefined ? {} : { directEffortByModel: evidence.directEffortByModel }),
      requestedModelId: requestedId,
      requestedVariant,
    })
    const boundEffort =
      input.observed?.thinking?.currentValue ??
      durableThinking ??
      fallbackCreationThinking
    const baseOutcome = resolveModelSelection(
      deps.profile,
      requestedId,
      requestedVariant,
      catalogValues,
      effortChoices,
    )
    const bareModel = resolveModelSelection(deps.profile, requestedId, undefined, catalogValues)
    const deferredWireModelId =
      bareModel.kind !== "unsupported" && boundModel !== undefined && bareModel.wireModelId !== boundModel
        ? bareModel.wireModelId
        : undefined
    const deferWarmEffortToPostModelWrite =
      input.observed !== undefined &&
      deferredWireModelId !== undefined &&
      requestedVariant !== undefined &&
      vendorCatalog === undefined &&
      evidence?.directEffortByModel?.get(deferredWireModelId) === undefined &&
      (deps.profile.effortVocabulary === undefined || deps.profile.effortVocabulary.includes(requestedVariant)) &&
      !(baseOutcome.kind !== "unsupported" && baseOutcome.effortClaim?.kind === "id-encoded") &&
      (baseOutcome.kind === "unsupported"
        ? (baseOutcome.reason === "unadvertised-effort" ||
            (baseOutcome.reason === "unknown-effort" && deps.profile.effortVocabulary === undefined))
        : (baseOutcome.kind === "substituted" && baseOutcome.effortViaFacet !== undefined))
    const outcome =
      deferWarmEffortToPostModelWrite && deferredWireModelId !== undefined && requestedVariant !== undefined
        ? resolveModelSelection(
            deps.profile,
            requestedId,
            requestedVariant,
            catalogValues,
            (modelId) => (modelId === deferredWireModelId ? [requestedVariant] : effortChoices(modelId)),
          )
        : baseOutcome
    if (outcome.kind === "unsupported") {
      // BUG-4: cold switches must never refuse against stale creationCatalog
      // when the requested selection differs from the bound trajectory — rotate
      // fresh so live session/new validates the target catalog.
      if (input.observed === undefined && boundModel !== undefined) {
        if (requestedId === boundModel && (requestedVariant === undefined || requestedVariant === boundEffort)) {
          return { kind: "none" }
        }
        return {
          kind: "switch",
          cause: "model",
          ...(bareModel.kind === "unsupported" ? {} : { resolvedModel: bareModel.wireModelId }),
        }
      }
      return {
        kind: "refused",
        reason: outcome.reason,
        ...(outcome.requestedEffort === undefined ? {} : { requestedEffort: outcome.requestedEffort }),
      }
    }
    if (boundModel === undefined) return { kind: "unverifiable" }
    const modelDiffers = outcome.wireModelId !== boundModel
    const frozenThinking = confirmedFrozenFacet(frozen, "thinking")
    const targetChoices = effortChoices(outcome.wireModelId)
    // On a bare model switch, route frozen thinking carry through `carriedEffort`
    // so post-write live catalog narrowing cleanly clears thinking rather than
    // refusing an implicit bare model switch.
    const carryFrozenThinking = frozenThinking !== undefined && !modelDiffers
    const carriedEffort =
      modelDiffers &&
      outcome.effortClaim === undefined &&
      frozenThinking !== undefined &&
      (targetChoices === undefined || targetChoices.includes(frozenThinking))
        ? frozenThinking
        : undefined
    const wantedEffort = outcome.effortClaim?.value ?? (carryFrozenThinking ? frozenThinking : undefined)
    const idEncodedWithoutFacet =
      outcome.effortClaim?.kind === "id-encoded" &&
      currentThinkingValues === undefined &&
      !modelDiffers
    const effortDiffers =
      !idEncodedWithoutFacet &&
      wantedEffort !== undefined &&
      (wantedEffort !== boundEffort || modelDiffers)
    if (!modelDiffers && !effortDiffers) {
      return requestedVariant === undefined ? { kind: "none" } : { kind: "none", outcome }
    }
    return {
      kind: "in-place",
      ...(modelDiffers ? { resolvedModel: outcome.wireModelId } : {}),
      ...(effortDiffers ? { resolvedEffort: wantedEffort } : {}),
      ...(carriedEffort === undefined ? {} : { carriedEffort }),
      outcome,
    }
  }

  const seedContextBound = async (
    childSessionID: string,
    selectedModel: string | undefined,
    policy: { readonly contextLimits?: Readonly<Record<string, number>> } | undefined,
    accountId?: string,
  ): Promise<{ readonly tokens: number; readonly source: string } | undefined> => {
    const doc = parseCatalogEvidence(await deps.storage.get(deps.evidenceKey).catch(() => undefined))
    const effectiveModel = selectedModel ?? doc?.currentModel
    const scopedRows = (() => {
      if (doc === undefined) return []
      const live = deps.live(accountId)
      const resolvedAccountId = accountId !== undefined ? accountId : live.boundAccountId
      const admissionScope = {
        harness: deps.profile.id,
        cwd: deps.cwd,
        ...((live.acpBinaryProvenance ?? doc.acpBinary) === undefined
          ? {}
          : { acpBinary: live.acpBinaryProvenance ?? doc.acpBinary }),
        authEpoch: live.running ? live.boundAuthEpoch : (doc.authEpoch ?? live.knownAuthEpoch),
        ...(resolvedAccountId === undefined && accountId === undefined && !("boundAccountId" in live)
          ? {}
          : { accountId: resolvedAccountId ?? "default" }),
      }
      return doc.updates.filter((row) => row.contextLimit !== undefined && catalogEvidenceRowInScope(row, admissionScope))
    })()
    const resolved = resolveCatalogContextLimit({
      modelId: effectiveModel,
      scopedRows,
      operatorLimits: policy?.contextLimits,
      operatorModelId: selectedModel ?? deps.profile.sentinelModel,
      fallbackModelId: deps.profile.sentinelModel,
      allowNewerOverflowOverride: true,
    })
    if (resolved === undefined || resolved.tokens <= 0) return undefined
    const source =
      resolved.source === "operator-override"
        ? "operator-override"
        : resolved.source === "context-overflow"
          ? "learned-overflow"
          : "documented"
    deps.journal({
      event: "seed-context-bound",
      childSession: childSessionID,
      model: effectiveModel ?? selectedModel ?? null,
      bound: resolved.tokens,
      provenance: source,
    })
    return { tokens: resolved.tokens, source }
  }

  const recordContextOverflow = (
    error: unknown,
    turn: { readonly sent: SwitchBinding; readonly childSessionID: string },
    owner?: {
      readonly accountId: string | undefined
      readonly boundAuthEpoch: number
      readonly provenance: CatalogBinaryStamp | undefined
    },
  ): Promise<void> | undefined => {
    if (!(error instanceof AcpError)) return undefined
    const tokens =
      error.data === undefined ? undefined : deps.profile.dialect.errorData?.(error.data)?.contextOverflowTokens
    if (tokens === undefined) return undefined
    const live = owner === undefined ? deps.live(turn.sent.accountId) : undefined
    const resolvedAccountId = owner !== undefined ? owner.accountId : (turn.sent.accountId ?? live?.boundAccountId)
    const accountId = resolvedAccountId ?? "default"
    const acpBinary = owner !== undefined ? owner.provenance : live?.acpBinaryProvenance
    const authEpoch = owner !== undefined ? owner.boundAuthEpoch : (live?.boundAuthEpoch ?? 0)
    const catalog = deps.sessionCatalogFor === undefined
      ? deps.sessionCatalogs.get(turn.sent.foreignSessionID)
      : deps.sessionCatalogFor(turn.sent.foreignSessionID, resolvedAccountId)
    const model = catalog?.model?.currentValue ?? turn.sent.creationApplied?.model
    if (model === undefined) return undefined
    deps.writeEvidenceRow({
      source: "context-overflow",
      observedAt: new Date().toISOString(),
      foreignSessionID: turn.sent.foreignSessionID,
      childSessionID: turn.childSessionID,
      harness: deps.profile.id,
      ...(acpBinary === undefined ? {} : { acpBinary }),
      authEpoch,
      accountId,
      cwd: deps.cwd,
      contextLimit: { model, tokens },
    })
    deps.journal({
      event: "catalog-evidence",
      outcome: "context-overflow-learned",
      key: deps.evidenceKey,
      childSession: turn.childSessionID,
      foreignSession: turn.sent.foreignSessionID,
      model,
      tokens,
    })
    return deps.evidenceQueue()
  }

  const recordUsageBound = (
    update: SessionUpdate,
    turn: { readonly sent: SwitchBinding; readonly childSessionID: string },
    owner: {
      readonly accountId: string | undefined
      readonly boundAuthEpoch: number
      readonly provenance: CatalogBinaryStamp | undefined
    },
  ): Promise<void> | undefined => {
    const tokens = update.size
    if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0) return undefined
    const accountId = owner.accountId ?? "default"
    const catalog = deps.sessionCatalogFor === undefined
      ? deps.sessionCatalogs.get(turn.sent.foreignSessionID)
      : deps.sessionCatalogFor(turn.sent.foreignSessionID, owner.accountId)
    const model = catalog?.model?.currentValue ?? turn.sent.creationApplied?.model
    if (model === undefined) return undefined
    deps.writeEvidenceRow({
      source: "usage_update",
      observedAt: new Date().toISOString(),
      foreignSessionID: turn.sent.foreignSessionID,
      childSessionID: turn.childSessionID,
      harness: deps.profile.id,
      ...(owner.provenance === undefined ? {} : { acpBinary: owner.provenance }),
      authEpoch: owner.boundAuthEpoch,
      accountId,
      cwd: deps.cwd,
      contextLimit: { model, tokens },
    })
    return deps.evidenceQueue()
  }

  return { evidenceModelFacet, resolveSwitchVerdict, seedContextBound, recordContextOverflow, recordUsageBound }
}
