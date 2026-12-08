import { randomUUID } from "node:crypto"
import { standardDialect, type SessionUpdate } from "../../acp"
import { FOREIGN_ASK_TOKEN_META } from "../foreign-permission"
import { createNativeFsMediator, defaultFsIo } from "../native-fs"
import { decideProtectedAnchor, foreignEffectVerdict } from "../../core/permission-policy"
import { createToolBridge, guardHarnessHost, HostCallbackRefused } from "../../core/tool-bridge"
import { translateV1SessionUpdate } from "../../protocol/v1-translator"
import type { CopilotSessionEvent } from "../../wire-dialect"
import type { NativeDelegationEvents } from "../provider-types"
import { recordCatalogObservation } from "./catalog-evidence"
import { learnConfigUpdate, emptySessionCatalog, noteModeObservation } from "./catalog-state"
import { subagentTrackerFor } from "./foreign-subagents"
import { releaseHostCard } from "./permission-outcomes"
import { bridgePermission } from "./permission-requests"
import { resolveFsLiveTurn, fsAssertFor } from "./permissions-fs"
import type { ProviderRuntime } from "./state"

const tagRpcRefusal = (error: unknown): never => {
  if (error instanceof HostCallbackRefused) throw Object.assign(error, { code: -32000 })
  throw error
}

const MAX_DEDUP_BUFFER = 65_536

const appendBounded = (buf: string, text: string): string => {
  const combined = buf + text
  return combined.length > MAX_DEDUP_BUFFER ? combined.slice(combined.length - MAX_DEDUP_BUFFER) : combined
}

const claimSubagentDelta = (
  runtime: ProviderRuntime,
  foreignSessionId: string,
  agentId: string,
  channel: "text" | "reasoning",
  source: "copilot" | "acp",
  delta: string,
): string => {
  if (delta === "") return ""
  const key = `${foreignSessionId}\0${agentId}\0${channel}`
  const entry = runtime.subagentDeltas.get(key) ?? { copilot: "", acp: "" }
  const opposing = source === "copilot" ? entry.acp : entry.copilot
  if (opposing !== "") {
    if (opposing.startsWith(delta)) {
      const restOpposing = opposing.slice(delta.length)
      if (source === "copilot") entry.acp = restOpposing
      else entry.copilot = restOpposing
      if (entry.copilot === "" && entry.acp === "") runtime.subagentDeltas.delete(key)
      else runtime.subagentDeltas.set(key, entry)
      return ""
    }
    if (delta.startsWith(opposing)) {
      const remaining = delta.slice(opposing.length)
      if (source === "copilot") {
        entry.acp = ""
        entry.copilot = appendBounded(entry.copilot, remaining)
      } else {
        entry.copilot = ""
        entry.acp = appendBounded(entry.acp, remaining)
      }
      runtime.subagentDeltas.set(key, entry)
      return remaining
    }
    if (source === "copilot") entry.acp = ""
    else entry.copilot = ""
  }
  if (source === "copilot") entry.copilot = appendBounded(entry.copilot, delta)
  else entry.acp = appendBounded(entry.acp, delta)
  runtime.subagentDeltas.set(key, entry)
  return delta
}

const clearSubagentDeltas = (runtime: ProviderRuntime, foreignSessionId: string, agentId: string): void => {
  runtime.subagentDeltas.delete(`${foreignSessionId}\0${agentId}\0text`)
  runtime.subagentDeltas.delete(`${foreignSessionId}\0${agentId}\0reasoning`)
}

const handleCopilotSessionEvent = (runtime: ProviderRuntime, event: CopilotSessionEvent): void => {
  const sessionId = event.sessionId
  if (sessionId === undefined) return
  const routedSessionId = runtime.subagentSessionToParent.get(sessionId)?.parentForeignSessionId ?? sessionId
  const childSessionID = runtime.foreignToChild.get(routedSessionId)
  if (childSessionID === undefined) return
  if (event.eventType === "tool.execution_start" && event.toolCallId !== undefined) {
    let hints = runtime.toolCallHints.get(routedSessionId)
    if (hints === undefined) {
      hints = new Map()
      runtime.toolCallHints.set(routedSessionId, hints)
    }
    hints.set(event.toolCallId, {
      ...(event.toolName === undefined ? {} : { toolName: event.toolName }),
      ...(event.mcpServerName === undefined ? {} : { mcpServer: event.mcpServerName }),
      ...(event.mcpToolName === undefined ? {} : { mcpTool: event.mcpToolName }),
    })
    return
  }
  if (event.eventType === "session.compaction_complete" && event.agentId === undefined) {
    const failed =
      event.success === false ||
      event.outcome === "failed" ||
      event.outcome === "cancelled" ||
      event.outcome === "error"
    runtime.compactionWaiters.get(routedSessionId)?.onCompactionUpdate({
      sessionUpdate: "compaction_update",
      status: failed ? "failed" : "completed",
      ...(event.summaryContent === undefined ? {} : { summary: event.summaryContent }),
      ...(event.error === undefined ? {} : { error: event.error }),
    })
    return
  }
  const tracker = subagentTrackerFor(runtime, childSessionID, routedSessionId)
  if (tracker === undefined) return
  if (event.eventType === "subagent.started") {
    const agentId = event.agentId
    if (agentId === undefined) return
    tracker.observeLifecycleEvent?.(
      {
        subagentId: agentId,
        ...(event.toolCallId === undefined ? {} : { subagentToolCallId: event.toolCallId }),
        subagentStarted: {
          agentId,
          ...(event.agentName === undefined ? {} : { title: event.agentName }),
          ...(event.agentDescription === undefined ? {} : { task: event.agentDescription }),
          ...(event.agentType === undefined ? {} : { profile: event.agentType }),
          ...(event.model === undefined ? {} : { model: event.model }),
          ...(event.executionMode === "background" ? { isBackground: true } : {}),
        },
      },
      {
        ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
        ...(event.agentName === undefined ? {} : { title: event.agentName }),
        ...(event.agentDescription === undefined ? {} : { task: event.agentDescription }),
        ...(event.agentType === undefined ? {} : { profile: event.agentType }),
        ...(event.model === undefined ? {} : { model: event.model }),
        background: event.executionMode === "background",
      },
    )
    return
  }
  if (event.eventType === "subagent.completed" || event.eventType === "subagent.failed") {
    const agentId = event.agentId
    if (agentId !== undefined) clearSubagentDeltas(runtime, routedSessionId, agentId)
    const terminalState =
      event.cancelled === true ? "cancelled" : event.eventType === "subagent.failed" ? "error" : "completed"
    const summary = event.error ?? event.summary ?? ""
    tracker.observeLifecycleEvent?.(
      {
        ...(agentId === undefined ? {} : { subagentId: agentId }),
        ...(event.toolCallId === undefined ? {} : { subagentToolCallId: event.toolCallId }),
        ...(event.cancelled === true ? { canceled: true } : {}),
        ...(agentId === undefined
          ? {}
          : { subagentCompleted: { agentId, success: terminalState === "completed", ...(summary === "" ? {} : { summary }) } }),
      },
      {
        ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
        terminalState,
        summary,
      },
    )
    return
  }
  if (
    (event.eventType === "assistant.message_delta" || event.eventType === "assistant.reasoning_delta") &&
    typeof event.delta === "string" &&
    event.delta !== ""
  ) {
    const parentAgent = event.agentId ?? event.parentAgentId
    if (parentAgent === undefined || parentAgent === "root") return
    const channel = event.eventType === "assistant.reasoning_delta" ? "reasoning" : "text"
    const delta = claimSubagentDelta(runtime, routedSessionId, parentAgent, channel, "copilot", event.delta)
    if (delta === "") return
    tracker.progress({ subagentParent: parentAgent }, delta, { channel, mode: "delta" })
  }
}

export const buildEngineEvents = (runtime: ProviderRuntime): NativeDelegationEvents => {
  const workspaceOpt = runtime.options.workspaceGuard === undefined ? {} : { workspaceGuard: runtime.options.workspaceGuard }
  const guardIo = runtime.options.workspaceGuard?.io
  const fsIoOpt = guardIo === undefined ? {} : { io: { ...defaultFsIo, ...guardIo } }
  const readFs = runtime.fsCapable
    ? createNativeFsMediator({
        resolveLiveTurn: (id) => resolveFsLiveTurn(runtime, id),
        assertPermission: fsAssertFor(runtime, "read"),
        ...workspaceOpt,
        ...fsIoOpt,
      })
    : undefined
  const writeFs = runtime.fsCapable
    ? createNativeFsMediator({
        resolveLiveTurn: (id) => resolveFsLiveTurn(runtime, id),
        assertPermission: fsAssertFor(runtime, "write"),
        ...workspaceOpt,
        ...fsIoOpt,
      })
    : undefined
  const guardedFs = readFs !== undefined && writeFs !== undefined
    ? guardHarnessHost(
        {
          readTextFile: (request) => readFs.onReadTextFile(request),
          writeTextFile: async (request) => {
            await writeFs.onWriteTextFile(request)
          },
        },
        {
          authorize: async ({ sessionId, resources }) => {
            if (resources.length === 0) {
              return { kind: "deny", reason: "native fs mediation refused: empty resource list", attribution: "host-policy" }
            }
            const live = resolveFsLiveTurn(runtime, sessionId)
            if (live === undefined || live.nativeSessionID.trim() === "" || live.cwd.trim() === "") {
              return {
                kind: "deny",
                reason: `native fs mediation refused: foreign session "${sessionId}" has no active bound native turn`,
                attribution: "host-policy",
              }
            }
            if (live.signal?.aborted) {
              return {
                kind: "deny",
                reason: `native fs mediation refused: native turn for "${sessionId}" was aborted`,
                attribution: "host-policy",
              }
            }
            return { kind: "allow" }
          },
        },
      )
    : undefined

  return {
    // The pre-action enforcement surface a covered channel calls. An
    // unarmed foreign session denies — a covered channel must never
    // silently permit work the scope gate never admitted.
    onForeignEffect: async (input) => {
      const routedSessionId = runtime.subagentSessionToParent.get(input.sessionId)?.parentForeignSessionId ?? input.sessionId
      const rules = runtime.enforcedScopes.get(routedSessionId)
      if (rules === undefined) {
        return { kind: "deny", reason: `foreign session ${input.sessionId} carries no admitted scope` }
      }
      const baseVerdict = foreignEffectVerdict(rules, input.action, input.resource)
      const anchor = decideProtectedAnchor({ rules, floor: runtime.permissionFloor, action: input.action, resources: [input.resource] })
      const verdict =
        baseVerdict.kind === "deny"
          ? baseVerdict
          : anchor?.effect === "deny"
            ? { kind: "deny" as const, reason: `protected anchor denies ${input.action} on ${input.resource}` }
            : anchor?.effect === "ask"
              ? { kind: "ask" as const, reason: `protected anchor asks for ${input.action} on ${input.resource}` }
              : baseVerdict
      if (verdict.kind !== "ask") return verdict
      const bridge = runtime.options.permissionBridge
      const live = runtime.activeForeignTurns.get(routedSessionId)
      if (runtime.closeStarted || bridge === undefined || live === undefined || live.signal?.aborted) {
        return { kind: "deny", reason: `${verdict.reason} — no active host permission bridge/turn available` }
      }
      const gateId = `per_fe_${randomUUID().slice(0, 16)}`
      const op = input.action === "read" ? "read" : input.action === "edit" ? "write" : "other"
      let cardReleased = false
      const releaseCardOnce = (): void => {
        if (cardReleased) return
        cardReleased = true
        releaseHostCard(runtime, live.nativeSessionID, gateId)
      }
      live.signal?.addEventListener("abort", releaseCardOnce, { once: true })
      const token = bridge.stage?.({
        sessionID: live.nativeSessionID,
        ...(live.agent === undefined ? {} : { agent: live.agent }),
        action: input.action,
        resources: [input.resource],
        op,
        rules,
        ...(anchor?.effect === "ask" ? { forceAsk: true } : {}),
      })
      try {
        const res = await bridge.ask({
          id: gateId,
          sessionID: live.nativeSessionID,
          ...(live.agent === undefined ? {} : { agent: live.agent }),
          action: input.action,
          resources: [input.resource],
          metadata: {
            [`${runtime.options.profile.observation.metaKey}.bridge`]: "native-delegation",
            ...(token === undefined ? {} : { [FOREIGN_ASK_TOKEN_META]: token }),
          },
        })
        if (res.kind === "asked") releaseCardOnce()
        if (runtime.closeStarted || live.signal?.aborted) {
          releaseCardOnce()
          return { kind: "deny", reason: `${verdict.reason} — turn aborted or driver closed` }
        }
        if (res.kind === "decided" && res.effect === "allow") return { kind: "allow" }
        return { kind: "deny", reason: (res.kind === "decided" ? res.feedback : undefined) ?? verdict.reason }
      } catch {
        return { kind: "deny", reason: verdict.reason }
      } finally {
        live.signal?.removeEventListener("abort", releaseCardOnce)
        if (token !== undefined) bridge.unstage?.(token)
      }
    },
    onUpdate: (sessionId, update, meta) => {
      const subRoute = runtime.subagentSessionToParent.get(sessionId)
      const routedSessionId = subRoute?.parentForeignSessionId ?? sessionId
      const baseMeta = subRoute !== undefined && meta.subagentParent === undefined ? { ...meta, subagentParent: subRoute.agentId } : meta
      if (subRoute === undefined) {
        if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
          runtime.foreignCommands.set(sessionId, update.availableCommands)
        } else if (update.sessionUpdate === "compaction_summary_chunk") {
          if (baseMeta.subagentParent === undefined) runtime.compactionWaiters.get(sessionId)?.onSummaryChunk(update)
        } else if (update.sessionUpdate === "compaction_update") {
          if (baseMeta.subagentParent === undefined) runtime.compactionWaiters.get(sessionId)?.onCompactionUpdate(update)
        } else if (update.sessionUpdate === "usage_update") {
          runtime.compactionWaiters.get(sessionId)?.onUsageUpdate(update, baseMeta)
        } else if (update.sessionUpdate === "agent_message_chunk") {
          runtime.compactionWaiters.get(sessionId)?.onMessageChunk?.(update, baseMeta)
        }
      }
      if (!runtime.foreignToChild.has(routedSessionId) && !runtime.sinks.has(routedSessionId)) return
      let bridge = runtime.toolBridges.get(sessionId)
      if (bridge === undefined) {
        bridge = createToolBridge()
        runtime.toolBridges.set(sessionId, bridge)
      }
      let effectiveMeta = baseMeta
      let effectiveUpdate: SessionUpdate = update
      if (
        effectiveMeta.subagentParent !== undefined &&
        (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") &&
        typeof update.content?.text === "string" &&
        update.content.text !== ""
      ) {
        const channel = update.sessionUpdate === "agent_thought_chunk" ? "reasoning" : "text"
        const claimed = claimSubagentDelta(runtime, routedSessionId, effectiveMeta.subagentParent, channel, "acp", update.content.text)
        if (claimed === "") return
        if (claimed !== update.content.text) {
          effectiveUpdate = { ...update, content: { ...update.content, text: claimed } }
        }
      }
      const isToolEvent = update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
      if (isToolEvent && typeof update.toolCallId === "string") {
        const hint =
          runtime.toolCallHints.get(sessionId)?.get(update.toolCallId) ??
          (subRoute === undefined ? undefined : runtime.toolCallHints.get(routedSessionId)?.get(update.toolCallId))
        if (hint !== undefined) {
          if (hint.toolName !== undefined && effectiveMeta.toolName === undefined && typeof update.name !== "string") {
            effectiveMeta = { ...effectiveMeta, toolName: hint.toolName }
          }
          const rawKind = typeof update.kind === "string" && update.kind.length > 0 ? update.kind.toLowerCase() : undefined
          const priorKind = bridge.kindOf?.(update.toolCallId)
          const effectiveKind = rawKind ?? (typeof priorKind === "string" && priorKind.length > 0 ? priorKind.toLowerCase() : undefined)
          const dialect = runtime.options.profile.dialect
          const conflictingNativeRole =
            effectiveMeta.toolName !== undefined && dialect.toolRole?.(effectiveMeta.toolName) !== undefined
          if ((hint.mcpServer !== undefined || hint.mcpTool !== undefined) && !conflictingNativeRole) {
            const existingFacts =
              (dialect.toolFacts ?? standardDialect.toolFacts)?.({
                ...(effectiveMeta.toolName === undefined ? {} : { name: effectiveMeta.toolName }),
                kind: effectiveKind,
                rawInput: update.rawInput,
              }) ?? {}
            const rawObj =
              update.rawInput !== null && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)
                ? Object.fromEntries(Object.entries(update.rawInput))
                : undefined
            if (rawObj !== undefined) {
              const addServer = hint.mcpServer !== undefined && existingFacts.mcpServer === undefined
              const addTool = hint.mcpTool !== undefined && existingFacts.mcpTool === undefined
              if (addServer || addTool) {
                effectiveUpdate = {
                  ...effectiveUpdate,
                  rawInput: {
                    ...rawObj,
                    ...(addServer ? { mcpServer: hint.mcpServer } : {}),
                    ...(addTool ? { mcpTool: hint.mcpTool } : {}),
                  },
                }
              }
            } else if (update.rawInput === undefined && update.sessionUpdate === "tool_call") {
              effectiveUpdate = {
                ...effectiveUpdate,
                rawInput: {
                  ...(hint.mcpServer === undefined ? {} : { mcpServer: hint.mcpServer }),
                  ...(hint.mcpTool === undefined ? {} : { mcpTool: hint.mcpTool }),
                },
              }
            }
          }
        }
      }
      const eventSession = runtime.enginePool.slotForForeign(sessionId)?.session ?? runtime.session
      const identifiedPlan = effectiveUpdate.sessionUpdate === "plan_update" || effectiveUpdate.sessionUpdate === "plan_removed"
      const planNegotiated = eventSession?.capabilities?.clientCapabilities?.plan === true
      const translated = identifiedPlan && !planNegotiated ? undefined : translateV1SessionUpdate(effectiveUpdate)
      const projection = translated?.kind === "translated" ? bridge.observe(translated.update) : undefined
      if (subRoute === undefined) {
        if (effectiveUpdate.sessionUpdate === "config_option_update") {
          learnConfigUpdate(runtime, sessionId, effectiveUpdate.configOptions)
          recordCatalogObservation(runtime, "config_option_update", eventSession, sessionId, runtime.foreignToChild.get(sessionId), effectiveUpdate, new Date().toISOString())
        }
        if (effectiveUpdate.sessionUpdate === "current_mode_update" && typeof effectiveUpdate.currentModeId === "string") {
          const catalog = runtime.sessionCatalogs.get(sessionId)
          runtime.sessionCatalogs.set(sessionId, {
            ...(catalog ?? emptySessionCatalog()),
            // A new observation: the facet's shape carries forward; an
            // acknowledgment of the previous observation does not.
            mode: {
              source: catalog?.mode?.source ?? "configOptions",
              ...(catalog?.mode?.optionId === undefined ? {} : { optionId: catalog.mode.optionId }),
              availableModeIds: catalog?.mode?.availableModeIds ?? [],
              currentModeId: effectiveUpdate.currentModeId,
            },
          })
          noteModeObservation(runtime, sessionId, "current_mode_update")
        }
      }
      const sink = runtime.sinks.get(routedSessionId)
      if (sink !== undefined) sink(effectiveUpdate, effectiveMeta, projection)
      else runtime.subagentsByForeign.get(routedSessionId)?.idleUpdate(effectiveUpdate, effectiveMeta)
      if (
        isToolEvent &&
        typeof update.toolCallId === "string" &&
        (update.status === "completed" || update.status === "failed" || update.status === "cancelled")
      ) {
        for (const hintScope of subRoute === undefined ? [sessionId] : [sessionId, routedSessionId]) {
          const hints = runtime.toolCallHints.get(hintScope)
          if (hints !== undefined) {
            hints.delete(update.toolCallId)
            if (hints.size === 0) runtime.toolCallHints.delete(hintScope)
          }
        }
      }
    },
    onPermission: (request) => {
      const routedSessionId = runtime.subagentSessionToParent.get(request.sessionId)?.parentForeignSessionId ?? request.sessionId
      const live = runtime.activeForeignTurns.get(routedSessionId)
      if (live !== undefined && !live.signal?.aborted) {
        runtime.turnAcceptance.get(routedSessionId)?.("permission")
      }
      return bridgePermission(runtime, request)
    },
    ...(runtime.options.formBridge === undefined
      ? {}
      : {
          onElicitation: async (request) => {
            const routedSessionId = runtime.subagentSessionToParent.get(request.sessionId)?.parentForeignSessionId ?? request.sessionId
            const hostSessionID = runtime.foreignToChild.get(routedSessionId)
            const formBridge = runtime.options.formBridge
            if (hostSessionID === undefined || formBridge === undefined) {
              return { action: "decline" }
            }
            const signal = runtime.activeForeignTurns.get(routedSessionId)?.signal
            return formBridge.ask({
              sessionID: hostSessionID,
              message: request.message,
              ...(request.requestedSchema === undefined ? {} : { requestedSchema: request.requestedSchema }),
              ...(signal === undefined ? {} : { signal }),
            })
          },
        }),
    ...(guardedFs === undefined
      ? {}
      : {
          onReadTextFile: (request) => {
            const routedSessionId = runtime.subagentSessionToParent.get(request.sessionId)?.parentForeignSessionId ?? request.sessionId
            const live = runtime.activeForeignTurns.get(routedSessionId)
            if (live !== undefined && !live.signal?.aborted) {
              runtime.turnAcceptance.get(routedSessionId)?.("fs-read")
            }
            return guardedFs.readTextFile!(request).catch(tagRpcRefusal)
          },
          onWriteTextFile: async (request) => {
            const routedSessionId = runtime.subagentSessionToParent.get(request.sessionId)?.parentForeignSessionId ?? request.sessionId
            const live = runtime.activeForeignTurns.get(routedSessionId)
            if (live !== undefined && !live.signal?.aborted) {
              runtime.turnAcceptance.get(routedSessionId)?.("fs-write")
            }
            await guardedFs.writeTextFile!(request).catch(tagRpcRefusal)
            return {}
          },
        }),
    // MH-26: the ONLY actual-serving evidence — a dialect-observed
    // agent-stopped carrying the turn's own reported model label for an
    // OWNED foreign session. A config acknowledgment or a catalog current
    // never reaches this channel; a harness whose dialect emits no
    // equivalent keeps `servingWitness` absent — honest, never fabricated.
    onObservation: (observation) => {
      if (observation.type === "copilotEvent") {
        handleCopilotSessionEvent(runtime, observation.event)
        return
      }
      if (observation.type !== "agentStopped") return
      const sessionId = observation.stop.sessionId
      const model = observation.stop.stats?.modelLabel
      if (sessionId === undefined || model === undefined || model === "") return
      if (!runtime.foreignToChild.has(sessionId)) return
      runtime.servingWitnesses.set(sessionId, { model, observedAt: new Date().toISOString() })
    },
  }
}
