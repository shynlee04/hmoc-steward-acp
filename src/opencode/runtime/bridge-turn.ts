import { parseBridgeDirective, BRIDGE_FENCE } from "../bridge/directive"
import { REFERENCE_ROOTS_UNAVAILABLE, readerOutcomeNote } from "../bridge/reader-role"
import {
  type BridgePending,
  createBridgePending,
  admit as bridgeAdmit,
  isBridgeGrantRefusal,
  planTurnEmit,
  mintBridgeCallId,
} from "../bridge/request"
import type { NativeForeignCoverage } from "../../core/permission-policy"
import type { OwnedTrajectoryBinding } from "../provider-types"
import { bridgeContinuationNow, bridgeCatalogNow, isBridgeEnabled, reconcileBridgeGrant } from "./bridge-grants"
import { resolveAdmissionCoverage } from "./engine-policy"
import { journal } from "./journal"
import { emptyUsage } from "./language-stream"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3FinishReason, LanguageModelV3Usage, JSONValue, LanguageModelV3StreamPart } from "@ai-sdk/provider"

export const bridgePendingFor = (runtime: ProviderRuntime, key: string): BridgePending => {
  const existing = runtime.bridgePendings.get(key)
  if (existing !== undefined) return existing
  const created = createBridgePending()
  runtime.bridgePendings.set(key, created)
  return created
}

// REQ-NBR-26: the ledger is owned by the binding key that emitted it. A
// removed or re-incarnated key settles every call it still owns exactly
// once — a late result for the dead incarnation can then never deliver
// into a recreated key. The nonce owner dies with the conversation when
// the retired record is at hand.
export const retireBridgeLedger = (runtime: ProviderRuntime, key: string, nonce?: string): void => {
  runtime.bridgePendings.get(key)?.settleAll("cancelled")
  runtime.bridgePendings.delete(key)
  if (nonce !== undefined) runtime.bridgeNonceOwner.delete(nonce)
}

// Promotion carries the winning trajectory's in-flight calls to the
// canonical key; the replaced trajectory's calls are buried first so a
// late result for the old incarnation can never answer into it.
export const promoteBridgeLedger = (runtime: ProviderRuntime, fromKey: string, toKey: string): void => {
  const ledger = runtime.bridgePendings.get(fromKey)
  if (ledger === undefined) return
  runtime.bridgePendings.delete(fromKey)
  retireBridgeLedger(runtime, toKey)
  runtime.bridgePendings.set(toKey, ledger)
}

// One admitted directive at a grant-enabled turn's finish boundary becomes
// one genuine tool-call part plus `finish{unified:"tool-calls"}`; anything
// else — disabled grant, dead token, refused or absent directive — leaves
// the ordinary finish untouched. The nonce index here is per-turn scoped
// so a replayed turn's identical directive refuses as `nonce-replayed`
// while a later turn's fresh directive still admits.
export const bridgeFinishEmit = async (
  runtime: ProviderRuntime,
  turn: { readonly key: string; readonly sent: OwnedTrajectoryBinding },
  reason: LanguageModelV3FinishReason,
  exhausted: boolean,
  text: string,
  usage: LanguageModelV3Usage,
  providerMeta: Readonly<Record<string, JSONValue>>,
  ledgerKey?: string,
): Promise<readonly LanguageModelV3StreamPart[] | undefined> => {
  const id = turn.sent.childSessionID
  const grant = turn.sent.bridge
  // The finish the ordinary path would have emitted — the named-outcome
  // block closes with it verbatim so a refusal costs no finish fidelity.
  const ordinaryFinish = exhausted && reason.unified === "stop" ? { ...reason, unified: "error" as const } : reason
  const parsed = parseBridgeDirective({ text, surface: "assistant-current" })
  const delegateFields =
    parsed.kind === "directive" && parsed.directive.fields.capability === "delegate" ? parsed.directive.fields : undefined
  // MH-47: a `reference:true` request that cannot dispatch is never silent —
  // one delegate-visible text block names the outcome plus an actionable
  // reason, and the journal keeps the same evidence. Authority refusals
  // (nonce/grant) stay journal-only; they never fake a reachability name.
  const readerRefusalParts = (refusal: string, detail?: string): readonly LanguageModelV3StreamPart[] => {
    journal(runtime, {
      event: "bridge-refused",
      session: id,
      reason: refusal,
      turn: turn.sent.turn,
      outcome: REFERENCE_ROOTS_UNAVAILABLE,
      ...(detail === undefined ? {} : { detail }),
    })
    const noteId = `text-${turn.sent.turn}-bridge-reader`
    return [
      { type: "text-start", id: noteId },
      { type: "text-delta", id: noteId, delta: readerOutcomeNote(refusal, delegateFields?.target, detail) },
      { type: "text-end", id: noteId },
      {
        type: "finish",
        finishReason: ordinaryFinish,
        usage,
        ...(Object.keys(providerMeta).length > 0 ? { providerMetadata: { [runtime.options.profile.provider]: providerMeta } } : {}),
      },
    ]
  }
  if (!isBridgeEnabled(runtime.options.bridge) || grant?.enabled !== true) {
    if (delegateFields?.reference !== true) return undefined
    // A disabled bridge cannot foreign-deliver — say so, dispatch nothing.
    return readerRefusalParts("bridge-disabled")
  }
  if (runtime.bridgeNonceOwner.get(grant.nonce) !== id) return undefined
  const index = {
    owner: (nonce: string) => runtime.bridgeNonceOwner.get(nonce),
    consumed: (nonce: string) => runtime.bridgeEmittedTurn.get(nonce) === turn.sent.turn,
    consume: (nonce: string) => {
      runtime.bridgeEmittedTurn.set(nonce, turn.sent.turn)
    },
  }
  // ACP-V2-01B continuation safety: the referenced child's OWN identity is
  // read before any admission that could emit a pointer to it. The read runs
  // only for a directive naming this binding's live nonce — a forged or
  // replayed token never reaches a host read. A continuation emits no model,
  // so this identity is the only fact separating the child from the target
  // role/route the host builtin would otherwise apply.
  const catalog = await bridgeCatalogNow(runtime, id)
  const effectiveGrant = reconcileBridgeGrant(runtime, grant, catalog)
  if (effectiveGrant === undefined) {
    if (delegateFields?.reference !== true) return undefined
    return readerRefusalParts("bridge-disabled")
  }
  const declaredNonce = parsed.kind === "directive" ? parsed.directive.nonce : undefined
  const declaredSessionID = delegateFields?.sessionID
  const continuation =
    declaredSessionID === undefined || declaredNonce !== effectiveGrant.nonce
      ? undefined
      : await bridgeContinuationNow(runtime, declaredSessionID)
  const resolveTurnForeignCoverage = (): NativeForeignCoverage => {
    if (runtime.options.prepareEngine !== undefined) {
      try {
        const resolved = resolveAdmissionCoverage(runtime).effectiveCoverage
        if (resolved !== undefined) return resolved
      } catch {}
    }
    return runtime.options.foreignCoverage ?? { channels: [] }
  }
  const admission = bridgeAdmit({
    text,
    surface: "assistant-current",
    id,
    foreignSessionID: turn.sent.foreignSessionID,
    harness: turn.sent.harness,
    record: effectiveGrant,
    index,
    catalog: { ...catalog, platform: runtime.crossOsEnv.platform },
    cwd: runtime.options.cwd,
    now: Date.now(),
    ...(continuation === undefined ? {} : { continuation }),
    foreignCoverage: resolveTurnForeignCoverage(),
  })
  if (admission.kind === "unparsed" && admission.reason !== "no-directive") {
    journal(runtime, {
      event: "bridge-unparsed",
      session: id,
      reason: admission.reason,
      ...(admission.capability === undefined ? {} : { capability: admission.capability }),
    })
  }
  // A fence marker the grammar could not even open — glued to preceding
  // text or otherwise off its own line — parses as `none` and would leave
  // zero evidence. The bytes stay ordinary text and nothing dispatches;
  // the journal names the misplacement so the attempt is not invisible.
  if (parsed.kind === "none" && text.includes(`\`\`\`${BRIDGE_FENCE}`)) {
    journal(runtime, { event: "bridge-unparsed", session: id, reason: "misplaced-fence" })
  }
  // A parsed directive the grant/catalog refuses is observable — the named
  // refusal and turn, never the nonce or assistant text. Reference-intent
  // refusals additionally surface to the caller; authority refusals do not.
  if (admission.kind === "refused") {
    if (delegateFields?.reference === true && !isBridgeGrantRefusal(admission.reason)) {
      return readerRefusalParts(admission.reason, admission.detail)
    }
    journal(runtime, { event: "bridge-refused", session: id, reason: admission.reason, turn: turn.sent.turn })
  }
  const emit = planTurnEmit({
    text,
    surface: "assistant-current",
    admission,
    callId: admission.kind === "admitted" ? mintBridgeCallId(admission.call) : `call_${crypto.randomUUID()}`,
    rawFinish: reason.raw ?? "stop",
    usage,
    ...(Object.keys(providerMeta).length === 0 ? {} : { providerMetadata: { [runtime.options.profile.provider]: providerMeta } }),
  })
  if (emit.kind === "note") {
    // One delegate-visible note per turn, naming the non-authority refusal
    // or the actionable grammar failure — never the nonce, never the text.
    const [note, finish] = emit.parts
    const noteId = `text-${turn.sent.turn}-bridge-note`
    const parts: readonly LanguageModelV3StreamPart[] = [
      { type: "text-start", id: noteId },
      { type: "text-delta", id: noteId, delta: note.text },
      { type: "text-end", id: noteId },
      {
        type: "finish",
        finishReason: finish.finishReason,
        usage: finish.usage ?? emptyUsage(),
        ...(finish.providerMetadata === undefined ? {} : { providerMetadata: finish.providerMetadata }),
      },
    ]
    return parts
  }
  if (emit.kind !== "emit" || admission.kind !== "admitted") return undefined
  index.consume(admission.directive.nonce)
  bridgePendingFor(runtime, ledgerKey ?? turn.key).record({
    callId: emit.toolCallId,
    capability: admission.call.provenance.capability,
    target: admission.call.provenance.target,
    turn: turn.sent.turn,
    state: "pending",
  })
  return emit.parts.map((part): LanguageModelV3StreamPart =>
    part.type === "tool-call"
      ? {
          type: "tool-call",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: JSON.stringify(part.input),
          ...(part.providerMetadata === undefined ? {} : { providerMetadata: part.providerMetadata }),
        }
      : {
          type: "finish",
          finishReason: part.finishReason,
          usage: part.usage ?? emptyUsage(),
          ...(part.providerMetadata === undefined ? {} : { providerMetadata: part.providerMetadata }),
        },
  )
}
