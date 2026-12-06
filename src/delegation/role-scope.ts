import { Plugin } from "@opencode/plugin"
import { isSessionNotFoundError } from "@opencode/client"
import { mergeEffectivePermissionRules } from "../core/permission-policy"
import type { NativeRoleScope } from "../core/permission-policy"
import { isAbsentAgentRead } from "./agent-read"

// One effective role-intent read gates native foreign work. The driver and
// host permission bridge consume this port without re-implementing host rules.

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

// The same absent-vs-failed split for the session row: tagged
// `SessionNotFoundError` or the host's own local shape
// (`Error("Session not found: <id>")`, the contract
// `isLocalSessionNotFoundError` codifies) — an absent session row is a
// valid `complete:false` read, never `unknown`.
export const isAbsentSessionRead = (error: unknown, sessionID: string): boolean =>
  isSessionNotFoundError(error) ||
  (error instanceof Error && error.message === `Session not found: ${sessionID}`)

// The effective role-intent read the admission gate runs per call —
// `agent.get` for the stamped role agent's effective ruleset (the host's
// Agent.Info carries global config plus the agent's own declared rules)
// merged with the child session row's `permissions` in host order (agent
// rules first, session rules win — host `Permission` merge order).
// Absent vs failed, read precisely: an absent agent row — the tagged
// `AgentNotFoundError` or the in-process host's exact
// `Error("Agent not found: <id>")` — is the `unestablished` posture (this
// surface carries no intent for the role — never a synthesized allow or
// deny). ANY other agent read failure is `unknown`, and the gate refuses
// fail-closed. An absent session row resolves agent-level intent only
// (`complete:false`, journaled); any other session read failure is
// likewise `unknown` — a session row that errored may carry denies the
// merged ruleset would silently drop. Swallowing a failure into
// `unestablished`/`complete:false` is exactly the fail-open this port
// must not do.
export const makeRoleScopePort = (ctx: Pick<PluginContext, "agent" | "session" | "location">) =>
  async ({ sessionID, agentID }: { readonly sessionID: string; readonly agentID: string }): Promise<NativeRoleScope> => {
    const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))
    const location = { directory: ctx.location.directory }
    const agentRead = await ctx.agent.get({ agentID, location }).then(
      (row) => ({ kind: "row" as const, data: row.data }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    )
    if (agentRead.kind === "failed") {
      if (isAbsentAgentRead(agentRead.error, agentID)) return { kind: "unestablished" as const }
      return { kind: "unknown" as const, agent: agentID, reason: `agent intent read failed: ${reason(agentRead.error)}` }
    }
    if (agentRead.data === undefined) return { kind: "unestablished" as const }
    const sessionRead = await ctx.session.get({ sessionID }).then(
      (row) => ({ kind: "row" as const, row }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    )
    if (sessionRead.kind === "failed" && !isAbsentSessionRead(sessionRead.error, sessionID)) {
      return { kind: "unknown" as const, agent: agentID, reason: `session intent read failed: ${reason(sessionRead.error)}` }
    }
    const session = sessionRead.kind === "row" ? sessionRead.row : undefined
    // MH-27 2026-10-17 provenance repair (plan 08): merge with rule
    // provenance, never a raw concatenation — the host's post-config
    // trailing availability signature (an ordered `{browser:* deny}` +
    // `{skill:"browser" deny}` pair on v2.2.1, the browser rule alone
    // through v2.1.4) is tagged locally by position as availability, not
    // foreign-operation intent; the host attaches no provenance field,
    // and operator/role rules and the session row's own rules keep their
    // intent in host last-match order.
    return {
      kind: "resolved" as const,
      agent: agentID,
      rules: mergeEffectivePermissionRules(agentRead.data.permissions ?? [], session?.permissions ?? [], { tagTrailingHostBrowserAvailabilityDeny: true }),
      complete: session !== undefined,
    }
  }
