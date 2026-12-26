import type { PermissionRequestParams } from "../../acp"
import { bindingRecord, bindingText } from "../../core/native-binding"
import { ownerScopeForRoot, type OwnerScope } from "../tool-owner"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import { activePermissionTurn } from "./permission-asks"
import { runGates } from "./permission-gates"
import { askIdentityFor, pinnedAskId, requestKeyFor } from "./permission-identity"
import {
  driverCloseDetail,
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
import { accountKeyOf, foreignAttachmentKey, mapGet } from "./runtime-account-maps"
import { resolveHintOwnerScope } from "./session-events"
import type { ProviderRuntime } from "./state"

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
