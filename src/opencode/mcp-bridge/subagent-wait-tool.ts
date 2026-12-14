import { isPlainRecord } from "../../protocol/plain-record"
import type { BridgeContinuationRead } from "../bridge/request"
import type { OpenCodeSubagentWaitOptions } from "../provider-types"
import type { McpToolCallResult, SubagentToolContext } from "./subagent-tool"

export const OPENCODE_SUBAGENT_WAIT_TOOL_NAME = "opencode_subagent_wait"

const DEFAULT_MCP_WAIT_SLICE_MS = 45_000
const MAX_MCP_WAIT_CEILING_MS = 120_000
const MAX_WAIT_SESSION_IDS = 32

export const resolveTransportWaitSliceMs = (options?: {
  readonly profileWaitSliceMs?: number
  readonly overrideMs?: number
}): number => options?.overrideMs ?? options?.profileWaitSliceMs ?? DEFAULT_MCP_WAIT_SLICE_MS

export const resolveWaitCeilingMs = (options: {
  readonly profileWaitSliceMs?: number
  readonly profileWaitCeilingMs?: number
  readonly hasProgressToken: boolean
}): number => {
  if (options.profileWaitCeilingMs !== undefined) return options.profileWaitCeilingMs
  if (options.hasProgressToken) return MAX_MCP_WAIT_CEILING_MS
  return options.profileWaitSliceMs ?? DEFAULT_MCP_WAIT_SLICE_MS
}

export const OPENCODE_SUBAGENT_WAIT_TOOL_DEFINITION = {
  name: OPENCODE_SUBAGENT_WAIT_TOOL_NAME,
  description:
    "Wait for, check live activity of, or explicitly cancel one or more direct child OpenCode subagent sessions launched by this session. Never kills or interrupts active children when a wait slice elapses — returns live phase, activeTools, stepCount, elapsedSeconds, and lastActivitySecondsAgo while running, or final output once settled. Pass waitSeconds=0 for an instant non-blocking status check, or cancel=true to explicitly stop a child.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      sessionID: {
        type: "string",
        description: "Single direct child sessionID to wait for, inspect, or cancel.",
      },
      sessionIDs: {
        type: "array",
        items: { type: "string" },
        description: "One or more direct child sessionIDs to wait for or inspect in parallel.",
      },
      mode: {
        type: "string",
        enum: ["any", "all"],
        description: "When waiting on multiple sessionIDs: 'any' (default) returns as soon as any child settles; 'all' waits for all within the current transport slice.",
      },
      waitSeconds: {
        type: "number",
        description: "Optional wait slice in seconds (0 for instant status snapshot; clamped safely below MCP client RPC timeouts so active children are never interrupted).",
      },
      cancel: {
        type: "boolean",
        description: "Explicitly interrupt the named direct child session(s) (defaults to false).",
      },
    },
  },
} as const

export type OpenCodeSubagentWaitToolDefinition = typeof OPENCODE_SUBAGENT_WAIT_TOOL_DEFINITION

const refused = (reason: string): McpToolCallResult => ({
  isError: true,
  content: [{ type: "text", text: reason }],
})

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export const createOpenCodeSubagentWaitHandler = (
  ctx: SubagentToolContext,
): ((
  args: unknown,
  signal: AbortSignal,
  waitOptions?: OpenCodeSubagentWaitOptions & { readonly defaultWaitMs?: number; readonly maxWaitMs?: number },
) => Promise<McpToolCallResult>) =>
  async (args, signal, waitOptions) => {
    if (!isPlainRecord(args)) {
      return refused("Invalid opencode_subagent_wait arguments: expected an object.")
    }
    if (ctx.isEnabled?.() === false) {
      return refused("Delegation refused: provider is disabled in Hivemind Steward settings.")
    }
    const bridgeMode = ctx.resolveBridge()
    if (bridgeMode !== true && bridgeMode !== "same-provider" && bridgeMode !== "same-provider-auto") {
      return refused("Delegation refused: OpenCode bridge is disabled (bridge: false).")
    }
    if (ctx.subagentPort.waitSubagents === undefined) {
      return refused("Delegation unavailable: host bridge does not expose subagent wait/status inspection.")
    }

    const collected: string[] = []
    if (args.sessionID !== undefined) {
      const id = nonEmptyString(args.sessionID)
      if (id === undefined) {
        return refused("Invalid opencode_subagent_wait arguments: 'sessionID' must be a non-empty string.")
      }
      collected.push(id)
    }
    if (args.sessionIDs !== undefined) {
      if (!Array.isArray(args.sessionIDs)) {
        return refused("Invalid opencode_subagent_wait arguments: 'sessionIDs' must be an array of non-empty strings.")
      }
      for (const raw of args.sessionIDs) {
        const id = nonEmptyString(raw)
        if (id === undefined) {
          return refused("Invalid opencode_subagent_wait arguments: every entry in 'sessionIDs' must be a non-empty string.")
        }
        collected.push(id)
      }
    }
    const sessionIDs = [...new Set(collected)]
    if (sessionIDs.length === 0) {
      return refused("Invalid opencode_subagent_wait arguments: provide 'sessionID' or non-empty 'sessionIDs'.")
    }
    if (sessionIDs.length > MAX_WAIT_SESSION_IDS) {
      return refused(`Invalid opencode_subagent_wait arguments: at most ${MAX_WAIT_SESSION_IDS} sessionIDs per call.`)
    }

    if (args.mode !== undefined && args.mode !== "any" && args.mode !== "all") {
      return refused("Invalid opencode_subagent_wait arguments: 'mode' must be 'any' or 'all'.")
    }
    const mode: "any" | "all" = args.mode === "all" ? "all" : "any"

    if (args.cancel !== undefined && typeof args.cancel !== "boolean") {
      return refused("Invalid opencode_subagent_wait arguments: 'cancel' must be a boolean when provided.")
    }
    const cancel = args.cancel === true

    if (args.waitSeconds !== undefined && (typeof args.waitSeconds !== "number" || !Number.isFinite(args.waitSeconds) || args.waitSeconds < 0)) {
      return refused("Invalid opencode_subagent_wait arguments: 'waitSeconds' must be a non-negative finite number.")
    }
    const defaultWaitMs = waitOptions?.defaultWaitMs ?? resolveTransportWaitSliceMs({
      ...(ctx.waitSliceMs === undefined ? {} : { profileWaitSliceMs: ctx.waitSliceMs }),
    })
    const maxWaitMs = waitOptions?.maxWaitMs ?? resolveWaitCeilingMs({
      ...(ctx.waitSliceMs === undefined ? {} : { profileWaitSliceMs: ctx.waitSliceMs }),
      ...(ctx.waitCeilingMs === undefined ? {} : { profileWaitCeilingMs: ctx.waitCeilingMs }),
      hasProgressToken: false,
    })
    const requestedMs = args.waitSeconds === undefined ? defaultWaitMs : Math.round(args.waitSeconds * 1_000)
    const waitMs = cancel ? 0 : Math.min(Math.max(0, requestedMs), maxWaitMs)

    if (ctx.readContinuation === undefined) {
      return refused("Delegation refused (continuation-identity-unreadable): no session continuation reader is wired.")
    }
    for (const id of sessionIDs) {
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
      return refused("Delegation wait aborted before execution.")
    }
    if (ctx.isEnabled?.() === false || ctx.resolveBridge() !== bridgeMode) {
      return refused("Delegation refused: OpenCode bridge settings changed before execution.")
    }

    try {
      const result = await ctx.subagentPort.waitSubagents(
        {
          parentSessionID: ctx.parentSessionID,
          sessionIDs,
          mode,
          waitMs,
          cancel,
        },
        {
          signal,
          ...(waitOptions?.detachSignal === undefined ? {} : { detachSignal: waitOptions.detachSignal }),
        },
      )
      return {
        content: [{
          type: "text",
          text: JSON.stringify(result),
        }],
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return refused(`Delegation wait failed: ${detail}`)
    }
  }
