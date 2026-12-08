/**
 * NBR-11 / REQ-NBR-22: the `S2` typed-directive leg, shared verbatim by Devin
 * and Antigravity. This module is a pure parser. It owns no transport,
 * no authority and no side effect: it decides only whether a piece of foreign
 * text is a complete, terminal `hivemind-bridge` directive of the owning
 * session's current assistant turn, and says why not when it is not.
 *
 * Every non-`assistant-current` surface — a user prompt, a code quote, a tool
 * result, reasoning, an older turn, a replay — is `none`. The caller keeps the
 * bytes visible; this module never rewrites, strips or hides text.
 */

export const BRIDGE_FENCE = "hivemind-bridge"

/**
 * A named, configurable bound, not a spec constant: the largest assistant text
 * this leg will look at for a directive. Reported with its default; nothing
 * depends on the exact number beyond the acceptance's "oversized text stays
 * visible with one unparsed note".
 */
export const BRIDGE_DIRECTIVE_MAX_BYTES = 64 * 1024

export const BRIDGE_CAPABILITIES = ["delegate"] as const
export type BridgeCapability = (typeof BRIDGE_CAPABILITIES)[number]

export type BridgeSurface =
  | "assistant-current"
  | "user"
  | "quote"
  | "tool-result"
  | "reasoning"
  | "historical"
  | "replay"

/**
 * The delegation target grammar. It reuses the registered delegate surface's own
 * vocabulary (`harness`, `agent`, `model`) rather than inventing a new address
 * syntax: `"self"`, or exactly one selector (`harness` | `agent` | `model`) with
 * an optional `model` modifier for `harness` and `agent`.
 */
export type BridgeTarget =
  | { readonly kind: "self" }
  | { readonly kind: "harness"; readonly harness: string; readonly agent?: string; readonly model?: string }
  | { readonly kind: "agent"; readonly agent: string; readonly model?: string }
  | { readonly kind: "model"; readonly model: string }

/** The canonical target address used for the grant check and for provenance. */
export const targetAddress = (target: BridgeTarget): string => {
  switch (target.kind) {
    case "self":
      return "self"
    case "harness":
      return target.model === undefined ? target.harness : `${target.harness}/${target.model}`
    case "agent":
      return target.model === undefined ? `agent:${target.agent}` : `agent:${target.agent}/${target.model}`
    case "model":
      return target.model
  }
}

export type BridgeDelegateFields = {
  readonly capability: "delegate"
  readonly target: BridgeTarget
  readonly prompt: string
  readonly description?: string
  readonly background?: boolean
  /**
   * MH-47: opt into strict reference-reader admission. Narrowing content
   * only — it requests a qualified read-only host-native role child and is
   * never forwarded onto the child input, never a grant.
   */
  readonly reference?: boolean
  /**
   * NBR-11 continuation: the owned host child `ses_*` id to continue instead
   * of spawning a new one. A pointer, never authority — the grant check stays
   * on the declared target and owned-child verification stays the downstream
   * tool's. Refused on `{model}` targets and beside `reference: true`; ADR-15C
   * lets a same-lineage continuation replace the child `agent` and/or override
   * its `model` instead of keeping the spawned role.
   */
  readonly sessionID?: string
}

export interface BridgeDirective {
  /** Verbatim correlation data. Possession is never permission. */
  readonly nonce: string
  readonly fields: BridgeDelegateFields
}

export type BridgeUnparsedReason =
  | "no-directive"
  | "oversized"
  | "multiple-directives"
  | "trailing-text"
  | "unterminated"
  | "malformed-json"
  | "not-an-object"
  | "unknown-capability"
  /** ACP-V2-01B: a historical `child_status` body decodes only as this refusal. */
  | "retired-capability"
  | "missing-field"
  | "extra-field"
  | "field-type"
  | "target-shape"

export type BridgeParse =
  | { readonly kind: "none" }
  | { readonly kind: "unparsed"; readonly reason: BridgeUnparsedReason; readonly capability?: BridgeCapability }
  | { readonly kind: "directive"; readonly directive: BridgeDirective }

const NONE: BridgeParse = { kind: "none" }
const unparsed = (reason: BridgeUnparsedReason, capability?: BridgeCapability): BridgeParse =>
  ({ kind: "unparsed", reason, ...(capability === undefined ? {} : { capability }) })

/**
 * Authority-shaped members are never part of the grammar. A payload that names a
 * parent session, an expiry, a tool name or a second nonce is not a directive:
 * it stays ordinary text and has zero effect.
 */
const DELEGATE_KEYS = ["capability", "nonce", "target", "prompt", "description", "background", "reference", "sessionID"] as const
const DELEGATE_KEY_SET: ReadonlySet<string> = new Set(DELEGATE_KEYS)
const TARGET_KEYS = ["harness", "agent", "model"] as const
const TARGET_KEY_SET: ReadonlySet<string> = new Set(TARGET_KEYS)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseTarget = (value: unknown): { readonly ok: true; readonly target: BridgeTarget } | { readonly ok: false } => {
  if (value === "self") return { ok: true, target: { kind: "self" } }
  if (!isRecord(value)) return { ok: false }
  for (const key of Object.keys(value)) {
    if (!TARGET_KEY_SET.has(key)) return { ok: false }
  }
  const harness = value.harness
  const agent = value.agent
  const model = value.model
  if (model !== undefined && (typeof model !== "string" || model.trim() === "")) return { ok: false }
  const selectors = [harness !== undefined, agent !== undefined, model !== undefined].filter(Boolean).length
  if (selectors === 0) return { ok: false }
  if (harness !== undefined) {
    if (typeof harness !== "string" || harness === "") return { ok: false }
    if (agent !== undefined && (typeof agent !== "string" || agent === "")) return { ok: false }
    return {
      ok: true,
      target: {
        kind: "harness",
        harness,
        ...(agent === undefined ? {} : { agent }),
        ...(model === undefined ? {} : { model }),
      },
    }
  }
  if (agent !== undefined) {
    if (typeof agent !== "string" || agent === "") return { ok: false }
    return { ok: true, target: { kind: "agent", agent, ...(model === undefined ? {} : { model }) } }
  }
  if (typeof model !== "string" || model === "") return { ok: false }
  return { ok: true, target: { kind: "model", model } }
}

const readFields = (body: Record<string, unknown>): BridgeParse => {
  const capability = body.capability
  // ACP-V2-01B retires the child-status capability: a historical stored
  // directive that names it stays a typed refusal, never active authority.
  if (capability === "child_status") return unparsed("retired-capability")
  if (capability !== "delegate") return unparsed("unknown-capability")
  for (const key of Object.keys(body)) {
    if (!DELEGATE_KEY_SET.has(key)) return unparsed("extra-field", capability)
  }
  // The capability is read from here on, so every later grammar failure can
  // name it and become an actionable note instead of silent prose.
  const invalid = (reason: BridgeUnparsedReason): BridgeParse => unparsed(reason, capability)
  const nonce = body.nonce
  if (typeof nonce !== "string" || nonce === "") return invalid("missing-field")
  const parsedTarget = parseTarget(body.target)
  if (!parsedTarget.ok) return invalid(body.target === undefined ? "missing-field" : "target-shape")
  if (typeof body.prompt !== "string") return invalid("missing-field")
  if (body.description !== undefined && typeof body.description !== "string") return invalid("field-type")
  if (body.background !== undefined && typeof body.background !== "boolean") return invalid("field-type")
  if (body.reference !== undefined && typeof body.reference !== "boolean") return invalid("field-type")
  // An empty sessionID must never pass: downstream reads "" as absent and
  // would silently spawn where the caller declared a continuation.
  if (body.sessionID !== undefined && (typeof body.sessionID !== "string" || body.sessionID === "")) return invalid("field-type")
  return {
    kind: "directive",
    directive: {
      nonce,
      fields: {
        capability,
        target: parsedTarget.target,
        prompt: body.prompt,
        ...(body.description === undefined ? {} : { description: body.description }),
        ...(body.background === undefined ? {} : { background: body.background }),
        ...(body.reference === undefined ? {} : { reference: body.reference }),
        ...(body.sessionID === undefined ? {} : { sessionID: body.sessionID }),
      },
    },
  }
}

/**
 * Whether `text` is a complete, terminal `hivemind-bridge` directive.
 *
 * `surface` is the caller's provenance classification for the text. Only the
 * owning foreign session's current assistant turn is eligible; every other
 * surface short-circuits to `none` before the bytes are even inspected.
 */
// REQ-NBR-29 narrows "never hides" to parsing: this parser always reads the
// whole assistant-current text, while `createFenceHold` withholds the fence
// from the presentation stream.
export const parseBridgeDirective = (input: {
  readonly text: string
  readonly surface: BridgeSurface
}): BridgeParse => {
  if (input.surface !== "assistant-current") return NONE
  if (input.text.length > BRIDGE_DIRECTIVE_MAX_BYTES) return unparsed("oversized")
  const lines = input.text.split("\n")
  const opens = lines.filter((line) => line.trimEnd() === `\`\`\`${BRIDGE_FENCE}`).length
  if (opens === 0) return NONE
  if (opens > 1) return unparsed("multiple-directives")
  const open = lines.findIndex((line) => line.trimEnd() === `\`\`\`${BRIDGE_FENCE}`)
  let close = -1
  for (let index = open + 1; index < lines.length; index += 1) {
    if (lines[index]?.trimEnd() === "```") {
      close = index
      break
    }
  }
  if (close === -1) return unparsed("unterminated")
  if (lines.slice(close + 1).some((line) => line.trim() !== "")) return unparsed("trailing-text")
  let parsed: unknown
  try {
    parsed = JSON.parse(lines.slice(open + 1, close).join("\n"))
  } catch {
    return unparsed("malformed-json")
  }
  if (!isRecord(parsed)) return unparsed("not-an-object")
  return readFields(parsed)
}

/**
 * The foreign-visible capability schema. One capability, nothing else: no
 * host tool name, no executor, no `fs/*`, no `terminal/*`, no MCP surface.
 */
export interface BridgeCapabilitySchema {
  readonly capability: BridgeCapability
  readonly fields: readonly { readonly name: string; readonly type: string; readonly required: boolean }[]
}

export const BRIDGE_CAPABILITY_SCHEMAS: readonly BridgeCapabilitySchema[] = [
  {
    capability: "delegate",
    fields: [
      { name: "target", type: '"self" | {harness, agent?, model?} | {agent, model?} | {model}', required: true },
      { name: "prompt", type: "string", required: true },
      { name: "description", type: "string", required: false },
      { name: "background", type: "boolean", required: false },
      { name: "reference", type: "boolean", required: false },
      { name: "sessionID", type: "string", required: false },
    ],
  },
]

/**
 * The one-time bridge-instruction block delivered as ordinary prompt content on
 * grant enablement and re-delivered verbatim whenever the nonce rotates. It
 * carries grammar, the advertised capability schema and the correlation nonce —
 * it is content and correlation only, never authority.
 */
export const bridgeInstructionBlock = (input: {
  readonly nonce: string
  readonly capabilities?: readonly BridgeCapability[]
  readonly availableAgents?: readonly string[]
  readonly scope?: "all" | "same-provider"
}): string => {
  const capabilities = input.capabilities ?? BRIDGE_CAPABILITIES
  const schemas = BRIDGE_CAPABILITY_SCHEMAS.filter((schema) => capabilities.includes(schema.capability))
  const availableAgents = input.availableAgents?.filter((agent) => agent.trim() !== "") ?? []
  return [
    "## hivemind bridge (S2)",
    "",
    "Emit at most one directive per turn, as the final content of your reply, in",
    `exactly this fenced block (the fence info string is \`${BRIDGE_FENCE}\`):`,
    "",
    `\`\`\`${BRIDGE_FENCE}`,
    '{"capability": "...", "nonce": "...", ...fields}',
    "```",
    "",
    `Correlation nonce (send verbatim): ${input.nonce}`,
    "",
    ...(schemas.length === 0
      ? [
        "Capabilities: none — delegation is unavailable from this session.",
        "",
      ]
      : [
        "Capabilities:",
        ...schemas.flatMap((schema) => [
          `  ${schema.capability}:`,
          ...schema.fields.map((field) => `    ${field.name}${field.required ? "" : "?"}: ${field.type}`),
        ]),
        "",
        ...(availableAgents.length === 0
          ? []
          : [
            "OpenCode subagents callable via this bridge (use target {\"agent\": \"<id>\"}, not vendor subagent tools):",
            ...availableAgents.map((agent) => `  - ${agent}`),
            ...(input.scope === "same-provider"
              ? ["Scope: same-provider only — cross-provider or cross-harness targets are refused."]
              : []),
            "",
          ]),
        'An {agent:<id>} delegate with "reference": true asks for a qualified',
        "read-only host-native role child for declared-reference reads; refused",
        "requests name reference-roots-unavailable in the visible result.",
        "",
        '"sessionID" continues an owned direct child of this session instead',
        "of spawning a new one; it may replace the child's \"agent\" and/or",
        'override its "model", while a {model} target or "reference": true',
        "refuses it.",
        "",
      ]),
    "Anything after the closing fence, a second directive, or a malformed body is",
    "ordinary text: it stays visible and has no effect.",
  ].join("\n")
}

/**
 * REQ-NBR-29: the presentation-side hold for a bound session's streamed
 * assistant text. Text streams through until a line opens with (a prefix of)
 * the `hivemind-bridge` fence opener; a full opener at a line start is a
 * candidate and everything from it onward is held until the caller drains it
 * at the turn's finish or cancel boundary. Parsing never reads this buffer —
 * the directive parser still sees the whole assistant-current text.
 */
const OPENER = `\`\`\`${BRIDGE_FENCE}`

export interface HeldFence {
  readonly text: string
  readonly candidate: boolean
}

export interface FenceHold {
  readonly push: (chunk: string) => string
  readonly drain: () => HeldFence
}

export const createFenceHold = (): FenceHold => {
  let held = ""
  let candidate = false
  let midLine = false
  const push = (chunk: string): string => {
    if (candidate) {
      held += chunk
      return ""
    }
    let out = ""
    for (const char of chunk) {
      if (candidate) {
        held += char
        continue
      }
      if (midLine) {
        out += char
        if (char === "\n") midLine = false
        continue
      }
      const line = held + char
      if (OPENER.startsWith(line)) {
        held = line
        candidate = line === OPENER
        continue
      }
      out += line
      held = ""
      midLine = !line.endsWith("\n")
    }
    return out
  }
  const drain = (): HeldFence => {
    const result = { text: held, candidate }
    held = ""
    candidate = false
    midLine = false
    return result
  }
  return { push, drain }
}
