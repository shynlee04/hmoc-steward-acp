import { currentSettingsView, isForeignObservedChildBinding, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { isForeignSubagentReplaySeedPrompt } from "../native-subagent-format"
import type { NativeDelegationDriver, SessionBindingRead } from "../provider-types"
import { readSessionBinding } from "./binding-storage"
import { mapGet } from "./runtime-account-maps"
import { normalizeSteerSelection, shouldQueueSteer, type SteerSelection } from "./session-ownership"
import { type ProviderRuntime, resolveCatalogDefaultEffort, runtimeForDriver } from "./state"

type ChildSteerEligibility =
  | { readonly kind: "skip" }
  | { readonly kind: "check"; readonly read: SessionBindingRead }

const inspectChildSteerEligibility = async (
  runtime: ProviderRuntime,
  childSessionID: string,
  options?: {
    readonly messageID?: string
    readonly metadata?: Readonly<Record<string, unknown>>
    readonly activeOwnedTurn?: boolean
  },
): Promise<ChildSteerEligibility> => {
  if (isForeignSubagentReplaySeedPrompt({ metadata: options?.metadata })) return { kind: "skip" }
  const { read } = await readSessionBinding(runtime, childSessionID)
  if (read.kind === "ok" && isForeignObservedChildBinding(read.binding) && options?.activeOwnedTurn !== true) {
    return { kind: "skip" }
  }
  return { kind: "check", read }
}

const isConsumedByActiveTurn = (
  runtime: ProviderRuntime,
  driver: NativeDelegationDriver,
  childSessionID: string,
  messageID: string | undefined,
): boolean => {
  if (messageID === undefined) return false
  if (driver.hasConsumedActiveInput?.(childSessionID, messageID) === true) return true
  const activeTurn = runtime.ownershipRegistry.activeStateOf(childSessionID)?.activeTurn
  if (
    activeTurn !== undefined &&
    activeTurn.harness === runtime.options.profile.id &&
    activeTurn.consumedInputIds?.has(messageID) === true
  ) {
    return true
  }
  const claim = runtime.inFlight.get(childSessionID)
  return claim !== undefined && claim.phase !== "compaction" && claim.inputIds?.has(messageID) === true
}

export const serializeChildSteer = async (
  driver: NativeDelegationDriver,
  input: {
    readonly childSessionID: string
    readonly selection?: string | SteerSelection
    readonly messageID?: string
    readonly metadata?: Readonly<Record<string, unknown>>
    readonly explicitSteer?: boolean
    readonly expectedTurnId?: string
    readonly stillPending?: () => boolean
  },
): Promise<"preempted" | "idle" | "skipped"> => {
  if (isForeignSubagentReplaySeedPrompt({ metadata: input.metadata })) return "skipped"
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined) return "skipped"
  const { childSessionID, selection, messageID, metadata } = input
  const prev = runtime.steerQueues.get(childSessionID) ?? Promise.resolve()
  let outcome: "preempted" | "idle" | "skipped" = "idle"
  const next = prev.catch(() => {}).then(async () => {
    if (input.stillPending?.() === false || isConsumedByActiveTurn(runtime, driver, childSessionID, messageID)) {
      outcome = "idle"
      return
    }
    const initialTurn = runtime.ownershipRegistry.activeStateOf(childSessionID)?.activeTurn
    const activeOwnedTurn =
      initialTurn !== undefined &&
      initialTurn.harness === runtime.options.profile.id &&
      !initialTurn.turnId.startsWith("replay_")
    const eligibility = await inspectChildSteerEligibility(runtime, childSessionID, {
      ...(messageID === undefined ? {} : { messageID }),
      ...(metadata === undefined ? {} : { metadata }),
      ...(activeOwnedTurn ? { activeOwnedTurn: true } : {}),
    })
    if (eligibility.kind === "skip") {
      outcome = "skipped"
      return
    }
    if (input.stillPending?.() === false || isConsumedByActiveTurn(runtime, driver, childSessionID, messageID)) {
      outcome = "idle"
      return
    }
    const ownershipState = runtime.ownershipRegistry.activeStateOf(childSessionID)
    const activeTurn = ownershipState?.activeTurn
    if (activeTurn !== undefined && (activeTurn.harness !== runtime.options.profile.id || activeTurn.turnId.startsWith("replay_"))) {
      outcome = "skipped"
      return
    }
    if (eligibility.read.kind === "ok" && eligibility.read.binding.harness !== runtime.options.profile.id && activeTurn === undefined) {
      outcome = "skipped"
      return
    }
    const currentTurnId = activeTurn?.turnId ?? runtime.inFlight.get(childSessionID)?.turnId
    if (input.expectedTurnId !== undefined && currentTurnId !== undefined && currentTurnId !== input.expectedTurnId) {
      outcome = "idle"
      return
    }
    if (input.explicitSteer !== true) {
      const foreignID = eligibility.read.kind === "ok"
        ? eligibility.read.binding.foreignSessionID
        : [...runtime.foreignToChild.entries()].find(([, childID]) => childID === childSessionID)?.[0]
      const bound = eligibility.read.kind === "ok" ? eligibility.read.binding : undefined
      const boundOwned = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
      const boundEffectiveModel =
        (foreignID === undefined
          ? undefined
          : (boundOwned !== undefined
              ? runtime.sessionCatalogs.getFor(boundOwned.accountId, foreignID)
              : mapGet(runtime.sessionCatalogs, foreignID, runtime.childAccountIds.get(childSessionID), runtime.childAccountIds.has(childSessionID)))?.model?.currentValue) ??
        (boundOwned !== undefined ? (currentSettingsView(boundOwned).creationApplied?.model ?? boundOwned.creationCatalog?.model) : undefined)
      const defaultEffort = activeTurn?.defaultEffort ?? (
        foreignID !== undefined && boundEffectiveModel !== undefined
          ? resolveCatalogDefaultEffort(runtime, foreignID, boundEffectiveModel, bound, activeTurn?.selection?.variant)
          : undefined
      )
      const incomingSelection = selection === undefined ? undefined : normalizeSteerSelection(selection, runtime.options.profile.provider)
      const incomingAgent = typeof metadata?.["agent"] === "string" && metadata["agent"].length > 0 ? metadata["agent"] : undefined
      if (
        shouldQueueSteer({
          ownership: ownershipState,
          activeProviderID: runtime.options.profile.provider,
          ...(incomingSelection === undefined ? {} : { incomingSelection }),
          ...(incomingAgent === undefined ? {} : { incomingAgent }),
          sentinelModel: runtime.options.profile.sentinelModel,
          ...(defaultEffort === undefined ? {} : { defaultEffort }),
        }) ||
        driver.hasActiveForegroundSubagents?.(childSessionID) === true
      ) {
        outcome = "skipped"
        return
      }
    }
    if (input.stillPending?.() === false || isConsumedByActiveTurn(runtime, driver, childSessionID, messageID)) {
      outcome = "idle"
      return
    }
    const active =
      runtime.inFlight.has(childSessionID) ||
      runtime.settlingTurns.has(childSessionID) ||
      [...runtime.activeForeignTurns.values()].some((turn) => turn.nativeSessionID === childSessionID)
    if (!active) {
      outcome = "idle"
      return
    }
    runtime.steeringChildren.add(childSessionID)
    try {
      await driver.preemptTurn?.(childSessionID, { emitCancelFinish: true })
      outcome = "preempted"
    } finally {
      runtime.steeringChildren.delete(childSessionID)
    }
  })
  const tail = next.catch(() => {}).finally(() => {
    if (runtime.steerQueues.get(childSessionID) === tail) runtime.steerQueues.delete(childSessionID)
  })
  runtime.steerQueues.set(childSessionID, tail)
  await next
  return outcome
}
