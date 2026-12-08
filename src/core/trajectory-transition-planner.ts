import { classifyModeAgentPair } from "./mode-policy"

export type TrajectorySwitchCause =
  | "harness-switch"
  | "account-switch"
  | "model-switch"
  | "effort-switch"
  | "mode-switch"
  | "compaction"
  | "role-tightened"
  | "fallback"

export type RoleTransitionKind = "same" | "broadened" | "tightened"

export interface LiveSessionCatalogSnapshot {
  readonly supportsModelWrite: boolean
  readonly supportsThinkingWrite: boolean
  readonly supportsModeOption?: boolean
  readonly supportsPlanMode?: boolean
  readonly supportsExecuteMode?: boolean
  readonly modelOptions?: ReadonlyArray<string>
  readonly thinkingOptions?: ReadonlyArray<string>
  readonly supportsCompact?: boolean
}

export interface TrajectoryTransitionInput {
  readonly parentage: "root" | "child"
  readonly attachment: "warm" | "cold"
  readonly bound: {
    readonly harness: string
    readonly foreignSessionID: string
    readonly creationTransportRef: string
    readonly currentTransportRef: string
    readonly currentModeAgent: string
    readonly currentWireModel: string
    readonly currentEffort?: string
    readonly lastSyncedBarrierID?: string
    readonly accountId?: string
  }
  readonly requested: {
    readonly harness: string
    readonly targetTransportRef: string
    readonly targetWireModel: string
    readonly targetEffort?: string
    readonly targetModeAgent: string
    readonly selectionOrigin: "explicit" | "inherited" | "unknown"
    readonly hostBarrierID?: string
    readonly roleTransition: RoleTransitionKind
    readonly hasForeignRoleCoverage: boolean
    readonly accountId?: string
  }
  readonly liveCatalog?: LiveSessionCatalogSnapshot
}

export type TrajectoryTransitionDecision =
  | { readonly kind: "stay-warm" }
  | {
      readonly kind: "switch-in-place"
      readonly writeModel?: string
      readonly deferEffortCheck: boolean
      readonly writeEffort?: string
      readonly writeMode?: string
      readonly nextTransportRef: string
      readonly nextModeAgent: string
    }
  | {
      readonly kind: "attach-cold"
      readonly reassertTransportRef: string
      readonly reassertModeAgent: string
    }
  | {
      readonly kind: "rotate-fresh"
      readonly cause: TrajectorySwitchCause
      readonly archivePrevious: boolean
      readonly syncBarrierID?: string
    }
  | {
      readonly kind: "refuse"
      readonly reason: "role-broadened" | "role-tightening-uncovered" | "unverifiable"
      readonly message: string
    }

const rotateFresh = (
  cause: TrajectorySwitchCause,
  syncBarrierID?: string,
): TrajectoryTransitionDecision => ({
  kind: "rotate-fresh",
  cause,
  archivePrevious: true,
  ...(syncBarrierID === undefined ? {} : { syncBarrierID }),
})

export function planTrajectoryTransition(
  input: TrajectoryTransitionInput,
): TrajectoryTransitionDecision {
  const { attachment, bound, requested, liveCatalog } = input
  const barrierField = requested.hostBarrierID

  if (requested.roleTransition === "broadened") {
    return {
      kind: "refuse",
      reason: "role-broadened",
      message:
        `native delegation: cannot broaden role from "${bound.currentModeAgent}" to "${requested.targetModeAgent}" ` +
        `on bound ${input.parentage} trajectory ${bound.foreignSessionID} — refused fail-closed`,
    }
  }

  if (requested.roleTransition === "tightened") {
    if (!requested.hasForeignRoleCoverage) {
      return {
        kind: "refuse",
        reason: "role-tightening-uncovered",
        message:
          `native delegation: role tightening from "${bound.currentModeAgent}" to "${requested.targetModeAgent}" ` +
          `lacks pre-action foreign coverage on ${requested.harness} — refused fail-closed`,
      }
    }
    return rotateFresh("role-tightened", barrierField)
  }

  if (bound.harness !== requested.harness) {
    return rotateFresh("harness-switch", barrierField)
  }

  if ((bound.accountId ?? "default") !== (requested.accountId ?? "default")) {
    return rotateFresh("account-switch", barrierField)
  }

  if (
    requested.hostBarrierID !== undefined &&
    requested.hostBarrierID !== bound.lastSyncedBarrierID
  ) {
    return rotateFresh("compaction", requested.hostBarrierID)
  }

  const modeTransition = classifyModeAgentPair(bound.currentModeAgent, requested.targetModeAgent)
  const modeChanged = modeTransition !== "same"
  // Evaluate against mutable currentTransportRef/currentWireModel/currentEffort
  // (never creationTransportRef and never skipping selectionOrigin === "unknown").
  const modelChanged = requested.targetWireModel !== bound.currentWireModel
  const effortChanged = requested.targetEffort !== bound.currentEffort
  const transportChanged = requested.targetTransportRef !== bound.currentTransportRef

  if (!modelChanged && !effortChanged && !transportChanged && !modeChanged) {
    return attachment === "warm"
      ? { kind: "stay-warm" }
      : {
          kind: "attach-cold",
          reassertTransportRef: bound.currentTransportRef,
          reassertModeAgent: bound.currentModeAgent,
        }
  }

  if (attachment === "cold") {
    const cause: TrajectorySwitchCause = modelChanged
      ? "model-switch"
      : effortChanged
        ? "effort-switch"
        : modeChanged
          ? "mode-switch"
          : "model-switch"
    return rotateFresh(cause, barrierField)
  }

  let writeMode: string | undefined
  if (modeChanged) {
    const canWriteModeInPlace =
      liveCatalog?.supportsModeOption === true &&
      (modeTransition === "execute-to-plan"
        ? liveCatalog.supportsPlanMode === true
        : liveCatalog.supportsExecuteMode === true)
    if (!canWriteModeInPlace) {
      return rotateFresh("mode-switch", barrierField)
    }
    writeMode = requested.targetModeAgent
  }

  if (!modelChanged && !effortChanged) {
    if (writeMode !== undefined) {
      return {
        kind: "switch-in-place",
        deferEffortCheck: false,
        writeMode,
        nextTransportRef: requested.targetTransportRef,
        nextModeAgent: requested.targetModeAgent,
      }
    }
    return rotateFresh("model-switch", barrierField)
  }

  if (modelChanged) {
    if (
      liveCatalog === undefined ||
      (liveCatalog.modelOptions !== undefined && !liveCatalog.modelOptions.includes(requested.targetWireModel))
    ) {
      return {
        kind: "refuse",
        reason: "unverifiable",
        message:
          `native delegation: model "${requested.targetWireModel}" is unadvertised or unverifiable ` +
          `on warm ${input.parentage} trajectory ${bound.foreignSessionID} — refused fail-closed`,
      }
    }
    if (!liveCatalog.supportsModelWrite) {
      return rotateFresh("model-switch", barrierField)
    }
    return {
      kind: "switch-in-place",
      writeModel: requested.targetWireModel,
      deferEffortCheck: requested.targetEffort !== undefined,
      ...(requested.targetEffort === undefined ? {} : { writeEffort: requested.targetEffort }),
      ...(writeMode === undefined ? {} : { writeMode }),
      nextTransportRef: requested.targetTransportRef,
      nextModeAgent: requested.targetModeAgent,
    }
  }

  // !modelChanged && effortChanged
  if (requested.targetEffort === undefined) {
    return rotateFresh("effort-switch", barrierField)
  }
  if (
    liveCatalog === undefined ||
    !liveCatalog.supportsThinkingWrite ||
    liveCatalog.thinkingOptions === undefined ||
    !liveCatalog.thinkingOptions.includes(requested.targetEffort)
  ) {
    return {
      kind: "refuse",
      reason: "unverifiable",
      message:
        `native delegation: effort "${requested.targetEffort}" for model "${requested.targetWireModel}" ` +
        `is unadvertised or unverifiable on warm ${input.parentage} trajectory ${bound.foreignSessionID} — refused fail-closed`,
    }
  }
  return {
    kind: "switch-in-place",
    deferEffortCheck: false,
    writeEffort: requested.targetEffort,
    ...(writeMode === undefined ? {} : { writeMode }),
    nextTransportRef: requested.targetTransportRef,
    nextModeAgent: requested.targetModeAgent,
  }
}
