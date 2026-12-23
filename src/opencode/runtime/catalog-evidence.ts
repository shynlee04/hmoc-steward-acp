import type { LoadSessionResult } from "../../acp"
import {
  extractCatalogFacetEvidence,
  type CatalogEvidenceObservation,
  type CatalogEvidence,
  parseCatalogEvidence,
  unchangedContextLimitObservation,
  catalogEvidenceRowInScope,
  freshestCatalogFacetEvidence,
  type CatalogObservationSource,
  findCatalogFacet,
  catalogEvidenceKey,
} from "../../acp-session-core"
import type { ForeignCurrentClaim } from "../../continuation-provenance"
import type { CanonicalHarnessSession } from "../provider-types"
import { journal } from "./journal"
import { accountKeyOf, mapGet, mapHas } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"
import { catalogEvidenceLocks } from "../../core/scoped-lock"
import { normalizeObservedModelContextLimits, sessionAuthVerifiedFor } from "../../core/discovery-helpers"

const EVIDENCE_TAIL = 8

// The serialized append-and-refresh: every evidence row — a catalog
// observation or an NBR-06 learned context-overflow — lands through the
// same ordered writer so the bounded tail and refreshed catalog fields
// stay consistent. The shared `catalogEvidenceLocks` pool serializes this
// read-merge-write against discovery's same-key evidence writes.
export const writeEvidenceRow = (runtime: ProviderRuntime, row: CatalogEvidenceObservation): void => {
  runtime.evidenceQueue = runtime.evidenceQueue.catch(() => { }).then(() =>
    catalogEvidenceLocks.run(runtime.options.storage, runtime.evidenceHarness, () => persistEvidenceRow(runtime, row)))
}

const persistEvidenceRow = async (runtime: ProviderRuntime, row: CatalogEvidenceObservation): Promise<void> => {
  try {
    const raw = await runtime.options.storage.get(runtime.evidenceKey)
    let prev: CatalogEvidence | undefined
    let prior: readonly CatalogEvidenceObservation[] = []
    if (raw !== undefined) {
      const doc = parseCatalogEvidence(raw)
      if (doc === undefined) {
        journal(runtime, { event: "catalog-evidence", outcome: "replaced-malformed", key: runtime.evidenceKey })
      } else {
        prev = doc
        prior = doc.updates
      }
    }
    // ND-42: usage telemetry repeats a bound fact every turn — only a
    // genuinely new or changed bound earns a tail slot, so per-turn
    // frames can never flood the bounded tail or evict catalog rows.
    const usageLimit = row.source === "usage_update" ? row.contextLimit : undefined
    if (usageLimit !== undefined && prev !== undefined && unchangedContextLimitObservation(row, prior)) {
      if (runtime.publishedContextLimits.getFor(row.accountId, usageLimit.model) !== usageLimit.tokens) {
        try {
          await runtime.options.onCatalogObservation?.(prev)
          runtime.publishedContextLimits.setFor(row.accountId, usageLimit.model, usageLimit.tokens)
        } catch (error) {
          journal(runtime, {
            event: "catalog-evidence",
            outcome: "publish-failed",
            key: runtime.evidenceKey,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
      return
    }
    const updates = [...prior, row].slice(-EVIDENCE_TAIL)
    // Same-scope refresh (MH-28 S-2/P-5): the document's catalog
    // arrays always describe the freshest observation in the tail
    // that provably belongs to the DOCUMENT's own scope — a
    // first-write snapshot never masks newer same-scope evidence, and
    // a differently-scoped row in the shared tail neither refreshes
    // those arrays nor is hidden by them. Row scope is proven on the
    // stamps this driver wrote — harness, the observing engine's own
    // binary provenance, its bound authEpoch and this lane's cwd; a
    // doc stamped for a different artifact/epoch/workspace keeps its
    // arrays untouched even though the row still appends to the
    // honest log (document fields it leaves unstamped stay
    // unconstrained, matching the reader's rule).
    const docScope = prev === undefined
      ? undefined
      : {
        harness: prev.harness,
        ...(prev.acpBinary === undefined ? {} : { acpBinary: prev.acpBinary }),
        ...(prev.authEpoch === undefined ? {} : { authEpoch: prev.authEpoch }),
        ...(prev.accountId === undefined ? {} : { accountId: prev.accountId }),
        ...(prev.cwd === undefined ? {} : { cwd: prev.cwd }),
      }
    // Recovering from a prior signed-out lockout on the same binary + cwd
    // carries full session/new catalog truth for the new authEpoch cleanly
    // without stranding the top-level document on the pre-recovery epoch.
    const sameBinaryCwdEpochAdvance =
      prev !== undefined &&
      row.source === "session/new" &&
      typeof row.authEpoch === "number" &&
      (prev.authEpoch === undefined || row.authEpoch > prev.authEpoch) &&
      catalogEvidenceRowInScope(row, {
        harness: prev.harness,
        ...(prev.acpBinary === undefined ? {} : { acpBinary: prev.acpBinary }),
        ...(prev.cwd === undefined ? {} : { cwd: prev.cwd }),
      })
    const effectiveDocScope = sameBinaryCwdEpochAdvance && docScope !== undefined
      ? {
        ...docScope,
        authEpoch: row.authEpoch,
        ...(row.accountId === undefined ? {} : { accountId: row.accountId }),
      }
      : docScope
    const inDocScope = (entry: CatalogEvidenceObservation): boolean =>
      effectiveDocScope === undefined || catalogEvidenceRowInScope(entry, effectiveDocScope)
    const scopeMatches = inDocScope(row)
    const scopedUpdates = updates.filter(inDocScope)
    const freshest = freshestCatalogFacetEvidence(scopedUpdates)
    const models = scopedUpdates.length > 0 ? freshest.model?.choices : (freshest.model?.choices ?? prev?.models)
    const currentModel = scopedUpdates.length > 0 ? freshest.model?.current : (freshest.model?.current ?? prev?.currentModel)
    const thinking = scopedUpdates.length > 0 ? freshest.thinking?.choices : (freshest.thinking?.choices ?? prev?.thinking)
    const currentThinking = scopedUpdates.length > 0 ? freshest.thinking?.current : (freshest.thinking?.current ?? prev?.currentThinking)
    const permissions = scopedUpdates.length > 0 ? freshest.permissions?.choices : (freshest.permissions?.choices ?? prev?.permissions)
    const currentPermissions = scopedUpdates.length > 0 ? freshest.permissions?.current : (freshest.permissions?.current ?? prev?.currentPermissions)
    const sessionAuthVerified = scopedUpdates.length > 0 ? freshest.sessionAuthVerified : (freshest.sessionAuthVerified ?? prev?.sessionAuthVerified)
    const catalog = scopedUpdates.length > 0 ? freshest.model?.catalog : (freshest.model?.catalog ?? prev?.catalog)
    const docAuthEpoch = sameBinaryCwdEpochAdvance ? row.authEpoch : prev?.authEpoch
    const docAccountId = sameBinaryCwdEpochAdvance ? (row.accountId ?? prev?.accountId) : prev?.accountId
    const doc: CatalogEvidence = {
      v: 1,
      harness: runtime.evidenceHarness,
      ...(prev?.acpBinary === undefined ? {} : { acpBinary: prev.acpBinary }),
      ...(docAuthEpoch === undefined ? {} : { authEpoch: docAuthEpoch }),
      ...(docAccountId === undefined ? {} : { accountId: docAccountId }),
      ...(prev?.cwd === undefined ? {} : { cwd: prev.cwd }),
      ...(scopeMatches
        ? {
          observedAt: updates.at(-1)?.observedAt ?? prev?.observedAt,
          ...(models !== undefined && models.length > 0 ? { models } : {}),
          ...(currentModel === undefined ? {} : { currentModel }),
          ...(thinking !== undefined && thinking.length > 0 ? { thinking } : {}),
          ...(currentThinking === undefined ? {} : { currentThinking }),
          ...(permissions !== undefined && permissions.length > 0 ? { permissions } : {}),
          ...(currentPermissions === undefined ? {} : { currentPermissions }),
          ...(sessionAuthVerified === undefined ? {} : { sessionAuthVerified }),
          ...(catalog === undefined ? {} : { catalog }),
        }
        : {
          ...(prev?.observedAt === undefined ? {} : { observedAt: prev.observedAt }),
          ...(prev?.models === undefined ? {} : { models: prev.models }),
          ...(prev?.currentModel === undefined ? {} : { currentModel: prev.currentModel }),
          ...(prev?.thinking === undefined ? {} : { thinking: prev.thinking }),
          ...(prev?.currentThinking === undefined ? {} : { currentThinking: prev.currentThinking }),
          ...(prev?.permissions === undefined ? {} : { permissions: prev.permissions }),
          ...(prev?.currentPermissions === undefined ? {} : { currentPermissions: prev.currentPermissions }),
          ...(prev?.sessionAuthVerified === undefined ? {} : { sessionAuthVerified: prev.sessionAuthVerified }),
          ...(prev?.catalog === undefined ? {} : { catalog: prev.catalog }),
        }),
      ...(prev?.modes === undefined ? {} : { modes: prev.modes }),
      ...(prev?.currentMode === undefined ? {} : { currentMode: prev.currentMode }),
      updates,
    }
    await runtime.options.storage.set(runtime.evidenceKey, doc)
    if (row.source === "usage_update") {
      journal(runtime, {
        event: "catalog-evidence",
        outcome: "usage-bound-learned",
        key: runtime.evidenceKey,
        childSession: row.childSessionID,
        foreignSession: row.foreignSessionID,
        model: row.contextLimit?.model,
        tokens: row.contextLimit?.tokens,
      })
    }
    // MH-24: the landed document is the publication seam — hand it to
    // the registration so the provider's advertised inventory refreshes
    // inside the same serialized order the evidence was written in.
    try {
      await runtime.options.onCatalogObservation?.(doc)
      if (usageLimit !== undefined) runtime.publishedContextLimits.setFor(row.accountId, usageLimit.model, usageLimit.tokens)
    } catch (error) {
      journal(runtime, {
        event: "catalog-evidence",
        outcome: "publish-failed",
        key: runtime.evidenceKey,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  } catch (error) {
    journal(runtime, {
      event: "catalog-evidence",
      outcome: "write-failed",
      key: runtime.evidenceKey,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

export const recordCatalogObservation = (
  runtime: ProviderRuntime,
  source: CatalogObservationSource,
  session: Pick<CanonicalHarnessSession, "provenance"> | undefined,
  foreignSessionID: string,
  childSessionID: string | undefined,
  carrier: Pick<LoadSessionResult, "configOptions" | "vendorCatalog" | "vendorCatalogStatus" | "modelContextLimits" | "latestAuthStatus">,
  observedAt: string,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const { configOptions, vendorCatalog, vendorCatalogStatus } = carrier
  if (vendorCatalogStatus === "malformed") {
    journal(runtime, { event: "catalog-evidence", outcome: "malformed-vendor-carrier", source, foreignSessionID })
  }
  const authApplicable = source === "session/new" || source === "session/load"
  const authObserved = carrier.latestAuthStatus !== undefined
  const sessionAuthVerified = authApplicable && sessionAuthVerifiedFor(carrier.latestAuthStatus, foreignSessionID)
  const modelContextLimits = normalizeObservedModelContextLimits(carrier.modelContextLimits)
  if (
    configOptions === undefined &&
    vendorCatalog === undefined &&
    modelContextLimits === undefined &&
    !(authApplicable && (authObserved || sessionAuthVerified))
  ) return
  const model = extractCatalogFacetEvidence(findCatalogFacet(configOptions, "model"))
  const thinking = extractCatalogFacetEvidence(findCatalogFacet(configOptions, "effort", runtime.options.profile))
  const permissions = extractCatalogFacetEvidence(findCatalogFacet(configOptions, "permissions", runtime.options.profile))
  const owningSlot = runtime.enginePool.slotForForeign(foreignSessionID, scoped ? accountKeyOf(accountId) : undefined)
  const resolvedAccountId = scoped
    ? accountId
    : (owningSlot?.accountId ??
      (mapHas(runtime.sessionAccountIds, foreignSessionID)
        ? mapGet(runtime.sessionAccountIds, foreignSessionID)
        : runtime.boundAccountId))
  writeEvidenceRow(runtime, {
    source,
    observedAt,
    foreignSessionID,
    ...(childSessionID === undefined ? {} : { childSessionID }),
    // Per-row scope (MH-28 S-2/P-5): the harness this driver owns, the
    // binary the OBSERVING engine was actually spawned against, the auth
    // epoch that engine bound at, the resolved account, and this lane's cwd.
    harness: runtime.evidenceHarness,
    ...(session?.provenance === undefined ? {} : { acpBinary: session.provenance }),
    authEpoch: owningSlot?.boundAuthEpoch ?? runtime.boundAuthEpoch,
    accountId: resolvedAccountId ?? "default",
    cwd: runtime.options.cwd,
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(vendorCatalog === undefined ? {} : { vendorCatalog }),
    ...(modelContextLimits === undefined
      ? {}
      : { modelContextLimits: modelContextLimits.map((limit) => ({ model: limit.modelId, tokens: limit.tokens })) }),
    ...(authApplicable ? { sessionAuthVerified } : {}),
  })
}

// MH-26: the freshest in-scope foreign-reported claim a session left
// behind — filtered through `catalogEvidenceRowInScope` so out-of-scope
// rows cannot contaminate inspection, `row.childSessionID` so a re-minted
// id's rows attribute only to the child that wrote them (unattributed
// legacy rows stay admissible), and skipping pre-write `session/new`
// rows when creation writes ran via RPC response only (`postWriteOnly`).
export const latestEvidenceClaim = async (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  postWriteOnly: boolean,
  childSessionID: string,
  accountId?: string,
  scoped = accountId !== undefined,
): Promise<ForeignCurrentClaim | undefined> => {
  const doc = parseCatalogEvidence(await runtime.options.storage.get(catalogEvidenceKey(runtime.options.profile.id)).catch(() => undefined))
  if (doc === undefined) return undefined
  const effectiveScoped = scoped || runtime.childAccountIds.has(childSessionID)
  const effectiveAccountId = scoped ? accountId : runtime.childAccountIds.get(childSessionID)
  const owningSlot =
    runtime.enginePool.slotForForeign(foreignSessionID, effectiveScoped ? accountKeyOf(effectiveAccountId) : undefined) ??
    (effectiveScoped ? runtime.enginePool.peekSlot(effectiveAccountId) : runtime.enginePool.currentSlot())
  const acpBinary = owningSlot?.session?.provenance ?? doc.acpBinary
  const authEpoch = owningSlot?.session !== undefined ? owningSlot.boundAuthEpoch : (doc.authEpoch ?? runtime.knownAuthEpoch)
  const expectedAccountId = effectiveScoped ? (effectiveAccountId ?? "default") : (owningSlot?.accountId ?? "default")
  const inScopeRows = doc.updates.filter(
    (row) =>
      row.foreignSessionID === foreignSessionID &&
      (row.childSessionID === undefined || row.childSessionID === childSessionID) &&
      (!postWriteOnly || row.source !== "session/new") &&
      row.harness !== undefined &&
      row.cwd !== undefined &&
      row.authEpoch !== undefined &&
      catalogEvidenceRowInScope(row, {
        harness: runtime.options.profile.id,
        cwd: runtime.options.cwd,
        ...(acpBinary === undefined ? {} : { acpBinary }),
        authEpoch,
        accountId: expectedAccountId,
      }),
  )
  const freshest = freshestCatalogFacetEvidence(inScopeRows)
  const claim: ForeignCurrentClaim = {
    ...(freshest.model?.current === undefined ? {} : { model: freshest.model.current }),
    ...(freshest.thinking?.current === undefined ? {} : { thinking: freshest.thinking.current }),
  }
  return claim.model === undefined && claim.thinking === undefined ? undefined : claim
}
