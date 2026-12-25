import { createHash } from "node:crypto"
import { evaluateGranularDenyPrecedence, isEligibleForGranularDenyPersistence } from "../../core/granular-deny-store"
import { FOREIGN_ASK_TOKEN_META } from "../foreign-permission"
import { HostPermissionDeniedError } from "../host-permission"
import type { NativeFsAssertInput, NativeLiveTurn } from "../native-fs"
import { type NativeRoleScope, type NativePermissionRule, assertNever, decideProtectedAnchor } from "../../core/permission-policy"
import type { NativeDelegationDriverOptions } from "../provider-types"
import { granularDenyDetail, releaseHostCard, userCorrectedDetail } from "./permission-outcomes"
import { representableActionSave, representableExternalSave } from "./permission-operands"
import { accountKeyOf, mapGet, mapHas } from "./runtime-account-maps"
import type { FsGateReply, ProviderRuntime } from "./state"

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

interface CapturedFsOwner {
  readonly foreignSessionId: string
  readonly accountKey: string | undefined
  readonly turnId?: string
  readonly turnGeneration?: number
  readonly isSubagent: boolean
}

const activeFsForeignSessionId = (
  runtime: ProviderRuntime,
  sessionID: string,
  expected?: CapturedFsOwner,
): CapturedFsOwner | undefined => {
  if (runtime.closeStarted || runtime.deletedSessions.has(sessionID)) return undefined
  if (expected?.isSubagent !== true) {
    for (const [accountKey, foreignSessionId, live] of runtime.activeForeignTurns.scopedEntries()) {
      if (live.nativeSessionID !== sessionID || live.signal?.aborted) continue
      const liveTurnId = String(live.turnId)
      const liveGen =
        mapGet(runtime.activeOwnershipTurns, foreignSessionId, accountKey, accountKey !== undefined)?.generation ??
        runtime.inFlight.get(sessionID)?.generation
      if (expected !== undefined) {
        if (expected.foreignSessionId !== foreignSessionId) continue
        if (expected.turnId !== undefined && expected.turnId !== liveTurnId) continue
        if (expected.turnGeneration !== undefined && liveGen !== expected.turnGeneration) continue
        if (expected.accountKey !== undefined && accountKey !== undefined && expected.accountKey !== accountKey) continue
      }
      return {
        foreignSessionId,
        accountKey,
        turnId: liveTurnId,
        ...(liveGen === undefined ? {} : { turnGeneration: liveGen }),
        isSubagent: false,
      }
    }
    if (expected !== undefined) return undefined
  }
  const childRoute = runtime.permissionRouter.resolveChildFsRouteByNative(sessionID)
  if (childRoute !== undefined) {
    return {
      foreignSessionId: childRoute.parentForeignSessionId,
      accountKey: childRoute.scoped ? accountKeyOf(childRoute.accountId) : undefined,
      isSubagent: true,
    }
  }
  return undefined
}

const hasLiveFsTurn = (runtime: ProviderRuntime, sessionID: string, expected?: CapturedFsOwner): boolean =>
  activeFsForeignSessionId(runtime, sessionID, expected) !== undefined

const fsBrokerAssert = (
  runtime: ProviderRuntime,
  op: "read" | "write",
  boundAccountId?: string,
  scoped = false,
) => async (input: NativeFsAssertInput): Promise<void> => {
  const bridge = runtime.options.permissionBridge
  if (bridge === undefined) throw new Error("permission mediation unavailable: no host permission bridge wired")
  if (!hasLiveFsTurn(runtime, input.sessionID)) {
    throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
  }
  const liveRules = await fsBrokerRoleRules(runtime.options.roleScope, input)
  const active = activeFsForeignSessionId(runtime, input.sessionID)
  if (active === undefined) {
    throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
  }
  const foreignSessionId = active.foreignSessionId
  const noteAccountId = scoped ? boundAccountId : active.accountKey
  const noteScoped = scoped || active.accountKey !== undefined
  if (liveRules === undefined) {
    throw Object.assign(
      new Error(`native fs mediation refused: the fresh role scope for session "${input.sessionID}" could not be resolved — the ${op} gate was refused before any host ask`),
      { _tag: "Tool.Error" },
    )
  }
  const activeAccountId = mapHas(runtime.sessionAccountIds, foreignSessionId, noteAccountId, noteScoped)
    ? mapGet(runtime.sessionAccountIds, foreignSessionId, noteAccountId, noteScoped)
    : (noteScoped ? noteAccountId : runtime.boundAccountId)
  if (input.action !== "external_directory" && input.resources.length === 1) {
    const resource = input.resources[0]!
    const matchedDeny = await runtime.granularDenies.match({ harnessId: runtime.options.profile.id, projectRoot: runtime.options.cwd, accountId: activeAccountId, action: input.action, resource })
    if (!hasLiveFsTurn(runtime, input.sessionID, active)) {
      throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
    }
    const denyEval = evaluateGranularDenyPrecedence({ rules: liveRules, action: input.action, resource, matchedDeny, platform: runtime.crossOsEnv.platform })
    if (denyEval.kind === "granular-deny") {
      const detail = granularDenyDetail(runtime, input.action, resource, "client-fs")
      mapGet(runtime.noteCollectors, foreignSessionId, noteAccountId, noteScoped)?.(detail)
      throw Object.assign(new Error(detail.message), { _tag: "Tool.Error" })
    }
  }
  const anchorDecision = decideProtectedAnchor({
    rules: liveRules,
    floor: runtime.permissionFloor,
    action: input.action === "external_directory" ? (op === "read" ? "read" : "edit") : input.action,
    resources: input.resources,
  })
  const anchorSuppressesSave = anchorDecision?.effect === "ask"
  const gateId = `per_fs${createHash("sha256").update(`${input.sessionID}:${input.action}:${input.resources.join(",")}:${++runtime.fsAskSeq}`).digest("hex").slice(0, 24)}`
  const token = bridge.stage?.({
    sessionID: input.sessionID,
    agent: input.agent,
    action: input.action,
    resources: input.resources,
    op,
    rules: liveRules,
    ...(anchorSuppressesSave ? { forceAsk: true } : {}),
  })
  const cardReply = new Promise<FsGateReply>((resolve) => {
    runtime.fsGateWaiters.set(gateId, {
      sessionID: input.sessionID,
      foreignSessionID: foreignSessionId,
      ...(active.turnId === undefined ? {} : { turnId: active.turnId }),
      ...(active.turnGeneration === undefined ? {} : { turnGeneration: active.turnGeneration }),
      ...(noteAccountId === undefined ? {} : { accountId: noteAccountId }),
      ...(noteScoped ? { scoped: true } : {}),
      isSubagent: active.isSubagent,
      resolve,
    })
  })
  const save =
    input.save === undefined || anchorSuppressesSave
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
  const recordPlainUserDecline = async (): Promise<void> => {
    if (!hasLiveFsTurn(runtime, input.sessionID, active)) return
    if (isEligibleForGranularDenyPersistence({
      policy: runtime.granularDenies.policy,
      slug: input.action === "external_directory" ? "external_directory" : "action",
      resources: input.resources,
      corrected: false,
      declineSource: "user",
    })) {
      await runtime.granularDenies.record({
        harnessId: runtime.options.profile.id,
        projectRoot: runtime.options.cwd,
        accountId: activeAccountId,
        action: input.action,
        resource: input.resources[0]!,
      }).catch(() => {})
    }
  }
  try {
    const askPromise = bridge.ask({
      id: gateId,
      sessionID: input.sessionID,
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      action: input.action,
      resources: input.resources,
      ...(save === undefined ? {} : { save }),
      source: { type: "tool", messageID: `hmoc_fs:${gateId}`, id: gateId },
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
    const cancelRace = cardReply.then((verdict) =>
      verdict.reply === "reject" ? ({ kind: "waiter-rejected" as const, source: verdict.source }) : new Promise<never>(() => {}),
    )
    const raced = await Promise.race([
      askPromise.then((result) => ({ kind: "asked-result" as const, result })),
      cancelRace,
    ])
    if (raced.kind === "waiter-rejected") {
      void askPromise.catch(() => {})
      if (raced.source === "user") await recordPlainUserDecline()
      if (raced.source === "policy") {
        throw Object.assign(
          new Error(`Permission denied: ${input.action} on ${input.resources.join(", ")}`),
          { _tag: "Tool.Error" },
        )
      }
      throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
    }
    const result = raced.result
    if (!hasLiveFsTurn(runtime, input.sessionID, active)) {
      throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
    }
    if (result.kind === "decided") {
      if (result.effect === "allow") return
      if (result.corrected === true || (typeof result.feedback === "string" && result.feedback.trim() !== "")) {
        const detail = userCorrectedDetail(runtime, input.action, input.resources, "client-fs", result.feedback)
        mapGet(runtime.noteCollectors, foreignSessionId, noteAccountId, noteScoped)?.(detail)
        throw Object.assign(new Error(result.feedback ?? "Permission declined with feedback"), {
          _tag: "Permission.CorrectedError",
          ...(result.feedback === undefined ? {} : { feedback: result.feedback }),
        })
      }
      if (result.source === "user") {
        await recordPlainUserDecline()
        throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
      }
      throw Object.assign(
        new Error(`Permission denied: ${input.action} on ${input.resources.join(", ")}`),
        { _tag: "Tool.Error" },
      )
    }
    const verdict = await cardReply
    if ((verdict.reply === "once" || verdict.reply === "always") && hasLiveFsTurn(runtime, input.sessionID, active)) return
    if (verdict.reply === "reject" && verdict.source === "user") {
      await recordPlainUserDecline()
    }
    if (verdict.reply === "reject" && verdict.source === "policy") {
      throw Object.assign(
        new Error(`Permission denied: ${input.action} on ${input.resources.join(", ")}`),
        { _tag: "Tool.Error" },
      )
    }
    throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
  } finally {
    runtime.fsGateWaiters.delete(gateId)
    if (token !== undefined) bridge.unstage?.(token)
  }
}

export const fsAssertFor = (
  runtime: ProviderRuntime,
  op: "read" | "write",
  accountId?: string,
  scoped = accountId !== undefined,
): ((input: NativeFsAssertInput) => Promise<void>) =>
  runtime.options.permissionBridge === undefined
    ? runtime.options.assertPermission ?? fsBrokerAssert(runtime, op, accountId, scoped)
    : fsBrokerAssert(runtime, op, accountId, scoped)

export const resolveFsLiveTurn = (
  runtime: ProviderRuntime,
  foreignSessionId: string,
  accountId?: string,
  scoped = accountId !== undefined,
): NativeLiveTurn | undefined => {
  if (runtime.closeStarted) return undefined
  const direct = mapGet(runtime.activeForeignTurns, foreignSessionId, accountId, scoped)
  if (direct !== undefined && !direct.signal?.aborted && !runtime.deletedSessions.has(direct.nativeSessionID)) {
    return direct
  }
  return runtime.permissionRouter.resolveChildFsTurnByForeign(foreignSessionId, accountId, scoped)
}

export interface FsWaiterReleaseFilter {
  readonly foreignSessionID?: string
  readonly turnId?: string
  readonly turnGeneration?: number
  readonly accountId?: string
  readonly scoped?: boolean
  readonly includeSubagents?: boolean
}

export const releaseFsWaiters = (
  runtime: ProviderRuntime,
  childSessionID?: string,
  filter?: FsWaiterReleaseFilter,
): void => {
  const expectedAccountKey = filter?.scoped === true ? accountKeyOf(filter.accountId) : undefined
  for (const [id, waiter] of [...runtime.fsGateWaiters.entries()]) {
    if (childSessionID !== undefined && waiter.sessionID !== childSessionID) continue
    if (filter !== undefined) {
      if (filter.includeSubagents !== true && waiter.isSubagent === true) continue
      if (filter.foreignSessionID !== undefined && waiter.foreignSessionID !== filter.foreignSessionID) continue
      if (filter.turnId !== undefined && waiter.turnId !== filter.turnId) continue
      if (filter.turnGeneration !== undefined && waiter.turnGeneration !== filter.turnGeneration) continue
      if (filter.scoped === true && waiter.scoped === true && accountKeyOf(waiter.accountId) !== expectedAccountKey) continue
    }
    runtime.fsGateWaiters.delete(id)
    waiter.resolve({ reply: "reject", source: "lifecycle" })
    releaseHostCard(runtime, waiter.sessionID, id)
  }
}
