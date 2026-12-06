import type { LanguageModelV3CallOptions, LanguageModelV3Message } from "@ai-sdk/provider"
import { NATIVE_CONSUMED_KEY, joinedText } from "../../src/opencode/native-inputs"
import type { ConsumedKind } from "../../src/opencode/native-inputs"

// SIMULATED native input identity — test-only fixture, never production
// fabrication. The real host stamps genuine durable `msg_*` ids through the
// `context` hook; here ids are assigned by explicit prompt-position
// identity: the same ordered role+text row keeps its simulated id across
// calls (so a same-invocation re-issue dedups), while a changed or new
// position earns a fresh `msg_sim_*` — mirroring how the host's rows would
// differ between a retry and a genuinely new input.
//
// Wire-shape honesty (ND-28): the leading `role:"system"` prompt row is the
// epoch baseline — the wire gives it no durable id, so it is never a stamped
// row. A lowered `<system-update>` artifact is a `role:"user"` prompt row
// with no stamped row either; a test declares those positions through
// `unstamped` and the fixture mirrors them into the ordered `system`
// projection — declared positions, never envelope-matching derivation.
export interface SimulatedInputOverrides {
  readonly ids?: ReadonlyArray<string | undefined>
  readonly kinds?: ReadonlyArray<ConsumedKind | undefined>
  readonly role?: { readonly agent: string; readonly system: string; readonly updates?: readonly string[] }
  // Prompt positions carrying no stamped row (lowered artifacts). Their
  // user-role texts default the ordered `system` projection entries.
  readonly unstamped?: readonly number[]
  // Explicit ordered wire-projection texts — permuted, dangling or tampered
  // stamps declare this instead of deriving from `unstamped` positions.
  readonly system?: readonly string[]
  // The listing-evidence state the hook would have produced; absent keeps
  // the legacy field-absent posture for migration tests.
  readonly evidence?: "verified" | "unverified"
  // ND-34: per-position modeled post-assembly text — the `unsupportedMedia`
  // rewrite the hook computes for a media-bearing row. Stamped only when
  // set; the wire row's actual text comes from the prompt as always.
  readonly wire?: ReadonlyArray<string | undefined>
}

// The product's own prompt projection — never a fixture-local copy. The
// `LanguageModelV3Message["content"]` union flows in uncast: a `role:"system"`
// baseline row carries a bare string, every other role carries part arrays.
const text = (message: LanguageModelV3Message): string => joinedText(message.content)

export const simulatedNativeIds = (provider = "devin") => {
  const sigs: string[] = []
  const ids: string[] = []
  let seq = 0
  const stamp = (prompt: readonly LanguageModelV3Message[], overrides: SimulatedInputOverrides = {}) => {
    const unstamped = new Set(overrides.unstamped ?? [])
    // The stamped baseline mirrors the real context hook: it is this
    // request's own leading `role:"system"` wire row through the same
    // product projection — not a hand-repeated literal. An explicit
    // `role.system` override still wins (misalignment tests need it).
    const derived = prompt[0]?.role === "system" ? text(prompt[0]) : ""
    const role = overrides.role ?? { agent: "devin-delegate", system: derived }
    return {
      v: 1 as const,
      ...(overrides.evidence === undefined ? {} : { evidence: overrides.evidence }),
      rows: prompt.flatMap((message, index) => {
        if (message.role === "system" || unstamped.has(index)) return []
        const rowText = text(message)
        const sig = `${message.role}\0${rowText}`
        if (sigs[index] !== sig) {
          sigs[index] = sig
          ids[index] = `msg_sim_${seq++}`
        }
        return [{
          id: overrides.ids?.[index] ?? ids[index]!,
          kind: overrides.kinds?.[index] ?? (message.role === "user" ? "user" as const : "other" as const),
          text: rowText,
          ...(overrides.wire?.[index] === undefined ? {} : { wire: overrides.wire[index] }),
        }]
      }),
      system: (overrides.system ?? prompt.flatMap((message, index) => unstamped.has(index) && message.role === "user" ? [text(message)] : []))
        .map((entry) => ({ text: entry })),
      role: { agent: role.agent, system: role.system, updates: [...(role.updates ?? [])] },
    }
  }
  const providerOptions = (prompt: readonly LanguageModelV3Message[], overrides?: SimulatedInputOverrides): LanguageModelV3CallOptions["providerOptions"] => ({
    [provider]: {
      [NATIVE_CONSUMED_KEY]: stamp(prompt, overrides),
    },
  })
  const call = (call: LanguageModelV3CallOptions, overrides?: SimulatedInputOverrides): LanguageModelV3CallOptions => ({
    ...call,
    providerOptions: providerOptions(call.prompt, overrides),
  })
  return { stamp, providerOptions, call }
}

// ND-37: the single canonical `<native-delivery>` envelope every delivered
// prompt text carries — one JSON body inside the lone ACP text block so a
// foreign model can tell prior context and still-owed inputs apart from the
// current instruction. Role/operator sections sit OUTSIDE the wrapper (head);
// bridge-result continuations sit AFTER it (tail). Row text can never forge
// the markers: a real newline inside a row is JSON-escaped in the body, so
// `<native-delivery>\n` and `\n</native-delivery>` occur only at the true
// boundaries. A flat join has no envelope and fails here, loudly.
export interface NativeDeliveryRow {
  readonly id: string
  readonly kind: string
  readonly text: string
  readonly name?: string
}

export interface NativeDeliveryBody {
  readonly form: string
  readonly note: string
  readonly transcript?: readonly NativeDeliveryRow[]
  readonly pending: readonly NativeDeliveryRow[]
  readonly latest?: string
}

export interface SplitDelivery {
  readonly head: string
  readonly body: NativeDeliveryBody
  readonly tail: string
}

export const splitDelivery = (text: string): SplitDelivery => {
  const open = text.indexOf("<native-delivery>\n")
  const close = text.indexOf("\n</native-delivery>", open === -1 ? 0 : open)
  if (open === -1 || close === -1) {
    throw new Error(`expected one <native-delivery> envelope, got flat text: ${JSON.stringify(text)}`)
  }
  const rawHead = text.slice(0, open)
  const rawTail = text.slice(close + "\n</native-delivery>".length)
  if (rawHead.includes("<native-delivery") || rawTail.includes("<native-delivery")) {
    throw new Error(`more than one <native-delivery> marker in delivered text: ${JSON.stringify(text)}`)
  }
  return {
    head: rawHead.endsWith("\n\n") ? rawHead.slice(0, -2) : rawHead,
    body: JSON.parse(text.slice(open + "<native-delivery>\n".length, close)) as NativeDeliveryBody,
    tail: rawTail.startsWith("\n\n") ? rawTail.slice(2) : rawTail,
  }
}

// The delivered row sequence the pre-envelope flat join used to assert —
// transcript rows then pending rows in order, empty-text rows dropped exactly
// as the old parts filter dropped them. Lets migrated assertions keep their
// literal expectations while the envelope shape is pinned separately.
export const deliveryRowTexts = (text: string): string[] =>
  [...(splitDelivery(text).body.transcript ?? []), ...splitDelivery(text).body.pending]
    .flatMap((row) => (row.text === "" ? [] : [row.text]))

// One shared identity for files that only need "a fresh simulated native
// id per new prompt row" — cursor identity is per test store, so the shared
// sequence cannot leak between tests. Drivers configured with the
// production `devin` Provider key take the second binding; the historical
// `devin-native` alias stamps only the tests that drive the alias facade.
const shared = simulatedNativeIds()
export const nativeProviderOptions = shared.providerOptions
export const stampCall = shared.call
const sharedNative = simulatedNativeIds("devin")
export const nativeProviderOptionsNative = sharedNative.providerOptions
export const stampCallNative = sharedNative.call
