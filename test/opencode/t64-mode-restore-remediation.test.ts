import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, type LoadSessionResult, type NewSessionResult, type PromptContent, type PromptOutcome, type SessionUpdate } from "../../src/acp"
import type { ForeignSessionCatalog } from "../../src/acp-session-core"
import type { NativeRoleScope, NativeSessionParentage } from "../../src/core/permission-policy"
import { antigravityProfile } from "../../src/harness-antigravity"
import { devinProfile, githubCopilotProfile, type HarnessProfile } from "../../src/harness-profile"
import { wrapV1HarnessEngine } from "../../src/harnesses/v1-session"
import { addOrActivateAccount } from "../../src/opencode/harness-auth-state"
import { NATIVE_CONSUMED_KEY, consumedStamp } from "../../src/opencode/native-inputs"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  ROOT_BINDING_PREFIX,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativePermissionBridge,
} from "../../src/opencode/provider-adapter"
import { runtimeForDriver } from "../../src/opencode/runtime/state"
import { stubMeta } from "../support/engine"
import { rootParentage, verifiedChildParentage } from "../support/parentage"

const cleanups: Array<() => Promise<void>> = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

type MemoryStore = NativeDelegationStore & { readonly map: Map<string, unknown> }

const memoryStore = (): MemoryStore => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const collectParts = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    parts.push(next.value)
  }
  return parts
}

const errorMessages = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    .join("\n")

const buildScope = (agent: string): NativeRoleScope => ({
  kind: "resolved",
  agent,
  rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
  complete: true,
})

const planScope = (): NativeRoleScope => ({
  kind: "resolved",
  agent: "plan",
  rules: [
    { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
    { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
  ],
  complete: true,
})

const allowPermissionBridge: NativePermissionBridge = {
  ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", source: "policy" }),
}

interface RpcCall {
  readonly method: "session/new" | "session/load" | "session/set_mode" | "session/set_config_option" | "session/prompt" | "session/prompt-rejected" | "session/cancel"
  readonly sessionId?: string
  readonly modeId?: string
  readonly content?: string
}

interface HarnessOptions {
  readonly profile: HarnessProfile
  readonly cwd: string
  readonly storage: MemoryStore
  readonly newMode: string
  readonly availableModes: readonly string[]
  readonly modelId: string
  readonly loadMode?: string
  readonly sessionParentage?: (sessionID: string) => Promise<NativeSessionParentage>
  readonly roleScope?: (input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>
  readonly allowAllOptions?: readonly string[]
  readonly initialAllowAll?: string
}

const buildHarness = (opts: HarnessOptions) => {
  const identity = {
    path: `/fixture/${opts.profile.id}-acp`,
    realpath: `/fixture/${opts.profile.id}-acp`,
    sha256: "b".repeat(64),
    dependencies: [] as const,
  }
  const dialect = opts.profile.id === "antigravity" ? "antigravity" : "devin"
  const rpcCalls: RpcCall[] = []
  const journalEntries: Record<string, unknown>[] = []
  let spawnCount = 0
  let newSeq = 0
  let rejectNextPrompt = false
  let failSetMode = false
  let activeAvailableModes: readonly string[] = opts.availableModes
  let activeLoadMode: string | undefined = opts.loadMode
  let currentAllowAll = opts.initialAllowAll
  const modesFor = () => activeAvailableModes.map((id) => ({ id, name: id }))
  const configOptionsFor = (modeId: string) => [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: modeId,
      options: modesFor().map((entry) => ({ value: entry.id, name: entry.name })),
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: opts.modelId,
      options: [{ value: opts.modelId, name: opts.modelId }],
    },
    ...(opts.allowAllOptions === undefined
      ? []
      : [
          {
            id: "allow_all",
            name: "Allow All",
            category: "permissions",
            type: "select",
            currentValue: currentAllowAll ?? opts.allowAllOptions[0]!,
            options: opts.allowAllOptions.map((value) => ({ value, name: value })),
          },
        ]),
  ]

  const driver: NativeDelegationDriver = createNativeDelegationDriver({
    profile: opts.profile,
    cwd: opts.cwd,
    storage: opts.storage,
    sessionParentage: opts.sessionParentage ?? rootParentage,
    permissionBridge: allowPermissionBridge,
    bridgeJournal: (entry) => journalEntries.push(entry),
    harnessPolicyEvidence: {
      harness: opts.profile.id,
      acpBinary: identity,
      evidence: "fixture:qualified",
    },
    roleScope: opts.roleScope ?? (async ({ agentID }) => (agentID === "plan" ? planScope() : buildScope(agentID))),
    spawnEngine: async () => {
      throw new Error("openSession owns engine creation")
    },
    openSession: async (launchInput) => {
      spawnCount += 1
      let alive = true
      let currentMode = opts.newMode
      const events = launchInput.events
      const engine = {
        get alive() {
          return alive
        },
        acpBinaryProvenance: { path: identity.path, version: "1.0.0", identity },
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        newSession: async (): Promise<NewSessionResult> => {
          const sid = `foreign_${opts.profile.id}_${++newSeq}`
          currentMode = opts.newMode
          rpcCalls.push({ method: "session/new", sessionId: sid, modeId: currentMode })
          return {
            sessionId: sid,
            modes: { currentModeId: currentMode, availableModes: modesFor() },
            configOptions: configOptionsFor(currentMode),
          }
        },
        loadSession: async (sessionId: string): Promise<LoadSessionResult> => {
          const loadMode = activeLoadMode ?? opts.newMode
          currentMode = loadMode
          rpcCalls.push({ method: "session/load", sessionId, modeId: loadMode })
          return {
            modes: { currentModeId: loadMode, availableModes: modesFor() },
            configOptions: configOptionsFor(loadMode),
          }
        },
        setMode: async (sessionId: string, modeId: string) => {
          rpcCalls.push({ method: "session/set_mode", sessionId, modeId })
          if (failSetMode) throw new Error("set_mode rejected by fixture")
          currentMode = modeId
          events.onUpdate?.(sessionId, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
          return {}
        },
        setConfigOption: async (sessionId: string, configId: string, value: string | boolean) => {
          const textValue = String(value)
          if (configId === "mode") {
            rpcCalls.push({ method: "session/set_config_option", sessionId, modeId: textValue })
            if (failSetMode) throw new Error("set_mode rejected by fixture")
            currentMode = textValue
          } else {
            if (configId === "allow_all") currentAllowAll = textValue
            rpcCalls.push({ method: "session/set_config_option", sessionId, content: `${configId}=${textValue}` })
          }
          return { configOptions: configOptionsFor(currentMode) }
        },
        prompt: async (sessionId: string, content: string | PromptContent[]): Promise<PromptOutcome> => {
          const text = typeof content === "string" ? content : JSON.stringify(content)
          if (rejectNextPrompt) {
            rejectNextPrompt = false
            rpcCalls.push({ method: "session/prompt-rejected", sessionId, modeId: currentMode, content: text })
            alive = false
            throw new AcpError(-32029, "test admission rejected before execution", undefined, "session/prompt", opts.profile.dialect)
          }
          rpcCalls.push({ method: "session/prompt", sessionId, modeId: currentMode, content: text })
          const chunk: SessionUpdate = {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `reply:${currentMode}` },
          }
          events.onUpdate?.(sessionId, chunk, stubMeta(dialect, chunk))
          return { stopReason: "end_turn", text: `reply:${currentMode}`, thoughts: "" }
        },
        cancel: async (sessionId: string) => {
          rpcCalls.push({ method: "session/cancel", sessionId })
        },
        close: async () => {
          alive = false
        },
      }
      return wrapV1HarnessEngine(opts.profile.id, engine)
    },
    assessFailure: ({ error }) =>
      error instanceof AcpError && error.wireMessage === "test admission rejected before execution"
        ? { delivery: { kind: "rejected", response: error, evidence: "scripted fixture rejects before recording the turn" } }
        : { delivery: { kind: "unknown" } },
    retryClock: { now: () => 0, wait: async () => {} },
  })
  cleanups.push(() => driver.close())

  return {
    driver,
    provider: opts.profile.provider,
    rpcCalls,
    journalEntries,
    spawnCount: () => spawnCount,
    rejectNextPrompt: () => {
      rejectNextPrompt = true
    },
    failSetMode: (value = true) => {
      failSetMode = value
    },
    setAvailableModes: (next: readonly string[]) => {
      activeAvailableModes = next
    },
    setLoadMode: (mode: string) => {
      activeLoadMode = mode
    },
  }
}

type Harness = ReturnType<typeof buildHarness>

const runTurn = async (
  h: Harness,
  params: {
    readonly sessionID: string
    readonly agent: string
    readonly model: string
    readonly rows: readonly { readonly id: string; readonly kind: "user" | "other"; readonly text: string }[]
    readonly history: readonly { readonly id: string; readonly kind: "user" | "assistant" | "compaction" | "host-context"; readonly text: string }[]
    readonly prompt: LanguageModelV3CallOptions["prompt"]
  },
): Promise<LanguageModelV3StreamPart[]> => {
  const stamp = consumedStamp({
    rows: params.rows,
    evidence: "verified",
    history: params.history,
    role: { agent: params.agent, system: "", updates: [] },
  })
  const call: LanguageModelV3CallOptions = {
    headers: {
      "x-opencode-session-id": params.sessionID,
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      [NATIVE_DELEGATION_MODEL_HEADER]: params.model,
    },
    prompt: params.prompt,
    providerOptions: {
      [h.provider]: {
        [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)),
      },
    },
  }
  return collectParts((await h.driver.doStream(call)).stream)
}

const userTurn = (text: string) => ({
  rows: [{ id: "msg_u1", kind: "user" as const, text }],
  history: [{ id: "msg_u1", kind: "user" as const, text }],
  prompt: [{ role: "user" as const, content: [{ type: "text" as const, text }] }],
})

const continuationTurn = (first: string, reply: string, next: string) => ({
  rows: [
    { id: "msg_u1", kind: "user" as const, text: first },
    { id: "msg_a1", kind: "other" as const, text: reply },
    { id: "msg_u2", kind: "user" as const, text: next },
  ],
  history: [
    { id: "msg_u1", kind: "user" as const, text: first },
    { id: "msg_a1", kind: "assistant" as const, text: reply },
    { id: "msg_u2", kind: "user" as const, text: next },
  ],
  prompt: [
    { role: "user" as const, content: [{ type: "text" as const, text: first }] },
    { role: "assistant" as const, content: [{ type: "text" as const, text: reply }] },
    { role: "user" as const, content: [{ type: "text" as const, text: next }] },
  ],
})

describe("T64 Pass 2 E remediation", () => {
  test("fresh cross-harness switch into a peer booting in plan restores the new profile delegated mode, never the foreign baseline", async () => {
    const storage = memoryStore()
    const cwd = scratchDir("t64-p2-mode-xharness-")
    const sessionID = "ses_p2_switch_plan"

    const devin = buildHarness({
      profile: devinProfile,
      cwd,
      storage,
      newMode: "accept-edits",
      availableModes: ["accept-edits", "smart", "bypass", "plan"],
      modelId: "swe-2-high",
    })
    const first = userTurn("inspect repository")
    const t1 = await runTurn(devin, { sessionID, agent: "build", model: "swe-2-high", ...first })
    expect(errorMessages(t1)).toBe("")
    const bound = readSessionBindingDocument(storage.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
    expect(bound.kind).toBe("ok")
    if (bound.kind === "ok" && bound.binding.kind === "owned-trajectory") {
      expect(bound.binding.harness).toBe("devin")
      expect(Reflect.get(bound.binding, "baselineModeId")).toBe("accept-edits")
    }

    const agy = buildHarness({
      profile: antigravityProfile,
      cwd,
      storage,
      newMode: "plan",
      availableModes: ["default", "plan"],
      modelId: "gemini-4-carbon",
    })
    const switched = continuationTurn("inspect repository", "reply:accept-edits", "implement now")
    const t2 = await runTurn(agy, { sessionID, agent: "build", model: "gemini-4-carbon", ...switched })
    expect(errorMessages(t2)).toBe("")
    expect(agy.rpcCalls.some((call) => call.modeId === "accept-edits")).toBe(false)
    expect(agy.rpcCalls.some((call) => call.method === "session/set_mode" && call.modeId === "default")).toBe(true)
    expect(agy.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("default")
  })

  test("mid-build reconnect whose load returns plan under harness-owned policy restores execute mode before the retried prompt", async () => {
    const storage = memoryStore()
    const cwd = scratchDir("t64-p2-mode-reconnect-")
    const sessionID = "ses_p2_reconnect_plan"
    const h = buildHarness({
      profile: antigravityProfile,
      cwd,
      storage,
      newMode: "default",
      availableModes: ["default", "plan"],
      loadMode: "plan",
      modelId: "gemini-4-carbon",
    })
    const first = userTurn("inspect repository")
    const t1 = await runTurn(h, { sessionID, agent: "build", model: "gemini-4-carbon", ...first })
    expect(errorMessages(t1)).toBe("")

    h.rejectNextPrompt()
    const continuation = continuationTurn("inspect repository", "reply:default", "implement now")
    const t2 = await runTurn(h, { sessionID, agent: "build", model: "gemini-4-carbon", ...continuation })
    expect(errorMessages(t2)).toBe("")
    expect(h.spawnCount()).toBeGreaterThanOrEqual(2)
    expect(h.rpcCalls.some((call) => call.method === "session/prompt-rejected")).toBe(true)
    const loadIndex = h.rpcCalls.findIndex((call) => call.method === "session/load")
    const modeIndex = h.rpcCalls.findIndex((call, index) => index > loadIndex && call.method === "session/set_mode" && call.modeId === "default")
    const promptIndex = h.rpcCalls.findIndex((call, index) => index > loadIndex && call.method === "session/prompt")
    expect(loadIndex).toBeGreaterThanOrEqual(0)
    expect(modeIndex).toBeGreaterThan(loadIndex)
    expect(promptIndex).toBeGreaterThan(modeIndex)
    expect(h.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("default")
  })

  test("mid-build reconnect refuses before the retried prompt when restore mode write fails", async () => {
    const storage = memoryStore()
    const cwd = scratchDir("t64-p2-mode-refuse-")
    const sessionID = "ses_p2_reconnect_fail"
    const h = buildHarness({
      profile: antigravityProfile,
      cwd,
      storage,
      newMode: "default",
      availableModes: ["default", "plan"],
      loadMode: "plan",
      modelId: "gemini-4-carbon",
    })
    const first = userTurn("inspect repository")
    const t1 = await runTurn(h, { sessionID, agent: "build", model: "gemini-4-carbon", ...first })
    expect(errorMessages(t1)).toBe("")

    h.failSetMode()
    h.rejectNextPrompt()
    const continuation = continuationTurn("inspect repository", "reply:default", "implement now")
    const t2 = await runTurn(h, { sessionID, agent: "build", model: "gemini-4-carbon", ...continuation })
    expect(errorMessages(t2)).toContain("set_mode rejected by fixture")
    const loadIndex = h.rpcCalls.findIndex((call) => call.method === "session/load")
    expect(loadIndex).toBeGreaterThanOrEqual(0)
    expect(h.rpcCalls.some((call, index) => index > loadIndex && call.method === "session/set_mode" && call.modeId === "default")).toBe(true)
    expect(h.rpcCalls.some((call, index) => index > loadIndex && call.method === "session/prompt")).toBe(false)
    expect(h.rpcCalls.filter((call) => call.method === "session/prompt")).toHaveLength(1)
  })

  test("legitimate plan reconnect and ordinary execute reconnect keep their own modes without an execute restore", async () => {
    const cwd = scratchDir("t64-p2-mode-controls-")
    const planStorage = memoryStore()
    const planSession = "ses_p2_plan_control"
    const planHarness = buildHarness({
      profile: antigravityProfile,
      cwd,
      storage: planStorage,
      newMode: "plan",
      availableModes: ["default", "plan"],
      loadMode: "plan",
      modelId: "gemini-4-carbon",
    })
    const planTurn1 = userTurn("draft plan")
    const p1 = await runTurn(planHarness, { sessionID: planSession, agent: "plan", model: "gemini-4-carbon", ...planTurn1 })
    expect(errorMessages(p1)).toBe("")
    planHarness.rejectNextPrompt()
    const planNext = continuationTurn("draft plan", "reply:plan", "refine plan")
    const p2 = await runTurn(planHarness, { sessionID: planSession, agent: "plan", model: "gemini-4-carbon", ...planNext })
    expect(errorMessages(p2)).toBe("")
    const planLoad = planHarness.rpcCalls.findIndex((call) => call.method === "session/load")
    expect(planLoad).toBeGreaterThanOrEqual(0)
    expect(planHarness.rpcCalls.some((call, index) => index > planLoad && call.method === "session/set_mode")).toBe(false)
    expect(planHarness.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("plan")

    const execStorage = memoryStore()
    const execSession = "ses_p2_exec_control"
    const execHarness = buildHarness({
      profile: antigravityProfile,
      cwd,
      storage: execStorage,
      newMode: "default",
      availableModes: ["default", "plan"],
      loadMode: "default",
      modelId: "gemini-4-carbon",
    })
    const execTurn1 = userTurn("inspect repository")
    const e1 = await runTurn(execHarness, { sessionID: execSession, agent: "build", model: "gemini-4-carbon", ...execTurn1 })
    expect(errorMessages(e1)).toBe("")
    execHarness.rejectNextPrompt()
    const execNext = continuationTurn("inspect repository", "reply:default", "implement now")
    const e2 = await runTurn(execHarness, { sessionID: execSession, agent: "build", model: "gemini-4-carbon", ...execNext })
    expect(errorMessages(e2)).toBe("")
    expect(execHarness.rpcCalls.some((call) => call.method === "session/set_mode")).toBe(false)
    expect(execHarness.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("default")
  })

  test("reconnect live-mode lookup is account-scoped and leaves another account's observed mode untouched", async () => {
    const storage = memoryStore()
    await addOrActivateAccount(storage, antigravityProfile.id, {
      accountId: "acct_work",
      label: "Work",
      recordedAt: "2026-12-08T00:00:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })
    const cwd = scratchDir("t64-p2-mode-account-")
    const sessionID = "ses_p2_reconnect_account"
    const h = buildHarness({
      profile: antigravityProfile,
      cwd,
      storage,
      newMode: "default",
      availableModes: ["default", "plan"],
      loadMode: "plan",
      modelId: "gemini-4-carbon",
    })
    const first = userTurn("inspect repository")
    const t1 = await runTurn(h, { sessionID, agent: "build", model: "gemini-4-carbon", ...first })
    expect(errorMessages(t1)).toBe("")
    const bound = readSessionBindingDocument(storage.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
    expect(bound.kind).toBe("ok")
    if (bound.kind !== "ok" || bound.binding.kind !== "owned-trajectory") return
    expect(bound.binding.accountId).toBe("acct_work")
    const foreignSessionID = bound.binding.foreignSessionID

    const runtime = runtimeForDriver(h.driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return
    const otherAccountCatalog: ForeignSessionCatalog = {
      rawConfigOptions: [],
      mode: { source: "modes", optionId: "mode", currentModeId: "default", availableModeIds: ["default", "plan"] },
      otherOptions: new Map(),
    }
    runtime.sessionCatalogs.setFor("acct_other", foreignSessionID, otherAccountCatalog)

    h.rejectNextPrompt()
    const continuation = continuationTurn("inspect repository", "reply:default", "implement now")
    const t2 = await runTurn(h, { sessionID, agent: "build", model: "gemini-4-carbon", ...continuation })
    expect(errorMessages(t2)).toBe("")
    expect(h.rpcCalls.some((call) => call.method === "session/set_mode" && call.modeId === "default")).toBe(true)
    expect(h.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("default")
    expect(runtime.sessionCatalogs.getFor("acct_other", foreignSessionID)?.mode?.currentModeId).toBe("default")
    expect(runtime.sessionCatalogs.getFor("acct_work", foreignSessionID)?.mode?.currentModeId).toBe("default")
  })

  test("verified unrestricted child and brand-new qualified unrestricted custom primary root preserve vendor plan across Turn 1 and Turn 2/reconnect, while explicit plan -> custom primary and proven execute drift restore", async () => {
    const childStorage = memoryStore()
    const childCwd = scratchDir("t64-p2-mode-child-")
    const childSessionID = "ses_p2_child_in_plan"
    const childHarness = buildHarness({
      profile: devinProfile,
      cwd: childCwd,
      storage: childStorage,
      newMode: "plan",
      loadMode: "plan",
      availableModes: ["accept-edits", "plan"],
      modelId: "swe-2-high",
      sessionParentage: verifiedChildParentage("ses_p2_parent"),
    })
    const childTurn1 = await runTurn(childHarness, {
      sessionID: childSessionID,
      agent: "build",
      model: "swe-2-high",
      ...userTurn("child initial"),
    })
    expect(errorMessages(childTurn1)).toBe("")
    expect(childHarness.rpcCalls.some((call) => call.method === "session/set_mode")).toBe(false)
    expect(childHarness.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("plan")

    childHarness.rejectNextPrompt()
    const childTurn2 = await runTurn(childHarness, {
      sessionID: childSessionID,
      agent: "build",
      model: "swe-2-high",
      ...continuationTurn("child initial", "reply:plan", "child reconnect"),
    })
    expect(errorMessages(childTurn2)).toBe("")
    expect(childHarness.spawnCount()).toBeGreaterThanOrEqual(2)
    expect(childHarness.rpcCalls.some((call) => call.method === "session/set_mode")).toBe(false)
    expect(childHarness.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("plan")

    // Brand-new qualified unrestricted custom primary root booting and reconnecting in vendor plan: zero forced set_mode and no fabricated non-plan baseline.
    const customRootStorage = memoryStore()
    const customRootCwd = scratchDir("t64-p2-mode-custom-root-")
    const customSessionID = "ses_p2_custom_primary_root"
    const customRootHarness = buildHarness({
      profile: antigravityProfile,
      cwd: customRootCwd,
      storage: customRootStorage,
      newMode: "plan",
      loadMode: "plan",
      availableModes: ["default", "plan"],
      modelId: "gemini-4-carbon",
      sessionParentage: rootParentage,
    })
    const customTurn1 = await runTurn(customRootHarness, {
      sessionID: customSessionID,
      agent: "ship-it",
      model: "gemini-4-carbon",
      ...userTurn("custom primary root"),
    })
    expect(errorMessages(customTurn1)).toBe("")
    expect(customRootHarness.rpcCalls.some((call) => call.method === "session/set_mode")).toBe(false)
    expect(customRootHarness.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("plan")
    const customBound = readSessionBindingDocument(customRootStorage.map.get(`${ROOT_BINDING_PREFIX}${customSessionID}`))
    expect(customBound.kind).toBe("ok")
    if (customBound.kind === "ok" && customBound.binding.kind === "owned-trajectory") {
      expect(customBound.binding.baselineModeId).not.toBe("default")
    }

    customRootHarness.rejectNextPrompt()
    const customTurn2 = await runTurn(customRootHarness, {
      sessionID: customSessionID,
      agent: "ship-it",
      model: "gemini-4-carbon",
      ...continuationTurn("custom primary root", "reply:plan", "custom reconnect"),
    })
    expect(errorMessages(customTurn2)).toBe("")
    expect(customRootHarness.spawnCount()).toBeGreaterThanOrEqual(2)
    expect(customRootHarness.rpcCalls.some((call) => call.method === "session/set_mode")).toBe(false)
    expect(customRootHarness.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("plan")

    // Positive control 1: explicit primary plan -> custom execute ("ship-it") DOES restore execute mode.
    const p2cStorage = memoryStore()
    const p2cHarness = buildHarness({
      profile: antigravityProfile,
      cwd: scratchDir("t64-p2-mode-p2c-"),
      storage: p2cStorage,
      newMode: "plan",
      availableModes: ["default", "plan"],
      modelId: "gemini-4-carbon",
      sessionParentage: rootParentage,
    })
    const p2cTurn1 = await runTurn(p2cHarness, {
      sessionID: "ses_p2_plan_to_custom",
      agent: "plan",
      model: "gemini-4-carbon",
      ...userTurn("plan first"),
    })
    expect(errorMessages(p2cTurn1)).toBe("")
    const p2cTurn2 = await runTurn(p2cHarness, {
      sessionID: "ses_p2_plan_to_custom",
      agent: "ship-it",
      model: "gemini-4-carbon",
      ...continuationTurn("plan first", "reply:plan", "ship now"),
    })
    expect(errorMessages(p2cTurn2)).toBe("")
    expect(p2cHarness.rpcCalls.some((call) => call.method === "session/set_mode" && call.modeId === "default")).toBe(true)
    expect(p2cHarness.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("default")

    // Positive control 2: proven prior execute custom primary ("ship-it") drifting into plan on reconnect DOES restore.
    const driftStorage = memoryStore()
    const driftHarness = buildHarness({
      profile: antigravityProfile,
      cwd: scratchDir("t64-p2-mode-custom-drift-"),
      storage: driftStorage,
      newMode: "default",
      loadMode: "plan",
      availableModes: ["default", "plan"],
      modelId: "gemini-4-carbon",
      sessionParentage: rootParentage,
    })
    const driftTurn1 = await runTurn(driftHarness, {
      sessionID: "ses_p2_custom_drift",
      agent: "ship-it",
      model: "gemini-4-carbon",
      ...userTurn("start execute"),
    })
    expect(errorMessages(driftTurn1)).toBe("")
    expect(driftHarness.rpcCalls.some((call) => call.method === "session/set_mode")).toBe(false)
    driftHarness.rejectNextPrompt()
    const driftTurn2 = await runTurn(driftHarness, {
      sessionID: "ses_p2_custom_drift",
      agent: "ship-it",
      model: "gemini-4-carbon",
      ...continuationTurn("start execute", "reply:default", "reconnect after drift"),
    })
    expect(errorMessages(driftTurn2)).toBe("")
    expect(driftHarness.rpcCalls.some((call) => call.method === "session/set_mode" && call.modeId === "default")).toBe(true)
    expect(driftHarness.rpcCalls.filter((call) => call.method === "session/prompt").at(-1)?.modeId).toBe("default")
  })

  test("Copilot URI mode restore saves confirmed ...#agent (not nominal default), survives repeated restore/drift and URI/bare aliases, and reports confirmed effective_mode", async () => {
    const AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
    const PLAN_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"
    const storage = memoryStore()
    const cwd = scratchDir("t64-p2-copilot-uri-")
    const sessionID = "ses_p2_copilot_uri_restore"

    const devin = buildHarness({
      profile: devinProfile,
      cwd,
      storage,
      newMode: "accept-edits",
      availableModes: ["accept-edits", "smart", "plan"],
      modelId: "swe-2-high",
    })
    const t1 = await runTurn(devin, { sessionID, agent: "build", model: "swe-2-high", ...userTurn("turn 1 devin") })
    expect(errorMessages(t1)).toBe("")

    const copilot = buildHarness({
      profile: githubCopilotProfile,
      cwd,
      storage,
      newMode: PLAN_URI,
      loadMode: PLAN_URI,
      availableModes: [AGENT_URI, PLAN_URI],
      modelId: "gpt-5",
    })
    const msgs: Array<{ readonly id: string; readonly kind: "user" | "other"; readonly hist: "user" | "assistant"; readonly text: string }> = [
      { id: "msg_u1", kind: "user", hist: "user", text: "turn 1 devin" },
      { id: "msg_a1", kind: "other", hist: "assistant", text: "reply:accept-edits" },
      { id: "msg_u2", kind: "user", hist: "user", text: "restore 1" },
    ]
    const makePayload = () => ({
      rows: msgs.map((m) => ({ id: m.id, kind: m.kind, text: m.text })),
      history: msgs.map((m) => ({ id: m.id, kind: m.hist, text: m.text })),
      prompt: msgs.map((m) => ({
        role: m.hist,
        content: [{ type: "text" as const, text: m.text }],
      })),
    })

    // Restore #1 (cross-harness switch into Copilot booting in ...#plan): must restore ...#agent and save ...#agent, never nominal "default".
    const t2 = await runTurn(copilot, { sessionID, agent: "build", model: "gpt-5", ...makePayload() })
    expect(errorMessages(t2)).toBe("")
    expect(copilot.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe(AGENT_URI)
    const b2 = readSessionBindingDocument(storage.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
    expect(b2.kind).toBe("ok")
    if (b2.kind === "ok" && b2.binding.kind === "owned-trajectory") {
      expect(b2.binding.baselineModeId).toBe(AGENT_URI)
    }
    const policy2 = copilot.journalEntries.filter((e) => e["event"] === "session-policy").at(-1)
    expect(policy2?.["effective_mode"]).toBe(AGENT_URI)

    // Switch build -> plan, then plan -> build (Restore #2): must succeed using saved ...#agent.
    msgs.push(
      { id: "msg_a2", kind: "other", hist: "assistant", text: `reply:${AGENT_URI}` },
      { id: "msg_u3", kind: "user", hist: "user", text: "enter plan" },
    )
    const t3 = await runTurn(copilot, { sessionID, agent: "plan", model: "gpt-5", ...makePayload() })
    expect(errorMessages(t3)).toBe("")
    expect(copilot.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe(PLAN_URI)

    msgs.push(
      { id: "msg_a3", kind: "other", hist: "assistant", text: `reply:${PLAN_URI}` },
      { id: "msg_u4", kind: "user", hist: "user", text: "restore 2" },
    )
    const t4 = await runTurn(copilot, { sessionID, agent: "build", model: "gpt-5", ...makePayload() })
    expect(errorMessages(t4)).toBe("")
    expect(copilot.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe(AGENT_URI)
    expect(copilot.journalEntries.filter((e) => e["event"] === "session-policy").at(-1)?.["effective_mode"]).toBe(AGENT_URI)

    // Mid-build reconnect drift into ...#plan (Restore #3): restores ...#agent before retried prompt.
    copilot.rejectNextPrompt()
    msgs.push(
      { id: "msg_a4", kind: "other", hist: "assistant", text: `reply:${AGENT_URI}` },
      { id: "msg_u5", kind: "user", hist: "user", text: "drift reconnect" },
    )
    const t5 = await runTurn(copilot, { sessionID, agent: "build", model: "gpt-5", ...makePayload() })
    expect(errorMessages(t5)).toBe("")
    expect(copilot.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe(AGENT_URI)

    // Alias transition: peer switches advertised modes to bare ["agent", "plan"] and reconnects in bare "plan".
    copilot.setAvailableModes(["agent", "plan"])
    copilot.setLoadMode("plan")
    copilot.rejectNextPrompt()
    msgs.push(
      { id: "msg_a5", kind: "other", hist: "assistant", text: `reply:${AGENT_URI}` },
      { id: "msg_u6", kind: "user", hist: "user", text: "bare alias reconnect" },
    )
    const t6 = await runTurn(copilot, { sessionID, agent: "build", model: "gpt-5", ...makePayload() })
    expect(errorMessages(t6)).toBe("")
    expect(copilot.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("agent")

    // Reverse alias: bare "agent" baseline -> peer switches to URI ["...#agent", "...#plan"] on plan -> build -> restores ...#agent & reports confirmed URI effective_mode.
    const revStorage = memoryStore()
    const revCopilot = buildHarness({
      profile: githubCopilotProfile,
      cwd: scratchDir("t64-p2-copilot-rev-alias-"),
      storage: revStorage,
      newMode: "agent",
      loadMode: PLAN_URI,
      availableModes: ["agent", "plan"],
      modelId: "gpt-5",
    })
    const revSid = "ses_p2_copilot_rev_alias"
    expect(errorMessages(await runTurn(revCopilot, { sessionID: revSid, agent: "build", model: "gpt-5", ...userTurn("bare start") }))).toBe("")
    revCopilot.setAvailableModes([AGENT_URI, PLAN_URI])
    revCopilot.rejectNextPrompt()
    const rev2 = await runTurn(revCopilot, {
      sessionID: revSid,
      agent: "build",
      model: "gpt-5",
      ...continuationTurn("bare start", "reply:agent", "uri drift"),
    })
    expect(errorMessages(rev2)).toBe("")
    expect(revCopilot.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe(AGENT_URI)

    // Unconfirmed restore failure: when set_mode rejects, zero session-policy effective_mode is journaled for the failed turn and baselineModeId stays absent.
    const failStorage = memoryStore()
    const failCopilot = buildHarness({
      profile: githubCopilotProfile,
      cwd: scratchDir("t64-p2-copilot-unconfirmed-"),
      storage: failStorage,
      newMode: PLAN_URI,
      availableModes: [PLAN_URI],
      modelId: "gpt-5",
    })
    const failSid = "ses_p2_copilot_unconfirmed"
    expect(errorMessages(await runTurn(failCopilot, { sessionID: failSid, agent: "plan", model: "gpt-5", ...userTurn("plan only") }))).toBe("")
    const policiesBeforeFail = failCopilot.journalEntries.filter((e) => e["event"] === "session-policy").length
    const failBuild = await runTurn(failCopilot, {
      sessionID: failSid,
      agent: "build",
      model: "gpt-5",
      ...continuationTurn("plan only", `reply:${PLAN_URI}`, "cannot restore"),
    })
    expect(errorMessages(failBuild)).toContain("does not advertise")
    expect(failCopilot.journalEntries.filter((e) => e["event"] === "session-policy")).toHaveLength(policiesBeforeFail)
    const fb = readSessionBindingDocument(failStorage.map.get(`${ROOT_BINDING_PREFIX}${failSid}`))
    expect(fb.kind).toBe("ok")
    if (fb.kind === "ok" && fb.binding.kind === "owned-trajectory") {
      expect(fb.binding.baselineModeId).toBeUndefined()
    }

    // Turn-1 plan directly on Copilot booting in ...#plan (no "default" advertised): Turn-2 build must restore ...#agent cleanly.
    const directStorage = memoryStore()
    const directCopilot = buildHarness({
      profile: githubCopilotProfile,
      cwd: scratchDir("t64-p2-copilot-direct-plan-"),
      storage: directStorage,
      newMode: PLAN_URI,
      availableModes: [AGENT_URI, PLAN_URI],
      modelId: "gpt-5",
    })
    const directSid = "ses_p2_copilot_direct_plan"
    const dp1 = await runTurn(directCopilot, { sessionID: directSid, agent: "plan", model: "gpt-5", ...userTurn("plan directly") })
    expect(errorMessages(dp1)).toBe("")
    const db1 = readSessionBindingDocument(directStorage.map.get(`${ROOT_BINDING_PREFIX}${directSid}`))
    expect(db1.kind).toBe("ok")
    if (db1.kind === "ok" && db1.binding.kind === "owned-trajectory") {
      expect(db1.binding.baselineModeId).toBe(AGENT_URI)
    }
    const dp2 = await runTurn(directCopilot, {
      sessionID: directSid,
      agent: "build",
      model: "gpt-5",
      ...continuationTurn("plan directly", `reply:${PLAN_URI}`, "build now"),
    })
    expect(errorMessages(dp2)).toBe("")
    expect(directCopilot.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe(AGENT_URI)
    expect(directCopilot.journalEntries.filter((e) => e["event"] === "session-policy").at(-1)?.["effective_mode"]).toBe(AGENT_URI)
  })

  test("never promotes restricted read-only/asking modes to execution baseline while keeping restrictions and custom execute baselines intact", async () => {
    // 1. Devin read-only Q&A mode ("ask") during plan -> restricted build must NOT become baselineModeId.
    const devinStorage = memoryStore()
    let buildRestricted = true
    const devin = buildHarness({
      profile: devinProfile,
      cwd: scratchDir("t64-p2-ro-baseline-"),
      storage: devinStorage,
      newMode: "plan",
      availableModes: ["ask", "plan"],
      modelId: "swe-2-high",
      roleScope: async ({ agentID }) => {
        if (agentID === "plan") return planScope()
        if (buildRestricted) {
          return {
            kind: "resolved",
            agent: agentID,
            rules: [
              { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
              { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
              { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" },
            ],
            complete: true,
          }
        }
        return buildScope(agentID)
      },
    })
    const sid = "ses_p2_no_promote_ask"
    const d1 = await runTurn(devin, { sessionID: sid, agent: "plan", model: "swe-2-high", ...userTurn("plan first") })
    expect(errorMessages(d1)).toBe("")

    const d2 = await runTurn(devin, {
      sessionID: sid,
      agent: "build",
      model: "swe-2-high",
      ...continuationTurn("plan first", "reply:plan", "read-only qa"),
    })
    expect(errorMessages(d2)).toBe("")
    expect(devin.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("ask")
    expect(devin.journalEntries.filter((e) => e["event"] === "session-policy").at(-1)?.["effective_mode"]).toBe("ask")
    const db2 = readSessionBindingDocument(devinStorage.map.get(`${ROOT_BINDING_PREFIX}${sid}`))
    expect(db2.kind).toBe("ok")
    if (db2.kind === "ok" && db2.binding.kind === "owned-trajectory") {
      expect(db2.binding.baselineModeId).toBeUndefined()
    }

    // Return to plan with refreshed availableModes (via reconnect) and switch to unrestricted build -> must restore "accept-edits", never "ask".
    devin.setAvailableModes(["accept-edits", "ask", "plan"])
    devin.setLoadMode("plan")
    devin.rejectNextPrompt()
    const rows3 = [
      { id: "msg_u1", kind: "user" as const, text: "plan first" },
      { id: "msg_a1", kind: "other" as const, text: "reply:plan" },
      { id: "msg_u2", kind: "user" as const, text: "read-only qa" },
      { id: "msg_a2", kind: "other" as const, text: "reply:ask" },
      { id: "msg_u3", kind: "user" as const, text: "back to plan" },
    ]
    const d3 = await runTurn(devin, {
      sessionID: sid,
      agent: "plan",
      model: "swe-2-high",
      rows: rows3,
      history: rows3.map((r) => ({ id: r.id, kind: r.kind === "user" ? "user" as const : "assistant" as const, text: r.text })),
      prompt: rows3.map((r) => ({ role: r.kind === "user" ? "user" as const : "assistant" as const, content: [{ type: "text" as const, text: r.text }] })),
    })
    expect(errorMessages(d3)).toBe("")

    buildRestricted = false
    const rows4 = [
      ...rows3,
      { id: "msg_a3", kind: "other" as const, text: "reply:plan" },
      { id: "msg_u4", kind: "user" as const, text: "unrestricted build now" },
    ]
    const d4 = await runTurn(devin, {
      sessionID: sid,
      agent: "build",
      model: "swe-2-high",
      rows: rows4,
      history: rows4.map((r) => ({ id: r.id, kind: r.kind === "user" ? "user" as const : "assistant" as const, text: r.text })),
      prompt: rows4.map((r) => ({ role: r.kind === "user" ? "user" as const : "assistant" as const, content: [{ type: "text" as const, text: r.text }] })),
    })
    expect(errorMessages(d4)).toBe("")
    expect(devin.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("accept-edits")
    const db4 = readSessionBindingDocument(devinStorage.map.get(`${ROOT_BINDING_PREFIX}${sid}`))
    expect(db4.kind).toBe("ok")
    if (db4.kind === "ok" && db4.binding.kind === "owned-trajectory") {
      expect(db4.binding.baselineModeId).toBe("accept-edits")
    }

    // Genuine custom execute baseline ("smart") on Devin stays intact across plan -> build.
    const smartStorage = memoryStore()
    const smartDevin = buildHarness({
      profile: devinProfile,
      cwd: scratchDir("t64-p2-custom-smart-"),
      storage: smartStorage,
      newMode: "smart",
      availableModes: ["accept-edits", "smart", "ask", "plan"],
      modelId: "swe-2-high",
    })
    const smartSid = "ses_p2_custom_smart"
    expect(errorMessages(await runTurn(smartDevin, {
      sessionID: smartSid,
      agent: "plan",
      model: "swe-2-high",
      ...userTurn("plan with custom smart baseline"),
    }))).toBe("")
    expect(errorMessages(await runTurn(smartDevin, {
      sessionID: smartSid,
      agent: "build",
      model: "swe-2-high",
      ...continuationTurn("plan with custom smart baseline", "reply:plan", "restore smart"),
    }))).toBe("")
    expect(smartDevin.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("smart")
    expect(smartDevin.journalEntries.filter((e) => e["event"] === "session-policy").at(-1)?.["effective_mode"]).toBe("smart")

    // 2. Copilot asking posture (edit: ask -> allow_all=off) during plan -> build must NOT promote baseline when absent, while keeping allow_all=off enforced.
    const AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
    const PLAN_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"
    const copStorage = memoryStore()
    const cop = buildHarness({
      profile: githubCopilotProfile,
      cwd: scratchDir("t64-p2-cop-ask-baseline-"),
      storage: copStorage,
      newMode: PLAN_URI,
      availableModes: [PLAN_URI],
      allowAllOptions: ["on", "off"],
      initialAllowAll: "on",
      modelId: "gpt-5",
      roleScope: async ({ agentID }) =>
        agentID === "plan"
          ? planScope()
          : {
              kind: "resolved",
              agent: agentID,
              rules: [
                { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
                { action: "edit", resource: "*", effect: "ask", provenance: "session" },
              ],
              complete: true,
            },
    })
    const copSid = "ses_p2_cop_ask_no_baseline"
    const c1 = await runTurn(cop, { sessionID: copSid, agent: "plan", model: "gpt-5", ...userTurn("plan first") })
    expect(errorMessages(c1)).toBe("")
    cop.setAvailableModes([AGENT_URI, PLAN_URI])
    // Refresh live catalog on reconnect so AGENT_URI is advertised for Turn 2 asking build.
    cop.setLoadMode(PLAN_URI)
    cop.rejectNextPrompt()
    const c1b = await runTurn(cop, {
      sessionID: copSid,
      agent: "plan",
      model: "gpt-5",
      ...continuationTurn("plan first", `reply:${PLAN_URI}`, "still planning"),
    })
    expect(errorMessages(c1b)).toBe("")
    const rowsC2 = [
      { id: "msg_u1", kind: "user" as const, text: "plan first" },
      { id: "msg_a1", kind: "other" as const, text: `reply:${PLAN_URI}` },
      { id: "msg_u2", kind: "user" as const, text: "still planning" },
      { id: "msg_a2", kind: "other" as const, text: `reply:${PLAN_URI}` },
      { id: "msg_u3", kind: "user" as const, text: "ask edit build" },
    ]
    const c2 = await runTurn(cop, {
      sessionID: copSid,
      agent: "build",
      model: "gpt-5",
      rows: rowsC2,
      history: rowsC2.map((r) => ({ id: r.id, kind: r.kind === "user" ? "user" as const : "assistant" as const, text: r.text })),
      prompt: rowsC2.map((r) => ({ role: r.kind === "user" ? "user" as const : "assistant" as const, content: [{ type: "text" as const, text: r.text }] })),
    })
    expect(errorMessages(c2)).toBe("")
    expect(cop.rpcCalls.some((c) => c.method === "session/set_config_option" && c.content === "allow_all=off")).toBe(true)
    expect(cop.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe(AGENT_URI)
    const cb2 = readSessionBindingDocument(copStorage.map.get(`${ROOT_BINDING_PREFIX}${copSid}`))
    expect(cb2.kind).toBe("ok")
    if (cb2.kind === "ok" && cb2.binding.kind === "owned-trajectory") {
      expect(cb2.binding.baselineModeId).toBeUndefined()
    }
  })
})
