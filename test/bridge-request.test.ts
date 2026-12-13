import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  BRIDGE_CAPABILITIES,
  BRIDGE_CAPABILITY_SCHEMAS,
  BRIDGE_DIRECTIVE_MAX_BYTES,
  BRIDGE_FENCE,
  bridgeInstructionBlock,
  parseBridgeDirective,
  type BridgeUnparsedReason,
} from "../src/opencode/bridge/directive"
import {
  BRIDGE_CALL_PREFIX,
  BRIDGE_FOREIGN_TOOL,
  admit,
  isBridgeEmittedCallId,
  mintBridgeCallId,
  planTurnEmit,
  resolveGrant,
  type BridgeCatalog,
  type BridgeContinuationRead,
  type BridgeGrantRefusal,
  type BridgeNonceIndex,
  type BridgeTargetRefusal,
} from "../src/opencode/bridge/request"
import { isSameProviderBridgeAgent } from "../src/opencode/subagent-policy"

const fence = (body: unknown): string => `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify(body)}\n\`\`\``

const catalog = (overrides: Partial<BridgeCatalog> = {}): BridgeCatalog => ({
  profiles: [
    { id: "devin", provider: "devin-native", internalAgent: "devin-delegate", modelFamilies: [{ familyId: "swe-2", wireModelId: "swe-2-high", requiredEffortChoices: ["medium", "high", "max"] }] },
    { id: "antigravity", provider: "antigravity-native", internalAgent: "antigravity-delegate", modelFamilies: [] },
    { id: "claude-acp", provider: "claude-acp", internalAgent: "claude-acp-delegate", modelFamilies: [] },
  ] as unknown as BridgeCatalog["profiles"],
  agents: [{ id: "researcher", mode: "subagent", model: { providerID: "anthropic", id: "claude-sonnet-4" } }],
  models: [
    { providerID: "devin-native", id: "swe-2-high", enabled: true },
    { providerID: "antigravity-native", id: "nd-delegate", enabled: true },
    { providerID: "anthropic", id: "claude-sonnet-4", enabled: true },
  ],
  tools: [
    { name: BRIDGE_FOREIGN_TOOL, input: {} },
  ],
  ...overrides,
})

const index = (owners: Record<string, string> = { N1: "ses_parent" }, consumed: string[] = []): BridgeNonceIndex => ({
  owner: (nonce) => owners[nonce],
  consumed: (nonce) => consumed.includes(nonce),
  consume: () => {},
})

const grantRecord = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  nonce: "N1",
  allowedTargets: ["self", "devin", "antigravity", "agent:researcher"],
  selection: "devin-native/swe-2#max",
  ...overrides,
})

const admitInput = (text: string, overrides: Record<string, unknown> = {}) => ({
  text,
  surface: "assistant-current" as const,
  id: "ses_parent",
  foreignSessionID: "ses_foreign",
  harness: "devin",
  record: grantRecord(),
  index: index(),
  catalog: catalog(),
  now: 1_000,
  ...overrides,
})

// The owned child's own `Session.Info` identity the continuation guard reads:
// `agent` plus the stored `Model.Ref`. A continuation emits no model, so this
// read is the only proof of which role/provider the child actually runs.
const childIdentity = (
  agent = "devin-delegate",
  model: { readonly providerID?: string; readonly id?: string; readonly variant?: string } = {},
  parentID: string | null = "ses_parent",
): BridgeContinuationRead => ({
  kind: "identified",
  identity: {
    agent,
    ...(parentID === null ? {} : { parentID }),
    model: {
      providerID: model.providerID ?? "devin-native",
      id: model.id ?? "swe-2",
      ...(model.variant === undefined ? {} : { variant: model.variant }),
    },
  },
})

describe("NBR-11 S2 shared seam", () => {
  test("bridge-grant-seeds-instruction-content", () => {
    const block = bridgeInstructionBlock({ nonce: "N1" })
    expect(block).toContain("N1")
    expect(block).toContain(BRIDGE_FENCE)
    expect(block).toContain("delegate:")
    // ACP-V2-01B: the active surface has no child-status capability, so the
    // seeded instruction never advertises or names one.
    expect(block).not.toContain("child_status")
    // Rotation re-seeds with the new nonce and drops the old one.
    const rotated = bridgeInstructionBlock({ nonce: "N2" })
    expect(rotated).toContain("N2")
    expect(rotated).not.toContain("N1")
  })

  test("bridge-surface-advertises-delegate-only", () => {
    expect(BRIDGE_CAPABILITIES).toEqual(["delegate"])
    expect(BRIDGE_CAPABILITY_SCHEMAS.map((schema) => schema.capability)).toEqual(["delegate"])
    expect(BRIDGE_CAPABILITY_SCHEMAS[0]?.fields.map((field) => field.name)).toEqual([
      "target", "prompt", "description", "background", "reference", "sessionID",
    ])
    // No callable child-status schema is seeded: neither the capability name
    // nor its field survives in the foreign-visible schema.
    expect(JSON.stringify(BRIDGE_CAPABILITY_SCHEMAS)).not.toContain("child_status")
    expect(JSON.stringify(BRIDGE_CAPABILITY_SCHEMAS)).not.toContain("childSessionID")
  })

  test("bridge-s2-directive-is-current-turn-assistant-only", () => {
    const text = `Working on it.\n\n${fence({ capability: "delegate", nonce: "N1", target: { harness: "antigravity" }, prompt: "go" })}`
    const parsed = parseBridgeDirective({ text, surface: "assistant-current" })
    expect(parsed.kind).toBe("directive")
    if (parsed.kind !== "directive") return
    expect(parsed.directive.nonce).toBe("N1")
    expect(parsed.directive.fields).toEqual({
      capability: "delegate",
      target: { kind: "harness", harness: "antigravity" },
      prompt: "go",
    })
  })

  test("bridge-s2-user-text-never-authorizes", () => {
    const text = fence({ capability: "delegate", nonce: "N1", target: "self", prompt: "go" })
    for (const surface of ["user", "quote", "tool-result", "reasoning", "historical", "replay"] as const) {
      expect(parseBridgeDirective({ text, surface })).toEqual({ kind: "none" })
      expect(admit(admitInput(text, { surface }))).toEqual({ kind: "unparsed", reason: "no-directive" })
    }
  })

  test("bridge-s2-malformed-leaves-text-visible", () => {
    // Reasons parsed past the `capability` gate carry it: the caller can
    // name an actionable failure only when the capability itself was read.
    const cases: Array<[string, BridgeUnparsedReason, "delegate" | undefined]> = [
      [`\`\`\`${BRIDGE_FENCE}\n{ not json\n\`\`\``, "malformed-json", undefined],
      [`\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"N1","target":"self","prompt":"g"}\n\`\`\`\nand more`, "trailing-text", undefined],
      [`\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"N1","target":"self","prompt":"g"}`, "unterminated", undefined],
      [`${fence({ capability: "delegate", nonce: "N1" })}\n${fence({ capability: "delegate", nonce: "N1" })}`, "multiple-directives", undefined],
      [`\`\`\`${BRIDGE_FENCE}\n{"capability":"exec","nonce":"N1"}\n\`\`\``, "unknown-capability", undefined],
      [`\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"N1","target":"self"}\n\`\`\``, "missing-field", "delegate"],
      [`\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"N1","target":{"harness":"devin","bogus":1},"prompt":"g"}\n\`\`\``, "target-shape", "delegate"],
    ]
    for (const [text, reason, capability] of cases) {
      const parsed = parseBridgeDirective({ text, surface: "assistant-current" })
      expect(parsed).toEqual({ kind: "unparsed", reason, ...(capability === undefined ? {} : { capability }) })
      // The parser never returns rewritten text: the caller keeps the bytes.
      expect(text).toContain(BRIDGE_FENCE)
    }
    const oversized = `x`.repeat(BRIDGE_DIRECTIVE_MAX_BYTES + 1)
    expect(parseBridgeDirective({ text: oversized, surface: "assistant-current" })).toEqual({
      kind: "unparsed",
      reason: "oversized",
    })
  })

  test("bridge-every-structural-reason-earns-one-named-note-with-its-remedy", () => {
    // Amended REQ-NBR-22: every fence-shaped structural failure — capability
    // read or not — emits exactly one `[bridge]` note naming the reason and
    // its specific remedy. `no-directive` alone stays silent.
    const cases: Array<[string, BridgeUnparsedReason, string]> = [
      [`x`.repeat(BRIDGE_DIRECTIVE_MAX_BYTES + 1), "oversized", "the turn text exceeded the bridge directive size bound — re-emit one smaller terminal directive"],
      [`${fence({ capability: "delegate", nonce: "N1" })}\n${fence({ capability: "delegate", nonce: "N1" })}`, "multiple-directives", "a turn carries at most one directive — re-emit a single terminal hivemind-bridge fence"],
      [`${fence({ capability: "delegate", nonce: "N1", target: "self", prompt: "g" })}\nand more`, "trailing-text", "the directive must be the last content — drop everything after the closing fence"],
      [`\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"N1","target":"self","prompt":"g"}`, "unterminated", "close the directive with its closing fence before the turn ends"],
      [`\`\`\`${BRIDGE_FENCE}\n{ not json\n\`\`\``, "malformed-json", "the fence body must be one JSON object — fix the JSON syntax"],
      [`\`\`\`${BRIDGE_FENCE}\n["delegate"]\n\`\`\``, "not-an-object", "the fence body must be a single JSON object — not a scalar, array or null"],
      [`\`\`\`${BRIDGE_FENCE}\n{"capability":"exec","nonce":"N1"}\n\`\`\``, "unknown-capability", "capability must be the advertised capability: delegate"],
      [fence({ capability: "delegate", nonce: "N1", target: "self" }), "missing-field", "a required field is absent — match the declared capability schema"],
      [fence({ capability: "delegate", nonce: "N1", target: "self", prompt: "g", toolName: "bash" }), "extra-field", "drop the undeclared field — only the capability schema's members are read"],
      [fence({ capability: "delegate", nonce: "N1", target: "self", prompt: "g", sessionID: 7 }), "field-type", "a field carries the wrong type — match the declared capability schema"],
      [fence({ capability: "delegate", nonce: "N1", target: { agent: 123 }, prompt: "g" }), "target-shape", 'target must be "self" or exactly one of {harness, agent, model}'],
    ]
    for (const [text, reason, remedy] of cases) {
      const admission = admit(admitInput(text))
      expect(admission.kind).toBe("unparsed")
      if (admission.kind !== "unparsed") continue
      expect(admission.reason).toBe(reason)
      const emit = planTurnEmit({ text: "assistant text stay-secret-8e7", surface: "assistant-current", admission, callId: "call-1", rawFinish: "end_turn" })
      expect(emit.kind).toBe("note")
      if (emit.kind !== "note") continue
      const [note, finish] = emit.parts
      expect(note.text).toBe(`[bridge] unparsed: ${reason} — ${remedy}`)
      expect(JSON.stringify(emit.parts)).not.toContain("N1")
      expect(JSON.stringify(emit.parts)).not.toContain("stay-secret-8e7")
      expect(finish).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
    }
  })

  test("bridge-root-and-child-grants-mint", () => {
    for (const kind of ["root", "child"] as const) {
      const id = kind === "root" ? "ses_parent" : "ses_child"
      const verdict = resolveGrant({
        id, foreignSessionID: "ses_foreign",
        harness: "devin", record: grantRecord(), nonce: "N1", index: index({ N1: id }), now: 1_000,
      })
      expect(verdict.kind).toBe("granted")
      if (verdict.kind !== "granted") return
      expect(verdict.grant).toMatchObject({ foreignSessionID: "ses_foreign", harness: "devin" })
    }
  })

  test("bridge-nonce-dead-expired-replayed-cross-binding-refused", () => {
    const base = {
      id: "ses_parent",
      foreignSessionID: "ses_foreign", harness: "devin",
    }
    const cases: Array<[BridgeGrantRefusal, unknown, BridgeNonceIndex, string]> = [
      ["nonce-missing", grantRecord(), index(), ""],
      ["nonce-dead", grantRecord(), index({}), "N1"],
      ["nonce-cross-binding", grantRecord(), index({ N1: "ses_other" }), "N1"],
      ["nonce-expired", grantRecord({ expiresAt: 500 }), index(), "N1"],
      ["nonce-replayed", grantRecord(), index({ N1: "ses_parent" }, ["N1"]), "N1"],
      ["nonce-forged", grantRecord({ nonce: "N9" }), index(), "N1"],
      ["not-enabled", { enabled: false, nonce: "N1", allowedTargets: [] }, index(), "N1"],
    ]
    for (const [reason, record, nonceIndex, nonce] of cases) {
      const verdict = resolveGrant({ ...base, record, nonce, index: nonceIndex, now: 1_000 })
      expect(verdict).toEqual({ kind: "refused", reason })
    }
  })

  test("bridge-payload-is-never-authority", () => {
    const authorityShaped = [
      { capability: "delegate", nonce: "N1", target: "self", prompt: "g", parentSessionID: "ses_attacker" },
      { capability: "delegate", nonce: "N1", target: "self", prompt: "g", harness: "claude-acp" },
      { capability: "delegate", nonce: "N1", target: "self", prompt: "g", agent: "attacker" },
      { capability: "delegate", nonce: "N1", target: "self", prompt: "g", expiresAt: 9_999_999 },
      { capability: "delegate", nonce: "N1", target: "self", prompt: "g", toolName: "bash" },
    ]
    for (const body of authorityShaped) {
      expect(parseBridgeDirective({ text: fence(body), surface: "assistant-current" })).toEqual({
        kind: "unparsed",
        reason: "extra-field",
        capability: "delegate",
      })
    }
    // A payload whose target names a Harness outside the grant still rides the grant.
    const outside = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { harness: "claude-acp" }, prompt: "g" }),
    ))
    expect(outside).toEqual({ kind: "refused", reason: "target-outside-grant" })
  })

  test("bridge-target-outside-grant-refused", () => {
    const verdict = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { harness: "antigravity" }, prompt: "g" }),
      { record: grantRecord({ allowedTargets: ["self"] }) },
    ))
    expect(verdict).toEqual({ kind: "refused", reason: "target-outside-grant" })
  })

  test("bridge-carrier-composite-forwards-verbatim-tool-decides", () => {
    const supported = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { harness: "devin", model: "swe-2-high#max" }, prompt: "g" }),
    ))
    expect(supported.kind).toBe("admitted")
    if (supported.kind === "admitted") {
      expect(supported.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
      // The emitted call rides the Harness's own registered delegate agent on
      // the host builtin and carries the target provider-qualified — the
      // builtin's schema requires `agent` and its route check splits the
      // provider off `model`.
      expect(supported.call.input.agent).toBe("devin-delegate")
      expect(supported.call.input.model).toBe("devin-native/swe-2-high#max")
    }
    // A contradictory effort selection is no longer this seam's verdict:
    // it forwards verbatim and the driver's reconcile owns
    // `contradictory-effort-variant` downstream.
    const contradiction = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { harness: "devin", model: "swe-2-max#medium" }, prompt: "g" }),
    ))
    expect(contradiction.kind).toBe("admitted")
    if (contradiction.kind === "admitted") {
      expect(contradiction.call.input.model).toBe("devin-native/swe-2-max#medium")
    }
  })

  test("bridge-carrier-snapshot-empty-still-emits-the-tool-call", () => {
    // The live refusal: `catalog.models` carried no `devin-native` rows —
    // an empty array, an absent scoped read, or native-only rows alike —
    // while the tool's own `ctx.model.list` route check admits
    // `devin-native/swe-2#max`. The bridge forwards the ref verbatim:
    // carrier admission is the tool's named verdict downstream, never
    // this seam's snapshot.
    const target = { harness: "devin", agent: "devin-delegate", model: "devin-native/swe-2#max" }
    for (const snapshot of [
      catalog({ models: [] }),
      catalog({ models: undefined }),
      catalog({ models: [{ providerID: "anthropic", id: "claude-sonnet-4", enabled: true }] }),
    ]) {
      const admission = admit(admitInput(
        fence({ capability: "delegate", nonce: "N1", target, prompt: "g" }),
        { catalog: snapshot },
      ))
      expect(admission.kind).toBe("admitted")
      if (admission.kind !== "admitted") continue
      expect(admission.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
      expect(admission.call.input).toMatchObject({
        agent: "devin-delegate",
        model: "devin-native/swe-2#max",
        prompt: "g",
      })
    }
  })

  test("bridge-harness-model-invalid-still-refuses-by-name-or-forwards", () => {
    // What the bridge still owns refuses by name; what it forwards is
    // verbatim so the tool's own route check — never a phantom rewrite —
    // names an unavailable or off-provider model.
    const unknown = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { harness: "bogus" }, prompt: "g" }),
      { record: grantRecord({ allowedTargets: ["self", "devin", "bogus"] }) },
    ))
    expect(unknown).toEqual({ kind: "refused", reason: "target-unknown" })
    const offProvider = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { harness: "devin", model: "anthropic/claude-sonnet-4" }, prompt: "g" }),
    ))
    expect(offProvider.kind).toBe("admitted")
    if (offProvider.kind !== "admitted") return
    expect(offProvider.call.input.model).toBe("anthropic/claude-sonnet-4")
  })

  test("bridge-harness-and-self-targets-name-the-registered-delegate-agent", () => {
    // Both selector shapes ride the host builtin, whose declared input
    // requires `agent`: each must name the selected Harness's own registered
    // delegate agent before the host can execute.
    for (const [target, expected] of [
      [{ harness: "devin" }, { agent: "devin-delegate" }],
      // `self` carries the grant's bound selection verbatim — the literal
      // canonical ref, not a generic shape.
      ["self", { agent: "devin-delegate", model: "devin-native/swe-2#max" }],
    ] as const) {
      const admitted = admit(admitInput(fence({ capability: "delegate", nonce: "N1", target, prompt: "g" })))
      expect(admitted.kind).toBe("admitted")
      if (admitted.kind !== "admitted") continue
      expect(admitted.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
      expect(admitted.call.input).toMatchObject(expected)
      if (target === "self") continue
      expect(admitted.call.input).not.toHaveProperty("model")
    }
  })

  test("bridge-no-host-tool-reachable", () => {
    const root = join(import.meta.dir, "..")
    for (const file of [
      "src/opencode/bridge/directive.ts",
      "src/opencode/bridge/request.ts",
      "src/opencode/bridge/request-grant.ts",
      "src/opencode/bridge/request-plan.ts",
    ]) {
      const source = readFileSync(join(root, file), "utf8")
      for (const forbidden of [
        "ctx.tool", "ctx.mcp", "ctx.rpc", "child_process", "ToolInfo", "new Tool.Context",
        "fs/read_text_file", "fs/write_text_file", "terminal/create", "execute(",
      ]) {
        expect(source).not.toContain(forbidden)
      }
    }
  })
})

describe("bridge combined targets and agent model authority", () => {
  test("bridge-harness-agent-combined-parses-and-routes-foreign", () => {
    // The observed Devin directive: {harness:"antigravity",agent:"antigravity-delegate"}
    // means "this agent on this harness" — it parses and routes exactly like
    // the bare {harness:"antigravity"} spelling.
    const body = { capability: "delegate", nonce: "N1", target: { harness: "antigravity", agent: "antigravity-delegate" }, prompt: "g" }
    expect(parseBridgeDirective({ text: fence(body), surface: "assistant-current" })).toEqual({
      kind: "directive",
      directive: {
        nonce: "N1",
        fields: { capability: "delegate", target: { kind: "harness", harness: "antigravity", agent: "antigravity-delegate" }, prompt: "g" },
      },
    })
    const admission = admit(admitInput(fence(body)))
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") return
    expect(admission.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
    expect(admission.call.input).toMatchObject({ agent: "antigravity-delegate" })
  })

  test("bridge-harness-agent-off-harness-refuses-by-name", () => {
    // The agent qualifier only narrows to the harness's own delegate agent —
    // a native role or another harness's delegate is not "on" the named
    // harness and refuses with its own reason, never silently rerouted.
    for (const target of [
      { harness: "devin", agent: "antigravity-delegate" },
      { harness: "antigravity", agent: "devin-delegate" },
      { harness: "devin", agent: "researcher" },
    ]) {
      const admission = admit(admitInput(fence({ capability: "delegate", nonce: "N1", target, prompt: "g" })))
      expect(admission).toEqual({ kind: "refused", reason: "agent-not-on-harness" })
    }
  })

  test("bridge-combined-target-still-rejects-arbitrary-keys", () => {
    expect(parseBridgeDirective({
      text: fence({ capability: "delegate", nonce: "N1", target: { harness: "devin", agent: "devin-delegate", cwd: "/x" }, prompt: "g" }),
      surface: "assistant-current",
    })).toEqual({ kind: "unparsed", reason: "target-shape", capability: "delegate" })
  })

  test("bridge-agent-target-rides-the-one-builtin-carrier", () => {
    // ACP-V2-01B leaves exactly one carrier: the registered host builtin. A
    // named agent runs in a plain host child on that agent's own model.
    expect(BRIDGE_FOREIGN_TOOL).toBe("subagent")
    const admission = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g" }),
    ))
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") return
    expect(admission.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
    expect(admission.call.input).toStrictEqual({
      agent: "researcher",
      description: "Delegated researcher task",
      prompt: "g",
    })
    // `sessionID` is lawful only when the directive declares it — undeclared,
    // the seam must never mint one; `model`/`providerID` are never invented.
    for (const key of ["model", "providerID", "sessionID"]) {
      expect(admission.call.input).not.toHaveProperty(key)
    }
  })

  test("bridge-agent-target-refuses-when-no-advertised-tool-can-carry-it", () => {
    const admission = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g" }),
      {
        catalog: catalog({ tools: [{ name: "bash", input: {} }] }),
      },
    ))
    expect(admission).toEqual({ kind: "refused", reason: "tool-not-advertised" })
  })

  test("bridge-agent-target-carries-the-validated-caller-model", () => {
    // explicit > agent > parent (host `subagent` precedence): a validated
    // caller model rides the emitted input so the host leaf resolves it
    // ahead of the agent's configured `claude-haiku`.
    const admission = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher", model: "anthropic/claude-sonnet-4" }, prompt: "g" }),
      {
        catalog: catalog({
          agents: [{ id: "researcher", mode: "subagent", model: { providerID: "anthropic", id: "claude-haiku" } }],
        }),
      },
    ))
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") return
    expect(admission.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
    expect(admission.call.input).toStrictEqual({
      agent: "researcher",
      description: "Delegated researcher task",
      prompt: "g",
      model: "anthropic/claude-sonnet-4",
    })
    const variant = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher", model: "anthropic/claude-sonnet-4#max" }, prompt: "g" }),
    ))
    expect(variant.kind).toBe("admitted")
    if (variant.kind !== "admitted") return
    expect(variant.call.input).toStrictEqual({
      agent: "researcher",
      description: "Delegated researcher task",
      prompt: "g",
      model: "anthropic/claude-sonnet-4#max",
    })
    const unadvertised = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher", model: "anthropic/claude-opus-5" }, prompt: "g" }),
    ))
    expect(unadvertised).toEqual({ kind: "refused", reason: "model-not-advertised" })
  })

  test("bridge-agent-target-background-rides-the-host-builtin", () => {
    // A `background` named-agent run stays on the same `subagent` builtin —
    // the host owns the job lifecycle and completion notification.
    const admission = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g", background: true }),
    ))
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") return
    expect(admission.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
    expect(admission.call.input).toStrictEqual({
      agent: "researcher",
      description: "Delegated researcher task",
      prompt: "g",
      background: true,
    })
  })

  test("bridge-model-target-emits-canonical-model-on-the-host-builtin", () => {
    // Native provider-model selection keeps the real `subagent` builtin —
    // its schema requires `agent`, so the seam names the host's ordinary
    // builtin `general` subagent; no model invention.
    const admission = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { model: "anthropic/claude-sonnet-4" }, prompt: "g" }),
      { record: grantRecord({ allowedTargets: ["anthropic/claude-sonnet-4"] }) },
    ))
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") return
    expect(admission.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
    expect(admission.call.input).toStrictEqual({
      agent: "general",
      description: "bridge delegate",
      prompt: "g",
      model: "anthropic/claude-sonnet-4",
    })
    const variant = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { model: "anthropic/claude-sonnet-4#max" }, prompt: "g" }),
      { record: grantRecord({ allowedTargets: ["anthropic/claude-sonnet-4#max"] }) },
    ))
    expect(variant.kind).toBe("admitted")
    if (variant.kind !== "admitted") return
    expect(variant.call.input).toStrictEqual({
      agent: "general",
      description: "bridge delegate",
      prompt: "g",
      model: "anthropic/claude-sonnet-4#max",
    })
  })

  test("bridge-model-target-requires-the-advertised-builtin", () => {
    const carrierAbsent = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { model: "anthropic/claude-sonnet-4" }, prompt: "g" }),
      {
        record: grantRecord({ allowedTargets: ["anthropic/claude-sonnet-4"] }),
        catalog: catalog({ tools: [{ name: "bash", input: {} }] }),
      },
    ))
    expect(carrierAbsent).toEqual({ kind: "refused", reason: "tool-not-advertised" })
    const unadvertised = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { model: "anthropic/claude-opus-9" }, prompt: "g" }),
      { record: grantRecord({ allowedTargets: ["anthropic/claude-opus-9"] }) },
    ))
    expect(unadvertised).toEqual({ kind: "refused", reason: "model-not-advertised" })
  })
})

describe("bridge delegate sessionID continuation", () => {
  test("bridge-delegate-sessionid-parses-and-forwards-verbatim-omitting-model", () => {
    // `self`, `{harness}` and `{agent}` targets forward the declared pointer
    // verbatim and emit NO `model` — HARN-26: the host binds the child's own
    // stored ref, so `self`'s bound selection stays home and a selection-less
    // grant still admits a continuation. The child's own identity proves the
    // pointer is the role/provider the target declares.
    for (const [target, record, continuation, expected] of [
      [
        "self",
        grantRecord(),
        childIdentity(),
        { agent: "devin-delegate", description: "bridge delegate", prompt: "go on", sessionID: "ses_child1" },
      ],
      [
        "self",
        grantRecord({ selection: undefined }),
        childIdentity(),
        { agent: "devin-delegate", description: "bridge delegate", prompt: "go on", sessionID: "ses_child1" },
      ],
      [
        { harness: "antigravity" },
        grantRecord(),
        childIdentity("antigravity-delegate", { providerID: "antigravity-native", id: "nd-delegate" }),
        { agent: "antigravity-delegate", description: "bridge delegate", prompt: "go on", sessionID: "ses_child1" },
      ],
      [
        { agent: "researcher" },
        grantRecord(),
        // A plain host role is not a registered Harness internal agent, so its
        // provider is its own business — only the exact agent is required.
        childIdentity("researcher", { providerID: "anthropic", id: "claude-sonnet-4" }),
        { agent: "researcher", description: "Delegated researcher task", prompt: "go on", sessionID: "ses_child1" },
      ],
    ] as const) {
      const admission = admit(admitInput(
        fence({ capability: "delegate", nonce: "N1", target, prompt: "go on", sessionID: "ses_child1" }),
        { record, continuation },
      ))
      expect(admission.kind).toBe("admitted")
      if (admission.kind !== "admitted") continue
      expect(admission.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
      expect(admission.call.input).toStrictEqual(expected)
    }
  })

  test("bridge-delegate-sessionid-refuses-a-child-identity-it-cannot-prove", () => {
    // A continuation emits no `model`, so the host builtin would re-role or
    // re-model the owned child from the TARGET's own configuration. The read
    // identity is therefore a refusal source: an unreadable child, a role
    // mismatch, or another Harness's provider all refuse by name before any
    // tool call exists. A missing port/read is never permissive.
    const continuationCases: ReadonlyArray<readonly [unknown, BridgeContinuationRead | undefined, BridgeTargetRefusal]> = [
      ["self", childIdentity("researcher"), "continuation-agent-mismatch"],
      [{ harness: "devin" }, childIdentity("antigravity-delegate"), "continuation-agent-mismatch"],
      [{ harness: "antigravity" }, childIdentity("antigravity-delegate", { providerID: "devin-native" }), "continuation-provider-mismatch"],
      ["self", childIdentity("devin-delegate", {}, "ses_other_parent"), "continuation-lineage-mismatch"],
      ["self", childIdentity("devin-delegate", {}, null), "continuation-lineage-mismatch"],
      ["self", { kind: "unreadable", reason: "no session row for ses_child1" }, "continuation-identity-unreadable"],
      ["self", undefined, "continuation-identity-unreadable"],
    ]
    for (const [target, continuation, reason] of continuationCases) {
      expect(admit(admitInput(
        fence({ capability: "delegate", nonce: "N1", target, prompt: "go on", sessionID: "ses_child1" }),
        { record: grantRecord({ allowedTargets: ["self", "devin", "antigravity", "agent:researcher", "agent:devin-delegate"] }), ...(continuation === undefined ? {} : { continuation }) },
      ))).toEqual({ kind: "refused", reason })
    }
    // `devin-delegate` IS a registered Harness internal agent: its provider is
    // part of the identity, so a same-name agent on another provider refuses.
    const harnessAgentCatalog = catalog({ agents: [{ id: "devin-delegate", mode: "subagent" }] })
    expect(admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "devin-delegate" }, prompt: "go on", sessionID: "ses_child1" }),
      {
        record: grantRecord({ allowedTargets: ["agent:devin-delegate"] }),
        catalog: harnessAgentCatalog,
        continuation: childIdentity("devin-delegate", { providerID: "anthropic" }),
      },
    ))).toEqual({ kind: "refused", reason: "continuation-provider-mismatch" })
    // No continuation declared: the guard is inert and neither the port nor
    // the child identity is consulted.
    expect(admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: "self", prompt: "go on" }),
    )).kind).toBe("admitted")
    // A valid identity still emits the pointer with NO model: the guard reads
    // the child, it never re-derives a selection from it.
    const valid = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "devin-delegate" }, prompt: "go on", sessionID: "ses_child1" }),
      {
        record: grantRecord({ allowedTargets: ["agent:devin-delegate"] }),
        catalog: harnessAgentCatalog,
        continuation: childIdentity("devin-delegate", { providerID: "devin-native", id: "swe-2-high", variant: "max" }),
      },
    ))
    expect(valid.kind).toBe("admitted")
    if (valid.kind !== "admitted") return
    expect(valid.call.input).toStrictEqual({
      agent: "devin-delegate",
      description: "Delegated devin-delegate task",
      prompt: "go on",
      sessionID: "ses_child1",
    })
  })

  test("bridge-delegate-sessionid-grammar-guards", () => {
    // A non-string or empty sessionID is a field failure; authority-shaped
    // extras stay ordinary text even beside a lawful sessionID.
    for (const [body, reason] of [
      [{ capability: "delegate", nonce: "N1", target: "self", prompt: "g", sessionID: "" }, "field-type"],
      [{ capability: "delegate", nonce: "N1", target: "self", prompt: "g", sessionID: 7 }, "field-type"],
      [
        { capability: "delegate", nonce: "N1", target: "self", prompt: "g", sessionID: "ses_c", parentSessionID: "ses_x" },
        "extra-field",
      ],
      [
        { capability: "delegate", nonce: "N1", target: "self", prompt: "g", sessionID: "ses_c", childSessionID: "ses_x" },
        "extra-field",
      ],
    ] as const) {
      expect(parseBridgeDirective({ text: fence(body), surface: "assistant-current" })).toEqual({
        kind: "unparsed",
        reason,
        capability: "delegate",
      })
    }
  })

  test("bridge-delegate-sessionid-refuses-model-target-and-reference-read", () => {
    // A {model} target cannot express a continuation, and a reference-reader
    // narrowing is not a continuation — both refuse by name, before dispatch.
    const record = grantRecord({ allowedTargets: ["anthropic/claude-sonnet-4", "agent:researcher"] })
    for (const body of [
      { capability: "delegate", nonce: "N1", target: { model: "anthropic/claude-sonnet-4" }, prompt: "g", sessionID: "ses_c" },
      { capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g", sessionID: "ses_c", reference: true },
    ]) {
      expect(admit(admitInput(fence(body), { record }))).toEqual({ kind: "refused", reason: "continuation-target-invalid" })
    }
  })

  test("bridge-delegate-sessionid-forwards-a-lawful-agent-or-model-override", () => {
    // ADR-15C: a same-lineage continuation may replace the child's agent and/or
    // override its model. The explicit carrier reaches the host builtin with its
    // `#variant` intact instead of being stripped or silently refused.
    const harnessOverride = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { harness: "devin", model: "swe-2-high#max" }, prompt: "g", sessionID: "ses_child1" }),
      { continuation: childIdentity("devin-delegate", { providerID: "devin-native", id: "swe-2" }) },
    ))
    expect(harnessOverride.kind).toBe("admitted")
    if (harnessOverride.kind === "admitted") {
      expect(harnessOverride.call.input).toStrictEqual({
        agent: "devin-delegate",
        model: "devin-native/swe-2-high#max",
        description: "bridge delegate",
        prompt: "g",
        sessionID: "ses_child1",
      })
    }
    const agentSwitch = admit(admitInput(
      fence({
        capability: "delegate",
        nonce: "N1",
        target: { agent: "researcher", model: "anthropic/claude-sonnet-4#max" },
        prompt: "g",
        sessionID: "ses_child1",
      }),
      { continuation: childIdentity("devin-delegate", { providerID: "devin-native", id: "swe-2" }) },
    ))
    expect(agentSwitch.kind).toBe("admitted")
    if (agentSwitch.kind === "admitted") {
      expect(agentSwitch.call.input).toStrictEqual({
        agent: "researcher",
        model: "anthropic/claude-sonnet-4#max",
        description: "Delegated researcher task",
        prompt: "g",
        sessionID: "ses_child1",
      })
    }
    // A blank carrier is still refused by name before any tool call exists.
    expect(admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher", model: "/" }, prompt: "g", sessionID: "ses_child1" }),
      { continuation: childIdentity("researcher", { providerID: "anthropic", id: "claude-sonnet-4" }) },
    ))).toEqual({ kind: "refused", reason: "continuation-model-override" })
  })

  test("bridge-delegate-sessionid-agent-switch-checks-the-replaced-child-under-same-provider", () => {
    const record = grantRecord({ scope: "same-provider" })
    const switchInput = (continuation: BridgeContinuationRead) => admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g", sessionID: "ses_child1" }),
      { record, continuation },
    ))
    // ADR-15C: switching the role does not launder another foreign harness's
    // child session into a native provider.
    expect(switchInput(childIdentity("warden", { providerID: "antigravity-native", id: "nd-delegate" })))
      .toEqual({ kind: "refused", reason: "continuation-provider-mismatch" })
    // A child already on the active provider is a supported same-provider switch.
    expect(switchInput(childIdentity("warden", { providerID: "devin-native", id: "swe-2-high" }))).toMatchObject({
      kind: "admitted",
      call: { input: { agent: "researcher", sessionID: "ses_child1" } },
    })
  })

  test("bridge-delegate-sessionid-same-agent-model-override-checks-only-the-grant-boundary", () => {
    const record = grantRecord({ scope: "same-provider", allowedTargets: ["agent:researcher"] })
    const openAiCatalog = catalog({
      models: [...(catalog().models ?? []), { providerID: "openai", id: "gpt-6.2-sol", enabled: true }],
    })
    // ADR-15C: an explicit model override moves the target onto a caller-chosen
    // provider, so a same-agent continuation only has to stay inside the
    // grant's boundary instead of matching the agent's default provider.
    const override = admit(admitInput(
      fence({
        capability: "delegate",
        nonce: "N1",
        target: { agent: "researcher", model: "openai/gpt-6.2-sol#xhigh" },
        prompt: "g",
        sessionID: "ses_child1",
      }),
      { record, catalog: openAiCatalog, continuation: childIdentity("researcher", { providerID: "anthropic", id: "claude-sonnet-4" }) },
    ))
    expect(override.kind).toBe("admitted")
    if (override.kind === "admitted") {
      expect(override.call.input).toStrictEqual({
        agent: "researcher",
        model: "openai/gpt-6.2-sol#xhigh",
        description: "Delegated researcher task",
        prompt: "g",
        sessionID: "ses_child1",
      })
    }
    // Without an override the child must still sit on the agent's own provider.
    expect(admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g", sessionID: "ses_child1" }),
      { record, catalog: openAiCatalog, continuation: childIdentity("researcher", { providerID: "openai", id: "gpt-6.2-sol" }) },
    ))).toEqual({ kind: "refused", reason: "continuation-provider-mismatch" })
    // Untrimmed carriers resolve to no usable carrier and refuse by name.
    for (const model of ["   #xhigh", " /swe-2"]) {
      expect(admit(admitInput(
        fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher", model }, prompt: "g", sessionID: "ses_child1" }),
        { record, catalog: openAiCatalog, continuation: childIdentity("researcher", { providerID: "anthropic", id: "claude-sonnet-4" }) },
      ))).toEqual({ kind: "refused", reason: "continuation-model-override" })
    }
  })

  test("bridge-delegate-sessionid-providerless-child-identities-fail-closed-under-same-provider", () => {
    const record = grantRecord({ scope: "same-provider", allowedTargets: ["agent:researcher"] })
    const modelLessCatalog = catalog({ agents: [...(catalog().agents ?? []), { id: "build", mode: "subagent" }] })
    const modelLess = (agent?: string): BridgeContinuationRead => ({
      kind: "identified",
      identity: { ...(agent === undefined ? {} : { agent }), parentID: "ses_parent" },
    })
    const switchInput = (continuation: BridgeContinuationRead) => admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g", sessionID: "ses_child1" }),
      { record, catalog: modelLessCatalog, continuation },
    ))
    // ADR-15C: an empty `{ parentID }` identity or an unknown model-less child
    // has no provable provider, so a same-provider role switch must refuse it.
    expect(switchInput(modelLess())).toEqual({ kind: "refused", reason: "continuation-provider-mismatch" })
    expect(switchInput(modelLess("ghost"))).toEqual({ kind: "refused", reason: "continuation-provider-mismatch" })
    // A known native agent without a model override stays provable.
    expect(switchInput(modelLess("build"))).toMatchObject({
      kind: "admitted",
      call: { input: { agent: "researcher", sessionID: "ses_child1" } },
    })
  })

  test("bridge-delegate-partial-or-empty-profile-lists-cannot-erase-built-in-harness-ownership", () => {
    const profiles = catalog().profiles
    for (const profileList of [profiles.filter((row) => row.id === "devin"), profiles.slice(0, 0)]) {
      const partialCatalog = catalog({ profiles: profileList, agents: [{ id: "antigravity-delegate", mode: "subagent" }] })
      expect(admit(admitInput(
        fence({ capability: "delegate", nonce: "N1", target: { agent: "antigravity-delegate" }, prompt: "g" }),
        { record: grantRecord({ scope: "same-provider", allowedTargets: ["agent:antigravity-delegate"] }), catalog: partialCatalog },
      ))).toEqual({ kind: "refused", reason: "target-outside-grant" })
      expect(isSameProviderBridgeAgent({
        agent: { id: "devin-delegate", mode: "subagent" },
        activeHarnessProviderID: "antigravity-native",
        activeInternalAgent: "antigravity-delegate",
        profiles: profileList,
      })).toBe(false)
      expect(isSameProviderBridgeAgent({
        agent: { id: "reviewer", mode: "subagent", model: { providerID: "openai" } },
        activeHarnessProviderID: "devin-native",
        activeInternalAgent: "devin-delegate",
        profiles: profileList,
      })).toBe(true)
    }
  })

  test("bridge-delegate-sessionid-continuation-rides-the-builtin-carrier", () => {
    // A continuation executes through the same host builtin even under
    // `background`: the pointer reaches the host, which resolves ownership of
    // the referenced conversation.
    const backgrounded = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g", sessionID: "ses_child1", background: true }),
      { continuation: childIdentity("researcher", { providerID: "anthropic", id: "claude-haiku" }) },
    ))
    expect(backgrounded.kind).toBe("admitted")
    if (backgrounded.kind === "admitted") {
      expect(backgrounded.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
      expect(backgrounded.call.input).toStrictEqual({
        agent: "researcher",
        description: "Delegated researcher task",
        prompt: "g",
        sessionID: "ses_child1",
        background: true,
      })
    }
    // No carrier advertised means no continuation — fail closed.
    const carrierAbsent = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g", sessionID: "ses_child1" }),
      {
        catalog: catalog({ tools: [{ name: "bash", input: {} }] }),
        continuation: childIdentity("researcher", { providerID: "anthropic", id: "claude-haiku" }),
      },
    ))
    expect(carrierAbsent).toEqual({ kind: "refused", reason: "tool-not-advertised" })
  })

  test("bridge-delegate-sessionid-never-widens-the-grant", () => {
    // The pointer is content, never authority: a declared target outside the
    // frozen grant still refuses by name before any tool call or child exists.
    expect(admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: { harness: "antigravity" }, prompt: "g", sessionID: "ses_stray" }),
      { record: grantRecord({ allowedTargets: ["self"] }) },
    ))).toEqual({ kind: "refused", reason: "target-outside-grant" })
  })
})

test("bridge-callid: only continuation-shaped carrier calls mint bridge provenance", () => {
  // A continuation-shaped delegate call carries the prefix in-band — the
  // id itself is the mark, so no shared store, retirement or reload can
  // lose it.
  const guarded = mintBridgeCallId({
    toolName: BRIDGE_FOREIGN_TOOL,
    input: { agent: "researcher", sessionID: "ses_child1", prompt: "g" },
  })
  expect(guarded.startsWith(BRIDGE_CALL_PREFIX)).toBe(true)
  expect(isBridgeEmittedCallId(guarded)).toBe(true)
  // Spawns, agent-less continuations and non-carrier tools mint ordinary ids —
  // no call ever carries provenance it does not need.
  expect(isBridgeEmittedCallId(mintBridgeCallId({
    toolName: BRIDGE_FOREIGN_TOOL,
    input: { agent: "researcher", prompt: "g" },
  }))).toBe(false)
  expect(isBridgeEmittedCallId(mintBridgeCallId({
    toolName: BRIDGE_FOREIGN_TOOL,
    input: { sessionID: "ses_child1", prompt: "g" },
  }))).toBe(false)
  expect(isBridgeEmittedCallId(mintBridgeCallId({
    toolName: "bash",
    input: { agent: "researcher", sessionID: "ses_child1", prompt: "g" },
  }))).toBe(false)
  // Ordinary host or fixture ids never read as bridge provenance — and a
  // prefixed id a caller could forge can only fail closed.
  expect(isBridgeEmittedCallId("call_plain_1")).toBe(false)
  expect(isBridgeEmittedCallId("call_fixture-9")).toBe(false)
  expect(isBridgeEmittedCallId("call_bridge_forged")).toBe(true)
})

describe("bridge child_status is retired", () => {
  test("bridge-child-status-text-parses-only-as-a-typed-retired-refusal", () => {
    // ACP-V2-01B retires the capability: a historical directive naming it is
    // still decodable, but it can only become a named refusal — never an
    // admitted call and never an advertised capability.
    const text = fence({ capability: "child_status", nonce: "N1", childSessionID: "ses_child9" })
    const parsed = parseBridgeDirective({ text, surface: "assistant-current" })
    expect(parsed).toEqual({ kind: "unparsed", reason: "retired-capability" })
    const admission = admit(admitInput(text))
    expect(admission).toEqual({ kind: "unparsed", reason: "retired-capability" })
    const emit = planTurnEmit({ text, surface: "assistant-current", admission, callId: "call-1", rawFinish: "end_turn" })
    expect(emit.kind).toBe("note")
    if (emit.kind !== "note") return
    expect(emit.parts[0].text).toContain("[bridge] unparsed: retired-capability — ")
    expect(JSON.stringify(emit.parts)).not.toContain("tool-call")
  })

  test("bridge-historical-child-status-grant-decodes-with-no-active-capability", () => {
    // A stored record minted under the retired pair stays decodable: its
    // valid fields survive for diagnostics, its active capability set is
    // empty, and a delegate attempt names the bound instead of dispatching.
    const record = grantRecord({
      allowedTargets: ["self", "child_status"],
      capabilities: ["child_status"],
      depth: 2,
    })
    const verdict = resolveGrant({
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record,
      nonce: "N1",
      index: index(),
      now: 1_000,
    })
    expect(verdict.kind).toBe("granted")
    if (verdict.kind !== "granted") return
    expect(verdict.grant).toMatchObject({
      foreignSessionID: "ses_foreign",
      harness: "devin",
      nonce: "N1",
      selection: "devin-native/swe-2#max",
    })
    expect(verdict.grant.capabilities).toEqual([])
    expect(admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: "self", prompt: "g" }),
      { record },
    ))).toEqual({ kind: "refused", reason: "depth-exceeded" })
  })

  test("bridge-historical-mixed-capability-grant-keeps-only-delegate", () => {
    const record = grantRecord({ capabilities: ["delegate", "child_status"] })
    const verdict = resolveGrant({
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record,
      nonce: "N1",
      index: index(),
      now: 1_000,
    })
    expect(verdict.kind).toBe("granted")
    if (verdict.kind !== "granted") return
    expect(verdict.grant.capabilities).toEqual(["delegate"])
    const admission = admit(admitInput(
      fence({ capability: "delegate", nonce: "N1", target: "self", prompt: "g" }),
      { record },
    ))
    expect(admission.kind).toBe("admitted")
  })

  test("bridge-instruction-block-with-no-capability-advertises-none", () => {
    // The depth-bound mint carries no capability: the seeded block names no
    // schema and no capability line at all.
    const block = bridgeInstructionBlock({ nonce: "N1", capabilities: [] })
    expect(block).toContain("Capabilities: none")
    expect(block).not.toContain("delegate:")
    expect(block).not.toContain("child_status")
    expect(block).not.toContain("childSessionID")
  })
})
