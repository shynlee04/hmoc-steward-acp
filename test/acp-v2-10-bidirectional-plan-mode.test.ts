import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { Acp, AcpEvents, LoadSessionResult, NewSessionResult } from "../src/acp"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  type HarnessProfile,
} from "../src/harness-profile"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import {
  type HarnessOwnedPolicyEvidence,
  type NativePermissionRule,
  type NativeRoleScope,
} from "../src/core/permission-policy"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  ROOT_BINDING_PREFIX,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativePermissionBridge,
} from "../src/opencode/provider-adapter"
import { createWorkspaceGuard } from "../src/opencode/workspace-guard"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix = "acp-v2-10-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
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

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const partErrorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    .join("\n")

const partText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })
const assistantMsg = (text: string): LanguageModelV3Message => ({ role: "assistant", content: [{ type: "text", text }] })

const declaredPlanModeOf = (profile: HarnessProfile): string | undefined => {
  const value = Reflect.get(profile, "planMode")
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

const buildScope = (): NativeRoleScope => ({
  kind: "resolved",
  agent: "build",
  rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
  complete: true,
})

const planScope = (homePath: string): NativeRoleScope => {
  const rules: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
    { action: "question", resource: "*", effect: "allow", provenance: "role-or-operator" },
    { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
    { action: "edit", resource: join(homePath, ".opencode", "plan", "*"), effect: "allow", provenance: "role-or-operator" },
  ]
  return { kind: "resolved", agent: "plan", rules, complete: true }
}

const makePermissionBridge = (homePath: string): {
  readonly bridge: NativePermissionBridge
  readonly asks: Array<{ readonly action: string; readonly resources: readonly string[]; readonly agent?: string }>
} => {
  const asks: Array<{ readonly action: string; readonly resources: readonly string[]; readonly agent?: string }> = []
  const planDir = join(homePath, ".opencode", "plan")
  const bridge: NativePermissionBridge = {
    ask: async (input) => {
      asks.push({ action: input.action, resources: input.resources, ...(input.agent === undefined ? {} : { agent: input.agent }) })
      if (input.action === "external_directory") {
        return { kind: "decided", id: input.id, effect: "deny", source: "user" }
      }
      if (input.action === "edit") {
        if (input.agent === "plan") {
          const allInPlanDir = input.resources.every((resource) => resource.startsWith(`${planDir}/`) || resource === `${planDir}/*`)
          return { kind: "decided", id: input.id, effect: allInPlanDir ? "allow" : "deny", source: "policy" }
        }
        return { kind: "decided", id: input.id, effect: "allow", source: "policy" }
      }
      return { kind: "decided", id: input.id, effect: "allow", source: "policy" }
    },
  }
  return { bridge, asks }
}

interface ScriptedHarnessSetup {
  readonly driver: NativeDelegationDriver
  readonly store: ReturnType<typeof memoryStore>
  readonly stamp: ReturnType<typeof simulatedNativeIds>
  readonly setModeCalls: Array<{ readonly sessionId: string; readonly modeId: string }>
  readonly promptCalls: Array<{ readonly sessionId: string; readonly text: string }>
  readonly currentMode: () => string
  readonly eventsRef: { events?: AcpEvents }
  readonly triggerPromptSideEffect: (fn: (events: AcpEvents, foreignSessionId: string) => Promise<void>) => void
  readonly failNextSetMode: (message: string) => void
  readonly writtenFiles: Map<string, string>
}

interface HarnessMatrixEntry {
  readonly name: string
  readonly profile: HarnessProfile
  readonly initialBaselineMode: string
  readonly modelId: string
}

const HARNESS_MATRIX: readonly HarnessMatrixEntry[] = [
  { name: "devin", profile: devinProfile, initialBaselineMode: "smart", modelId: "swe-2-high" },
  { name: "antigravity", profile: antigravityProfile, initialBaselineMode: "default", modelId: "gemini-4-carbon" },
  { name: "claude-acp", profile: claudeAcpProfile, initialBaselineMode: "acceptEdits", modelId: "claude-sonnet-4-5" },
  { name: "cursor", profile: cursorProfile, initialBaselineMode: "agent", modelId: "auto" },
  { name: "github-copilot", profile: githubCopilotProfile, initialBaselineMode: "ask", modelId: "gpt-5" },
]

const createScriptedHarness = (opts: {
  readonly entry: HarnessMatrixEntry
  readonly cwd: string
  readonly homePath: string
  readonly advertisePlanMode?: boolean
  readonly omitPermissionBridge?: boolean
  readonly assertPermissionWithoutBridge?: boolean
  readonly store?: ReturnType<typeof memoryStore>
  readonly scopeProvider?: (agentID: string) => NativeRoleScope
  readonly root?: boolean
  readonly extraAvailableModes?: readonly string[]
}): ScriptedHarnessSetup => {
  const { entry, cwd, homePath } = opts
  const planModeId = declaredPlanModeOf(entry.profile) ?? "plan"
  const store = opts.store ?? memoryStore()
  const setModeCalls: Array<{ readonly sessionId: string; readonly modeId: string }> = []
  const promptCalls: Array<{ readonly sessionId: string; readonly text: string }> = []
  const writtenFiles = new Map<string, string>()
  const eventsRef: { events?: AcpEvents } = {}
  let currentModeId = entry.initialBaselineMode
  let nextSideEffect: ((events: AcpEvents, foreignSessionId: string) => Promise<void>) | undefined
  let nextSetModeError: string | undefined

  const identity = {
    path: `/fixture/${entry.profile.id}-acp`,
    realpath: `/fixture/${entry.profile.id}-acp`,
    sha256: "a".repeat(64),
    dependencies: [] as const,
  }
  const harnessPolicyEvidence: HarnessOwnedPolicyEvidence = {
    harness: entry.profile.id,
    acpBinary: identity,
    evidence: `fixture:${entry.profile.id}-qualified`,
  }

  const availableModes = (): Array<{ readonly id: string; readonly name: string }> => {
    const ids = new Set<string>([entry.initialBaselineMode, entry.profile.delegatedMode, ...(opts.extraAvailableModes ?? [])])
    if (opts.advertisePlanMode !== false) ids.add(planModeId)
    else ids.delete(planModeId)
    return [...ids].map((id) => ({ id, name: id }))
  }

  const { bridge } = makePermissionBridge(homePath)
  const io = {
    realpath: async (path: string) => path,
    lstat: async (path: string) => ({
      isSymbolicLink: () => false,
      isDirectory: () => path === cwd || path.endsWith("/plan"),
      isFile: () => !path.endsWith("/plan") && path !== cwd,
    }),
    readlink: async (path: string) => path,
    readFile: async (path: string) => writtenFiles.get(path) ?? "",
    writeFile: async (path: string, content: string) => {
      writtenFiles.set(path, content)
    },
  }
  const workspaceGuard = createWorkspaceGuard({ cwd, platform: "darwin", homedir: homePath, io })
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = homePath
  process.env.USERPROFILE = homePath
  cleanups.push(async () => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
  })

  const engineFactory = (input: { readonly events: AcpEvents }): HarnessEngine &
    Partial<Pick<Acp, "acpBinaryProvenance" | "clientCapabilities" | "initialized">> => {
    eventsRef.events = input.events
    const foreignId = `foreign-${entry.profile.id}-1`
    return {
      alive: true,
      acpBinaryProvenance: {
        path: identity.path,
        version: null,
        identity,
      },
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
      },
      initialized: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
      newSession: async (): Promise<NewSessionResult> => ({
        sessionId: foreignId,
        modes: {
          currentModeId,
          availableModes: availableModes(),
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: entry.modelId,
            options: [{ value: entry.modelId, name: entry.modelId }],
          },
        ],
      }),
      loadSession: async (): Promise<LoadSessionResult> => ({
        modes: {
          currentModeId,
          availableModes: availableModes(),
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: entry.modelId,
            options: [{ value: entry.modelId, name: entry.modelId }],
          },
        ],
      }),
      prompt: async (sessionId, content) => {
        const text = typeof content === "string"
          ? content
          : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
        promptCalls.push({ sessionId, text })
        if (nextSideEffect !== undefined) {
          const effect = nextSideEffect
          nextSideEffect = undefined
          await effect(input.events, sessionId)
        }
        input.events.onUpdate?.(
          sessionId,
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${currentModeId}:${text}` } },
          {},
        )
        return { stopReason: "end_turn", text: `ok:${currentModeId}:${text}`, thoughts: "" }
      },
      cancel: async () => {},
      setMode: async (sessionId, modeId) => {
        if (nextSetModeError !== undefined) {
          const message = nextSetModeError
          nextSetModeError = undefined
          throw new Error(message)
        }
        setModeCalls.push({ sessionId, modeId })
        currentModeId = modeId
        input.events.onUpdate?.(sessionId, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
        return {}
      },
      setConfigOption: async () => ({}),
      close: async () => {},
    }
  }

  const driver = createNativeDelegationDriver({
    profile: entry.profile,
    cwd,
    storage: store,
    harnessPolicyEvidence,
    spawnEngine: async (input) => engineFactory(input),
    openSession: async (input) => wrapV1HarnessEngine(entry.profile.id, engineFactory(input)),
    ...(opts.omitPermissionBridge ? {} : { permissionBridge: bridge }),
    ...(opts.assertPermissionWithoutBridge ? { assertPermission: async () => {} } : {}),
    workspaceGuard,
    roleScope: async ({ agentID }) => {
      if (opts.scopeProvider !== undefined) return opts.scopeProvider(agentID)
      return agentID === "plan" ? planScope(homePath) : buildScope()
    },
    sessionParentage: rootParentage,
  })
  cleanups.push(() => driver.close())

  return {
    driver,
    store,
    stamp: simulatedNativeIds(entry.profile.provider),
    setModeCalls,
    promptCalls,
    currentMode: () => currentModeId,
    eventsRef,
    triggerPromptSideEffect: (fn) => {
      nextSideEffect = fn
    },
    failNextSetMode: (message) => {
      nextSetModeError = message
    },
    writtenFiles,
  }
}

const runTurn = async (opts: {
  readonly setup: ScriptedHarnessSetup
  readonly entry: HarnessMatrixEntry
  readonly sessionID: string
  readonly agent: string
  readonly messages: LanguageModelV3Message[]
  readonly parentID?: string
  readonly evidence?: "verified" | "unverified"
}): Promise<{ readonly parts: LanguageModelV3StreamPart[]; readonly text: string; readonly error: string }> => {
  const result = await opts.setup.driver.doStream(
    opts.setup.stamp.call(
      {
        prompt: opts.messages,
        headers: {
          "x-opencode-session-id": opts.sessionID,
          ...(opts.parentID === undefined ? {} : { "x-opencode-parent-session-id": opts.parentID }),
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: opts.entry.modelId,
        },
      },
      {
        role: { agent: opts.agent, system: "" },
        ...(opts.evidence === undefined ? {} : { evidence: opts.evidence }),
      },
    ),
  )
  const parts = await collect(result.stream)
  return { parts, text: partText(parts), error: partErrorText(parts) }
}

describe("ACP-V2-10: Symmetric bidirectional build <-> plan mode projection across all five harnesses", () => {
  describe("1. Stage-1 profile planMode & Turn 1 plan admission + Stage-2 refusal", () => {
    for (const entry of HARNESS_MATRIX) {
      test(`${entry.name}: declares planMode on profile, admits Turn 1 in plan, captures baselineModeId, and preserves harnessPolicy`, async () => {
        const planMode = declaredPlanModeOf(entry.profile)
        expect(planMode).toBeDefined()
        expect(typeof planMode).toBe("string")
        expect(planMode!.length).toBeGreaterThan(0)

        const dir = scratchDir(`acp-v2-10-t1-${entry.name}-`)
        const home = scratchDir(`acp-v2-10-home-${entry.name}-`)
        const setup = createScriptedHarness({ entry, cwd: dir, homePath: home, advertisePlanMode: true })

        const res = await runTurn({
          setup,
          entry,
          sessionID: `ses_t1_plan_${entry.name}`,
          agent: "plan",
          messages: [userMsg("Draft the rollout plan only")],
        })

        expect(res.error).toBe("")
        expect(res.text).toContain("Draft the rollout plan only")
        expect(setup.setModeCalls.map((c) => c.modeId)).toContain(planMode!)
        expect(setup.currentMode()).toBe(planMode!)

        const rawBinding = setup.store.map.get(`${ROOT_BINDING_PREFIX}ses_t1_plan_${entry.name}`)
        const decoded = readSessionBindingDocument(rawBinding)
        expect(decoded.kind).toBe("ok")
        if (decoded.kind === "ok" && decoded.binding.kind === "owned-trajectory") {
          expect(decoded.binding.harnessPolicy).toMatchObject({
            harness: entry.profile.id,
            acpBinary: { sha256: "a".repeat(64) },
          })
          expect(decoded.binding.scopePolicy).toMatchObject({
            posture: "resolved",
            agent: "plan",
          })
          expect(Reflect.get(decoded.binding, "baselineModeId")).toBe(entry.initialBaselineMode)
        }
      })

      test(`${entry.name}: Stage-2 refuses Turn 1 plan visibly before prompting when live availableModes omits planMode`, async () => {
        const dir = scratchDir(`acp-v2-10-omit-${entry.name}-`)
        const home = scratchDir(`acp-v2-10-home-omit-${entry.name}-`)
        const setup = createScriptedHarness({ entry, cwd: dir, homePath: home, advertisePlanMode: false })

        const res = await runTurn({
          setup,
          entry,
          sessionID: `ses_t1_omit_${entry.name}`,
          agent: "plan",
          messages: [userMsg("Should refuse before prompting")],
        })

        expect(res.error.length).toBeGreaterThan(0)
        expect(setup.promptCalls).toHaveLength(0)
      })
    }
  })

  describe("2. build -> plan primary-agent transition without role-tightened refusal", () => {
    for (const entry of HARNESS_MATRIX) {
      test(`${entry.name}: Turn 1 build (harness-owned) -> Turn 2 plan writes setMode(planMode) and updates active scopePolicy`, async () => {
        const dir = scratchDir(`acp-v2-10-b2p-${entry.name}-`)
        const home = scratchDir(`acp-v2-10-b2p-home-${entry.name}-`)
        const setup = createScriptedHarness({ entry, cwd: dir, homePath: home, advertisePlanMode: true })
        const sessionID = `ses_b2p_${entry.name}`
        const m1 = userMsg("Inspect repo layout")

        const t1 = await runTurn({
          setup,
          entry,
          sessionID,
          agent: "build",
          messages: [m1],
        })
        expect(t1.error).toBe("")
        expect(setup.setModeCalls).toHaveLength(0)
        expect(setup.currentMode()).toBe(entry.initialBaselineMode)

        const b1 = readSessionBindingDocument(setup.store.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
        expect(b1.kind).toBe("ok")
        if (b1.kind === "ok") {
          expect(Reflect.get(b1.binding, "baselineModeId")).toBe(entry.initialBaselineMode)
        }

        const expectedPlanMode = declaredPlanModeOf(entry.profile) ?? "plan"
        const t2 = await runTurn({
          setup,
          entry,
          sessionID,
          agent: "plan",
          messages: [m1, assistantMsg(t1.text), userMsg("Switch to plan mode now")],
        })
        expect(t2.error).toBe("")
        expect(t2.error).not.toContain("role-tightened")
        expect(setup.setModeCalls.map((c) => c.modeId)).toEqual([expectedPlanMode])
        expect(setup.currentMode()).toBe(expectedPlanMode)

        const b2 = readSessionBindingDocument(setup.store.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
        expect(b2.kind).toBe("ok")
        if (b2.kind === "ok" && b2.binding.kind === "owned-trajectory") {
          expect(b2.binding.scopePolicy).toMatchObject({ posture: "resolved", agent: "plan" })
          expect(Reflect.get(b2.binding, "baselineModeId")).toBe(entry.initialBaselineMode)
        }
      })
    }
  })

  describe("3. plan -> build restoration even on harness-owned trajectories", () => {
    for (const entry of HARNESS_MATRIX) {
      test(`${entry.name}: plan -> build restores confirmed baselineModeId and restores harness-owned no-write posture`, async () => {
        const dir = scratchDir(`acp-v2-10-p2b-${entry.name}-`)
        const home = scratchDir(`acp-v2-10-p2b-home-${entry.name}-`)
        const setup = createScriptedHarness({ entry, cwd: dir, homePath: home, advertisePlanMode: true })
        const sessionID = `ses_p2b_${entry.name}`
        const expectedPlanMode = declaredPlanModeOf(entry.profile) ?? "plan"

        const m1 = userMsg("Start in plan mode first")
        const t1 = await runTurn({
          setup,
          entry,
          sessionID,
          agent: "plan",
          messages: [m1],
        })
        expect(t1.error).toBe("")
        expect(setup.setModeCalls.map((c) => c.modeId)).toEqual([expectedPlanMode])
        expect(setup.currentMode()).toBe(expectedPlanMode)

        setup.setModeCalls.length = 0
        const t2Messages: LanguageModelV3Message[] = [m1, assistantMsg(t1.text), userMsg("Approve and implement now")]
        const t2 = await runTurn({
          setup,
          entry,
          sessionID,
          agent: "build",
          messages: [...t2Messages],
        })
        expect(t2.error).toBe("")
        expect(setup.setModeCalls.map((c) => c.modeId)).toEqual([entry.initialBaselineMode])
        expect(setup.currentMode()).toBe(entry.initialBaselineMode)

        const b2 = readSessionBindingDocument(setup.store.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
        expect(b2.kind).toBe("ok")
        if (b2.kind === "ok" && b2.binding.kind === "owned-trajectory") {
          expect(b2.binding.scopePolicy).toMatchObject({ posture: "resolved", agent: "build" })
          expect(b2.binding.harnessPolicy).toMatchObject({ harness: entry.profile.id })
        }

        // Subsequent build turn stays harness-owned with zero extra setMode writes
        setup.setModeCalls.length = 0
        const t3 = await runTurn({
          setup,
          entry,
          sessionID,
          agent: "build",
          messages: [...t2Messages, assistantMsg(t2.text), userMsg("Continue building")],
        })
        expect(t3.error).toBe("")
        expect(setup.setModeCalls).toHaveLength(0)
      })

      test(`${entry.name}: plan -> build refuses if baseline restoration setMode rejects`, async () => {
        const dir = scratchDir(`acp-v2-10-p2b-fail-${entry.name}-`)
        const home = scratchDir(`acp-v2-10-p2b-fail-home-${entry.name}-`)
        const setup = createScriptedHarness({ entry, cwd: dir, homePath: home, advertisePlanMode: true })
        const sessionID = `ses_p2b_fail_${entry.name}`
        const m1 = userMsg("Plan first")

        const t1 = await runTurn({
          setup,
          entry,
          sessionID,
          agent: "plan",
          messages: [m1],
        })
        expect(t1.error).toBe("")

        setup.failNextSetMode("set_mode rejected by foreign peer")
        const promptCountBefore = setup.promptCalls.length
        const t2 = await runTurn({
          setup,
          entry,
          sessionID,
          agent: "build",
          messages: [m1, assistantMsg(t1.text), userMsg("Switch back")],
        })
        expect(t2.error.length).toBeGreaterThan(0)
        expect(setup.promptCalls).toHaveLength(promptCountBefore)
      })
    }

    test("claude-acp: plan -> build under edit: allow + shell: ask preserves asking mode instead of overwriting with baselineModeId", async () => {
      const dir = scratchDir("acp-v2-10-p2b-ask-")
      const home = scratchDir("acp-v2-10-p2b-ask-home-")
      const claudeEntry = HARNESS_MATRIX[2]!
      const setup = createScriptedHarness({
        entry: claudeEntry,
        cwd: dir,
        homePath: home,
        advertisePlanMode: true,
        scopeProvider: (agentID) =>
          agentID === "plan"
            ? planScope(home)
            : {
                kind: "resolved",
                agent: agentID,
                rules: [
                  { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
                  { action: "shell", resource: "*", effect: "ask", provenance: "session" },
                ],
                complete: true,
              },
      })
      const sessionID = "ses_p2b_claude_shell_ask"
      const m1 = userMsg("Plan first before shell ask")
      const t1 = await runTurn({
        setup,
        entry: claudeEntry,
        sessionID,
        agent: "plan",
        messages: [m1],
      })
      expect(t1.error).toBe("")
      expect(setup.currentMode()).toBe("plan")

      setup.setModeCalls.length = 0
      const t2 = await runTurn({
        setup,
        entry: claudeEntry,
        sessionID,
        agent: "build",
        messages: [m1, assistantMsg(t1.text), userMsg("Switch to build with shell: ask")],
      })
      expect(t2.error).toBe("")
      expect(setup.setModeCalls.map((c) => c.modeId)).toEqual(["default"])
      expect(setup.currentMode()).toBe("default")
    })

    test("devin: plan -> build under edit: allow + shell: ask refuses honestly and never writes fabricated normal", async () => {
      const dir = scratchDir("acp-v2-10-p2b-devin-ask-")
      const home = scratchDir("acp-v2-10-p2b-devin-ask-home-")
      const devinEntry = HARNESS_MATRIX[0]!
      const setup = createScriptedHarness({
        entry: devinEntry,
        cwd: dir,
        homePath: home,
        advertisePlanMode: true,
        scopeProvider: (agentID) =>
          agentID === "plan"
            ? planScope(home)
            : {
                kind: "resolved",
                agent: agentID,
                rules: [
                  { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
                  { action: "shell", resource: "*", effect: "ask", provenance: "session" },
                ],
                complete: true,
              },
      })
      const sessionID = "ses_p2b_devin_shell_ask"
      const m1 = userMsg("Plan first before shell ask")
      const t1 = await runTurn({ setup, entry: devinEntry, sessionID, agent: "plan", messages: [m1] })
      expect(t1.error).toBe("")
      expect(setup.currentMode()).toBe("plan")

      setup.setModeCalls.length = 0
      const promptsBefore = setup.promptCalls.length
      const t2 = await runTurn({
        setup,
        entry: devinEntry,
        sessionID,
        agent: "build",
        messages: [m1, assistantMsg(t1.text), userMsg("Switch to build with shell: ask")],
      })
      expect(t2.error).toContain("devin-acp-lacks-edit-asking-mode")
      expect(t2.error).toContain("accept-edits, smart, plan, or read-only ask")
      expect(setup.setModeCalls).toEqual([])
      expect(setup.promptCalls).toHaveLength(promptsBefore)
    })

    test("cross-harness switch devin (plan) -> antigravity (build) never asserts devin baselineModeId onto antigravity", async () => {
      const dir = scratchDir("acp-v2-10-xswitch-")
      const home = scratchDir("acp-v2-10-xswitch-home-")
      const devinEntry = HARNESS_MATRIX[0]!
      const agyEntry = HARNESS_MATRIX[1]!
      const sharedStore = memoryStore()

      const devinSetup = createScriptedHarness({
        entry: devinEntry,
        cwd: dir,
        homePath: home,
        advertisePlanMode: true,
        store: sharedStore,
      })
      const agySetup = createScriptedHarness({
        entry: agyEntry,
        cwd: dir,
        homePath: home,
        advertisePlanMode: true,
        store: sharedStore,
      })
      const sessionID = "ses_xharness_p2b"
      const m1 = userMsg("Plan on Devin first")

      const t1 = await runTurn({
        setup: devinSetup,
        entry: devinEntry,
        sessionID,
        agent: "plan",
        messages: [m1],
        evidence: "verified",
      })
      expect(t1.error).toBe("")
      expect(devinSetup.currentMode()).toBe(declaredPlanModeOf(devinEntry.profile) ?? "plan")

      // Switch to Antigravity in build mode on the same OpenCode session:
      // freshTrajectory must NOT assert Devin's baselineModeId ("smart") via setMode.
      const t2Messages: LanguageModelV3Message[] = [
        m1,
        assistantMsg(t1.text),
        userMsg("Switch to Antigravity build mode"),
      ]
      const agyStamp = agySetup.stamp.stamp(t2Messages, {
        role: { agent: "build", system: "" },
        evidence: "verified",
      })
      const t2Res = await agySetup.driver.doStream({
        prompt: t2Messages,
        headers: {
          "x-opencode-session-id": sessionID,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: agyEntry.modelId,
        },
        providerOptions: {
          [agyEntry.profile.provider]: {
            [NATIVE_CONSUMED_KEY]: {
              ...agyStamp,
              history: agyStamp.rows.slice(0, 2).map((row) => ({
                id: row.id,
                kind: row.kind === "user" ? "user" : "assistant",
                text: row.text,
              })),
            },
          },
        },
      })
      const t2Parts = await collect(t2Res.stream)
      const t2 = { parts: t2Parts, text: partText(t2Parts), error: partErrorText(t2Parts) }
      expect(t2.error).toBe("")
      expect(t2.text).toContain("Switch to Antigravity build mode")
      expect(agySetup.setModeCalls).toHaveLength(0)
      expect(agySetup.currentMode()).toBe(agyEntry.initialBaselineMode)

      const switchedBinding = readSessionBindingDocument(sharedStore.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
      expect(switchedBinding.kind).toBe("ok")
      if (switchedBinding.kind === "ok" && switchedBinding.binding.kind === "owned-trajectory") {
        expect(switchedBinding.binding.harness).toBe(agyEntry.profile.id)
        expect(Reflect.get(switchedBinding.binding, "baselineModeId")).toBe(agyEntry.initialBaselineMode)
        expect(switchedBinding.binding.scopePolicy).toMatchObject({ posture: "resolved", agent: "build" })
      }
    })
  })

  describe("4. ~/.opencode/plan/* containment allowlist", () => {
    test("workspace-guard denies ~/.opencode/plan/* when NOT authorized by active plan-mode policy", async () => {
      const cwd = scratchDir("acp-v2-10-guard-cwd-")
      const fakeHome = scratchDir("acp-v2-10-guard-home-")
      const planFile = join(fakeHome, ".opencode", "plan", "unplanned.md")
      const guard = createWorkspaceGuard({ cwd, platform: "darwin", homedir: fakeHome })

      const decision = await guard.authorize({
        sessionId: "ses_no_plan",
        action: "edit",
        resources: [planFile],
      })
      expect(decision.kind).toBe("deny")
      if (decision.kind === "deny") {
        expect(decision.reason).toContain("escapes workspace")
      }
    })

    test("active plan turn permits writing ~/.opencode/plan/*.md while denying arbitrary external paths and denying ~/.opencode/plan/* in build mode", async () => {
      const cwd = scratchDir("acp-v2-10-fs-cwd-")
      const fakeHome = scratchDir("acp-v2-10-fs-home-")
      const planTarget = join(fakeHome, ".opencode", "plan", `acp-v2-10-${Date.now()}.md`)
      const arbitraryExternalTarget = join(fakeHome, "outside-secrets", "token.txt")
      const entry = HARNESS_MATRIX[0]!
      const setup = createScriptedHarness({ entry, cwd, homePath: fakeHome, advertisePlanMode: true })
      const sessionID = "ses_plan_fs_allowlist"

      let planWriteOutcome: string | undefined
      let externalWriteError: string | undefined
      setup.triggerPromptSideEffect(async (events, foreignId) => {
        try {
          await events.onWriteTextFile?.({ sessionId: foreignId, path: planTarget, content: "# Approved Plan\n" })
          planWriteOutcome = "allowed"
        } catch (err) {
          planWriteOutcome = err instanceof Error ? err.message : String(err)
        }
        try {
          await events.onWriteTextFile?.({ sessionId: foreignId, path: arbitraryExternalTarget, content: "leak" })
          externalWriteError = "unexpectedly-allowed"
        } catch (err) {
          externalWriteError = err instanceof Error ? err.message : String(err)
        }
      })

      const m1 = userMsg("Write the plan file under ~/.opencode/plan")
      const t1 = await runTurn({
        setup,
        entry,
        sessionID,
        agent: "plan",
        messages: [m1],
      })
      expect(t1.error).toBe("")
      expect(planWriteOutcome).toBe("allowed")
      expect(setup.writtenFiles.get(planTarget)).toBe("# Approved Plan\n")
      expect(externalWriteError).toBeDefined()
      expect(externalWriteError).not.toBe("unexpectedly-allowed")
      expect(setup.writtenFiles.has(arbitraryExternalTarget)).toBe(false)

      // Transition to build mode: ~/.opencode/plan/* allowlist must disengage when NOT in plan mode
      let buildPlanWriteError: string | undefined
      setup.triggerPromptSideEffect(async (events, foreignId) => {
        try {
          await events.onWriteTextFile?.({ sessionId: foreignId, path: planTarget, content: "# Overwritten in build" })
          buildPlanWriteError = "unexpectedly-allowed"
        } catch (err) {
          buildPlanWriteError = err instanceof Error ? err.message : String(err)
        }
      })

      const t2 = await runTurn({
        setup,
        entry,
        sessionID,
        agent: "build",
        messages: [m1, assistantMsg(t1.text), userMsg("Now in build mode")],
      })
      expect(t2.error).toBe("")
      expect(buildPlanWriteError).toBeDefined()
      expect(buildPlanWriteError).not.toBe("unexpectedly-allowed")
      expect(setup.writtenFiles.get(planTarget)).toBe("# Approved Plan\n")
    })
  })

  describe("5. Unchanged security invariants (role-tightened & permission mediation)", () => {
    test("same-role permission narrowing without pre-action coverage still refuses with role-tightened", async () => {
      const cwd = scratchDir("acp-v2-10-tighten-")
      const home = scratchDir("acp-v2-10-tighten-home-")
      let currentBuildScope: NativeRoleScope = buildScope()
      const entry = HARNESS_MATRIX[0]!
      const setup = createScriptedHarness({
        entry,
        cwd,
        homePath: home,
        advertisePlanMode: true,
        scopeProvider: (agentID) => (agentID === "plan" ? planScope(home) : currentBuildScope),
      })
      const sessionID = "ses_same_role_tighten"
      const m1 = userMsg("Start unrestricted in build")

      const t1 = await runTurn({
        setup,
        entry,
        sessionID,
        agent: "build",
        messages: [m1],
      })
      expect(t1.error).toBe("")

      // Same role ("build"), newly added bash deny without switching to plan mode -> must refuse role-tightened
      currentBuildScope = {
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "bash", resource: "*", effect: "deny", provenance: "role-or-operator" },
        ],
        complete: true,
      }
      const promptCountBefore = setup.promptCalls.length
      const t2 = await runTurn({
        setup,
        entry,
        sessionID,
        agent: "build",
        messages: [m1, assistantMsg(t1.text), userMsg("Tighten same role")],
      })
      expect(t2.error).toMatch(/role-tightened|tightened before continuation/)
      expect(setup.promptCalls).toHaveLength(promptCountBefore)
    })

    test("Turn 1 plan without session/request_permission mediation refuses visibly before prompting", async () => {
      const cwd = scratchDir("acp-v2-10-noperm-")
      const home = scratchDir("acp-v2-10-noperm-home-")
      const entry = HARNESS_MATRIX[0]!
      const setup = createScriptedHarness({
        entry,
        cwd,
        homePath: home,
        advertisePlanMode: true,
        omitPermissionBridge: true,
      })

      const t1 = await runTurn({
        setup,
        entry,
        sessionID: "ses_plan_no_perm",
        agent: "plan",
        messages: [userMsg("No permission bridge")],
      })
      expect(t1.error.length).toBeGreaterThan(0)
      expect(setup.promptCalls).toHaveLength(0)
    })

    test("Turn 1 plan with assertPermission only (no permissionBridge) refuses visibly before prompting", async () => {
      const cwd = scratchDir("acp-v2-10-assert-only-")
      const home = scratchDir("acp-v2-10-assert-only-home-")
      const entry = HARNESS_MATRIX[0]!
      const setup = createScriptedHarness({
        entry,
        cwd,
        homePath: home,
        advertisePlanMode: true,
        omitPermissionBridge: true,
        assertPermissionWithoutBridge: true,
      })

      const t1 = await runTurn({
        setup,
        entry,
        sessionID: "ses_plan_assert_only",
        agent: "plan",
        messages: [userMsg("Assert permission without permission bridge")],
      })
      expect(t1.error.length).toBeGreaterThan(0)
      expect(setup.promptCalls).toHaveLength(0)
    })
  })
})
