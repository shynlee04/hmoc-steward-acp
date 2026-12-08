import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { AcpJson, AcpJsonObject, ForeignToolUpdate } from "../acp"
import type { ForeignReachability } from "../foreign-reachability"
import type { HarnessProfile } from "../harness-profile"
import { asString, CAPACITY_FAILURE_REMEDY, standardDialect, type ForeignToolFacts } from "../wire-dialect"
import {
  boundSummary,
  compactBlock,
  compactBody,
  compactDiffBlock,
  formatObservationDiffs,
  nativeToolInput,
  sanitizeObservationSnapshotNamed,
  sanitizeUrlsInText,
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
  // NBR-10 (REQ-NBR-21): the driver's reachability verdict for one foreign
  // `status:"failed"` terminal observation — invoked with the same failure
  // text the card shows, and nothing else. A non-"unclassified" verdict
  // annotates the result part; anything else leaves it plain. ACP v1
  // carries no independently proven failure-owned path, so the call's own
  // request operands (rawInput/locations/diffs) are never passed here —
  // they describe what the call asked for, not which operation failed.
  readonly reachability?: (failure: {
    readonly toolCallId: string
    readonly text: string
  }) => ForeignReachability | undefined
}

const FOREIGN_TERMINAL_STATUSES: ReadonlySet<AcpJson> = new Set<AcpJson>(["completed", "failed", "cancelled"])

type ObservationPresentation =
  | { readonly kind: "waiting" | "settled" }
  | { readonly kind: "called" | "held"; readonly name: string }

// Per-stream fold of one foreign `toolCallId`, bounded by the latest state:
// merged wire fields (no raw frames), the latest reported blocks, distinct
// pre-result diffs, a compact lifecycle, and its genuine call/result state.
interface Observation {
  data: AcpJsonObject
  blocks: readonly AcpJson[]
  // Latest blocks from a `tool_call_update`; call-time content is a preview, not output.
  outputBlocks: readonly AcpJson[] | undefined
  readonly lifecycle: AcpJsonObject[]
  lastSignature: string | undefined
  readonly diffs: AcpJson[]
  hasCall: boolean
  presentation: ObservationPresentation
}

const newObservation = (): Observation => ({
  data: {}, blocks: [], outputBlocks: undefined, lifecycle: [], lastSignature: undefined, diffs: [],
  hasCall: false, presentation: { kind: "waiting" },
})

const isForeignTerminal = (status: AcpJson | undefined): boolean => status !== undefined && FOREIGN_TERMINAL_STATUSES.has(status)

const blockText = (block: AcpJson): { readonly text: string; readonly nonText: boolean } | undefined => {
  if (block === null || typeof block !== "object" || Array.isArray(block)) return undefined
  if (block.type === "text" && typeof block.text === "string") return { text: block.text, nonText: false }
  if (block.type === "resource") {
    const label =
      (typeof block.name === "string" && block.name.trim() !== "" ? block.name.trim() : undefined) ??
      (typeof block.uri === "string" && block.uri.trim() !== "" ? block.uri.trim() : undefined)
    const mime = typeof block.mimeType === "string" && block.mimeType.trim() !== "" ? block.mimeType.trim() : undefined
    const header = label !== undefined
      ? `[resource ${label}${mime === undefined ? "" : ` (${mime})`}]`
      : `[resource${mime === undefined ? "" : ` (${mime})`}]`
    if (typeof block.text === "string" && block.text !== "") {
      return { text: `${header}\n${block.text}`, nonText: true }
    }
    return { text: header, nonText: true }
  }
  if (block.type === "image") {
    const mime = typeof block.mimeType === "string" && block.mimeType.trim() !== "" ? ` ${block.mimeType.trim()}` : ""
    const uri = typeof block.uri === "string" && block.uri.trim() !== "" ? ` ${block.uri.trim()}` : ""
    const bytes = typeof block.dataBytes === "number" ? ` (${block.dataBytes}B)` : ""
    return { text: `[image${mime}${uri}${bytes}]`, nonText: true }
  }
  if (block.type === "terminal" && typeof block.terminalId === "string" && block.terminalId.trim() !== "") {
    return { text: `[terminal ${block.terminalId.trim()}]`, nonText: true }
  }
  return undefined
}

// ACP update content replaces earlier content, so the latest reported blocks form the output.
const reportedTextOutput = (blocks: readonly AcpJson[] | undefined): string => {
  const entries = (blocks ?? []).flatMap((block) => {
    const entry = blockText(block)
    return entry === undefined ? [] : [entry]
  })
  if (entries.length === 0) return ""
  if (entries.every((entry) => !entry.nonText)) return entries.map((entry) => entry.text).join("")
  return entries.map((entry) => entry.text).filter((text) => text !== "").join("\n")
}

const missingSignals = (state: Observation, hasDerivedOutput = false): AcpJson[] => [
  ...(state.data.foreignToolName === undefined ? ["tool name not reported"] : []),
  ...(state.data.status === undefined ? ["status not reported"] : []),
  ...(state.data.rawInput === undefined ? ["input not reported"] : []),
  ...(state.data.rawOutput === undefined && (state.outputBlocks?.length ?? 0) === 0 && !hasDerivedOutput ? ["result not reported"] : []),
]

const RESERVED_CALL_PREFIX = "steward:"

// Escapes wire toolCallIds that collide with Steward's synthetic call-ID prefix
// so OpenCode's runner never crashes on duplicate toolCallIds within a turn.
const wireEmittedCallId = (wireId: string): string =>
  wireId.startsWith(RESERVED_CALL_PREFIX) ? `${RESERVED_CALL_PREFIX}wire:${wireId}` : wireId

export const createNativeObservations = (options: ObservationOptions) => {
  const observations = new Map<string, Observation>()
  let settledCount = 0
  let capacityCount = 0
  const planSignatures = new Map<string, string>()
  let planSeq = 0
  const correlation = (toolCallId: string): AcpJsonObject => ({
    ...options.identity, toolCallId,
  })

  // Card-held structured state: merged fields without raw frames or bodies,
  // the latest blocks and retained diffs projected to compact measures, a
  // compact lifecycle and missing signals.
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

  // Results are immutable; late updates have no replacement display. Before
  // settlement, skip only adjacent duplicates; returning content replaces current state.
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

  // The dialect decodes this state's vendor-spelled operands into typed
  // facts once per record (MH-14). `call.name` is the reported foreign name
  // only — never a kind-derived candidate; a dialect without a facts hook
  // decodes the shared standard table the old raw reads validated.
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
    // Defer non-terminal streaming tool_call frames across all 5 dialects until
    // operands/identity arrive (Grok 2.0.15 skeletons, Claude non-role TodoWrite, etc.).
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
    // Defer in-flight `kind: "edit"` frames lacking diffs until diff or terminal arrives.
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

  const recordCall = (state: Observation, toolCallId: string): ObservationPart => {
    const foreignName = typeof state.data.foreignToolName === "string" ? state.data.foreignToolName : undefined
    const facts = factsOf(state, foreignName)
    const promoteDiffObservation = state.diffs.length > 1 || (facts.editHunkCount ?? 0) > 1
    const native = nativeToolInput(foreignName, state.data, facts, options.profile.observation.tool, promoteDiffObservation, options.profile.dialect, state.diffs)
    state.presentation = { kind: "called", name: native.name }
    return { type: "tool-call", toolCallId: wireEmittedCallId(toolCallId), toolName: native.name, input: JSON.stringify(native.input), providerExecuted: true,
      providerMetadata: { [options.profile.provider]: { [options.profile.observation.metaKey]: snapshot(state) } } }
  }

  const recordResult = (state: Observation, toolCallId: string, toolName: string): ObservationResultPart => {
    const foreignName = typeof state.data.foreignToolName === "string" ? state.data.foreignToolName : undefined
    const facts = factsOf(state, foreignName)
    const failed = state.data.status !== "completed" || state.data.canceled === true
    const failureClass = failed ? facts.failureClass : undefined
    // Provider metadata persists provenance without exposing it in the tool card.
    const text = reportedTextOutput(state.outputBlocks)
    const structuredOut = facts.output !== undefined && facts.output !== "" ? facts.output : undefined
    const derivedPlan = !failed && text === "" && structuredOut === undefined ? facts.planText : undefined
    const upstreamRaw = text !== "" ? text : (structuredOut ?? (failed ? (asString(state.data.status) ?? "") : (derivedPlan ?? "")))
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
      toolName === options.profile.observation.tool &&
      state.diffs.length > 0 &&
      (state.outputBlocks === undefined || state.outputBlocks.length > 0 || state.diffs.length > 1 || (facts.editHunkCount ?? 0) > 1)
        ? formatObservationDiffs(state.diffs)
        : multiHunkDiffText
    const upstream =
      diffText === undefined ? upstreamClean : upstreamClean === "" ? diffText : `${upstreamClean}\n\n${diffText}`
    // NBR-10: attribution runs only on a genuine foreign failure — a
    // `status:"failed"` the foreign side itself reported. Cancelled and
    // user-stopped calls (`canceled` meta or "cancelled" status) render
    // through the same failed path but are never boundary evidence.
    const reachability = state.data.status === "failed" && state.data.canceled !== true
      ? options.reachability?.({ toolCallId, text: upstreamRaw })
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
    const result: ObservationResultPart = { type: "tool-result", toolCallId: wireEmittedCallId(toolCallId), toolName,
      result: { type: failed ? "error" : "text", value },
      isError: failed,
      providerMetadata: { [options.profile.provider]: { [options.profile.observation.metaKey]: { ...snapshot(state, derivedPlan !== undefined), ...(failureClass === undefined ? {} : { failureClass }), ...(reachability === undefined || reachability === "unclassified" ? {} : { reachability }) } } } }
    state.presentation = { kind: "settled" }
    settledCount += 1
    if (failureClass === "capacity") capacityCount += 1
    return result
  }

  const recordUnsettledResult = (state: Observation, toolCallId: string, toolName: string): ObservationResultPart => {
    const rawStatus = state.data.status ?? null
    const unsettledSnapshot: AcpJsonObject = {
      ...snapshot(state),
      foreignToolCallId: toolCallId,
      rawStatus,
      terminalReason: "turn_end_without_terminal_update",
    }
    const result: ObservationResultPart = {
      type: "tool-result",
      toolCallId: wireEmittedCallId(toolCallId),
      toolName,
      result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
      isError: true,
      providerMetadata: {
        [options.profile.provider]: {
          [options.profile.observation.metaKey]: unsettledSnapshot,
          foreignToolCallId: toolCallId,
          rawStatus,
          terminalReason: "turn_end_without_terminal_update",
        },
      },
    }
    state.presentation = { kind: "settled" }
    settledCount += 1
    return result
  }

  const recordHeldResult = (
    state: Observation,
    toolCallId: string,
    toolName: string,
    outcome: HeldObservationOutcome,
  ): ObservationResultPart => {
    const failed = outcome.state === "error" || outcome.state === "cancelled"
    const value = sanitizeUrlsInText(outcome.output)
    const meta: AcpJsonObject = {
      ...snapshot(state, value !== ""),
      ...(outcome.childSessionIDs.length === 0 ? {} : { childSessionIDs: [...outcome.childSessionIDs] }),
      ...(outcome.state === "running" ? { terminalReason: "detached_background_running" } : { detachedState: outcome.state }),
    }
    state.presentation = { kind: "settled" }
    settledCount += 1
    return {
      type: "tool-result",
      toolCallId: wireEmittedCallId(toolCallId),
      toolName,
      result: { type: failed ? "error" : "text", value },
      isError: failed,
      providerMetadata: { [options.profile.provider]: { [options.profile.observation.metaKey]: meta } },
    }
  }

  // One genuine providerExecuted call and result per `toolCallId`. Orphan
  // updates await a real call; unsettled calls settle at turn end with an
  // honest missing-terminal error tool-result and never receive fabricated
  // completed/cancelled status. Nothing executes locally or adds telemetry.
  const observe = (observation: ForeignToolUpdate, holdSpawnAck = false): ObservationEffect => {
    const state = observations.get(observation.toolCallId) ?? newObservation()
    if (!merge(state, observation)) return { kind: "ignored" }
    observations.set(observation.toolCallId, state)
    const parts: ObservationPart[] = []
    if (state.presentation.kind === "waiting" && state.hasCall) {
      const foreignName = typeof state.data.foreignToolName === "string" ? state.data.foreignToolName : undefined
      if (isForeignTerminal(state.data.status) || !shouldDeferCarrier(state, foreignName)) {
        parts.push(recordCall(state, observation.toolCallId))
      }
    }
    if (state.presentation.kind === "called" && isForeignTerminal(state.data.status)) {
      const isEmptySpawnAck =
        holdSpawnAck &&
        state.presentation.name === "subagent" &&
        state.data.status === "completed" &&
        state.data.canceled !== true &&
        state.data.rawOutput === undefined &&
        (state.outputBlocks?.length ?? 0) === 0
      if (isEmptySpawnAck) {
        state.presentation = { kind: "held", name: state.presentation.name }
      } else {
        parts.push(recordResult(state, observation.toolCallId, state.presentation.name))
      }
    }
    return { kind: "accepted", parts }
  }

  const settleHeld = (toolCallId: string, outcome?: HeldObservationOutcome): ObservationResultPart | undefined => {
    const state = observations.get(toolCallId)
    if (state === undefined || state.presentation.kind !== "held") return undefined
    return outcome === undefined
      ? recordResult(state, toolCallId, state.presentation.name)
      : recordHeldResult(state, toolCallId, state.presentation.name, outcome)
  }

  // Dedupes consecutive identical snapshots per planId without altering settledCount
  // (so plan cards never mask an all-capacity tool-failure verdict).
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
  ): readonly ObservationPart[] => {
    const flushed: ObservationPart[] = []
    for (const [toolCallId, state] of observations) {
      if (state.presentation.kind === "waiting" && state.hasCall) flushed.push(recordCall(state, toolCallId))
      if (state.presentation.kind === "called") flushed.push(recordUnsettledResult(state, toolCallId, state.presentation.name))
      else if (state.presentation.kind === "held") {
        const outcome = resolveHeld?.(toolCallId)
        flushed.push(
          outcome === undefined
            ? recordResult(state, toolCallId, state.presentation.name)
            : recordHeldResult(state, toolCallId, state.presentation.name, outcome),
        )
      }
    }
    return flushed
  }

  // Every recorded tool result was a capacity failure — at least one, and
  // no other outcome. The settlement seam reads this to keep a turn whose
  // only work hit model-pool exhaustion from projecting as a clean stop.
  const onlyCapacityFailures = (): boolean => capacityCount > 0 && capacityCount === settledCount

  return { observe, observePlan, observePlanRemoved, settleHeld, flushUnsettled, onlyCapacityFailures }
}
