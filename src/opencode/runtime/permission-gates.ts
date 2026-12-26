import type { PermissionRequestParams } from "../../acp"
import { evaluateGranularDenyPrecedence, isEligibleForGranularDenyPersistence } from "../../core/granular-deny-store"
import { bindingText } from "../../core/native-binding"
import { classifyAmbientMcp } from "../../core/permission-mcp"
import { type ForeignPermissionOp, decideStagedScope, FOREIGN_ASK_TOKEN_META } from "../foreign-permission"
import { type NativeAskResult, HostPermissionDeniedError } from "../host-permission"
import {
  decideProtectedAnchor,
  type NativePermissionRule,
  normalizeForeignPermissionCall,
} from "../../core/permission-policy"
import type { ForeignToolCall } from "../../wire-dialect-core"
import type { NativePermissionBridge } from "../provider-types"
import { resolveVerifiedSubagentScope } from "./child-route-lifetime"
import { journal } from "./journal"
import {
  classifyBridgeCall,
  isOpencodeBridgeServerName,
  readHostMcpServersState,
  type BridgeCallToolHint,
} from "./mcp-bridge-session"
import { activePermissionTurn, settleRequest } from "./permission-asks"
import { gateIdFor, pinnedAskId, type PermissionGateSlug } from "./permission-identity"
import { representableActionSave, representableExternalSave } from "./permission-operands"
import {
  type NativeOutcomeDetail,
  driverCloseDetail,
  granularDenyDetail,
  protectedAnchorDetail,
  hostDenyDetail,
  unknownAgentContextDetail,
  malformedOperandDetail,
  turnCancelledDetail,
  outageEvidence,
  journalOutage,
  unavailableDetail,
  userCorrectedDetail,
} from "./permission-outcomes"
import type { SubagentPermissionTarget } from "./permission-router"
import { readFreshRoleScope } from "./role-scope"
import { mapGet, mapHas } from "./runtime-account-maps"
import { readToolHint, resolveHintOwnerScope } from "./session-events"
import type { ProviderRuntime } from "./state"
import { stat } from "node:fs/promises"
import { dirname, join } from "node:path"

const slash = (value: string): string => value.replaceAll("\\", "/")

const externalDirectory = async (absolute: string, declared?: "directory"): Promise<string> => {
  if (declared === "directory") return absolute
  try {
    if ((await stat(absolute)).isDirectory()) return absolute
  } catch { /* A missing or unstatable operand gates on its parent. */ }
  return dirname(absolute)
}

export type PermissionGate = {
  readonly slug: PermissionGateSlug
  readonly action: string
  readonly resources: readonly string[]
  readonly save?: readonly string[]
  readonly op: ForeignPermissionOp
  readonly forceAsk?: boolean
  readonly anchorPaths?: readonly string[]
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly mcpCall?: ForeignToolCall
  readonly mcpMetaToolName?: string
  readonly mcpToolHint?: BridgeCallToolHint
  readonly mcpMetaServer?: string
  readonly mcpMetaTool?: string
  readonly askUnsaveable?: boolean
}

export type GatePlanResult =
  | { readonly kind: "planned"; readonly gates: readonly PermissionGate[] }
  | { readonly kind: "refused"; readonly reason: "malformed-operand"; readonly detail: string }

const planGates = async (
  runtime: ProviderRuntime,
  request: PermissionRequestParams,
  liveRules: readonly NativePermissionRule[] = [],
  accountId?: string,
  scoped = accountId !== undefined,
): Promise<GatePlanResult> => {
  const env = runtime.crossOsEnv
  const dialect = runtime.options.profile.dialect
  const rawSubRoute = mapGet(runtime.subagentSessionToParent, request.sessionId, accountId, scoped)
  const subRoute = rawSubRoute !== undefined && runtime.permissionRouter.routeLifetimeOf(request.sessionId, accountId, scoped) !== undefined ? rawSubRoute : undefined
  const routedSessionId = subRoute?.parentForeignSessionId ?? request.sessionId
  const meta = dialect.updateMeta?.({ _meta: request.toolCall?._meta })
  const hintOwnerScope = typeof request.toolCall?.toolCallId === "string"
    ? resolveHintOwnerScope(runtime, {
        routedSessionId,
        subRoute,
        ...(meta?.subagentParent === undefined ? {} : { agentId: meta.subagentParent }),
        accountId,
      })
    : undefined
  const toolCallHintRaw =
    typeof request.toolCall?.toolCallId === "string" && hintOwnerScope !== undefined
      ? readToolHint(runtime, hintOwnerScope, request.toolCall.toolCallId, accountId, scoped, { includeConflicted: true })
      : undefined
  const toolCallHint = toolCallHintRaw?.conflicted === true ? undefined : toolCallHintRaw
  const directName = typeof request.toolCall?.name === "string" && request.toolCall.name.trim() !== ""
    ? request.toolCall.name.trim()
    : undefined
  const metaToolName = typeof meta?.toolName === "string" && meta.toolName.trim() !== ""
    ? meta.toolName.trim()
    : undefined
  // STD-01: preserve direct wire name separately from `_meta` toolName so conflicting
  // direct vs metadata MCP names fail closed instead of silently overriding one another.
  const foreignName = directName ?? metaToolName ?? toolCallHint?.toolName
  const rawDialectToolCall: ForeignToolCall = {
    ...(directName === undefined ? {} : { name: directName }),
    kind: request.toolCall?.kind,
    title: request.toolCall?.title,
    rawInput: request.toolCall?.rawInput,
    ...(request.toolCall?.content === undefined ? {} : { content: request.toolCall.content }),
    ...(request.toolCall?._meta === undefined ? {} : { _meta: request.toolCall._meta }),
  }
  const dialectToolCall: ForeignToolCall | undefined =
    foreignName !== undefined || request.toolCall?.rawInput !== undefined || request.toolCall?.content !== undefined || request.toolCall?._meta !== undefined
      ? {
          ...rawDialectToolCall,
          ...(directName === undefined && foreignName !== undefined ? { name: foreignName } : {}),
        }
      : undefined
  const nameHints = dialectToolCall === undefined ? undefined : dialect.toolFacts?.(dialectToolCall)
  const toolRole = (foreignName === undefined ? undefined : dialect.toolRole?.(foreignName)) ?? nameHints?.toolRole
  if (
    (toolCallHint?.mcpServer !== undefined && meta?.mcpServer !== undefined && toolCallHint.mcpServer !== meta.mcpServer) ||
    (toolCallHint?.mcpTool !== undefined && meta?.mcpTool !== undefined && toolCallHint.mcpTool !== meta.mcpTool)
  ) {
    return { kind: "refused", reason: "malformed-operand", detail: "conflicting MCP hint and metadata operands" }
  }
  const mcpServerHint = toolCallHint?.mcpServer ?? meta?.mcpServer
  const mcpToolHint = toolCallHint?.mcpTool ?? meta?.mcpTool
  const normalized = normalizeForeignPermissionCall({
    toolCallId: request.toolCall?.toolCallId,
    ...(foreignName === undefined ? {} : { name: foreignName }),
    ...(toolRole === undefined ? {} : { toolRole }),
    kind: request.toolCall?.kind,
    title: request.toolCall?.title,
    rawInput: request.toolCall?.rawInput,
    locations: request.toolCall?.locations,
    content: request.toolCall?.content,
    ...(request.toolCall?._meta === undefined ? {} : { _meta: request.toolCall._meta }),
    ...(mcpServerHint === undefined ? {} : { mcpServerHint }),
    ...(mcpToolHint === undefined ? {} : { mcpToolHint }),
    permissionPrefix: runtime.options.profile.observation.permissionPrefix,
    cwd: runtime.options.cwd,
    env,
    floor: runtime.permissionFloor,
    rules: liveRules,
    ...(dialect.permissionSpellings === undefined ? {} : { spellings: dialect.permissionSpellings }),
    extractMcpCall: dialect.extractMcpCall,
    ...(dialect.canonicalizeMcpRawInput === undefined ? {} : { canonicalizeMcpRawInput: dialect.canonicalizeMcpRawInput }),
  })
  if (normalized.kind === "refused") return { kind: "refused", reason: "malformed-operand", detail: normalized.detail }
  const external: string[] = []
  const externalDirs: string[] = []
  for (const ext of normalized.externalPaths) {
    const extDir = await externalDirectory(ext.absolute, ext.isDirectory ? "directory" : undefined)
    externalDirs.push(extDir)
    external.push(slash(join(extDir, "*")))
  }
  const plan: PermissionGate[] = []
  const externalAnchorPaths = [...new Set(normalized.externalPaths.map((ext) => ext.absolute))]
  if (normalized.kind === "ask-unsaveable") {
    if (external.length > 0) {
      plan.push({
        slug: "external_directory", action: "external_directory", resources: [...new Set(external)], op: "other", forceAsk: true, askUnsaveable: true,
        ...(externalAnchorPaths.length > 0 ? { anchorPaths: externalAnchorPaths } : {}),
      })
    }
    plan.push({
      slug: "action", action: normalized.action, op: "other", resources: normalized.resources, forceAsk: true, askUnsaveable: true,
      ...(normalized.anchorPaths === undefined ? {} : { anchorPaths: normalized.anchorPaths }),
    })
    return { kind: "planned", gates: plan }
  }
  if (external.length > 0) {
    const extSave = normalized.askUnsaveable === true ? undefined : representableExternalSave([...new Set(externalDirs)], env.platform)
    plan.push({
      slug: "external_directory", action: "external_directory", resources: [...new Set(external)],
      ...(extSave === undefined ? {} : { save: extSave }),
      ...(normalized.askUnsaveable === true ? { forceAsk: true, askUnsaveable: true } : {}),
      ...(externalAnchorPaths.length > 0 ? { anchorPaths: externalAnchorPaths } : {}),
      op: normalized.op,
    })
  }
  const actionSave = normalized.forceAsk === true || normalized.askUnsaveable === true
    ? undefined
    : representableActionSave({
        action: normalized.action, kind: normalized.classificationKind, resources: normalized.resources,
        rawResources: normalized.rawResources, isFallback: normalized.isFallback, hasPatternOrQuery: normalized.hasPatternOrQuery, platform: env.platform,
      })
  plan.push({
    slug: "action", action: normalized.action, op: normalized.op, resources: normalized.resources,
    ...(actionSave === undefined ? {} : { save: actionSave }),
    ...(normalized.forceAsk === true ? { forceAsk: true } : {}),
    ...(normalized.askUnsaveable === true ? { askUnsaveable: true } : {}),
    ...(normalized.anchorPaths === undefined ? {} : { anchorPaths: normalized.anchorPaths }),
    ...(normalized.mcpServer === undefined ? {} : { mcpServer: normalized.mcpServer }),
    ...(normalized.mcpTool === undefined ? {} : { mcpTool: normalized.mcpTool }),
    ...(normalized.mcpServer !== undefined ? { mcpCall: rawDialectToolCall } : {}),
    ...(normalized.mcpServer !== undefined && metaToolName !== undefined ? { mcpMetaToolName: metaToolName } : {}),
    ...(normalized.mcpServer !== undefined && toolCallHintRaw !== undefined ? { mcpToolHint: toolCallHintRaw } : {}),
    ...(normalized.mcpServer !== undefined && meta?.mcpServer !== undefined ? { mcpMetaServer: meta.mcpServer } : {}),
    ...(normalized.mcpServer !== undefined && meta?.mcpTool !== undefined ? { mcpMetaTool: meta.mcpTool } : {}),
  })
  return { kind: "planned", gates: plan }
}

const gateFloorDecision = (runtime: ProviderRuntime, gate: PermissionGate, rules: readonly NativePermissionRule[]) =>
  decideStagedScope({
    rules, floor: runtime.permissionFloor, action: gate.action, op: gate.op, resources: gate.resources,
    ...(gate.anchorPaths === undefined ? {} : { anchorPaths: gate.anchorPaths }),
  })

const allowReasonFor = (runtime: ProviderRuntime, gate: PermissionGate, rules: readonly NativePermissionRule[]): string => {
  const floor = gateFloorDecision(runtime, gate, rules)
  return floor.effect === "allow" ? floor.reason : "host-rule-allow"
}

const denyDetailFor = (runtime: ProviderRuntime, gate: PermissionGate, toolCall: string, rules: readonly NativePermissionRule[]): NativeOutcomeDetail =>
  gateFloorDecision(runtime, gate, rules).reason === "protected-anchor"
    ? protectedAnchorDetail(runtime, gate, toolCall)
    : hostDenyDetail(runtime, gate, toolCall)

export const runGates = (
  runtime: ProviderRuntime,
  key: string,
  bridge: NativePermissionBridge,
  request: PermissionRequestParams,
  childSessionID: string,
  turnId: string,
  subagentTarget?: SubagentPermissionTarget,
  accountScope?: { readonly accountId?: string; readonly scoped?: boolean },
): void => {
  const toolCall = bindingText(request.toolCall?.toolCallId) ?? ""
  const metaKey = runtime.options.profile.observation.metaKey
  const securityWarnings = (request.options ?? []).flatMap((option) => {
    const warning = option.securityWarning
    if (warning === undefined) return []
    const optionId = option.optionId ?? option.id
    return [{ ...(optionId === undefined ? {} : { optionId }), ...warning }]
  })
  const ownerSessionID = subagentTarget?.parentNativeSessionId ?? childSessionID
  const accountId = accountScope === undefined ? runtime.childAccountIds.get(ownerSessionID) : accountScope.accountId
  const scoped = accountScope === undefined ? runtime.childAccountIds.has(ownerSessionID) : (accountScope.scoped ?? accountScope.accountId !== undefined)
  const routedSessionId =
    subagentTarget?.parentForeignSessionId ??
    mapGet(runtime.subagentSessionToParent, request.sessionId, accountId, scoped)?.parentForeignSessionId ??
    request.sessionId
  const isTurnLive = (): boolean => {
    if (runtime.closeStarted) return false
    if (subagentTarget !== undefined) {
      return !subagentTarget.route.abortController.signal.aborted && runtime.permissionRouter.isRouteActive(subagentTarget.subagentSessionId, accountId, scoped)
    }
    return activePermissionTurn(runtime, routedSessionId, childSessionID, turnId, accountId, scoped) !== undefined
  }
  const stopIfTurnDisarmed = (): boolean => {
    if (isTurnLive()) return false
    if (runtime.pendingByRequest.has(key)) {
      const detail = runtime.closeStarted ? driverCloseDetail(runtime, toolCall) : turnCancelledDetail(runtime, toolCall)
      settleRequest(runtime, key, "reject", detail)
    }
    return true
  }
  const subagentSignal = subagentTarget?.route.abortController.signal
  const onSubagentAbort = (): void => {
    if (runtime.pendingByRequest.has(key)) {
      const detail = runtime.closeStarted ? driverCloseDetail(runtime, toolCall) : turnCancelledDetail(runtime, toolCall)
      settleRequest(runtime, key, "reject", detail)
    }
  }
  if (subagentSignal !== undefined) {
    if (subagentSignal.aborted) onSubagentAbort()
    else subagentSignal.addEventListener("abort", onSubagentAbort, { once: true })
  }
  void (async () => {
    try {
      if (stopIfTurnDisarmed()) return
      let actingAgent: string | undefined
      let scope: Awaited<ReturnType<typeof readFreshRoleScope>>
      if (subagentTarget !== undefined) {
        const verified = await resolveVerifiedSubagentScope(runtime, subagentTarget)
        if (stopIfTurnDisarmed()) return
        if (verified.kind === "unknown") {
          const detail = unknownAgentContextDetail(runtime, toolCall, childSessionID, verified.agentID, verified.reason)
          journal(runtime, {
            event: "refuse", askId: pinnedAskId(key), toolCall, reason: detail.reason,
            ...(verified.agentID === undefined ? {} : { agent: verified.agentID }),
            childSession: childSessionID, cause: verified.reason,
          })
          if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", detail)
          return
        }
        actingAgent = verified.agentID
        scope = verified.scope
      } else {
        actingAgent = runtime.actingAgents.get(childSessionID)
        if (actingAgent === undefined) {
          const detail = unknownAgentContextDetail(runtime, toolCall, childSessionID)
          journal(runtime, { event: "refuse", askId: pinnedAskId(key), toolCall, reason: detail.reason, childSession: childSessionID })
          if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", detail)
          return
        }
        scope = await readFreshRoleScope(runtime.options.roleScope, { sessionID: childSessionID, agentID: actingAgent })
        if (stopIfTurnDisarmed()) return
        if (scope.kind === "unknown") {
          const detail = unknownAgentContextDetail(runtime, toolCall, childSessionID, actingAgent, scope.reason)
          journal(runtime, { event: "refuse", askId: pinnedAskId(key), toolCall, reason: detail.reason, agent: actingAgent, childSession: childSessionID, cause: scope.reason })
          if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", detail)
          return
        }
      }
      const liveRules: readonly NativePermissionRule[] = scope.kind === "resolved" ? scope.rules : []
      const planned = await planGates(runtime, request, liveRules, accountId, scoped)
      if (stopIfTurnDisarmed()) return
      if (planned.kind === "refused") {
        const detail = malformedOperandDetail(runtime, toolCall, planned.detail)
        journal(runtime, { event: "refuse", askId: pinnedAskId(key), toolCall, reason: detail.reason, detail: planned.detail, childSession: childSessionID })
        if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", detail)
        return
      }
      const plan = planned.gates
      const isSubagentFallback = subagentTarget?.kind === "subagent-fallback"
      if (isSubagentFallback) {
        for (const gate of plan) {
          if (gateFloorDecision(runtime, gate, liveRules).effect === "deny") {
            settleRequest(runtime, key, "reject", denyDetailFor(runtime, gate, toolCall, liveRules))
            return
          }
        }
      }
      let allGatesExplicitAlways = plan.length > 0
      const activeAccountId = mapHas(runtime.sessionAccountIds, routedSessionId, accountId, scoped)
        ? mapGet(runtime.sessionAccountIds, routedSessionId, accountId, scoped)
        : (scoped ? accountId : runtime.boundAccountId)
      for (const gate of plan) {
        if (stopIfTurnDisarmed()) return
        const pending = runtime.pendingByRequest.get(key)
        if (pending === undefined) return
        if (gate.slug === "action" && gate.resources.length === 1) {
          const resource = gate.resources[0]!
          const matchedDeny = await runtime.granularDenies.match({ harnessId: runtime.options.profile.id, projectRoot: runtime.options.cwd, accountId: activeAccountId, action: gate.action, resource })
          if (stopIfTurnDisarmed()) return
          const denyEval = evaluateGranularDenyPrecedence({ rules: liveRules, action: gate.action, resource, matchedDeny, platform: runtime.crossOsEnv.platform })
          if (denyEval.kind === "granular-deny") {
            settleRequest(runtime, key, "reject", granularDenyDetail(runtime, gate.action, resource, toolCall))
            return
          }
        }
        const anchorDecision = decideProtectedAnchor({
          rules: liveRules, floor: runtime.permissionFloor,
          action: gate.slug === "external_directory" ? (gate.op === "read" ? "read" : "edit") : gate.action,
          resources: gate.resources,
          ...(gate.anchorPaths === undefined ? {} : { anchorPaths: gate.anchorPaths }),
        })
        const anchorSuppressesSave = anchorDecision?.effect === "ask" || anchorDecision?.effect === "deny"
        const anchorForcesAsk = anchorDecision?.effect === "ask"
        let ambientMcp = false
        let ambientForceAsk = false
        if (gate.slug === "action" && gate.mcpServer !== undefined) {
          const fetchedHostMcpState = await readHostMcpServersState(runtime)
          if (stopIfTurnDisarmed()) return
          const hostMcpState = runtime.cachedHostMcpState ?? fetchedHostMcpState
          const hostMcpServers = hostMcpState.kind === "known" ? hostMcpState.servers : undefined
          const bridgeClassification = classifyBridgeCall({
            runtime,
            sessionKeys: [childSessionID, subagentTarget?.parentNativeSessionId],
            call: gate.mcpCall ?? {},
            ...(gate.mcpMetaToolName === undefined ? {} : { metaToolName: gate.mcpMetaToolName }),
            ...(gate.mcpToolHint === undefined ? {} : { toolHint: gate.mcpToolHint }),
            ...(gate.mcpMetaServer === undefined ? {} : { metaMcpServer: gate.mcpMetaServer }),
            ...(gate.mcpMetaTool === undefined ? {} : { metaMcpTool: gate.mcpMetaTool }),
            hostMcpState,
            trustLowConfidenceSources: false,
          })
          const targetsBridgeServer =
            isOpencodeBridgeServerName(gate.mcpServer) ||
            (bridgeClassification.kind === "fail-closed" && bridgeClassification.targetsBridgeServer)
          if (
            bridgeClassification.kind === "fail-closed" &&
            targetsBridgeServer &&
            bridgeClassification.forceAsk
          ) {
            ambientMcp = true
            ambientForceAsk = true
          } else {
            const ownedBridges =
              bridgeClassification.kind === "parked-bridge-tool" ||
              bridgeClassification.kind === "bridge-list-tools" ||
              bridgeClassification.kind === "direct-wake-subagent"
                ? [gate.mcpServer]
                : []
            const sanitizedHostMcpServers =
              targetsBridgeServer && ownedBridges.length === 0 && hostMcpServers !== undefined
                ? hostMcpServers.filter((server) => !isOpencodeBridgeServerName(server))
                : hostMcpServers
            const effectiveHostMcpServers =
              ownedBridges.length === 0
                ? sanitizedHostMcpServers
                : [...(sanitizedHostMcpServers ?? []), ...ownedBridges]
            const ambient = classifyAmbientMcp({
              action: gate.action,
              mcpServer: gate.mcpServer,
              hostMcpServers: effectiveHostMcpServers,
              rules: liveRules,
              resources: gate.resources,
              platform: runtime.crossOsEnv.platform,
            })
            ambientMcp = ambient.ambient
            ambientForceAsk = ambient.forceAsk
          }
        }
        const fallbackDecision = isSubagentFallback ? gateFloorDecision(runtime, gate, liveRules) : undefined
        const effectiveSave = isSubagentFallback || anchorSuppressesSave ? undefined : gate.save
        const fallbackRequiresInteractive = isSubagentFallback && (gate.forceAsk === true || anchorForcesAsk || ambientForceAsk || fallbackDecision?.effect !== "allow")
        const stageForceAsk = gate.forceAsk === true || anchorForcesAsk || ambientForceAsk || fallbackRequiresInteractive
        const gateId = gateIdFor(`${key}:${pending.identity}`, gate.slug, turnId)
        const gateReply = new Promise<{ readonly reply: "once" | "always" | "reject"; readonly source: "user" | "policy" }>((resolveReply) => {
          pending.gateWaiters.set(gateId, resolveReply)
        })
        runtime.pendingByGate.set(gateId, key)
        const token = bridge.stage?.({
          sessionID: childSessionID, agent: actingAgent, action: gate.action, resources: gate.resources, op: gate.op, rules: liveRules,
          ...(gate.anchorPaths === undefined ? {} : { anchorPaths: gate.anchorPaths }),
          ...(isSubagentFallback ? { enforceStagedScope: true } : {}),
          ...(stageForceAsk ? { forceAsk: true } : {}),
        })
        const offersAllowAlways = (request.options ?? []).some((o) => o.kind === "allow_always")
        const vendorPersistenceDisclosure =
          effectiveSave !== undefined && offersAllowAlways
            ? `Selecting always may persist approval inside ${runtime.options.profile.dialect.displayName} beyond OpenCode rules`
            : undefined
        let result: NativeAskResult
        try {
          result = await bridge.ask({
            id: gateId, sessionID: childSessionID, agent: actingAgent, action: gate.action, resources: gate.resources,
            ...(effectiveSave === undefined ? {} : { save: effectiveSave }),
            metadata: {
              [`${runtime.options.profile.observation.metaKey}.bridge`]: "native-delegation",
              [`${runtime.options.profile.observation.metaKey}.foreignSession`]: request.sessionId,
              [`${runtime.options.profile.observation.metaKey}.toolCallId`]: toolCall,
              [`${runtime.options.profile.observation.metaKey}.title`]: request.toolCall?.title ?? "",
              [`${runtime.options.profile.observation.metaKey}.gate`]: gate.slug,
              ...(ambientMcp ? { "hmoc.ambientMcp": true } : {}),
              ...(vendorPersistenceDisclosure === undefined ? {} : { "hmoc.vendorPersistenceDisclosure": vendorPersistenceDisclosure }),
              ...(token === undefined ? {} : { [FOREIGN_ASK_TOKEN_META]: token }),
              ...(securityWarnings.length === 0 ? {} : { [`${metaKey}.securityWarnings`]: securityWarnings }),
            },
          })
          journal(runtime, { event: "create", askId: gateId, gate: gate.slug, action: gate.action, toolCall, kind: result.kind, ...(result.kind === "decided" ? { effect: result.effect } : {}) })
        } catch (error) {
          if (error instanceof HostPermissionDeniedError) {
            if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", denyDetailFor(runtime, gate, toolCall, liveRules))
            return
          }
          const evidence = outageEvidence(error, bridge, token, "not-provided")
          const cls = journalOutage(runtime, {
            reason: "permission-unavailable",
            askId: gateId, gate: gate.slug, toolCall,
            error, evidence,
            fallback: "the host permission endpoint was unreachable, absent, or failed",
          })
          if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", unavailableDetail(runtime, toolCall, error, evidence, cls))
          return
        } finally {
          if (token !== undefined) bridge.unstage?.(token)
        }
        if (stopIfTurnDisarmed()) return
        const rejectedPolicyAutoAllow =
          fallbackRequiresInteractive &&
          result.kind === "decided" &&
          result.effect === "allow" &&
          result.source !== "user"
        if (result.kind === "decided" && result.effect === "allow" && !rejectedPolicyAutoAllow) {
          journal(runtime, { event: "allow", askId: gateId, gate: gate.slug, toolCall, reason: allowReasonFor(runtime, gate, liveRules) })
        }
        const resolved =
          result.kind === "decided"
            ? {
                reply: result.effect === "allow"
                  ? (result.reply === "always" && result.source === "user" ? "always" as const : "once" as const)
                  : "reject" as const,
                source: result.source ?? ("policy" as const),
              }
            : await gateReply
        const verdict = resolved.reply
        runtime.pendingByGate.delete(gateId)
        pending.gateWaiters.delete(gateId)
        if (stopIfTurnDisarmed() || !runtime.pendingByRequest.has(key)) return
        if (fallbackRequiresInteractive && verdict !== "reject" && resolved.source !== "user") {
          const detail = unavailableDetail(runtime, toolCall)
          journal(runtime, {
            event: "refuse",
            askId: gateId,
            gate: gate.slug,
            toolCall,
            reason: detail.reason,
            childSession: childSessionID,
            cause: "subagent-fallback-policy-auto-allow",
          })
          settleRequest(runtime, key, "reject", detail)
          return
        }
        if (verdict === "reject") {
          if (result.kind === "decided" && (result.corrected === true || (typeof result.feedback === "string" && result.feedback.trim() !== ""))) {
            settleRequest(runtime, key, "reject", userCorrectedDetail(runtime, gate.action, gate.resources, toolCall, result.feedback))
            return
          }
          if (resolved.source === "user") {
            if (isEligibleForGranularDenyPersistence({
              policy: runtime.granularDenies.policy, slug: gate.slug, resources: gate.resources,
              ...(gate.askUnsaveable ? { askUnsaveable: true } : {}), corrected: false, declineSource: "user",
            })) {
              await runtime.granularDenies.record({
                harnessId: runtime.options.profile.id, projectRoot: runtime.options.cwd,
                accountId: activeAccountId, action: gate.action, resource: gate.resources[0]!,
              }).catch(() => {})
            }
            settleRequest(runtime, key, "reject", undefined)
            return
          }
          settleRequest(runtime, key, "reject", denyDetailFor(runtime, gate, toolCall, liveRules))
          return
        }
        const gateExplicitAlways =
          Boolean(effectiveSave && effectiveSave.length > 0) &&
          verdict === "always" &&
          resolved.source === "user"
        if (!gateExplicitAlways) allGatesExplicitAlways = false
      }
      if (stopIfTurnDisarmed()) return
      settleRequest(runtime, key, allGatesExplicitAlways ? "always" : "once")
    } catch (error) {
      const evidence = outageEvidence(error, bridge, undefined, "not-provided")
      const cls = journalOutage(runtime, {
        reason: "permission-unavailable",
        askId: pinnedAskId(key), toolCall,
        error, evidence,
        fallback: "the host permission endpoint was unreachable, absent, or failed",
      })
      if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", unavailableDetail(runtime, toolCall, error, evidence, cls))
    } finally {
      subagentSignal?.removeEventListener("abort", onSubagentAbort)
    }
  })()
}
