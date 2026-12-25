import { createHash } from "node:crypto"
import type { PermissionRequestParams } from "../../acp"
import { bindingText, bindingRecord } from "../../core/native-binding"
import type { NativeLiveTurn } from "../native-fs"
import { ownerScopeForRoot, ownerScopeKey, toolKey, type OwnerScope } from "../tool-owner"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import { settleIdle } from "./lifecycle"
import { type PermissionGate, runGates } from "./permission-gates"
import {
  type NativeOutcomeDetail,
  driverCloseDetail,
  releaseHostCard,
  surfaceOutcomeNote,
  turnCancelledDetail,
  mapOutcome,
  orphanDetail,
  recordHostDecided,
  unavailableDetail,
  outageEvidence,
  journalOutage,
  channelUnavailableDetail,
  type NativeAskSettlement,
} from "./permission-outcomes"
import { releaseFsWaiters } from "./permissions-fs"
import { accountKeyOf, foreignAttachmentKey, mapDelete, mapGet, mapSet } from "./runtime-account-maps"
import { resolveHintOwnerScope } from "./session-events"
import type { ProviderRuntime } from "./state"

export const requestKeyFor = (request: PermissionRequestParams, ownerScope?: OwnerScope): string => {
  const rawToolCallId = bindingText(request.toolCall?.toolCallId)
  if (ownerScope !== undefined) {
    return rawToolCallId !== undefined
      ? toolKey(ownerScope, rawToolCallId)
      : `${ownerScopeKey(ownerScope)}:${JSON.stringify(request.options ?? [])}`
  }
  return `${request.sessionId}:${rawToolCallId ?? JSON.stringify(request.options ?? [])}`
}

export const pinnedAskId = (key: string): string =>
  `per_nd${createHash("sha256").update(key).digest("hex").slice(0, 24)}`

let nextGateSeq = 0

export const gateIdFor = (
  key: string,
  slug: PermissionGate["slug"],
  turnId?: string,
  reGateSeq: number = (nextGateSeq += 1),
): string => pinnedAskId(`${key}:${turnId ?? ""}:${reGateSeq}:${slug}`)

const canonicalJson = (value: unknown): string => {
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "undefined"
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const record = bindingRecord(value)
  if (record === undefined) return "undefined"
  return `{${Object.keys(record)
    .filter((name) => record[name] !== undefined)
    .sort()
    .map((name) => `${JSON.stringify(name)}:${canonicalJson(record[name])}`)
    .join(",")}}`
}

// Covers the delivered gated payload AND offered wire options so a mutated
// tool call or changed option menu under one toolCallId never replays a prior verdict.
export const askIdentityFor = (request: PermissionRequestParams): string => {
  const call = bindingRecord(request.toolCall) ?? {}
  const options = Array.isArray(request.options)
    ? request.options.map((opt) => ({
        optionId: opt.optionId,
        id: opt.id,
        kind: opt.kind,
        name: opt.name,
        securityWarning: opt.securityWarning,
      }))
    : undefined
  return createHash("sha256")
    .update(canonicalJson({
      kind: call.kind,
      title: call.title,
      rawInput: call.rawInput,
      locations: call.locations,
      content: call.content,
      options,
    }))
    .digest("hex")
}

export const activePermissionTurn = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  childSessionID: string,
  expectedTurnId?: string,
  accountId?: string,
  scoped = accountId !== undefined || runtime.childAccountIds.has(childSessionID),
): NativeLiveTurn | undefined => {
  if (runtime.closeStarted) return undefined
  const effectiveAccountId = accountId !== undefined ? accountId : runtime.childAccountIds.get(childSessionID)
  const live = mapGet(runtime.activeForeignTurns, foreignSessionID, effectiveAccountId, scoped)
  if (live === undefined || live.nativeSessionID !== childSessionID) return undefined
  if (live.signal?.aborted) return undefined
  if (expectedTurnId !== undefined && String(live.turnId) !== expectedTurnId) return undefined
  return live
}

export const clearTurnSettledAsks = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  turnId?: string,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const targetKey = scoped ? accountKeyOf(accountId) : undefined
  for (const [entryKey, key, entry] of runtime.settledAsks.scopedEntries()) {
    if (
      entry.foreignSessionID === foreignSessionID &&
      (turnId === undefined || entry.turnId === turnId) &&
      (!scoped || entryKey === undefined || entryKey === targetKey)
    ) {
      mapDelete(runtime.settledAsks, key, entryKey, entryKey !== undefined)
    }
  }
  if (turnId !== undefined) {
    for (const noteKey of [...runtime.notedAsks]) {
      if (noteKey.includes(`:${turnId}:`)) runtime.notedAsks.delete(noteKey)
    }
  }
}

export const settleRequest = (runtime: ProviderRuntime, key: string, reply: "once" | "always" | "reject", detail?: NativeOutcomeDetail): void => {
  const pending = runtime.pendingByRequest.get(key)
  if (pending === undefined) return
  runtime.pendingByRequest.delete(key)
  for (const id of pending.gateWaiters.keys()) {
    runtime.pendingByGate.delete(id)
    releaseHostCard(runtime, pending.childSessionID, id)
  }
  for (const waiter of pending.gateWaiters.values()) waiter({ reply: "reject", source: "policy" })
  const toolCall = pending.toolCall
  surfaceOutcomeNote(runtime, key, `${pending.turnId}:${pending.identity}`, pending.foreignSessionID, detail, pending.accountId, pending.scoped)
  mapSet(
    runtime.settledAsks,
    key,
    {
      foreignSessionID: pending.foreignSessionID,
      turnId: pending.turnId,
      toolCall,
      identity: pending.identity,
      reply,
      ...(detail === undefined ? {} : { detail }),
    },
    pending.accountId,
    pending.scoped,
  )
  journal(runtime, { event: "settled", askId: pinnedAskId(key), toolCall, reply, ...(detail === undefined ? {} : { reason: detail.reason }) })
  for (const waiter of pending.waiters) waiter({ reply, ...(detail === undefined ? {} : { detail }) })
  settleIdle(runtime)
}

export interface TurnPermissionScope {
  readonly accountId?: string
  readonly scoped?: boolean
  readonly turnGeneration?: number
}

export const cancelTurnPermissions = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  childSessionID: string,
  turnId?: string,
  scope?: TurnPermissionScope,
): void => {
  const effectiveAccountId = scope !== undefined ? scope.accountId : runtime.childAccountIds.get(childSessionID)
  const effectiveScoped = scope !== undefined ? (scope.scoped ?? scope.accountId !== undefined) : runtime.childAccountIds.has(childSessionID)
  const expectedAccountKey = effectiveScoped ? accountKeyOf(effectiveAccountId) : undefined
  for (const [key, pending] of [...runtime.pendingByRequest.entries()]) {
    if (pending.isSubagent === true) continue
    if (pending.foreignSessionID !== foreignSessionID || pending.childSessionID !== childSessionID) continue
    if (turnId !== undefined && pending.turnId !== turnId) continue
    if (scope?.turnGeneration !== undefined && pending.turnGeneration !== scope.turnGeneration) continue
    if (effectiveScoped && pending.scoped === true && accountKeyOf(pending.accountId) !== expectedAccountKey) continue
    settleRequest(runtime, key, "reject", turnCancelledDetail(runtime, pending.toolCall))
  }
  clearTurnSettledAsks(runtime, foreignSessionID, turnId, effectiveAccountId, effectiveScoped)
  releaseFsWaiters(runtime, childSessionID, {
    foreignSessionID,
    ...(turnId === undefined ? {} : { turnId }),
    ...(scope?.turnGeneration === undefined ? {} : { turnGeneration: scope.turnGeneration }),
    ...(effectiveAccountId === undefined ? {} : { accountId: effectiveAccountId }),
    ...(effectiveScoped ? { scoped: true } : {}),
    includeSubagents: false,
  })
}

export const bridgePermission = async (
  runtime: ProviderRuntime,
  request: PermissionRequestParams,
  accountId?: string,
  scoped = accountId !== undefined,
  reGated = false,
): Promise<unknown> => {
  const bridge = runtime.options.permissionBridge
  const fallbackRawKey = requestKeyFor(request)
  const fallbackAskId = pinnedAskId(fallbackRawKey)
  const identity = askIdentityFor(request)
  const toolCall = bindingText(request.toolCall?.toolCallId) ?? ""
  const target = await runtime.permissionRouter.resolveTarget(request.sessionId, accountId, scoped)
  if (target.kind === "orphan") {
    journal(runtime, { event: "orphan", askId: fallbackAskId, toolCall, foreignSession: request.sessionId })
    return mapOutcome(runtime, "reject", request, fallbackAskId, orphanDetail(runtime, toolCall, request.sessionId), { accountId, scoped })
  }
  if (target.kind === "cancelled") {
    const detail = target.reason === "driver-close" ? driverCloseDetail(runtime, toolCall) : turnCancelledDetail(runtime, toolCall)
    return mapOutcome(runtime, "reject", request, fallbackAskId, detail, { accountId, scoped })
  }
  const subagentTarget = target.kind === "subagent" || target.kind === "subagent-fallback" ? target : undefined
  const releaseSubagentAsk = subagentTarget?.releaseAsk
  try {
    const routedSessionId = target.parentForeignSessionId
    const childSessionID = target.targetSessionID
    const permMeta = runtime.options.profile.dialect.updateMeta?.({ _meta: request.toolCall?._meta })
    const subRoute = mapGet(runtime.subagentSessionToParent, request.sessionId, accountId, scoped)
    const ownerScope: OwnerScope | undefined =
      subagentTarget !== undefined
        ? resolveHintOwnerScope(runtime, {
            routedSessionId,
            subRoute: subRoute ?? {
              parentForeignSessionId: routedSessionId,
              agentId: subagentTarget.route.agentId,
              ...(subagentTarget.route.launchId === undefined ? {} : { launchId: subagentTarget.route.launchId }),
            },
            ...(permMeta?.subagentParent === undefined ? {} : { agentId: permMeta.subagentParent }),
            accountId,
          })
        : permMeta?.subagentParent !== undefined
          ? resolveHintOwnerScope(runtime, {
              routedSessionId,
              subRoute: undefined,
              agentId: permMeta.subagentParent,
              accountId,
            })
          : ownerScopeForRoot(accountKeyOf(accountId), routedSessionId)
    if (ownerScope === undefined) {
      journal(runtime, { event: "outcome", askId: fallbackAskId, toolCall, outcome: "cancelled", reason: "ambiguous-owner" })
      return { outcome: "cancelled" as const }
    }
    const rawKey = requestKeyFor(request, ownerScope)
    const key = scoped ? foreignAttachmentKey(accountKeyOf(accountId), rawKey) : rawKey
    const askId = pinnedAskId(rawKey)
    const ownerContext = { accountId, scoped, ownerScope, pendingKey: key }
    const validOptions = Array.isArray(request.options)
      ? request.options.filter((opt) => {
        const rec = bindingRecord(opt)
        const id = bindingText(rec?.optionId) ?? bindingText(rec?.id)
        return id !== undefined && id.trim() !== ""
      })
      : []
    if (validOptions.length === 0) {
      recordHostDecided(runtime, request, accountId, scoped, ownerScope)
      journal(runtime, { event: "outcome", askId, toolCall, outcome: "cancelled", reason: "malformed-options" })
      return { outcome: "cancelled" as const }
    }
    const liveTurn = subagentTarget !== undefined ? undefined : activePermissionTurn(runtime, routedSessionId, childSessionID, undefined, accountId, scoped)
    const livenessSignal = subagentTarget !== undefined ? subagentTarget.route.abortController.signal : liveTurn?.signal
    const isActive = (expectedTurnId?: string): boolean => {
      if (runtime.closeStarted) return false
      if (subagentTarget !== undefined) {
        return !subagentTarget.route.abortController.signal.aborted && runtime.permissionRouter.isRouteActive(subagentTarget.subagentSessionId, accountId, scoped)
      }
      return activePermissionTurn(runtime, routedSessionId, childSessionID, expectedTurnId, accountId, scoped) !== undefined
    }
    if (!isActive()) {
      const detail = runtime.closeStarted ? driverCloseDetail(runtime, toolCall) : turnCancelledDetail(runtime, toolCall)
      surfaceOutcomeNote(runtime, key, identity, routedSessionId, detail, accountId, scoped)
      return mapOutcome(runtime, "reject", request, askId, detail, ownerContext)
    }
    const turnId = subagentTarget !== undefined
      ? `subagent:${subagentTarget.subagentSessionId}:${subagentTarget.route.childSessionID}`
      : String(liveTurn!.turnId)
    const noteIdentity = `${turnId}:${identity}`
    const refuseInactive = (): unknown => {
      const detail = runtime.closeStarted ? driverCloseDetail(runtime, toolCall) : turnCancelledDetail(runtime, toolCall)
      surfaceOutcomeNote(runtime, key, noteIdentity, routedSessionId, detail, accountId, scoped)
      return mapOutcome(runtime, "reject", request, askId, detail, ownerContext)
    }
    if (runtime.options.profile.dialect.isClarificationInteractionRequest?.(request) === true) {
      const formBridge = runtime.options.formBridge
      if (formBridge === undefined) {
        recordHostDecided(runtime, request, accountId, scoped, ownerScope)
        journal(runtime, { event: "outcome", askId, toolCall, outcome: "cancelled", reason: "form-bridge-unavailable" })
        return { outcome: "cancelled" as const }
      }
      if (livenessSignal?.aborted) return refuseInactive()
      const rawTitle = bindingText(request.toolCall?.title)?.trim()
      const title = rawTitle !== undefined && rawTitle !== "" ? rawTitle : "Choose an option"
      const normalizedOptions = validOptions.map((opt) => {
        const rec = bindingRecord(opt)
        const optionId = (bindingText(rec?.optionId) ?? bindingText(rec?.id) ?? "").trim()
        const rawName = bindingText(rec?.name)?.trim()
        return { optionId, label: rawName !== undefined && rawName !== "" ? rawName : optionId }
      })
      const formAbort = new AbortController()
      const onTurnAbort = (): void => { formAbort.abort(livenessSignal?.reason) }
      if (livenessSignal !== undefined) {
        if (livenessSignal.aborted) formAbort.abort(livenessSignal.reason)
        else livenessSignal.addEventListener("abort", onTurnAbort, { once: true })
      }
      let formOutcome: Awaited<ReturnType<typeof formBridge.ask>>
      try {
        formOutcome = await formBridge.ask({
          sessionID: childSessionID,
          message: title,
          requestedSchema: {
            type: "object",
            properties: {
              choice: {
                type: "string",
                title,
                oneOf: normalizedOptions.map((opt) => ({ const: opt.optionId, title: opt.label })),
                enum: normalizedOptions.map((opt) => opt.optionId),
              },
            },
            required: ["choice"],
          },
          signal: formAbort.signal,
        })
      } catch {
        if (!isActive(turnId)) return refuseInactive()
        recordHostDecided(runtime, request, accountId, scoped, ownerScope)
        journal(runtime, { event: "outcome", askId, toolCall, outcome: "cancelled", reason: "form-ask-failed" })
        return { outcome: "cancelled" as const }
      } finally {
        livenessSignal?.removeEventListener("abort", onTurnAbort)
      }
      if (!isActive(turnId)) return refuseInactive()
      if (formOutcome.action !== "accept") {
        recordHostDecided(runtime, request, accountId, scoped, ownerScope)
        journal(runtime, { event: "outcome", askId, toolCall, outcome: "cancelled", reason: `form-${formOutcome.action}` })
        return { outcome: "cancelled" as const }
      }
      const rawChoice = formOutcome.content["choice"] ?? Object.values(formOutcome.content)[0]
      const answer = typeof rawChoice === "string" ? rawChoice.trim() : undefined
      const exactMatch = answer === undefined ? undefined : normalizedOptions.find((opt) => opt.optionId === answer)
      const labelMatches = answer === undefined ? [] : normalizedOptions.filter((opt) => opt.label === answer)
      const matched = exactMatch ?? (labelMatches.length === 1 ? labelMatches[0] : undefined)
      if (matched === undefined) {
        recordHostDecided(runtime, request, accountId, scoped, ownerScope)
        journal(runtime, { event: "outcome", askId, toolCall, outcome: "cancelled", reason: "form-invalid-choice" })
        return { outcome: "cancelled" as const }
      }
      journal(runtime, { event: "outcome", askId, toolCall, outcome: "selected", optionId: matched.optionId })
      return { outcome: "selected" as const, optionId: matched.optionId }
    }
    if (bridge === undefined) {
      const detail = unavailableDetail(runtime, toolCall)
      surfaceOutcomeNote(runtime, key, noteIdentity, routedSessionId, detail, accountId, scoped)
      return mapOutcome(runtime, "reject", request, askId, detail, ownerContext)
    }
    if (runtime.options.ensureWorkEvents !== undefined) {
      const signal = livenessSignal
      if (signal === undefined || signal.aborted) return refuseInactive()
      try {
        await interruptible(runtime.options.ensureWorkEvents(), signal)
        signal.throwIfAborted()
      } catch (error) {
        if (signal.aborted || runtime.closeStarted) {
          return refuseInactive()
        }
        const evidence = outageEvidence(error, bridge, undefined, "live")
        const cls = journalOutage(runtime, {
          reason: "permission-channel-unavailable",
          askId, toolCall,
          error, evidence,
          fallback: "the host event channel was unreachable, absent, or failed",
        })
        const detail = channelUnavailableDetail(runtime, toolCall, error, evidence, cls)
        surfaceOutcomeNote(runtime, key, noteIdentity, routedSessionId, detail, accountId, scoped)
        return mapOutcome(runtime, "reject", request, askId, detail, ownerContext)
      }
      if (!isActive(turnId)) return refuseInactive()
    }
    const settled = mapGet(runtime.settledAsks, key, accountId, scoped)
    if (settled !== undefined && settled.turnId === turnId && settled.identity === identity) {
      if (!isActive(turnId)) return refuseInactive()
      journal(runtime, { event: "replayed", askId, toolCall, reply: settled.reply })
      return mapOutcome(runtime, settled.reply, request, askId, settled.detail, ownerContext)
    }
    const existing = runtime.pendingByRequest.get(key)
    if (existing !== undefined) {
      if (existing.turnId === turnId && existing.identity === identity) {
        journal(runtime, { event: "co-wait", askId, toolCall })
        const verdict = await new Promise<NativeAskSettlement>((resolve) => existing.waiters.push(resolve))
        if (verdict.reply !== "reject" && !isActive(turnId)) return refuseInactive()
        return mapOutcome(runtime, verdict.reply, request, askId, verdict.detail, ownerContext)
      }
      journal(runtime, { event: "re-gate", askId, toolCall })
      await new Promise<NativeAskSettlement>((resolve) => existing.waiters.push(resolve))
      if (!isActive(turnId)) return refuseInactive()
      return await bridgePermission(runtime, request, accountId, scoped, true)
    }
    if (!isActive(turnId)) return refuseInactive()
    if (settled !== undefined && !reGated) journal(runtime, { event: "re-gate", askId, toolCall })
    journal(runtime, {
      event: "ask",
      askId,
      toolCall,
      foreignSession: request.sessionId,
      foreignRequestId: request.requestId,
      childSession: childSessionID,
      options: (request.options ?? []).map((o) => o.optionId ?? o.id).filter((id): id is string => id !== undefined),
    })
    const routeLifetime = subagentTarget?.route.routeLifetime
    const turnGeneration =
      subagentTarget !== undefined
        ? undefined
        : (mapGet(runtime.activeOwnershipTurns, routedSessionId, accountId, scoped)?.generation ??
            runtime.inFlight.get(childSessionID)?.generation)
    const waiters: Array<(settled: NativeAskSettlement) => void> = []
    const pending = {
      foreignSessionID: subagentTarget !== undefined ? subagentTarget.subagentSessionId : routedSessionId,
      childSessionID,
      turnId,
      toolCall,
      identity,
      ownerScope,
      ...(accountId === undefined ? {} : { accountId }),
      ...(scoped ? { scoped: true } : {}),
      ...(subagentTarget !== undefined ? { isSubagent: true } : {}),
      ...(turnGeneration === undefined ? {} : { turnGeneration }),
      ...(routeLifetime === undefined ? {} : { routeLifetime }),
      waiters,
      gateWaiters: new Map<string, (verdict: { readonly reply: "once" | "always" | "reject"; readonly source: "user" | "policy" }) => void>(),
    }
    runtime.pendingByRequest.set(key, pending)
    const replyPromise = new Promise<NativeAskSettlement>((resolve) => pending.waiters.push(resolve))
    runGates(
      runtime, key, bridge, request, childSessionID, turnId, subagentTarget,
      scoped || accountId !== undefined ? { accountId, scoped } : undefined,
    )
    const verdict = await replyPromise
    if (verdict.reply !== "reject" && !isActive(turnId)) return refuseInactive()
    return mapOutcome(runtime, verdict.reply, request, askId, verdict.detail, ownerContext)
  } finally {
    releaseSubagentAsk?.()
  }
}
