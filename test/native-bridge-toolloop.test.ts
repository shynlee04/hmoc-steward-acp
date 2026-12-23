// NBR-11 tool loop at the REAL registered tool map.
//
// The fixture mints its own plugin Context and runs the plugin's real
// registration, then captures the actual registered tool entries. The
// "dispatcher double" stands in for the host's tool executor: it resolves the
// seam's emitted tool call against that captured map and mints the tool
// context itself. This is FIXTURE PROOF, not a live-host or vendor-runtime
// proof: no foreign ACP process, no vendor prompt and no network call runs.
//
// ADR-013 / ACP-V2-01B: the custom delegation facade is quarantined. The
// bridge's only carrier is the host builtin `subagent`, so the seam may
// assume that builtin's declared schema and nothing else.

import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import plugin from "../index"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { BRIDGE_FENCE } from "../src/opencode/bridge/directive"
import {
  BRIDGE_FOREIGN_TOOL,
  admit,
  createBridgePending,
  planTurnEmit,
  type BridgeCatalog,
  type BridgeContinuationRead,
  type BridgeNonceIndex,
} from "../src/opencode/bridge/request"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { NATIVE_CONSUMED_KEY, planDelivery, readBridgeResults } from "../src/opencode/native-inputs"
import { fakeEngineSpawn } from "./support/engine"
import { nativeProviderOptionsNative } from "./support/native-inputs"
import { rootParentage, verifiedChildParentage } from "./support/parentage"
import { devinProfile } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { admitHostDouble } from "./support/plugin-host"

type Context = Parameters<typeof plugin.setup>[0]
type Editor = Parameters<Parameters<Context["tool"]["transform"]>[0]>[0]
type Tool = NonNullable<ReturnType<Editor["get"]>>

// The host builtin whose name every delegate target must resolve to: the
// quarantined facade registered its own tool, so a carrier by any other name
// is not on the active surface.
const HOST_SUBAGENT = "subagent"

// The host builtin's execute contract, copied from pinned host source
// (`packages/core/src/tool/plugin/subagent.ts`): the fields the real execute
// reads — the emitted input's declared schema keys and the host-minted
// context's sessionID/agent pair the assert consumes.
type SubagentInput = {
  readonly agent: string
  readonly description: string
  readonly prompt: string
  readonly model?: string
  readonly sessionID?: string
  readonly background?: boolean
}

type SubagentToolFixture = {
  readonly name: string
  readonly description: string
  readonly input: unknown
  readonly output: unknown
  readonly options: { readonly permission?: string; readonly codemode?: boolean }
  readonly execute: (
    input: unknown,
    context: { sessionID: string; agent: string },
  ) => Promise<{ output: { sessionID: string; status: string; output: string } }>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// The builtin's declared input keys — the whole transport contract. The host
// validates the emitted input against this schema before dispatching execute;
// a key outside it (`harness`, a facade-era selector) is not transport.
const SUBAGENT_INPUT_KEYS: readonly string[] = ["agent", "description", "prompt", "model", "sessionID", "background"]

const subagentInput = (raw: unknown): SubagentInput => {
  if (!isRecord(raw)) throw new Error("emitted input is not an object")
  const { agent, description, prompt, model, sessionID, background } = raw
  if (typeof agent !== "string") throw new Error("emitted input missing string agent")
  if (typeof description !== "string") throw new Error("emitted input missing string description")
  if (typeof prompt !== "string") throw new Error("emitted input missing string prompt")
  if (model !== undefined && typeof model !== "string") throw new Error("emitted input has a non-string model")
  if (sessionID !== undefined && typeof sessionID !== "string") throw new Error("emitted input has a non-string sessionID")
  if (background !== undefined && typeof background !== "boolean") throw new Error("emitted input has a non-boolean background")
  return {
    agent, description, prompt,
    ...(model === undefined ? {} : { model }),
    ...(sessionID === undefined ? {} : { sessionID }),
    ...(background === undefined ? {} : { background }),
  }
}

const undeclaredInputKeys = (raw: unknown): string[] =>
  isRecord(raw) ? Object.keys(raw).filter((key) => !SUBAGENT_INPUT_KEYS.includes(key)) : []

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const host = async (opts?: {
  readonly permissionAssert?: (input: {
    readonly sessionID: string
    readonly agent: string
    readonly action: string
    readonly resource: string
  }) => Promise<void>
}) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-loop-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const data = new Map<string, unknown>()
  const tools = new Map<string, Tool>()
  const providers = new Map<string, { provider: Record<string, unknown>; models: Map<string, Record<string, unknown>> }>()
  const agents = new Map<string, Record<string, unknown>>([
    ["build", { id: "build", mode: "primary" }],
    ["researcher", { id: "researcher", mode: "subagent", model: { providerID: "anthropic", id: "claude-sonnet-4" } }],
  ])
  const sessions = new Map<string, Record<string, unknown>>()
  const order: string[] = []
  const permissionCalls: { sessionID: string; agent: string; action: string; resource: string }[] = []
  const subagentInputs: SubagentInput[] = []

  const undoable = async (mutate: (add: (restore: () => void) => void) => void) => {
    const restores: Array<() => void> = []
    mutate((restore) => restores.push(restore))
    return { dispose: async () => { for (const restore of restores.splice(0).reverse()) restore() } }
  }

  // The bridge's only carrier is the host's own builtin `subagent` entry, so
  // the host double must already have registered it. The stub carries the
  // builtin's execute contract copied from pinned host source:
  // `permission.assert` runs INSIDE execute with the host-minted context —
  // action `subagent` (the tool's own name; there is no facade permission
  // override), resource the resolved child agent id — strictly before
  // `ctx.session.create`. An `ask` is answered by the host-owned card;
  // `allow_once` mints no standing grant, `deny` throws and no child session
  // exists.
  const subagentTool: SubagentToolFixture = {
    name: HOST_SUBAGENT,
    description: "Spawns an agent in a child session to work on the specified task.",
    input: {
      type: "object",
      required: ["agent", "description", "prompt"],
      properties: {
        agent: { type: "string" }, description: { type: "string" }, prompt: { type: "string" },
        model: { type: "string" }, sessionID: { type: "string" }, background: { type: "boolean" },
      },
    },
    output: {
      type: "object",
      required: ["sessionID", "status", "output"],
      properties: { sessionID: { type: "string" }, status: { enum: ["completed", "running"] }, output: { type: "string" } },
    },
    options: { codemode: false },
    execute: async (raw, context) => {
      const input = subagentInput(raw)
      subagentInputs.push(input)
      const assertInput = {
        sessionID: context.sessionID,
        agent: context.agent,
        action: "subagent",
        resource: input.agent,
      }
      permissionCalls.push(assertInput)
      order.push(`assert:${assertInput.action}:${assertInput.resource}`)
      await opts?.permissionAssert?.(assertInput)
      order.push(`create:${assertInput.resource}`)
      return { output: { sessionID: "ses_unused", status: "completed", output: "" } }
    },
  }
  tools.set(HOST_SUBAGENT, subagentTool as unknown as Tool)

  const bin = join(dir, "harness-bin")
  writeFileSync(bin, "#!/bin/sh\nexit 0\n")
  chmodSync(bin, 0o755)

  const context = {
    app: { name: "opencode", version: "2.1.4" },
    location: { directory: dir },
    options: { harnesses: { devin: { bin }, antigravity: { bin } } },
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, value) },
      remove: async (key: string) => { data.delete(key) },
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    tool: {
      transform: async (fn: (editor: unknown) => void) => undoable((add) => {
        fn({
          get: (name: string) => tools.get(name),
          add: (tool: Tool) => {
            const prior = tools.get(tool.name)
            tools.set(tool.name, tool)
            add(() => { if (prior === undefined) tools.delete(tool.name); else tools.set(tool.name, prior) })
          },
        })
      }),
      hook: async () => undoable(() => {}),
    },
    provider: {
      transform: async (fn: (editor: unknown) => void) => undoable((add) => fn({
        get: (id: string) => providers.get(id),
        add: (row: { info: Record<string, unknown>; models: Record<string, unknown>[] }) => {
          const id = String(row.info.id)
          const prior = providers.get(id)
          providers.set(id, { provider: row.info, models: new Map(row.models.map((m) => [String(m.id), m])) })
          add(() => { if (prior === undefined) providers.delete(id); else providers.set(id, prior) })
        },
        models: {
          set: (providerID: string, models: Record<string, unknown>[]) => {
            const row = providers.get(providerID) ?? { provider: { id: providerID }, models: new Map<string, Record<string, unknown>>() }
            row.models = new Map(models.map((m) => [String(m.id), m]))
            providers.set(providerID, row)
          },
        },
      })),
      get: async ({ providerID }: { providerID: string }) => ({ data: providers.get(providerID)?.provider }),
    },
    model: { list: async () => ({ data: [...providers.values()].flatMap((row) => [...row.models.values()]) }) },
    agent: {
      transform: async (fn: (editor: unknown) => void) => undoable((add) => {
        fn({
          get: (id: string) => agents.get(id),
          update: (id: string, mutate: (row: Record<string, unknown>) => void) => {
            const prior = agents.has(id) ? structuredClone(agents.get(id)) : undefined
            add(() => { if (prior === undefined) agents.delete(id); else agents.set(id, prior) })
            const row = agents.get(id) ?? { id, mode: "primary" }
            mutate(row)
            agents.set(id, row)
          },
        })
      }),
      get: async ({ agentID }: { agentID: string }) => ({ data: agents.get(agentID) }),
      list: async () => ({ data: [...agents.values()] }),
    },
    aisdk: { hook: async () => undoable(() => {}) },
    session: {
      interrupt: async () => ({ interrupted: true }),
      get: async ({ sessionID }: { sessionID: string }) => {
        const row = sessions.get(sessionID)
        if (row === undefined) throw new Error(`Session not found: ${sessionID}`)
        return row
      },
      context: async () => [],
      hook: async () => undoable(() => {}),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<never>> => {
            if (signal.aborted) return { done: true, value: undefined }
            await new Promise<void>((resolve) => {
              const wake = () => { signal.removeEventListener("abort", wake); resolve() }
              signal.addEventListener("abort", wake, { once: true })
            })
            return { done: true, value: undefined }
          },
        }),
      }),
    },
  } as unknown as Context

  admitHostDouble(context)
  const cleanup = await plugin.setup(context)
  cleanups.push(() => cleanup?.())
  return { tools, providers, agents, sessions, order, permissionCalls, subagentInputs, subagentTool }
}

describe("NBR-11 S2 tool loop over the real registered map", () => {
  test("bridge-real-tool-host-minted-context", async () => {
    const fixture = await host()
    // The seam's carrier IS the host builtin: the plugin registers no
    // delegation facade, only the read-only diagnostic tool alongside `subagent`.
    expect(BRIDGE_FOREIGN_TOOL).toBe(HOST_SUBAGENT)
    const registered = [...fixture.tools.keys()]
    expect(registered).toEqual([HOST_SUBAGENT, "hmoc_steward_doctor"])

    const catalog: BridgeCatalog = {
      profiles: [devinProfile, antigravityProfile],
      agents: [{ id: "researcher", mode: "subagent" }],
      models: [...fixture.providers.values()].flatMap((row) =>
        [...row.models.values()].map((model) => ({
          providerID: String(model.providerID ?? row.provider.id),
          id: String(model.id),
          enabled: true,
        })),
      ),
      tools: registered.map((name) => ({ name, input: fixture.tools.get(name)?.input })),
    }

    const admission = admit({
      text: `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce: "N1", target: "self", prompt: "go" })}\n\`\`\``,
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: { enabled: true, nonce: "N1", allowedTargets: ["self"], selection: "devin/swe-2#max" },
      index: { owner: (nonce) => (nonce === "N1" ? "ses_parent" : undefined), consumed: () => false, consume: () => {} },
      catalog,
      now: 1_000,
    })
    expect(admission.kind).toBe("admitted")

    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-1", rawFinish: "stop" })
    if (emit.kind !== "emit") throw new Error("expected emit")
    const [call] = emit.parts
    expect(call.toolName).toBe(HOST_SUBAGENT)
    expect(call.input).toMatchObject({ agent: "devin-delegate", model: "devin/swe-2#max" })
    // The dispatcher executes what the host validated: the declared schema.
    expect(subagentInput(call.input).agent).toBe("devin-delegate")

    // The dispatcher double resolves the call against the REAL registered map
    // and mints the tool context itself — the seam carried neither.
    const dispatch = (part: typeof call) => {
      const definition = fixture.tools.get(part.toolName)
      if (definition === undefined) return { kind: "unadvertised" as const, toolName: part.toolName }
      return { kind: "dispatched" as const, toolName: definition.name, contextMinted: true }
    }
    const outcome = dispatch(call)
    expect(outcome).toEqual({ kind: "dispatched", toolName: BRIDGE_FOREIGN_TOOL, contextMinted: true })
    // An unadvertised tool name is refused, not executed.
    expect(dispatch({ ...call, toolName: "bash" })).toEqual({ kind: "unadvertised", toolName: "bash" })

    const pending = createBridgePending()
    pending.record({ callId: "call-1", capability: "delegate", target: "self", turn: 1, state: "pending" })
    const plan = bridgeResultPlan([
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "call-1", toolName: BRIDGE_FOREIGN_TOOL, output: { type: "text", value: "child-ok" } },
        ],
      } as LanguageModelV3Message,
    ], pending)
    expect(plan.kind).toBe("deliver")
    if (plan.kind === "deliver") expect(plan.bridgeCalls).toEqual(["call-1"])
  })

  // REQ-NBR-24 live-defect repair: a `harness` delegate target emits the host
  // builtin `subagent` call, whose declared schema requires `agent`. The seam
  // resolves the Harness's own registered delegate agent — the row this setup
  // minted — and the requested model rides provider-qualified so the child's
  // own model carries the Harness identity. The retired facade's selector
  // keys are not part of that schema.
  test("bridge-harness-target-emits-schema-valid-delegate-agent-call", async () => {
    const fixture = await host()
    const delegate = fixture.tools.get(BRIDGE_FOREIGN_TOOL)
    expect(delegate).toBeDefined()
    // The registered entry IS the host builtin: one carrier, no facade.
    expect(Object.is(delegate, fixture.subagentTool)).toBe(true)
    const schema = delegate!.input as {
      readonly required?: readonly string[]
      readonly properties?: Record<string, unknown>
    }
    // Fixture proof the registered schema is the builtin's.
    expect(schema.required).toEqual(expect.arrayContaining(["agent", "description", "prompt"]))
    // The agent id the seam resolves is the row registration itself minted.
    expect(fixture.agents.get(devinProfile.internalAgent)).toMatchObject({ mode: "subagent" })
    expect(fixture.agents.get(antigravityProfile.internalAgent)).toMatchObject({ mode: "subagent" })

    const bridgeCatalog: BridgeCatalog = {
      profiles: [devinProfile, antigravityProfile],
      agents: [{ id: "researcher", mode: "subagent" }],
      models: [
        { providerID: devinProfile.provider, id: devinProfile.sentinelModel, enabled: true },
        { providerID: devinProfile.provider, id: "swe-2-high", enabled: true },
        { providerID: antigravityProfile.provider, id: "gemini-4-argon", enabled: true },
      ],
      tools: [...fixture.tools.keys()].map((name) => ({ name, input: fixture.tools.get(name)?.input })),
    }
    const nonceIndex: BridgeNonceIndex = {
      owner: (nonce) => (nonce === "N1" ? "ses_parent" : undefined),
      consumed: () => false,
      consume: () => {},
    }
    const admitDelegate = (target: unknown, allowedTargets: readonly string[]) =>
      admit({
        text: `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce: "N1", target, prompt: "go" })}\n\`\`\``,
        surface: "assistant-current",
        id: "ses_parent",
        foreignSessionID: "ses_foreign",
        harness: "devin",
        record: { enabled: true, nonce: "N1", allowedTargets, selection: "devin/swe-2#max" },
        index: nonceIndex,
        catalog: bridgeCatalog,
        now: 1_000,
      })

    // The proven live shapes: Devin carrier+effort, the Antigravity
    // harness-target whose emission errored on the missing `agent`, and the
    // self target that rides the grant's bound selection verbatim.
    for (const [target, expected] of [
      [
        { harness: "devin", model: "swe-2-high#max" },
        { agent: "devin-delegate", model: "devin/swe-2-high#max" },
      ],
      [
        { harness: "antigravity", model: "gemini-4-argon#high" },
        { agent: "antigravity-delegate", model: "antigravity/gemini-4-argon#high" },
      ],
      [
        "self",
        { agent: "devin-delegate", model: "devin/swe-2#max" },
      ],
    ] as const) {
      const admission = admitDelegate(target, ["self", "devin", "antigravity", "agent:researcher"])
      expect(admission.kind).toBe("admitted")
      if (admission.kind !== "admitted") continue
      const emit = planTurnEmit({
        text: "x",
        surface: "assistant-current",
        admission,
        callId: `call-${expected.agent}`,
        rawFinish: "stop",
      })
      if (emit.kind !== "emit") throw new Error("expected emit")
      const [call] = emit.parts
      expect(call.toolName).toBe(HOST_SUBAGENT)
      // The host validates the emitted input against the builtin's declared
      // schema before execute: every required key present, and nothing
      // outside the declared set. The Harness identity rides the child
      // agent's own model, not a facade-era `harness` selector.
      const emitted = subagentInput(call.input)
      for (const key of schema.required ?? []) expect(Object.hasOwn(emitted, key)).toBe(true)
      expect(undeclaredInputKeys(call.input)).toEqual([])
      expect(emitted).toMatchObject(expected)
      expect(emitted.prompt).toBe("go")
    }
  })

  test("bridge-harness-outside-grant-emits-one-note-and-other-selectors-verbatim", async () => {
    const fixture = await host()
    const bridgeCatalog: BridgeCatalog = {
      profiles: [devinProfile],
      agents: [{ id: "researcher", mode: "subagent" }],
      models: [],
      tools: [...fixture.tools.keys()].map((name) => ({ name, input: fixture.tools.get(name)?.input })),
    }
    const nonceIndex: BridgeNonceIndex = {
      owner: (nonce) => (nonce === "N1" ? "ses_parent" : undefined),
      consumed: () => false,
      consume: () => {},
    }
    const admitDelegate = (target: unknown, allowedTargets: readonly string[]) =>
      admit({
        text: `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce: "N1", target, prompt: "go" })}\n\`\`\``,
        surface: "assistant-current",
        id: "ses_parent",
        foreignSessionID: "ses_foreign",
        harness: "devin",
        record: { enabled: true, nonce: "N1", allowedTargets, selection: "devin/swe-2#max" },
        index: nonceIndex,
        catalog: bridgeCatalog,
        now: 1_000,
      })
    const emitFor = (admission: ReturnType<typeof admitDelegate>, callId: string) =>
      planTurnEmit({ text: "x", surface: "assistant-current", admission, callId, rawFinish: "stop" })

    // A harness target outside the frozen grant refuses before any tool
    // call exists: one visible note names the reason, zero tool parts.
    const refused = admitDelegate({ harness: "antigravity" }, ["self"])
    expect(refused).toEqual({ kind: "refused", reason: "target-outside-grant" })
    const refusedEmit = emitFor(refused, "call-refused")
    expect(refusedEmit.kind).toBe("note")
    if (refusedEmit.kind === "note") expect(refusedEmit.parts[0].text).toContain("target-outside-grant")

    // `self` names the registered delegate agent the builtin's schema
    // requires; the explicit `agent` selector below rides the same entry.
    const selfAdmission = admitDelegate("self", ["self"])
    if (selfAdmission.kind !== "admitted") throw new Error("expected admitted")
    const selfEmit = emitFor(selfAdmission, "call-self")
    if (selfEmit.kind !== "emit") throw new Error("expected emit")
    expect(selfEmit.parts[0].toolName).toBe(HOST_SUBAGENT)
    expect(selfEmit.parts[0].input).toStrictEqual({
      agent: "devin-delegate",
      model: "devin/swe-2#max",
      description: "bridge delegate",
      prompt: "go",
    })

    // A named `agent` target rides the same builtin, which runs the agent in
    // a plain host child on that agent's own model. The emitted call carries
    // no model.
    const agentAdmission = admitDelegate({ agent: "researcher" }, ["agent:researcher"])
    if (agentAdmission.kind !== "admitted") throw new Error("expected admitted")
    const agentEmit = emitFor(agentAdmission, "call-agent")
    if (agentEmit.kind !== "emit") throw new Error("expected emit")
    expect(agentEmit.parts[0].toolName).toBe(HOST_SUBAGENT)
    expect(agentEmit.parts[0].input).toStrictEqual({
      agent: "researcher",
      description: "Delegated researcher task",
      prompt: "go",
    })
  })

  // explicit > agent > parent (host `subagent` precedence): a validated
  // caller model rides the emitted input — the host leaf resolves it ahead
  // of the agent's own configured model, never validate-and-drop.
  test("bridge-agent-target-carries-explicit-model-through-the-real-emit", async () => {
    const fixture = await host()
    const catalog: BridgeCatalog = {
      profiles: [devinProfile],
      agents: [{ id: "researcher", mode: "subagent" }],
      models: [{ providerID: "anthropic", id: "claude-sonnet-4", enabled: true }],
      tools: [...fixture.tools.keys()].map((name) => ({ name, input: fixture.tools.get(name)?.input })),
    }
    const admission = admit({
      text: `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce: "N1", target: { agent: "researcher", model: "anthropic/claude-sonnet-4" }, prompt: "go" })}\n\`\`\``,
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: { enabled: true, nonce: "N1", allowedTargets: ["agent:researcher/anthropic/claude-sonnet-4"] },
      index: { owner: (nonce) => (nonce === "N1" ? "ses_parent" : undefined), consumed: () => false, consume: () => {} },
      catalog,
      now: 1_000,
    })
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") return
    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-m1", rawFinish: "stop" })
    if (emit.kind !== "emit") throw new Error("expected emit")
    const [call] = emit.parts
    expect(call.toolName).toBe(HOST_SUBAGENT)
    expect(call.input).toStrictEqual({
      agent: "researcher",
      description: "Delegated researcher task",
      prompt: "go",
      model: "anthropic/claude-sonnet-4",
    })
    // The declared schema is the transport contract: the builtin's keys only.
    expect(subagentInput(call.input).model).toBe("anthropic/claude-sonnet-4")
  })

  // NBR-11 continuation: the seam forwards the declared `sessionID` pointer
  // verbatim and emits no `model` (HARN-26 — the host binds the child's own
  // stored ref). The builtin owns continuation: the pointer reaches it
  // unchanged and the host resolves ownership of the referenced conversation.
  test("bridge-sessionid-continuation-forwards-the-builtin-pointer-with-no-model", async () => {
    const fixture = await host()
    const bridgeCatalog: BridgeCatalog = {
      profiles: [devinProfile],
      agents: [{ id: "researcher", mode: "subagent" }],
      models: [{ providerID: devinProfile.provider, id: devinProfile.sentinelModel, enabled: true }],
      tools: [...fixture.tools.keys()].map((name) => ({ name, input: fixture.tools.get(name)?.input })),
    }
    const admission = admit({
      text: `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce: "N1", target: "self", prompt: "continue it", sessionID: "ses_previous" })}\n\`\`\``,
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: { enabled: true, nonce: "N1", allowedTargets: ["self"], selection: "devin/swe-2#max" },
      index: { owner: (nonce) => (nonce === "N1" ? "ses_parent" : undefined), consumed: () => false, consume: () => {} },
      catalog: bridgeCatalog,
      now: 1_000,
      // The referenced child's own identity: the guard proves the pointer is
      // the Harness's own delegate role before the call exists.
      continuation: {
        kind: "identified",
        identity: { agent: devinProfile.internalAgent, parentID: "ses_parent", model: { providerID: devinProfile.provider, id: "swe-2" } },
      },
    })
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") throw new Error("expected admitted")
    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-cont", rawFinish: "stop" })
    if (emit.kind !== "emit") throw new Error("expected emit")
    const [call] = emit.parts
    expect(call.toolName).toBe(HOST_SUBAGENT)
    // The builtin's declared keys are the whole input: `sessionID` rides,
    // `model` does not (the stored ref wins), and no facade key survives.
    expect(subagentInput(call.input)).toStrictEqual({
      agent: "devin-delegate",
      description: "bridge delegate",
      prompt: "continue it",
      sessionID: "ses_previous",
    })

    // Drive the host contract the dispatcher would: the pointer arrives
    // verbatim, and the pre-action `subagent` assert still runs first.
    const context = { sessionID: "ses_parent", agent: "build" }
    await fixture.subagentTool.execute(call.input, context)
    expect(fixture.subagentInputs.at(-1)?.sessionID).toBe("ses_previous")
    expect(fixture.subagentInputs.at(-1)?.model).toBeUndefined()
    expect(fixture.order).toEqual(["assert:subagent:devin-delegate", "create:devin-delegate"])
  })
})

// ---------------------------------------------------------------------------
// Whole-path driver seam: real registered language-model doStream -> native
// driver -> scripted fake ACP wire. The fake echoes the seeded nonce back as
// the S2 terminal directive, exactly what a compliant foreign model does.
// ---------------------------------------------------------------------------

const DRIVER_CHILD = "ses_bridge_child_01"
const DRIVER_PARENT = "ses_bridge_parent01"

const driverScope: NativeRoleScope = { kind: "resolved", agent: "devin-delegate", rules: [{ action: "*", resource: "*", effect: "allow" }] }

const driverCatalog = (allowedNames: readonly string[] = [HOST_SUBAGENT]) => async (): Promise<BridgeCatalog> => ({
  profiles: [devinProfile],
  agents: [{ id: "researcher", mode: "subagent" }],
  models: [],
  tools: allowedNames.map((name) => ({ name, input: {} })),
})

interface WireFrame {
  readonly direction: "in" | "out"
  readonly msg?: { readonly method?: string; readonly params?: Record<string, unknown> }
}

const wireLog = (path: string): WireFrame[] =>
  readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as WireFrame)

const wireMethods = (path: string): string[] =>
  wireLog(path).filter((f) => f.direction === "in" && f.msg?.method !== undefined).map((f) => f.msg!.method!)

const wirePrompts = (path: string): Record<string, unknown>[] =>
  wireLog(path).filter((f) => f.direction === "in" && f.msg?.method === "session/prompt").map((f) => f.msg!.params ?? {})

const makeBridgeDriver = (options: {
  readonly log: string
  readonly store: NativeDelegationStore
  readonly bridge?: boolean | "same-provider" | "same-provider-auto"
  readonly catalog?: () => Promise<BridgeCatalog>
  readonly root?: boolean
  readonly roleScope?: () => Promise<NativeRoleScope>
  readonly journal?: (entry: Record<string, unknown>) => void
  readonly env?: Record<string, string>
  readonly continuation?: (sessionID: string) => Promise<BridgeContinuationRead>
}): NativeDelegationDriver => {
  const driver = createNativeDelegationDriver({
    profile: devinProfile,
    roleScope: options.roleScope ?? (async () => driverScope),
    cwd: process.cwd(),
    storage: options.store,
    spawnEngine: fakeEngineSpawn({
      env: { ...(options.env ?? {}), FAKE_ACP_LOG: options.log, FAKE_ACP_INITIAL_MODE: "accept-edits" },
    }),
    sessionParentage: options.root === true ? rootParentage : verifiedChildParentage(DRIVER_PARENT),
    ...(options.bridge === undefined ? {} : { bridge: options.bridge }),
    ...(options.catalog === undefined ? {} : { bridgeCatalog: options.catalog }),
    ...(options.journal === undefined ? {} : { bridgeJournal: options.journal }),
    ...(options.continuation === undefined ? {} : { bridgeContinuation: options.continuation }),
  })
  cleanups.push(async () => { await driver.close().catch(() => { }) })
  return driver
}

const memoryStore = (): NativeDelegationStore & { readonly data: Map<string, unknown> } => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
}

const driverHeaders = (sessionID: string): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-parent-session-id": DRIVER_PARENT,
  "x-parent-session-id": DRIVER_PARENT,
  "x-session-affinity": DRIVER_PARENT,
  "x-opencode-session": DRIVER_PARENT,
  "x-opencode-project": "/tmp/nb",
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
})

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const assistantMsg = (text: string): LanguageModelV3Message => ({ role: "assistant", content: [{ type: "text", text }] })

const toolResultMsg = (toolCallId: string, output: unknown): LanguageModelV3Message => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId, toolName: BRIDGE_FOREIGN_TOOL, output } as never],
})

// The production continuation carrier: `readBridgeResults` projects the AI-SDK
// prompt's tool-result parts and `planDelivery` delivers only owned+pending
// identities as `<bridge-result>` text on the same foreign session. The stamp
// and row projection are the trivially-aligned fixture — every row consumed.
const bridgeResultPlan = (messages: LanguageModelV3Message[], pending: ReturnType<typeof createBridgePending>) =>
  planDelivery({
    stamp: {
      v: 1,
      rows: [{ id: "m1", kind: "user", text: "u" }],
      system: [],
      role: { agent: "a", system: "", updates: [] },
    },
    prompt: [{ role: "user", text: "u" }],
    delivered: ["m1"],
    bridge: {
      results: readBridgeResults(messages),
      pending: (callId) => pending.pending(callId) !== undefined,
      owned: (toolName) => toolName === BRIDGE_FOREIGN_TOOL,
    },
  })

const driverCall = (prompt: LanguageModelV3Message[], sessionID = DRIVER_CHILD): LanguageModelV3CallOptions => ({
  prompt,
  headers: driverHeaders(sessionID),
  providerOptions: nativeProviderOptionsNative(prompt),
})

// A verified-history consumed stamp for fresh-trajectory paths (the switch
// admission's `planSeed` refuses without it); the model header carries the
// selection the switch verdict reads.
const seededStamp = (
  rows: readonly { readonly id: string; readonly kind: "user" | "other"; readonly text: string }[],
  history: readonly { readonly id: string; readonly kind: "user" | "assistant" | "compaction" | "skill" | "shell"; readonly text: string }[],
): Record<string, unknown> => ({
  v: 1,
  rows,
  system: [],
  evidence: "verified",
  role: { agent: "devin-delegate", system: "", updates: [] },
  history,
})

const seededBridgeCall = (
  prompt: LanguageModelV3Message[],
  stamp: Record<string, unknown>,
  model?: string,
): LanguageModelV3CallOptions => ({
  prompt,
  headers: { ...driverHeaders(DRIVER_CHILD), ...(model === undefined ? {} : { "x-steward-model-id": model }) },
  providerOptions: { "devin": { [NATIVE_CONSUMED_KEY]: stamp } } as never,
})

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (; ;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const newLogPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "nb-loop-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, "wire.log")
}

describe("NBR-11 S2 bridge through the real driver seam", () => {
  test("bridge-tool-call-emitted-at-finish-on-admitted-directive", async () => {
    const log = newLogPath()
    const driver = makeBridgeDriver({ log, store: memoryStore(), bridge: true, catalog: driverCatalog() })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    // The bridge call is the host-executed one: `providerExecuted` unset.
    const call = parts.find(
      (p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL && (p as { providerExecuted?: boolean }).providerExecuted === undefined,
    )
    expect(call).toBeDefined()
    expect(parts.find((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "tool-calls" } })
  })

  test("bridge-result-continues-same-foreign-session-and-chains", async () => {
    const log = newLogPath()
    const driver = makeBridgeDriver({ log, store: memoryStore(), bridge: true, catalog: driverCatalog() })
    const first = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const callId = (first.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL) as { toolCallId: string }).toolCallId
    const promptsBefore = wirePrompts(log).length

    // The host executed the tool and replays the result on the next request.
    const second = await collect(
      (
        await driver.doStream(
          driverCall([
            userMsg("delegating parent"),
            { role: "assistant", content: [{ type: "text", text: "bridge turn" }] },
            toolResultMsg(callId, { type: "text", value: "child done" }),
          ]),
        )
      ).stream,
    )
    const prompts = wirePrompts(log)
    expect(prompts.length).toBe(promptsBefore + 1)
    const delivered = JSON.stringify(prompts.at(-1))
    expect(delivered).toContain("bridge-result")
    expect(delivered).toContain(callId)
    // Same foreign conversation: exactly one session/new across both calls.
    expect(wireMethods(log).filter((m) => m === "session/new").length).toBe(1)
    expect(wireMethods(log)).not.toContain("session/load")

    // The continuation turn's own directive emits a fresh call identity.
    const secondCall = second.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL) as { toolCallId?: string } | undefined
    expect(secondCall).toBeDefined()
    expect(secondCall!.toolCallId).not.toBe(callId)
  })

  test("bridge-unknown-stale-or-foreign-result-delivers-nothing", async () => {
    const log = newLogPath()
    const driver = makeBridgeDriver({ log, store: memoryStore(), bridge: true, catalog: driverCatalog() })
    await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const promptsBefore = wirePrompts(log).length
    const parts = await collect(
      (
        await driver.doStream(
          driverCall([
            userMsg("delegating parent"),
            toolResultMsg("call_not_mine", { type: "text", value: "foreign" }),
          ]),
        )
      ).stream,
    )
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL)).toBeUndefined()
    // An unowned result row never reaches the foreign session as a prompt.
    expect(wirePrompts(log).length).toBe(promptsBefore)
  })

  test("bridge-disabled-binding-keeps-pre-bridge-behaviour", async () => {
    const log = newLogPath()
    const driver = makeBridgeDriver({ log, store: memoryStore(), catalog: driverCatalog() })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL)).toBeUndefined()
    expect(parts.find((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
  })

  // REQ-NBR-26: pending calls are owned by the binding incarnation that
  // emitted them. Retire+recreate the same key: a late result for the dead
  // incarnation's call can never deliver into the new foreign session,
  // while the new incarnation's own call still correlates under a fresh id.
  test("bridge-dead-incarnation-result-never-delivers-to-recreated-key", async () => {
    const log = newLogPath()
    const store = memoryStore()
    const driver = makeBridgeDriver({ log, store, bridge: true, catalog: driverCatalog() })
    const first = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const deadCall = first.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL) as { toolCallId: string }

    await store.remove(`bindings/${DRIVER_CHILD}`)
    const second = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const liveCall = second.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL) as { toolCallId: string }
    expect(liveCall.toolCallId).not.toBe(deadCall.toolCallId)

    const promptsBefore = wirePrompts(log).length
    await collect(
      (
        await driver.doStream(
          driverCall([userMsg("delegating parent"), toolResultMsg(deadCall.toolCallId, { type: "text", value: "dead incarnation" })]),
        )
      ).stream,
    )
    expect(wirePrompts(log).length).toBe(promptsBefore)

    const livePromptsBefore = wirePrompts(log).length
    await collect(
      (
        await driver.doStream(
          driverCall([userMsg("delegating parent"), toolResultMsg(liveCall.toolCallId, { type: "text", value: "live incarnation" })]),
        )
      ).stream,
    )
    const prompts = wirePrompts(log)
    expect(prompts.length).toBe(livePromptsBefore + 1)
    const delivered = JSON.stringify(prompts.at(-1))
    expect(delivered).toContain("bridge-result")
    expect(delivered).toContain(liveCall.toolCallId)
    expect(delivered).not.toContain(deadCall.toolCallId)
    expect(wireMethods(log).filter((m) => m === "session/new").length).toBe(2)
  })

  // REQ-NBR-26 promotion path: a fresh trajectory's seeded turn emits under
  // the pending-switch key and promotes to the canonical key at ack. ND-54
  // made the advertised model change in-place, so the fresh mint here rides
  // its named fallback — a transient config-write failure converts the
  // admission to the seeded switch. The pending call must follow the winning
  // conversation — its result still delivers — while the replaced
  // trajectory's dead call can never answer into it.
  test("bridge-promotion-carries-the-pending-call-to-the-canonical-key", async () => {
    const log = newLogPath()
    const store = memoryStore()
    const driver = makeBridgeDriver({ log, store, bridge: true, catalog: driverCatalog(), env: { FAKE_ACP_SET_FAIL_ONCE: "1" } })
    const first = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const deadCall = first.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL) as { toolCallId: string }
    // The bound turn's seeded history must carry the trajectory's own
    // consumed rows — a stamped transcript missing them reads as a rewind.
    const bound = store.data.get(`bindings/${DRIVER_CHILD}`) as { readonly consumedInputs: readonly string[] }
    const prior = bound.consumedInputs.map((id) => ({ id, kind: "user" as const, text: "delegating parent" }))

    const prompt = [userMsg("delegating parent"), userMsg("switch model")]
    const stamp = seededStamp(
      [
        { id: "msg_sw1", kind: "user", text: "delegating parent" },
        { id: "msg_sw2", kind: "user", text: "switch model" },
      ],
      [
        ...prior,
        { id: "msg_sw1", kind: "user", text: "delegating parent" },
        { id: "msg_sw2", kind: "user", text: "switch model" },
      ],
    )
    const switched = await collect((await driver.doStream(seededBridgeCall(prompt, stamp, "claude-opus-5-5-medium"))).stream)
    const promotedCall = switched.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL) as { toolCallId?: string } | undefined
    expect(promotedCall?.toolCallId).toBeDefined()
    const promotedId = promotedCall!.toolCallId!
    expect(promotedId).not.toBe(deadCall.toolCallId)

    // One continuation carrying BOTH identities: only the promoted call's
    // result reaches the new foreign session — the dead incarnation's is dropped.
    const promptsBefore = wirePrompts(log).length
    const continuation = [
      userMsg("delegating parent"),
      userMsg("switch model"),
      toolResultMsg(deadCall.toolCallId, { type: "text", value: "dead incarnation" }),
      toolResultMsg(promotedId, { type: "text", value: "promoted result" }),
    ]
    await collect(
      (
        await driver.doStream(
          seededBridgeCall(
            continuation,
            seededStamp(
              [
                { id: "msg_sw1", kind: "user", text: "delegating parent" },
                { id: "msg_sw2", kind: "user", text: "switch model" },
                { id: "msg_sw3", kind: "other", text: "" },
                { id: "msg_sw4", kind: "other", text: "" },
              ],
              [
                ...prior,
                { id: "msg_sw1", kind: "user", text: "delegating parent" },
                { id: "msg_sw2", kind: "user", text: "switch model" },
                { id: "msg_sw3", kind: "assistant", text: "dead incarnation" },
                { id: "msg_sw4", kind: "assistant", text: "promoted result" },
              ],
            ),
          ),
        )
      ).stream,
    )
    const prompts = wirePrompts(log)
    expect(prompts.length).toBe(promptsBefore + 1)
    const delivered = JSON.stringify(prompts.at(-1))
    expect(delivered).toContain("bridge-result")
    expect(delivered).toContain(promotedId)
    expect(delivered).not.toContain(deadCall.toolCallId)
    expect(wireMethods(log).filter((m) => m === "session/new").length).toBe(2)
  })

  // The emitted finish is the real turn's accounting — never an empty usage
  // or a fabricated provider block.
  test("bridge-finish-carries-the-real-turn-usage", async () => {
    const log = newLogPath()
    const driver = makeBridgeDriver({ log, store: memoryStore(), bridge: true, catalog: driverCatalog() })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const finish = parts.find((p) => p.type === "finish") as { usage?: { inputTokens?: { total?: number }; outputTokens?: { total?: number } } } | undefined
    expect(finish).toMatchObject({ finishReason: { unified: "tool-calls" } })
    expect(finish?.usage?.inputTokens?.total).toBe(1100)
    expect(finish?.usage?.outputTokens?.total).toBe(134)
  })

  // A parsed-then-refused directive is observable: the named refusal is
  // journaled with its binding turn — no tool call, no silent nothing.
  test("bridge-refused-admission-journals-the-named-refusal", async () => {
    const log = newLogPath()
    const journal: Record<string, unknown>[] = []
    const driver = makeBridgeDriver({
      log,
      store: memoryStore(),
      bridge: true,
      // The builtin carrier is deliberately absent — only an unrelated
      // tool is advertised — so the target translates to a named refusal
      // before any tool call exists.
      catalog: driverCatalog(["bash"]),
      journal: (entry) => journal.push(entry),
    })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL)).toBeUndefined()
    expect(parts.find((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
    const refused = journal.find((entry) => entry.event === "bridge-refused")
    expect(refused).toMatchObject({ reason: "tool-not-advertised", session: DRIVER_CHILD, turn: 1 })
    expect(JSON.stringify(refused)).not.toContain("hivemind-bridge")
  })

  // REQ-NBR-27 / live receipt 20261025: a scoped host `subagent:ask` role
  // narrows the root session — the minted bridge grant (never the config
  // flag alone) is the truthful coverage for the host-native `subagent`
  // class, because every bridge-emitted call lands inside the REAL
  // registered tool where `permission.assert(action:"subagent")` runs
  // before `ctx.session.create`. RED until admission composes the channel:
  // today the same call stream dies `scoped-role-uncovered` before
  // `session/new`, exactly like the live probe.
  test("bridge-scoped-subagent-ask-surfaces-host-permission-before-child", async () => {
    const log = newLogPath()
    const store = memoryStore()
    const rootSession = "ses_scoped_root_01"
    const scoped: NativeRoleScope = {
      kind: "resolved",
      agent: "researcher",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "subagent", resource: "researcher", effect: "ask" },
      ],
    }
    const driver = makeBridgeDriver({ log, store, bridge: true, catalog: driverCatalog(), root: true, roleScope: async () => scoped })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating scoped root")], rootSession))).stream)
    // Live-receipt shape: refusal arrives as an error part with zero foreign
    // effects. Post-fix this stream completes and emits the bridge call.
    const emitted = parts.find((p) => p.type === "tool-call" && (p as { providerExecuted?: boolean }).providerExecuted === undefined) as
      | { toolName: string; input: Record<string, unknown>; toolCallId: string }
      | undefined
    expect(emitted).toBeDefined()
    expect(emitted!.toolName).toBe(HOST_SUBAGENT)
    // The scheduled grant is auditable in the durable root record.
    expect(store.data.get(`root-bindings/${rootSession}`)).toMatchObject({ bridge: { enabled: true } })

    // Negative controls: without bridge coverage Devin refuses subagent:ask fail-closed,
    // and with bridge enabled Devin still refuses non-subagent asks like shell:ask.
    const unbridgedStore = memoryStore()
    const unbridgedDriver = makeBridgeDriver({
      log: newLogPath(),
      store: unbridgedStore,
      bridge: false,
      catalog: driverCatalog(),
      root: true,
      roleScope: async () => scoped,
    })
    const unbridgedParts = await collect(
      (await unbridgedDriver.doStream(driverCall([userMsg("delegating unbridged root")], "ses_unbridged_root"))).stream,
    )
    const unbridgedErr = unbridgedParts.find((p) => p.type === "error")
    expect(unbridgedErr?.type === "error" ? String(unbridgedErr.error) : "").toContain("devin-acp-lacks-edit-asking-mode")
    expect(unbridgedStore.data.size).toBe(0)

    const shellAndSubagentStore = memoryStore()
    const shellAndSubagentDriver = makeBridgeDriver({
      log: newLogPath(),
      store: shellAndSubagentStore,
      bridge: true,
      catalog: driverCatalog(),
      root: true,
      roleScope: async () => ({
        kind: "resolved",
        agent: "researcher",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "subagent", resource: "researcher", effect: "ask" },
          { action: "shell", resource: "*", effect: "ask" },
        ],
      }),
    })
    const shellParts = await collect(
      (await shellAndSubagentDriver.doStream(driverCall([userMsg("delegating shell ask root")], "ses_shell_ask_root"))).stream,
    )
    const shellErr = shellParts.find((p) => p.type === "error")
    expect(shellErr?.type === "error" ? String(shellErr.error) : "").toContain("devin-acp-lacks-edit-asking-mode")
    expect(shellAndSubagentStore.data.size).toBe(0)

    // same-provider-auto without custom agents fails closed on fresh turn (no bridgeCatalog or empty agents).
    const autoStore = memoryStore()
    const autoDriver = makeBridgeDriver({
      log: newLogPath(),
      store: autoStore,
      bridge: "same-provider-auto",
      catalog: driverCatalog(),
      root: true,
      roleScope: async () => scoped,
    })
    const autoParts = await collect(
      (await autoDriver.doStream(driverCall([userMsg("delegating auto root")], "ses_auto_root"))).stream,
    )
    const autoErr = autoParts.find((p) => p.type === "error")
    expect(autoErr?.type === "error" ? String(autoErr.error) : "").toContain("devin-acp-lacks-edit-asking-mode")
    expect(autoStore.data.size).toBe(0)

    // Grantless bound continuation (Turn 1 minted with bridge:false -> bridge === undefined)
    // tightening to subagent:ask refuses even after flipping bridge:true.
    const grantlessStore = memoryStore()
    const grantlessTurn1Driver = makeBridgeDriver({
      log: newLogPath(),
      store: grantlessStore,
      bridge: false,
      catalog: driverCatalog(),
      root: true,
    })
    const grantlessTurn1 = await collect(
      (await grantlessTurn1Driver.doStream(driverCall([userMsg("initial unbridged turn")], "ses_grantless_root"))).stream,
    )
    expect(grantlessTurn1.at(-1)?.type).toBe("finish")
    expect(grantlessStore.data.get("root-bindings/ses_grantless_root")).not.toHaveProperty("bridge")
    await grantlessTurn1Driver.close()

    const grantlessDriver = makeBridgeDriver({
      log: newLogPath(),
      store: grantlessStore,
      bridge: true,
      catalog: driverCatalog(),
      root: true,
      roleScope: async () => scoped,
    })
    const grantlessParts = await collect(
      (await grantlessDriver.doStream(driverCall([
        userMsg("initial unbridged turn"),
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        userMsg("tighten grantless"),
      ], "ses_grantless_root"))).stream,
    )
    const grantlessErr = grantlessParts.find((p) => p.type === "error")
    expect(grantlessErr?.type === "error" ? String(grantlessErr.error) : "").toContain("devin-acp-lacks-edit-asking-mode")

    // Paired edit:ask still refuses fail-closed even with bridge:true, and subagent:deny without bridge refuses scoped-role-uncovered.
    const editAskStore = memoryStore()
    const editAskDriver = makeBridgeDriver({
      log: newLogPath(),
      store: editAskStore,
      bridge: true,
      catalog: driverCatalog(),
      root: true,
      roleScope: async () => ({
        kind: "resolved",
        agent: "researcher",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "subagent", resource: "researcher", effect: "ask" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
    })
    const editAskParts = await collect(
      (await editAskDriver.doStream(driverCall([userMsg("edit ask root")], "ses_edit_ask_root"))).stream,
    )
    const editAskErr = editAskParts.find((p) => p.type === "error")
    expect(editAskErr?.type === "error" ? String(editAskErr.error) : "").toContain("devin-acp-lacks-edit-asking-mode")
    expect(editAskStore.data.size).toBe(0)

    const denyStore = memoryStore()
    const denyDriver = makeBridgeDriver({
      log: newLogPath(),
      store: denyStore,
      bridge: false,
      catalog: driverCatalog(),
      root: true,
      roleScope: async () => ({
        kind: "resolved",
        agent: "researcher",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "subagent", resource: "*", effect: "deny" },
        ],
      }),
    })
    const denyParts = await collect(
      (await denyDriver.doStream(driverCall([userMsg("subagent deny root")], "ses_subagent_deny_root"))).stream,
    )
    const denyErr = denyParts.find((p) => p.type === "error")
    expect(denyErr?.type === "error" ? String(denyErr.error) : "").toContain("restricted action classes [subagent]")
    expect(denyStore.data.size).toBe(0)
  })

  // The emitted `agent:<id>` call names the host builtin, whose own pre-action
  // `subagent` assert runs before create. The fixture dispatches the emitted
  // name against the REAL registered map and executes that host contract.
  // Ask answered once permits the create; deny throws before any child
  // session exists, and no standing grant survives — a second call asks
  // again.
  test("bridge-emitted-call-runs-the-real-tools-subagent-gate-before-child-create", async () => {
    const fixture = await host({
      permissionAssert: async (input) => {
        if (input.resource === "blocked-agent") throw new Error("denied by test user")
      },
    })

    // `agent:` target admits through the pure seam and rides the builtin —
    // the agent-capable entry the live host advertises.
    const admission = admit({
      text: `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "go" })}\n\`\`\``,
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: { enabled: true, nonce: "N1", allowedTargets: ["agent:researcher"] },
      index: { owner: (nonce) => (nonce === "N1" ? "ses_parent" : undefined), consumed: () => false, consume: () => {} },
      catalog: {
        profiles: [devinProfile],
        agents: [{ id: "researcher", mode: "subagent" }],
        models: [],
        tools: [...fixture.tools.keys()].map((name) => ({ name, input: {} })),
      },
      now: 1_000,
    })
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") return
    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-1", rawFinish: "stop" })
    if (emit.kind !== "emit") throw new Error("expected emit")
    const [call] = emit.parts
    expect(call.toolName).toBe(HOST_SUBAGENT)

    // Dispatch: the host resolves the emitted name against the registered
    // map and mints Tool.Context itself — `providerExecuted` stays unset.
    // The emitted input must satisfy that entry's declared schema.
    const delegate = fixture.tools.get(BRIDGE_FOREIGN_TOOL)
    expect(delegate).toBeDefined()
    const schema = delegate!.input as { readonly required?: readonly string[]; readonly properties?: Record<string, unknown> }
    expect(schema.required).toEqual(expect.arrayContaining(["agent", "description", "prompt"]))
    const emitted = subagentInput(call.input)
    for (const key of schema.required ?? []) expect(Object.hasOwn(emitted, key)).toBe(true)

    // The registered map entry for the carrier IS the fixture's typed
    // builtin (same object); the context carries the fields the pinned
    // contract reads.
    const context = { sessionID: "ses_scoped_root_01", agent: "build" }
    const subagent = fixture.subagentTool
    expect(Object.is(fixture.tools.get(BRIDGE_FOREIGN_TOOL), subagent)).toBe(true)
    await subagent.execute(emitted, context)
    expect(fixture.permissionCalls).toEqual([
      { sessionID: "ses_scoped_root_01", agent: "build", action: "subagent", resource: "researcher" },
    ])
    expect(fixture.order).toEqual(["assert:subagent:researcher", "create:researcher"])

    // A second identical call asks again — allow_once left no standing
    // grant; the pre-action boundary runs per effect.
    await subagent.execute(emitted, context)
    expect(fixture.permissionCalls).toHaveLength(2)

    // Deny: the assert throws inside execute before `ctx.session.create` —
    // no child, no retry, the refusal propagates as the tool error.
    fixture.order.length = 0
    await expect(
      subagent.execute({ agent: "blocked-agent", description: "d", prompt: "p" }, context),
    ).rejects.toThrow("denied by test user")
    expect(fixture.order).toEqual(["assert:subagent:blocked-agent"])
  })

  // ACP-V2-01B continuation safety: a declared `sessionID` points at an owned
  // native child and a continuation emits no `model`, so the host builtin
  // would otherwise resume that child under the caller-selected TARGET's own
  // role and route. The driver proves the child's own agent/provider first;
  // these are whole-driver proofs — zero emitted tool call (the only route to
  // the child) and zero prompt naming it.
  const continuationChild = "ses_claimed_child_0001"
  const continuationFields = (target: unknown): string =>
    JSON.stringify({ target, sessionID: continuationChild, prompt: "continue it" })

  test("bridge-continuation-with-an-unprovable-child-identity-emits-nothing-and-prompts-nothing", async () => {
    const cases = [
      // The referenced child is a plain `researcher` host child while the
      // directive continues it under the Devin Harness delegate agent.
      { identity: { agent: "researcher", parentID: DRIVER_CHILD, model: { providerID: "anthropic", id: "claude-sonnet-4" } }, reason: "continuation-agent-mismatch" },
      // The referenced child rides another Harness provider entirely.
      { identity: { agent: devinProfile.internalAgent, parentID: DRIVER_CHILD, model: { providerID: "antigravity", id: "nd-delegate" } }, reason: "continuation-provider-mismatch" },
    ] as const
    for (const { identity, reason } of cases) {
      const log = newLogPath()
      const journal: Record<string, unknown>[] = []
      const driver = makeBridgeDriver({
        log,
        store: memoryStore(),
        bridge: true,
        catalog: driverCatalog(),
        journal: (entry) => journal.push(entry),
        continuation: async () => ({ kind: "identified", identity }),
        env: { FAKE_ACP_BRIDGE_FIELDS: continuationFields({ harness: "devin" }) },
      })
      const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
      // No carrier call exists, so nothing can dispatch the host builtin that
      // would re-role the child and prompt it.
      expect(parts.find((part) => part.type === "tool-call")).toBeUndefined()
      expect(parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
      const text = parts.flatMap((part) => part.type === "text-delta" ? [part.delta] : []).join("")
      expect(text).toContain(`[bridge] refused: ${reason} — `)
      expect(journal.filter((entry) => entry.event === "bridge-refused")).toEqual([
        expect.objectContaining({ session: DRIVER_CHILD, reason, turn: 1 }),
      ])
      const prompts = wirePrompts(log)
      expect(prompts).toHaveLength(1)
      expect(prompts.every((params) => params.sessionId !== continuationChild)).toBe(true)
      expect(JSON.stringify(prompts)).not.toContain(continuationChild)
    }
  })

  test("bridge-continuation-with-no-identity-read-refuses-closed-instead-of-admitting", async () => {
    // A missing port is a refusal, never a permissive pass: the driver cannot
    // prove the child, so it emits nothing.
    const log = newLogPath()
    const journal: Record<string, unknown>[] = []
    const driver = makeBridgeDriver({
      log,
      store: memoryStore(),
      bridge: true,
      catalog: driverCatalog(),
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_BRIDGE_FIELDS: continuationFields("self") },
    })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    expect(parts.find((part) => part.type === "tool-call")).toBeUndefined()
    expect(journal.filter((entry) => entry.event === "bridge-refused")).toEqual([
      expect.objectContaining({ session: DRIVER_CHILD, reason: "continuation-identity-unreadable", turn: 1 }),
    ])
    expect(wirePrompts(log)).toHaveLength(1)
  })

  test("bridge-continuation-with-a-proven-child-identity-emits-the-pointer-with-no-model", async () => {
    const log = newLogPath()
    const journal: Record<string, unknown>[] = []
    const driver = makeBridgeDriver({
      log,
      store: memoryStore(),
      bridge: true,
      catalog: driverCatalog(),
      journal: (entry) => journal.push(entry),
      continuation: async () => ({
        kind: "identified",
        identity: { agent: devinProfile.internalAgent, parentID: DRIVER_CHILD, model: { providerID: devinProfile.provider, id: "swe-2-high", variant: "max" } },
      }),
      env: { FAKE_ACP_BRIDGE_FIELDS: continuationFields({ harness: "devin" }) },
    })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const call = parts.find(
      (part): part is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => part.type === "tool-call",
    )
    expect(call?.toolName).toBe(BRIDGE_FOREIGN_TOOL)
    // The proven identity is proof only — the call keeps the child's stored
    // ref and carries NO model, and the continuation provenance is in-band.
    expect(JSON.parse(call?.input ?? "{}")).toStrictEqual({
      agent: devinProfile.internalAgent,
      description: "bridge delegate",
      prompt: "continue it",
      sessionID: continuationChild,
    })
    expect(call?.toolCallId).toStartWith("call_bridge_")
    expect(journal.some((entry) => entry.event === "bridge-refused")).toBe(false)
  })

  // REQ-NBR-23 root coverage: a real root adoption seeds, emits and
  // continues on `root-bindings/<id>` — the shared code path keyed root.
  test("bridge-root-binding-seed-emit-and-same-session-result", async () => {
    const log = newLogPath()
    const store = memoryStore()
    const rootSession = "ses_bridge_root_0001"
    const driver = makeBridgeDriver({ log, store, bridge: true, catalog: driverCatalog(), root: true })
    const first = await collect((await driver.doStream(driverCall([userMsg("root run")], rootSession))).stream)
    const call = first.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL) as { toolCallId: string } | undefined
    expect(call).toBeDefined()
    expect(first.find((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "tool-calls" } })
    expect(store.data.get(`root-bindings/${rootSession}`)).toMatchObject({ harness: "devin" })
    expect(JSON.stringify(wirePrompts(log).at(-1))).toContain("Correlation nonce")

    const second = await collect(
      (
        await driver.doStream(
          driverCall(
            [userMsg("root run"), assistantMsg("bridge turn"), toolResultMsg(call!.toolCallId, { type: "text", value: "root child done" })],
            rootSession,
          ),
        )
      ).stream,
    )
    const delivered = JSON.stringify(wirePrompts(log).at(-1))
    expect(delivered).toContain("bridge-result")
    expect(delivered).toContain(call!.toolCallId)
    expect(delivered).toContain("root child done")
    expect(wireMethods(log).filter((m) => m === "session/new").length).toBe(1)
    expect(wireMethods(log)).not.toContain("session/load")
    // The root continuation's own directive emits under a fresh identity.
    const chained = second.find((p) => p.type === "tool-call" && p.toolName === BRIDGE_FOREIGN_TOOL) as { toolCallId?: string } | undefined
    expect(chained?.toolCallId).toBeDefined()
    expect(chained!.toolCallId).not.toBe(call!.toolCallId)
  })
})
