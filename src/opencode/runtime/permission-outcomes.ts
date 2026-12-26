import type { PermissionRequestParams } from "../../acp"
import { bindingText } from "../../core/native-binding"
import { type ConsentPostFailureClass, ConsentPostStatusError, classifyConsentPostError, consentPostErrorCode } from "../host-permission"
import type { NativePermissionBridge } from "../provider-types"
import { toolKey, type OwnerScope } from "../tool-owner"
import { resolveHintOwnerScope } from "./child-route-lifetime"
import { journal } from "./journal"
import type { PermissionGate } from "./permission-gates"
import { askIdentityFor, requestKeyFor } from "./permission-identity"
import { mapGet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

// MH-45 (REQ-HARN-29): a named settle detail — the stable machine-readable
// `reason` plus the delegate-visible `message` naming Harness, tool call and
// reason. Rides every wire waiter and the settled record so a redelivery or
// co-waiter replays the identical named verdict, never a bare cancel.
export interface NativeOutcomeDetail {
  readonly reason:
    | "permission-unavailable"
    | "permission-channel-unavailable"
    | "unknown-agent-context"
    | "turn-cancelled"
    | "driver-close"
    | "replies-dropped"
    | "host-deny"
    | "protected-anchor"
    | "no-allow-once-option"
    | "orphan-session"
    | "policy-deny"
    | "malformed-operand"
    | "user-corrected"
    | "granular-deny"
  // ND-43 (REQ-NDEL-06): the wire class this settle carries. "error" marks
  // an outage before any verdict existed — mediation itself failed — so the
  // pending ask answers a JSON-RPC internal error; "cancelled" is the user's
  // own cancel, turn lifecycle, or a verdict that was actually reached.
  readonly wire: "cancelled" | "error"
  readonly message: string
  // ND-53: the scrub-safe transport cause class — journaled for outage
  // forensics; stays off the wire record (ND-43 carries only reason+message).
  readonly cause?: ConsentPostFailureClass
  // ND-53 next evidence (closed vocabulary, all optional): the allowlisted
  // raw transport code, the consulted signal's honest state, and the
  // evaluate-hook witness — the journal `error` row and the bounded wire
  // clause draw from these so record and delegate-facing text agree.
  readonly causeCode?: string
  readonly signal?: "not-provided" | "live" | "aborted"
  readonly evaluate?: "entered" | "not-observed"
  // The gate facts a host refuse evaluated — machine-readable for the journal.
  readonly action?: string
  readonly resources?: readonly string[]
  // ND-40: the staged acting agent an identity refuse names.
  readonly agent?: string
}

export interface NativeAskSettlement {
  readonly reply: "once" | "always" | "reject"
  readonly detail?: NativeOutcomeDetail
}

// ND-53 next evidence: the closed incident facts a failing settle observes
// once, so the journal `error` row and the delegate-visible clause can
// never disagree. `signal` records what the failing leg could actually
// consult — `"not-provided"` is a fact, never a claim abort was impossible;
// `evaluate` names only an observed hook entry for this ask's still-staged
// token — `"not-observed"` is absence of witness, never proof the request
// never arrived.
interface OutageEvidence {
  readonly causeCode?: string
  readonly signal: "not-provided" | "live" | "aborted"
  readonly evaluate: "entered" | "not-observed"
}

export const recordHostDecided = (
  runtime: ProviderRuntime,
  request: PermissionRequestParams,
  accountId?: string,
  scoped = accountId !== undefined,
  capturedScope?: OwnerScope,
): void => {
  const rawToolCallId = bindingText(request.toolCall?.toolCallId)
  if (rawToolCallId === undefined) return
  const subRoute = mapGet(runtime.subagentSessionToParent, request.sessionId, accountId, scoped)
  const routedSessionId = subRoute?.parentForeignSessionId ?? request.sessionId
  const child = mapGet(runtime.foreignToChild, routedSessionId, accountId, scoped)
  if (child === undefined) return
  const permMeta = runtime.options.profile.dialect.updateMeta?.({ _meta: request.toolCall?._meta })
  const scope =
    capturedScope ??
    resolveHintOwnerScope(runtime, {
      routedSessionId,
      subRoute,
      ...(permMeta?.subagentParent === undefined ? {} : { agentId: permMeta.subagentParent }),
      accountId,
    })
  if (scope === undefined) return
  let calls = runtime.hostDecidedToolCalls.get(child)
  if (calls === undefined) runtime.hostDecidedToolCalls.set(child, calls = new Set())
  calls.add(toolKey(scope, rawToolCallId))
}

// Releasing a pending host card by its pinned request id — the abort leg
// of the brokered ask. Best-effort and idempotent: an already-answered or
// missing request resolves NotFound on the host, which is harmless.
export const releaseHostCard = (runtime: ProviderRuntime, sessionID: string, requestID: string): void => {
  void runtime.options.permissionBridge?.reject?.({ sessionID, requestID }).catch(() => { })
}

export const surfaceOutcomeNote = (
  runtime: ProviderRuntime,
  key: string,
  identity: string,
  foreignSessionID: string,
  detail: NativeOutcomeDetail | undefined,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const noteKey = `${key}:${identity}`
  if (detail === undefined || runtime.notedAsks.has(noteKey)) return
  runtime.notedAsks.add(noteKey)
  mapGet(runtime.noteCollectors, foreignSessionID, accountId, scoped)?.(detail)
}

// MH-45 (REQ-HARN-29): the named refusals. Each settles reject and journals
// `outcome` with `reason` + `message`; the produced answer follows the
// detail's wire class (ND-43) — a reached deny stays `cancelled`, an
// outage becomes the error sentinel. The cause clause names the failing
// leg in a fixed vocabulary — raw error text is never interpolated, so an
// endpoint URL or host detail can never leak into the owner-facing note.
// ND-53: the hint clause is the classified transport cause, never raw
// error text — the journal `cause` field carries the same class.
const unavailableHint = (cause: unknown): string | undefined => {
  if (!(cause instanceof Error)) return undefined
  if (cause instanceof ConsentPostStatusError) return `the host service answered HTTP ${cause.status}`
  const cls = classifyConsentPostError(cause)
  if (cls === "http-status") {
    const status = /HTTP (\d{3})/.exec(cause.message)?.[1]
    if (status !== undefined) return `the host service answered HTTP ${status}`
  }
  if (cls === "endpoint-unresolved") return "no live host service endpoint resolved"
  if (cls === "transport-failed" || cls === "unknown") return "the endpoint transport failed"
  return `the endpoint transport failed (${cls})`
}

// ND-53 next evidence: extract the closed facts once at the failing
// settle. The witness read runs while the token is still staged (before
// the catch's `finally` unstages) and a throwing port read degrades to
// `not-observed` — observation never masks the primary failure.
export const outageEvidence = (
  cause: unknown,
  bridge: NativePermissionBridge | undefined,
  token: string | undefined,
  signal: OutageEvidence["signal"],
): OutageEvidence => {
  const causeCode = consentPostErrorCode(cause)
  let evaluate: OutageEvidence["evaluate"] = "not-observed"
  if (token !== undefined && bridge?.evaluateWitnessed !== undefined) {
    try {
      evaluate = bridge.evaluateWitnessed(token) === true ? "entered" : "not-observed"
    } catch {
      evaluate = "not-observed"
    }
  }
  return { ...(causeCode === undefined ? {} : { causeCode }), signal, evaluate }
}

// One fixed bounded clause appended to the existing refusal message —
// closed vocabulary only, so raw error text can never leak through it.
const outageClause = (cause: ConsentPostFailureClass, evidence: OutageEvidence | undefined): string => {
  if (evidence === undefined) return ""
  const transport = evidence.causeCode === undefined ? cause : `${cause}/${evidence.causeCode}`
  return ` (transport: ${transport}; evaluate-hook: ${evidence.evaluate}; signal: ${evidence.signal})`
}

// The closed evidence fields the journal error row and the wire detail
// share — one assembly site keeps the record and the delegate-visible
// text from ever disagreeing.
const outageFields = (cls: ConsentPostFailureClass, evidence: OutageEvidence | undefined) => ({
  cause: cls,
  ...(evidence?.causeCode === undefined ? {} : { causeCode: evidence.causeCode }),
  ...(evidence === undefined ? {} : { signal: evidence.signal, evaluate: evidence.evaluate }),
})

// Every outage leg journals the same error-row shape; the classification
// is computed once here and returned so the wire detail reuses it instead
// of recomputing in the hotspot.
export const journalOutage = (runtime: ProviderRuntime, input: {
  readonly reason: "permission-unavailable" | "permission-channel-unavailable"
  readonly askId: string
  readonly gate?: string
  readonly toolCall: string
  readonly error: unknown
  readonly evidence: OutageEvidence
  readonly fallback: string
}): ConsentPostFailureClass => {
  const cls = classifyConsentPostError(input.error)
  journal(runtime, {
    event: "error",
    askId: input.askId,
    ...(input.gate === undefined ? {} : { gate: input.gate }),
    toolCall: input.toolCall,
    reason: input.reason,
    ...outageFields(cls, input.evidence),
    at: Date.now(),
    message: unavailableHint(input.error) ?? input.fallback,
  })
  return cls
}

export const unavailableDetail = (runtime: ProviderRuntime, toolCall: string, cause?: unknown, evidence?: OutageEvidence, cls = classifyConsentPostError(cause)): NativeOutcomeDetail => ({
  reason: "permission-unavailable",
  wire: "error",
  ...outageFields(cls, evidence),
  message: `permission mediation failed for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: permission-unavailable): ${unavailableHint(cause) ?? "the host permission endpoint was unreachable, absent, or failed"} — the gated tool call was refused; restore the host permission service and retry.${outageClause(cls, evidence)}`,
})

// The floor's protected anchors refuse named before the read allowance can
// reach a credential root — the resource and action are named so the agent
// can route around the anchor instead of retrying it.
export const protectedAnchorDetail = (runtime: ProviderRuntime, gate: PermissionGate, toolCall: string): NativeOutcomeDetail => ({
  reason: "protected-anchor",
  wire: "cancelled",
  action: gate.action,
  resources: gate.resources,
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: protected-anchor): action "${gate.action}" targets the protected anchor ${gate.resources.map((resource) => JSON.stringify(resource)).join(", ")}, which the project floor never authorizes — the gated tool call was not run.`,
})

// A host-decided deny is the host's verdict, not the user's answer — it must
// name the gate it evaluated so the delegate can act instead of reporting an
// unexplained cancellation.
export const hostDenyDetail = (runtime: ProviderRuntime, gate: PermissionGate, toolCall: string): NativeOutcomeDetail => ({
  reason: "host-deny",
  wire: "cancelled",
  action: gate.action,
  resources: gate.resources,
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: host-deny): the host denied action "${gate.action}" over ${gate.resources.map((resource) => JSON.stringify(resource)).join(", ")} — the gated tool call was not run.`,
})

// A host allow can only select a foreign `allow_once` option; when the
// vendor offered none the approval is inexpressible and the ask refuses
// named instead of surfacing as an unexplained cancellation.
const noAllowOnceDetail = (runtime: ProviderRuntime, toolCall: string): NativeOutcomeDetail => ({
  reason: "no-allow-once-option",
  wire: "error",
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: no-allow-once-option): the vendor offered no allow_once option, so an approval cannot be expressed for this ask — the tool call was refused; retry it where the Harness offers an allow-once choice.`,
})

export const orphanDetail = (runtime: ProviderRuntime, toolCall: string, foreignSessionID: string): NativeOutcomeDetail => ({
  reason: "orphan-session",
  wire: "error",
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: orphan-session): the ask belongs to foreign session "${foreignSessionID}", which this driver does not own — no approval was sent and no foreign work ran.`,
})

// ND-40: the channel leg is distinct from the POST leg — a failed
// work-events handshake means no card could ever be answered, so the
// outage names the channel, never the endpoint POST that never ran.
export const channelUnavailableDetail = (runtime: ProviderRuntime, toolCall: string, cause?: unknown, evidence?: OutageEvidence, cls = classifyConsentPostError(cause)): NativeOutcomeDetail => ({
  reason: "permission-channel-unavailable",
  wire: "error",
  ...outageFields(cls, evidence),
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: permission-channel-unavailable): the work-events channel that delivers card replies could not be established before the ask posted (${unavailableHint(cause) ?? "the host event channel was unreachable, absent, or failed"}) — the gated tool call was refused; restore the host event channel and retry.${outageClause(cls, evidence)}`,
})

// ND-40: a staged gate must carry the acting agent the admission captured.
// No captured agent — or a scope read that cannot resolve it — means the
// identity the host would decide against is unverifiable; the ask refuses
// named before any gate posts rather than riding an anonymous stage.
// The wire-facing cause clause names only the failing read — the raw
// `scope.reason` tail is host error text and stays journal-side
// (`refuse`'s `cause` field), the same invariant `unavailableHint` holds.
const unknownAgentCauseHint = (cause: string | undefined): string | undefined => {
  if (cause === undefined) return undefined
  if (cause.startsWith("acting agent read failed")) return "the acting agent read failed"
  if (cause.startsWith("agent intent read failed")) return "the agent intent read failed"
  if (cause.startsWith("session intent read failed")) return "the session intent read failed"
  return "the staged context could not be read"
}

export const unknownAgentContextDetail = (runtime: ProviderRuntime, toolCall: string, childSessionID: string, agent?: string, cause?: string): NativeOutcomeDetail => ({
  reason: "unknown-agent-context",
  wire: "error",
  ...(agent === undefined ? {} : { agent }),
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: unknown-agent-context): ${agent === undefined ? `no acting agent was staged for child session "${childSessionID}"` : `the staged acting agent "${agent}" for child session "${childSessionID}" could not be resolved${unknownAgentCauseHint(cause) === undefined ? "" : ` — ${unknownAgentCauseHint(cause)}`}`} — the gated tool call was refused; re-admit the child session and retry.`,
})

export const malformedOperandDetail = (runtime: ProviderRuntime, toolCall: string, detail: string): NativeOutcomeDetail => ({
  reason: "malformed-operand",
  wire: "cancelled",
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: malformed-operand): ${detail} — the gated tool call was refused before posting a host card.`,
})

export const userCorrectedDetail = (
  runtime: ProviderRuntime,
  action: string,
  resources: readonly string[],
  toolCall: string,
  feedback?: string,
): NativeOutcomeDetail => ({
  reason: "user-corrected",
  wire: "cancelled",
  action,
  resources,
  message: `permission declined with feedback for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: user-corrected): ${feedback !== undefined && feedback.trim() !== "" ? feedback.trim() : "user provided correction feedback"} — action "${action}" over ${resources.map((r) => JSON.stringify(r)).join(", ")} was not run.`,
})

export const granularDenyDetail = (
  runtime: ProviderRuntime,
  action: string,
  resource: string,
  toolCall: string,
): NativeOutcomeDetail => ({
  reason: "granular-deny",
  wire: "cancelled",
  action,
  resources: [resource],
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: granular-deny): saved per-project deny for (${action}, ${JSON.stringify(resource)}) blocked this call — clear it in /acp-harnesses to unblock.`,
})

// ND-40: the lifecycle refuses — the owning turn ended, the driver closed
// or the reply channel was dropped while a card was open. Distinct from
// every endpoint cause and from the user's own card decline.
export const turnCancelledDetail = (runtime: ProviderRuntime, toolCall: string): NativeOutcomeDetail => ({
  reason: "turn-cancelled",
  wire: "cancelled",
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: turn-cancelled): the owning turn ended or was cancelled while the ask was open — the gated tool call was not run; retry on a live turn.`,
})

export const driverCloseDetail = (runtime: ProviderRuntime, toolCall: string): NativeOutcomeDetail => ({
  reason: "driver-close",
  wire: "cancelled",
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: driver-close): the delegation driver was closed while the ask was open — the gated tool call was not run; re-admit the child session and retry.`,
})

export const repliesDroppedDetail = (runtime: ProviderRuntime, toolCall: string): NativeOutcomeDetail => ({
  reason: "replies-dropped",
  wire: "error",
  message: `permission refused for harness "${runtime.options.profile.id}" tool call "${toolCall}" (reason: replies-dropped): the host dropped its permission reply channel while the ask was open — the gated tool call was not run; retry once the channel is live.`,
})

// ND-43 (REQ-NDEL-06): the detail's wire class is the produced outcome's —
// an outage before any verdict answers `{outcome:"error",reason,message}`
// (acp.ts maps it to one `-32603` carrying only the named reason); a
// reached verdict, a lifecycle settle or a detail-less decline stays the
// deny-equivalent `cancelled`. A named reason never becomes an allow.
const wireOutcome = (detail?: NativeOutcomeDetail): unknown =>
  detail?.wire === "error"
    ? { outcome: "error" as const, reason: detail.reason, message: detail.message }
    : { outcome: "cancelled" as const }

const optionIdOf = (entry: { readonly optionId?: string; readonly id?: string }): string | undefined => {
  const raw = typeof entry.optionId === "string" && entry.optionId.trim() !== ""
    ? entry.optionId
    : typeof entry.id === "string" && entry.id.trim() !== ""
      ? entry.id
      : undefined
  return raw
}

export const mapOutcome = (
  runtime: ProviderRuntime,
  reply: "once" | "always" | "reject",
  request: PermissionRequestParams,
  askId: string,
  detail?: NativeOutcomeDetail,
  ownerContext?: {
    readonly accountId?: string
    readonly scoped?: boolean
    readonly ownerScope?: OwnerScope
    readonly pendingKey?: string
  },
): unknown => {
  const toolCall = bindingText(request.toolCall?.toolCallId) ?? ""
  const options = request.options ?? []
  const pendingKey = ownerContext?.pendingKey ?? requestKeyFor(request, ownerContext?.ownerScope)
  const pending = runtime.pendingByRequest.get(pendingKey)
  const effectiveAccountId = ownerContext?.accountId ?? pending?.accountId
  const effectiveScoped = ownerContext?.scoped ?? pending?.scoped ?? effectiveAccountId !== undefined
  const effectiveOwnerScope = ownerContext?.ownerScope ?? pending?.ownerScope
  if (reply === "reject") {
    recordHostDecided(runtime, request, effectiveAccountId, effectiveScoped, effectiveOwnerScope)
    const detailFields = detail === undefined
      ? {}
      : {
          reason: detail.reason,
          message: detail.message,
          ...(detail.cause === undefined ? {} : { cause: detail.cause }),
          ...(detail.action === undefined ? {} : { action: detail.action }),
          ...(detail.resources === undefined ? {} : { resources: detail.resources }),
          ...(detail.agent === undefined ? {} : { agent: detail.agent }),
        }
    // Check wire outage FIRST so mediation outages always emit JSON-RPC -32603.
    if (detail?.wire === "error") {
      journal(runtime, { event: "outcome", askId, toolCall, outcome: "cancelled", ...detailFields })
      return wireOutcome(detail)
    }
    const lifecycleCancel = detail?.reason === "turn-cancelled" || detail?.reason === "driver-close"
    if (!lifecycleCancel) {
      const rejectOption =
        options.find((entry) => entry.kind === "reject_once" && optionIdOf(entry) !== undefined) ??
        options.find((entry) => entry.kind === "reject_always" && optionIdOf(entry) !== undefined)
      const rejectId = rejectOption === undefined ? undefined : optionIdOf(rejectOption)
      if (rejectId !== undefined) {
        journal(runtime, { event: "outcome", askId, toolCall, outcome: "selected", optionId: rejectId, ...detailFields })
        return { outcome: "selected" as const, optionId: rejectId }
      }
    }
    journal(runtime, { event: "outcome", askId, toolCall, outcome: "cancelled", ...detailFields })
    return { outcome: "cancelled" as const }
  }
  const isAllowOnceOption = (entry: { readonly kind?: string; readonly optionId?: string; readonly id?: string }): boolean => {
    const id = optionIdOf(entry)
    return entry.kind === "allow_once" && id !== undefined && id !== "plan_bypass"
  }
  const isAllowAlwaysOption = (entry: { readonly kind?: string; readonly optionId?: string; readonly id?: string }): boolean => {
    const id = optionIdOf(entry)
    return entry.kind === "allow_always" && id !== undefined && id !== "plan_bypass"
  }
  const option =
    reply === "always"
      ? (options.find(isAllowAlwaysOption) ?? options.find(isAllowOnceOption))
      : options.find(isAllowOnceOption)
  const optionId = option === undefined ? undefined : optionIdOf(option)
  if (optionId === undefined) {
    const hadExcludedPlanBypass = options.some(
      (o) => (o.kind === "allow_once" || (reply === "always" && o.kind === "allow_always")) && optionIdOf(o) === "plan_bypass",
    )
    if (hadExcludedPlanBypass) {
      recordHostDecided(runtime, request, effectiveAccountId, effectiveScoped, effectiveOwnerScope)
      journal(runtime, { event: "outcome", askId, toolCall, outcome: "cancelled", reason: "plan-bypass-excluded" })
      return { outcome: "cancelled" as const }
    }
    const named = noAllowOnceDetail(runtime, toolCall)
    const routedSessionId =
      mapGet(
        runtime.subagentSessionToParent,
        request.sessionId,
        effectiveAccountId,
        effectiveScoped,
      )?.parentForeignSessionId ?? request.sessionId
    recordHostDecided(runtime, request, effectiveAccountId, effectiveScoped, effectiveOwnerScope)
    surfaceOutcomeNote(runtime, pendingKey, askIdentityFor(request), routedSessionId, named, effectiveAccountId, effectiveScoped)
    journal(runtime, { event: "outcome", askId, toolCall, outcome: "cancelled", reason: named.reason, message: named.message })
    return wireOutcome(named)
  }
  journal(runtime, { event: "outcome", askId, toolCall, outcome: "selected", optionId })
  return { outcome: "selected" as const, optionId }
}
