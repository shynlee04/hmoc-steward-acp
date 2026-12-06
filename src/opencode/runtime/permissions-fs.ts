import { createHash } from "node:crypto"
import { FOREIGN_ASK_TOKEN_META } from "../foreign-permission"
import { HostPermissionDeniedError } from "../host-permission"
import type { NativeFsAssertInput, NativeLiveTurn } from "../native-fs"
import { type NativeRoleScope, type NativePermissionRule, assertNever } from "../../core/permission-policy"
import type { NativeDelegationDriverOptions } from "../provider-types"
import { releaseHostCard } from "./permission-outcomes"
import { representableActionSave, representableExternalSave } from "./permission-operands"
import type { ProviderRuntime } from "./state"

// MH-27/MH-45: the one fresh role-scope read shape both brokered paths
// share. An absent port is the honest `unestablished` posture; a failed
// read folds into the typed `unknown` its caller refuses on — never an
// empty ruleset that would silently widen an explicit restriction.
export const readFreshRoleScope = async (
  roleScope: NativeDelegationDriverOptions["roleScope"],
  input: { readonly sessionID: string; readonly agentID: string },
): Promise<NativeRoleScope> => {
  if (roleScope === undefined) return { kind: "unestablished" }
  return roleScope(input).catch(
    (error: unknown): NativeRoleScope => ({
      kind: "unknown",
      agent: input.agentID,
      reason: `acting agent read failed: ${error instanceof Error ? error.message : String(error)}`,
    }),
  )
}

// The rules a client-fs broker assert stages. A read that cannot establish
// the acting identity or the fresh scope refuses (undefined) before staging
// or asking — the same fail-closed posture the foreign-ask path applies.
const fsBrokerRoleRules = async (
  roleScope: NativeDelegationDriverOptions["roleScope"],
  input: NativeFsAssertInput,
): Promise<readonly NativePermissionRule[] | undefined> => {
  if (input.agent === undefined) return undefined
  const scope = await readFreshRoleScope(roleScope, { sessionID: input.sessionID, agentID: input.agent })
  switch (scope.kind) {
    case "resolved":
      return scope.rules
    case "unestablished":
      return []
    case "unknown":
      return undefined
    default:
      return assertNever(scope)
  }
}

const hasLiveFsTurn = (runtime: ProviderRuntime, sessionID: string): boolean => {
  if (runtime.closeStarted) return false
  for (const live of runtime.activeForeignTurns.values()) {
    if (live.nativeSessionID === sessionID && !live.signal?.aborted) return true
  }
  return false
}

const fsBrokerAssert = (runtime: ProviderRuntime, op: "read" | "write") => async (input: NativeFsAssertInput): Promise<void> => {
  const bridge = runtime.options.permissionBridge
  if (bridge === undefined) throw new Error("permission mediation unavailable: no host permission bridge wired")
  if (!hasLiveFsTurn(runtime, input.sessionID)) {
    throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
  }
  // The token stages the SAME fresh role rules a foreign ask carries, so an
  // explicit `read: ask` is never upgraded to the floor's global-read
  // allowance. An unreadable scope refuses before staging or asking.
  const liveRules = await fsBrokerRoleRules(runtime.options.roleScope, input)
  if (!hasLiveFsTurn(runtime, input.sessionID)) {
    throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
  }
  if (liveRules === undefined) {
    throw Object.assign(
      new Error(`native fs mediation refused: the fresh role scope for session "${input.sessionID}" could not be resolved — the ${op} gate was refused before any host ask`),
      { _tag: "Tool.Error" },
    )
  }
  const gateId = `per_fs${createHash("sha256").update(`${input.sessionID}:${input.action}:${input.resources.join(",")}:${++runtime.fsAskSeq}`).digest("hex").slice(0, 24)}`
  const token = bridge.stage?.({
    sessionID: input.sessionID,
    agent: input.agent,
    action: input.action,
    resources: input.resources,
    op,
    rules: liveRules,
  })
  // The reply route registers under the pinned id BEFORE the create call —
  // an event-pump `permission.replied` landing mid-POST resolves the waiter
  // instead of being dropped as stale, and a `decided` create stays
  // authoritative over that early reply.
  const cardReply = new Promise<"once" | "always" | "reject">((resolve) => {
    runtime.fsGateWaiters.set(gateId, { sessionID: input.sessionID, resolve })
  })
  const save =
    input.save === undefined
      ? undefined
      : input.action === "external_directory"
        ? representableExternalSave(
            input.resources.map((resource) => (resource.endsWith("/*") ? resource.slice(0, -2) : resource)),
            runtime.crossOsEnv.platform,
          )
        : representableActionSave({
            action: input.action,
            kind: "tool",
            resources: input.resources,
            isFallback: false,
            hasPatternOrQuery: false,
            platform: runtime.crossOsEnv.platform,
          })
  try {
    const askPromise = bridge.ask({
      id: gateId,
      sessionID: input.sessionID,
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      action: input.action,
      resources: input.resources,
      ...(save === undefined ? {} : { save }),
      metadata: {
        [`${runtime.options.profile.observation.metaKey}.bridge`]: "native-delegation",
        [`${runtime.options.profile.observation.metaKey}.fs`]: "client-fs",
        ...(token === undefined ? {} : { [FOREIGN_ASK_TOKEN_META]: token }),
      },
    }).catch((error: unknown) => {
      if (error instanceof HostPermissionDeniedError) {
        const message =
          error.cause instanceof Error && error.cause.message.trim() !== ""
            ? error.cause.message
            : `Permission denied: ${input.action} on ${input.resources.join(", ")}`
        throw Object.assign(new Error(message, { cause: error.cause }), { _tag: "Tool.Error" })
      }
      throw error
    })
    const cancelRace = cardReply.then((reply) =>
      reply === "reject" ? ({ kind: "waiter-rejected" as const }) : new Promise<never>(() => {}),
    )
    const raced = await Promise.race([
      askPromise.then((result) => ({ kind: "asked-result" as const, result })),
      cancelRace,
    ])
    if (raced.kind === "waiter-rejected") {
      void askPromise.catch(() => {})
      throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
    }
    const result = raced.result
    if (!hasLiveFsTurn(runtime, input.sessionID)) {
      throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
    }
    if (result.kind === "decided") {
      if (result.effect === "allow") return
      if (result.source === "user") {
        throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
      }
      throw Object.assign(
        new Error(`Permission denied: ${input.action} on ${input.resources.join(", ")}`),
        { _tag: "Tool.Error" },
      )
    }
    const reply = await cardReply
    if ((reply === "once" || reply === "always") && hasLiveFsTurn(runtime, input.sessionID)) return
    throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
  } finally {
    runtime.fsGateWaiters.delete(gateId)
    if (token !== undefined) bridge.unstage?.(token)
  }
}

export const fsAssertFor = (runtime: ProviderRuntime, op: "read" | "write"): ((input: NativeFsAssertInput) => Promise<void>) =>
  runtime.options.permissionBridge === undefined
    ? runtime.options.assertPermission ?? fsBrokerAssert(runtime, op)
    : fsBrokerAssert(runtime, op)

export const resolveFsLiveTurn = (runtime: ProviderRuntime, foreignSessionId: string): NativeLiveTurn | undefined => {
  const routed = runtime.subagentSessionToParent.get(foreignSessionId)?.parentForeignSessionId ?? foreignSessionId
  return runtime.activeForeignTurns.get(routed)
}

export const releaseFsWaiters = (runtime: ProviderRuntime, childSessionID?: string): void => {
  for (const [id, waiter] of [...runtime.fsGateWaiters.entries()]) {
    if (childSessionID !== undefined && waiter.sessionID !== childSessionID) continue
    runtime.fsGateWaiters.delete(id)
    waiter.resolve("reject")
    releaseHostCard(runtime, waiter.sessionID, id)
  }
}
