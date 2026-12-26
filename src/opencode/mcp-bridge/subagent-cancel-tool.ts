import { isPlainRecord } from "../../protocol/plain-record"
import type { BridgeContinuationRead } from "../bridge/request"
import { hasCustomSameProvider, type McpToolAnnotations, type McpToolCallResult, type SubagentToolContext } from "./subagent-tool"

export const OPENCODE_SUBAGENT_CANCEL_TOOL_NAME = "opencode_subagent_cancel"

const DEFAULT_MAX_CANCEL_SESSION_IDS = 64
const MAX_CANCEL_SESSION_IDS_CEILING = 128
const ALLOWED_CANCEL_ARG_KEYS: ReadonlySet<string> = new Set(["sessionID", "sessionIDs"])

const resolveMaxCancelSessionIDs = (override?: number): number => {
  const raw = override ?? Number(process.env.HMOC_MAX_CANCEL_SESSION_IDS)
  if (Number.isSafeInteger(raw) && raw >= 1) {
    return Math.min(raw, MAX_CANCEL_SESSION_IDS_CEILING)
  }
  return DEFAULT_MAX_CANCEL_SESSION_IDS
}

export const OPENCODE_SUBAGENT_CANCEL_TOOL_DEFINITION = {
  name: OPENCODE_SUBAGENT_CANCEL_TOOL_NAME,
  description:
    "Explicitly cancel one or more running direct child OpenCode subagent sessions launched by this session. Only interrupts children that are still running; already-completed children are preserved untouched. Direct-child lineage is verified atomically before any child is interrupted.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      sessionID: {
        type: "string",
        description: "Single direct child sessionID to cancel.",
      },
      sessionIDs: {
        type: "array",
        items: { type: "string" },
        description: "One or more direct child sessionIDs to cancel in a batch (up to 64 by default).",
      },
    },
  },
  annotations: {
    title: "Cancel OpenCode Subagent",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const

export interface OpenCodeSubagentCancelToolDefinition {
  readonly name: typeof OPENCODE_SUBAGENT_CANCEL_TOOL_NAME
  readonly description: string
  readonly inputSchema: typeof OPENCODE_SUBAGENT_CANCEL_TOOL_DEFINITION.inputSchema
  readonly annotations: McpToolAnnotations
  readonly _meta?: Readonly<Record<string, unknown>>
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

export const createOpenCodeSubagentCancelHandler = (
  ctx: SubagentToolContext,
): ((
  args: unknown,
  signal: AbortSignal,
  options?: { readonly maxSessionIDs?: number },
) => Promise<McpToolCallResult>) =>
  async (args, signal, options) => {
    if (!isPlainRecord(args)) {
      return refused("Invalid opencode_subagent_cancel arguments: expected an object.")
    }
    const unknownKeys = Object.keys(args).filter((key) => !ALLOWED_CANCEL_ARG_KEYS.has(key))
    if (unknownKeys.length > 0) {
      return refused(
        `Invalid opencode_subagent_cancel arguments: unsupported parameter(s): ${unknownKeys.join(", ")}.`,
      )
    }
    if (ctx.isEnabled?.() === false) {
      return refused("Delegation refused: provider is disabled in Hivemind Steward settings.")
    }
    const bridgeMode = ctx.resolveBridge()
    if (bridgeMode !== true && bridgeMode !== "same-provider" && bridgeMode !== "same-provider-auto") {
      return refused("Delegation refused: OpenCode bridge is disabled (bridge: false).")
    }
    if (ctx.subagentPort.cancelSubagents === undefined) {
      return refused("Delegation unavailable: host bridge does not expose subagent cancellation.")
    }
    if (bridgeMode === "same-provider-auto") {
      try {
        const agents = await ctx.subagentPort.listAgents(ctx.parentSessionID)
        if (!hasCustomSameProvider(agents, ctx)) {
          return refused("Delegation refused: no same-provider custom subagents are configured (bridge: same-provider-auto).")
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return refused(`Delegation refused: unable to verify same-provider custom subagents (${detail}).`)
      }
    }

    const collected: string[] = []
    if (args.sessionID !== undefined) {
      const id = nonEmptyString(args.sessionID)
      if (id === undefined) {
        return refused("Invalid opencode_subagent_cancel arguments: 'sessionID' must be a non-empty string.")
      }
      collected.push(id)
    }
    if (args.sessionIDs !== undefined) {
      if (!Array.isArray(args.sessionIDs)) {
        return refused("Invalid opencode_subagent_cancel arguments: 'sessionIDs' must be an array of non-empty strings.")
      }
      if (args.sessionIDs.length > MAX_CANCEL_SESSION_IDS_CEILING) {
        return refused(
          `Invalid opencode_subagent_cancel arguments: 'sessionIDs' cannot exceed ${MAX_CANCEL_SESSION_IDS_CEILING} raw entries.`,
        )
      }
      for (const raw of args.sessionIDs) {
        const id = nonEmptyString(raw)
        if (id === undefined) {
          return refused("Invalid opencode_subagent_cancel arguments: every entry in 'sessionIDs' must be a non-empty string.")
        }
        collected.push(id)
      }
    }
    const sessionIDs = [...new Set(collected)]
    if (sessionIDs.length === 0) {
      return refused("Invalid opencode_subagent_cancel arguments: provide 'sessionID' or non-empty 'sessionIDs'.")
    }
    const maxCancelSessionIDs = resolveMaxCancelSessionIDs(options?.maxSessionIDs)
    if (sessionIDs.length > maxCancelSessionIDs) {
      return refused(`Invalid opencode_subagent_cancel arguments: at most ${maxCancelSessionIDs} sessionIDs per call.`)
    }

    if (signal.aborted) {
      return refused("Delegation cancel aborted before execution.")
    }
    if (ctx.readContinuation === undefined) {
      return refused("Delegation refused (continuation-identity-unreadable): no session continuation reader is wired.")
    }
    for (const id of sessionIDs) {
      if (signal.aborted) {
        return refused("Delegation cancel aborted before execution.")
      }
      let cont: BridgeContinuationRead
      try {
        cont = await ctx.readContinuation(id)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return refused(`Delegation refused (continuation-identity-unreadable): ${detail}`)
      }
      if (cont.kind === "unreadable") {
        return refused(`Delegation refused (continuation-identity-unreadable): ${cont.reason}`)
      }
      if (cont.identity.parentID !== ctx.parentSessionID) {
        return refused(
          `Delegation refused (continuation-lineage-mismatch): child session "${id}" is not a direct child of session "${ctx.parentSessionID}".`,
        )
      }
    }

    if (signal.aborted) {
      return refused("Delegation cancel aborted before execution.")
    }
    if (ctx.isEnabled?.() === false) {
      return refused("Delegation refused: provider is disabled in Hivemind Steward settings.")
    }
    const currentBridgeMode = ctx.resolveBridge()
    if (currentBridgeMode !== true && currentBridgeMode !== "same-provider" && currentBridgeMode !== "same-provider-auto") {
      return refused("Delegation refused: OpenCode bridge is disabled (bridge: false).")
    }
    if (currentBridgeMode !== bridgeMode) {
      return refused("Delegation refused: OpenCode bridge settings changed before execution.")
    }

    try {
      const result = await ctx.subagentPort.cancelSubagents(
        {
          parentSessionID: ctx.parentSessionID,
          sessionIDs,
        },
        signal,
      )
      return {
        content: [{
          type: "text",
          text: JSON.stringify(result),
        }],
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return refused(`Delegation cancel failed: ${detail}`)
    }
  }
