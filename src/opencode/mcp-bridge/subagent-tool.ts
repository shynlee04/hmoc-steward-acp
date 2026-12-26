import { isPlainRecord } from "../../protocol/plain-record"
import type { NativeForeignCoverage } from "../../core/permission-policy"
import type { BridgeContinuationRead } from "../bridge/request"
import type {
  OpenCodeSubagentAgentInfo,
  OpenCodeSubagentPort,
} from "../provider-types"
import {
  authorizeBridgeAgent,
  authorizeBridgeContinuation,
  isProviderAllowedByBridge,
  type BridgeContinuationAgentRow,
} from "../subagent-policy"

export const OPENCODE_SUBAGENT_TOOL_NAME = "opencode_subagent"

export interface McpToolAnnotations {
  readonly title: string
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

export const OPENCODE_SUBAGENT_TOOL_DEFINITION = {
  name: OPENCODE_SUBAGENT_TOOL_NAME,
  description:
    "Launch a registered OpenCode subagent (custom agent or built-in subagent) asynchronously, subject to active bridge scope and depth policy. Always returns immediately with child sessionID and status=\"running\"; OpenCode wakes this session automatically in a follow-up turn via <background-result kind=\"subagent\"> when the child finishes. Do not poll or sleep waiting for completion — continue non-overlapping work or end your turn. Pass sessionID to continue a direct child of this session (optionally switching agent or overriding model). Use opencode_subagent_cancel only when explicitly aborting a running child.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["agent", "prompt"],
    properties: {
      agent: { type: "string", description: "Target OpenCode subagent ID (with or without leading '@')." },
      prompt: { type: "string", description: "Self-contained instructions for the target agent." },
      description: { type: "string", description: "Concise label displayed in OpenCode task cards." },
      model: {
        type: "string",
        description:
          'Optional non-blank "provider/model" or "provider/model#variant" override (must comply with active bridge scope; also supported on sessionID continuation).',
      },
      background: {
        type: "boolean",
        description:
          'Deprecated compatibility flag (ignored): subagents always launch asynchronously and wake this session automatically via <background-result kind="subagent">.',
      },
      sessionID: {
        type: "string",
        description:
          "Optional existing child sessionID of this session to continue; supports replacing agent and/or overriding model.",
      },
    },
  },
  annotations: {
    title: "Launch OpenCode Subagent",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
} as const

export interface OpenCodeSubagentToolDefinition {
  readonly name: typeof OPENCODE_SUBAGENT_TOOL_NAME
  readonly description: string
  readonly inputSchema: typeof OPENCODE_SUBAGENT_TOOL_DEFINITION.inputSchema
  readonly annotations: McpToolAnnotations
  readonly _meta?: Readonly<Record<string, unknown>>
}

export interface McpToolCallResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
  readonly isError?: boolean
}

export interface SubagentToolContext {
  readonly parentSessionID: string
  readonly cwd?: string
  readonly platform?: string
  readonly harnessProviderID: string
  readonly internalAgent: string
  readonly subagentPort: OpenCodeSubagentPort
  readonly resolveBridge: () => boolean | "same-provider" | "same-provider-auto" | undefined
  readonly isEnabled?: () => boolean
  readonly readContinuation?: (sessionID: string) => Promise<BridgeContinuationRead>
  readonly checkDepthAllowed?: (sessionID: string) => Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }>
  readonly foreignCoverage?: NativeForeignCoverage
  readonly resolveForeignCoverage?: () => NativeForeignCoverage | undefined
  readonly toolMeta?: Readonly<Record<string, unknown>>
}

const refused = (reason: string): McpToolCallResult => ({
  isError: true,
  content: [{ type: "text", text: reason }],
})

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const toContinuationAgentRow = (info: OpenCodeSubagentAgentInfo): BridgeContinuationAgentRow => ({
  id: info.id,
  ...(info.mode === undefined ? {} : { mode: info.mode }),
  ...(info.hidden === undefined ? {} : { hidden: info.hidden }),
  ...(info.providerID === undefined ? {} : { providerID: info.providerID }),
  ...(info.permissions === undefined ? {} : { permissions: info.permissions }),
})

const stripLeadingAt = (value: string): string => value.replace(/^@+/, "").trim()

const modelProviderPrefix = (model: string): string | undefined => {
  const [carrier] = model.split("#")
  if (carrier === undefined) return undefined
  const slash = carrier.indexOf("/")
  if (slash <= 0 || slash === carrier.length - 1) return undefined
  const provider = carrier.slice(0, slash).trim()
  const modelId = carrier.slice(slash + 1).trim()
  return provider.length > 0 && modelId.length > 0 ? provider : undefined
}

const formatAgentModel = (agent: OpenCodeSubagentAgentInfo): string | undefined => {
  if (agent.providerID === undefined || agent.providerID.length === 0) return undefined
  const base = agent.modelID !== undefined && agent.modelID.length > 0
    ? `${agent.providerID}/${agent.modelID}`
    : agent.providerID
  return agent.variant !== undefined && agent.variant.length > 0 && agent.variant !== "default"
    ? `${base}#${agent.variant}`
    : base
}

export const hasCustomSameProvider = (
  agents: readonly OpenCodeSubagentAgentInfo[],
  ctx: Pick<SubagentToolContext, "harnessProviderID" | "internalAgent">,
): boolean => agents.some((agent) =>
  agent.id !== ctx.internalAgent &&
  agent.providerID !== undefined &&
  authorizeBridgeAgent({
    agentId: agent.id,
    target: agent,
    activeHarnessProviderID: ctx.harnessProviderID,
    activeInternalAgent: ctx.internalAgent,
    bridgeMode: "same-provider-auto",
  }).allowed,
)

export const buildOpenCodeSubagentToolDefinition = (
  agents: readonly OpenCodeSubagentAgentInfo[],
  ctx: Pick<SubagentToolContext, "harnessProviderID" | "internalAgent" | "resolveBridge" | "isEnabled">,
): OpenCodeSubagentToolDefinition | undefined => {
  if (ctx.isEnabled?.() === false) return undefined
  const bridgeMode = ctx.resolveBridge()
  if (bridgeMode !== true && bridgeMode !== "same-provider" && bridgeMode !== "same-provider-auto") {
    return undefined
  }
  if (bridgeMode === "same-provider-auto" && !hasCustomSameProvider(agents, ctx)) return undefined
  const available = agents
    .filter((agent) =>
      authorizeBridgeAgent({
        agentId: agent.id,
        target: agent,
        activeHarnessProviderID: ctx.harnessProviderID,
        activeInternalAgent: ctx.internalAgent,
        bridgeMode,
      }).allowed,
    )
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
  if (available.length === 0) {
    return OPENCODE_SUBAGENT_TOOL_DEFINITION
  }
  const lines = available.map((agent) => {
    const model = formatAgentModel(agent)
    const modelSuffix = model === undefined ? "" : ` [${model}]`
    const desc = agent.description !== undefined && agent.description.trim().length > 0
      ? agent.description.trim()
      : "Registered OpenCode subagent."
    return `- @${agent.id}${modelSuffix}: ${desc}`
  })
  return {
    name: OPENCODE_SUBAGENT_TOOL_DEFINITION.name,
    description: [
      OPENCODE_SUBAGENT_TOOL_DEFINITION.description,
      "",
      "Available subagents:",
      ...lines,
    ].join("\n"),
    inputSchema: OPENCODE_SUBAGENT_TOOL_DEFINITION.inputSchema,
    annotations: OPENCODE_SUBAGENT_TOOL_DEFINITION.annotations,
  }
}

export const createOpenCodeSubagentHandler = (
  ctx: SubagentToolContext,
): ((args: unknown, signal: AbortSignal) => Promise<McpToolCallResult>) =>
  async (args, signal) => {
    if (!isPlainRecord(args)) {
      return refused("Invalid opencode_subagent arguments: expected an object.")
    }
    const rawAgent = nonEmptyString(args.agent)
    const prompt = nonEmptyString(args.prompt)
    if (rawAgent === undefined || prompt === undefined) {
      return refused("Invalid opencode_subagent arguments: require non-empty string 'agent' and 'prompt'.")
    }
    const agent = stripLeadingAt(rawAgent)
    if (agent.length === 0) {
      return refused("Invalid opencode_subagent arguments: 'agent' must name a target agent.")
    }
    const description = nonEmptyString(args.description) ?? `Subagent @${agent}`
    if (args.model !== undefined && typeof args.model !== "string") {
      return refused("Invalid opencode_subagent arguments: 'model' must be a string when provided.")
    }
    const model = args.model === undefined ? undefined : nonEmptyString(args.model)
    if (args.model !== undefined && model === undefined) {
      return refused("Invalid opencode_subagent arguments: 'model' cannot be blank.")
    }
    const requestedProvider = model === undefined ? undefined : modelProviderPrefix(model)
    if (model !== undefined && requestedProvider === undefined) {
      return refused(
        `Invalid opencode_subagent arguments: 'model' ("${model}") must use "provider/model" or "provider/model#variant" format.`,
      )
    }
    if (args.background !== undefined && typeof args.background !== "boolean") {
      return refused("Invalid opencode_subagent arguments: 'background' must be a boolean when provided.")
    }
    if (args.sessionID !== undefined && typeof args.sessionID !== "string") {
      return refused("Invalid opencode_subagent arguments: 'sessionID' must be a string when provided.")
    }
    const sessionID = args.sessionID === undefined ? undefined : nonEmptyString(args.sessionID)
    if (args.sessionID !== undefined && sessionID === undefined) {
      return refused("Invalid opencode_subagent arguments: 'sessionID' cannot be blank.")
    }

    if (ctx.isEnabled?.() === false) {
      return refused("Delegation refused: provider is disabled in Hivemind Steward settings.")
    }
    const bridgeMode = ctx.resolveBridge()
    if (bridgeMode !== true && bridgeMode !== "same-provider" && bridgeMode !== "same-provider-auto") {
      return refused("Delegation refused: OpenCode bridge is disabled (bridge: false).")
    }

    if (ctx.checkDepthAllowed !== undefined) {
      const depthVerdict = await ctx.checkDepthAllowed(ctx.parentSessionID)
      if (!depthVerdict.allowed) {
        return refused(`Delegation refused: ${depthVerdict.reason}`)
      }
    }

    if (
      requestedProvider !== undefined &&
      !isProviderAllowedByBridge({
        targetProviderID: requestedProvider,
        activeHarnessProviderID: ctx.harnessProviderID,
        bridgeMode,
      })
    ) {
      return refused(
        `Delegation refused (cross-harness): model "${model}" belongs to foreign harness "${requestedProvider}", denied under bridge="${String(bridgeMode)}" (allowed: "${ctx.harnessProviderID}" and OpenCode native providers).`,
      )
    }

    let agents: readonly OpenCodeSubagentAgentInfo[]
    try {
      agents = await ctx.subagentPort.listAgents(ctx.parentSessionID)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return refused(`Delegation failed: unable to list OpenCode agents (${detail})`)
    }
    if (bridgeMode === "same-provider-auto" && !hasCustomSameProvider(agents, ctx)) {
      return refused("Delegation refused: bridge=\"same-provider-auto\" requires a custom eligible OpenCode subagent.")
    }
    const target = agents.find((row) => row.id === agent)
    const agentAuth = authorizeBridgeAgent({
      agentId: agent,
      target,
      activeHarnessProviderID: ctx.harnessProviderID,
      activeInternalAgent: ctx.internalAgent,
      bridgeMode,
    })
    if (!agentAuth.allowed) {
      return refused(agentAuth.reason)
    }

    if (sessionID !== undefined) {
      if (ctx.readContinuation === undefined) {
        return refused("Delegation refused (continuation-identity-unreadable): no session continuation reader is wired.")
      }
      let cont: BridgeContinuationRead
      try {
        cont = await ctx.readContinuation(sessionID)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return refused(`Delegation refused (continuation-identity-unreadable): ${detail}`)
      }
      if (cont.kind === "unreadable") {
        return refused(`Delegation refused (continuation-identity-unreadable): ${cont.reason}`)
      }
      const continuationAgents = agents.map(toContinuationAgentRow)
      const targetContinuationAgent = continuationAgents.find((row) => row.id === agent)
      const effectiveTargetProvider = requestedProvider ?? target?.providerID ?? cont.identity.model?.providerID
      const scopedResolveCoverage =
        effectiveTargetProvider === ctx.harnessProviderID ? ctx.resolveForeignCoverage : undefined
      const scopedForeignCoverage =
        effectiveTargetProvider === ctx.harnessProviderID && scopedResolveCoverage === undefined
          ? ctx.foreignCoverage
          : undefined
      const contVerdict = authorizeBridgeContinuation({
        parentSessionID: ctx.parentSessionID,
        cwd: ctx.cwd,
        platform: ctx.platform,
        targetAgentID: agent,
        ...(targetContinuationAgent === undefined ? {} : { targetAgent: targetContinuationAgent }),
        ...(effectiveTargetProvider === undefined ? {} : { targetProvider: effectiveTargetProvider }),
        hasModelOverride: model !== undefined,
        enforceExactAgentProvider: false,
        continuation: cont,
        agents: continuationAgents,
        activeHarnessProviderID: ctx.harnessProviderID,
        activeInternalAgent: ctx.internalAgent,
        bridgeMode,
        ...(scopedForeignCoverage === undefined ? {} : { foreignCoverage: scopedForeignCoverage }),
        ...(scopedResolveCoverage === undefined ? {} : { resolveForeignCoverage: scopedResolveCoverage }),
        ...(agents.some((row) => row.permissions !== undefined) ? { requireRolePermissions: true } : {}),
      })
      if (!contVerdict.allowed) {
        if (contVerdict.reason === "continuation-lineage-mismatch") {
          return refused(
            `Delegation refused (continuation-lineage-mismatch): child session "${sessionID}" is not a direct child of session "${ctx.parentSessionID}".`,
          )
        }
        if (contVerdict.reason === "continuation-provider-mismatch") {
          return refused(
            contVerdict.provider === undefined
              ? `Delegation refused (continuation-provider-mismatch): child session "${sessionID}" has no provable provider, denied under bridge="${bridgeMode}" (allowed: "${ctx.harnessProviderID}" and OpenCode native providers).`
              : `Delegation refused (continuation-provider-mismatch): child session "${sessionID}" runs on foreign harness "${contVerdict.provider}", denied under bridge="${bridgeMode}" (allowed: "${ctx.harnessProviderID}" and OpenCode native providers).`,
          )
        }
        return refused(
          `Delegation refused (${contVerdict.reason}): ${contVerdict.detail ?? `child session "${sessionID}" cannot continue as "@${agent}".`}`,
        )
      }
    }

    if (signal.aborted) {
      return refused("Delegation aborted before execution.")
    }
    if (ctx.isEnabled?.() === false || ctx.resolveBridge() !== bridgeMode) {
      return refused("Delegation refused: OpenCode bridge settings changed before execution.")
    }

    try {
      const callInput = {
        parentSessionID: ctx.parentSessionID,
        agent,
        description,
        prompt,
        ...(model === undefined ? {} : { model }),
        background: true,
        ...(sessionID === undefined ? {} : { sessionID }),
      }
      const result = await ctx.subagentPort.executeSubagent(callInput, signal)
      return {
        ...(result.status === "error" ? { isError: true } : {}),
        content: [{
          type: "text",
          text: JSON.stringify({
            ...(result.sessionID === undefined ? {} : { sessionID: result.sessionID }),
            status: result.status,
            ...(result.activity === undefined ? {} : { activity: result.activity }),
            output: result.output,
          }),
        }],
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return refused(`Delegation failed: ${detail}`)
    }
  }
