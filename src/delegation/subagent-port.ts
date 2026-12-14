import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { mergeEffectivePermissionRules, narrowChildSessionPermissions } from "../core/permission-policy"
import { resolveCrossOsEnv } from "../cross-os-platform"
import { REGISTERED_PROFILES, type HarnessProfile } from "../harness-profile"
import { isLiteralWildcardSafe, type SessionOwnershipRegistry } from "../opencode/provider-adapter"
import type {
  OpenCodeSubagentAgentInfo,
  OpenCodeSubagentCallInput,
  OpenCodeSubagentCallResult,
  OpenCodeSubagentPermissionRule,
  OpenCodeSubagentPort,
  OpenCodeSubagentWaitInput,
  OpenCodeSubagentWaitOptions,
  OpenCodeSubagentWaitResult,
} from "../opencode/provider-types"
import { authorizeBridgeAgent } from "../opencode/subagent-policy"
import type { ResolvedBridgeMode } from "../project-options"
import { isAbsentAgentRead } from "./agent-read"
import {
  awaitForegroundChild,
  inspectSubagentActivity,
  raceWithControls,
  readSessionRecordSafe,
  snapshotToCallResult,
  waitSubagentsOnHost,
} from "./subagent-activity"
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

const directoryFromSessionRow = (row: Record<string, unknown> | undefined, fallback: string): string => {
  const loc = isRecord(row?.location) ? row.location : undefined
  return typeof loc?.directory === "string" && loc.directory.length > 0 ? loc.directory : fallback
}

const sessionDirectoryFor = async (ctx: PluginContext, sessionID: string): Promise<string> => {
  const row = await readSessionRecordSafe(ctx, sessionID)
  return directoryFromSessionRow(row, ctx.location.directory)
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
    readonly ownershipRegistry?: Pick<SessionOwnershipRegistry, "markBackgroundSubagent" | "isBackgroundSubagent" | "clearBackgroundSubagent">
  },
  waitOptions?: OpenCodeSubagentWaitOptions,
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
  const parentRow = await readSessionRecordSafe(ctx, input.parentSessionID)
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
    const existingRow = await readSessionRecordSafe(ctx, childSessionID)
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
  const priorWasBackground = auth.ownershipRegistry?.isBackgroundSubagent(childSessionID) ?? false
  if (input.background === false) {
    auth.ownershipRegistry?.clearBackgroundSubagent(childSessionID)
  } else {
    auth.ownershipRegistry?.markBackgroundSubagent(childSessionID)
  }
  try {
    await Reflect.apply(promptFn, ctx.session, [{
      sessionID: childSessionID,
      text: input.prompt,
      delivery: "steer",
    }])
  } catch (error) {
    if (priorWasBackground) auth.ownershipRegistry?.markBackgroundSubagent(childSessionID)
    else auth.ownershipRegistry?.clearBackgroundSubagent(childSessionID)
    throw error
  }
  if (input.background !== false) {
    return {
      sessionID: childSessionID,
      status: "running",
      output: `running:${childSessionID}`,
    }
  }
  return awaitForegroundChild(ctx, childSessionID, signal, waitOptions)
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
  readonly ownershipRegistry?: Pick<SessionOwnershipRegistry, "markBackgroundSubagent" | "isBackgroundSubagent" | "clearBackgroundSubagent">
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
  const ownershipRegistry = options?.ownershipRegistry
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
    executeSubagent: async (input, signal, waitOptions) => {
      if (options?.isEnabled !== undefined && !options.isEnabled()) {
        throw new Error("subagent: Hivemind Steward bridge is disabled in settings.")
      }
      if (signal.aborted) {
        return { status: "error", output: "Delegation aborted before execution." }
      }
      const callID = `call_mcp_${randomUUID()}`
      const observers = collectObservers()
      let failed = false
      let preLaunchMutatedID: string | undefined
      let preLaunchPriorWasBackground = false
      let launchStarted = false
      try {
        const tools: readonly unknown[] = typeof ctx.tool?.list === "function"
          ? await ctx.tool.list().then((rows) => (Array.isArray(rows) ? rows : []), () => [])
          : []
        const subagentTool = tools.find(isCallableSubagentTool)
        if (subagentTool === undefined) {
          return await executeViaSessionFallback(
            ctx,
            input,
            signal,
            { callID, guard, observers, emitProgress, ...(ownershipRegistry === undefined ? {} : { ownershipRegistry }) },
            waitOptions,
          )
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
        const parentRow = await readSessionRecordSafe(ctx, input.parentSessionID, { allowError: true })
        const parentAgent = typeof parentRow?.agent === "string" && parentRow.agent.length > 0 ? parentRow.agent : "build"
        const toolInput: Record<string, unknown> = {
          agent: input.agent,
          description: input.description,
          prompt: input.prompt,
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.background === undefined ? {} : { background: input.background }),
          ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
        }
        let progressSessionID: string | undefined = input.sessionID
        let markedBackgroundID: string | undefined
        if (input.sessionID !== undefined && ownershipRegistry !== undefined) {
          preLaunchMutatedID = input.sessionID
          preLaunchPriorWasBackground = ownershipRegistry.isBackgroundSubagent(input.sessionID)
          if (input.background === false) {
            ownershipRegistry.clearBackgroundSubagent(input.sessionID)
          } else {
            ownershipRegistry.markBackgroundSubagent(input.sessionID)
            markedBackgroundID = input.sessionID
          }
        }
        const startedAt = Date.now()
        // Only explicit parent cancellation (`signal`) is passed into OpenCode's
        // builtin `subagent` tool so an HTTP client disconnect or transport slice
        // yield NEVER triggers OpenCode's `Effect.onInterrupt -> sessions.interrupt`.
        const toolPromise = subagentTool.execute(toolInput, {
          sessionID: input.parentSessionID,
          agent: parentAgent,
          messageID: `msg_mcp_${randomUUID()}`,
          id: callID,
          signal,
          progress: async (update) => {
            if (isRecord(update) && typeof update.sessionID === "string" && update.sessionID.length > 0) {
              launchStarted = true
              progressSessionID = update.sessionID
              if (input.background !== false) {
                ownershipRegistry?.markBackgroundSubagent(update.sessionID)
                markedBackgroundID = update.sessionID
              }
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

        const isForeground = input.background === false
        if (isForeground && (waitOptions?.detachSignal !== undefined || (waitOptions?.waitSliceMs !== undefined && waitOptions.waitSliceMs > 0))) {
          const race = await raceWithControls(toolPromise, {
            cancelSignal: signal,
            ...(waitOptions.detachSignal === undefined ? {} : { detachSignal: waitOptions.detachSignal }),
            ...(waitOptions.waitSliceMs === undefined ? {} : { sliceMs: waitOptions.waitSliceMs }),
          })
          if (race.kind === "cancelled") {
            void toolPromise.catch(() => {})
            return {
              ...(progressSessionID === undefined ? {} : { sessionID: progressSessionID }),
              status: "error",
              output: `Subagent cancelled${progressSessionID === undefined ? "" : ` (sessionID: ${progressSessionID})`}`,
            }
          }
          if (race.kind === "detached" || race.kind === "slice-elapsed") {
            const backgroundSettled = toolPromise.then(() => {}, () => {})
            waitOptions.onDetachedPending?.(backgroundSettled)
            if (progressSessionID !== undefined) {
              const snapshot = await inspectSubagentActivity(ctx, progressSessionID)
              return snapshotToCallResult(snapshot)
            }
            return {
              status: "running",
              output: "Subagent is still starting in the background (not timed out or interrupted).",
            }
          }
          const extracted = extractToolOutput(race.value, false)
          const output =
            extracted.sessionID === undefined && progressSessionID !== undefined
              ? { ...extracted, sessionID: progressSessionID }
              : extracted
          if (output.status !== "running" || output.sessionID === undefined) {
            return output
          }
          const elapsed = Date.now() - startedAt
          const remaining =
            waitOptions.waitSliceMs !== undefined && Number.isFinite(waitOptions.waitSliceMs) && waitOptions.waitSliceMs > 0
              ? Math.max(1, waitOptions.waitSliceMs - elapsed)
              : undefined
          return await awaitForegroundChild(ctx, output.sessionID, signal, {
            ...waitOptions,
            ...(remaining === undefined ? {} : { waitSliceMs: remaining }),
          })
        }

        const result = await toolPromise
        const extracted = extractToolOutput(result, input.background !== false)
        const output =
          extracted.sessionID === undefined && progressSessionID !== undefined
            ? { ...extracted, sessionID: progressSessionID }
            : extracted
        if (
          input.background !== false &&
          output.status === "running" &&
          output.sessionID !== undefined &&
          output.sessionID !== markedBackgroundID
        ) {
          ownershipRegistry?.markBackgroundSubagent(output.sessionID)
        }
        // ADR-15C: some hosts report `status: "running"` from builtin `subagent`
        // even when `background: false` is passed. A foreground bridge call still
        // awaits the child up to its safe transport slice.
        if (input.background !== false || output.status !== "running" || output.sessionID === undefined) {
          return output
        }
        return await awaitForegroundChild(ctx, output.sessionID, signal, waitOptions)
      } catch (error) {
        if (preLaunchMutatedID !== undefined && !launchStarted && ownershipRegistry !== undefined) {
          if (preLaunchPriorWasBackground) ownershipRegistry.markBackgroundSubagent(preLaunchMutatedID)
          else ownershipRegistry.clearBackgroundSubagent(preLaunchMutatedID)
        }
        failed = true
        throw error
      } finally {
        if (failed) {
          await emitProgress({
            type: "session.tool.progress.error",
            data: { sessionID: input.parentSessionID, id: callID },
          }).catch(() => {})
        }
      }
    },
    waitSubagents: async (input: OpenCodeSubagentWaitInput, waitOptions?: OpenCodeSubagentWaitOptions): Promise<OpenCodeSubagentWaitResult> => {
      if (options?.isEnabled !== undefined && !options.isEnabled()) {
        throw new Error("subagent: Hivemind Steward bridge is disabled in settings.")
      }
      return waitSubagentsOnHost(ctx, input, waitOptions)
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
