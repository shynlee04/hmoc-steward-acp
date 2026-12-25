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

export type BridgeFinishOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "revoked" }
  | { readonly kind: "emitted" }
  | { readonly kind: "note"; readonly parts: readonly LanguageModelV3StreamPart[] }

export const bridgePendingFor = (runtime: ProviderRuntime, key: string): BridgePending => {
  const existing = runtime.bridgePendings.get(key)
  if (existing !== undefined) return existing
  const created = createBridgePending()
  runtime.bridgePendings.set(key, created)
  return created
}

export const retireBridgeLedger = (runtime: ProviderRuntime, key: string, nonce?: string): void => {
  runtime.bridgePendings.get(key)?.settleAll("cancelled")
  runtime.bridgePendings.delete(key)
  if (nonce !== undefined) runtime.bridgeNonceOwner.delete(nonce)
}

export const promoteBridgeLedger = (runtime: ProviderRuntime, fromKey: string, toKey: string): void => {
  const ledger = runtime.bridgePendings.get(fromKey)
  if (ledger === undefined) return
  runtime.bridgePendings.delete(fromKey)
  retireBridgeLedger(runtime, toKey)
  runtime.bridgePendings.set(toKey, ledger)
}

export const bridgeFinishEmit = async (
  runtime: ProviderRuntime,
  turn: { readonly key: string; readonly sent: OwnedTrajectoryBinding },
  reason: LanguageModelV3FinishReason,
  exhausted: boolean,
  text: string,
  usage: LanguageModelV3Usage,
  providerMeta: Readonly<Record<string, JSONValue>>,
  options: {
    readonly ledgerKey?: string
    readonly ownsAttempt: () => boolean
    readonly commitParts: (parts: readonly LanguageModelV3StreamPart[]) => boolean
  },
): Promise<BridgeFinishOutcome> => {
  const { ledgerKey, ownsAttempt, commitParts } = options
  if (!ownsAttempt()) return { kind: "revoked" }
  const id = turn.sent.childSessionID
  const grant = turn.sent.bridge
  const ordinaryFinish = exhausted && reason.unified === "stop" ? { ...reason, unified: "error" as const } : reason
  const parsed = parseBridgeDirective({ text, surface: "assistant-current" })
  if (!ownsAttempt()) return { kind: "revoked" }
  const delegateFields =
    parsed.kind === "directive" && parsed.directive.fields.capability === "delegate" ? parsed.directive.fields : undefined
  const readerRefusalParts = (refusal: string, detail?: string): BridgeFinishOutcome => {
    if (!ownsAttempt()) return { kind: "revoked" }
    journal(runtime, {
      event: "bridge-refused",
      session: id,
      reason: refusal,
      turn: turn.sent.turn,
      outcome: REFERENCE_ROOTS_UNAVAILABLE,
      ...(detail === undefined ? {} : { detail }),
    })
    const noteId = `text-${turn.sent.turn}-bridge-reader`
    return {
      kind: "note",
      parts: [
        { type: "text-start", id: noteId },
        { type: "text-delta", id: noteId, delta: readerOutcomeNote(refusal, delegateFields?.target, detail) },
        { type: "text-end", id: noteId },
        {
          type: "finish",
          finishReason: ordinaryFinish,
          usage,
          ...(Object.keys(providerMeta).length > 0 ? { providerMetadata: { [runtime.options.profile.provider]: providerMeta } } : {}),
        },
      ],
    }
  }
  if (!isBridgeEnabled(runtime.options.bridge) || grant?.enabled !== true) {
    if (delegateFields?.reference !== true) return { kind: "none" }
    return readerRefusalParts("bridge-disabled")
  }
  if (runtime.bridgeNonceOwner.get(grant.nonce) !== id) return { kind: "none" }
  const index = {
    owner: (nonce: string) => runtime.bridgeNonceOwner.get(nonce),
    consumed: (nonce: string) => runtime.bridgeEmittedTurn.get(nonce) === turn.sent.turn,
    consume: (nonce: string) => {
      runtime.bridgeEmittedTurn.set(nonce, turn.sent.turn)
    },
  }
  const catalog = await bridgeCatalogNow(runtime, id)
  if (!ownsAttempt()) return { kind: "revoked" }
  const effectiveGrant = reconcileBridgeGrant(runtime, grant, catalog)
  if (effectiveGrant === undefined) {
    if (delegateFields?.reference !== true) return { kind: "none" }
    return readerRefusalParts("bridge-disabled")
  }
  const declaredNonce = parsed.kind === "directive" ? parsed.directive.nonce : undefined
  const declaredSessionID = delegateFields?.sessionID
  const continuation =
    declaredSessionID === undefined || declaredNonce !== effectiveGrant.nonce
      ? undefined
      : await bridgeContinuationNow(runtime, declaredSessionID)
  if (!ownsAttempt()) return { kind: "revoked" }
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
  if (!ownsAttempt()) return { kind: "revoked" }
  if (admission.kind === "unparsed" && admission.reason !== "no-directive") {
    journal(runtime, {
      event: "bridge-unparsed",
      session: id,
      reason: admission.reason,
      ...(admission.capability === undefined ? {} : { capability: admission.capability }),
    })
  }
  if (parsed.kind === "none" && text.includes(`\`\`\`${BRIDGE_FENCE}`)) {
    journal(runtime, { event: "bridge-unparsed", session: id, reason: "misplaced-fence" })
  }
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
    if (!ownsAttempt()) return { kind: "revoked" }
    const [note, finish] = emit.parts
    const noteId = `text-${turn.sent.turn}-bridge-note`
    return {
      kind: "note",
      parts: [
        { type: "text-start", id: noteId },
        { type: "text-delta", id: noteId, delta: note.text },
        { type: "text-end", id: noteId },
        {
          type: "finish",
          finishReason: finish.finishReason,
          usage: finish.usage ?? emptyUsage(),
          ...(finish.providerMetadata === undefined ? {} : { providerMetadata: finish.providerMetadata }),
        },
      ],
    }
  }
  if (emit.kind !== "emit" || admission.kind !== "admitted") return { kind: "none" }
  // Prepare serialized parts before checking authority and mutating nonce/ledger.
  const serializedParts: readonly LanguageModelV3StreamPart[] = emit.parts.map((part): LanguageModelV3StreamPart =>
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
  // Synchronous commit fence: zero awaits or reentrant callbacks between check,
  // nonce consumption, ledger recording, and stream emission.
  if (!ownsAttempt()) return { kind: "revoked" }
  index.consume(admission.directive.nonce)
  bridgePendingFor(runtime, ledgerKey ?? turn.key).record({
    callId: emit.toolCallId,
    capability: admission.call.provenance.capability,
    target: admission.call.provenance.target,
    turn: turn.sent.turn,
    state: "pending",
  })
  commitParts(serializedParts)
  return { kind: "emitted" }
}
