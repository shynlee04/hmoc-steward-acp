import { isAgentNotFoundError } from "@opencode/client"

// MH-27: an ABSENT agent row, distinguished from a failed read. The wire
// surface carries the tagged `AgentNotFoundError`; the in-process host
// resolves the same absence as the plain `Error("Agent not found: <id>")`
// its agent domain throws — matched exactly, agentID included, so a
// format drift degrades to `unknown` (fail-closed) rather than a false
// absence.
export const isAbsentAgentRead = (error: unknown, agentID: string): boolean =>
  isAgentNotFoundError(error) ||
  (error instanceof Error && error.message === `Agent not found: ${agentID}`)
