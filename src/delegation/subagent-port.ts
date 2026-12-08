import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { mergeEffectivePermissionRules, narrowChildSessionPermissions } from "../core/permission-policy"
import { resolveCrossOsEnv } from "../cross-os-platform"
import { REGISTERED_PROFILES, type HarnessProfile } from "../harness-profile"
import { isLiteralWildcardSafe } from "../opencode/provider-adapter"
import type {
  OpenCodeSubagentAgentInfo,
  OpenCodeSubagentCallInput,
  OpenCodeSubagentCallResult,
  OpenCodeSubagentPermissionRule,
  OpenCodeSubagentPort,
} from "../opencode/provider-types"
import { authorizeBridgeAgent } from "../opencode/subagent-policy"
import type { ResolvedBridgeMode } from "../project-options"
import { isAbsentAgentRead } from "./agent-read"
import { isAbsentSessionRead } from "./role-scope"
import {
  authorizeAndObserveSubagentToolCall,
  nativeBuiltinSelectionGuard,
  type SelectionObserver,
  type SubagentSelectionGuard,
} from "./builtin-subagent-guard"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

interface CallableHostTool {
  readonly id?: string
  readonly name?: string
  readonly execute: (
    input: Record<string, unknown>,
    context: {
      readonly sessionID: string
      readonly agent: string
      readonly messageID: string
      readonly id: string
      readonly signal: AbortSignal
      readonly progress: (update: Record<string, unknown>) => Promise<void>
      readonly tool: { readonly call: () => never }
    },
  ) => Promise<unknown>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isCallableSubagentTool = (value: unknown): value is CallableHostTool => {
  if (!isRecord(value)) return false
  const id = typeof value.id === "string" ? value.id : typeof value.name === "string" ? value.name : undefined
  return id === "subagent" && typeof value.execute === "function"
}

const parseAgentPermissions = (raw: unknown): readonly OpenCodeSubagentPermissionRule[] | undefined => {
  if (!Array.isArray(raw)) return undefined
  const rules: OpenCodeSubagentPermissionRule[] = []
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.action !== "string" || typeof entry.resource !== "string") continue
    const effect =
      entry.effect === "allow"
        ? ("allow" as const)
        : entry.effect === "deny"
          ? ("deny" as const)
          : entry.effect === "ask"
            ? ("ask" as const)
            : undefined
    if (effect !== undefined) {
      rules.push({ action: entry.action, resource: entry.resource, effect })
    }
  }
  return rules
}

const parseAgentInfo = (row: unknown): OpenCodeSubagentAgentInfo | undefined => {
  if (!isRecord(row)) return undefined
  const id = typeof row.id === "string" ? row.id : typeof row.name === "string" ? row.name : undefined
  if (id === undefined || id.length === 0) return undefined
  const model = isRecord(row.model) ? row.model : undefined
  const providerID = typeof model?.providerID === "string" && model.providerID.length > 0 ? model.providerID : undefined
  const modelID = typeof model?.id === "string" && model.id.length > 0 ? model.id : undefined
  const variant =
    typeof model?.variant === "string" && model.variant.trim().length > 0 ? model.variant.trim() : undefined
  const description =
    typeof row.description === "string" && row.description.trim().length > 0 ? row.description.trim() : undefined
  const permissions = parseAgentPermissions(row.permissions)
  return {
    id,
    ...(typeof row.mode === "string" ? { mode: row.mode } : {}),
    ...(row.hidden === true ? { hidden: true } : {}),
    ...(providerID === undefined ? {} : { providerID }),
    ...(modelID === undefined ? {} : { modelID }),
    ...(variant === undefined ? {} : { variant }),
    ...(description === undefined ? {} : { description }),
    ...(permissions === undefined ? {} : { permissions }),
  }
}

const extractToolOutput = (
  raw: unknown,
  fallbackBackground: boolean,
): OpenCodeSubagentCallResult => {
  if (!isRecord(raw)) {
    return { status: fallbackBackground ? "running" : "completed", output: raw === undefined ? "" : String(raw) }
  }
  const outputVal = raw.output
  const metadata = isRecord(raw.metadata) ? raw.metadata : undefined
  const outputRec = isRecord(outputVal) ? outputVal : undefined
  const sessionID =
    typeof outputRec?.sessionID === "string"
      ? outputRec.sessionID
      : typeof metadata?.sessionID === "string"
        ? metadata.sessionID
        : undefined
  const rawStatus = typeof outputRec?.status === "string" ? outputRec.status : undefined
  const status: OpenCodeSubagentCallResult["status"] =
    rawStatus === "error"
      ? "error"
      : rawStatus === "running" || fallbackBackground
        ? "running"
        : "completed"
  const output =
    typeof outputRec?.output === "string"
      ? outputRec.output
      : typeof outputVal === "string"
        ? outputVal
        : typeof raw.content === "string"
          ? raw.content
          : JSON.stringify(outputVal ?? raw)
  return {
    ...(sessionID === undefined ? {} : { sessionID }),
    status,
    output,
  }
}

interface ParsedModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

const parseModelRef = (model: string): ParsedModelRef | undefined => {
  const hash = model.indexOf("#")
  const base = hash === -1 ? model : model.slice(0, hash)
  const rawVariant = hash === -1 ? undefined : model.slice(hash + 1).trim()
  const slash = base.indexOf("/")
  if (slash <= 0 || slash === base.length - 1) return undefined
  const providerID = base.slice(0, slash).trim()
  const id = base.slice(slash + 1).trim()
  if (providerID.length === 0 || id.length === 0) return undefined
  const variant =
    rawVariant !== undefined && rawVariant.length > 0 && rawVariant !== "default" ? rawVariant : undefined
  return {
    providerID,
    id,
    ...(variant === undefined ? {} : { variant }),
  }
}

const parseModelRecord = (raw: unknown): ParsedModelRef | undefined => {
  if (!isRecord(raw)) return undefined
  const providerID = typeof raw.providerID === "string" ? raw.providerID.trim() : ""
  const id = typeof raw.id === "string" ? raw.id.trim() : ""
  if (providerID.length === 0 || id.length === 0) return undefined
  const rawVariant = typeof raw.variant === "string" ? raw.variant.trim() : ""
  const variant = rawVariant.length > 0 && rawVariant !== "default" ? rawVariant : undefined
  return {
    providerID,
    id,
    ...(variant === undefined ? {} : { variant }),
  }
}

const readSessionRecord = async (
  ctx: PluginContext,
  sessionID: string,
  options?: { readonly allowError?: boolean },
): Promise<Record<string, unknown> | undefined> => {
  if (typeof ctx.session.get !== "function") return undefined
  try {
    const row: unknown = await ctx.session.get({ sessionID })
    return isRecord(row) ? row : undefined
  } catch (error) {
    if (options?.allowError === true || isAbsentSessionRead(error, sessionID)) return undefined
    throw error
  }
}

const readSessionContext = async (ctx: PluginContext, sessionID: string): Promise<readonly unknown[] | undefined> => {
  if (typeof ctx.session.context !== "function") return undefined
  const rows: unknown = await ctx.session.context({ sessionID }).catch(() => undefined)
  return Array.isArray(rows) ? rows : undefined
}

const SUBAGENT_NO_TEXT_RESPONSE = "Subagent completed without a text response."

const extractErrorDetail = (error: unknown): string | undefined => {
  if (typeof error === "string") {
    const trimmed = error.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (error instanceof Error) {
    const trimmed = error.message.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (!isRecord(error)) return undefined
  const msg = typeof error.message === "string" ? error.message.trim() : ""
  if (msg.length > 0) return msg
  const type = typeof error.type === "string" ? error.type.trim() : ""
  return type.length > 0 ? type : undefined
}

const NON_BREAKING_TRANSCRIPT_ROW_TYPES: ReadonlySet<string> = new Set([
  "synthetic",
  "system",
  "skill",
  "shell",
])
const FOREGROUND_SETTLE_MAX_RETRIES = 4
const FOREGROUND_SETTLE_RETRY_MS = 10

const extractSettledTurnOutput = (
  childSessionID: string,
  settledRow: Record<string, unknown> | undefined,
  contextInfos: readonly unknown[] | undefined,
): { readonly status: "completed" | "error"; readonly output: string } => {
  const rows = contextInfos ?? []
  const lastUserIdx = rows.findLastIndex((row) => isRecord(row) && row.type === "user")
  const tail = lastUserIdx >= 0 ? rows.slice(lastUserIdx + 1) : rows

  let latestIdle: Record<string, unknown> | undefined
  let latestIdleIdx = -1
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const row = tail[i]
    if (isRecord(row) && row.type === "idle") {
      latestIdle = row
      latestIdleIdx = i
      break
    }
  }

  const scanStart = latestIdleIdx >= 0 ? latestIdleIdx - 1 : tail.length - 1
  const trailingAssistants: Record<string, unknown>[] = []
  for (let i = scanStart; i >= 0; i -= 1) {
    const row = tail[i]
    if (!isRecord(row)) break
    if (row.type === "assistant") {
      trailingAssistants.unshift(row)
      continue
    }
    if (typeof row.type === "string" && NON_BREAKING_TRANSCRIPT_ROW_TYPES.has(row.type)) {
      continue
    }
    break
  }

  const lastAssistant = trailingAssistants.at(-1)
  const failedDetail =
    extractErrorDetail(settledRow?.error) ??
    extractErrorDetail(latestIdle?.error) ??
    extractErrorDetail(lastAssistant?.error)

  const idleOutcome = typeof latestIdle?.outcome === "string" ? latestIdle.outcome : undefined
  if (idleOutcome === "interrupted") {
    return { status: "error", output: `Subagent cancelled (sessionID: ${childSessionID})` }
  }
  if (idleOutcome === "failed" || latestIdle?.error !== undefined || lastAssistant?.error !== undefined) {
    return {
      status: "error",
      output:
        failedDetail !== undefined
          ? `Subagent failed (sessionID: ${childSessionID}): ${failedDetail}`
          : `Subagent failed (sessionID: ${childSessionID})`,
    }
  }

  const texts: string[] = []
  for (const assistant of trailingAssistants) {
    const content = Array.isArray(assistant.content) ? assistant.content : []
    for (const part of content) {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
        texts.push(part.text)
      }
    }
  }
  return {
    status: "completed",
    output: texts.length > 0 ? texts.join("\n\n") : SUBAGENT_NO_TEXT_RESPONSE,
  }
}

const directoryFromSessionRow = (row: Record<string, unknown> | undefined, fallback: string): string => {
  const loc = isRecord(row?.location) ? row.location : undefined
  return typeof loc?.directory === "string" && loc.directory.length > 0 ? loc.directory : fallback
}

const sessionDirectoryFor = async (ctx: PluginContext, sessionID: string): Promise<string> => {
  const row = await readSessionRecord(ctx, sessionID)
  return directoryFromSessionRow(row, ctx.location.directory)
}

const waitForSessionWithAbort = async (
  waitFn: (input: { readonly sessionID: string }, requestOptions?: { readonly signal?: AbortSignal }) => Promise<void>,
  sessionID: string,
  signal: AbortSignal,
): Promise<"settled" | "aborted"> => {
  if (signal.aborted) return "aborted"
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted")
    signal.addEventListener("abort", onAbort, { once: true })
  })
  const waitPromise = waitFn({ sessionID }, { signal }).then(
    () => "settled" as const,
    (error: unknown) => {
      if (signal.aborted) return "aborted" as const
      throw error
    },
  )
  try {
    return await Promise.race([waitPromise, abortPromise])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
  }
}

const waitDelayAbortable = (ms: number, signal: AbortSignal): Promise<"elapsed" | "aborted"> => {
  if (signal.aborted) return Promise.resolve("aborted")
  return new Promise<"elapsed" | "aborted">((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve("aborted")
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve("elapsed")
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

const awaitForegroundChild = async (
  ctx: PluginContext,
  childSessionID: string,
  signal: AbortSignal,
): Promise<OpenCodeSubagentCallResult> => {
  if (typeof ctx.session.wait !== "function") {
    return {
      sessionID: childSessionID,
      status: "running",
      output: `Subagent started (sessionID: ${childSessionID}); host does not expose session.wait to await foreground completion.`,
    }
  }
  const waitOnce = () =>
    waitForSessionWithAbort(
      (waitInput, options) => ctx.session.wait(waitInput, options),
      childSessionID,
      signal,
    )
  const cancelResult = async (): Promise<OpenCodeSubagentCallResult> => {
    if (typeof ctx.session.interrupt === "function") {
      await ctx.session.interrupt({ sessionID: childSessionID }).catch(() => {})
    }
    return {
      sessionID: childSessionID,
      status: "error",
      output: `Subagent cancelled (sessionID: ${childSessionID})`,
    }
  }
  if ((await waitOnce()) === "aborted") {
    return cancelResult()
  }
  let [settledRow, contextInfos] = await Promise.all([
    readSessionRecord(ctx, childSessionID, { allowError: true }),
    readSessionContext(ctx, childSessionID),
  ])
  let outcome = typeof settledRow?.outcome === "string" ? settledRow.outcome : undefined
  // OpenCode 2.4.6's subagent job startup is asynchronous; `session.wait` can
  // return before the child job registers or updates `outcome`, so poll/re-wait
  // briefly before declaring the outcome unreadable.
  for (
    let attempt = 0;
    attempt < FOREGROUND_SETTLE_MAX_RETRIES &&
    typeof ctx.session.get === "function" &&
    outcome === undefined &&
    !signal.aborted;
    attempt += 1
  ) {
    if ((await waitDelayAbortable(FOREGROUND_SETTLE_RETRY_MS, signal)) === "aborted") {
      return cancelResult()
    }
    if ((settledRow === undefined || settledRow.status === "running") && (await waitOnce()) === "aborted") {
      return cancelResult()
    }
    ;[settledRow, contextInfos] = await Promise.all([
      readSessionRecord(ctx, childSessionID, { allowError: true }),
      readSessionContext(ctx, childSessionID),
    ])
    outcome = typeof settledRow?.outcome === "string" ? settledRow.outcome : undefined
  }
  if (outcome !== "succeeded" && signal.aborted) {
    return cancelResult()
  }
  if (outcome === "failed") {
    const settled = extractSettledTurnOutput(childSessionID, settledRow, contextInfos)
    if (settled.status === "error") {
      return { sessionID: childSessionID, status: "error", output: settled.output }
    }
    const detail = extractErrorDetail(settledRow?.error)
    return {
      sessionID: childSessionID,
      status: "error",
      output:
        detail !== undefined
          ? `Subagent failed (sessionID: ${childSessionID}): ${detail}`
          : `Subagent failed (sessionID: ${childSessionID})`,
    }
  }
  if (outcome === "interrupted") {
    return {
      sessionID: childSessionID,
      status: "error",
      output: `Subagent cancelled (sessionID: ${childSessionID})`,
    }
  }
  // A wired `session.get` is the only proof of a settled outcome; a missing
  // row or an unrecognized outcome after `wait` must never read as success.
  if (outcome !== "succeeded" && typeof ctx.session.get === "function") {
    return {
      sessionID: childSessionID,
      status: "error",
      output: `Subagent outcome unreadable after wait (sessionID: ${childSessionID})`,
    }
  }
  const settled = extractSettledTurnOutput(childSessionID, settledRow, contextInfos)
  return {
    sessionID: childSessionID,
    status: settled.status,
    output: settled.output,
  }
}

const readAgentData = async (
  ctx: PluginContext,
  agentID: string,
  directory: string,
): Promise<Record<string, unknown> | undefined> => {
  if (typeof ctx.agent?.get !== "function") return undefined
  try {
    const resp: unknown = await ctx.agent.get({ agentID, location: { directory } })
    return isRecord(resp) && isRecord(resp.data) ? resp.data : undefined
  } catch (error) {
    if (isAbsentAgentRead(error, agentID)) return undefined
    throw error
  }
}

const executeViaSessionFallback = async (
  ctx: PluginContext,
  input: OpenCodeSubagentCallInput,
  signal: AbortSignal,
  auth: {
    readonly callID: string
    readonly guard: SubagentSelectionGuard
    readonly observers: readonly SelectionObserver[]
    readonly emitProgress: (event: SubagentProgressEvent) => Promise<void>
  },
): Promise<OpenCodeSubagentCallResult> => {
  if (signal.aborted) {
    throw new Error("opencode_subagent aborted")
  }
  const createFn = Reflect.get(ctx.session, "create")
  const promptFn = Reflect.get(ctx.session, "prompt")
  if (typeof createFn !== "function" || typeof promptFn !== "function") {
    throw new Error("OpenCode host exposes neither the builtin 'subagent' tool nor session create/prompt APIs")
  }
  await authorizeAndObserveSubagentToolCall({
    guard: auth.guard,
    observers: auth.observers,
    sessionID: input.parentSessionID,
    callID: auth.callID,
    args: {
      agent: input.agent,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
    },
  })
  const parentRow = await readSessionRecord(ctx, input.parentSessionID)
  const parentAgent = typeof parentRow?.agent === "string" && parentRow.agent.length > 0 ? parentRow.agent : undefined
  const directory = directoryFromSessionRow(parentRow, ctx.location.directory)
  if (typeof ctx.permission?.assert === "function") {
    const platform = resolveCrossOsEnv().platform
    const save = isLiteralWildcardSafe(input.agent, platform) ? [input.agent] : undefined
    await ctx.permission.assert({
      sessionID: input.parentSessionID,
      ...(parentAgent === undefined ? {} : { agent: parentAgent }),
      action: "subagent",
      resources: [input.agent],
      ...(save === undefined ? {} : { save }),
      source: { type: "tool", messageID: `hmoc_subagent:${auth.callID}`, id: auth.callID },
    })
  }
  if (signal.aborted) {
    throw new Error("opencode_subagent aborted")
  }
  const parsedModel = input.model === undefined ? undefined : parseModelRef(input.model)
  if (input.model !== undefined && parsedModel === undefined) {
    throw new Error(`Invalid opencode_subagent model "${input.model}"`)
  }
  const childAgentData = await readAgentData(ctx, input.agent, directory)
  const agentModel = input.model === undefined ? parseModelRecord(childAgentData?.model) : undefined
  let childSessionID = input.sessionID
  if (childSessionID === undefined) {
    const parentAgentData = parentAgent === undefined ? undefined : await readAgentData(ctx, parentAgent, directory)
    const parentRules = mergeEffectivePermissionRules(
      parseAgentPermissions(parentAgentData?.permissions) ?? [],
      parseAgentPermissions(parentRow?.permissions) ?? [],
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )
    const childAgentRules = mergeEffectivePermissionRules(
      parseAgentPermissions(childAgentData?.permissions) ?? [],
      [],
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )
    const permissions = narrowChildSessionPermissions({
      parentHasAgent: parentAgentData !== undefined,
      parentRules,
      childHasAgent: childAgentData !== undefined,
      childAgentRules,
    })
    const model = parsedModel ?? agentModel ?? parseModelRecord(parentRow?.model)
    const created: unknown = await Reflect.apply(createFn, ctx.session, [{
      parentID: input.parentSessionID,
      title: input.description,
      agent: input.agent,
      ...(model === undefined ? {} : { model }),
      ...(permissions.length === 0 ? {} : { permissions: [...permissions] }),
    }])
    const createdRec = isRecord(created) ? created : undefined
    const dataRec = isRecord(createdRec?.data) ? createdRec.data : undefined
    const id = typeof createdRec?.id === "string" ? createdRec.id : typeof dataRec?.id === "string" ? dataRec.id : undefined
    if (id === undefined || id.length === 0) {
      throw new Error("OpenCode session.create returned no child session id")
    }
    childSessionID = id
    await auth.emitProgress({
      type: "session.tool.progress",
      data: { sessionID: input.parentSessionID, id: auth.callID, metadata: { sessionID: childSessionID } },
    })
  } else {
    const existingRow = await readSessionRecord(ctx, childSessionID)
    const currentAgent = typeof existingRow?.agent === "string" ? existingRow.agent : undefined
    const agentChanged = currentAgent !== input.agent
    if (agentChanged && typeof ctx.session.switchAgent === "function") {
      await ctx.session.switchAgent({ sessionID: childSessionID, agent: input.agent })
    }
    const modelToSwitch = parsedModel ?? (currentAgent !== undefined && agentChanged ? agentModel : undefined)
    if (modelToSwitch !== undefined && typeof ctx.session.switchModel === "function") {
      await ctx.session.switchModel({ sessionID: childSessionID, model: modelToSwitch })
    }
  }
  await Reflect.apply(promptFn, ctx.session, [{
    sessionID: childSessionID,
    text: input.prompt,
    delivery: "steer",
  }])
  if (input.background !== false) {
    return {
      sessionID: childSessionID,
      status: "running",
      output: `running:${childSessionID}`,
    }
  }
  return awaitForegroundChild(ctx, childSessionID, signal)
}

export interface SubagentProgressEvent {
  readonly type: "session.tool.progress" | "session.tool.progress.error"
  readonly data: {
    readonly sessionID: string
    readonly id: string
    readonly metadata?: Record<string, unknown>
  }
}

export type SubagentProgressObserver = (event: SubagentProgressEvent) => void | Promise<void>

export interface OpenCodeSubagentPortOptions {
  readonly guard?: SubagentSelectionGuard
  readonly observers?: readonly SelectionObserver[] | (() => readonly SelectionObserver[])
  readonly isEnabled?: () => boolean
  readonly onProgress?: SubagentProgressObserver
}

export interface ManagedOpenCodeSubagentPort extends OpenCodeSubagentPort {
  readonly registerSelectionObserver: (harness: string, observer: SelectionObserver) => () => void
  readonly registerSelectionGuard?: (harness: string, guard: SubagentSelectionGuard) => () => void
  readonly registerProgressObserver?: (harness: string, observer: SubagentProgressObserver) => () => void
}

export const createOpenCodeSubagentPort = (
  ctx: PluginContext,
  options?: OpenCodeSubagentPortOptions,
): ManagedOpenCodeSubagentPort => {
  const baseGuard = options?.guard ?? nativeBuiltinSelectionGuard()
  const registeredObservers = new Map<string, SelectionObserver>()
  const registeredGuards = new Map<string, SubagentSelectionGuard>()
  const registeredProgressObservers = new Map<string, SubagentProgressObserver>()
  const pendingSubagents = new Set<string>()
  const guard: SubagentSelectionGuard = async (event) => {
    await baseGuard(event)
    for (const harnessGuard of registeredGuards.values()) {
      await harnessGuard(event)
    }
  }
  const collectObservers = (): readonly SelectionObserver[] => {
    const provided = typeof options?.observers === "function" ? options.observers() : (options?.observers ?? [])
    return [...provided, ...registeredObservers.values()]
  }
  const emitProgress = async (event: SubagentProgressEvent): Promise<void> => {
    await options?.onProgress?.(event)
    for (const observer of registeredProgressObservers.values()) {
      await observer(event)
    }
  }
  return {
    registerSelectionObserver: (harness, observer) => {
      registeredObservers.set(harness, observer)
      return () => {
        if (registeredObservers.get(harness) === observer) registeredObservers.delete(harness)
      }
    },
    registerSelectionGuard: (harness, harnessGuard) => {
      registeredGuards.set(harness, harnessGuard)
      return () => {
        if (registeredGuards.get(harness) === harnessGuard) registeredGuards.delete(harness)
      }
    },
    registerProgressObserver: (harness, observer) => {
      registeredProgressObservers.set(harness, observer)
      return () => {
        if (registeredProgressObservers.get(harness) === observer) registeredProgressObservers.delete(harness)
      }
    },
    listAgents: async (sessionID) => {
      const directory = await sessionDirectoryFor(ctx, sessionID)
      const response = typeof ctx.agent?.list === "function"
        ? await ctx.agent.list({ location: { directory } }).catch(() => undefined)
        : undefined
      const rows: readonly unknown[] = Array.isArray(response?.data) ? response.data : []
      return rows.flatMap((row) => {
        const parsed = parseAgentInfo(row)
        return parsed === undefined ? [] : [parsed]
      })
    },
    executeSubagent: async (input, signal) => {
      if (options?.isEnabled !== undefined && !options.isEnabled()) {
        throw new Error("subagent: Hivemind Steward bridge is disabled in settings.")
      }
      if (signal.aborted) {
        return { status: "error", output: "Delegation aborted before execution." }
      }
      const callID = `call_mcp_${randomUUID()}`
      const observers = collectObservers()
      pendingSubagents.add(callID)
      let failed = false
      try {
        const tools: readonly unknown[] = typeof ctx.tool?.list === "function"
          ? await ctx.tool.list().then((rows) => (Array.isArray(rows) ? rows : []), () => [])
          : []
        const subagentTool = tools.find(isCallableSubagentTool)
        if (subagentTool === undefined) {
          return await executeViaSessionFallback(ctx, input, signal, { callID, guard, observers, emitProgress })
        }
        await authorizeAndObserveSubagentToolCall({
          guard,
          observers,
          sessionID: input.parentSessionID,
          callID,
          args: {
            agent: input.agent,
            ...(input.model === undefined ? {} : { model: input.model }),
            ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
          },
        })
        const parentRow = await readSessionRecord(ctx, input.parentSessionID, { allowError: true })
        const parentAgent = typeof parentRow?.agent === "string" && parentRow.agent.length > 0 ? parentRow.agent : "build"
        const toolInput: Record<string, unknown> = {
          agent: input.agent,
          description: input.description,
          prompt: input.prompt,
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.background === undefined ? {} : { background: input.background }),
          ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
        }
        let progressSessionID: string | undefined
        const result = await subagentTool.execute(toolInput, {
          sessionID: input.parentSessionID,
          agent: parentAgent,
          messageID: `msg_mcp_${randomUUID()}`,
          id: callID,
          signal,
          progress: async (update) => {
            if (isRecord(update) && typeof update.sessionID === "string" && update.sessionID.length > 0) {
              progressSessionID = update.sessionID
            }
            await emitProgress({
              type: "session.tool.progress",
              data: { sessionID: input.parentSessionID, id: callID, metadata: isRecord(update) ? update : undefined },
            })
          },
          tool: {
            call: () => {
              throw new Error("nested Tool.Context.tool.call is not supported inside MCP opencode_subagent bridge")
            },
          },
        })
        const extracted = extractToolOutput(result, input.background !== false)
        const output =
          extracted.sessionID === undefined && progressSessionID !== undefined
            ? { ...extracted, sessionID: progressSessionID }
            : extracted
        // ADR-15C: OpenCode 2.4.6's builtin `subagent` always reports
        // `status: "running"` and ignores `background: false`. A foreground bridge
        // call still owes its caller the child's settled outcome, so wait on the
        // session the builtin just launched and settle from its session record.
        if (input.background !== false || output.status !== "running" || output.sessionID === undefined) {
          return output
        }
        return await awaitForegroundChild(ctx, output.sessionID, signal)
      } catch (error) {
        failed = true
        throw error
      } finally {
        pendingSubagents.delete(callID)
        if (failed) {
          await emitProgress({
            type: "session.tool.progress.error",
            data: { sessionID: input.parentSessionID, id: callID },
          }).catch(() => {})
        }
      }
    },
  }
}

export const emitBridgeShadowingDiagnostics = async (input: {
  readonly ctx: PluginContext
  readonly pluginId: string
  readonly profiles: readonly HarnessProfile[]
  readonly resolveBridge: (harnessId: string) => ResolvedBridgeMode
  readonly bridgeJournal?: (entry: Record<string, unknown>) => void
}): Promise<void> => {
  const { ctx, pluginId, profiles, resolveBridge, bridgeJournal } = input
  const listedPlugins: readonly unknown[] = typeof ctx.plugin?.list === "function"
    ? await ctx.plugin.list().then((res) => (Array.isArray(res?.data) ? res.data : []), () => [])
    : []
  const matchingStewardPlugins = listedPlugins.filter((row) => {
    const rec = isRecord(row) ? row : undefined
    const name = typeof rec?.name === "string" ? rec.name : typeof rec?.id === "string" ? rec.id : undefined
    return name !== undefined && (name === pluginId || name.includes("hivemind-steward"))
  })
  const duplicatePlugin = matchingStewardPlugins.length > 1

  const agentResp = typeof ctx.agent?.list === "function"
    ? await ctx.agent.list({ location: { directory: ctx.location.directory } }).catch(() => undefined)
    : undefined
  const agents = (Array.isArray(agentResp?.data) ? agentResp.data : [])
    .flatMap((row) => {
      const parsed = parseAgentInfo(row)
      return parsed === undefined ? [] : [parsed]
    })
    .filter((a) => a.mode !== "primary" && a.hidden !== true)

  const policyProfiles = profiles.length > 0 ? [...profiles, ...REGISTERED_PROFILES] : undefined
  for (const profile of profiles) {
    const bridgeMode = resolveBridge(profile.id)
    const restrictedBridge = bridgeMode === "same-provider" || bridgeMode === "same-provider-auto" || bridgeMode === false
    if (!restrictedBridge && !duplicatePlugin) continue
    const shadowedAgents = agents
      .filter((a) => {
        if (bridgeMode === false) return true
        if (bridgeMode === true) return false
        const authorization = authorizeBridgeAgent({
          agentId: a.id,
          target: {
            id: a.id,
            ...(a.mode === undefined ? {} : { mode: a.mode }),
            ...(a.hidden === undefined ? {} : { hidden: a.hidden }),
            ...(a.providerID === undefined ? {} : { providerID: a.providerID }),
          },
          activeHarnessProviderID: profile.provider,
          activeInternalAgent: profile.internalAgent,
          bridgeMode,
          ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
        })
        return !authorization.allowed
      })
      .map((a) => `@${a.id}`)
    if (shadowedAgents.length === 0 && !duplicatePlugin) continue
    const reason = duplicatePlugin && restrictedBridge
      ? `duplicate plugin registration and bridge=${String(bridgeMode)}`
      : duplicatePlugin
        ? "duplicate plugin registration"
        : `bridge=${String(bridgeMode)}`
    const targets = shadowedAgents.length > 0 ? shadowedAgents.join(", ") : "(none enumerated)"
    const message = `[${pluginId}] bridge shadowing for harness "${profile.id}": ${reason} shadows target(s) ${targets}`
    console.warn(message)
    bridgeJournal?.({
      event: "bridge-shadowing",
      harness: profile.id,
      reason,
      bridge: bridgeMode,
      duplicatePluginCount: matchingStewardPlugins.length,
      shadowedTargets: shadowedAgents,
    })
  }
}
