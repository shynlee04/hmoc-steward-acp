import type { LanguageModelV3Usage, SharedV3ProviderMetadata } from "@ai-sdk/provider"
import type { BridgeCapability, BridgeSurface, BridgeUnparsedReason } from "./directive"
import {
  isBridgeGrantRefusal,
  OWNED_NONCE_REFUSALS,
  type BridgeAdmission,
  type BridgeGrantRefusal,
  type BridgeTargetRefusal,
} from "./request-grant"

export type BridgeCallState = "pending" | "settled"

export interface BridgePendingCall {
  readonly callId: string
  readonly capability: BridgeCapability
  readonly target: string
  readonly turn: number
  readonly state: BridgeCallState
  readonly settleReason?: "delivered" | "cancelled" | "failed"
}

export interface BridgePending {
  readonly record: (call: BridgePendingCall) => boolean
  readonly pending: (callId: string) => BridgePendingCall | undefined
  readonly forTurn: (turn: number) => readonly BridgePendingCall[]
  readonly settle: (callId: string, reason: NonNullable<BridgePendingCall["settleReason"]>) => boolean
  readonly settleAll: (reason: NonNullable<BridgePendingCall["settleReason"]>) => readonly BridgePendingCall[]
}

export const createBridgePending = (): BridgePending => {
  const calls = new Map<string, BridgePendingCall>()
  return {
    record: (call) => {
      if (calls.has(call.callId)) return false
      calls.set(call.callId, call)
      return true
    },
    pending: (callId) => {
      const call = calls.get(callId)
      return call !== undefined && call.state === "pending" ? call : undefined
    },
    forTurn: (turn) => [...calls.values()].filter((call) => call.turn === turn),
    settle: (callId, reason) => {
      const call = calls.get(callId)
      if (call === undefined || call.state !== "pending") return false
      calls.set(callId, { ...call, state: "settled", settleReason: reason })
      return true
    },
    settleAll: (reason) => {
      const settled: BridgePendingCall[] = []
      for (const [callId, call] of calls) {
        if (call.state !== "pending") continue
        const next = { ...call, state: "settled" as const, settleReason: reason }
        calls.set(callId, next)
        settled.push(next)
      }
      return settled
    },
  }
}

export interface BridgeToolCallPart {
  readonly type: "tool-call"
  readonly toolCallId: string
  readonly toolName: string
  readonly input: unknown
  readonly providerExecuted?: boolean
  readonly providerMetadata?: SharedV3ProviderMetadata
}

export interface BridgeFinishPart {
  readonly type: "finish"
  readonly finishReason: { readonly unified: "tool-calls" | "stop"; readonly raw: string }
  readonly usage?: LanguageModelV3Usage
  readonly providerMetadata?: SharedV3ProviderMetadata
}

export interface BridgeTextPart {
  readonly type: "text"
  readonly text: string
}

export interface BridgeNote {
  readonly kind: "note"
  readonly parts: readonly [BridgeTextPart, BridgeFinishPart]
}

export type BridgeEmit =
  | { readonly kind: "none" }
  | { readonly kind: "unparsed"; readonly reason: BridgeUnparsedReason }
  | BridgeNote
  | {
      readonly kind: "emit"
      readonly toolCallId: string
      readonly parts: readonly [BridgeToolCallPart, BridgeFinishPart]
    }

const BRIDGE_REMEDY: Readonly<Record<string, string>> = {
  "target-outside-grant": "choose a target this binding's grant allows",
  "agent-not-on-harness": "the agent qualifier must be that harness's own registered delegate agent",
  "target-unknown": "the target is not present in the host's advertised catalog",
  "tool-not-advertised": "the host did not register the tool this target requires",
  "model-not-advertised": "the requested model is not advertised by the host",
  "reader-target-invalid": "a reference read must target a named {agent:<id>} role",
  "reader-model-override": "the reader's configured native model is authoritative — drop the caller model",
  "reader-unqualified": "the named role is not a qualified read-only reference reader",
  "self-selection-unavailable": "the bound session has no confirmed model selection — re-bind with a confirmed model before delegating to self",
  "continuation-target-invalid": "sessionID continuation applies to a self/harness/agent delegate target — never a {model} target or a reference read",
  "continuation-model-override": "continuation model overrides must use a non-blank provider/model or provider/model#variant carrier — fix or drop the target model selector",
  "continuation-identity-unreadable": "the referenced child's own agent/model identity could not be read — continue a session the host can prove, or start a fresh delegation",
  "continuation-lineage-mismatch": "the referenced session is not a direct child of the current session — continue an owned child session or start a fresh delegation",
  "continuation-agent-mismatch": "the referenced child runs an incompatible agent for this target — choose a compatible agent or start a fresh delegation",
  "continuation-provider-mismatch": "the referenced child rides another Harness provider — continue it on its own Harness or start a fresh delegation",
  "nonce-expired": "the binding's delegation grant expired — renew the bridge instructions and re-emit with their fresh nonce",
  "nonce-replayed": "that nonce already delivered a request — re-emit one directive with the binding's live nonce",
  "oversized": "the turn text exceeded the bridge directive size bound — re-emit one smaller terminal directive",
  "multiple-directives": "a turn carries at most one directive — re-emit a single terminal hivemind-bridge fence",
  "trailing-text": "the directive must be the last content — drop everything after the closing fence",
  "unterminated": "close the directive with its closing fence before the turn ends",
  "malformed-json": "the fence body must be one JSON object — fix the JSON syntax",
  "not-an-object": "the fence body must be a single JSON object — not a scalar, array or null",
  "unknown-capability": "capability must be the advertised capability: delegate",
  "retired-capability": "the child_status capability is retired — the bridge offers delegate only",
  "missing-field": "a required field is absent — match the declared capability schema",
  "extra-field": "drop the undeclared field — only the capability schema's members are read",
  "field-type": "a field carries the wrong type — match the declared capability schema",
  "target-shape": "target must be \"self\" or exactly one of {harness, agent, model}",
  "depth-exceeded": "this session sits at the bridge delegation depth bound — it may not delegate; run the delegation from a shallower session",
}

const bridgeNoteText = (kind: "refused" | "unparsed", reason: BridgeUnparsedReason | BridgeGrantRefusal | BridgeTargetRefusal): string =>
  `[bridge] ${kind}: ${reason} — ${BRIDGE_REMEDY[reason] ?? "re-emit one complete terminal hivemind-bridge directive with a valid body"}`

export const planTurnEmit = (input: {
  readonly text: string
  readonly surface: BridgeSurface
  readonly admission: BridgeAdmission
  readonly callId: string
  readonly rawFinish: string
  readonly usage?: LanguageModelV3Usage
  readonly providerMetadata?: SharedV3ProviderMetadata
}): BridgeEmit => {
  const note = (kind: "refused" | "unparsed", reason: BridgeUnparsedReason | BridgeGrantRefusal | BridgeTargetRefusal): BridgeNote => ({
    kind: "note",
    parts: [
      { type: "text", text: bridgeNoteText(kind, reason) },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: input.rawFinish },
        ...(input.usage === undefined ? {} : { usage: input.usage }),
        ...(input.providerMetadata === undefined ? {} : { providerMetadata: input.providerMetadata }),
      },
    ],
  })
  if (input.admission.kind === "unparsed") {
    return input.admission.reason === "no-directive"
      ? { kind: "unparsed", reason: input.admission.reason }
      : note("unparsed", input.admission.reason)
  }
  if (input.admission.kind === "refused") {
    const { reason } = input.admission
    return isBridgeGrantRefusal(reason) && !OWNED_NONCE_REFUSALS.has(reason)
      ? { kind: "none" }
      : note("refused", reason)
  }
  const part: BridgeToolCallPart = {
    type: "tool-call",
    toolCallId: input.callId,
    toolName: input.admission.call.toolName,
    input: input.admission.call.input,
    providerMetadata: {
      "hivemind-bridge": {
        capability: input.admission.call.provenance.capability,
        target: input.admission.call.provenance.target,
      },
    },
  }
  return {
    kind: "emit",
    toolCallId: input.callId,
    parts: [
      part,
      {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: input.rawFinish },
        ...(input.usage === undefined ? {} : { usage: input.usage }),
        ...(input.providerMetadata === undefined ? {} : { providerMetadata: input.providerMetadata }),
      },
    ],
  }
}
