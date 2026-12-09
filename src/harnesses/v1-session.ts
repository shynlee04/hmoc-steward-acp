import type { Acp, AcpJsonObject, InitializeResult, LoadSessionResult, McpServerEntry, PromptContent, PromptOutcome } from "../acp"
import { asRecord } from "../acp-types"
import type { HarnessSession, ObservedSessionClient } from "../core/harness-session"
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
  readonly meta?: AcpJsonObject
  readonly preferResume?: boolean
}

const hasResumeCapability = (container: unknown): boolean => {
  const rec = asRecord(container)
  if (rec === undefined || Array.isArray(container)) return false
  const resume = rec.resume
  return resume === true || (asRecord(resume) !== undefined && !Array.isArray(resume))
}

export const advertisesResumeSession = (initialized: InitializeResult | undefined): boolean => {
  const caps = asRecord(initialized?.agentCapabilities)
  if (caps === undefined) return false
  return hasResumeCapability(caps.session) || hasResumeCapability(caps.sessionCapabilities)
}

export type V1TurnObservation = Omit<PromptOutcome, "stopReason"> & {
  readonly rawStopReason?: string
}

export type V1CanonicalClient = ObservedSessionClient<V1SessionInput, LoadSessionResult, V1TurnObservation> & {
  readonly compactSession?: (sessionId: string, signal?: AbortSignal) => Promise<unknown>
  readonly clearToolCallFacts?: (sessionId: string) => void
}

export type V1CanonicalSession = HarnessSession<Partial<Pick<Acp, "clientCapabilities" | "initialized">>, V1CanonicalClient>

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

const mergeSessionMeta = (
  base: AcpJsonObject | undefined,
  override: AcpJsonObject | undefined,
): AcpJsonObject | undefined => {
  if (base === undefined) return override
  if (override === undefined) return base
  return { ...base, ...override }
}

const sessionCallMeta = (
  systemPrompt: string | undefined,
  explicitMeta: AcpJsonObject | undefined,
  systemPromptMeta: ((prompt: string) => AcpJsonObject) | undefined,
): AcpJsonObject | undefined => {
  const promptMeta = systemPrompt !== undefined && systemPrompt.length > 0 && systemPromptMeta !== undefined
    ? systemPromptMeta(systemPrompt)
    : undefined
  return mergeSessionMeta(promptMeta, explicitMeta)
}

export const createV1CanonicalClient = (
  engine: HarnessEngine & {
    readonly resumeSession?: HarnessEngine["loadSession"]
    readonly setBooleanConfigOption?: (sessionId: string, configId: string, value: boolean) => Promise<unknown>
  },
  harnessLabel: string,
  systemPromptMeta?: (systemPrompt: string) => AcpJsonObject,
): V1CanonicalClient => {
  const flights = new Map<string, Flight>()
  let closing = false
  let closePromise: Promise<void> | undefined
  const assertOpen = (): void => {
    if (closing || !engine.alive) throw new V2TransportError({ kind: "connection-closed" })
  }
  const compact = engine.compact
  const clearFacts = engine.clearToolCallFacts

  return {
    newSession: async (request, input) => {
      assertOpen()
      if (request.additionalDirectories?.length) throw new V2TransportError({ kind: "invalid-params" })
      const mcpServers = input?.mcpServers ?? request.mcpServers
      const meta = sessionCallMeta(input?.systemPrompt ?? request.systemPrompt, input?.meta, systemPromptMeta)
      const { sessionId, ...observation } = await engine.newSession(request.cwd, mcpServers, meta)
      const configOptions = configOptionsOf(observation)
      return { sessionId, observation, ...(configOptions === undefined ? {} : { configOptions }) }
    },
    resumeSession: async (request, input) => {
      assertOpen()
      if (request.additionalDirectories?.length) throw new V2TransportError({ kind: "invalid-params" })
      const { params } = v1LoadSessionRequest(request)
      const mcpServers = input?.mcpServers ?? (params.mcpServers.length > 0 ? params.mcpServers : undefined)
      const meta = sessionCallMeta(input?.systemPrompt ?? params.systemPrompt, input?.meta, systemPromptMeta)
      const observation =
        input?.preferResume === true && engine.resumeSession !== undefined
          ? await engine.resumeSession(params.sessionId, params.cwd, mcpServers, meta)
          : await engine.loadSession(params.sessionId, params.cwd, mcpServers, meta)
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
      // Abort must evict synchronously: a peer that ignores session/cancel
      // would otherwise wedge the flight until its prompt promise settles.
      const onAbort = (): void => {
        if (!state.pending) return
        state.pending = false
        if (flights.get(sessionId) === trackedFlight) flights.delete(sessionId)
      }
      const result = engine.prompt(sessionId, enginePrompt(prompt), signal)
        .then(settlementOf)
        .finally(() => {
          signal?.removeEventListener("abort", onAbort)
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
      const write = v1ConfigWrite(request)
      const response = request.type === "boolean"
        ? engine.setBooleanConfigOption !== undefined
          ? await engine.setBooleanConfigOption(request.sessionId, request.configId, request.value)
          : await engine.setConfigOption(request.sessionId, request.configId, request.value ? "true" : "false")
        : write.method === "session/set_mode" && context?.route !== "option"
          ? await engine.setMode(write.params.sessionId, write.params.modeId)
          : await engine.setConfigOption(request.sessionId, request.configId, request.value)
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
    ...(typeof clearFacts === "function"
      ? {
          clearToolCallFacts: (sessionId: string) => {
            clearFacts.call(engine, sessionId)
          },
        }
      : {}),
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
        }
      })()
      return closePromise
    },
  }
}

export const wrapV1HarnessEngine = (
  harnessLabel: string,
  engine: HarnessEngine & Partial<Pick<Acp, "acpBinaryProvenance" | "clientCapabilities" | "initialized" | "resumeSession" | "setBooleanConfigOption">>,
  systemPromptMeta?: (systemPrompt: string) => AcpJsonObject,
): V1CanonicalSession => {
  const client = createV1CanonicalClient(engine, harnessLabel, systemPromptMeta)
  return {
    client,
    get alive() { return engine.alive },
    ...(engine.acpBinaryProvenance === undefined ? {} : { provenance: engine.acpBinaryProvenance }),
    capabilities: {
      ...(engine.clientCapabilities === undefined ? {} : { clientCapabilities: engine.clientCapabilities }),
      ...(engine.initialized === undefined ? {} : { initialized: engine.initialized }),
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
): Promise<V1CanonicalSession> => wrapV1HarnessEngine(harnessLabel, await (prepared ?? prepare(input)).spawn(), systemPromptMeta)
