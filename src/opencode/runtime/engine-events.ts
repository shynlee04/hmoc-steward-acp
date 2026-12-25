import { randomUUID } from "node:crypto"
import type { AcpToolOwnerResolution, SessionUpdate } from "../../acp-types"
import { standardDialect } from "../../wire-dialect-core"
import { FOREIGN_ASK_TOKEN_META } from "../foreign-permission"
import { createNativeFsMediator, defaultFsIo, type NativeLiveTurn } from "../native-fs"
import { decideProtectedAnchor, foreignEffectVerdict, type NativePermissionRule } from "../../core/permission-policy"
import { createToolBridge, guardHarnessHost, HostCallbackRefused } from "../../core/tool-bridge"
import { bundleFor } from "../../harnesses/registry"
import { translateV1SessionUpdate } from "../../protocol/v1-translator"
import type { NativeDelegationEvents } from "../provider-types"
import { ownerScopeForRoot, ownerScopeKey } from "../tool-owner"
import { recordCatalogObservation } from "./catalog-evidence"
import { adoptWriteResponse, learnCatalogUpdate, learnConfigUpdate } from "./catalog-state"
import { resolveChildRouteLiveTurn, resolveVerifiedChildEffectRules } from "./child-route-lifetime"
import {
  claimSubagentDelta,
  clearChildLaunch,
  deleteToolHint,
  handleSessionFacts,
  readToolHint,
  recordChildLaunch,
  resolveHintOwnerScope,
} from "./session-events"
import { releaseHostCard } from "./permission-outcomes"
import { bridgePermission } from "./permission-requests"
import { resolveFsLiveTurn, fsAssertFor } from "./permissions-fs"
import { accountKeyOf, mapGet, mapHas, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

const tagRpcRefusal = (error: unknown): never => {
  if (error instanceof HostCallbackRefused) throw Object.assign(error, { code: -32000 })
  throw error
}

const childFsRefusal = (sessionId: string): Error =>
  Object.assign(
    new Error(`native fs mediation refused: foreign session "${sessionId}" has no active bound native turn`),
    { code: -32602 },
  )

const subagentRouteOwner = (
  runtime: ProviderRuntime,
  routedSessionId: string,
  subRoute: { readonly parentForeignSessionId: string; readonly agentId: string; readonly launchId?: string } | undefined,
  explicitParent: string | undefined,
  accountId: string | undefined,
): AcpToolOwnerResolution => {
  const scope = resolveHintOwnerScope(runtime, {
    routedSessionId,
    subRoute,
    ...(explicitParent === undefined ? {} : { agentId: explicitParent }),
    accountId,
  })
  return scope === undefined
    ? { kind: "ambiguous", reason: "unresolvable-subagent-owner" }
    : { kind: "owner", ownerKey: ownerScopeKey(scope) }
}

export const buildEngineEvents = (
  runtime: ProviderRuntime,
  ...scope: readonly [accountId: string | undefined] | readonly []
): NativeDelegationEvents => {
  const scoped = scope.length > 0
  const accountId = scope[0]
  const poolAccountKey = scoped ? accountKeyOf(accountId) : undefined
  const sessionEventAdapter = runtime.options.sessionEventAdapter ?? bundleFor(runtime.options.profile.id)?.sessionEventAdapter
  const workspaceOpt = runtime.options.workspaceGuard === undefined ? {} : { workspaceGuard: runtime.options.workspaceGuard }
  const guardIo = runtime.options.workspaceGuard?.io
  const fsIoOpt = guardIo === undefined ? {} : { io: { ...defaultFsIo, ...guardIo } }
  const readFs = runtime.fsCapable
    ? createNativeFsMediator({
        resolveLiveTurn: (id) => resolveFsLiveTurn(runtime, id, accountId, scoped),
        assertPermission: fsAssertFor(runtime, "read", accountId, scoped),
        ...workspaceOpt,
        ...fsIoOpt,
      })
    : undefined
  const writeFs = runtime.fsCapable
    ? createNativeFsMediator({
        resolveLiveTurn: (id) => resolveFsLiveTurn(runtime, id, accountId, scoped),
        assertPermission: fsAssertFor(runtime, "write", accountId, scoped),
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
            const live = resolveFsLiveTurn(runtime, sessionId, accountId, scoped)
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
    resolveToolOwner: (input) => {
      const subRoute = mapGet(runtime.subagentSessionToParent, input.sessionId, accountId, scoped)
      if (subRoute !== undefined && runtime.permissionRouter.childRouteFor(input.sessionId, accountId, scoped) === undefined) {
        return { kind: "ambiguous", reason: "disconnected-subagent-route" }
      }
      const meta = runtime.options.profile.dialect.updateMeta?.({ _meta: input.meta })
      const explicitParent = input.subagentParent ?? meta?.subagentParent
      const namedId = input.subagentSessionId !== undefined && input.subagentSessionId !== input.sessionId ? input.subagentSessionId : undefined
      const namedChild = namedId === undefined ? undefined : mapGet(runtime.subagentSessionToParent, namedId, accountId, scoped)
      if (namedId !== undefined && (namedChild === undefined || namedChild.parentForeignSessionId !== input.sessionId)) {
        return { kind: "ambiguous", reason: "unowned-subagent-session" }
      }
      if (subRoute !== undefined) {
        if (explicitParent !== undefined && explicitParent !== subRoute.agentId) {
          return { kind: "ambiguous", reason: "conflicting-subagent-owner" }
        }
        return subagentRouteOwner(runtime, subRoute.parentForeignSessionId, subRoute, explicitParent, accountId)
      }
      if (namedChild !== undefined) {
        if (explicitParent !== undefined && explicitParent !== namedChild.agentId) {
          return { kind: "ambiguous", reason: "conflicting-subagent-owner" }
        }
        return subagentRouteOwner(runtime, input.sessionId, namedChild, explicitParent, accountId)
      }
      if (explicitParent !== undefined) {
        if (!mapHas(runtime.foreignToChild, input.sessionId, accountId, scoped)) {
          return { kind: "ambiguous", reason: "unbound-parent-session" }
        }
        const scope = resolveHintOwnerScope(runtime, {
          routedSessionId: input.sessionId,
          subRoute: undefined,
          agentId: explicitParent,
          accountId,
        })
        return scope === undefined
          ? { kind: "ambiguous", reason: "unknown-or-ambiguous-child-launch" }
          : { kind: "owner", ownerKey: ownerScopeKey(scope) }
      }
      if (!mapHas(runtime.foreignToChild, input.sessionId, accountId, scoped)) {
        return { kind: "unattributed" }
      }
      return { kind: "owner", ownerKey: ownerScopeKey(ownerScopeForRoot(accountKeyOf(accountId), input.sessionId)) }
    },
    // The pre-action enforcement surface a covered channel calls. An
    // unarmed foreign session denies — a covered channel must never
    // silently permit work the scope gate never admitted.
    onForeignEffect: async (input) => {
      const subRoute = mapGet(runtime.subagentSessionToParent, input.sessionId, accountId, scoped)
      let rules: readonly NativePermissionRule[] | undefined
      let live: NativeLiveTurn | undefined
      if (subRoute !== undefined) {
        rules = await resolveVerifiedChildEffectRules(runtime, input.sessionId, accountId, scoped)
        if (rules === undefined) {
          return { kind: "deny", reason: `foreign session ${input.sessionId} carries no admitted scope` }
        }
        live = runtime.permissionRouter.resolveChildFsTurnByForeign(input.sessionId, accountId, scoped)
      } else {
        rules = mapGet(runtime.enforcedScopes, input.sessionId, accountId, scoped)
        live = mapGet(runtime.activeForeignTurns, input.sessionId, accountId, scoped)
      }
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
      if (runtime.closeStarted || bridge === undefined || live === undefined || live.signal?.aborted) {
        return { kind: "deny", reason: `${verdict.reason} — no active host permission bridge/turn available` }
      }
      if (subRoute !== undefined && resolveChildRouteLiveTurn(runtime, input.sessionId, accountId, scoped) === undefined) {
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
    onConfigResponse: (sessionId, options, response) => {
      if (!mapHas(runtime.sessionCatalogs, sessionId, accountId, scoped)) return
      adoptWriteResponse(runtime, sessionId, options, accountId, scoped, response)
      recordCatalogObservation(
        runtime, "session/set_config_option",
        runtime.enginePool.slotForForeign(sessionId, poolAccountKey)?.session ?? runtime.session,
        sessionId, mapGet(runtime.foreignToChild, sessionId, accountId, scoped),
        { configOptions: options }, new Date().toISOString(), accountId, scoped,
      )
    },
    onUpdate: (sessionId, update, meta) => {
      const subRoute = mapGet(runtime.subagentSessionToParent, sessionId, accountId, scoped)
      if (subRoute !== undefined && runtime.permissionRouter.childRouteFor(sessionId, accountId, scoped) === undefined) return
      const routedSessionId = subRoute?.parentForeignSessionId ?? sessionId
      const baseMeta = subRoute !== undefined && meta.subagentParent === undefined ? { ...meta, subagentParent: subRoute.agentId } : meta
      if (subRoute === undefined) {
        if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
          mapSet(runtime.foreignCommands, sessionId, update.availableCommands, accountId, scoped)
        } else if (update.sessionUpdate === "compaction_summary_chunk") {
          if (baseMeta.subagentParent === undefined) {
            mapGet(runtime.compactionWaiters, sessionId, accountId, scoped)?.onSummaryChunk(update)
          }
        } else if (update.sessionUpdate === "compaction_update") {
          if (baseMeta.subagentParent === undefined) {
            mapGet(runtime.compactionWaiters, sessionId, accountId, scoped)?.onCompactionUpdate(update)
          }
        } else if (update.sessionUpdate === "usage_update") {
          mapGet(runtime.compactionWaiters, sessionId, accountId, scoped)?.onUsageUpdate(update, baseMeta)
        } else if (update.sessionUpdate === "agent_message_chunk") {
          mapGet(runtime.compactionWaiters, sessionId, accountId, scoped)?.onMessageChunk?.(update, baseMeta)
        } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          mapGet(runtime.compactionWaiters, sessionId, accountId, scoped)?.onToolUpdate?.(update, baseMeta)
        }
      }
      if (
        subRoute === undefined &&
        !mapHas(runtime.foreignToChild, routedSessionId, accountId, scoped) &&
        !mapHas(runtime.sinks, routedSessionId, accountId, scoped)
      ) {
        if (mapHas(runtime.sessionCatalogs, sessionId, accountId, scoped)) {
          learnCatalogUpdate(runtime, sessionId, update, accountId, scoped)
        }
        return
      }
      let bridge = mapGet(runtime.toolBridges, sessionId, accountId, scoped)
      if (bridge === undefined) {
        bridge = createToolBridge()
        mapSet(runtime.toolBridges, sessionId, bridge, accountId, scoped)
      }
      let effectiveMeta = baseMeta
      let effectiveUpdate: SessionUpdate = update
      if (effectiveMeta.subagentIdConflict !== true && effectiveMeta.subagentStarted?.agentId !== undefined) {
        const launchToolCallId =
          effectiveMeta.subagentToolCallId ??
          (typeof effectiveUpdate.toolCallId === "string" ? effectiveUpdate.toolCallId : undefined)
        recordChildLaunch(runtime, routedSessionId, effectiveMeta.subagentStarted.agentId, launchToolCallId, accountId)
      }
      if (
        effectiveMeta.subagentParent !== undefined &&
        (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") &&
        typeof update.content?.text === "string" &&
        update.content.text !== ""
      ) {
        const channel = update.sessionUpdate === "agent_thought_chunk" ? "reasoning" : "text"
        const claimed = claimSubagentDelta(
          runtime,
          routedSessionId,
          effectiveMeta.subagentParent,
          channel,
          "acp",
          update.content.text,
          accountId,
          scoped,
        )
        if (claimed === "") return
        if (claimed !== update.content.text) {
          effectiveUpdate = { ...update, content: { ...update.content, text: claimed } }
        }
      }
      const isToolEvent = update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
      const hintOwnerScope = isToolEvent && typeof update.toolCallId === "string"
        ? resolveHintOwnerScope(runtime, {
            routedSessionId,
            subRoute,
            ...(effectiveMeta.subagentParent === undefined ? {} : { agentId: effectiveMeta.subagentParent }),
            accountId,
          })
        : undefined
      if (isToolEvent && typeof update.toolCallId === "string") {
        const hint =
          hintOwnerScope === undefined
            ? undefined
            : readToolHint(runtime, hintOwnerScope, update.toolCallId, accountId, scoped)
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
      const eventSession = runtime.enginePool.slotForForeign(sessionId, poolAccountKey)?.session ?? runtime.session
      const identifiedPlan = effectiveUpdate.sessionUpdate === "plan_update" || effectiveUpdate.sessionUpdate === "plan_removed"
      const planNegotiated = eventSession?.capabilities?.clientCapabilities?.plan === true
      const translated = identifiedPlan && !planNegotiated ? undefined : translateV1SessionUpdate(effectiveUpdate)
      const projection = translated?.kind === "translated" ? bridge.observe(translated.update) : undefined
      if (subRoute === undefined) {
        if (effectiveUpdate.sessionUpdate === "config_option_update") {
          learnConfigUpdate(runtime, sessionId, effectiveUpdate.configOptions, accountId, scoped)
          recordCatalogObservation(
            runtime,
            "config_option_update",
            eventSession,
            sessionId,
            mapGet(runtime.foreignToChild, sessionId, accountId, scoped),
            effectiveUpdate,
            new Date().toISOString(),
            accountId,
            scoped,
          )
        } else if (effectiveUpdate.sessionUpdate === "current_mode_update") {
          learnCatalogUpdate(runtime, sessionId, effectiveUpdate, accountId, scoped)
        }
      }
      const sink = mapGet(runtime.sinks, routedSessionId, accountId, scoped)
      if (sink !== undefined) sink(effectiveUpdate, effectiveMeta, projection)
      else mapGet(runtime.subagentsByForeign, routedSessionId, accountId, scoped)?.idleUpdate(effectiveUpdate, effectiveMeta)
      if (effectiveMeta.subagentCompleted?.agentId !== undefined) {
        clearChildLaunch(runtime, routedSessionId, effectiveMeta.subagentCompleted.agentId, accountId, scoped)
      }
      if (
        isToolEvent &&
        typeof update.toolCallId === "string" &&
        hintOwnerScope !== undefined &&
        (update.status === "completed" || update.status === "failed" || update.status === "cancelled")
      ) {
        deleteToolHint(runtime, hintOwnerScope, update.toolCallId, accountId, scoped)
      }
    },
    onPermission: (request) => {
      const routedSessionId =
        mapGet(runtime.subagentSessionToParent, request.sessionId, accountId, scoped)?.parentForeignSessionId ??
        request.sessionId
      const live = mapGet(runtime.activeForeignTurns, routedSessionId, accountId, scoped)
      if (live !== undefined && !live.signal?.aborted) {
        mapGet(runtime.turnAcceptance, routedSessionId, accountId, scoped)?.("permission")
      }
      return bridgePermission(runtime, request, accountId, scoped)
    },
    ...(runtime.options.formBridge === undefined
      ? {}
      : {
          onElicitation: async (request) => {
            const subRoute = mapGet(runtime.subagentSessionToParent, request.sessionId, accountId, scoped)
            const resolved = subRoute === undefined ? undefined : resolveChildRouteLiveTurn(runtime, request.sessionId, accountId, scoped)
            if (subRoute !== undefined && resolved === undefined) return { action: "decline" }
            const hostSessionID = resolved?.route.childSessionID ?? (subRoute === undefined ? mapGet(runtime.foreignToChild, request.sessionId, accountId, scoped) : undefined)
            const signal = resolved?.liveTurn.signal ?? (subRoute === undefined ? mapGet(runtime.activeForeignTurns, request.sessionId, accountId, scoped)?.signal : undefined)
            const formBridge = runtime.options.formBridge
            if (hostSessionID === undefined || formBridge === undefined) return { action: "decline" }
            if (subRoute !== undefined && resolveChildRouteLiveTurn(runtime, request.sessionId, accountId, scoped) === undefined) {
              return { action: "decline" }
            }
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
            const subRoute = mapGet(runtime.subagentSessionToParent, request.sessionId, accountId, scoped)
            if (subRoute !== undefined && resolveChildRouteLiveTurn(runtime, request.sessionId, accountId, scoped) === undefined) {
              return Promise.reject(childFsRefusal(request.sessionId))
            }
            const routedSessionId = subRoute?.parentForeignSessionId ?? request.sessionId
            const live = mapGet(runtime.activeForeignTurns, routedSessionId, accountId, scoped)
            if (live !== undefined && !live.signal?.aborted) {
              mapGet(runtime.turnAcceptance, routedSessionId, accountId, scoped)?.("fs-read")
            }
            return guardedFs.readTextFile!(request).catch(tagRpcRefusal)
          },
          onWriteTextFile: async (request) => {
            const subRoute = mapGet(runtime.subagentSessionToParent, request.sessionId, accountId, scoped)
            if (subRoute !== undefined && resolveChildRouteLiveTurn(runtime, request.sessionId, accountId, scoped) === undefined) {
              throw childFsRefusal(request.sessionId)
            }
            const routedSessionId = subRoute?.parentForeignSessionId ?? request.sessionId
            const live = mapGet(runtime.activeForeignTurns, routedSessionId, accountId, scoped)
            if (live !== undefined && !live.signal?.aborted) {
              mapGet(runtime.turnAcceptance, routedSessionId, accountId, scoped)?.("fs-write")
            }
            await guardedFs.writeTextFile!(request).catch(tagRpcRefusal)
            return {}
          },
        }),
    onNotification: (method, params) => {
      if (sessionEventAdapter === undefined) return
      const facts = sessionEventAdapter(method, params)
      if (facts.length === 0) return
      handleSessionFacts(runtime, facts, accountId, scoped)
    },
    onObservation: (observation) => {
      if (observation.type !== "agentStopped") return
      const sessionId = observation.stop.sessionId
      const model = observation.stop.stats?.modelLabel
      if (sessionId === undefined || model === undefined || model === "") return
      if (!mapHas(runtime.foreignToChild, sessionId, accountId, scoped)) return
      mapSet(runtime.servingWitnesses, sessionId, { model, observedAt: new Date().toISOString() }, accountId, scoped)
    },
  }
}
