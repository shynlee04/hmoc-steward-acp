import { createHash } from "node:crypto"
import { bindingText } from "../../core/native-binding"
import { stripCodeModeInstructions } from "../inputs/wire-text"
import { joinedText } from "../native-inputs"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

// The kind marker rides the mutable `headers` map the host's `model.request`
// hook hands a plugin (d0-identity-kinds: injected headers reach `doStream`
// verbatim). This plugin writes it and this driver reads it — the
// `x-steward-` prefix keeps it distinct from host-owned `x-opencode-*`
// identity headers and vendor wire meta. Only this plugin's own hook may
// write it.
export const NATIVE_DELEGATION_KIND_HEADER = "x-steward-kind"

// The `model.request` hook's side of the marker contract: it stamps the
// host's SessionRequestKind onto the headers the driver later reads. A
// missing marker means the request kind is unknown, and unknown kinds
// never bind — the driver's default-deny rule treats it as auxiliary.
export const markNativeDelegationKind = (input: { readonly kind: string; readonly headers: Record<string, string> }): void => {
  input.headers[NATIVE_DELEGATION_KIND_HEADER] = input.kind
}

// The per-request model channel (REQ-NDEL-08): the `model.request` hook
// stamps the request's resolved native model id onto the same mutable
// headers map. A real variant composes `id#variant` — an unadvertised
// composite fails closed at the foreign catalog rather than silently
// truncating the selection. The host's canonical no-variant value is the
// literal "default" (Session.switchModel compares `variant ?? "default"`),
// which is no variant — composing `id#default` would read a fabricated
// variant into the foreign selection. Only this plugin's own hook may
// write the marker.
export const NATIVE_DELEGATION_MODEL_HEADER = "x-steward-model-id"

export const markNativeDelegationModel = (input: {
  readonly model: { readonly id: string; readonly variant?: string }
  readonly headers: Record<string, string>
}): void => {
  input.headers[NATIVE_DELEGATION_MODEL_HEADER] =
    input.model.variant === undefined || input.model.variant === "default"
      ? input.model.id
      : `${input.model.id}#${input.model.variant}`
}

// ND-35 (F1): the per-request claim provenance channel. The context hook
// stamps a fresh request id onto the request's own providerOptions (the
// same channel the consumed stamp rides); the claim row it plants records
// that id. The driver reads it back to prove which claim row belongs to
// THIS request — the only fact that separates the request's own plant
// from a rival or abandoned row on the same child. Only this plugin's own
// hook may write the key.
export const NATIVE_DELEGATION_FORK_HEADER = "x-steward-fork-session-id"

export const markNativeDelegationFork = (input: {
  readonly forkSessionID: string | undefined
  readonly headers: Record<string, string>
}): void => {
  if (input.forkSessionID !== undefined && input.forkSessionID.length > 0) {
    input.headers[NATIVE_DELEGATION_FORK_HEADER] = input.forkSessionID
  }
}

export const NATIVE_CLAIM_REQUEST_KEY = "nd-claim-request"

export const SESSION_ID_HEADER = "x-opencode-session-id"

// Host headers arrive in mixed case (`User-Agent` vs `x-opencode-session-id`);
// read them case-insensitively per HTTP semantics.
export const headerValue = (headers: Record<string, string | undefined> | undefined, name: string): string | undefined => {
  if (headers === undefined) return undefined
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== name) continue
    return bindingText(headers[key])
  }
  return undefined
}

// The request fingerprint for dedupe: a re-issued `doStream` carries a
// byte-identical prompt, while the next real user turn always has a longer
// history — identical user text on a new turn is never confused with a
// retry because the surrounding messages differ.
export const promptDigest = (prompt: LanguageModelV3Prompt): string =>
  createHash("sha256").update(JSON.stringify(prompt)).digest("hex")

// The request's own message projection — role plus joined text per row —
// for the consumed-stamp alignment check (REQ-NDEL-18). Baseline system rows
// (`role === "system"`) obey the single-source `preserveCodeMode` flag from
// `ConsumedStamp`, while lowered user-role `<system-update>` rows stay raw.
export const promptProjection = (
  prompt: LanguageModelV3Prompt,
  options?: { readonly preserveCodeMode?: boolean },
): { role: string; text: string }[] => {
  const preserveCodeMode = options?.preserveCodeMode === true
  return prompt.map((message) => {
    const raw = joinedText(message.content)
    return {
      role: message.role,
      text: message.role === "system" && !preserveCodeMode ? stripCodeModeInstructions(raw) : raw,
    }
  })
}
