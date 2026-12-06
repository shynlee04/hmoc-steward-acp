import { type PermissionRequestParams, standardDialect } from "../../acp"
import { bindingText, bindingRecord } from "../../core/native-binding"
import { resolveCrossOsEnv } from "../../cross-os-platform"
import { type ForeignPermissionOp, gateFloorAction, FOREIGN_ASK_TOKEN_META } from "../foreign-permission"
import { type NativeAskResult, HostPermissionDeniedError } from "../host-permission"
import { classifyForeignPermissionAction, NATIVE_NON_SPLIT_KINDS, type NativePermissionRule, decideForeignPermission } from "../../core/permission-policy"
import type { ForeignToolFacts } from "../../wire-dialect"
import type { NativePermissionBridge } from "../provider-types"
import { journal } from "./journal"
import {
  representableActionSave,
  representableExternalSave,
  validateAndNormalizePathOperand,
} from "./permission-operands"
import {
  type NativeOutcomeDetail,
  driverCloseDetail,
  protectedAnchorDetail,
  hostDenyDetail,
  unknownAgentContextDetail,
  malformedOperandDetail,
  turnCancelledDetail,
  outageEvidence,
  journalOutage,
  unavailableDetail,
} from "./permission-outcomes"
import { activePermissionTurn, pinnedAskId, settleRequest, gateIdFor } from "./permission-requests"
import { readFreshRoleScope } from "./permissions-fs"
import type { ProviderRuntime } from "./state"
import { stat } from "node:fs/promises"
import { relative, isAbsolute, sep, dirname, join } from "node:path"

const insideBoundary = (runtime: ProviderRuntime, absolute: string): boolean => {
  const rel = relative(runtime.options.cwd, absolute)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
}

const slash = (value: string): string => value.replaceAll("\\", "/")

const externalDirectory = async (absolute: string, declared?: "directory"): Promise<string> => {
  if (declared === "directory") return absolute
  try {
    if ((await stat(absolute)).isDirectory()) return absolute
  } catch { /* A missing or unstatable operand gates on its parent. */ }
  return dirname(absolute)
}

const CTRL_CHAR_RE = /[\p{Cc}]/u
const CMD_CTRL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F]/u

export type PermissionGate = {
  readonly slug: "external_directory" | "action"
  readonly action: string
  readonly resources: readonly string[]
  readonly save?: readonly string[]
  readonly op: ForeignPermissionOp
}

export type GatePlanResult =
  | { readonly kind: "planned"; readonly gates: readonly PermissionGate[] }
  | { readonly kind: "refused"; readonly reason: "malformed-operand"; readonly detail: string }

export const planGates = async (runtime: ProviderRuntime, request: PermissionRequestParams): Promise<GatePlanResult> => {
  const env = resolveCrossOsEnv()
  const rawContent = request.toolCall?.content
  let callDiffs: unknown[] | undefined
  if (rawContent !== undefined && rawContent !== null) {
    if (!Array.isArray(rawContent)) {
      return { kind: "refused", reason: "malformed-operand", detail: "toolCall.content must be an array" }
    }
    const diffs: unknown[] = []
    for (const item of rawContent) {
      const rec = bindingRecord(item)
      if (rec === undefined) {
        return { kind: "refused", reason: "malformed-operand", detail: "malformed toolCall.content block" }
      }
      if (rec.type === "diff") diffs.push(item)
    }
    if (diffs.length > 0) callDiffs = diffs
  }
  const dialect = runtime.options.profile.dialect
  const routedSessionId = runtime.subagentSessionToParent.get(request.sessionId)?.parentForeignSessionId ?? request.sessionId
  const toolCallHint =
    typeof request.toolCall?.toolCallId === "string"
      ? runtime.toolCallHints.get(routedSessionId)?.get(request.toolCall.toolCallId)
      : undefined
  const hintedName = toolCallHint?.toolName
  const directName =
    typeof request.toolCall?.name === "string" && request.toolCall.name.trim() !== ""
      ? request.toolCall.name
      : undefined
  const foreignName = dialect.updateMeta?.({ _meta: request.toolCall?._meta })?.toolName ?? directName ?? hintedName
  const callArg = {
    ...(foreignName === undefined ? {} : { name: foreignName }),
    kind: request.toolCall?.kind,
    title: request.toolCall?.title,
    rawInput: request.toolCall?.rawInput,
    locations: request.toolCall?.locations,
    ...(callDiffs === undefined ? {} : { diffs: callDiffs }),
  }
  const parsedCall = (dialect.parseToolCall ?? standardDialect.parseToolCall)!(callArg)
  if (!parsedCall.ok) {
    return { kind: "refused", reason: "malformed-operand", detail: parsedCall.reason }
  }
  const facts: ForeignToolFacts =
    dialect.parseToolCall === undefined && dialect.toolFacts !== undefined
      ? dialect.toolFacts(callArg)
      : parsedCall.facts
  const external: string[] = []
  const externalDirs: string[] = []
  const resources: string[] = []
  const rawResources: string[] = []
  let pathOperandCount = 0
  const fileUrl = facts.url !== undefined && /^\s*file:/i.test(facts.url) ? facts.url.trim() : undefined
  const pathTargets = dialect.parseToolCall !== undefined
    ? parsedCall.paths
    : [...new Set([...(facts.path === undefined ? [] : [facts.path]), ...parsedCall.paths])]
  const operands: ReadonlyArray<{ readonly value: string | undefined; readonly directory?: "directory" }> = [
    ...pathTargets.map((value) => ({ value })),
    ...(facts.workdir === undefined ? [] : [{ value: facts.workdir, directory: "directory" as const }]),
    ...(fileUrl === undefined ? [] : [{ value: fileUrl }]),
  ]
  for (const operand of operands) {
    if (operand.value === undefined) continue
    const validated = validateAndNormalizePathOperand(operand.value, runtime.options.cwd, env)
    if (!validated.ok) return { kind: "refused", reason: "malformed-operand", detail: validated.detail }
    const absolute = validated.absolute
    if (insideBoundary(runtime, absolute)) {
      const rawRel = relative(runtime.options.cwd, absolute) || "."
      if (operand.directory === undefined) {
        pathOperandCount += 1
        rawResources.push(rawRel)
        resources.push(slash(rawRel))
      }
      continue
    }
    const extDir = await externalDirectory(absolute, operand.directory)
    externalDirs.push(extDir)
    external.push(slash(join(extDir, "*")))
    if (operand.directory === undefined) {
      pathOperandCount += 1
      rawResources.push(absolute)
      resources.push(slash(absolute))
    }
  }
  const rawKind = typeof request.toolCall?.kind === "string" && request.toolCall.kind.length > 0
    ? request.toolCall.kind.toLowerCase()
    : undefined
  const isProtectedNative = rawKind !== undefined && NATIVE_NON_SPLIT_KINDS.has(rawKind)
  const allowsMcpSplit = (rawKind === "read" && pathOperandCount === 0) || (!isProtectedNative && rawKind !== "fetch")
  const mcpServer = facts.mcpServer ?? (allowsMcpSplit ? toolCallHint?.mcpServer : undefined)
  const mcpTool = facts.mcpTool ?? (allowsMcpSplit ? toolCallHint?.mcpTool : undefined)
  const classified = classifyForeignPermissionAction({
    kind: request.toolCall?.kind,
    mcpServer,
    mcpTool,
    url: facts.url,
    pathOperandCount,
    permissionPrefix: runtime.options.profile.observation.permissionPrefix,
  })
  if (allowsMcpSplit && (mcpServer !== undefined || mcpTool !== undefined) && classified.kind !== "mcp") {
    return { kind: "refused", reason: "malformed-operand", detail: "MCP server/tool operand failed validation" }
  }
  if (!isProtectedNative) {
    if (facts.url !== undefined && fileUrl === undefined && classified.kind !== "url") {
      return { kind: "refused", reason: "malformed-operand", detail: "URL operand failed validation" }
    }
    if (rawKind === "fetch" && fileUrl === undefined && classified.kind !== "url") {
      return { kind: "refused", reason: "malformed-operand", detail: "fetch ask carries no validated URL operand" }
    }
  }
  if (facts.command !== undefined) {
    if (facts.command.trim() === "" || CMD_CTRL_CHAR_RE.test(facts.command)) {
      return { kind: "refused", reason: "malformed-operand", detail: "command operand failed validation" }
    }
    rawResources.push(facts.command)
    resources.push(facts.command)
  }
  for (const operand of [facts.pattern, facts.query]) {
    if (operand === undefined) continue
    if (operand.trim() === "" || CTRL_CHAR_RE.test(operand)) {
      return { kind: "refused", reason: "malformed-operand", detail: "search operand failed validation" }
    }
    rawResources.push(operand)
    resources.push(operand)
  }
  if (rawKind === "execute" && facts.command === undefined) {
    return { kind: "refused", reason: "malformed-operand", detail: "execute ask carries no validated command operand" }
  }
  if (
    classified.kind !== "mcp" &&
    (rawKind === "read" || rawKind === "edit" || rawKind === "write" || rawKind === "delete" || rawKind === "move") &&
    pathOperandCount === 0
  ) {
    return { kind: "refused", reason: "malformed-operand", detail: `${rawKind} ask carries no validated path operand` }
  }
  if (rawKind === "search" && facts.pattern === undefined && facts.query === undefined) {
    return { kind: "refused", reason: "malformed-operand", detail: "search ask carries no validated pattern or query operand" }
  }
  const op: ForeignPermissionOp = classified.op
  const plan: PermissionGate[] = []
  if (external.length > 0) {
    const extSave = representableExternalSave([...new Set(externalDirs)], env.platform)
    plan.push({
      slug: "external_directory",
      action: "external_directory",
      resources: [...new Set(external)],
      ...(extSave === undefined ? {} : { save: extSave }),
      op,
    })
  }
  const uniqueResources = [...new Set(resources)]
  const isFallback = classified.kind !== "mcp" && classified.kind !== "url" && uniqueResources.length === 0
  const actionResources =
    classified.kind === "mcp" || classified.kind === "url"
      ? classified.resources
      : isFallback
        ? [bindingText(request.toolCall?.title) ?? bindingText(request.toolCall?.toolCallId) ?? "foreign tool call"]
        : uniqueResources
  const rawActionResources =
    classified.kind === "mcp" || classified.kind === "url"
      ? classified.resources
      : isFallback
        ? actionResources
        : [...new Set(rawResources)]
  const actionSave = representableActionSave({
    action: classified.action,
    kind: classified.kind,
    resources: actionResources,
    rawResources: rawActionResources,
    isFallback,
    hasPatternOrQuery: facts.command !== undefined || facts.pattern !== undefined || facts.query !== undefined,
    platform: env.platform,
  })
  plan.push({
    slug: "action",
    action: classified.action,
    op,
    resources: actionResources,
    ...(actionSave === undefined ? {} : { save: actionSave }),
  })
  return { kind: "planned", gates: plan }
}

const gateFloorDecision = (runtime: ProviderRuntime, gate: PermissionGate, rules: readonly NativePermissionRule[]) =>
  decideForeignPermission({
    rules,
    floor: runtime.permissionFloor,
    action: gateFloorAction(gate.action, gate.op),
    resources: gate.resources,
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
): void => {
  const toolCall = bindingText(request.toolCall?.toolCallId) ?? ""
  const metaKey = runtime.options.profile.observation.metaKey
  const securityWarnings = (request.options ?? []).flatMap((option) => {
    const warning = option.securityWarning
    if (warning === undefined) return []
    const optionId = option.optionId ?? option.id
    return [{ ...(optionId === undefined ? {} : { optionId }), ...warning }]
  })
  const routedSessionId = runtime.subagentSessionToParent.get(request.sessionId)?.parentForeignSessionId ?? request.sessionId
  const stopIfTurnDisarmed = (): boolean => {
    if (activePermissionTurn(runtime, routedSessionId, childSessionID, turnId) !== undefined) return false
    if (runtime.pendingByRequest.has(key)) {
      const detail = runtime.closeStarted ? driverCloseDetail(runtime, toolCall) : turnCancelledDetail(runtime, toolCall)
      settleRequest(runtime, key, "reject", detail)
    }
    return true
  }
  void (async () => {
    try {
      if (stopIfTurnDisarmed()) return
      const actingAgent = runtime.actingAgents.get(childSessionID)
      if (actingAgent === undefined) {
        const detail = unknownAgentContextDetail(runtime, toolCall, childSessionID)
        journal(runtime, { event: "refuse", askId: pinnedAskId(key), toolCall, reason: detail.reason, childSession: childSessionID })
        if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", detail)
        return
      }
      const scope = await readFreshRoleScope(runtime.options.roleScope, { sessionID: childSessionID, agentID: actingAgent })
      if (stopIfTurnDisarmed()) return
      if (scope.kind === "unknown") {
        const detail = unknownAgentContextDetail(runtime, toolCall, childSessionID, actingAgent, scope.reason)
        journal(runtime, { event: "refuse", askId: pinnedAskId(key), toolCall, reason: detail.reason, agent: actingAgent, childSession: childSessionID, cause: scope.reason })
        if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", detail)
        return
      }
      const liveRules: readonly NativePermissionRule[] = scope.kind === "resolved" ? scope.rules : []
      const planned = await planGates(runtime, request)
      if (stopIfTurnDisarmed()) return
      if (planned.kind === "refused") {
        const detail = malformedOperandDetail(runtime, toolCall, planned.detail)
        journal(runtime, { event: "refuse", askId: pinnedAskId(key), toolCall, reason: detail.reason, detail: planned.detail, childSession: childSessionID })
        if (runtime.pendingByRequest.has(key)) settleRequest(runtime, key, "reject", detail)
        return
      }
      const plan = planned.gates
      let allGatesExplicitAlways = plan.length > 0
      for (const gate of plan) {
        if (stopIfTurnDisarmed()) return
        const pending = runtime.pendingByRequest.get(key)
        if (pending === undefined) return
        const gateId = gateIdFor(`${key}:${pending.identity}`, gate.slug, turnId)
        const gateReply = new Promise<{ readonly reply: "once" | "always" | "reject"; readonly source: "user" | "policy" }>((resolveReply) => {
          pending.gateWaiters.set(gateId, resolveReply)
        })
        runtime.pendingByGate.set(gateId, key)
        const token = bridge.stage?.({
          sessionID: childSessionID,
          agent: actingAgent,
          action: gate.action,
          resources: gate.resources,
          op: gate.op,
          rules: liveRules,
        })
        let result: NativeAskResult
        try {
          result = await bridge.ask({
            id: gateId,
            sessionID: childSessionID,
            agent: actingAgent,
            action: gate.action,
            resources: gate.resources,
            ...(gate.save === undefined ? {} : { save: gate.save }),
            metadata: {
              [`${runtime.options.profile.observation.metaKey}.bridge`]: "native-delegation",
              [`${runtime.options.profile.observation.metaKey}.foreignSession`]: request.sessionId,
              [`${runtime.options.profile.observation.metaKey}.toolCallId`]: toolCall,
              [`${runtime.options.profile.observation.metaKey}.title`]: request.toolCall?.title ?? "",
              [`${runtime.options.profile.observation.metaKey}.gate`]: gate.slug,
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
        if (result.kind === "decided" && result.effect === "allow") {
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
        if (verdict === "reject") {
          const detail = resolved.source !== "user" ? denyDetailFor(runtime, gate, toolCall, liveRules) : undefined
          settleRequest(runtime, key, "reject", detail)
          return
        }
        const gateExplicitAlways =
          Boolean(gate.save && gate.save.length > 0) &&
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
    }
  })()
}
