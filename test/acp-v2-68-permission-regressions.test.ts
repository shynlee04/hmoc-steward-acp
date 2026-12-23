import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { ConfigOption } from "../src/acp-types"
import { evaluateAskingCoverageSupport } from "../src/core/harness-permission-config"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import { askingRefusalMessage, claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile, type HarnessProfile } from "../src/harness-profile"
import type { NativeForeignCoverage, NativePermissionRule } from "../src/core/permission-policy"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativePermissionBridge,
  type NativeRoleScope,
  type NativeSpawnEngine,
} from "../src/opencode/provider-adapter"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

const tempWorkspace = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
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

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    parts.push(next.value)
  }
  const error = parts.find((part): part is Extract<LanguageModelV3StreamPart, { type: "error" }> => part.type === "error")
  return { parts, error: error === undefined ? "" : String(error.error instanceof Error ? error.error.message : error.error) }
}

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const askBridge: NativePermissionBridge = {
  ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
}

interface StubModes {
  readonly currentModeId: string
  readonly availableModes: readonly { readonly id: string; readonly name?: string }[]
}

interface StubConfigWrite {
  readonly sessionId: string
  readonly configId: string
  readonly value: string | boolean
}

interface StubEngineState {
  readonly methods: string[]
  readonly modeWrites: string[]
  readonly configWrites: StubConfigWrite[]
  readonly prompts: string[]
}

const stubEngine = (
  input: {
    readonly sessionId?: string
    readonly modes?: StubModes
    readonly configOptions?: readonly ConfigOption[]
    readonly unconfirmedConfigIds?: readonly string[]
  } = {},
): { readonly state: StubEngineState; readonly spawnEngine: () => Promise<HarnessEngine> } => {
  const state: StubEngineState = { methods: [], modeWrites: [], configWrites: [], prompts: [] }
  const modes = input.modes ?? {
    currentModeId: "accept-edits",
    availableModes: [
      { id: "accept-edits", name: "Code" },
      { id: "smart", name: "Smart" },
      { id: "ask", name: "Ask" },
      { id: "plan", name: "Plan" },
      { id: "bypass", name: "Bypass Permissions" },
    ],
  }
  const sessionId = input.sessionId ?? "foreign-68-regression"
  let currentModeId = modes.currentModeId
  let configOptions = input.configOptions ?? []
  const modesSnapshot = () => ({
    currentModeId,
    availableModes: modes.availableModes.map((mode) => ({ id: mode.id, name: mode.name ?? mode.id })),
  })
  const configSnapshot = (): ConfigOption[] =>
    configOptions.map((option) => ({
      ...option,
      ...(option.options === undefined ? {} : { options: option.options.map((choice) => ({ ...choice })) }),
    }))
  const configFields = () => input.configOptions === undefined ? {} : { configOptions: configSnapshot() }
  return {
    state,
    spawnEngine: async () => ({
      alive: true,
      newSession: async () => {
        state.methods.push("session/new")
        return { sessionId, modes: modesSnapshot(), ...configFields() }
      },
      loadSession: async () => {
        state.methods.push("session/load")
        return { modes: modesSnapshot(), ...configFields() }
      },
      prompt: async (session: string) => {
        state.methods.push("session/prompt")
        state.prompts.push(session)
        return { stopReason: "end_turn", text: "ok", thoughts: "" }
      },
      cancel: async () => {},
      setMode: async (_session: string, modeId: string) => {
        state.methods.push("session/set_mode")
        state.modeWrites.push(modeId)
        currentModeId = modeId
        return {}
      },
      setConfigOption: async (session: string, configId: string, value: string | boolean) => {
        state.methods.push("session/set_config_option")
        state.configWrites.push({ sessionId: session, configId, value })
        if (input.configOptions === undefined || input.unconfirmedConfigIds?.includes(configId) === true) return {}
        configOptions = configOptions.map((option) =>
          option.id === configId ? { ...option, currentValue: String(value) } : option)
        return { configOptions: configSnapshot() }
      },
      close: async () => {},
    }),
  }
}

const makeCall = (
  profile: HarnessProfile,
  sim: ReturnType<typeof simulatedNativeIds>,
  sessionID: string,
  prompt: readonly LanguageModelV3Message[],
  agent = "build",
): LanguageModelV3CallOptions => ({
  prompt: [...prompt],
  headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
  providerOptions: sim.providerOptions([...prompt], { role: { agent, system: "", updates: [] } }),
})

const makeDriver = (opts: {
  readonly profile: HarnessProfile
  readonly store: NativeDelegationStore
  readonly spawnEngine: NativeSpawnEngine
  readonly roleScope: () => Promise<NativeRoleScope>
  readonly journal?: Record<string, unknown>[]
  readonly permissionBridge?: NativePermissionBridge | null
  readonly foreignCoverage?: NativeForeignCoverage
  readonly autoBridgeAgents?: readonly string[]
}): NativeDelegationDriver => {
  const permissionBridge = opts.permissionBridge === undefined ? askBridge : opts.permissionBridge
  const driver = createNativeDelegationDriver({
    profile: opts.profile,
    cwd: tempWorkspace("acp-v2-68-perm-"),
    storage: opts.store,
    sessionParentage: rootParentage,
    ...(opts.autoBridgeAgents === undefined ? {} : {
      bridge: "same-provider-auto" as const,
      bridgeCatalog: async () => ({
        profiles: [opts.profile],
        agents: opts.autoBridgeAgents?.map((id) => ({
          id, mode: "subagent" as const, model: { providerID: opts.profile.provider, id: "swe-2" },
        })) ?? [],
        tools: [{ name: "subagent", input: {} }],
      }),
    }),
    ...(permissionBridge === null ? {} : { permissionBridge }),
    ...(opts.foreignCoverage === undefined ? {} : { foreignCoverage: opts.foreignCoverage }),
    spawnEngine: opts.spawnEngine,
    roleScope: opts.roleScope,
    ...(opts.journal === undefined ? {} : { bridgeJournal: (entry) => opts.journal!.push(entry) }),
  })
  drivers.push(driver)
  return driver
}

const refusedRows = (journal: readonly Record<string, unknown>[]) =>
  journal.filter((entry) => entry.event === "refused")

const policyRows = (journal: readonly Record<string, unknown>[]) =>
  journal.filter((entry) => entry.event === "session-policy")

const history = (...texts: readonly string[]): LanguageModelV3Message[] =>
  texts.flatMap((text, index): LanguageModelV3Message[] =>
    index === 0
      ? [userMsg(text)]
      : [{ role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg(text)])

const runTurn = async (
  driver: NativeDelegationDriver,
  profile: HarnessProfile,
  sessionID: string,
  sim: ReturnType<typeof simulatedNativeIds>,
  prompt: readonly LanguageModelV3Message[],
  agent: string,
) => collect((await driver.doStream(makeCall(profile, sim, sessionID, prompt, agent))).stream)

const bindingOf = (store: ReturnType<typeof memoryStore>, sessionID: string) => {
  const read = readSessionBindingDocument(store.data.get(`root-bindings/${sessionID}`))
  return read.kind === "ok" && read.binding.kind === "owned-trajectory" ? read.binding : undefined
}

const AGENT_MODE_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
const PLAN_MODE_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"
const AUTOPILOT_MODE_URI = "https://agentclientprotocol.com/protocol/session-modes#autopilot"

const allowAllRule: NativePermissionRule = { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }
const denyAll = (action: string): NativePermissionRule => ({ action, resource: "*", effect: "deny", provenance: "role-or-operator" })
const askAll = (action: string, resource = "*"): NativePermissionRule => ({ action, resource, effect: "ask", provenance: "role-or-operator" })
const readerRules: readonly NativePermissionRule[] = [allowAllRule, denyAll("edit"), denyAll("shell")]
const shellAskRules: readonly NativePermissionRule[] = [allowAllRule, askAll("shell")]

const modesOf = (currentModeId: string, ids: readonly string[]): StubModes => ({
  currentModeId,
  availableModes: ids.map((id) => ({ id, name: id })),
})

const allowAllOptions = (currentValue: "on" | "off"): readonly ConfigOption[] => [{
  id: "allow_all",
  name: "Permissions",
  category: "permissions",
  type: "select",
  currentValue,
  options: [
    { value: "off", name: "Manual" },
    { value: "auto", name: "Assisted" },
    { value: "on", name: "Allow All" },
  ],
}]

afterEach(async () => {
  for (const driver of drivers.splice(0).reverse()) await driver.close().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP-V2-68 Pass 1 permission regressions: Devin ANY ask is fail-closed", () => {
  test("plan role with edit:ask refuses with devin-acp-lacks-edit-asking-mode before any foreign work", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const engine = stubEngine()
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver({
      profile: devinProfile,
      store,
      spawnEngine: engine.spawnEngine,
      journal,
      roleScope: async () => ({
        kind: "resolved",
        agent: "plan",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "edit", resource: "*", effect: "ask", provenance: "role-or-operator" },
        ],
        complete: true,
      }),
    })
    const { error } = await collect((await driver.doStream(makeCall(devinProfile, sim, "ses_68_plan_ask", [userMsg("plan the change")], "plan"))).stream)
    expect(error).toContain("devin-acp-lacks-edit-asking-mode")
    expect(error).toContain("edit")
    expect(engine.state.methods).toEqual([])
    expect(store.data.size).toBe(0)
    expect(refusedRows(journal)).toEqual([
      expect.objectContaining({ reason: "devin-acp-lacks-edit-asking-mode", denied: ["edit"], uncovered: ["edit"] }),
    ])
  })

  test("shell:ask journals the offending shell action, not edit, and refuses before foreign work", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const engine = stubEngine()
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver({
      profile: devinProfile,
      store,
      spawnEngine: engine.spawnEngine,
      journal,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "ask", provenance: "role-or-operator" },
        ],
        complete: true,
      }),
    })
    const { error } = await collect((await driver.doStream(makeCall(devinProfile, sim, "ses_68_shell_ask", [userMsg("run a command")]))).stream)
    expect(error).toContain("devin-acp-lacks-edit-asking-mode")
    expect(error).toContain("shell")
    expect(engine.state.methods).toEqual([])
    expect(store.data.size).toBe(0)
    expect(refusedRows(journal)).toEqual([
      expect.objectContaining({ reason: "devin-acp-lacks-edit-asking-mode", denied: ["shell"], uncovered: ["shell"] }),
    ])
  })

  test("a narrow effective edit ask hidden from the floor inventory still refuses before foreign work", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const engine = stubEngine()
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver({
      profile: devinProfile,
      store,
      spawnEngine: engine.spawnEngine,
      journal,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "edit", resource: "src/*", effect: "ask", provenance: "role-or-operator" },
        ],
        complete: true,
      }),
    })
    const { error } = await collect((await driver.doStream(makeCall(devinProfile, sim, "ses_68_narrow_edit_ask", [userMsg("edit a source file")]))).stream)
    expect(error).toContain("devin-acp-lacks-edit-asking-mode")
    expect(error).toContain("edit")
    expect(engine.state.methods).toEqual([])
    expect(store.data.size).toBe(0)
    expect(refusedRows(journal)).toEqual([
      expect.objectContaining({ reason: "devin-acp-lacks-edit-asking-mode", denied: ["edit"], uncovered: ["edit"] }),
    ])
  })

  test("a narrow read:private.txt ask over blanket allow with edit/shell denies refuses instead of admitting ask mode", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const engine = stubEngine()
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver({
      profile: devinProfile,
      store,
      spawnEngine: engine.spawnEngine,
      journal,
      roleScope: async () => ({
        kind: "resolved",
        agent: "reader",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" },
          { action: "read", resource: "private.txt", effect: "ask", provenance: "role-or-operator" },
        ],
        complete: true,
      }),
    })
    const { error } = await collect((await driver.doStream(makeCall(devinProfile, sim, "ses_68_narrow_read_ask", [userMsg("read it")], "reader"))).stream)
    expect(error).toContain("devin-acp-lacks-edit-asking-mode")
    expect(error).toContain("read")
    expect(engine.state.methods).toEqual([])
    expect(store.data.size).toBe(0)
    expect(refusedRows(journal)).toEqual([
      expect.objectContaining({ reason: "devin-acp-lacks-edit-asking-mode", denied: ["read"], uncovered: ["read"] }),
    ])
  })

  test("read-only Q&A eligibility respects stock, provenance, override, and frozen ceilings", async () => {
    const stockRules: NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
      { action: "read", resource: "*.env", effect: "ask", provenance: "role-or-operator" },
      { action: "read", resource: "*.env.*", effect: "ask", provenance: "role-or-operator" },
      { action: "read", resource: "*.env.example", effect: "allow", provenance: "role-or-operator" },
      { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
      { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" },
    ]
    const stockStore = memoryStore()
    const stockEngine = stubEngine()
    const stockSim = simulatedNativeIds("devin")
    const stockDriver = makeDriver({
      profile: devinProfile,
      store: stockStore,
      spawnEngine: stockEngine.spawnEngine,
      roleScope: async () => ({ kind: "resolved", agent: "reader", rules: stockRules, complete: true }),
    })
    const stock = await collect((await stockDriver.doStream(makeCall(devinProfile, stockSim, "ses_68_stock_reader", [userMsg("answer")], "reader"))).stream)
    expect(stock.error).toBe("")
    expect(stockEngine.state.modeWrites).toEqual(["ask"])

    const untaggedEngine = stubEngine()
    const untaggedDriver = makeDriver({
      profile: devinProfile,
      store: memoryStore(),
      spawnEngine: untaggedEngine.spawnEngine,
      roleScope: async () => ({
        kind: "resolved",
        agent: "reader",
        rules: stockRules.map(({ action, resource, effect }) => ({ action, resource, effect })),
        complete: true,
      }),
    })
    const untagged = await collect((await untaggedDriver.doStream(makeCall(
      devinProfile, simulatedNativeIds("devin"), "ses_68_untagged", [userMsg("answer")], "reader",
    ))).stream)
    expect(untagged.error).toContain("devin-acp-lacks-edit-asking-mode")
    expect(untaggedEngine.state.methods).toEqual([])

    const sessionAskStore = memoryStore()
    const sessionAskEngine = stubEngine()
    const sessionAskSim = simulatedNativeIds("devin")
    const sessionAskJournal: Record<string, unknown>[] = []
    const sessionAskDriver = makeDriver({
      profile: devinProfile,
      store: sessionAskStore,
      spawnEngine: sessionAskEngine.spawnEngine,
      journal: sessionAskJournal,
      roleScope: async () => ({
        kind: "resolved",
        agent: "reader",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" },
          { action: "read", resource: "*.env", effect: "ask", provenance: "session" },
        ],
        complete: true,
      }),
    })
    const sessionAsk = await collect((await sessionAskDriver.doStream(makeCall(devinProfile, sessionAskSim, "ses_68_session_ask_reader", [userMsg("answer")], "reader"))).stream)
    expect(sessionAsk.error).toContain("devin-acp-lacks-edit-asking-mode")
    expect(sessionAskEngine.state.methods).toEqual([])
    expect(sessionAskStore.data.size).toBe(0)
    expect(refusedRows(sessionAskJournal)).toEqual([
      expect.objectContaining({ reason: "devin-acp-lacks-edit-asking-mode", denied: ["read"], uncovered: ["read"] }),
    ])

    const overrideStore = memoryStore()
    const overrideEngine = stubEngine()
    const overrideSim = simulatedNativeIds("devin")
    const overrideDriver = makeDriver({
      profile: devinProfile,
      store: overrideStore,
      spawnEngine: overrideEngine.spawnEngine,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "ask", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "allow", provenance: "role-or-operator" },
        ],
        complete: true,
      }),
    })
    const overridden = await collect((await overrideDriver.doStream(makeCall(devinProfile, overrideSim, "ses_68_overridden_ask", [userMsg("work")]))).stream)
    expect(overridden.error).toBe("")
    expect(overrideEngine.state.prompts).toHaveLength(1)

    const ceilingStore = memoryStore()
    const ceilingJournal: Record<string, unknown>[] = []
    const ceilingEngine = stubEngine({ sessionId: "foreign-68-ceiling" })
    const ceilingSim = simulatedNativeIds("devin")
    let ceilingRole: NativeRoleScope = {
      kind: "resolved",
      agent: "reader",
      rules: [
        { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
        { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
        { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" },
      ],
      complete: true,
    }
    const ceilingDriver = makeDriver({
      profile: devinProfile,
      store: ceilingStore,
      spawnEngine: ceilingEngine.spawnEngine,
      journal: ceilingJournal,
      roleScope: async () => ceilingRole,
    })
    const first = await collect((await ceilingDriver.doStream(makeCall(devinProfile, ceilingSim, "ses_68_ceiling", [userMsg("first")], "reader"))).stream)
    expect(first.error).toBe("")
    expect(ceilingEngine.state.modeWrites).toEqual(["ask"])
    expect(ceilingEngine.state.prompts).toHaveLength(1)
    ceilingRole = {
      kind: "resolved",
      agent: "reader",
      rules: [
        ...ceilingRole.rules,
        { action: "read", resource: "private.txt", effect: "ask", provenance: "session" },
      ],
      complete: true,
    }
    const second = await collect((await ceilingDriver.doStream(makeCall(devinProfile, ceilingSim, "ses_68_ceiling", [
      userMsg("first"),
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      userMsg("second"),
    ], "reader"))).stream)
    expect(second.error).toContain("devin-acp-lacks-edit-asking-mode")
    expect(second.error).toContain("read")
    expect(ceilingEngine.state.prompts).toHaveLength(1)
    expect(ceilingEngine.state.modeWrites).toEqual(["ask"])
    expect(refusedRows(ceilingJournal)).toEqual([
      expect.objectContaining({ reason: "devin-acp-lacks-edit-asking-mode", denied: ["read"], uncovered: ["read"] }),
    ])
  })
})

describe("ACP-V2-68 Pass 1 permission regressions: live stage verification and warm ask coverage", () => {
  test("Devin read-only Q&A verifies the advertised ask mode before durable coverage and keeps mode writes/prompts zero on refusal", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const engine = stubEngine({
      sessionId: "foreign-68-unadvertised",
      modes: {
        currentModeId: "accept-edits",
        availableModes: [
          { id: "accept-edits", name: "Code" },
          { id: "smart", name: "Smart" },
          { id: "plan", name: "Plan" },
          { id: "bypass", name: "Bypass Permissions" },
        ],
      },
    })
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver({
      profile: devinProfile,
      store,
      spawnEngine: engine.spawnEngine,
      journal,
      roleScope: async () => ({
        kind: "resolved",
        agent: "reader",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" },
        ],
        complete: true,
      }),
    })
    const result = await collect((await driver.doStream(makeCall(devinProfile, sim, "ses_68_unadvertised_reader", [userMsg("read only")], "reader"))).stream)
    expect(result.error).toContain("does not advertise ask mode")
    expect(engine.state.methods).toEqual(["session/new"])
    expect(engine.state.modeWrites).toEqual([])
    expect(engine.state.prompts).toEqual([])
    expect(store.data.size).toBe(0)
    expect(refusedRows(journal)).toEqual([
      expect.objectContaining({ reason: "asking-mode-unadvertised", session: "ses_68_unadvertised_reader" }),
    ])
  })

  test("Devin read-only Q&A admits live ask mode and persists hard-deny-only read-only-mode coverage", async () => {
    const store = memoryStore()
    const engine = stubEngine({ sessionId: "foreign-68-advertised" })
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver({
      profile: devinProfile,
      store,
      spawnEngine: engine.spawnEngine,
      roleScope: async () => ({
        kind: "resolved",
        agent: "reader",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" },
        ],
        complete: true,
      }),
    })
    const result = await collect((await driver.doStream(makeCall(devinProfile, sim, "ses_68_advertised_reader", [userMsg("read only")], "reader"))).stream)
    expect(result.error).toBe("")
    expect(engine.state.modeWrites).toEqual(["ask"])
    expect(engine.state.prompts).toEqual(["foreign-68-advertised"])
    const binding = readSessionBindingDocument(store.data.get("root-bindings/ses_68_advertised_reader"))
    expect(binding.kind).toBe("ok")
    if (binding.kind === "ok" && binding.binding.kind === "owned-trajectory") {
      expect(binding.binding.scopePolicy).toMatchObject({ posture: "resolved", coverage: ["read-only-mode"] })
    }
  })

  test("Cursor/Grok resolves agent/default against live modes before warm asking coverage across two turns", async () => {
    for (const variant of [
      { label: "grok", modes: ["default", "plan", "ask"], current: "plan", expected: "default" },
      { label: "cursor-cli", modes: ["agent", "plan", "ask"], current: "plan", expected: "agent" },
    ] as const) {
      const store = memoryStore()
      const journal: Record<string, unknown>[] = []
      const engine = stubEngine({
        sessionId: `foreign-68-cursor-${variant.label}`,
        modes: {
          currentModeId: variant.current,
          availableModes: variant.modes.map((id) => ({ id, name: id })),
        },
      })
      const sim = simulatedNativeIds("cursor")
      const driver = makeDriver({
        profile: cursorProfile,
        store,
        spawnEngine: engine.spawnEngine,
        journal,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [
            { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
            { action: "edit", resource: "*", effect: "ask", provenance: "role-or-operator" },
          ],
          complete: true,
        }),
      })
      const sessionID = `ses_68_cursor_${variant.label}`
      const firstPrompt = [userMsg("first turn")]
      const first = await collect((await driver.doStream(makeCall(cursorProfile, sim, sessionID, firstPrompt))).stream)
      expect(first.error).toBe("")
      const secondPrompt: LanguageModelV3Message[] = [
        ...firstPrompt,
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        userMsg("second turn"),
      ]
      const second = await collect((await driver.doStream(makeCall(cursorProfile, sim, sessionID, secondPrompt))).stream)
      expect(second.error).toBe("")
      expect(second.parts.at(-1)?.type).toBe("finish")
      expect(engine.state.modeWrites).toEqual([variant.expected])
      expect(engine.state.prompts).toEqual([`foreign-68-cursor-${variant.label}`, `foreign-68-cursor-${variant.label}`])
      expect(refusedRows(journal)).toEqual([])
    }
  })
})

describe("ACP-V2-68 Plan 15 slice 1: Devin hard-deny boundaries and plan offending classes", () => {
  test("one missing hard deny or an extra restricted class refuses read-only Q&A before any foreign work", async () => {
    const cases: ReadonlyArray<{ readonly label: string; readonly rules: readonly NativePermissionRule[]; readonly denied: readonly string[]; readonly uncovered: readonly string[] }> = [
      { label: "missing-shell-deny", rules: [allowAllRule, denyAll("edit")], denied: ["edit"], uncovered: ["edit"] },
      { label: "missing-edit-deny", rules: [allowAllRule, denyAll("shell")], denied: ["shell"], uncovered: ["shell"] },
      { label: "extra-uncovered-read-deny", rules: [...readerRules, denyAll("read")], denied: ["edit", "shell", "read"], uncovered: ["read"] },
    ]
    for (const item of cases) {
      const store = memoryStore()
      const journal: Record<string, unknown>[] = []
      const engine = stubEngine({ sessionId: `foreign-68-${item.label}` })
      const sessionID = `ses_68_${item.label}`
      const driver = makeDriver({
        profile: devinProfile, store, spawnEngine: engine.spawnEngine, journal,
        roleScope: async () => ({ kind: "resolved", agent: "reader", rules: item.rules, complete: true }),
      })
      const result = await runTurn(driver, devinProfile, sessionID, simulatedNativeIds("devin"), history("answer"), "reader")
      expect(result.error).toContain(`restricted action classes [${item.uncovered.join(", ")}]`)
      expect(result.error).toContain("refused before any session/prompt")
      if (item.label === "extra-uncovered-read-deny") expect(result.error).toContain("read-only-mode→[edit,shell]")
      expect({ methods: engine.state.methods, modeWrites: engine.state.modeWrites, storeSize: store.data.size })
        .toEqual({ methods: [], modeWrites: [], storeSize: 0 })
      expect(refusedRows(journal)).toEqual([
        expect.objectContaining({ reason: "scoped-role-uncovered", session: sessionID, agent: "reader", denied: item.denied, uncovered: item.uncovered }),
      ])
    }
  })

  test("plan role refuses every offending ask class before plan selection or any foreign work", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const engine = stubEngine({ sessionId: "foreign-68-plan-multi" })
    const sessionID = "ses_68_plan_multi"
    const driver = makeDriver({
      profile: devinProfile, store, spawnEngine: engine.spawnEngine, journal,
      roleScope: async () => ({
        kind: "resolved", agent: "plan", complete: true,
        rules: [allowAllRule, askAll("shell"), askAll("read", "private.txt")],
      }),
    })
    const result = await runTurn(driver, devinProfile, sessionID, simulatedNativeIds("devin"), history("plan"), "plan")
    expect(result.error).toContain("devin-acp-lacks-edit-asking-mode")
    expect(result.error).toContain("prompted action mediation on [shell, read]")
    expect(result.error).toContain("accept-edits, smart, plan, or read-only ask")
    expect({ methods: engine.state.methods, modeWrites: engine.state.modeWrites, storeSize: store.data.size })
      .toEqual({ methods: [], modeWrites: [], storeSize: 0 })
    expect(refusedRows(journal)).toEqual([
      expect.objectContaining({ reason: "devin-acp-lacks-edit-asking-mode", session: sessionID, agent: "plan", denied: ["shell", "read"], uncovered: ["shell", "read"] }),
    ])
  })
})

describe("ACP-V2-68 Plan 15 slice 1: shell-only asks without mediation and mixed-class evidence", () => {
  test("shell-only asks refuse without host mediation across all five active adapters before any foreign work", async () => {
    const cases: ReadonlyArray<{ readonly profile: HarnessProfile; readonly reason: string; readonly error: string }> = [
      { profile: devinProfile, reason: "devin-acp-lacks-edit-asking-mode", error: "devin-acp-lacks-edit-asking-mode" },
      ...([antigravityProfile, claudeAcpProfile, cursorProfile, githubCopilotProfile].map((profile) => ({
        profile, reason: "scoped-role-uncovered", error: "restricted action classes [shell]",
      }))),
    ]
    for (const item of cases) {
      const store = memoryStore()
      const journal: Record<string, unknown>[] = []
      const engine = stubEngine({ sessionId: `foreign-68-no-mediation-${item.profile.id}` })
      const sessionID = `ses_68_no_mediation_${item.profile.id}`
      const driver = makeDriver({
        profile: item.profile, store, spawnEngine: engine.spawnEngine, journal, permissionBridge: null,
        roleScope: async () => ({ kind: "resolved", agent: "build", rules: shellAskRules, complete: true }),
      })
      const result = await runTurn(driver, item.profile, sessionID, simulatedNativeIds(item.profile.provider), history("run shell"), "build")
      expect(result.error).toContain(item.error)
      expect({ methods: engine.state.methods, modeWrites: engine.state.modeWrites, configWrites: engine.state.configWrites, storeSize: store.data.size })
        .toEqual({ methods: [], modeWrites: [], configWrites: [], storeSize: 0 })
      expect(refusedRows(journal)).toEqual([
        expect.objectContaining({ reason: item.reason, session: sessionID, agent: "build", denied: ["shell"], uncovered: ["shell"] }),
      ])
    }
  })

  test("mixed deny+ask class refuses ask-only or deny-only evidence and admits joint coverage", async () => {
    const mixedRules: readonly NativePermissionRule[] = [
      allowAllRule,
      { action: "shell", resource: "rm *", effect: "deny", provenance: "role-or-operator" },
      askAll("shell", "git push*"),
    ]
    const denyOnly: NativeForeignCoverage = {
      channels: [{ id: "deny-only", actions: ["shell"], denyInterception: true, evidence: "pre-action deny interception" }],
    }
    const run = async (label: string, mediated: boolean, coverage?: NativeForeignCoverage) => {
      const store = memoryStore()
      const journal: Record<string, unknown>[] = []
      const engine = stubEngine({ sessionId: `foreign-68-mixed-${label}`, modes: modesOf("plan", ["default", "plan"]) })
      const sessionID = `ses_68_mixed_${label}`
      const driver = makeDriver({
        profile: antigravityProfile, store, spawnEngine: engine.spawnEngine, journal,
        ...(mediated ? {} : { permissionBridge: null }),
        ...(coverage === undefined ? {} : { foreignCoverage: coverage }),
        roleScope: async () => ({ kind: "resolved", agent: "build", rules: mixedRules, complete: true }),
      })
      const result = await runTurn(driver, antigravityProfile, sessionID, simulatedNativeIds("antigravity"), history("git push"), "build")
      return { store, journal, engine, sessionID, result }
    }
    for (const [label, mediated, coverage] of [["ask-only", true, undefined], ["deny-only", false, denyOnly]] as const) {
      const refused = await run(label, mediated, coverage)
      expect(refused.result.error).toContain("restricted action classes [shell]")
      expect({ methods: refused.engine.state.methods, modeWrites: refused.engine.state.modeWrites, storeSize: refused.store.data.size })
        .toEqual({ methods: [], modeWrites: [], storeSize: 0 })
      expect(refusedRows(refused.journal)).toEqual([
        expect.objectContaining({ reason: "scoped-role-uncovered", session: refused.sessionID, agent: "build", denied: ["shell"], uncovered: ["shell"] }),
      ])
    }
    const joint = await run("joint", true, denyOnly)
    expect(joint.result.error).toBe("")
    expect(joint.result.parts.at(-1)?.type).toBe("finish")
    expect({ methods: joint.engine.state.methods, modeWrites: joint.engine.state.modeWrites, prompts: joint.engine.state.prompts })
      .toEqual({ methods: ["session/new", "session/set_mode", "session/prompt"], modeWrites: ["default"], prompts: ["foreign-68-mixed-joint"] })
    expect(bindingOf(joint.store, joint.sessionID)?.scopePolicy).toMatchObject({
      posture: "resolved", agent: "build", denied: ["shell"], coverage: ["deny-only", "asking-mode"],
    })
    expect(refusedRows(joint.journal)).toEqual([])
  })
})

test("Devin exempts only host subagent asks backed by a live same-provider grant", async () => {
  for (const [action, agents, allowed] of [
    ["subagent", ["helper"], true], ["subagent", [], false], ["run_subagent", ["helper"], false],
  ] as const) {
    const engine = stubEngine()
    const store = memoryStore()
    const driver = makeDriver({
      profile: devinProfile, store, spawnEngine: engine.spawnEngine, autoBridgeAgents: agents,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [allowAllRule, askAll(action)], complete: true }),
    })
    const result = await runTurn(driver, devinProfile, "ses_auto", simulatedNativeIds("devin"), history("ask"), "build")
    if (allowed) {
      expect(result.error).toBe("")
      expect(engine.state.prompts).toHaveLength(1)
    } else {
      expect(result.error).toContain("devin-acp-lacks-edit-asking-mode")
      expect(engine.state.methods).toEqual([])
      expect(store.data.size).toBe(0)
    }
  }
})

test("Copilot coverage requires a declared asking mode when the peer provides its catalog", () => {
  const coverage = (availableModeIds: string[], mode?: string) => evaluateAskingCoverageSupport({
    harness: githubCopilotProfile.id, metadata: githubCopilotProfile.permissionMetadata,
    permissionMediationAvailable: true, permissionsFacetValue: "off", availableModeIds,
    ...(mode === undefined ? {} : { mode }),
  })
  for (const modes of [[], [AUTOPILOT_MODE_URI], ["https://elsewhere.invalid/#agent"]]) {
    expect(coverage(modes)).toMatchObject({ kind: "unsupported", reason: "asking-mode-unadvertised" })
  }
  for (const mode of [AGENT_MODE_URI, "agent", "default"]) expect(coverage([mode]).kind).toBe("supported")
  expect(coverage([AGENT_MODE_URI], "agent").kind).toBe("supported")
  for (const mode of ["plan", "custom-mode", "https://elsewhere.invalid/#agent"]) {
    expect(coverage([AGENT_MODE_URI], mode)).toMatchObject({ kind: "unsupported", reason: "mode-not-asking" })
  }
})

describe("ACP-V2-68 Plan 15 slice 1: Copilot asking requires live agent mode and confirmed allow_all=off", () => {
  const runCopilot = async (input: { readonly label: string; readonly modes: StubModes; readonly configOptions: readonly ConfigOption[]; readonly unconfirmed?: readonly string[] }) => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const engine = stubEngine({
      sessionId: `foreign-68-copilot-${input.label}`, modes: input.modes, configOptions: input.configOptions,
      ...(input.unconfirmed === undefined ? {} : { unconfirmedConfigIds: input.unconfirmed }),
    })
    const driver = makeDriver({
      profile: githubCopilotProfile, store, spawnEngine: engine.spawnEngine, journal,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: shellAskRules, complete: true }),
    })
    const result = await runTurn(driver, githubCopilotProfile, `ses_68_copilot_${input.label}`, simulatedNativeIds(githubCopilotProfile.provider), history("run shell"), "build")
    return { engine, journal, result, store }
  }
  const policyErrors = (journal: readonly Record<string, unknown>[]) => journal.filter((entry) => entry.event === "session-policy-error")

  for (const confirmed of [false, true]) {
    test(`Copilot rechecks a previously off permission facet after set_mode (confirmed=${confirmed})`, async () => {
      const { engine, result } = await runCopilot({
        label: `cached-${confirmed}`, modes: modesOf(PLAN_MODE_URI, [AGENT_MODE_URI, PLAN_MODE_URI]),
        configOptions: allowAllOptions("off"), unconfirmed: confirmed ? [] : ["allow_all"],
      })
      expect(engine.state.methods).toEqual([
        "session/new", "session/set_mode", "session/set_config_option", ...(confirmed ? ["session/prompt"] : []),
      ])
      expect(engine.state.configWrites).toEqual([
        { sessionId: `foreign-68-copilot-cached-${confirmed}`, configId: "allow_all", value: "off" },
      ])
      if (confirmed) expect(result.error).toBe("")
      else expect(result.error).toContain("not confirmed")
    })
  }

  test("autopilot-only live modes refuse asking before persisting a binding even with allow_all=off", async () => {
    const { engine, journal, result, store } = await runCopilot({ label: "autopilot-only", modes: modesOf(AUTOPILOT_MODE_URI, [AUTOPILOT_MODE_URI]), configOptions: allowAllOptions("off") })
    expect(result.error).toContain("does not advertise default mode")
    expect({ methods: engine.state.methods, modeWrites: engine.state.modeWrites, configWrites: engine.state.configWrites, prompts: engine.state.prompts })
      .toEqual({ methods: ["session/new"], modeWrites: [], configWrites: [], prompts: [] })
    expect(store.data.size).toBe(0)
    expect(refusedRows(journal)).toEqual([expect.objectContaining({ reason: "asking-mode-unadvertised" })])
    expect(policyErrors(journal)).toEqual([])
  })

  const copilotScope = async (): Promise<NativeRoleScope> => ({ kind: "resolved", agent: "build", rules: shellAskRules, complete: true })
  const agentModes = modesOf(AGENT_MODE_URI, [AGENT_MODE_URI, AUTOPILOT_MODE_URI])
  const turn = (driver: NativeDelegationDriver, id: string, ...texts: string[]) =>
    runTurn(driver, githubCopilotProfile, id, simulatedNativeIds(githubCopilotProfile.provider), history(...texts), "build")

  test.each(["combined", "split", "confirmed"])("a mode-only cold load rechecks off after autopilot (%s)", async (variant) => {
    const store = memoryStore()
    const initial = stubEngine({ sessionId: "copilot-early", modes: agentModes, configOptions: allowAllOptions("off") })
    const first = makeDriver({ profile: githubCopilotProfile, store, spawnEngine: initial.spawnEngine, roleScope: copilotScope })
    expect((await turn(first, "ses_early", "one")).error).toBe("")
    await first.close()
    const prior = bindingOf(store, "ses_early")
    const engine = stubEngine({
      sessionId: "copilot-early", modes: agentModes,
      configOptions: allowAllOptions("off"), unconfirmedConfigIds: variant === "confirmed" ? [] : ["allow_all"],
    })
    const driver = makeDriver({
      profile: githubCopilotProfile, store, roleScope: copilotScope,
      spawnEngine: async ({ events }) => {
        const peer = await engine.spawnEngine()
        return {
          ...peer,
          loadSession: async (id, ...args) => {
            const options = [...allowAllOptions("off")]
            if (variant === "combined") {
              options.push({ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: AUTOPILOT_MODE_URI,
                options: [AGENT_MODE_URI, AUTOPILOT_MODE_URI].map((value) => ({ value, name: value })) })
            } else {
              events.onUpdate?.(id, { sessionUpdate: "current_mode_update", currentModeId: AUTOPILOT_MODE_URI }, {})
            }
            events.onUpdate?.(id, { sessionUpdate: "config_option_update", configOptions: options }, {})
            const { modes } = await peer.loadSession(id, ...args)
            return { modes }
          },
        }
      },
    })
    const result = await turn(driver, "ses_early", "one", "two")
    expect(engine.state.configWrites).toEqual([{ sessionId: "copilot-early", configId: "allow_all", value: "off" }])
    if (variant === "confirmed") {
      expect(result.error).toBe("")
      expect(engine.state.methods).toEqual(["session/load", "session/set_config_option", "session/prompt"])
      return
    }
    expect(result.error).toContain("not confirmed")
    expect(engine.state.methods).toEqual(["session/load", "session/set_config_option"])
    expect(bindingOf(store, "ses_early")).toEqual(prior)
  })

  test("recycling a refused id cannot lend its permission facet to a different mint", async () => {
    const store = memoryStore()
    const engine = stubEngine({ modes: agentModes })
    let count = 0
    const driver = makeDriver({
      profile: githubCopilotProfile, store, roleScope: copilotScope,
      spawnEngine: async () => {
        const peer = await engine.spawnEngine()
        return { ...peer, newSession: async (...args) => {
          const result = await peer.newSession(...args)
          return ++count === 1
            ? { ...result, modes: modesOf(AUTOPILOT_MODE_URI, [AUTOPILOT_MODE_URI]), configOptions: [...allowAllOptions("off")] }
            : result
        } }
      },
    })
    expect((await turn(driver, "ses_refused", "first")).error).toContain("does not advertise default mode")
    expect((await turn(driver, "ses_reused", "second")).error).toContain("omits required permissions facet")
    expect(engine.state.methods).toEqual(["session/new", "session/new"])
    expect(store.data.size).toBe(0)
  })

  test.each(["mode", "permissions", "cold permissions"])("a %s change while persisting sent prevents dispatch and restores the cursor", async (changed) => {
    const id = "copilot-save"
    const store = memoryStore()
    const cold = changed === "cold permissions"
    if (cold) {
      const initial = stubEngine({ sessionId: id, modes: agentModes, configOptions: allowAllOptions("off") })
      const first = makeDriver({ profile: githubCopilotProfile, store, spawnEngine: initial.spawnEngine, roleScope: copilotScope })
      expect((await turn(first, "ses_save", "one")).error).toBe("")
      await first.close()
    }
    const prior = bindingOf(store, "ses_save")
    const engine = stubEngine({ sessionId: id, modes: agentModes, configOptions: allowAllOptions("off") })
    let change: (() => void) | undefined
    let changes = 0
    const driver = makeDriver({
      profile: githubCopilotProfile, roleScope: copilotScope,
      store: { ...store, set: async (key, value) => {
        await store.set(key, value)
        if (bindingOf(store, "ses_save")?.phase === "sent") {
          changes++
          change?.()
        }
      } },
      spawnEngine: async ({ events }) => {
        change = () => events.onUpdate?.(id, changed === "mode"
          ? { sessionUpdate: "current_mode_update", currentModeId: AUTOPILOT_MODE_URI }
          : { sessionUpdate: "config_option_update", configOptions: [...allowAllOptions("on")] }, {})
        return engine.spawnEngine()
      },
    })
    const result = await turn(driver, "ses_save", "one", ...(cold ? ["two"] : []))
    expect(changes).toBeGreaterThan(0)
    expect(engine.state.methods).toEqual([cold ? "session/load" : "session/new"])
    expect(result.error).toContain("confirm")
    if (cold) {
      expect(prior?.consumedInputs?.length).toBeGreaterThan(0)
      expect(bindingOf(store, "ses_save")).toMatchObject({ turn: 1, phase: "acknowledged", consumedInputs: prior?.consumedInputs })
    } else expect(bindingOf(store, "ses_save")).toMatchObject({ turn: 0 })
  })

  test("a mode change during permission confirmation cannot authorize a prompt under autopilot", async () => {
    const engine = stubEngine({
      sessionId: "copilot-changing", modes: modesOf(AGENT_MODE_URI, [AGENT_MODE_URI, AUTOPILOT_MODE_URI]),
      configOptions: allowAllOptions("on"),
    })
    const driver = makeDriver({
      profile: githubCopilotProfile, store: memoryStore(),
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: shellAskRules, complete: true }),
      spawnEngine: async ({ events }) => {
        const peer = await engine.spawnEngine()
        return {
          ...peer,
          setConfigOption: async (sessionId, id, value) => {
            const result = await peer.setConfigOption(sessionId, id, value)
            events.onUpdate?.(sessionId, { sessionUpdate: "current_mode_update", currentModeId: AUTOPILOT_MODE_URI }, {})
            return result
          },
        }
      },
    })
    const result = await runTurn(driver, githubCopilotProfile, "ses_changed", simulatedNativeIds(githubCopilotProfile.provider), history("ask"), "build")
    expect(engine.state.methods).toEqual(["session/new", "session/set_config_option"])
    expect(result.error).toContain("mode")
  })

  test("unconfirmed allow_all=off write refuses before prompt even after a successful set_mode", async () => {
    const { engine, journal, result } = await runCopilot({
      label: "unconfirmed-facet", modes: modesOf(PLAN_MODE_URI, [AGENT_MODE_URI, PLAN_MODE_URI, AUTOPILOT_MODE_URI]),
      configOptions: allowAllOptions("on"), unconfirmed: ["allow_all"],
    })
    expect(result.error).toContain("permissions option allow_all")
    expect(result.error).toContain("not confirmed")
    expect({ methods: engine.state.methods, modeWrites: engine.state.modeWrites, configWrites: engine.state.configWrites, prompts: engine.state.prompts }).toEqual({
      methods: ["session/new", "session/set_mode", "session/set_config_option"], modeWrites: [AGENT_MODE_URI],
      configWrites: [{ sessionId: "foreign-68-copilot-unconfirmed-facet", configId: "allow_all", value: "off" }], prompts: [],
    })
    expect(policyErrors(journal)).toEqual([expect.objectContaining({ foreignSession: "foreign-68-copilot-unconfirmed-facet", message: expect.stringContaining("allow_all") })])
  })
})

describe("ACP-V2-68 Plan 15 slice 1: five active adapter driver outcomes on fresh, warm and resumed turns", () => {
  interface AdapterEngineSetup {
    readonly modes: StubModes
    readonly configOptions?: readonly ConfigOption[]
  }
  interface FiveAdapterCase {
    readonly profile: HarnessProfile
    readonly positive: AdapterEngineSetup
    readonly resumedPositive: AdapterEngineSetup
    readonly missing: AdapterEngineSetup
    readonly modeWrite: string
    readonly coverage: readonly string[]
    readonly refusedReason: string
    readonly missingError: string
    readonly agent?: string
    readonly rules?: readonly NativePermissionRule[]
    readonly denied?: readonly string[]
    readonly configWrite?: { readonly configId: string; readonly value: string }
  }
  const copilotModes = [AGENT_MODE_URI, PLAN_MODE_URI, AUTOPILOT_MODE_URI]
  const cases: readonly FiveAdapterCase[] = [
    {
      profile: devinProfile, agent: "reader", rules: readerRules, modeWrite: "ask", coverage: ["read-only-mode"], denied: ["edit", "shell"],
      positive: { modes: modesOf("accept-edits", ["accept-edits", "smart", "ask", "plan", "bypass"]) },
      resumedPositive: { modes: modesOf("ask", ["accept-edits", "smart", "ask", "plan", "bypass"]) },
      missing: { modes: modesOf("accept-edits", ["accept-edits", "smart", "plan", "bypass"]) },
      refusedReason: "asking-mode-unadvertised", missingError: "does not advertise ask mode",
    },
    {
      profile: antigravityProfile, modeWrite: "default", coverage: ["asking-mode"],
      positive: { modes: modesOf("plan", ["default", "plan"]) },
      resumedPositive: { modes: modesOf("default", ["default", "plan"]) },
      missing: { modes: modesOf("plan", ["plan", "yolo"]) },
      refusedReason: "asking-mode-unadvertised", missingError: "does not advertise default mode",
    },
    {
      profile: claudeAcpProfile, modeWrite: "default", coverage: ["asking-mode"],
      positive: { modes: modesOf("plan", ["auto", "acceptEdits", "plan", "default", "bypassPermissions"]) },
      resumedPositive: { modes: modesOf("default", ["default", "acceptEdits", "plan", "auto", "bypassPermissions"]) },
      missing: { modes: modesOf("plan", ["acceptEdits", "plan", "auto"]) },
      refusedReason: "asking-mode-unadvertised", missingError: "does not advertise default mode",
    },
    {
      profile: cursorProfile, modeWrite: "agent", coverage: ["asking-mode"],
      positive: { modes: modesOf("plan", ["agent", "plan", "ask"]) },
      resumedPositive: { modes: modesOf("default", ["default", "plan", "ask"]) },
      missing: { modes: modesOf("plan", ["plan", "ask"]) },
      refusedReason: "asking-mode-unadvertised", missingError: "does not advertise agent mode",
    },
    {
      profile: githubCopilotProfile, modeWrite: AGENT_MODE_URI, coverage: ["permissions-facet-asking"],
      configWrite: { configId: "allow_all", value: "off" },
      positive: { modes: modesOf(PLAN_MODE_URI, copilotModes), configOptions: allowAllOptions("on") },
      resumedPositive: { modes: modesOf(AGENT_MODE_URI, copilotModes), configOptions: allowAllOptions("off") },
      missing: { modes: modesOf(PLAN_MODE_URI, copilotModes), configOptions: [] },
      refusedReason: "asking-permissions-facet-unadvertised", missingError: "omits required permissions facet allow_all=off",
    },
  ]
  const effects = (engine: { readonly state: StubEngineState }) => ({
    methods: engine.state.methods, modeWrites: engine.state.modeWrites,
    configWrites: engine.state.configWrites, prompts: engine.state.prompts,
  })
  const stubFor = (setup: AdapterEngineSetup, sessionId: string) => stubEngine({
    sessionId, modes: setup.modes,
    ...(setup.configOptions === undefined ? {} : { configOptions: setup.configOptions }),
  })

  for (const item of cases) {
    test.each([false, true])(`${item.profile.id}: fail closed on unavailable modes (omitted=%s)`, async (omitted) => {
      const { profile, agent = "build", rules = shellAskRules } = item
      const store = memoryStore()
      const journal: Record<string, unknown>[] = []
      const engine = stubFor({ ...item.resumedPositive, modes: modesOf(item.modeWrite, []) }, "foreign-missing")
      const driver = makeDriver({
        profile, store, journal,
        roleScope: async () => ({ kind: "resolved", agent, rules, complete: true }),
        spawnEngine: async () => {
          const peer = await engine.spawnEngine()
          if (!omitted) return peer
          return { ...peer, newSession: async (...args) => {
            const { modes: _modes, ...result } = await peer.newSession(...args)
            return result
          } }
        },
      })
      const result = await runTurn(driver, profile, "ses_missing", simulatedNativeIds(profile.provider), history("ask"), agent)
      expect(result.error).toContain("does not advertise")
      expect(engine.state.methods).toEqual(["session/new"])
      if (omitted && item.coverage.includes("asking-mode")) {
        expect(journal.some((row) => row.event === "session-policy-error")).toBe(true)
      } else {
        expect(refusedRows(journal)).toEqual([expect.objectContaining({ reason: "asking-mode-unadvertised" })])
        expect(store.data.size).toBe(0)
      }
    })

    test(`${item.profile.id}: fresh, warm and resumed turns match live posture and dropped live capability refuses`, async () => {
      const sessionID = `ses_68_table_${item.profile.id}`
      const foreignId = `foreign-68-table-${item.profile.id}`
      const agent = item.agent ?? "build"
      const rules = item.rules ?? shellAskRules
      const denied = item.denied ?? ["shell"]
      const configWrites = item.configWrite === undefined ? [] : [item.configWrite]
      const methods = item.configWrite === undefined
        ? ["session/new", "session/set_mode", "session/prompt"]
        : ["session/new", "session/set_mode", "session/set_config_option", "session/prompt"]
      const sim = simulatedNativeIds(item.profile.provider)
      const roleScope = async (): Promise<NativeRoleScope> => ({ kind: "resolved", agent, rules, complete: true })
      const open = (setup: AdapterEngineSetup, targetStore: ReturnType<typeof memoryStore>) => {
        const journal: Record<string, unknown>[] = []
        const engine = stubFor(setup, foreignId)
        const driver = makeDriver({ profile: item.profile, store: targetStore, spawnEngine: engine.spawnEngine, journal, roleScope })
        return { engine, journal, driver }
      }
      const expectRefused = async (
        setup: AdapterEngineSetup,
        targetStore: ReturnType<typeof memoryStore>,
        prompt: readonly LanguageModelV3Message[],
        expectedMethods: string[],
      ) => {
        const opened = open(setup, targetStore)
        const result = await runTurn(opened.driver, item.profile, sessionID, sim, prompt, agent)
        await opened.driver.close()
        expect(result.error).toContain(item.missingError)
        expect(effects(opened.engine)).toEqual({ methods: expectedMethods, modeWrites: [], configWrites: [], prompts: [] })
        expect(refusedRows(opened.journal)).toEqual([expect.objectContaining({ reason: item.refusedReason, session: sessionID })])
      }

      const store = memoryStore()
      const firstOpen = open(item.positive, store)
      const first = await runTurn(firstOpen.driver, item.profile, sessionID, sim, history("turn one"), agent)
      expect(first.error).toBe("")
      expect(first.parts.at(-1)?.type).toBe("finish")
      expect(effects(firstOpen.engine)).toEqual({
        methods, modeWrites: [item.modeWrite],
        configWrites: configWrites.map((write) => ({ sessionId: foreignId, ...write })), prompts: [foreignId],
      })
      const freshBinding = bindingOf(store, sessionID)
      expect(freshBinding?.scopePolicy).toMatchObject({ posture: "resolved", agent, denied, coverage: item.coverage })
      expect(refusedRows(firstOpen.journal)).toEqual([])
      expect(policyRows(firstOpen.journal).map((row) => [row.turn, row.scope_coverage])).toEqual([[1, item.coverage]])

      const warm = await runTurn(firstOpen.driver, item.profile, sessionID, sim, history("turn one", "turn two"), agent)
      expect(warm.error).toBe("")
      expect(warm.parts.at(-1)?.type).toBe("finish")
      expect(firstOpen.engine.state.methods).toEqual([...methods, "session/prompt"])
      expect(firstOpen.engine.state.modeWrites).toEqual([item.modeWrite])
      expect(firstOpen.engine.state.configWrites).toHaveLength(configWrites.length)
      expect(firstOpen.engine.state.prompts).toEqual([foreignId, foreignId])
      const warmBinding = bindingOf(store, sessionID)
      expect(warmBinding).toMatchObject({ turn: 2, phase: "acknowledged", scopePolicy: freshBinding?.scopePolicy })
      expect(refusedRows(firstOpen.journal)).toEqual([])
      expect(policyRows(firstOpen.journal).map((row) => [row.turn, row.scope_coverage])).toEqual([[1, item.coverage], [2, item.coverage]])
      await firstOpen.driver.close()

      await expectRefused(item.missing, store, history("turn one", "turn two", "turn three"), ["session/load"])
      expect(bindingOf(store, sessionID)).toEqual(warmBinding)

      const resumedOpen = open(item.resumedPositive, store)
      const resumed = await runTurn(resumedOpen.driver, item.profile, sessionID, sim, history("turn one", "turn two", "turn three"), agent)
      expect(resumed.error).toBe("")
      expect(resumed.parts.at(-1)?.type).toBe("finish")
      expect(effects(resumedOpen.engine)).toEqual({ methods: ["session/load", "session/prompt"], modeWrites: [], configWrites: [], prompts: [foreignId] })
      expect(bindingOf(store, sessionID)).toMatchObject({ turn: 3, scopePolicy: freshBinding?.scopePolicy })
      expect(refusedRows(resumedOpen.journal)).toEqual([])
      expect(policyRows(resumedOpen.journal).map((row) => [row.turn, row.scope_coverage])).toEqual([[3, item.coverage]])
      await resumedOpen.driver.close()

      const freshStore = memoryStore()
      await expectRefused(item.missing, freshStore, history("turn one"), ["session/new"])
      expect(freshStore.data.size).toBe(0)
    })
  }
})

describe("ACP-V2-68 Pass-2: asking refusal copy derives live modes from permissionMetadata", () => {
  test("uses delegated, plan, and read-only Q&A metadata modes and omits bypass", () => {
    const message = askingRefusalMessage(
      {
        id: "fixture",
        delegatedMode: "code",
        permissionMetadata: {
          harnessId: "fixture",
          delegatedMode: "code",
          delegatedModes: ["code", "fast", "bypass"],
          planMode: "design",
          planModes: ["design"],
          readOnlyQaModes: [],
          autoApprovingModes: ["code", "fast", "bypass"],
          askingPosture: {
            kind: "none",
            reason: "devin-acp-lacks-edit-asking-mode",
            readOnlyQa: {
              modes: ["qa"],
              coveredDenyClasses: ["edit", "shell"],
              requiresLiveModeVerification: true,
            },
          },
        },
      },
      "devin-acp-lacks-edit-asking-mode",
      "build",
      "session",
      ["shell"],
    )
    expect(message).toContain("use one of fixture's live modes (code, fast, design, or read-only qa)")
    expect(message).not.toContain("accept-edits")

    // Two-item lists omit the Oxford comma, honor planMode even when planModes is empty, and trim blanks.
    const twoItem = askingRefusalMessage(
      {
        id: "pair",
        delegatedMode: "code",
        permissionMetadata: {
          harnessId: "pair",
          delegatedMode: " code ",
          delegatedModes: ["", "   ", "bypass"],
          planMode: " plan ",
          planModes: [],
          readOnlyQaModes: [],
          autoApprovingModes: ["code", "bypass"],
          askingPosture: {
            kind: "none",
            reason: "devin-acp-lacks-edit-asking-mode",
            readOnlyQa: { modes: ["  "], coveredDenyClasses: ["edit"], requiresLiveModeVerification: true },
          },
        },
      },
      "devin-acp-lacks-edit-asking-mode",
      "build",
      "session",
      ["edit"],
    )
    expect(twoItem).toContain("use one of pair's live modes (code or plan)")
  })
})

describe("ACP-V2-68 Wave A: confirmPosture validates unconditionally before persisting sent or consuming queued calls", () => {
  test("when facet is undefined, a stale mode confirmation rejects inside assertBypass before persisting sent or consuming servedCalls", async () => {
    const store = memoryStore()
    const sentWrites: string[] = []
    let servedConsumed = 0
    const modeOption = (currentValue: string, choices: readonly string[]): ConfigOption => ({
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue,
      options: choices.map((value) => ({ value, name: value })),
    })
    const methods: string[] = []
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: process.cwd(),
      sessionParentage: rootParentage,
      storage: {
        get: (key) => store.get(key),
        set: async (key, value) => {
          const parsed = readSessionBindingDocument(value)
          if (parsed.kind === "ok" && parsed.binding.kind === "owned-trajectory" && parsed.binding.phase === "sent") {
            sentWrites.push(key)
          }
          await store.set(key, value)
        },
        remove: (key) => store.remove(key),
      },
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: shellAskRules, complete: true }),
      permissionBridge: { ask: async () => { throw new Error("unexpected permission request") } },
      servedCalls: () => ({
        matched: [],
        consume: () => { servedConsumed += 1 },
      }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => {
          methods.push("session/new")
          return {
            sessionId: "foreign-68-stale-facetless",
            configOptions: [modeOption("plan", ["default", "plan"])],
          }
        },
        loadSession: async () => ({}),
        prompt: async () => {
          methods.push("session/prompt")
          return { stopReason: "end_turn", text: "ok", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => {
          methods.push("session/set_mode")
          return {}
        },
        setConfigOption: async () => {
          methods.push("session/set_config_option")
          // Reports currentValue="default" while dropping "default" from available options.
          return { configOptions: [modeOption("default", ["plan"])] }
        },
        close: async () => {},
      }),
    })
    drivers.push(driver)

    const result = await runTurn(
      driver,
      antigravityProfile,
      "ses_68_stale_facetless",
      simulatedNativeIds(antigravityProfile.provider),
      history("run shell"),
      "build",
    )
    expect(result.error).toContain("no longer confirms mode default")
    expect(methods).toEqual(["session/new", "session/set_config_option"])
    expect(sentWrites).toEqual([])
    expect(servedConsumed).toBe(0)
    expect(bindingOf(store, "ses_68_stale_facetless")).toMatchObject({ turn: 0 })
  })
})
