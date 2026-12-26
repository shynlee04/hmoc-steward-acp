import { createHash } from "node:crypto"
import type { JsonValue } from "@opencode/client"
import type { ForeignToolUpdate, SessionUpdate, UpdateMeta } from "../acp"
import {
  mergeDetachedLaunchMetadata,
  type DetachedSubagentLaunchMetadata,
  type DetachedSubagentOutcome,
  type DetachedSubagentTerminal,
  type DetachedSubagentTrackOptions,
  type DetachedSubagentWatcherEvent,
  type DetachedSubagentWatcherFactory,
} from "../core/detached-subagent-watcher"
import type { CrossOsEnv } from "../cross-os-platform"
import type { OwnerScope } from "../core/harness-bundle"
import type { HarnessProfile } from "../harness-profile"
import { standardDialect, type ForeignToolFacts, type WireDialect } from "../wire-dialect"
import type { NativeLiveTurn } from "./native-live-turn"
import type {
  ForeignSubagentReplayRegistry,
  ReplayProgressChannel,
  ReplayProgressMode,
} from "./foreign-subagent-replay"
import {
  formatForeignChildTitle,
  nonGenericSubagentTitle,
  sanitizeUrlsInText,
  subagentCardDescription,
} from "./native-observation-format"
import type { ForeignObservedChildBinding, SessionBinding } from "./provider-types"
export type ForeignSubagentRecord = {
  readonly parentSessionID: string
  readonly foreignSessionId: string
  readonly toolCallId: string
  readonly status: "running" | "idle" | "failed"
  readonly agentId?: string
  readonly title?: string
  readonly recorded?: readonly string[]
  readonly replayPromptId?: string
}

export interface NativeForeignChildrenPort {
  readonly create: (input: {
    readonly id: string
    readonly parentID: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string }
    readonly metadata?: { readonly [x: string]: JsonValue }
  }) => Promise<{
    readonly id: string
    readonly parentID?: string
    readonly agent?: string
    readonly metadata?: Record<string, unknown>
  }>
  readonly prompt: (input: {
    readonly sessionID: string
    readonly id?: string
    readonly text: string
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly delivery?: "steer" | "queue"
    readonly resume?: boolean
  }) => Promise<unknown>
}

export type ForeignSubagentBindingRead =
  | { readonly kind: "absent" }
  | { readonly kind: "ok"; readonly binding: SessionBinding }
  | { readonly kind: "corrupt" }

export type ForeignSubagentBindingMutation = (current: ForeignSubagentBindingRead) => ForeignObservedChildBinding | undefined

export const sameForeignSubagentBinding = (a: SessionBinding, b: SessionBinding): boolean =>
  a.kind === "foreign-observed-child" && b.kind === "foreign-observed-child" &&
  a.childSessionID === b.childSessionID && a.harness === b.harness && a.foreignSessionID === b.foreignSessionID &&
  a.foreignSubagent.parentSessionID === b.foreignSubagent.parentSessionID &&
  a.foreignSubagent.foreignSessionId === b.foreignSubagent.foreignSessionId &&
  a.foreignSubagent.toolCallId === b.foreignSubagent.toolCallId

export interface ForeignSubagentTrackerDeps {
  readonly port: NativeForeignChildrenPort
  readonly profile: HarnessProfile
  readonly storage: { readonly get: (key: string) => Promise<unknown> }
  readonly journal: (entry: Record<string, unknown>) => void
  readonly read: (raw: unknown) => ForeignSubagentBindingRead
  readonly persist: (key: string, mutation: ForeignSubagentBindingMutation) => Promise<void>
  readonly bindingKey: (childID: string) => string
  readonly replay: ForeignSubagentReplayRegistry
  readonly env?: CrossOsEnv
  readonly accountScope?: string
  readonly detachedChildWatcher?: DetachedSubagentWatcherFactory
  readonly detachedChildPollMs?: number
  readonly onRegisterChildSession?: (subagentSessionId: string, agentId: string) => void
  readonly onUnregisterChildSession?: (subagentSessionId: string) => void
  readonly onChildBackgrounded?: (childSessionID: string) => void
  readonly resolveChildLiveTurn?: (input: { readonly childSessionID: string; readonly agentId: string; readonly launchId: string; readonly signal: AbortSignal }) => NativeLiveTurn | undefined
  readonly resolveChildOwnerScope?: (input: { readonly agentId: string; readonly launchId: string; readonly toolCallId: string }) => OwnerScope | undefined
}
export const foreignChildDigest = (parentSessionID: string, foreignSessionID: string, toolCallId: string): string =>
  createHash("sha256").update(`${parentSessionID}\n${foreignSessionID}\n${toolCallId}`).digest("hex")
export const foreignChildSessionID = (digest: string): string => `ses_fsub${digest.slice(0, 20)}`
export const foreignChildPromptID = (digest: string): string => `msg_fsub${digest.slice(0, 16)}task`

const asSubagentRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined

const dialectToolFacts = (
  profile: HarnessProfile,
  input: Parameters<NonNullable<WireDialect["toolFacts"]>>[0],
): ForeignToolFacts | undefined => (profile.dialect.toolFacts ?? standardDialect.toolFacts)?.(input)

const outputToolFacts = (profile: HarnessProfile, observation: ForeignToolUpdate): ForeignToolFacts | undefined =>
  dialectToolFacts(profile, { name: observation.name, kind: observation.data.kind, rawOutput: observation.data.rawOutput })

export type HeldSubagentOutcome = DetachedSubagentOutcome

export interface ForeignSubagentLifecycleOptions {
  readonly toolCallId?: string
  readonly title?: string
  readonly task?: string
  readonly profile?: string
  readonly model?: string
  readonly background?: boolean
  readonly terminalState?: SubagentTerminal
  readonly summary?: string
}

export interface ForeignSubagentTracker {
  readonly observe: (observation: ForeignToolUpdate, meta: UpdateMeta) => void
  readonly observeTool: (observation: ForeignToolUpdate, ownerScope?: OwnerScope) => boolean
  readonly observeLifecycleEvent?: (meta: UpdateMeta, options?: ForeignSubagentLifecycleOptions) => void
  readonly idleUpdate: (update: SessionUpdate, meta: UpdateMeta) => void
  readonly progress: (
    meta: UpdateMeta,
    text: string,
    options?: { readonly channel?: ReplayProgressChannel; readonly mode?: ReplayProgressMode },
  ) => boolean
  readonly flush: (opts?: { readonly cancelled?: boolean }) => void
  readonly drain: (opts?: { readonly poll?: boolean }) => Promise<void>
  readonly release: () => Promise<void>
  readonly bindHeldSink?: (sink: ((sourceToolCallId: string, outcome: HeldSubagentOutcome) => void) | undefined) => void
  readonly heldOutcome?: (sourceToolCallId: string, cancelled: boolean) => HeldSubagentOutcome | undefined
  readonly hasActiveForegroundSubagents?: () => boolean
}

export type SubagentTerminal = DetachedSubagentTerminal

const nonBlankSubagentId = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined

export type ResolvedSubagentChildId =
  | { readonly kind: "absent" }
  | { readonly kind: "id"; readonly id: string }
  | { readonly kind: "conflict"; readonly ids: readonly string[] }

export const resolveWireSubagentChildId = (
  profile: HarnessProfile,
  observation: ForeignToolUpdate,
  meta: UpdateMeta,
): ResolvedSubagentChildId => {
  const facts = outputToolFacts(profile, observation)
  const fromOutput = nonBlankSubagentId(facts?.subagentChildId)
  const candidates = new Set<string>()
  for (const raw of [meta.subagentStarted?.agentId, meta.subagentCompleted?.agentId, meta.subagentId, fromOutput]) {
    const id = nonBlankSubagentId(raw)
    if (id !== undefined) candidates.add(id)
  }
  if (meta.subagentIdConflict === true || facts?.subagentIdConflict === true || candidates.size > 1) {
    return { kind: "conflict", ids: [...candidates] }
  }
  if (candidates.size === 0) return { kind: "absent" }
  const [id] = candidates
  return id === undefined ? { kind: "absent" } : { kind: "id", id }
}

const wireSubagentChildId = (profile: HarnessProfile, observation: ForeignToolUpdate, meta: UpdateMeta): string | undefined => {
  const resolved = resolveWireSubagentChildId(profile, observation, meta)
  return resolved.kind === "id" ? resolved.id : undefined
}

export const wireSubagentParent = (observation: ForeignToolUpdate): string | undefined => {
  const parent = nonBlankSubagentId(observation.data.subagentParent)
  return parent !== undefined && parent !== "root" ? parent : undefined
}

const isCorrelatedSubagentTool = (profile: HarnessProfile, observation: ForeignToolUpdate): boolean => {
  const name = observation.name
  if (name !== undefined && (profile.dialect.toolRole?.(name) === "subagent" || standardDialect.toolRole?.(name) === "subagent")) return true
  return dialectToolFacts(profile, {
    name,
    kind: observation.data.kind,
    title: observation.data.title,
    rawInput: observation.data.rawInput,
  })?.toolRole === "subagent"
}

const isExplicitEmptyObject = (raw: unknown): boolean =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw) && Object.keys(raw).length === 0

const isProvisionalEmptySubagentCall = (
  profile: HarnessProfile,
  observation: ForeignToolUpdate,
  meta: UpdateMeta,
): boolean =>
  meta.subagentStarted === undefined &&
  subagentTerminalState(observation, meta) === undefined &&
  isCorrelatedSubagentTool(profile, observation) &&
  isExplicitEmptyObject(observation.data.rawInput)

export const canLaunchSubagent = (
  profile: HarnessProfile,
  observation: ForeignToolUpdate,
  meta: UpdateMeta,
  hasPending: boolean,
): boolean => {
  if (wireSubagentParent(observation) !== undefined) return false
  const childId = resolveWireSubagentChildId(profile, observation, meta)
  if (childId.kind !== "id") return false
  if (isProvisionalEmptySubagentCall(profile, observation, meta)) return false
  const startedId = nonBlankSubagentId(meta.subagentStarted?.agentId)
  if (!hasPending && meta.subagentCompleted !== undefined && startedId === undefined && observation.event !== "call") return false
  if (observation.event === "call") return startedId !== undefined || isCorrelatedSubagentTool(profile, observation)
  if (hasPending) return true
  return startedId !== undefined && subagentTerminalState(observation, meta) === undefined
}

export const extractIdleUpdateText = (
  update: SessionUpdate,
): { readonly text: string; readonly channel: ReplayProgressChannel; readonly mode: ReplayProgressMode } | undefined => {
  if (update.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
    return { text: update.content.text, channel: "text", mode: "delta" }
  }
  if (update.sessionUpdate === "agent_thought_chunk" && typeof update.content?.text === "string") {
    return { text: update.content.text, channel: "reasoning", mode: "delta" }
  }
  if (update.sessionUpdate !== "session_message" && update.sessionUpdate !== "session_message_chunk") return undefined
  const content: unknown = update.content
  if (content !== null && typeof content === "object" && !Array.isArray(content)) {
    const text = Reflect.get(content, "text")
    if (typeof text === "string") return { text, channel: "text", mode: update.sessionUpdate === "session_message_chunk" ? "delta" : "block" }
  }
  if (!Array.isArray(content)) return undefined
  const text = content
    .flatMap((b) => (b !== null && typeof b === "object" && Reflect.get(b, "type") === "text" && typeof Reflect.get(b, "text") === "string" ? [String(Reflect.get(b, "text"))] : []))
    .join("")
  return text === "" ? undefined : { text, channel: "text", mode: "block" }
}

export const mergeLaunchMetadata = mergeDetachedLaunchMetadata

export type SubagentLaunchMetadata = DetachedSubagentLaunchMetadata

export const subagentLaunchMetadata = (
  profile: HarnessProfile,
  observation: ForeignToolUpdate,
  meta: UpdateMeta,
): SubagentLaunchMetadata => {
  const facts = dialectToolFacts(profile, {
    name: observation.name,
    kind: observation.data.kind,
    rawInput: observation.data.rawInput,
  }) ?? {}
  const opts = facts.options
  const started = meta.subagentStarted
  const agentId = wireSubagentChildId(profile, observation, meta)
  const rawTitle = typeof observation.data.title === "string" && observation.data.title !== "" ? observation.data.title : undefined
  const nonGenericTitle = rawTitle === undefined ? undefined : nonGenericSubagentTitle(observation.name, rawTitle) || undefined
  const description = nonBlankSubagentId(opts?.description)
  const actorType = nonBlankSubagentId(started?.profile) ?? nonBlankSubagentId(opts?.subagentType)
  const actorModel = nonBlankSubagentId(opts?.model ?? started?.model)
  const cardDescription = subagentCardDescription({
    name: observation.name,
    title: observation.data.title,
    rawInput: observation.data.rawInput,
    facts,
  })
  const title = formatForeignChildTitle({
    cardDescription,
    subagentType: actorType,
    startedTitle: started?.title,
    preserveCardPrefix: true,
  })
  const task = sanitizeSubagentOptional(started?.task ?? opts?.prompt ?? description ?? nonGenericTitle ?? rawTitle)
  const background = started?.isBackground === true || opts?.background === true || meta.subagentAsync === true
  const rawExtra: Record<string, JsonValue> = {
    ...(actorType === undefined ? {} : { typeName: actorType }),
    ...(description === undefined ? {} : { role: description }),
    ...(actorModel === undefined ? {} : { model: actorModel }),
  }
  const extra = Object.keys(rawExtra).length === 0 ? undefined : sanitizeSubagentExtraMetadata(rawExtra)
  return {
    ...(agentId === undefined ? {} : { agentId }),
    ...(cardDescription === undefined ? {} : { cardDescription }),
    ...(title === undefined ? {} : { title }),
    ...(task === undefined ? {} : { task }),
    background,
    ...(extra === undefined ? {} : { extraMetadata: extra }),
  }
}

export const subagentTerminalState = (observation: ForeignToolUpdate, meta: UpdateMeta): SubagentTerminal | undefined => {
  if (observation.status === "cancelled" || observation.data.canceled === true) return "cancelled"
  if (meta.subagentCompleted !== undefined && typeof meta.subagentCompleted.success === "boolean") {
    return meta.subagentCompleted.success === false ? "error" : "completed"
  }
  if (observation.status === "completed") return "completed"
  if (observation.status === "failed") return "error"
  return undefined
}

export const subagentResultText = (
  profile: HarnessProfile,
  observation: ForeignToolUpdate,
  meta: UpdateMeta,
): string => {
  const summary = meta.subagentCompleted?.summary
  if (summary !== undefined) return sanitizeUrlsInText(summary)
  const blocks = observation.data.blocks
  if (Array.isArray(blocks)) {
    const text = blocks.flatMap((block) =>
      block !== null && typeof block === "object" && !Array.isArray(block) &&
        block.type === "text" && typeof block.text === "string" ? [block.text] : [],
    ).join("")
    if (text !== "") return sanitizeUrlsInText(text)
  }
  const raw = outputToolFacts(profile, observation)?.output ?? ""
  return raw === "" ? "" : sanitizeUrlsInText(raw)
}

export const sanitizeSubagentOptional = (value: string | undefined): string | undefined =>
  value === undefined ? undefined : sanitizeUrlsInText(value)

export const sanitizeSubagentExtraMetadata = (
  extra: Readonly<Record<string, JsonValue>> | undefined,
): Readonly<Record<string, JsonValue>> | undefined => {
  if (extra === undefined) return undefined
  const out: Record<string, JsonValue> = {}
  for (const [k, v] of Object.entries(extra)) {
    out[k] = typeof v === "string" ? sanitizeUrlsInText(v) : v
  }
  return out
}

export interface DetachedEventSink {
  readonly onCorrelated: (effectiveToolCallId: string, sourceToolCallId: string, childId: string, launch: SubagentLaunchMetadata) => void
  readonly onProgress: (meta: UpdateMeta, text: string, channel: ReplayProgressChannel) => void
  readonly onTool: (observation: ForeignToolUpdate) => void
  readonly onCompleted: (childId: string, state: SubagentTerminal, summary: string) => void
}

export const dispatchDetachedWatcherEvent = (
  event: DetachedSubagentWatcherEvent,
  sink: DetachedEventSink,
): void => {
  if (event.kind === "correlated") {
    const title = event.title ?? formatForeignChildTitle({
      cardDescription: event.cardDescription,
      childLabel: event.childLabel,
      subagentType: event.subagentType,
      ...(event.preserveCardPrefix === undefined ? {} : { preserveCardPrefix: event.preserveCardPrefix }),
    })
    const task = sanitizeSubagentOptional(event.task)
    sink.onCorrelated(event.effectiveToolCallId, event.sourceToolCallId, event.childId, {
      agentId: event.childId,
      ...(title === undefined ? {} : { title }),
      ...(task === undefined ? {} : { task }),
      background: true,
      ...(event.extraMetadata === undefined ? {} : { extraMetadata: event.extraMetadata }),
    })
    return
  }
  if (event.kind === "progress") {
    sink.onProgress({ subagentParent: event.childId }, event.text, event.channel)
    return
  }
  if (event.kind === "tool-call") {
    sink.onTool({
      event: "call",
      toolCallId: event.toolCallId,
      name: event.name,
      status: "running",
      data: { status: "running", subagentParent: event.childId, rawInput: event.rawInput },
    })
    return
  }
  if (event.kind === "tool-result") {
    sink.onTool({
      event: "update",
      toolCallId: event.toolCallId,
      name: event.name,
      status: event.status,
      data: {
        status: event.status,
        subagentParent: event.childId,
        rawInput: event.rawInput,
        ...(event.output === "" ? {} : { rawOutput: event.output }),
      },
    })
    return
  }
  sink.onCompleted(event.childId, event.state, event.summary)
}

export const trackUncorrelatedSubagent = (input: {
  readonly profile: HarnessProfile
  readonly hasDetachedWatcher: boolean
  readonly observation: ForeignToolUpdate
  readonly meta: UpdateMeta
  readonly pendingCorrelated: Map<string, SubagentLaunchMetadata>
  readonly onTrack: (toolCallId: string, launch: SubagentLaunchMetadata, opts: DetachedSubagentTrackOptions) => void
  readonly onUntrack: (toolCallId: string) => void
}): void => {
  const { profile, hasDetachedWatcher, observation, meta, pendingCorrelated } = input
  const pending = pendingCorrelated.get(observation.toolCallId)
  const terminal = subagentTerminalState(observation, meta)
  const trackable =
    hasDetachedWatcher &&
    wireSubagentParent(observation) === undefined &&
    (isCorrelatedSubagentTool(profile, observation) || pending !== undefined)
  const track = (launch: SubagentLaunchMetadata): void =>
    input.onTrack(observation.toolCallId, launch, {
      ...(observation.name === undefined ? {} : { toolName: observation.name }),
      ...(observation.data.rawInput === undefined ? {} : { rawInput: observation.data.rawInput }),
    })
  if (terminal !== undefined) {
    pendingCorrelated.delete(observation.toolCallId)
    if (terminal === "error" || terminal === "cancelled") {
      input.onUntrack(observation.toolCallId)
    } else if (trackable) {
      track(mergeLaunchMetadata(pending, subagentLaunchMetadata(profile, observation, meta)))
    }
    return
  }
  const canPendCall =
    observation.event === "call" && wireSubagentParent(observation) === undefined && isCorrelatedSubagentTool(profile, observation)
  if (canPendCall || (pending !== undefined && wireSubagentParent(observation) === undefined)) {
    const provisional = isProvisionalEmptySubagentCall(profile, observation, meta)
    const provisionalId = provisional ? wireSubagentChildId(profile, observation, meta) : undefined
    const nextLaunch = provisional
      ? { background: meta.subagentAsync === true, ...(provisionalId === undefined ? {} : { agentId: provisionalId }) }
      : subagentLaunchMetadata(profile, observation, meta)
    const merged = mergeLaunchMetadata(pending, nextLaunch)
    pendingCorrelated.set(observation.toolCallId, merged)
    if (trackable) track(merged)
  }
}

export const ownedSubagentBinding = (
  t: { readonly childID: string; readonly toolCallId: string },
  owner: string,
  foreignSessionID: string,
  harnessId: string,
  read: ForeignSubagentBindingRead,
) => {
  if (read.kind !== "ok" || read.binding.kind !== "foreign-observed-child") return undefined
  const binding = read.binding
  const sub = binding.foreignSubagent
  if (binding.harness !== harnessId ||
    binding.childSessionID !== t.childID || binding.foreignSessionID !== foreignSessionID ||
    sub.parentSessionID !== owner || sub.foreignSessionId !== foreignSessionID || sub.toolCallId !== t.toolCallId) return undefined
  return { binding, sub }
}

export const ownsForeignChildSession = (
  t: { readonly childID: string; readonly toolCallId: string },
  owner: string,
  foreignSessionID: string,
  info: { readonly id: string; readonly parentID?: string; readonly metadata?: Record<string, unknown> },
): boolean => {
  const sub = asSubagentRecord(info.metadata?.["foreignSubagent"])
  return info.id === t.childID && info.parentID === owner &&
    sub?.["parentSessionID"] === owner &&
    sub?.["foreignSessionId"] === foreignSessionID &&
    sub?.["toolCallId"] === t.toolCallId
}

export const FOREIGN_SUBAGENT_TASK_SOURCE = "native-delegation"
export const FOREIGN_SUBAGENT_TASK_KIND = "foreign-subagent-task"

export const isForeignSubagentReplaySeedPrompt = (input: {
  readonly metadata?: Readonly<Record<string, unknown>>
}): boolean =>
  input.metadata?.["source"] === FOREIGN_SUBAGENT_TASK_SOURCE &&
  input.metadata?.["kind"] === FOREIGN_SUBAGENT_TASK_KIND

export const createForeignSubagentChildBinding = (
  harness: string, childID: string, foreignSessionID: string, owner: string,
  toolCallId: string, agentId: string | undefined, cleanTitle: string | undefined,
  replayPromptId: string,
): ForeignObservedChildBinding => ({
  kind: "foreign-observed-child", version: 1, harness, childSessionID: childID, foreignSessionID,
  turn: 0, phase: "bound", digest: "", foreignAck: null, consumedInputs: [], foreignExecuted: true,
  foreignSubagent: {
    parentSessionID: owner, foreignSessionId: foreignSessionID, toolCallId, status: "running",
    ...(agentId === undefined ? {} : { agentId }),
    ...(cleanTitle === undefined ? {} : { title: cleanTitle }),
    replayPromptId,
  },
})
