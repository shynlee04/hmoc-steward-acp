// NBR-11 routing matrix, driven at the shared seam.
//
// Twelve cells = three main Harnesses (Devin, Antigravity, Claude ACP) ×
// {Devin, Antigravity, Claude ACP, named OpenCode targets including self and a
// native provider-model selection}. Each cell is driven through the SAME shared
// adapter, so a per-harness parser or a per-vendor copy would fail here.
//
// HONEST COVERAGE: this drives the seam's target validation and translation.
// Live vendor adherence (whether Devin/Antigravity/Claude ACP actually honour the
// directive on the wire) stays NOTRUN — no vendor process or prompt is used.
//
// ADR-013 / ACP-V2-01B: the custom delegation facade is quarantined. Every
// admitted target rides the host builtin `subagent`, and the Harness identity
// rides that Harness's registered delegate agent.

import { describe, expect, test } from "bun:test"

import { BRIDGE_FENCE, parseBridgeDirective } from "../src/opencode/bridge/directive"
import {
  BRIDGE_FOREIGN_TOOL,
  admit,
  type BridgeCatalog,
  type BridgeNonceIndex,
} from "../src/opencode/bridge/request"

const fence = (body: unknown): string => `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify(body)}\n\`\`\``

const HARNESSES = ["devin", "antigravity", "claude-acp"] as const

// The bound selection fact per owning Harness — the literal canonical
// `provider/model[#effort]` each confirmed catalog would mint.
const SELF_SELECTIONS = {
  devin: "devin-native/swe-2#max",
  antigravity: "antigravity-native/gemini-4-argon#high",
  "claude-acp": "claude-acp/claude-sonnet-4#high",
} as const

const catalog = (): BridgeCatalog => ({
  profiles: HARNESSES.map((harness) => ({ id: harness, provider: `${harness}-native`, internalAgent: `${harness}-delegate`, modelFamilies: [] })) as unknown as BridgeCatalog["profiles"],
  agents: [{ id: "researcher", mode: "subagent" }],
  models: [{ providerID: "anthropic", id: "claude-sonnet-4", enabled: true }],
  tools: [{ name: BRIDGE_FOREIGN_TOOL, input: {} }],
})

const index = (): BridgeNonceIndex => ({
  owner: (nonce) => (nonce === "N1" ? "ses_parent" : undefined),
  consumed: () => false,
  consume: () => {},
})

// Four target classes: Devin, Antigravity, Claude ACP, and named OpenCode targets.
// The named class is driven with three sub-cases (self, named agent, native
// provider-model selection) but is one column, so the matrix is 3 x 4 = 12.
const columns = [
  { label: "devin", bodies: [{ target: { harness: "devin" } }] },
  { label: "antigravity", bodies: [{ target: { harness: "antigravity" } }] },
  { label: "claude-acp", bodies: [{ target: { harness: "claude-acp" } }] },
  {
    label: "named-opencode",
    bodies: [
      { target: "self" },
      { target: { agent: "researcher" } },
      { target: { model: "anthropic/claude-sonnet-4" } },
    ],
  },
]

describe("NBR-11 S2 routing matrix", () => {
  test("bridge-routing-matrix-twelve-cells", () => {
    const cells: string[] = []
    for (const owner of HARNESSES) {
      for (const column of columns) {
        for (const body of column.bodies) {
          const admission = admit({
            text: fence({ capability: "delegate", nonce: "N1", ...body, prompt: "go" }),
            surface: "assistant-current",
            id: "ses_parent",
            foreignSessionID: "ses_foreign",
            harness: owner,
            record: {
              enabled: true,
              nonce: "N1",
              allowedTargets: ["self", "devin", "antigravity", "claude-acp", "agent:researcher", "anthropic/claude-sonnet-4"],
              selection: SELF_SELECTIONS[owner],
            },
            index: index(),
            catalog: catalog(),
            now: 1_000,
          })
          expect(admission.kind).toBe("admitted")
          if (admission.kind !== "admitted") return
          expect(admission.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
          const input = admission.call.input
          if (body.target === "self") {
            expect(input.agent).toBe(`${owner}-delegate`)
            expect(input.model).toBe(SELF_SELECTIONS[owner])
          }
          if (typeof body.target === "object" && "harness" in body.target) {
            expect(input.agent).toBe(`${body.target.harness}-delegate`)
            expect(input).not.toHaveProperty("model")
          }
          if (typeof body.target === "object" && "agent" in body.target) {
            expect(input).toEqual({ agent: "researcher", description: "Delegated researcher task", prompt: "go" })
          }
          if (typeof body.target === "object" && "model" in body.target) {
            expect(input).toEqual({
              agent: "general",
              description: "bridge delegate",
              prompt: "go",
              model: "anthropic/claude-sonnet-4",
            })
          }
        }
        cells.push(`${owner}->${column.label}`)
      }
    }
    expect(cells).toHaveLength(12)
    // One shared adapter for all three Harnesses: the same directive grammar.
    // ACP-V2-01B retires child-status, so the historical name decodes only as
    // the named retired refusal on every Harness.
    for (const harness of HARNESSES) {
      expect(parseBridgeDirective({
        text: fence({ capability: "child_status", nonce: "N1" }),
        surface: "assistant-current",
      })).toEqual({ kind: "unparsed", reason: "retired-capability" })
    }
    // The retired capability has no carrier and no active authority: it
    // refuses before the grant is even consulted, even when the host
    // advertises unrelated tools.
    const status = admit({
      text: fence({ capability: "child_status", nonce: "N1" }),
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: { enabled: true, nonce: "N1", allowedTargets: ["child_status"] },
      index: index(),
      catalog: { ...catalog(), tools: [{ name: "bash", input: {} }] },
      now: 1_000,
    })
    expect(status).toEqual({ kind: "unparsed", reason: "retired-capability" })
  })

  test("bridge-claude-acp-continuity-in-place", () => {
    // Claude ACP is a first-class cell, not N/A and not a separate parser: the
    // Harness identity rides its own delegate agent on the one carrier.
    for (const owner of HARNESSES) {
      const admission = admit({
        text: fence({ capability: "delegate", nonce: "N1", target: { harness: "claude-acp" }, prompt: "go" }),
        surface: "assistant-current",
        id: "ses_parent",
        foreignSessionID: "ses_foreign",
        harness: owner,
        record: { enabled: true, nonce: "N1", allowedTargets: ["claude-acp"] },
        index: index(),
        catalog: catalog(),
        now: 1_000,
      })
      expect(admission.kind).toBe("admitted")
      if (admission.kind !== "admitted") return
      expect(admission.call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
      // The declared schema is the whole transport contract: the carrier's
      // keys only, never a selector key outside the builtin.
      expect(Object.keys(admission.call.input).sort()).toEqual(["agent", "description", "prompt"])
      expect(admission.call.input.agent).toBe("claude-acp-delegate")
    }
  })
})
