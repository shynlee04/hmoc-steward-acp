import { AcpError, type WireDialect } from "../../acp"
import { resolveModelSelection, resolveSessionEffortChoices } from "../../acp-session-core"
import { splitCompositeSelection } from "../../core/model-ref"
import { currentSettingsView } from "../../core/native-binding"
import type { NativeCreationPolicy, OwnedTrajectoryBinding } from "../provider-types"
import type { SwitchVerdict } from "../native-switch"
import { ROOT_BINDING_PREFIX } from "./binding-format"
import { persistBinding } from "./binding-storage"
import { writeInPlaceSettings } from "./continuation-settings"
import { admitInitSettings } from "./creation-settings"
import type { RuntimeServingSession } from "./engine-session"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import { mapGet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"
import type { Turn } from "./turn-stream"

export interface TurnSideEffects {
  producedText: boolean
  thoughtChars: number
  toolCalls: number
  plans: number
  subagentEvents: number
  permissionAsks: number
  fsReads: number
  fsWrites: number
}

export const createTurnSideEffects = (): TurnSideEffects => ({
  producedText: false,
  thoughtChars: 0,
  toolCalls: 0,
  plans: 0,
  subagentEvents: 0,
  permissionAsks: 0,
  fsReads: 0,
  fsWrites: 0,
})

export const hasTurnSideEffects = (effects: TurnSideEffects): boolean =>
  effects.producedText ||
  effects.thoughtChars > 0 ||
  effects.toolCalls > 0 ||
  effects.plans > 0 ||
  effects.subagentEvents > 0 ||
  effects.permissionAsks > 0 ||
  effects.fsReads > 0 ||
  effects.fsWrites > 0

export const isQuotaStopReason = (dialect: WireDialect, stopReason: string | undefined): stopReason is string =>
  typeof stopReason === "string" && dialect.isQuotaStopReason?.(stopReason) === true

export const quotaStopReasonError = (runtime: ProviderRuntime, stopReason: string): AcpError =>
  AcpError.fromQuotaStopReason(stopReason, runtime.options.profile.dialect)

const failoverNote = (fromModel: string, toTarget: string): string =>
  `[failover] model "${fromModel}" reported quota/credit exhaustion — failed over to "${toTarget}"`

const resolveTarget = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  failedModel: string | undefined,
  accountId?: string,
  scoped = accountId !== undefined,
): { readonly target: string; readonly modelId: string; readonly effort?: string; readonly fromLabel: string } | undefined => {
  const raw = runtime.options.profile.subagentQuotaFailover
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  const target = raw.trim()
  const parsed = splitCompositeSelection(target)
  if (parsed.id === "" || parsed.variant === "" || parsed.variant?.includes("#")) return undefined
  if (failedModel === parsed.id) return undefined
  const activeEffort = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)?.thinking?.currentValue
  const fromLabel = failedModel === undefined
    ? runtime.options.profile.sentinelModel
    : activeEffort === undefined
      ? failedModel
      : `${failedModel}#${activeEffort}`
  return {
    target,
    modelId: parsed.id,
    ...(parsed.variant === undefined ? {} : { effort: parsed.variant }),
    fromLabel,
  }
}

const isQuotaFailure = (error: unknown): error is AcpError =>
  error instanceof AcpError && error.failureClass === "quota"

type FailoverRollback =
  | { readonly kind: "not-mutated" }
  | { readonly kind: "restored" }
  | { readonly kind: "failed" }

// A partial `admitInitSettings` leaves the live session on a half-applied
// failover selection. Best-effort restore the prior confirmed model/effort
// through the same confirmed-write path; when that is impossible the caller
// must not report a silent "not-applicable" on a mutated session.
const rollbackPartialFailover = async (
  runtime: ProviderRuntime,
  input: {
    readonly session: Pick<RuntimeServingSession, "provenance" | "setConfigOption">
    readonly hostSessionId: string
    readonly foreignSessionID: string
    readonly childSessionID: string
    readonly requestTag: string | undefined
  },
  prior: { readonly model?: string; readonly thinking?: string; readonly thinkingTouched: boolean },
): Promise<FailoverRollback> => {
  if (prior.model === undefined && prior.thinking === undefined) return { kind: "failed" }
  if (prior.thinkingTouched && prior.thinking === undefined) return { kind: "failed" }
  try {
    await admitInitSettings(
      runtime,
      input.session,
      input.hostSessionId,
      input.foreignSessionID,
      input.childSessionID,
      undefined,
      undefined,
      undefined,
      {
        policy: {
          ...(prior.model === undefined ? {} : { model: prior.model }),
          ...(prior.thinking === undefined ? {} : { thinking: prior.thinking }),
        },
      },
      input.requestTag,
    )
    return { kind: "restored" }
  } catch {
    return { kind: "failed" }
  }
}

const validateFailoverTarget = async (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  childSessionID: string,
  resolved: { readonly target: string; readonly modelId: string; readonly effort?: string },
  accountId?: string,
  scoped = accountId !== undefined,
): Promise<
  | { readonly ok: true; readonly selection: Exclude<ReturnType<typeof resolveModelSelection>, { readonly kind: "unsupported" }> }
  | { readonly ok: false; readonly reason: string }
> => {
  const catalog = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)
  const advertisedModels = catalog?.model?.values
  if (advertisedModels === undefined) return { ok: false, reason: "no-advertised-catalog" }
  const evidence =
    catalog?.vendorCatalog === undefined && catalog?.model?.currentValue !== resolved.modelId
      ? (await runtime.evidenceQueue.catch(() => { }), await runtime.switchSupport.evidenceModelFacet(foreignSessionID, childSessionID, accountId))
      : undefined
  const effortChoices = resolveSessionEffortChoices({
    profile: runtime.options.profile,
    advertisedModelIds: advertisedModels,
    currentModelId: catalog?.model?.currentValue,
    currentThinkingValues: catalog?.thinking?.values,
    vendorCatalog: catalog?.vendorCatalog,
    ...(evidence?.directEffortByModel === undefined ? {} : { directEffortByModel: evidence.directEffortByModel }),
    requestedModelId: resolved.modelId,
    // Undefined by contract (Item #12): without a vendor catalog the
    // failover must not synthesize effort choices from vocabulary alone.
    requestedVariant: undefined,
  })
  const selection = resolveModelSelection(
    runtime.options.profile,
    resolved.modelId,
    resolved.effort,
    advertisedModels,
    effortChoices,
  )
  return selection.kind === "unsupported"
    ? { ok: false, reason: selection.reason }
    : { ok: true, selection }
}

export const failoverInitOnQuota = async (
  runtime: ProviderRuntime,
  input: {
    readonly error: unknown
    readonly parentage: "root" | "child"
    readonly session: Pick<RuntimeServingSession, "provenance" | "setConfigOption">
    readonly hostSessionId: string
    readonly foreignSessionID: string
    readonly childSessionID: string
    readonly targetKey: string
    readonly requestedModel: string | undefined
    readonly explicitModel: string | undefined
    readonly prefetchedCreationPolicy: { readonly policy?: NativeCreationPolicy; readonly error?: unknown } | undefined
    readonly requestTag: string | undefined
    readonly onPartialApplied: (partial: NonNullable<OwnedTrajectoryBinding["creationApplied"]>) => Promise<void>
  },
): Promise<
  | { readonly kind: "not-applicable" }
  | { readonly kind: "rollback-failed"; readonly reason: string }
  | {
      readonly kind: "applied"
      readonly applied: OwnedTrajectoryBinding["creationApplied"]
      readonly quotaFailover: { readonly from: string; readonly to: string }
      readonly note: string
    }
> => {
  if (!isQuotaFailure(input.error) || input.parentage !== "child" || input.targetKey.startsWith(ROOT_BINDING_PREFIX)) {
    return { kind: "not-applicable" }
  }
  const requested =
    input.explicitModel ??
    input.prefetchedCreationPolicy?.policy?.model ??
    (input.requestedModel === runtime.delegateModel ? undefined : input.requestedModel)
  const currentStem = requested === undefined ? undefined : splitCompositeSelection(requested).id
  const accountId = runtime.childAccountIds.get(input.childSessionID)
  const scoped = runtime.childAccountIds.has(input.childSessionID)
  const startupModel = mapGet(runtime.sessionCatalogs, input.foreignSessionID, accountId, scoped)?.model?.currentValue
  const failedModel = currentStem ?? startupModel
  const resolved = resolveTarget(runtime, input.foreignSessionID, failedModel, accountId, scoped)
  if (resolved === undefined) return { kind: "not-applicable" }
  const fromLabel = requested ?? resolved.fromLabel
  const validation = await validateFailoverTarget(runtime, input.foreignSessionID, input.childSessionID, resolved, accountId, scoped)
  if (!validation.ok) {
    journal(runtime, {
      event: "quota-failover",
      stage: "init",
      childSession: input.childSessionID,
      foreignSession: input.foreignSessionID,
      from: fromLabel,
      to: resolved.target,
      outcome: "unavailable",
      reason: validation.reason,
    })
    return { kind: "not-applicable" }
  }
  const catalogBeforeFailover = mapGet(runtime.sessionCatalogs, input.foreignSessionID, accountId, scoped)
  const priorModel = catalogBeforeFailover?.model?.currentValue
  const priorEffort = catalogBeforeFailover?.thinking?.currentValue
  const partials: NonNullable<OwnedTrajectoryBinding["creationApplied"]>[] = []
  let partialsForwarded = false
  const forwardPartials = async (): Promise<void> => {
    if (partialsForwarded) return
    for (const partial of partials) await input.onPartialApplied(partial)
    partialsForwarded = true
  }
  // Failover partials stay buffered until the outcome is known so a successful
  // rollback never leaks rolled-back receipts into `cursor.prior`.
  const trackPartial = async (partial: NonNullable<OwnedTrajectoryBinding["creationApplied"]>): Promise<void> => {
    partials.push(partial)
  }
  try {
    const applied = await admitInitSettings(
      runtime,
      input.session,
      input.hostSessionId,
      input.foreignSessionID,
      input.childSessionID,
      input.requestedModel,
      resolved.target,
      trackPartial,
      // The failed model's prefetched policy must not leak its model or
      // thinking onto the failover target; instructions/contextLimits carry.
      input.prefetchedCreationPolicy?.policy === undefined
        ? input.prefetchedCreationPolicy
        : {
            ...input.prefetchedCreationPolicy,
            policy: {
              ...input.prefetchedCreationPolicy.policy,
              model: undefined,
              thinking: undefined,
            },
          },
      input.requestTag,
    )
    await forwardPartials()
    journal(runtime, {
      event: "quota-failover",
      stage: "init",
      childSession: input.childSessionID,
      foreignSession: input.foreignSessionID,
      from: fromLabel,
      to: resolved.target,
      outcome: "applied",
    })
    return {
      kind: "applied",
      applied,
      quotaFailover: { from: fromLabel, to: resolved.target },
      note: failoverNote(fromLabel, resolved.target),
    }
  } catch (failoverError) {
    const reason = failoverError instanceof Error ? failoverError.message : String(failoverError)
    const liveCatalog = mapGet(runtime.sessionCatalogs, input.foreignSessionID, accountId, scoped)
    const liveClaim = mapGet(runtime.foreignCurrents, input.foreignSessionID, accountId, scoped)
    const liveModel = liveCatalog?.model?.currentValue ?? liveClaim?.model
    const liveEffort = liveCatalog?.thinking?.currentValue ?? liveClaim?.thinking
    const modelDrifted = liveModel !== undefined && liveModel !== priorModel
    const effortDrifted = liveEffort !== undefined && liveEffort !== priorEffort
    const thinkingTouched = effortDrifted || partials.some((partial) => partial.receipts?.thinking !== undefined)
    const mutated = partials.length > 0 || modelDrifted || effortDrifted
    const rollback: FailoverRollback = !mutated
      ? { kind: "not-mutated" }
      : await rollbackPartialFailover(runtime, input, {
          ...(priorModel === undefined ? {} : { model: priorModel }),
          ...(priorEffort === undefined ? {} : { thinking: priorEffort }),
          thinkingTouched,
        })
    if (rollback.kind !== "restored") await forwardPartials()
    journal(runtime, {
      event: "quota-failover",
      stage: "init",
      childSession: input.childSessionID,
      foreignSession: input.foreignSessionID,
      from: fromLabel,
      to: resolved.target,
      outcome: rollback.kind === "restored" ? "rolled-back" : rollback.kind === "failed" ? "rollback-failed" : "unavailable",
      reason,
    })
    return rollback.kind === "failed" ? { kind: "rollback-failed", reason } : { kind: "not-applicable" }
  }
}

export const failoverPromptOnQuota = async (
  runtime: ProviderRuntime,
  turn: Turn,
  error: unknown,
  sideEffects: TurnSideEffects,
  signal: AbortSignal,
): Promise<
  | { readonly kind: "unavailable" }
  | { readonly kind: "aborted"; readonly prior?: OwnedTrajectoryBinding }
  | {
      readonly kind: "applied"
      readonly sent: OwnedTrajectoryBinding
      readonly prior: OwnedTrajectoryBinding
      readonly effectiveModel: string
      readonly note: string
    }
> => {
  if (
    !isQuotaFailure(error) ||
    turn.parentage !== "child" ||
    turn.key.startsWith(ROOT_BINDING_PREFIX) ||
    signal.aborted ||
    turn.retry.signal.aborted ||
    turn.retry.accepted() ||
    hasTurnSideEffects(sideEffects)
  ) {
    return { kind: "unavailable" }
  }
  const foreignSessionID = turn.sent.foreignSessionID
  const accountId = turn.sent.accountId
  const view = currentSettingsView(turn.sent)
  const activeModel =
    runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.model?.currentValue ??
    view.creationApplied?.model ??
    turn.effectiveModel
  const resolved = resolveTarget(runtime, foreignSessionID, activeModel, accountId, true)
  if (resolved === undefined) return { kind: "unavailable" }

  const validation = await validateFailoverTarget(runtime, foreignSessionID, turn.childSessionID, resolved, accountId, true)
  if (!validation.ok) {
    journal(runtime, {
      event: "quota-failover",
      stage: "prompt",
      childSession: turn.childSessionID,
      foreignSession: foreignSessionID,
      from: resolved.fromLabel,
      to: resolved.target,
      outcome: "unavailable",
      reason: validation.reason,
    })
    return { kind: "unavailable" }
  }
  const { selection } = validation
  const inPlaceVerdict: Extract<SwitchVerdict, { readonly kind: "in-place" }> = {
    kind: "in-place",
    resolvedModel: selection.wireModelId,
    // Id-encoded effort already lives in the wire model id; claiming it as
    // resolvedEffort would double-apply it as a facet write downstream.
    ...(selection.effortClaim?.value === undefined || selection.effortClaim.kind === "id-encoded"
      ? {}
      : { resolvedEffort: selection.effortClaim.value }),
    outcome: selection,
  }
  let write: Awaited<ReturnType<typeof writeInPlaceSettings>>
  try {
    write = await interruptible(
      writeInPlaceSettings(
        runtime,
        turn.session,
        turn.hostSessionId,
        foreignSessionID,
        turn.childSessionID,
        inPlaceVerdict,
        resolved.target,
        turn.prior,
      ),
      signal,
    )
  } catch (writeError) {
    if (signal.aborted) return { kind: "aborted" }
    throw writeError
  }
  if (write.kind !== "applied") {
    journal(runtime, {
      event: "quota-failover",
      stage: "prompt",
      childSession: turn.childSessionID,
      foreignSession: foreignSessionID,
      from: resolved.fromLabel,
      to: resolved.target,
      outcome: "unavailable",
      reason: write.kind === "refused" ? write.error.message : write.cause,
    })
    return { kind: "unavailable" }
  }
  const quotaFailover = { from: resolved.fromLabel, to: resolved.target }
  const nextPriorBase: OwnedTrajectoryBinding = {
    ...turn.prior,
    ...(write.applied === undefined ? {} : { currentApplied: write.applied }),
    quotaFailover,
  }
  const nextView = currentSettingsView(nextPriorBase)
  const appliedModel =
    nextView.creationApplied?.model ??
    runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.model?.currentValue ??
    selection.wireModelId
  const appliedThinking =
    nextPriorBase.currentApplied?.thinkingCleared === true
      ? undefined
      : (nextView.creationApplied?.thinking ?? selection.effortClaim?.value)
  const nextTransportRef =
    appliedModel !== undefined
      ? (appliedThinking !== undefined ? `${appliedModel}#${appliedThinking}` : appliedModel)
      : resolved.target
  const nextPrior: OwnedTrajectoryBinding = {
    ...nextPriorBase,
    currentTransportRef: nextTransportRef,
  }
  const nextSent: OwnedTrajectoryBinding = {
    ...turn.sent,
    ...(write.applied === undefined ? {} : { currentApplied: write.applied }),
    currentTransportRef: nextTransportRef,
    quotaFailover,
  }
  if (signal.aborted) {
    return { kind: "aborted", prior: nextPrior }
  }
  try {
    await interruptible(
      persistBinding(runtime, turn.key, nextSent, turn.authority?.guard(turn.promotion !== undefined ? turn.key : undefined)),
      signal,
    )
  } catch (persistError) {
    if (signal.aborted) return { kind: "aborted", prior: nextPrior }
    throw persistError
  }
  journal(runtime, {
    event: "quota-failover",
    stage: "prompt",
    childSession: turn.childSessionID,
    foreignSession: foreignSessionID,
    from: resolved.fromLabel,
    to: resolved.target,
    outcome: "applied",
  })
  return {
    kind: "applied",
    sent: nextSent,
    prior: nextPrior,
    effectiveModel: selection.wireModelId,
    note: failoverNote(resolved.fromLabel, resolved.target),
  }
}
