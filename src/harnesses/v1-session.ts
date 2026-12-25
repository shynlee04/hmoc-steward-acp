import type { Acp, AcpJsonObject, AcpSystemPromptInput, ConfigOption, InitializeResult, LoadSessionResult, McpServerEntry, NewSessionResult, PromptContent, PromptOutcome } from "../acp"
import { assertRuntimeEngineNotDiagnostic } from "../acp-initialize"
import { readLegacyWriteAck } from "../acp-legacy-writes"
import { decodeConfigOptionsResponse, hasAmbiguousDuplicateConfigOption } from "../acp-session-catalog"
import { asRecord, systemPromptCapabilityOf } from "../acp-types"
import type { WireDialect } from "../wire-dialect-core"
import { sessionCallMeta } from "./v1-session-meta"
import type { ConfigWriteContext, HarnessSession, ObservedSessionClient } from "../core/harness-session"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../engine-launch"
import type { HarnessEngine } from "../engine-port"
import type { CanonicalConfigOption, CanonicalTurnSettlement } from "../protocol/canonical"
import {
  V1TranslationError,
  v1ConfigOptionsToCanonical,
  v1ConfigWrite,
  v1LoadSessionRequest,
  v1ModesToCanonicalConfigOption,
  v1PromptRequest,
  v1StopReasonToSettlement,
} from "../protocol/v1-translator"
import type { V1ContentBlock } from "../protocol/v1-translator"
import { V2TransportError } from "../protocol/transport-error"

export type V1SessionInput = {
  readonly mcpServers?: readonly McpServerEntry[]
  readonly systemPrompt?: string
  readonly systemPromptMode?: "append" | "override"
  readonly meta?: AcpJsonObject
  readonly preferResume?: boolean
  readonly forkFromSessionId?: string
  readonly signal?: AbortSignal
}

export type V1ConfigWriteContext = ConfigWriteContext & {
  readonly signal?: AbortSignal
}

type SignalCapableV1Engine = Omit<HarnessEngine, "newSession" | "loadSession" | "setMode" | "setModel" | "setConfigOption"> & {
  readonly initialized?: InitializeResult
  readonly newSession: (
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
    signal?: AbortSignal,
    systemPrompt?: AcpSystemPromptInput,
  ) => Promise<NewSessionResult>
  readonly loadSession: (
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
    signal?: AbortSignal,
    systemPrompt?: AcpSystemPromptInput,
  ) => Promise<LoadSessionResult>
  readonly resumeSession?: (
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
    signal?: AbortSignal,
    systemPrompt?: AcpSystemPromptInput,
  ) => Promise<LoadSessionResult>
  readonly forkSession?: (
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
    signal?: AbortSignal,
    systemPrompt?: AcpSystemPromptInput,
  ) => Promise<NewSessionResult>
  setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<unknown>
  setModel?(sessionId: string, modelId: string, signal?: AbortSignal): Promise<unknown>
  setConfigOption(sessionId: string, configId: string, value: string | boolean, signal?: AbortSignal): Promise<unknown>
  readonly setBooleanConfigOption?: (sessionId: string, configId: string, value: boolean, signal?: AbortSignal) => Promise<unknown>
}

const hasSessionCapability = (container: unknown, key: "resume" | "fork"): boolean => {
  const rec = asRecord(container)
  if (rec === undefined || Array.isArray(container)) return false
  const capability = rec[key]
  return capability === true || (asRecord(capability) !== undefined && !Array.isArray(capability))
}

export const advertisesResumeSession = (initialized: InitializeResult | undefined): boolean => {
  const caps = asRecord(initialized?.agentCapabilities)
  if (caps === undefined) return false
  return hasSessionCapability(caps.session, "resume") || hasSessionCapability(caps.sessionCapabilities, "resume")
}

export const advertisesForkSession = (initialized: InitializeResult | undefined): boolean => {
  const caps = asRecord(initialized?.agentCapabilities)
  if (caps === undefined) return false
  return hasSessionCapability(caps.session, "fork") || hasSessionCapability(caps.sessionCapabilities, "fork")
}

export const systemPromptModeFor = (initialized: InitializeResult | undefined): "append" | "override" | undefined => {
  const capability = systemPromptCapabilityOf(initialized?.agentCapabilities)
  if (!capability.append) return undefined
  return capability.override ? "override" : "append"
}

export type V1TurnObservation = Omit<PromptOutcome, "stopReason"> & {
  readonly rawStopReason?: string
}

export type V1CanonicalClient = Omit<
  ObservedSessionClient<V1SessionInput, LoadSessionResult, V1TurnObservation>,
  "setConfigOption"
> & {
  readonly setConfigOption: (
    request: Parameters<ObservedSessionClient<V1SessionInput, LoadSessionResult, V1TurnObservation>["setConfigOption"]>[0],
    context?: V1ConfigWriteContext,
  ) => ReturnType<ObservedSessionClient<V1SessionInput, LoadSessionResult, V1TurnObservation>["setConfigOption"]>
  readonly forkSession?: (
    request: {
      readonly sessionId: string
      readonly cwd: string
      readonly mcpServers?: readonly McpServerEntry[]
      readonly systemPrompt?: string
      readonly systemPromptMode?: "append" | "override"
    },
    input?: V1SessionInput,
  ) => Promise<{
    readonly sessionId: string
    readonly observation: LoadSessionResult
    readonly configOptions?: readonly CanonicalConfigOption[]
  }>
  readonly compactSession?: (sessionId: string, signal?: AbortSignal) => Promise<unknown>
  readonly clearToolCallFacts?: (sessionId: string) => void
}

export type V1CanonicalSession = HarnessSession<Partial<Pick<Acp, "clientCapabilities" | "initialized"> & { readonly launchedArgv?: readonly string[] }>, V1CanonicalClient>

type V1Settlement = CanonicalTurnSettlement & { readonly observation: V1TurnObservation }

interface Flight {
  readonly result: Promise<V1Settlement>
  pending: boolean
  claimed: boolean
}

const configOptionsOf = ({ modes, configOptions }: LoadSessionResult): readonly CanonicalConfigOption[] | undefined => {
  const options = configOptions === undefined ? undefined : v1ConfigOptionsToCanonical(configOptions).options
  const mode = v1ModesToCanonicalConfigOption(modes)
  if (mode === undefined || options?.some((option) => option.configId === mode.configId)) return options
  return [mode, ...(options ?? [])]
}

const enginePrompt = (blocks: readonly V1ContentBlock[]): string | PromptContent[] => {
  if (blocks.length === 1 && blocks[0]?.type === "text") return blocks[0].text
  const normalized: PromptContent[] = []
  for (const block of blocks) {
    if (block.type === "text") {
      normalized.push(block)
      continue
    }
    if (block.type === "resource_link") {
      const { uri, name, mimeType } = block
      normalized.push({ type: "resource_link", uri, name, ...(typeof mimeType === "string" ? { mimeType } : {}) })
      continue
    }
    if (block.type === "resource") {
      const label = block.resource.uri || "resource"
      const text = "text" in block.resource ? block.resource.text : `[omitted binary resource: ${label}]`
      normalized.push({ type: "text", text })
      continue
    }
    // ADR-F: drop unsupported binary image/audio parts cleanly without throwing.
  }
  return normalized.length === 0 ? "" : normalized
}

const settlementOf = ({ stopReason, ...observation }: PromptOutcome): V1Settlement => {
  if (stopReason === undefined) return { state: "idle", stopReason: null, observation }
  try {
    return { ...v1StopReasonToSettlement(stopReason), observation }
  } catch (error) {
    if (error instanceof V1TranslationError) {
      return { state: "idle", stopReason: null, observation: { ...observation, rawStopReason: stopReason } }
    }
    throw error
  }
}

export const createV1CanonicalClient = (
  engine: SignalCapableV1Engine,
  harnessLabel: string,
  systemPromptMeta?: (systemPrompt: string) => AcpJsonObject,
  sessionMcpMeta?: WireDialect["sessionMcpMeta"],
): V1CanonicalClient => {
  assertRuntimeEngineNotDiagnostic(engine, `${harnessLabel} v1-session`)
  const flights = new Map<string, Flight>()
  const delegatesLegacyModelWrites = engine.handlesLegacyModelWrites === true
  const legacyModelSessions = new Map<string, { readonly model: ConfigOption; readonly others: ReadonlyArray<ConfigOption> }>()
  let closing = false
  let closePromise: Promise<void> | undefined
  const topLevelSystemPrompt = (
    text: string | undefined,
    mode: "append" | "override" | undefined,
  ): AcpSystemPromptInput | undefined => {
    if (!text || systemPromptMeta !== undefined) return undefined
    const caps = systemPromptCapabilityOf(engine.initialized?.agentCapabilities)
    const chosen = mode ?? "append"
    if (chosen === "override") {
      if (!caps.append) throw new V2TransportError({ kind: "unsupported-method" })
      if (!caps.override) throw new V2TransportError({ kind: "invalid-params" })
    } else if (!caps.append) {
      return undefined
    }
    return { mode: chosen, content: [{ type: "text", text }] }
  }
  const assertOpen = (): void => {
    if (closing || !engine.alive) throw new V2TransportError({ kind: "connection-closed" })
  }
  const compact = engine.compact
  const clearFacts = engine.clearToolCallFacts
  const fork = engine.forkSession
  const recordLegacyModels = (sessionId: string, observation: LoadSessionResult): void => {
    if (delegatesLegacyModelWrites) return
    const options = observation.configOptions
    if (observation.legacyModelFacet === true && options !== undefined) {
      const model = options.find((opt) => opt.id === "model" || opt.category === "model")
      if (model !== undefined) {
        legacyModelSessions.set(sessionId, { model, others: options.filter((opt) => opt !== model) })
        return
      }
    }
    // A new attachment without model evidence supersedes stale local state.
    legacyModelSessions.delete(sessionId)
  }
  const refreshLegacyModels = (sessionId: string, response: unknown): void => {
    if (legacyModelSessions.get(sessionId) === undefined) return
    const decoded = decodeConfigOptionsResponse(response, { mode: "resilient" })
    if (decoded.kind !== "options" || hasAmbiguousDuplicateConfigOption(decoded)) return
    if (decoded.configOptions.some((option) => option.id === "model" || option.category === "model")) {
      legacyModelSessions.delete(sessionId)
      return
    }
    const legacy = legacyModelSessions.get(sessionId)
    if (legacy !== undefined) {
      legacyModelSessions.set(sessionId, { model: legacy.model, others: decoded.configOptions })
    }
  }

  const invokeFork = async (
    sessionId: string,
    cwd: string,
    mcpServers: readonly McpServerEntry[] | undefined,
    meta: AcpJsonObject | undefined,
    signal: AbortSignal | undefined,
    systemPrompt: AcpSystemPromptInput | undefined,
  ): Promise<{
    readonly sessionId: string
    readonly observation: LoadSessionResult
    readonly configOptions?: readonly CanonicalConfigOption[]
  }> => {
    if (typeof fork !== "function") throw new V2TransportError({ kind: "unsupported-method" })
    const { sessionId: forkedId, ...observation } = await fork.call(engine, sessionId, cwd, mcpServers, meta, signal, systemPrompt)
    recordLegacyModels(forkedId, observation)
    const configOptions = configOptionsOf(observation)
    return { sessionId: forkedId, observation, ...(configOptions === undefined ? {} : { configOptions }) }
  }

  return {
    newSession: async (request, input) => {
      assertOpen()
      input?.signal?.throwIfAborted()
      if (request.additionalDirectories?.length) throw new V2TransportError({ kind: "invalid-params" })
      const mcpServers = input?.mcpServers ?? request.mcpServers
      const promptText = input?.systemPrompt ?? request.systemPrompt
      const meta = sessionCallMeta(promptText, mcpServers, input?.meta, systemPromptMeta, sessionMcpMeta)
      const topLevelPrompt = topLevelSystemPrompt(promptText, input?.systemPromptMode)
      if (input?.forkFromSessionId !== undefined) {
        return invokeFork(input.forkFromSessionId, request.cwd, mcpServers, meta, input.signal, topLevelPrompt)
      }
      const { sessionId, ...observation } = await engine.newSession(request.cwd, mcpServers, meta, input?.signal, topLevelPrompt)
      recordLegacyModels(sessionId, observation)
      const configOptions = configOptionsOf(observation)
      return { sessionId, observation, ...(configOptions === undefined ? {} : { configOptions }) }
    },
    ...(typeof fork === "function"
      ? {
          forkSession: async (request, input) => {
            assertOpen()
            input?.signal?.throwIfAborted()
            const mcpServers = input?.mcpServers ?? request.mcpServers
            const promptText = input?.systemPrompt ?? request.systemPrompt
            const meta = sessionCallMeta(promptText, mcpServers, input?.meta, systemPromptMeta, sessionMcpMeta)
            return invokeFork(
              request.sessionId,
              request.cwd,
              mcpServers,
              meta,
              input?.signal,
              topLevelSystemPrompt(promptText, input?.systemPromptMode ?? request.systemPromptMode),
            )
          },
        }
      : {}),
    resumeSession: async (request, input) => {
      assertOpen()
      input?.signal?.throwIfAborted()
      if (request.additionalDirectories?.length) throw new V2TransportError({ kind: "invalid-params" })
      const { params } = v1LoadSessionRequest(request)
      const mcpServers = input?.mcpServers ?? (params.mcpServers.length > 0 ? params.mcpServers : undefined)
      const promptText = input?.systemPrompt ?? params.systemPrompt
      const meta = sessionCallMeta(promptText, mcpServers, input?.meta, systemPromptMeta, sessionMcpMeta)
      const topLevelPrompt = topLevelSystemPrompt(promptText, input?.systemPromptMode)
      legacyModelSessions.delete(params.sessionId)
      const observation =
        input?.preferResume === true && engine.resumeSession !== undefined
          ? await engine.resumeSession(params.sessionId, params.cwd, mcpServers, meta, input?.signal, topLevelPrompt)
          : await engine.loadSession(params.sessionId, params.cwd, mcpServers, meta, input?.signal, topLevelPrompt)
      recordLegacyModels(params.sessionId, observation)
      const configOptions = configOptionsOf(observation)
      return { observation, ...(configOptions === undefined ? {} : { configOptions }) }
    },
    prompt: async (request, signal) => {
      assertOpen()
      signal?.throwIfAborted()
      const { sessionId, prompt } = v1PromptRequest(request)
      if (flights.get(sessionId)?.pending) throw new Error(`${harnessLabel} session ${sessionId} already has a prompt in flight`)
      const state = { pending: true, claimed: false }
      let trackedFlight: Flight
      // Mark pending=false synchronously so a peer that ignores session/cancel
      // cannot block a subsequent prompt on the same session, while letting an
      // in-flight prompt()->settleTurn() caller on the current microtask turn
      // still claim `flight.result` and enforce SESSION_CANCEL_SETTLE_MS.
      let evictTimer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => {
        if (!state.pending) return
        state.pending = false
        evictTimer = setTimeout(() => {
          evictTimer = undefined
          if (!state.claimed && flights.get(sessionId) === trackedFlight) flights.delete(sessionId)
        }, 0)
        if (typeof evictTimer === "object" && evictTimer !== null && "unref" in evictTimer && typeof evictTimer.unref === "function") {
          evictTimer.unref()
        }
      }
      const result = engine.prompt(sessionId, enginePrompt(prompt), signal)
        .then(settlementOf)
        .finally(() => {
          signal?.removeEventListener("abort", onAbort)
          if (evictTimer !== undefined) {
            clearTimeout(evictTimer)
            evictTimer = undefined
          }
          state.pending = false
          if ((state.claimed || signal?.aborted === true) && flights.get(sessionId) === trackedFlight) {
            flights.delete(sessionId)
          }
        })
      trackedFlight = {
        get pending() { return state.pending },
        set pending(value: boolean) { state.pending = value },
        get claimed() { return state.claimed },
        set claimed(value: boolean) { state.claimed = value },
        result,
      }
      flights.set(sessionId, trackedFlight)
      if (signal?.aborted === true) onAbort()
      else signal?.addEventListener("abort", onAbort, { once: true })
      void result.catch(() => {})
      return { kind: "dispatched" }
    },
    // Pull seam is dormant on the live v1 client: production updates arrive
    // by push through `events`. Only the canonical bridge's test doubles
    // pull; a live caller here is a wiring bug, so fail loudly by name.
    nextUpdate: async () => {
      throw new V2TransportError({ kind: "unsupported-method" })
    },
    settleTurn: (sessionId) => {
      const flight = flights.get(sessionId)
      if (flight === undefined) {
        return Promise.reject(new Error(`${harnessLabel} session ${sessionId} has no dispatched prompt to settle`))
      }
      flight.claimed = true
      if (!flight.pending) flights.delete(sessionId)
      return flight.result
    },
    cancelSession: (sessionId) => engine.cancel(sessionId),
    setConfigOption: async (request, context) => {
      assertOpen()
      const rawSignal = context === undefined ? undefined : Reflect.get(context, "signal")
      const signal = rawSignal instanceof AbortSignal ? rawSignal : undefined
      signal?.throwIfAborted()
      const write = v1ConfigWrite(request)
      let response: unknown
      const legacyModel =
        !delegatesLegacyModelWrites && request.type === "id" && request.configId === "model"
          ? legacyModelSessions.get(request.sessionId)
          : undefined
      if (request.type === "id" && legacyModel !== undefined && typeof engine.setModel === "function") {
        const raw = await engine.setModel(request.sessionId, request.value, signal)
        let ack: { readonly options?: ReadonlyArray<ConfigOption> }
        try {
          ack = readLegacyWriteAck(raw, "session/set_model", harnessLabel)
        } catch {
          throw new V2TransportError({ kind: "protocol-error" })
        }
        const updatedModel: ConfigOption = { ...legacyModel.model, currentValue: request.value }
        if (ack.options !== undefined) {
          if (ack.options.some((option) => option.id === "model" || option.category === "model")) {
            legacyModelSessions.delete(request.sessionId)
            response = raw
          } else {
            legacyModelSessions.set(request.sessionId, { model: updatedModel, others: ack.options })
            const rawRec = asRecord(raw)
            response = rawRec === undefined
              ? { configOptions: [updatedModel, ...ack.options] }
              : { ...rawRec, configOptions: [updatedModel, ...ack.options] }
          }
        } else {
          legacyModelSessions.set(request.sessionId, { model: updatedModel, others: legacyModel.others })
          response = { configOptions: [updatedModel, ...legacyModel.others] }
        }
      } else {
        response = request.type === "boolean"
          ? engine.setBooleanConfigOption !== undefined
            ? await engine.setBooleanConfigOption(request.sessionId, request.configId, request.value, signal)
            : await engine.setConfigOption(request.sessionId, request.configId, request.value, signal)
          : write.method === "session/set_mode" && context?.route !== "option"
            ? await engine.setMode(write.params.sessionId, write.params.modeId, signal)
            : await engine.setConfigOption(request.sessionId, request.configId, request.value, signal)
        refreshLegacyModels(request.sessionId, response)
      }
      context?.observe?.(response)
      return typeof response === "object" && response !== null && "configOptions" in response
        ? v1ConfigOptionsToCanonical(response.configOptions).options
        : []
    },
    ...(typeof compact === "function"
      ? {
          compactSession: (sessionId: string, signal?: AbortSignal) => {
            assertOpen()
            signal?.throwIfAborted()
            return compact.call(engine, sessionId, {
              method: "acp-native",
              ...(signal === undefined ? {} : { signal }),
            })
          },
        }
      : {}),
    clearToolCallFacts: (sessionId: string) => {
      legacyModelSessions.delete(sessionId)
      clearFacts?.call(engine, sessionId)
    },
    close: () => {
      closing = true
      closePromise ??= (async () => {
        try {
          await engine.close()
        } catch (cause: unknown) {
          closing = false
          closePromise = undefined
          throw cause
        } finally {
          flights.clear()
          legacyModelSessions.clear()
        }
      })()
      return closePromise
    },
  }
}

export const wrapV1HarnessEngine = (
  harnessLabel: string,
  engine: SignalCapableV1Engine & Partial<Pick<Acp, "acpBinaryProvenance" | "acpLaunchedArgv" | "clientCapabilities" | "initialized">>,
  systemPromptMeta?: (systemPrompt: string) => AcpJsonObject,
  sessionMcpMeta?: WireDialect["sessionMcpMeta"],
): V1CanonicalSession => {
  const client = createV1CanonicalClient(engine, harnessLabel, systemPromptMeta, sessionMcpMeta)
  return {
    client,
    get alive() { return engine.alive },
    ...(engine.acpBinaryProvenance === undefined ? {} : { provenance: engine.acpBinaryProvenance }),
    capabilities: {
      ...(engine.clientCapabilities === undefined ? {} : { clientCapabilities: engine.clientCapabilities }),
      ...(engine.initialized === undefined ? {} : { initialized: engine.initialized }),
      ...(engine.acpLaunchedArgv === undefined ? {} : { launchedArgv: engine.acpLaunchedArgv }),
    },
    close: client.close,
  }
}

export const openV1HarnessSession = async (
  harnessLabel: string,
  input: EngineLaunchInput,
  prepare: (input: EngineLaunchInput) => PreparedEngineLaunch,
  prepared?: PreparedEngineLaunch,
  systemPromptMeta?: (systemPrompt: string) => AcpJsonObject,
  sessionMcpMeta?: WireDialect["sessionMcpMeta"],
): Promise<V1CanonicalSession> =>
  wrapV1HarnessEngine(harnessLabel, await (prepared ?? prepare(input)).spawn(), systemPromptMeta, sessionMcpMeta)
