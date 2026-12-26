import { createHash } from "node:crypto"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { AcpJson, AcpJsonObject, ForeignToolUpdate } from "../acp"
import type { ForeignReachability } from "../foreign-reachability"
import type { HarnessProfile } from "../harness-profile-types"
import { asString, CAPACITY_FAILURE_REMEDY, standardDialect, type ForeignToolFacts } from "../wire-dialect-core"
import { compactBlock, compactDiffBlock, reportedTextOutput } from "./native-observation-blocks"
import { ownerScopeForRoot, toolKey, type OwnerScope } from "./tool-owner"
import {
  boundSummary,
  compactBody,
  formatObservationDiffs,
  nativeToolInput,
  sanitizeObservationSnapshotNamed,
  sanitizeUrlsInText,
  synthesizeEmptyObservationOutput,
} from "./native-observation-format"

export interface HeldObservationOutcome {
  readonly state: "completed" | "error" | "cancelled" | "running"
  readonly output: string
  readonly childSessionIDs: readonly string[]
}

type ObservationPart = Extract<LanguageModelV3StreamPart, { type: "tool-call" | "tool-result" }>
type ObservationResultPart = Extract<LanguageModelV3StreamPart, { type: "tool-result" }>
type ObservationEffect = { readonly kind: "ignored" } | { readonly kind: "accepted"; readonly parts: readonly ObservationPart[] }

interface ObservationOptions {
  readonly identity: { readonly childSessionID: string; readonly foreignSessionID: string; readonly turn: number }
  readonly profile: Pick<HarnessProfile, "provider" | "observation" | "dialect">
  readonly reachability?: (failure: {
    readonly toolCallId: string
    readonly text: string
    readonly ownerScope?: OwnerScope
  }) => ForeignReachability | undefined
  readonly singleOwnerHistory?: boolean
}

const FOREIGN_TERMINAL_STATUSES: ReadonlySet<AcpJson> = new Set<AcpJson>(["completed", "failed", "cancelled"])

type ObservationPresentation =
  | { readonly kind: "waiting" | "settled" }
  | { readonly kind: "called" | "held"; readonly name: string }
  | {
      readonly kind: "detached"
      readonly name: string
      readonly stepSeq: number
      readonly heldSpawnAck: boolean
    }

interface Observation {
  readonly rawToolCallId: string
  readonly ownerScope: OwnerScope
  emittedHostCallId: string | undefined
  data: AcpJsonObject
  blocks: readonly AcpJson[]
  outputBlocks: readonly AcpJson[] | undefined
  readonly lifecycle: AcpJsonObject[]
  lastSignature: string | undefined
  readonly diffs: AcpJson[]
  hasCall: boolean
  presentation: ObservationPresentation
}

const newObservation = (rawToolCallId: string, ownerScope: OwnerScope): Observation => ({
  rawToolCallId, ownerScope, emittedHostCallId: undefined, data: {}, blocks: [], outputBlocks: undefined, lifecycle: [], lastSignature: undefined, diffs: [],
  hasCall: false, presentation: { kind: "waiting" },
})

const isForeignTerminal = (status: AcpJson | undefined): boolean => status !== undefined && FOREIGN_TERMINAL_STATUSES.has(status)

const missingSignals = (state: Observation, hasDerivedOutput = false): AcpJson[] => [
  ...(state.data.foreignToolName === undefined ? ["tool name not reported"] : []),
  ...(state.data.status === undefined ? ["status not reported"] : []),
  ...(state.data.rawInput === undefined ? ["input not reported"] : []),
  ...(state.data.rawOutput === undefined && (state.outputBlocks?.length ?? 0) === 0 && !hasDerivedOutput ? ["result not reported"] : []),
]

const RESERVED_CALL_PREFIX = "steward:"

const wireEmittedCallId = (wireId: string): string =>
  wireId.startsWith(RESERVED_CALL_PREFIX) ? `${RESERVED_CALL_PREFIX}wire:${wireId}` : wireId

export const createNativeObservations = (options: ObservationOptions) => {
  const observations = new Map<string, Observation>()
  const fallbackScope = ownerScopeForRoot("default", options.identity.foreignSessionID)
  let settledCount = 0
  let capacityCount = 0
  let detachSeq = 0
  const assignedHostCallIds = new Set<string>()
  let hostCallCollisionSeq = 0
  const planSignatures = new Map<string, string>()
  let planSeq = 0
  const correlation = (toolCallId: string): AcpJsonObject => ({
    ...options.identity, toolCallId,
  })
  const allocateHostCallId = (state: Observation): string => {
    const escaped = wireEmittedCallId(state.rawToolCallId)
    const scopeSuffix = createHash("sha256").update(toolKey(state.ownerScope, "")).digest("hex").slice(0, 12)
    let candidate: string
    if (options.singleOwnerHistory === true || (state.ownerScope.childId === null && state.ownerScope.launchId === "root")) {
      candidate = escaped
    } else if (state.ownerScope.launchId.startsWith("unresolved:")) {
      const conflict = [...observations.values()].some((other) => other !== state && other.rawToolCallId === state.rawToolCallId)
      candidate = conflict ? `${escaped}::${scopeSuffix}` : escaped
    } else {
      candidate = `${escaped}::${scopeSuffix}`
    }
    // SPEC-03: guarantee strictly distinct host call IDs regardless of child-first/root-second arrival order.
    if (assignedHostCallIds.has(candidate)) {
      const disambiguated = `${escaped}::${scopeSuffix}`
      candidate = assignedHostCallIds.has(disambiguated)
        ? `${disambiguated}::${++hostCallCollisionSeq}`
        : disambiguated
    }
    assignedHostCallIds.add(candidate)
    return candidate
  }

  const stableHostCallId = (state: Observation): string => {
    if (state.emittedHostCallId !== undefined) return state.emittedHostCallId
    const allocated = allocateHostCallId(state)
    state.emittedHostCallId = allocated
    return allocated
  }

  const snapshot = (state: Observation, hasDerivedOutput = false): AcpJsonObject => {
    const { rawInput, rawOutput, ...named } = state.data
    return {
      ...sanitizeObservationSnapshotNamed(named),
      ...(rawInput === undefined ? {} : compactBody("rawInput", rawInput)),
      ...(rawOutput === undefined ? {} : compactBody("rawOutput", rawOutput)),
      blocks: state.blocks.map(compactBlock),
      ...(state.diffs.length === 0 ? {} : { diffs: state.diffs.map(compactDiffBlock) }),
      lifecycle: [...state.lifecycle],
      missing: missingSignals(state, hasDerivedOutput),
    }
  }

  const merge = (state: Observation, observation: ForeignToolUpdate): boolean => {
    if (state.presentation.kind === "settled") return false
    const { raw, blocks, ...detail } = observation.data
    const reported = Array.isArray(blocks) ? blocks : undefined
    const signature = JSON.stringify({ event: observation.event, name: observation.name, ...detail, blocks })
    if (state.lastSignature === signature) return false
    state.lastSignature = signature
    if (observation.event === "call") state.hasCall = true
    state.lifecycle.push({ event: observation.event, ...(observation.status === undefined ? {} : { status: observation.status }) })
    if (reported !== undefined) {
      state.blocks = reported
      if (observation.event === "update") state.outputBlocks = reported
      for (const block of reported) {
        if (block !== null && typeof block === "object" && !Array.isArray(block) && block.type === "diff") {
          if (!state.diffs.some((diff) => JSON.stringify(diff) === JSON.stringify(block))) state.diffs.push(block)
        }
      }
    }
    // A terminal status is final; a later non-terminal update cannot reopen it.
    const previousStatus = state.data.status
    state.data = {
      ...state.data, ...detail,
      ...(isForeignTerminal(previousStatus) ? { status: previousStatus } : {}),
      ...correlation(observation.toolCallId),
      ...(observation.name === undefined ? {} : { foreignToolName: observation.name }),
    }
    return true
  }

  const toolFacts = options.profile.dialect.toolFacts ?? standardDialect.toolFacts
  const factsOf = (state: Observation, foreignName: string | undefined): ForeignToolFacts =>
    toolFacts?.({
      name: foreignName,
      kind: state.data.kind,
      title: state.data.title,
      rawInput: state.data.rawInput,
      rawOutput: state.data.rawOutput,
      locations: state.data.locations,
      diffs: state.diffs,
      content: state.outputBlocks ?? state.blocks,
    }) ?? {}

  const isExplicitEmptyObject = (raw: unknown): boolean =>
    typeof raw === "object" && raw !== null && !Array.isArray(raw) && Object.keys(raw).length === 0

  const isEmptyRawInput = (raw: unknown): boolean =>
    raw === undefined || isExplicitEmptyObject(raw)

  const hasMeaningfulTitle = (title: AcpJson | undefined, foreignName: string | undefined): boolean => {
    if (typeof title !== "string") return false
    const trimmed = title.trim()
    if (trimmed === "") return false
    if (foreignName !== undefined && (trimmed === foreignName || trimmed === `Run ${foreignName}`)) return false
    return true
  }

  const shouldDeferCarrier = (state: Observation, foreignName: string | undefined): boolean => {
    const facts = factsOf(state, foreignName)
    const native = nativeToolInput(foreignName, state.data, facts, options.profile.observation.tool, false, options.profile.dialect, state.diffs)
    if (native.name === "edit") return true
    const hasNoLocations = state.data.locations === undefined || (Array.isArray(state.data.locations) && state.data.locations.length === 0)
    const emptyRawInput = isEmptyRawInput(state.data.rawInput)
    const knownRole =
      facts.toolRole ??
      (foreignName === undefined ? undefined : (options.profile.dialect.toolRole?.(foreignName) ?? standardDialect.toolRole?.(foreignName)))
    if (state.diffs.length === 0 && hasNoLocations) {
      if (native.name === "subagent" && isExplicitEmptyObject(state.data.rawInput)) return true
      if (
        native.name === options.profile.observation.tool &&
        (isExplicitEmptyObject(state.data.rawInput) ||
          (emptyRawInput && (knownRole !== undefined || !hasMeaningfulTitle(state.data.title, foreignName))))
      ) {
        return true
      }
    }
    if (
      state.data.kind === "edit" &&
      native.name === options.profile.observation.tool &&
      state.diffs.length === 0 &&
      (facts.editHunkCount ?? 0) <= 1 &&
      (options.profile.dialect.deferNamelessEditObservation === true ||
        ((state.data.status === "pending" || state.data.status === "in_progress") && facts.path !== undefined))
    ) {
      return true
    }
    return false
  }

  // SPEC-03: synthetic detached call IDs live inside the reserved `steward:` namespace
  // escaped by `wireEmittedCallId` so no foreign raw toolCallId can collide with them.
  const detachedHostCallId = (state: Observation, stepSeq: number): string =>
    `${RESERVED_CALL_PREFIX}detached:${stepSeq}:${stableHostCallId(state)}`

  const recordCall = (
    state: Observation,
    _toolCallId: string,
    callOptions?: { readonly callIdOverride?: string; readonly keepName?: string; readonly stepDetached?: boolean },
  ): ObservationPart => {
    const foreignName = typeof state.data.foreignToolName === "string" ? state.data.foreignToolName : undefined
    const facts = factsOf(state, foreignName)
    const promoteDiffObservation = state.diffs.length > 1 || (facts.editHunkCount ?? 0) > 1
    const native = nativeToolInput(foreignName, state.data, facts, options.profile.observation.tool, promoteDiffObservation, options.profile.dialect, state.diffs)
    const toolName = callOptions?.keepName ?? native.name
    if (callOptions?.callIdOverride === undefined) {
      state.presentation = { kind: "called", name: toolName }
    }
    const metaSnap: AcpJsonObject = callOptions?.stepDetached === true
      ? { ...snapshot(state), stepDetached: true }
      : snapshot(state)
    return {
      type: "tool-call",
      toolCallId: callOptions?.callIdOverride ?? stableHostCallId(state),
      toolName,
      input: JSON.stringify(native.input),
      providerExecuted: true,
      providerMetadata: { [options.profile.provider]: { [options.profile.observation.metaKey]: metaSnap } },
    }
  }

  const explicitRawOutputError = (rawOutput: unknown): { readonly failed: true; readonly message?: string } | { readonly failed: false } => {
    if (typeof rawOutput !== "object" || rawOutput === null || Array.isArray(rawOutput)) return { failed: false }
    const isErr = Reflect.get(rawOutput, "isError") === true || Reflect.get(rawOutput, "is_error") === true
    const okFalse = Reflect.get(rawOutput, "ok") === false || Reflect.get(rawOutput, "success") === false
    const rawErr = Reflect.get(rawOutput, "error")
    const statusVal = Reflect.get(rawOutput, "status")
    const statusErr = (statusVal === "error" || statusVal === "failed") && rawErr !== null && rawErr !== false
    let message: string | undefined
    let errPresent = false
    if (typeof rawErr === "string" && rawErr.trim() !== "") {
      errPresent = true
      message = rawErr.trim()
    } else if (rawErr === true) {
      errPresent = true
    } else if (typeof rawErr === "object" && rawErr !== null && !Array.isArray(rawErr)) {
      errPresent = true
      const msg = Reflect.get(rawErr, "message")
      if (typeof msg === "string" && msg.trim() !== "") message = msg.trim()
    }
    if (!isErr && !okFalse && !errPresent && !statusErr) return { failed: false }
    if (message === undefined) {
      const topMsg = Reflect.get(rawOutput, "message")
      if (typeof topMsg === "string" && topMsg.trim() !== "") message = topMsg.trim()
    }
    return message === undefined ? { failed: true } : { failed: true, message }
  }

  const recordResult = (
    state: Observation,
    toolCallId: string,
    toolName: string,
    callIdOverride?: string,
  ): ObservationResultPart => {
    const foreignName = typeof state.data.foreignToolName === "string" ? state.data.foreignToolName : undefined
    const facts = factsOf(state, foreignName)
    const rawOutError = state.data.status === "completed" ? explicitRawOutputError(state.data.rawOutput) : { failed: false as const }
    const failed = state.data.status !== "completed" || state.data.canceled === true || rawOutError.failed
    const failureClass = failed ? facts.failureClass : undefined
    const text = reportedTextOutput(state.outputBlocks)
    const structuredOut = facts.output !== undefined && facts.output !== "" ? facts.output : undefined
    const derivedPlan = !failed && text === "" && structuredOut === undefined ? facts.planText : undefined
    const fallbackErrText = rawOutError.failed ? (rawOutError.message ?? "tool reported error") : (asString(state.data.status) ?? "")
    const upstreamRaw = text !== "" ? text : (structuredOut ?? (failed ? fallbackErrText : (derivedPlan ?? "")))
    const upstreamClean = sanitizeUrlsInText(upstreamRaw)
    const multiHunkDiffText =
      toolName === options.profile.observation.tool &&
      state.diffs.length === 0 &&
      (facts.editHunkCount ?? 0) > 1 &&
      facts.planText !== undefined &&
      derivedPlan === undefined
        ? sanitizeUrlsInText(facts.planText)
        : undefined
    const diffText =
      toolName === options.profile.observation.tool && state.diffs.length > 0
        ? formatObservationDiffs(state.diffs)
        : multiHunkDiffText
    const combined =
      diffText === undefined ? upstreamClean : upstreamClean === "" ? diffText : `${upstreamClean}\n\n${diffText}`
    const upstream =
      !failed && combined === ""
        ? synthesizeEmptyObservationOutput(toolName, options.profile.observation.tool, state.data, facts, state.diffs)
        : combined
    const reachability = state.data.status === "failed" && state.data.canceled !== true
      ? options.reachability?.({ toolCallId, text: upstreamRaw, ownerScope: state.ownerScope })
      : undefined
    const reachabilityNote = reachability === "foreign-boundary"
      ? "[foreign-boundary] the foreign client refused this call — the operation targeted a path outside the session workspace"
      : reachability === "suspected-boundary"
        ? "[suspected-boundary] this failure may involve a path outside the session workspace"
        : reachability === "os-permission"
          ? "[os-permission] the operating system or launcher sandbox refused this call — check the launcher sandbox profile and OS privacy / Files and Folders access"
          : undefined
    const base = failureClass === "capacity" ? `${CAPACITY_FAILURE_REMEDY}\n\n${upstream}` : upstream
    const value = reachabilityNote === undefined ? base : `${reachabilityNote}\n\n${base}`
    const result: ObservationResultPart = { type: "tool-result", toolCallId: callIdOverride ?? stableHostCallId(state), toolName,
      result: { type: failed ? "error" : "text", value },
      isError: failed,
      providerMetadata: { [options.profile.provider]: { [options.profile.observation.metaKey]: { ...snapshot(state, derivedPlan !== undefined), ...(failureClass === undefined ? {} : { failureClass }), ...(reachability === undefined || reachability === "unclassified" ? {} : { reachability }) } } } }
    state.presentation = { kind: "settled" }
    settledCount += 1
    if (failureClass === "capacity") capacityCount += 1
    return result
  }

  const recordUnsettledResult = (
    state: Observation,
    toolCallId: string,
    toolName: string,
    reason = "turn-end",
    callIdOverride?: string,
  ): ObservationResultPart => {
    const rawStatus = state.data.status ?? null
    const terminalReason =
      reason === "turn-end" ? "turn_end_without_terminal_update" : `turn_${reason}_without_terminal_update`
    const unsettledSnapshot: AcpJsonObject = {
      ...snapshot(state),
      foreignToolCallId: toolCallId,
      rawStatus,
      terminalReason,
    }
    const value =
      reason === "turn-end"
        ? "foreign turn ended without a terminal tool_call_update"
        : `foreign turn ${reason} before a terminal tool_call_update`
    const result: ObservationResultPart = {
      type: "tool-result",
      toolCallId: callIdOverride ?? stableHostCallId(state),
      toolName,
      result: { type: "error", value },
      isError: true,
      providerMetadata: {
        [options.profile.provider]: {
          [options.profile.observation.metaKey]: unsettledSnapshot,
          foreignToolCallId: toolCallId,
          rawStatus,
          terminalReason,
        },
      },
    }
    state.presentation = { kind: "settled" }
    settledCount += 1
    return result
  }

  const compactHeldSubagentOutput = (toolName: string, outcome: HeldObservationOutcome): string => {
    const clean = sanitizeUrlsInText(outcome.output)
    if (toolName !== "subagent" || outcome.childSessionIDs.length === 0 || outcome.state === "running" || clean.length <= 512) return clean
    const suffix = `\n\n[Full output (${clean.length} chars) stored in child session ${outcome.childSessionIDs.join(", ")}]`
    return `${clean.slice(0, Math.max(64, 512 - suffix.length - 1)).trimEnd()}…${suffix}`
  }

  const recordHeldResult = (
    state: Observation,
    toolCallId: string,
    toolName: string,
    outcome: HeldObservationOutcome,
    callIdOverride?: string,
  ): ObservationResultPart => {
    const failed = outcome.state === "error" || outcome.state === "cancelled"
    const value = compactHeldSubagentOutput(toolName, outcome)
    const meta: AcpJsonObject = {
      ...snapshot(state, value !== ""),
      ...(outcome.childSessionIDs.length === 0 ? {} : { childSessionIDs: [...outcome.childSessionIDs] }),
      ...(outcome.state === "running" ? { terminalReason: "detached_background_running" } : { detachedState: outcome.state }),
    }
    state.presentation = { kind: "settled" }
    settledCount += 1
    return {
      type: "tool-result", toolCallId: callIdOverride ?? stableHostCallId(state), toolName,
      result: { type: failed ? "error" : "text", value }, isError: failed,
      providerMetadata: { [options.profile.provider]: { [options.profile.observation.metaKey]: meta } },
    }
  }

  const isEmptySubagentSpawnAck = (state: Observation, toolName: string, holdSpawnAck: boolean): boolean =>
    holdSpawnAck &&
    toolName === "subagent" &&
    state.data.status === "completed" &&
    state.data.canceled !== true &&
    state.data.rawOutput === undefined &&
    (state.outputBlocks?.length ?? 0) === 0

  const observe = (
    observation: ForeignToolUpdate,
    holdSpawnAck = false,
    ownerScope?: OwnerScope,
    observeOptions?: { readonly deferCall?: boolean; readonly materializeIfMissingCall?: boolean },
  ): ObservationEffect => {
    const scope = ownerScope ?? fallbackScope
    const key = toolKey(scope, observation.toolCallId)
    const state = observations.get(key) ?? newObservation(observation.toolCallId, scope)
    if (!merge(state, observation)) return { kind: "ignored" }
    observations.set(key, state)
    const parts: ObservationPart[] = []
    if (observeOptions?.deferCall === true && state.presentation.kind === "waiting") {
      return { kind: "accepted", parts }
    }
    const canMaterializeCall =
      state.hasCall || (observeOptions?.materializeIfMissingCall === true && isForeignTerminal(state.data.status))
    if (state.presentation.kind === "waiting" && canMaterializeCall) {
      const foreignName = typeof state.data.foreignToolName === "string" ? state.data.foreignToolName : undefined
      if (isForeignTerminal(state.data.status) || !shouldDeferCarrier(state, foreignName)) {
        parts.push(recordCall(state, observation.toolCallId))
      }
    }
    if (state.presentation.kind === "called" && isForeignTerminal(state.data.status)) {
      if (isEmptySubagentSpawnAck(state, state.presentation.name, holdSpawnAck)) {
        state.presentation = { kind: "held", name: state.presentation.name }
      } else {
        parts.push(recordResult(state, observation.toolCallId, state.presentation.name))
      }
    } else if (
      state.presentation.kind === "detached" &&
      !state.presentation.heldSpawnAck &&
      isForeignTerminal(state.data.status)
    ) {
      if (isEmptySubagentSpawnAck(state, state.presentation.name, holdSpawnAck)) {
        state.presentation = { ...state.presentation, heldSpawnAck: true }
      } else {
        const callId = detachedHostCallId(state, state.presentation.stepSeq)
        const callPart = recordCall(state, observation.toolCallId, {
          callIdOverride: callId,
          keepName: state.presentation.name,
          stepDetached: true,
        })
        parts.push(callPart, recordResult(state, observation.toolCallId, state.presentation.name, callId))
      }
    }
    return { kind: "accepted", parts }
  }

  // F-02 Rule B: close every open `called`/`held` providerExecuted observation at a
  // park boundary before `finish: tool-calls` so OpenCode's per-step stream contract
  // never observes an unmatched `tool-call` on Step S or an orphan `tool-result` on Step S+1.
  const sealForStepPark = (): readonly ObservationResultPart[] => {
    const handoffs: ObservationResultPart[] = []
    for (const state of observations.values()) {
      if (state.presentation.kind !== "called" && state.presentation.kind !== "held") continue
      const toolName = state.presentation.name
      const wasHeld = state.presentation.kind === "held"
      const stepSeq = ++detachSeq
      handoffs.push({
        type: "tool-result",
        toolCallId: stableHostCallId(state),
        toolName,
        result: { type: "text", value: "continued in next step" },
        isError: false,
        providerMetadata: {
          [options.profile.provider]: {
            [options.profile.observation.metaKey]: {
              ...snapshot(state, true),
              stepDetached: true,
            },
          },
        },
      })
      state.presentation = {
        kind: "detached",
        name: toolName,
        stepSeq,
        heldSpawnAck: wasHeld,
      }
    }
    return handoffs
  }

  const settleHeldParts = (toolCallId: string, outcome?: HeldObservationOutcome): readonly ObservationPart[] => {
    let target: Observation | undefined
    for (const state of observations.values()) {
      const isHeldMatch =
        state.presentation.kind === "held" ||
        (state.presentation.kind === "detached" && state.presentation.heldSpawnAck)
      if (state.rawToolCallId !== toolCallId || !isHeldMatch) continue
      if (target !== undefined) return []
      target = state
    }
    if (target === undefined) return []
    if (target.presentation.kind === "held") {
      return [
        outcome === undefined
          ? recordResult(target, toolCallId, target.presentation.name)
          : recordHeldResult(target, toolCallId, target.presentation.name, outcome),
      ]
    }
    if (target.presentation.kind === "detached" && target.presentation.heldSpawnAck) {
      const callId = detachedHostCallId(target, target.presentation.stepSeq)
      const toolName = target.presentation.name
      const callPart = recordCall(target, toolCallId, {
        callIdOverride: callId,
        keepName: toolName,
        stepDetached: true,
      })
      const resultPart =
        outcome === undefined
          ? recordResult(target, toolCallId, toolName, callId)
          : recordHeldResult(target, toolCallId, toolName, outcome, callId)
      return [callPart, resultPart]
    }
    return []
  }

  const observePlan = (plan: { readonly planId: string; readonly content: string }): ObservationEffect => {
    const signature = JSON.stringify({ planId: plan.planId, content: plan.content })
    if (planSignatures.get(plan.planId) === signature) return { kind: "ignored" }
    planSignatures.set(plan.planId, signature)
    const cleanPlanId = sanitizeUrlsInText(plan.planId)
    const toolCallId = `${RESERVED_CALL_PREFIX}plan:${options.identity.turn}:${++planSeq}:${cleanPlanId}`
    const toolName = options.profile.observation.tool
    const target = boundSummary(cleanPlanId)
    const input: AcpJsonObject = target === "" ? { kind: "plan" } : { kind: "plan", target }
    const providerMetadata = {
      [options.profile.provider]: {
        [options.profile.observation.metaKey]: {
          ...correlation(toolCallId),
          kind: "plan",
          planId: cleanPlanId,
          contentChars: plan.content.length,
        },
      },
    }
    return {
      kind: "accepted",
      parts: [
        { type: "tool-call", toolCallId, toolName, input: JSON.stringify(input), providerExecuted: true, providerMetadata },
        { type: "tool-result", toolCallId, toolName, result: { type: "text", value: sanitizeUrlsInText(plan.content) }, isError: false, providerMetadata },
      ],
    }
  }

  const observePlanRemoved = (planId: string): ObservationEffect => {
    if (planId.trim() === "") return { kind: "ignored" }
    planSignatures.delete(planId)
    const cleanPlanId = sanitizeUrlsInText(planId)
    const toolCallId = `${RESERVED_CALL_PREFIX}plan-removed:${options.identity.turn}:${++planSeq}:${cleanPlanId}`
    const toolName = options.profile.observation.tool
    const target = boundSummary(cleanPlanId)
    const input: AcpJsonObject = target === "" ? { kind: "plan_removed" } : { kind: "plan_removed", target }
    const providerMetadata = {
      [options.profile.provider]: {
        [options.profile.observation.metaKey]: {
          ...correlation(toolCallId),
          kind: "plan_removed",
          planId: cleanPlanId,
        },
      },
    }
    return {
      kind: "accepted",
      parts: [
        { type: "tool-call", toolCallId, toolName, input: JSON.stringify(input), providerExecuted: true, providerMetadata },
        { type: "tool-result", toolCallId, toolName, result: { type: "text", value: `Plan removed: ${cleanPlanId}` }, isError: false, providerMetadata },
      ],
    }
  }

  const flushUnsettled = (
    resolveHeld?: (toolCallId: string) => HeldObservationOutcome | undefined,
    options?: { readonly reason?: "turn-end" | "failed" | "cancelled" },
  ): readonly ObservationPart[] => {
    const flushed: ObservationPart[] = []
    const reason = options?.reason ?? "turn-end"
    for (const state of observations.values()) {
      const rawId = state.rawToolCallId
      if (state.presentation.kind === "waiting" && state.hasCall) flushed.push(recordCall(state, rawId))
      if (state.presentation.kind === "called") flushed.push(recordUnsettledResult(state, rawId, state.presentation.name, reason))
      else if (state.presentation.kind === "held") {
        const outcome = resolveHeld?.(rawId)
        flushed.push(
          outcome !== undefined
            ? recordHeldResult(state, rawId, state.presentation.name, outcome)
            : reason === "turn-end"
              ? recordResult(state, rawId, state.presentation.name)
              : recordUnsettledResult(state, rawId, state.presentation.name, reason),
        )
      } else if (state.presentation.kind === "detached") {
        const callId = detachedHostCallId(state, state.presentation.stepSeq)
        const toolName = state.presentation.name
        const wasHeld = state.presentation.heldSpawnAck
        flushed.push(
          recordCall(state, rawId, {
            callIdOverride: callId,
            keepName: toolName,
            stepDetached: true,
          }),
        )
        if (wasHeld) {
          const outcome = resolveHeld?.(rawId)
          flushed.push(
            outcome !== undefined
              ? recordHeldResult(state, rawId, toolName, outcome, callId)
              : reason === "turn-end"
                ? recordResult(state, rawId, toolName, callId)
                : recordUnsettledResult(state, rawId, toolName, reason, callId),
          )
        } else {
          flushed.push(recordUnsettledResult(state, rawId, toolName, reason, callId))
        }
      }
    }
    return flushed
  }

  const discardWaiting = (ownerScope: OwnerScope, toolCallId: string): boolean => {
    const key = toolKey(ownerScope, toolCallId)
    const state = observations.get(key)
    if (state === undefined || state.presentation.kind !== "waiting") return false
    observations.delete(key)
    return true
  }

  const onlyCapacityFailures = (): boolean => capacityCount > 0 && capacityCount === settledCount

  return {
    observe,
    observePlan,
    observePlanRemoved,
    sealForStepPark,
    settleHeldParts,
    discardWaiting,
    flushUnsettled,
    onlyCapacityFailures,
  }
}
