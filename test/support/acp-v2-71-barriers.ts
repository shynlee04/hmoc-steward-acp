import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { AcpEvents, LoadSessionResult, NewSessionResult, PromptOutcome } from "../../src/acp"
import type { ConfigOption } from "../../src/acp-types"
import type { HarnessEngine } from "../../src/engine-port"
import { createV1CanonicalClient } from "../../src/harnesses/v1-session"
import { antigravityProfile } from "../../src/harnesses/antigravity"
import { claudeAcpProfile } from "../../src/harnesses/claude-acp"
import { cursorProfile } from "../../src/harnesses/cursor"
import { devinProfile } from "../../src/harnesses/devin"
import { githubCopilotProfile } from "../../src/harnesses/github-copilot"
import type { HarnessProfile } from "../../src/harness-profile"
import { NATIVE_CONSUMED_KEY } from "../../src/opencode/native-inputs"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
} from "../../src/opencode/provider-adapter"
import type { CanonicalHarnessSession, NativeDelegationStore, OpenHarnessSession } from "../../src/opencode/provider-types"
import { readSessionBindingDocument } from "../../src/opencode/runtime/binding-format"
import { simulatedNativeIds, type SimulatedInputOverrides } from "./native-inputs"

export interface Deferred<T = void> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
  readonly isSettled: () => boolean
}

export const deferred = <T = void>(): Deferred<T> => {
  let settled = false
  let res!: (value: T) => void
  let rej!: (reason?: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    res = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    rej = (reason) => {
      if (settled) return
      settled = true
      reject(reason)
    }
  })
  return { promise, resolve: res, reject: rej, isSettled: () => settled }
}

export interface StorageOpRecord {
  readonly op: "get" | "set" | "remove"
  readonly key: string
  readonly phase?: string
  readonly ok: boolean
}

export interface GatedStorageHooks {
  readonly onGet?: (key: string) => Promise<void> | void
  readonly onSet?: (key: string, value: unknown) => Promise<void> | void
  readonly onRemove?: (key: string) => Promise<void> | void
}

export interface GatedStorage extends NativeDelegationStore {
  readonly map: Map<string, unknown>
  readonly ops: StorageOpRecord[]
  readonly lockScope: string
  readonly cloneWrapper: (hooks?: GatedStorageHooks) => NativeDelegationStore
}

const bindingPhaseOf = (value: unknown): string | undefined => {
  const read = readSessionBindingDocument(value)
  return read.kind === "ok" ? read.binding.phase : undefined
}

export const createGatedStorage = (
  hooks: GatedStorageHooks = {},
  lockScope = `acp71-store-${Math.random().toString(36).slice(2)}`,
): GatedStorage => {
  const map = new Map<string, unknown>()
  const ops: StorageOpRecord[] = []
  const makeWrapper = (wrapperHooks: GatedStorageHooks): NativeDelegationStore => ({
    lockScope,
    get: async (key) => {
      try {
        await wrapperHooks.onGet?.(key)
        const val = map.get(key)
        ops.push({ op: "get", key, ...(bindingPhaseOf(val) === undefined ? {} : { phase: bindingPhaseOf(val) }), ok: true })
        return val
      } catch (error) {
        ops.push({ op: "get", key, ok: false })
        throw error
      }
    },
    set: async (key, value) => {
      const phase = bindingPhaseOf(value)
      try {
        await wrapperHooks.onSet?.(key, value)
        map.set(key, value)
        ops.push({ op: "set", key, ...(phase === undefined ? {} : { phase }), ok: true })
      } catch (error) {
        ops.push({ op: "set", key, ...(phase === undefined ? {} : { phase }), ok: false })
        throw error
      }
    },
    remove: async (key) => {
      try {
        await wrapperHooks.onRemove?.(key)
        map.delete(key)
        ops.push({ op: "remove", key, ok: true })
      } catch (error) {
        ops.push({ op: "remove", key, ok: false })
        throw error
      }
    },
  })
  const primary = makeWrapper(hooks)
  return {
    ...primary,
    map,
    ops,
    lockScope,
    cloneWrapper: (nextHooks = {}) => makeWrapper(nextHooks),
  }
}

export interface Plan16ProviderRow {
  readonly id: string
  readonly profile: HarnessProfile
  readonly launchVariant: "direct" | "managed"
  readonly provenancePath: string
  readonly defaultModel: string
  readonly altModel: string
  readonly defaultThinking?: string
  readonly altThinking?: string
  readonly defaultMode: string
  readonly supportsLoad: boolean
  readonly supportsResume: boolean
  readonly supportsCompact: boolean
}

export const PLAN_16_PROVIDER_ROWS: readonly Plan16ProviderRow[] = [
  {
    id: "devin",
    profile: devinProfile,
    launchVariant: "direct",
    provenancePath: "/fake/bin/devin",
    defaultModel: "swe-2-high",
    altModel: "adaptive",
    defaultThinking: "high",
    altThinking: "max",
    defaultMode: devinProfile.delegatedMode,
    supportsLoad: true,
    supportsResume: true,
    supportsCompact: false,
  },
  {
    id: "antigravity-direct",
    profile: antigravityProfile,
    launchVariant: "direct",
    provenancePath: "/fake/bin/agy",
    defaultModel: "gemini-4-neon",
    altModel: "gemini-4-carbon",
    defaultThinking: "high",
    altThinking: "xhigh",
    defaultMode: antigravityProfile.delegatedMode,
    supportsLoad: true,
    supportsResume: false,
    supportsCompact: true,
  },
  {
    id: "antigravity-managed",
    profile: antigravityProfile,
    launchVariant: "managed",
    provenancePath: "/fake/managed/agy_acp_server.par",
    defaultModel: "gemini-4-carbon",
    altModel: "gemini-4-neon",
    defaultThinking: "high",
    altThinking: "xhigh",
    defaultMode: antigravityProfile.delegatedMode,
    supportsLoad: true,
    supportsResume: false,
    supportsCompact: true,
  },
  {
    id: "claude-acp",
    profile: claudeAcpProfile,
    launchVariant: "direct",
    provenancePath: "/fake/bin/claude-agent-acp",
    defaultModel: "claude-opus-4-6",
    altModel: "claude-sonnet-4-6",
    defaultThinking: "high",
    altThinking: "max",
    defaultMode: claudeAcpProfile.delegatedMode,
    supportsLoad: true,
    supportsResume: true,
    supportsCompact: true,
  },
  {
    id: "cursor",
    profile: cursorProfile,
    launchVariant: "direct",
    provenancePath: "/fake/bin/cursor-agent",
    defaultModel: "composer-2-fast[thinking=high]",
    altModel: "composer-2[thinking=max]",
    defaultMode: cursorProfile.delegatedMode,
    supportsLoad: true,
    supportsResume: false,
    supportsCompact: false,
  },
  {
    id: "github-copilot",
    profile: githubCopilotProfile,
    launchVariant: "direct",
    provenancePath: "/fake/bin/copilot",
    defaultModel: "gpt-5.4",
    altModel: "claude-sonnet-4.6",
    defaultThinking: "high",
    altThinking: "max",
    defaultMode: githubCopilotProfile.delegatedMode,
    supportsLoad: true,
    supportsResume: false,
    supportsCompact: false,
  },
] as const

export interface ScriptedSessionHandlers {
  readonly supportsLoad?: boolean
  readonly supportsResume?: boolean
  readonly onNewSession?: (input: { readonly cwd: string; readonly events: AcpEvents; readonly seq: number }) => Promise<NewSessionResult> | NewSessionResult
  readonly onLoadSession?: (input: { readonly sessionId: string; readonly cwd: string; readonly events: AcpEvents }) => Promise<LoadSessionResult> | LoadSessionResult
  readonly onResumeSession?: (input: { readonly sessionId: string; readonly cwd: string; readonly events: AcpEvents }) => Promise<LoadSessionResult> | LoadSessionResult
  readonly onPrompt?: (input: {
    readonly sessionId: string
    readonly content: string
    readonly signal?: AbortSignal
    readonly events: AcpEvents
  }) => Promise<PromptOutcome> | PromptOutcome
  readonly onSetConfigOption?: (input: {
    readonly sessionId: string
    readonly configId: string
    readonly value: string | boolean
    readonly events: AcpEvents
  }) => Promise<{ readonly configOptions?: readonly ConfigOption[] }>
  readonly onSetMode?: (input: { readonly sessionId: string; readonly modeId: string }) => Promise<{ readonly currentModeId?: string }>
  readonly onCancel?: (sessionId: string) => Promise<void> | void
  readonly onClose?: () => Promise<void> | void
}

export const defaultConfigOptionsForRow = (row: Plan16ProviderRow, model = row.defaultModel, thinking = row.defaultThinking): ConfigOption[] => {
  const options: ConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: row.defaultModel, name: row.defaultModel },
        { value: row.altModel, name: row.altModel },
      ],
    },
  ]
  if (thinking !== undefined && row.altThinking !== undefined && row.profile.thinkingFacet !== false) {
    options.push({
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: thinking,
      options: [
        { value: row.defaultThinking!, name: row.defaultThinking! },
        { value: row.altThinking, name: row.altThinking },
      ],
    })
  }
  return options
}

export const createScriptedOpenSession = (
  row: Plan16ProviderRow,
  handlers: ScriptedSessionHandlers = {},
): OpenHarnessSession => {
  let sessionSeq = 0
  return async ({ events }): Promise<CanonicalHarnessSession> => {
    let alive = true
    let currentModel = row.defaultModel
    let currentThinking = row.defaultThinking
    let currentMode = row.defaultMode
    const supportsLoad = handlers.supportsLoad ?? row.supportsLoad
    const supportsResume = handlers.supportsResume ?? row.supportsResume
    const engine: HarnessEngine & { resumeSession?: HarnessEngine["loadSession"] } = {
      get alive() {
        return alive
      },
      newSession: async (cwd) => {
        sessionSeq += 1
        if (handlers.onNewSession !== undefined) return await handlers.onNewSession({ cwd, events, seq: sessionSeq })
        return {
          sessionId: `${row.id}-fs-${sessionSeq}`,
          modes: {
            currentModeId: currentMode,
            availableModes: [{ id: currentMode, name: currentMode }],
          },
          configOptions: defaultConfigOptionsForRow(row, currentModel, currentThinking),
        }
      },
      loadSession: async (sessionId, cwd) => {
        if (handlers.onLoadSession !== undefined) return await handlers.onLoadSession({ sessionId, cwd, events })
        return {
          modes: {
            currentModeId: currentMode,
            availableModes: [{ id: currentMode, name: currentMode }],
          },
          configOptions: defaultConfigOptionsForRow(row, currentModel, currentThinking),
        }
      },
      ...(supportsResume
        ? {
            resumeSession: async (sessionId: string, cwd: string) => {
              if (handlers.onResumeSession !== undefined) return await handlers.onResumeSession({ sessionId, cwd, events })
              return {
                modes: {
                  currentModeId: currentMode,
                  availableModes: [{ id: currentMode, name: currentMode }],
                },
                configOptions: defaultConfigOptionsForRow(row, currentModel, currentThinking),
              }
            },
          }
        : {}),
      setConfigOption: async (sessionId, configId, value) => {
        if (handlers.onSetConfigOption !== undefined) {
          return await handlers.onSetConfigOption({ sessionId, configId, value, events })
        }
        if (typeof value === "string") {
          if (configId === "model") currentModel = value
          if (configId === "thought_level" || configId === "thinking" || configId === "reasoning_effort") currentThinking = value
        }
        return { configOptions: defaultConfigOptionsForRow(row, currentModel, currentThinking) }
      },
      setMode: async (sessionId, modeId) => {
        currentMode = modeId
        if (handlers.onSetMode !== undefined) return await handlers.onSetMode({ sessionId, modeId })
        return { currentModeId: modeId }
      },
      prompt: async (sessionId, content, signal) => {
        const text = typeof content === "string" ? content : content.map((block) => ("text" in block ? block.text : "")).join("")
        if (handlers.onPrompt !== undefined) return await handlers.onPrompt({ sessionId, content: text, signal, events })
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${row.id}` } }, {})
        return { stopReason: "end_turn", text: `ok:${row.id}`, thoughts: "" }
      },
      cancel: async (sessionId) => {
        await handlers.onCancel?.(sessionId)
      },
      close: async () => {
        alive = false
        await handlers.onClose?.()
      },
    }
    const client = createV1CanonicalClient(engine, row.profile.id, row.profile.dialect.sessionSystemPromptMeta)
    return {
      client,
      get alive() {
        return alive
      },
      provenance: {
        path: row.provenancePath,
        version: row.launchVariant === "managed" ? "1.4.3" : "1.0.0",
      },
      capabilities: {
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        initialized: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: supportsLoad,
            ...(supportsResume ? { sessionCapabilities: { resume: {} } } : {}),
            ...(row.supportsCompact ? { _meta: { compact: true } } : {}),
          },
        },
      },
      close: client.close,
    }
  }
}

export const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

export const assistantMsg = (text: string): LanguageModelV3Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
})

export const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const text = parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
  const errorPart = parts.find((part) => part.type === "error")
  const errorText = errorPart?.type === "error" ? String(errorPart.error) : ""
  return { parts, text, errorPart, errorText }
}

export const primaryCall = (
  profile: HarnessProfile,
  sessionID: string,
  prompt: readonly LanguageModelV3Message[],
  stamp = simulatedNativeIds(profile.provider),
  options: {
    readonly model?: string
    readonly abortSignal?: AbortSignal
    readonly overrides?: SimulatedInputOverrides
    readonly history?: ReadonlyArray<{ readonly id: string; readonly kind: "user" | "assistant"; readonly text: string }>
  } = {},
): LanguageModelV3CallOptions => {
  const baseStamp = stamp.stamp(prompt, options.overrides)
  const fullStamp = options.history === undefined ? baseStamp : { ...baseStamp, history: [...options.history] }
  return {
    headers: {
      "x-opencode-session-id": sessionID,
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      ...(options.model === undefined ? {} : { [NATIVE_DELEGATION_MODEL_HEADER]: options.model }),
    },
    prompt: [...prompt],
    providerOptions: {
      [profile.provider]: {
        [NATIVE_CONSUMED_KEY]: fullStamp,
      },
    },
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
  }
}
