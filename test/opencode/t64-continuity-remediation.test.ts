import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import plugin from "../../index"
import type { AcpEvents, InitializeResult, NewSessionResult, PromptContent, PromptOutcome, SessionUpdate } from "../../src/acp"
import type { NativePermissionRule, NativeRoleScope } from "../../src/core/permission-policy"
import { antigravityProfile } from "../../src/harness-antigravity"
import { devinProfile } from "../../src/harness-profile"
import { wrapV1HarnessEngine } from "../../src/harnesses/v1-session"
import { addOrActivateAccount } from "../../src/opencode/harness-auth-state"
import { NATIVE_CONSUMED_KEY, consumedStamp } from "../../src/opencode/native-inputs"
import {
  NATIVE_DELEGATION_FORK_HEADER,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  ROOT_BINDING_PREFIX,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativePermissionBridge,
} from "../../src/opencode/provider-adapter"
import { runSyncedCompaction } from "../../src/opencode/runtime/compaction-sync"
import { openForkOrNewSession } from "../../src/opencode/runtime/fork-session"
import { runtimeForDriver } from "../../src/opencode/runtime/state"
import { asPlainRecord } from "../../src/protocol/plain-record"
import { stubMeta } from "../support/engine"
import { rootParentage } from "../support/parentage"
import { hostDoubleCalls, pluginHostDouble } from "../support/plugin-host"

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

const makePlanScope = (homeDir: string): NativeRoleScope => {
  const rules: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
    { action: "question", resource: "*", effect: "allow", provenance: "role-or-operator" },
    { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
    { action: "edit", resource: join(homeDir, ".opencode", "plan", "*"), effect: "allow", provenance: "role-or-operator" },
  ]
  return { kind: "resolved", agent: "plan", rules, complete: true }
}

const makeBuildScope = (): NativeRoleScope => ({
  kind: "resolved",
  agent: "build",
  rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
  complete: true,
})

const makeAllowPermissionBridge = (): NativePermissionBridge => ({
  ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", source: "policy" }),
})

const buildDriverHarness = (opts: {
  readonly profile?: typeof devinProfile | typeof antigravityProfile
  readonly cwd?: string
  readonly storage?: ReturnType<typeof memoryStore>
  readonly sessionModes?: Map<string, string>
  readonly sessionIdPrefix?: string
  readonly initialized?: InitializeResult
  readonly initialMode?: string
  readonly availableModes?: readonly string[]
  readonly modelOptions?: readonly string[]
  readonly initialModel?: string
  readonly thinkingOptions?: readonly string[]
  readonly initialThinking?: string
  readonly roleScope?: (input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>
  readonly permissionBridge?: NativePermissionBridge
  readonly qualifyHarnessOwned?: boolean
  readonly onPrompt?: (args: {
    readonly sessionId: string
    readonly content: string | PromptContent[]
    readonly events: AcpEvents
    readonly cancelSignal: () => Promise<void>
  }) => Promise<PromptOutcome>
  readonly onSetMode?: (sessionId: string, modeId: string) => Promise<void>
  readonly onForkSession?: (parentSessionId: string) => Promise<NewSessionResult | undefined>
}) => {
  const profile = opts.profile ?? devinProfile
  const cwd = opts.cwd ?? scratchDir("t64-remed-")
  const storage = opts.storage ?? memoryStore()
  const journalEntries: Record<string, unknown>[] = []
  const rpcCalls: Array<{ readonly method: string; readonly sessionId?: string; readonly modeId?: string; readonly content?: string }> = []
  const sessionModes = opts.sessionModes ?? new Map<string, string>()
  let newSeq = 0
  let forkSeq = 0
  const baseMode = opts.initialMode ?? profile.delegatedMode
  const availModes = (opts.availableModes ?? [baseMode]).map((id) => ({ id, name: id }))
  const modelList = opts.modelOptions ?? ["swe-2-high"]
  const initialModel = opts.initialModel ?? modelList[0]!

  const identity = {
    path: `/fixture/${profile.id}-acp`,
    realpath: `/fixture/${profile.id}-acp`,
    sha256: "b".repeat(64),
    dependencies: [] as const,
  }

  const configOptionsFor = (modeId: string) => [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: modeId,
      options: availModes.map((m) => ({ value: m.id, name: m.name })),
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: initialModel,
      options: modelList.map((value) => ({ value, name: value })),
    },
    ...(opts.thinkingOptions === undefined
      ? []
      : [
          {
            id: profile.effortOptionIds?.[0] ?? "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: opts.initialThinking ?? opts.thinkingOptions[0]!,
            options: opts.thinkingOptions.map((value) => ({ value, name: value })),
          },
        ]),
  ]

  const driver: NativeDelegationDriver = createNativeDelegationDriver({
    profile,
    cwd,
    storage,
    sessionParentage: rootParentage,
    bridgeJournal: (entry) => journalEntries.push(entry),
    ...(opts.roleScope === undefined ? {} : { roleScope: opts.roleScope }),
    ...(opts.permissionBridge === undefined ? {} : { permissionBridge: opts.permissionBridge }),
    ...(opts.qualifyHarnessOwned === true
      ? {
          harnessPolicyEvidence: {
            harness: profile.id,
            acpBinary: identity,
            evidence: "fixture:qualified",
          },
        }
      : {}),
    spawnEngine: async () => {
      throw new Error("openSession owns engine creation")
    },
    openSession: async (launchInput) => {
      let alive = true
      const cancelWaiters = new Map<string, () => void>()
      const engine = {
        get alive() {
          return alive
        },
        acpBinaryProvenance: { path: identity.path, version: "1.0.0", identity },
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        initialized: opts.initialized ?? {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
        },
        newSession: async (): Promise<NewSessionResult> => {
          const sid = `${opts.sessionIdPrefix ?? "foreign_new_"}${++newSeq}`
          sessionModes.set(sid, baseMode)
          rpcCalls.push({ method: "session/new", sessionId: sid })
          return {
            sessionId: sid,
            modes: { currentModeId: baseMode, availableModes: availModes },
            configOptions: configOptionsFor(baseMode),
          }
        },
        forkSession: async (parentSessionId: string): Promise<NewSessionResult> => {
          if (opts.onForkSession !== undefined) {
            const custom = await opts.onForkSession(parentSessionId)
            if (custom !== undefined) {
              const inheritedMode = custom.modes?.currentModeId ?? baseMode
              sessionModes.set(custom.sessionId, inheritedMode)
              rpcCalls.push({ method: "session/fork", sessionId: parentSessionId, modeId: inheritedMode })
              return custom
            }
          }
          const sid = `${parentSessionId}_fork_${++forkSeq}`
          const inheritedMode = sessionModes.get(parentSessionId) ?? baseMode
          sessionModes.set(sid, inheritedMode)
          rpcCalls.push({ method: "session/fork", sessionId: parentSessionId, modeId: inheritedMode })
          return {
            sessionId: sid,
            modes: { currentModeId: inheritedMode, availableModes: availModes },
            configOptions: configOptionsFor(inheritedMode),
          }
        },
        loadSession: async (sessionId: string) => {
          const modeId = sessionModes.get(sessionId) ?? baseMode
          rpcCalls.push({ method: "session/load", sessionId, modeId })
          return {
            modes: { currentModeId: modeId, availableModes: availModes },
            configOptions: configOptionsFor(modeId),
          }
        },
        setMode: async (sessionId: string, modeId: string) => {
          if (opts.onSetMode !== undefined) await opts.onSetMode(sessionId, modeId)
          sessionModes.set(sessionId, modeId)
          rpcCalls.push({ method: "session/set_mode", sessionId, modeId })
          launchInput.events.onUpdate?.(sessionId, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
          return {}
        },
        setConfigOption: async (sessionId: string, configId: string, value: string | boolean) => {
          const textValue = String(value)
          if (configId === "mode") sessionModes.set(sessionId, textValue)
          rpcCalls.push({ method: "session/set_config_option", sessionId, content: `${configId}=${textValue}` })
          return { configOptions: configOptionsFor(sessionModes.get(sessionId) ?? baseMode) }
        },
        prompt: async (sessionId: string, content: string | PromptContent[]): Promise<PromptOutcome> => {
          const text = typeof content === "string" ? content : JSON.stringify(content)
          const modeId = sessionModes.get(sessionId) ?? baseMode
          rpcCalls.push({ method: "session/prompt", sessionId, modeId, content: text })
          if (opts.onPrompt !== undefined) {
            return opts.onPrompt({
              sessionId,
              content,
              events: launchInput.events,
              cancelSignal: () =>
                new Promise<void>((resolve) => {
                  cancelWaiters.set(sessionId, resolve)
                }),
            })
          }
          const chunk: SessionUpdate = {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `reply:${sessionId}:${modeId}` },
          }
          const dialect = profile.id === "antigravity" ? "antigravity" : "devin"
          launchInput.events.onUpdate?.(sessionId, chunk, stubMeta(dialect, chunk))
          return { stopReason: "end_turn", text: `reply:${sessionId}:${modeId}`, thoughts: "" }
        },
        cancel: async (sessionId: string) => {
          rpcCalls.push({ method: "session/cancel", sessionId })
          cancelWaiters.get(sessionId)?.()
          cancelWaiters.delete(sessionId)
        },
        close: async () => {
          alive = false
        },
      }
      return wrapV1HarnessEngine(profile.id, engine)
    },
    retryClock: { now: () => 0, wait: async () => {} },
  })
  cleanups.push(() => driver.close())

  const runTurn = async (params: {
    readonly sessionID: string
    readonly forkParent?: string
    readonly model?: string
    readonly agent?: string
    readonly rows: readonly { readonly id: string; readonly kind: "user" | "other"; readonly text: string }[]
    readonly history?:
      | readonly { readonly id: string; readonly kind: "user" | "assistant" | "compaction" | "host-context"; readonly text: string }[]
      | "invalid"
    readonly prompt: LanguageModelV3CallOptions["prompt"]
  }): Promise<LanguageModelV3StreamPart[]> => {
    const stamp = consumedStamp({
      rows: params.rows,
      evidence: "verified",
      role: { agent: params.agent ?? "build", system: "", updates: [] },
      ...(params.history === undefined ? {} : { history: params.history }),
    })
    const call: LanguageModelV3CallOptions = {
      headers: {
        "x-opencode-session-id": params.sessionID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        ...(params.forkParent === undefined ? {} : { [NATIVE_DELEGATION_FORK_HEADER]: params.forkParent }),
        ...(params.model === undefined ? {} : { [NATIVE_DELEGATION_MODEL_HEADER]: params.model }),
      },
      prompt: params.prompt,
      providerOptions: {
        [profile.provider]: {
          [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)),
        },
      },
    }
    return collectParts((await driver.doStream(call)).stream)
  }

  return { driver, cwd, storage, journalEntries, rpcCalls, sessionModes, runTurn }
}

describe("T64 Pass 1 E remediation", () => {
  describe("1. Warm switch honors planTrajectoryTransition refuse (absent/narrow observed catalog)", () => {
    test("warm model switch with absent observed catalog refuses fail-closed, releases claim, journals paused, sends zero prompts, and preserves same-model continuation", async () => {
      const h = buildDriverHarness({
        profile: devinProfile,
        modelOptions: ["swe-2-high", "claude-opus-5-5-medium"],
        initialModel: "swe-2-high",
      })
      const sid = "ses_warm_absent_catalog"
      const t1 = await h.runTurn({
        sessionID: sid,
        model: "swe-2-high",
        rows: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
        history: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
      })
      expect(errorMessages(t1)).toBe("")

      const runtime = runtimeForDriver(h.driver)
      expect(runtime).toBeDefined()
      if (runtime === undefined) return
      // Simulate warm attached session whose observed catalog entry is absent while creationCatalog holds both models.
      runtime.sessionCatalogs.deleteFor(undefined, "foreign_new_1")
      expect(runtime.isForeignAttached(undefined, "foreign_new_1", true)).toBe(true)

      const promptsBefore = h.rpcCalls.filter((c) => c.method === "session/prompt").length
      const t2 = await h.runTurn({
        sessionID: sid,
        model: "claude-opus-5-5-medium",
        rows: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "other", text: "reply:foreign_new_1:accept-edits" },
          { id: "msg_u2", kind: "user", text: "switch model" },
        ],
        history: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1:accept-edits" },
          { id: "msg_u2", kind: "user", text: "switch model" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "turn 1" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1:accept-edits" }] },
          { role: "user", content: [{ type: "text", text: "switch model" }] },
        ],
      })

      expect(errorMessages(t2)).toContain("unadvertised or unverifiable")
      expect(h.rpcCalls.filter((c) => c.method === "session/prompt")).toHaveLength(promptsBefore)
      expect(runtime.inFlight.has(sid)).toBe(false)
      const pausedEntry = h.journalEntries.find((e) => e["event"] === "paused" && e["reason"] === "unverifiable")
      expect(pausedEntry).toBeDefined()
      expect(String(pausedEntry?.["message"] ?? "")).toContain("unadvertised or unverifiable")

      // Control: legitimate same-model warm continuation still succeeds without error.
      const t3 = await h.runTurn({
        sessionID: sid,
        model: "swe-2-high",
        rows: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "other", text: "reply:foreign_new_1:accept-edits" },
          { id: "msg_u2", kind: "user", text: "stay on current model" },
        ],
        history: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1:accept-edits" },
          { id: "msg_u2", kind: "user", text: "stay on current model" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "turn 1" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1:accept-edits" }] },
          { role: "user", content: [{ type: "text", text: "stay on current model" }] },
        ],
      })
      expect(errorMessages(t3)).toBe("")
      expect(h.rpcCalls.filter((c) => c.method === "session/prompt")).toHaveLength(promptsBefore + 1)
    })

    test("warm effort switch with absent observed catalog against creation catalog refuses fail-closed with zero prompt", async () => {
      const h = buildDriverHarness({
        profile: antigravityProfile,
        modelOptions: ["gemini-4-carbon"],
        initialModel: "gemini-4-carbon",
        thinkingOptions: ["low", "high"],
        initialThinking: "high",
      })
      const sid = "ses_warm_absent_thinking"
      const t1 = await h.runTurn({
        sessionID: sid,
        model: "gemini-4-carbon",
        rows: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
        history: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
      })
      expect(errorMessages(t1)).toBe("")

      const runtime = runtimeForDriver(h.driver)
      expect(runtime).toBeDefined()
      if (runtime === undefined) return
      // Simulate warm attached session whose observed catalog is absent while creationCatalog holds thinking ["low", "high"].
      runtime.sessionCatalogs.deleteFor(undefined, "foreign_new_1")
      expect(runtime.isForeignAttached(undefined, "foreign_new_1", true)).toBe(true)

      const promptsBefore = h.rpcCalls.filter((c) => c.method === "session/prompt").length
      const t2 = await h.runTurn({
        sessionID: sid,
        model: "gemini-4-carbon#low",
        rows: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "other", text: "reply:foreign_new_1:default" },
          { id: "msg_u2", kind: "user", text: "switch effort" },
        ],
        history: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1:default" },
          { id: "msg_u2", kind: "user", text: "switch effort" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "turn 1" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1:default" }] },
          { role: "user", content: [{ type: "text", text: "switch effort" }] },
        ],
      })
      expect(errorMessages(t2)).toContain('effort "low"')
      expect(errorMessages(t2)).toContain("unadvertised or unverifiable")
      expect(h.rpcCalls.filter((c) => c.method === "session/prompt")).toHaveLength(promptsBefore)
      expect(runtime.inFlight.has(sid)).toBe(false)
      expect(
        h.journalEntries.some(
          (e) => e["event"] === "paused" && e["reason"] === "unverifiable" && typeof e["message"] === "string",
        ),
      ).toBe(true)
    })
  })

  describe("2. Compaction hook folds only after newest completed barrier", () => {
    test("c2 after late bind ignores pre-c1 user and skill rows, preserves carried pending minus consumed, and still blocks unconsumed post-c1 skills", async () => {
      const runCompaction = async (listing: readonly Record<string, unknown>[], consumedInputs: readonly string[]) => {
        const host = pluginHostDouble()
        await host.context.storage.set("bindings/ses_late_bind", {
          kind: "owned-trajectory",
          version: 1,
          harness: "devin",
          childSessionID: "ses_late_bind",
          foreignSessionID: "devin-late-1",
          turn: 1,
          phase: "acknowledged",
          digest: "d".repeat(64),
          foreignAck: { turn: 1, stopReason: "end_turn" },
          consumedInputs: [...consumedInputs],
        })
        Reflect.set(host.context.session, "context", async () => [...listing])
        const cleanup = await plugin.setup(host.context)
        try {
          const hook = hostDoubleCalls(host.context).hooks.find(
            (entry) =>
              entry.surface === "session" &&
              entry.name === "compaction" &&
              asPlainRecord(entry.scope)?.providerID === "devin",
          )
          expect(hook).toBeDefined()
          const event: {
            sessionID: string
            agent: string
            model: { providerID: string; id: string }
            system: unknown[]
            messages: unknown[]
            options: Record<string, unknown>
            tools: Record<string, unknown>
            result?: { summary: string; metadata?: Record<string, unknown> }
          } = {
            sessionID: "ses_late_bind",
            agent: "build",
            model: { providerID: "devin", id: "nd-delegate" },
            system: [],
            messages: [
              { id: "msg_u1", role: "user", content: [{ type: "text", text: "bound turn 1" }] },
              { id: "msg_a1", role: "assistant", content: [{ type: "text", text: "bound reply 1" }] },
              { id: "msg_u2", role: "user", content: [{ type: "text", text: "post-c1 pending" }] },
            ],
            options: {},
            tools: {},
          }
          await Promise.resolve(Reflect.apply(hook!.callback, undefined, [event]))
          return event.result
        } finally {
          await cleanup?.()
        }
      }

      const c1Barrier = {
        id: "msg_c1",
        type: "compaction",
        status: "completed",
        summary: "prior c1 summary",
        metadata: {
          source: "native-delegation",
          fold: "bound",
          transcript: "c1 transcript",
          pendingInputs: [
            { id: "msg_carried", text: "still owed from c1" },
            { id: "msg_u1", text: "bound turn 1" },
          ],
        },
      }
      // Late-bound session at c2: pre-c1 user + pre-c1 skill rows exist in full listing before c1.
      const res = await runCompaction(
        [
          { id: "msg_u0", type: "user", text: "pre-c1 user input" },
          { id: "msg_sk0", type: "skill", name: "tdd", text: "pre-c1 skill body" },
          { id: "msg_a0", type: "assistant", text: "pre-c1 native reply" },
          c1Barrier,
          { id: "msg_u1", type: "user", text: "bound turn 1" },
          { id: "msg_a1", type: "assistant", text: "bound reply 1" },
          { id: "msg_u2", type: "user", text: "post-c1 pending" },
        ],
        ["msg_c1", "msg_u1"],
      )
      expect(res).toBeDefined()
      expect(res?.metadata?.["pendingInputs"]).toEqual([
        { id: "msg_carried", text: "still owed from c1" },
        { id: "msg_u2", text: "post-c1 pending" },
      ])

      // Also verify pre-c1 user row alone (without any skill row) is not duplicated into c2.
      const userOnly = await runCompaction(
        [
          { id: "msg_u0", type: "user", text: "pre-c1 user input" },
          { id: "msg_a0", type: "assistant", text: "pre-c1 native reply" },
          c1Barrier,
          { id: "msg_u1", type: "user", text: "bound turn 1" },
          { id: "msg_a1", type: "assistant", text: "bound reply 1" },
          { id: "msg_u2", type: "user", text: "post-c1 pending" },
        ],
        ["msg_c1", "msg_u1"],
      )
      expect(userOnly?.metadata?.["pendingInputs"]).toEqual([
        { id: "msg_carried", text: "still owed from c1" },
        { id: "msg_u2", text: "post-c1 pending" },
      ])

      // Control: an unconsumed post-c1 skill row still withholds c2 safely.
      const blocked = await runCompaction(
        [
          c1Barrier,
          { id: "msg_u1", type: "user", text: "bound turn 1" },
          { id: "msg_sk_post", type: "skill", name: "tdd", text: "post-c1 unconsumed skill" },
        ],
        ["msg_c1", "msg_u1"],
      )
      expect(blocked).toBeUndefined()
    })
  })

  describe("3. Fork barrier sync, rewind to barrier, non-deliver delta, invalid history & anchor continuity", () => {
    const forkNotice = "<fork-notice>\nForked from ses_parent\n</fork-notice>"

    test("unsynced compaction barrier skips session/fork and uses safe independent session/new", async () => {
      const h = buildDriverHarness({})
      await h.runTurn({
        sessionID: "ses_parent",
        rows: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
        history: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
      })

      const parts = await h.runTurn({
        sessionID: "ses_fork_unsynced",
        forkParent: "ses_parent",
        rows: [
          { id: "msg_c1", kind: "other", text: "unsynced summary" },
          { id: "msg_fork_notice_ses_fork_unsynced", kind: "other", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "after unsynced barrier" },
        ],
        history: [
          { id: "msg_c1", kind: "compaction", text: "unsynced summary" },
          { id: "msg_fork_notice_ses_fork_unsynced", kind: "host-context", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "after unsynced barrier" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "unsynced summary" }] },
          { role: "user", content: [{ type: "text", text: forkNotice }] },
          { role: "user", content: [{ type: "text", text: "after unsynced barrier" }] },
        ],
      })
      expect(errorMessages(parts)).toBe("")
      expect(h.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(0)
      expect(h.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(2)
    })

    test("rewind back to synced compaction barrier (anchor=-1) skips session/fork for both rotated and in-place compacted parents", async () => {
      for (const variant of [
        {
          label: "rotated-parent",
          consumedInputs: ["msg_u1", "msg_c1", "msg_u2"],
          foreignAck: { turn: 1, stopReason: "end_turn" },
        },
        {
          label: "in-place-parent-after-turn2",
          consumedInputs: ["msg_u1", "msg_u2"],
          foreignAck: { turn: 3, stopReason: "end_turn" },
        },
      ] as const) {
        const h = buildDriverHarness({})
        await h.runTurn({
          sessionID: "ses_parent",
          rows: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
          history: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
          prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
        })
        const parentDoc = asPlainRecord(h.storage.map.get(`${ROOT_BINDING_PREFIX}ses_parent`))!
        h.storage.map.set(`${ROOT_BINDING_PREFIX}ses_parent`, {
          ...parentDoc,
          lastSyncedBarrierID: "msg_c1",
          consumedInputs: [...variant.consumedInputs],
          foreignAck: variant.foreignAck,
        })

        const parts = await h.runTurn({
          sessionID: `ses_fork_${variant.label}`,
          forkParent: "ses_parent",
          rows: [
            { id: "msg_c1", kind: "other", text: "synced summary" },
            { id: `msg_fork_notice_${variant.label}`, kind: "other", text: forkNotice },
            { id: "msg_u3", kind: "user", text: "rewound branch at barrier" },
          ],
          history: [
            { id: "msg_c1", kind: "compaction", text: "synced summary" },
            { id: `msg_fork_notice_${variant.label}`, kind: "host-context", text: forkNotice },
            { id: "msg_u3", kind: "user", text: "rewound branch at barrier" },
          ],
          prompt: [
            { role: "user", content: [{ type: "text", text: "synced summary" }] },
            { role: "user", content: [{ type: "text", text: forkNotice }] },
            { role: "user", content: [{ type: "text", text: "rewound branch at barrier" }] },
          ],
        })
        expect(errorMessages(parts), variant.label).toBe("")
        expect(h.rpcCalls.filter((c) => c.method === "session/fork"), variant.label).toHaveLength(0)
        expect(h.rpcCalls.filter((c) => c.method === "session/new"), variant.label).toHaveLength(2)
      }
    })

    test("non-deliver delta (idle) skips session/fork so fallbackText never double-seeds inherited history", async () => {
      const h = buildDriverHarness({})
      await h.runTurn({
        sessionID: "ses_parent",
        rows: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
        history: [{ id: "msg_u1", kind: "user", text: "turn 1" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
      })

      // Fork carries ONLY parent's already-consumed msg_u1 + msg_a1 + fork notice (no new user row -> planDelivery is idle).
      const parts = await h.runTurn({
        sessionID: "ses_fork_idle_delta",
        forkParent: "ses_parent",
        rows: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "other", text: "reply:foreign_new_1:accept-edits" },
          { id: "msg_fork_notice_idle", kind: "other", text: forkNotice },
        ],
        history: [
          { id: "msg_u1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1:accept-edits" },
          { id: "msg_fork_notice_idle", kind: "host-context", text: forkNotice },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "turn 1" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1:accept-edits" }] },
          { role: "user", content: [{ type: "text", text: forkNotice }] },
        ],
      })
      expect(errorMessages(parts)).toBe("")
      expect(h.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(0)
      expect(h.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(2)
    })

    test("invalid history refuses openForkOrNewSession before any session/fork or session/new foreign effect", async () => {
      const h = buildDriverHarness({})
      const runtime = runtimeForDriver(h.driver)
      expect(runtime).toBeDefined()
      if (runtime === undefined) return
      let newCalls = 0
      const slot = runtime.enginePool.slotFor(undefined)
      const fakeServing: Parameters<typeof openForkOrNewSession>[1]["serving"] = {
        session: {
          alive: true,
          provenance: undefined,
          capabilities: {
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } } },
          },
          newSession: async () => {
            newCalls += 1
            return { sessionId: "should-never-mint" }
          },
          resumeSession: async () => ({}),
          setConfigOption: async () => [],
          prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
          cancelSession: async () => undefined,
          close: async () => undefined,
        },
        slot,
        accountId: undefined,
        harnessOwnedPolicy: true,
      }
      const invalidStamp = consumedStamp({
        rows: [{ id: "msg_u1", kind: "user", text: "hello" }],
        evidence: "verified",
        role: { agent: "build", system: "", updates: [] },
        history: "invalid",
      })
      await expect(
        openForkOrNewSession(runtime, {
          serving: fakeServing,
          hostSessionId: "ses_invalid_fork",
          childSessionID: "ses_invalid_fork",
          isSwitch: false,
          signal: new AbortController().signal,
          forkParentSessionID: "ses_parent",
          newSessionInput: undefined,
          call: { prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] },
          stampRead: { kind: "ok", stamp: invalidStamp },
          fallbackText: "seed text",
          operatorSection: undefined,
        }),
      ).rejects.toThrow(/invalid|verified/i)
      expect(newCalls).toBe(0)
    })

    test("eligible fork immediately after in-place synced compaction (zero post-barrier turns) invokes session/fork with incremental delta", async () => {
      const h = buildDriverHarness({})
      await h.runTurn({
        sessionID: "ses_parent",
        rows: [{ id: "msg_u1", kind: "user", text: "pre-barrier turn 1" }],
        history: [{ id: "msg_u1", kind: "user", text: "pre-barrier turn 1" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "pre-barrier turn 1" }] }],
      })
      const parentDoc = asPlainRecord(h.storage.map.get(`${ROOT_BINDING_PREFIX}ses_parent`))!
      h.storage.map.set(`${ROOT_BINDING_PREFIX}ses_parent`, {
        ...parentDoc,
        lastSyncedBarrierID: "msg_c1",
        consumedInputs: ["msg_u1"],
        foreignAck: { turn: 2, stopReason: "compacted" },
      })

      const t1 = await h.runTurn({
        sessionID: "ses_fork_at_compacted_barrier",
        forkParent: "ses_parent",
        rows: [
          { id: "msg_c1", kind: "other", text: "synced summary" },
          { id: "msg_fork_notice_cmp", kind: "other", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "first prompt after synced compact" },
        ],
        history: [
          { id: "msg_c1", kind: "compaction", text: "synced summary" },
          { id: "msg_fork_notice_cmp", kind: "host-context", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "first prompt after synced compact" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "synced summary" }] },
          { role: "user", content: [{ type: "text", text: forkNotice }] },
          { role: "user", content: [{ type: "text", text: "first prompt after synced compact" }] },
        ],
      })
      expect(errorMessages(t1)).toBe("")
      expect(h.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(1)
      expect(h.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(1)
      const prompt1 = h.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.content ?? ""
      expect(prompt1).toContain("first prompt after synced compact")
      expect(prompt1).not.toContain("pre-barrier turn 1")
    })

    test("eligible fork after synced barrier + post-barrier turn survives with incremental delta and preserves Turn 2 anchors without false rewind", async () => {
      const h = buildDriverHarness({})
      await h.runTurn({
        sessionID: "ses_parent",
        rows: [{ id: "msg_u1", kind: "user", text: "pre-barrier turn 1" }],
        history: [{ id: "msg_u1", kind: "user", text: "pre-barrier turn 1" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "pre-barrier turn 1" }] }],
      })
      // Parent synced msg_c1 in-place and then delivered msg_u2 after msg_c1.
      const parentDoc = asPlainRecord(h.storage.map.get(`${ROOT_BINDING_PREFIX}ses_parent`))!
      h.storage.map.set(`${ROOT_BINDING_PREFIX}ses_parent`, {
        ...parentDoc,
        lastSyncedBarrierID: "msg_c1",
        consumedInputs: ["msg_u1", "msg_u2"],
        foreignAck: { turn: 3, stopReason: "end_turn" },
      })

      const t1 = await h.runTurn({
        sessionID: "ses_fork_synced_anchor",
        forkParent: "ses_parent",
        rows: [
          { id: "msg_c1", kind: "other", text: "synced summary" },
          { id: "msg_u2", kind: "user", text: "post-barrier turn 2" },
          { id: "msg_a2", kind: "other", text: "reply 2" },
          { id: "msg_fork_notice_ok", kind: "other", text: forkNotice },
          { id: "msg_u3", kind: "user", text: "fork turn 1 delta" },
        ],
        history: [
          { id: "msg_c1", kind: "compaction", text: "synced summary" },
          { id: "msg_u2", kind: "user", text: "post-barrier turn 2" },
          { id: "msg_a2", kind: "assistant", text: "reply 2" },
          { id: "msg_fork_notice_ok", kind: "host-context", text: forkNotice },
          { id: "msg_u3", kind: "user", text: "fork turn 1 delta" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "synced summary" }] },
          { role: "user", content: [{ type: "text", text: "post-barrier turn 2" }] },
          { role: "assistant", content: [{ type: "text", text: "reply 2" }] },
          { role: "user", content: [{ type: "text", text: forkNotice }] },
          { role: "user", content: [{ type: "text", text: "fork turn 1 delta" }] },
        ],
      })
      expect(errorMessages(t1)).toBe("")
      expect(h.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(1)
      expect(h.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(1)
      const forkPrompt1 = h.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.content ?? ""
      expect(forkPrompt1).toContain("fork turn 1 delta")
      expect(forkPrompt1).not.toContain("post-barrier turn 2")

      // Turn 2 on the forked session must NOT falsely pause as rewound due to pre-barrier msg_u1 or msg_c1 ordering!
      const t2 = await h.runTurn({
        sessionID: "ses_fork_synced_anchor",
        forkParent: "ses_parent",
        rows: [
          { id: "msg_c1", kind: "other", text: "synced summary" },
          { id: "msg_u2", kind: "user", text: "post-barrier turn 2" },
          { id: "msg_a2", kind: "other", text: "reply 2" },
          { id: "msg_fork_notice_ok", kind: "other", text: forkNotice },
          { id: "msg_u3", kind: "user", text: "fork turn 1 delta" },
          { id: "msg_a3", kind: "other", text: "reply:foreign_new_1_fork_1:accept-edits" },
          { id: "msg_u4", kind: "user", text: "fork turn 2 follow-up" },
        ],
        history: [
          { id: "msg_c1", kind: "compaction", text: "synced summary" },
          { id: "msg_u2", kind: "user", text: "post-barrier turn 2" },
          { id: "msg_a2", kind: "assistant", text: "reply 2" },
          { id: "msg_fork_notice_ok", kind: "host-context", text: forkNotice },
          { id: "msg_u3", kind: "user", text: "fork turn 1 delta" },
          { id: "msg_a3", kind: "assistant", text: "reply:foreign_new_1_fork_1:accept-edits" },
          { id: "msg_u4", kind: "user", text: "fork turn 2 follow-up" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "synced summary" }] },
          { role: "user", content: [{ type: "text", text: "post-barrier turn 2" }] },
          { role: "assistant", content: [{ type: "text", text: "reply 2" }] },
          { role: "user", content: [{ type: "text", text: forkNotice }] },
          { role: "user", content: [{ type: "text", text: "fork turn 1 delta" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1_fork_1:accept-edits" }] },
          { role: "user", content: [{ type: "text", text: "fork turn 2 follow-up" }] },
        ],
      })
      expect(errorMessages(t2)).toBe("")
      expect(h.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(1)
      const storedFork = readSessionBindingDocument(h.storage.map.get(`${ROOT_BINDING_PREFIX}ses_fork_synced_anchor`))
      expect(storedFork.kind).toBe("ok")
      if (storedFork.kind === "ok" && storedFork.binding.kind === "owned-trajectory") {
        expect(storedFork.binding.foreignSessionID).toBe("foreign_new_1_fork_1")
        expect(storedFork.binding.lastSyncedBarrierID).toBe("msg_c1")
      }
    })
  })

  describe("4. Plan source -> build child fork scope safety & execute-mode restoration", () => {
    const forkNotice = "<fork-notice>\nForked from ses_plan_parent\n</fork-notice>"

    test("plan source -> build fork refuses incompatible plan scope fork (or restores execute mode) so prompt never runs in plan mode, while plan -> plan fork stays eligible", async () => {
      const home = scratchDir("t64-plan-home-")
      const h = buildDriverHarness({
        profile: antigravityProfile,
        initialMode: "default",
        availableModes: ["default", "plan"],
        modelOptions: ["gemini-4-carbon"],
        initialModel: "gemini-4-carbon",
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async ({ agentID }) => (agentID === "plan" ? makePlanScope(home) : makeBuildScope()),
      })

      const t1 = await h.runTurn({
        sessionID: "ses_plan_parent",
        agent: "plan",
        model: "gemini-4-carbon",
        rows: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        history: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "draft plan" }] }],
      })
      expect(errorMessages(t1)).toBe("")
      expect(h.sessionModes.get("foreign_new_1")).toBe("plan")

      // Fork plan source -> build child: prompt MUST execute in execute mode ("default"), NEVER in "plan"!
      const buildFork = await h.runTurn({
        sessionID: "ses_build_from_plan",
        forkParent: "ses_plan_parent",
        agent: "build",
        model: "gemini-4-carbon",
        rows: [
          { id: "msg_u1", kind: "user", text: "draft plan" },
          { id: "msg_a1", kind: "other", text: "reply:foreign_new_1:plan" },
          { id: "msg_fork_notice_build", kind: "other", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "implement now" },
        ],
        history: [
          { id: "msg_u1", kind: "user", text: "draft plan" },
          { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1:plan" },
          { id: "msg_fork_notice_build", kind: "host-context", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "implement now" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "draft plan" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1:plan" }] },
          { role: "user", content: [{ type: "text", text: forkNotice }] },
          { role: "user", content: [{ type: "text", text: "implement now" }] },
        ],
      })
      expect(errorMessages(buildFork)).toBe("")
      const buildPromptCall = h.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)
      expect(buildPromptCall?.modeId).toBe("default")
      expect(h.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(0)

      // Control: eligible same-policy plan -> plan fork still uses session/fork cleanly!
      const planFork = await h.runTurn({
        sessionID: "ses_plan_from_plan",
        forkParent: "ses_plan_parent",
        agent: "plan",
        model: "gemini-4-carbon",
        rows: [
          { id: "msg_u1", kind: "user", text: "draft plan" },
          { id: "msg_a1", kind: "other", text: "reply:foreign_new_1:plan" },
          { id: "msg_fork_notice_plan", kind: "other", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "refine plan" },
        ],
        history: [
          { id: "msg_u1", kind: "user", text: "draft plan" },
          { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1:plan" },
          { id: "msg_fork_notice_plan", kind: "host-context", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "refine plan" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "draft plan" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1:plan" }] },
          { role: "user", content: [{ type: "text", text: forkNotice }] },
          { role: "user", content: [{ type: "text", text: "refine plan" }] },
        ],
      })
      expect(errorMessages(planFork)).toBe("")
      expect(h.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(1)
      expect(h.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("plan")
    })

    test("fresh qualified unrestricted build root booting in vendor plan preserves vendor policy across Turn 1 and Turn 2 without fabricating a non-plan baseline", async () => {
      const h = buildDriverHarness({
        profile: antigravityProfile,
        initialMode: "plan",
        availableModes: ["default", "plan"],
        modelOptions: ["gemini-4-carbon"],
        initialModel: "gemini-4-carbon",
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async () => makeBuildScope(),
      })

      const sessionID = "ses_build_starts_in_plan"
      const t1 = await h.runTurn({
        sessionID,
        agent: "build",
        model: "gemini-4-carbon",
        rows: [{ id: "msg_u1", kind: "user", text: "implement directly" }],
        history: [{ id: "msg_u1", kind: "user", text: "implement directly" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "implement directly" }] }],
      })
      expect(errorMessages(t1)).toBe("")
      expect(h.rpcCalls.some((c) => c.method === "session/set_mode")).toBe(false)
      expect(h.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("plan")
      const b1 = readSessionBindingDocument(h.storage.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
      expect(b1.kind).toBe("ok")
      if (b1.kind === "ok" && b1.binding.kind === "owned-trajectory") {
        expect(b1.binding.baselineModeId).not.toBe("default")
      }

      const t2 = await h.runTurn({
        sessionID,
        agent: "build",
        model: "gemini-4-carbon",
        rows: [
          { id: "msg_u1", kind: "user", text: "implement directly" },
          { id: "msg_a1", kind: "other", text: "reply:foreign_new_1:plan" },
          { id: "msg_u2", kind: "user", text: "follow up" },
        ],
        history: [
          { id: "msg_u1", kind: "user", text: "implement directly" },
          { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1:plan" },
          { id: "msg_u2", kind: "user", text: "follow up" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "implement directly" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1:plan" }] },
          { role: "user", content: [{ type: "text", text: "follow up" }] },
        ],
      })
      expect(errorMessages(t2)).toBe("")
      expect(h.rpcCalls.some((c) => c.method === "session/set_mode")).toBe(false)
      expect(h.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("plan")
    })

    test("genuine prior-plan fork to build restores execute mode even when the fallback session/new boots in vendor plan", async () => {
      const home = scratchDir("t64-plan-fork-boot-plan-")
      const h = buildDriverHarness({
        profile: antigravityProfile,
        initialMode: "plan",
        availableModes: ["default", "plan"],
        modelOptions: ["gemini-4-carbon"],
        initialModel: "gemini-4-carbon",
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async ({ agentID }) => (agentID === "plan" ? makePlanScope(home) : makeBuildScope()),
      })

      const t1 = await h.runTurn({
        sessionID: "ses_plan_parent",
        agent: "plan",
        model: "gemini-4-carbon",
        rows: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        history: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "draft plan" }] }],
      })
      expect(errorMessages(t1)).toBe("")
      expect(h.sessionModes.get("foreign_new_1")).toBe("plan")

      const buildFork = await h.runTurn({
        sessionID: "ses_build_from_plan_vendor_plan",
        forkParent: "ses_plan_parent",
        agent: "build",
        model: "gemini-4-carbon",
        rows: [
          { id: "msg_u1", kind: "user", text: "draft plan" },
          { id: "msg_a1", kind: "other", text: "reply:foreign_new_1:plan" },
          { id: "msg_fork_notice_boot_plan", kind: "other", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "implement now" },
        ],
        history: [
          { id: "msg_u1", kind: "user", text: "draft plan" },
          { id: "msg_a1", kind: "assistant", text: "reply:foreign_new_1:plan" },
          { id: "msg_fork_notice_boot_plan", kind: "host-context", text: forkNotice },
          { id: "msg_u2", kind: "user", text: "implement now" },
        ],
        prompt: [
          { role: "user", content: [{ type: "text", text: "draft plan" }] },
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_1:plan" }] },
          { role: "user", content: [{ type: "text", text: forkNotice }] },
          { role: "user", content: [{ type: "text", text: "implement now" }] },
        ],
      })
      expect(errorMessages(buildFork)).toBe("")
      expect(h.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(0)
      expect(h.rpcCalls.some((c) => c.method === "session/set_mode" && c.modeId === "default")).toBe(true)
      expect(h.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("default")
    })

    test("unrestricted vendor-plan session/new fork fallback from an execute parent never forces parent execute baseline (cross-harness, cross-account, rewound, nonforkable, fork error)", async () => {
      const makeForkRows = (parentReply: string, forkId: string, followUp: string, rewound = false) =>
        rewound
          ? {
              rows: [
                { id: `msg_fork_notice_${forkId}`, kind: "other" as const, text: forkNotice },
                { id: `msg_u_${forkId}`, kind: "user" as const, text: followUp },
              ],
              history: [
                { id: `msg_fork_notice_${forkId}`, kind: "host-context" as const, text: forkNotice },
                { id: `msg_u_${forkId}`, kind: "user" as const, text: followUp },
              ],
              prompt: [
                { role: "user" as const, content: [{ type: "text" as const, text: forkNotice }] },
                { role: "user" as const, content: [{ type: "text" as const, text: followUp }] },
              ],
            }
          : {
              rows: [
                { id: "msg_u1", kind: "user" as const, text: "parent execute turn" },
                { id: "msg_a1", kind: "other" as const, text: parentReply },
                { id: `msg_fork_notice_${forkId}`, kind: "other" as const, text: forkNotice },
                { id: `msg_u_${forkId}`, kind: "user" as const, text: followUp },
              ],
              history: [
                { id: "msg_u1", kind: "user" as const, text: "parent execute turn" },
                { id: "msg_a1", kind: "assistant" as const, text: parentReply },
                { id: `msg_fork_notice_${forkId}`, kind: "host-context" as const, text: forkNotice },
                { id: `msg_u_${forkId}`, kind: "user" as const, text: followUp },
              ],
              prompt: [
                { role: "user" as const, content: [{ type: "text" as const, text: "parent execute turn" }] },
                { role: "assistant" as const, content: [{ type: "text" as const, text: parentReply }] },
                { role: "user" as const, content: [{ type: "text" as const, text: forkNotice }] },
                { role: "user" as const, content: [{ type: "text" as const, text: followUp }] },
              ],
            }

      // 1. Cross-harness fork fallback: Devin execute parent -> Antigravity unrestricted booting in vendor plan.
      const xhStorage = memoryStore()
      const xhCwd = scratchDir("t64-fork-fb-xh-")
      const devinParent = buildDriverHarness({
        profile: devinProfile,
        cwd: xhCwd,
        storage: xhStorage,
        initialMode: "accept-edits",
        availableModes: ["accept-edits", "smart", "plan"],
        modelOptions: ["swe-2-high"],
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async () => makeBuildScope(),
      })
      const dp = await devinParent.runTurn({
        sessionID: "ses_exec_parent_xh",
        agent: "build",
        model: "swe-2-high",
        rows: [{ id: "msg_u1", kind: "user", text: "parent execute turn" }],
        history: [{ id: "msg_u1", kind: "user", text: "parent execute turn" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "parent execute turn" }] }],
      })
      expect(errorMessages(dp)).toBe("")
      const agyForkXh = buildDriverHarness({
        profile: antigravityProfile,
        cwd: xhCwd,
        storage: xhStorage,
        sessionIdPrefix: "foreign_agy_xh_",
        initialMode: "plan",
        availableModes: ["default", "plan"],
        modelOptions: ["gemini-4-carbon"],
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async () => makeBuildScope(),
      })
      const xhRes = await agyForkXh.runTurn({
        sessionID: "ses_fork_fb_xh",
        forkParent: "ses_exec_parent_xh",
        agent: "build",
        model: "gemini-4-carbon",
        ...makeForkRows("reply:foreign_new_1:accept-edits", "xh", "continue in vendor plan"),
      })
      expect(errorMessages(xhRes)).toBe("")
      expect(agyForkXh.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(0)
      expect(agyForkXh.rpcCalls.some((c) => c.method === "session/set_mode")).toBe(false)
      expect(agyForkXh.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("plan")

      // 2. Cross-account fork fallback: acct_a execute parent -> acct_b unrestricted booting in vendor plan.
      const xaStorage = memoryStore()
      await addOrActivateAccount(xaStorage, antigravityProfile.id, {
        accountId: "acct_a",
        label: "A",
        recordedAt: "2026-12-08T00:00:00.000Z",
        oauthBinaryKind: "api-key",
        ownership: { kind: "steward-local" },
      })
      const xaCwd = scratchDir("t64-fork-fb-xa-")
      const agyAcctA = buildDriverHarness({
        profile: antigravityProfile,
        cwd: xaCwd,
        storage: xaStorage,
        initialMode: "default",
        availableModes: ["default", "plan"],
        modelOptions: ["gemini-4-carbon"],
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async () => makeBuildScope(),
      })
      expect(errorMessages(await agyAcctA.runTurn({
        sessionID: "ses_exec_parent_xa",
        agent: "build",
        model: "gemini-4-carbon",
        rows: [{ id: "msg_u1", kind: "user", text: "parent execute turn" }],
        history: [{ id: "msg_u1", kind: "user", text: "parent execute turn" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "parent execute turn" }] }],
      }))).toBe("")
      await addOrActivateAccount(xaStorage, antigravityProfile.id, {
        accountId: "acct_b",
        label: "B",
        recordedAt: "2026-12-08T00:01:00.000Z",
        oauthBinaryKind: "api-key",
        ownership: { kind: "steward-local" },
      })
      const agyAcctB = buildDriverHarness({
        profile: antigravityProfile,
        cwd: xaCwd,
        storage: xaStorage,
        sessionIdPrefix: "foreign_agy_acctb_",
        initialMode: "plan",
        availableModes: ["default", "plan"],
        modelOptions: ["gemini-4-carbon"],
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async () => makeBuildScope(),
      })
      const xaRes = await agyAcctB.runTurn({
        sessionID: "ses_fork_fb_xa",
        forkParent: "ses_exec_parent_xa",
        agent: "build",
        model: "gemini-4-carbon",
        ...makeForkRows("reply:foreign_new_1:default", "xa", "acct b fork"),
      })
      expect(errorMessages(xaRes)).toBe("")
      expect(agyAcctB.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(0)
      expect(agyAcctB.rpcCalls.some((c) => c.method === "session/set_mode")).toBe(false)
      expect(agyAcctB.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("plan")

      // 3-5. Rewound, non-forkable, and session/fork error fallbacks from same-harness execute parent.
      for (const variant of ["rewound", "nonforkable", "fork-error"] as const) {
        const storage = memoryStore()
        const cwd = scratchDir(`t64-fork-fb-${variant}-`)
        const parent = buildDriverHarness({
          profile: antigravityProfile,
          cwd,
          storage,
          initialMode: "default",
          availableModes: ["default", "plan"],
          modelOptions: ["gemini-4-carbon"],
          qualifyHarnessOwned: true,
          permissionBridge: makeAllowPermissionBridge(),
          roleScope: async () => makeBuildScope(),
        })
        expect(errorMessages(await parent.runTurn({
          sessionID: `ses_exec_parent_${variant}`,
          agent: "build",
          model: "gemini-4-carbon",
          rows: [{ id: "msg_u1", kind: "user", text: "parent execute turn" }],
          history: [{ id: "msg_u1", kind: "user", text: "parent execute turn" }],
          prompt: [{ role: "user", content: [{ type: "text", text: "parent execute turn" }] }],
        }))).toBe("")

        const forkDriver = buildDriverHarness({
          profile: antigravityProfile,
          cwd,
          storage,
          sessionIdPrefix: `foreign_fork_${variant}_`,
          initialMode: "plan",
          availableModes: ["default", "plan"],
          modelOptions: ["gemini-4-carbon"],
          qualifyHarnessOwned: true,
          permissionBridge: makeAllowPermissionBridge(),
          roleScope: async () => makeBuildScope(),
          ...(variant === "nonforkable"
            ? { initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }
            : {}),
          ...(variant === "fork-error"
            ? {
                onForkSession: async () => {
                  throw new Error("synthetic session/fork failure")
                },
              }
            : {}),
        })
        const res = await forkDriver.runTurn({
          sessionID: `ses_fork_fb_${variant}`,
          forkParent: `ses_exec_parent_${variant}`,
          agent: "build",
          model: "gemini-4-carbon",
          ...makeForkRows("reply:foreign_new_1:default", variant, `fork ${variant}`, variant === "rewound"),
        })
        expect(errorMessages(res), variant).toBe("")
        expect(forkDriver.rpcCalls.filter((c) => c.method === "session/fork"), variant).toHaveLength(0)
        expect(forkDriver.rpcCalls.some((c) => c.method === "session/set_mode"), variant).toBe(false)
        expect(forkDriver.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId, variant).toBe("plan")
      }

      // Positive control: cross-harness plan parent (Devin plan, baselineModeId="smart") -> Antigravity build booting in plan
      // still restores Antigravity "default" and never inherits Devin's foreign baseline "smart".
      const home = scratchDir("t64-fork-xh-plan-home-")
      const planXhStorage = memoryStore()
      const planXhCwd = scratchDir("t64-fork-xh-plan-cwd-")
      const devinPlan = buildDriverHarness({
        profile: devinProfile,
        cwd: planXhCwd,
        storage: planXhStorage,
        initialMode: "smart",
        availableModes: ["accept-edits", "smart", "plan"],
        modelOptions: ["swe-2-high"],
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async ({ agentID }) => (agentID === "plan" ? makePlanScope(home) : makeBuildScope()),
      })
      expect(errorMessages(await devinPlan.runTurn({
        sessionID: "ses_devin_plan_parent",
        agent: "plan",
        model: "swe-2-high",
        rows: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        history: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "draft plan" }] }],
      }))).toBe("")
      const agyFromPlan = buildDriverHarness({
        profile: antigravityProfile,
        cwd: planXhCwd,
        storage: planXhStorage,
        sessionIdPrefix: "foreign_agy_plan_",
        initialMode: "plan",
        availableModes: ["default", "plan"],
        modelOptions: ["gemini-4-carbon"],
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async ({ agentID }) => (agentID === "plan" ? makePlanScope(home) : makeBuildScope()),
      })
      const agyFromPlanRes = await agyFromPlan.runTurn({
        sessionID: "ses_agy_from_devin_plan",
        forkParent: "ses_devin_plan_parent",
        agent: "build",
        model: "gemini-4-carbon",
        ...makeForkRows("reply:foreign_new_1:plan", "xhplan", "implement on agy"),
      })
      expect(errorMessages(agyFromPlanRes)).toBe("")
      expect(agyFromPlan.rpcCalls.some((c) => c.modeId === "smart")).toBe(false)
      expect(agyFromPlan.rpcCalls.some((c) => c.method === "session/set_mode" && c.modeId === "default")).toBe(true)
      expect(agyFromPlan.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("default")

      // Positive control: verified native session/fork from an execute parent that unexpectedly drifts to plan DOES restore execute mode.
      const nativeForkStorage = memoryStore()
      const nativeForkCwd = scratchDir("t64-fork-native-drift-")
      const nativeForkModes = new Map<string, string>()
      const nativeForkDriver = buildDriverHarness({
        profile: antigravityProfile,
        cwd: nativeForkCwd,
        storage: nativeForkStorage,
        sessionModes: nativeForkModes,
        initialMode: "default",
        availableModes: ["default", "plan"],
        modelOptions: ["gemini-4-carbon"],
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async () => makeBuildScope(),
        onForkSession: async (parentSid) => ({
          sessionId: `${parentSid}_fork_drifted`,
          modes: { currentModeId: "plan", availableModes: [{ id: "default", name: "default" }, { id: "plan", name: "plan" }] },
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-carbon",
              options: [{ value: "gemini-4-carbon", name: "gemini-4-carbon" }],
            },
          ],
        }),
      })
      expect(errorMessages(await nativeForkDriver.runTurn({
        sessionID: "ses_native_exec_parent",
        agent: "build",
        model: "gemini-4-carbon",
        rows: [{ id: "msg_u1", kind: "user", text: "parent execute turn" }],
        history: [{ id: "msg_u1", kind: "user", text: "parent execute turn" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "parent execute turn" }] }],
      }))).toBe("")
      const nativeForkRes = await nativeForkDriver.runTurn({
        sessionID: "ses_native_fork_drifted",
        forkParent: "ses_native_exec_parent",
        agent: "build",
        model: "gemini-4-carbon",
        ...makeForkRows("reply:foreign_new_1:default", "nativedrift", "execute after native fork drift"),
      })
      expect(errorMessages(nativeForkRes)).toBe("")
      expect(nativeForkDriver.rpcCalls.filter((c) => c.method === "session/fork")).toHaveLength(1)
      expect(nativeForkDriver.rpcCalls.some((c) => c.method === "session/set_mode" && c.modeId === "default")).toBe(true)
      expect(nativeForkDriver.rpcCalls.filter((c) => c.method === "session/prompt").at(-1)?.modeId).toBe("default")
    })

    test("failed first fork plan->build restore preserves restore obligation across failed warm retries and cold retry without fork header, sending zero prompts before confirmation and zero duplicate effects", async () => {
      const home = scratchDir("t64-fork-retry-home-")
      const forkPayload = (forkId: string) => ({
        rows: [
          { id: "msg_u1", kind: "user" as const, text: "draft plan" },
          { id: "msg_a1", kind: "other" as const, text: "reply:foreign_new_1:plan" },
          { id: `msg_fork_notice_${forkId}`, kind: "other" as const, text: forkNotice },
          { id: "msg_u2", kind: "user" as const, text: "implement now" },
        ],
        history: [
          { id: "msg_u1", kind: "user" as const, text: "draft plan" },
          { id: "msg_a1", kind: "assistant" as const, text: "reply:foreign_new_1:plan" },
          { id: `msg_fork_notice_${forkId}`, kind: "host-context" as const, text: forkNotice },
          { id: "msg_u2", kind: "user" as const, text: "implement now" },
        ],
        prompt: [
          { role: "user" as const, content: [{ type: "text" as const, text: "draft plan" }] },
          { role: "assistant" as const, content: [{ type: "text" as const, text: "reply:foreign_new_1:plan" }] },
          { role: "user" as const, content: [{ type: "text" as const, text: forkNotice }] },
          { role: "user" as const, content: [{ type: "text" as const, text: "implement now" }] },
        ],
      })

      // A. Warm retries: Attempt 1 fails set_mode -> Attempt 2 (no forkParent header) also fails set_mode -> Attempt 3 succeeds.
      let warmFailSetMode = false
      const warm = buildDriverHarness({
        profile: antigravityProfile,
        initialMode: "plan",
        availableModes: ["default", "plan"],
        modelOptions: ["gemini-4-carbon"],
        initialModel: "gemini-4-carbon",
        qualifyHarnessOwned: true,
        permissionBridge: makeAllowPermissionBridge(),
        roleScope: async ({ agentID }) => (agentID === "plan" ? makePlanScope(home) : makeBuildScope()),
        onSetMode: async (_sid, modeId) => {
          if (warmFailSetMode && modeId === "default") throw new Error("transient restore failure")
        },
      })
      expect(errorMessages(await warm.runTurn({
        sessionID: "ses_plan_parent",
        agent: "plan",
        model: "gemini-4-carbon",
        rows: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        history: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "draft plan" }] }],
      }))).toBe("")
      expect(warm.rpcCalls.filter((c) => c.method === "session/prompt")).toHaveLength(1)

      warmFailSetMode = true
      const w1 = await warm.runTurn({
        sessionID: "ses_fork_warm_retry",
        forkParent: "ses_plan_parent",
        agent: "build",
        model: "gemini-4-carbon",
        ...forkPayload("warm"),
      })
      expect(errorMessages(w1)).toContain("default policy failed")
      expect(warm.rpcCalls.filter((c) => c.method === "session/prompt")).toHaveLength(1)
      expect(warm.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(2)

      // Attempt 2 warm retry without forkParent header while set_mode still fails: zero prompts, zero duplicate session/new.
      const w2 = await warm.runTurn({
        sessionID: "ses_fork_warm_retry",
        agent: "build",
        model: "gemini-4-carbon",
        ...forkPayload("warm"),
      })
      expect(errorMessages(w2)).toContain("default policy failed")
      expect(warm.rpcCalls.filter((c) => c.method === "session/prompt")).toHaveLength(1)
      expect(warm.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(2)

      // Attempt 3 warm retry succeeds once restore succeeds: confirms default before single prompt, zero duplicate session/new.
      warmFailSetMode = false
      const w3 = await warm.runTurn({
        sessionID: "ses_fork_warm_retry",
        agent: "build",
        model: "gemini-4-carbon",
        ...forkPayload("warm"),
      })
      expect(errorMessages(w3)).toBe("")
      expect(warm.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(2)
      const warmPrompts = warm.rpcCalls.filter((c) => c.method === "session/prompt")
      expect(warmPrompts).toHaveLength(2)
      expect(warmPrompts[1]?.modeId).toBe("default")
      const warmBound = readSessionBindingDocument(warm.storage.map.get(`${ROOT_BINDING_PREFIX}ses_fork_warm_retry`))
      expect(warmBound.kind).toBe("ok")
      if (warmBound.kind === "ok" && warmBound.binding.kind === "owned-trajectory") {
        expect(warmBound.binding.turn).toBe(1)
        expect(warmBound.binding.scopePolicy).toMatchObject({ posture: "resolved", agent: "build" })
        expect(warmBound.binding.baselineModeId).toBe("default")
      }

      // B. Cold retry: Attempt 1 fails on driver1 -> close driver1 -> driver2 retries WITHOUT forkParent header.
      const coldStorage = memoryStore()
      const coldCwd = scratchDir("t64-fork-cold-retry-")
      const sharedModes = new Map<string, string>()
      let coldFailSetMode = false
      const makeColdDriver = () =>
        buildDriverHarness({
          profile: antigravityProfile,
          cwd: coldCwd,
          storage: coldStorage,
          sessionModes: sharedModes,
          initialMode: "plan",
          availableModes: ["default", "plan"],
          modelOptions: ["gemini-4-carbon"],
          initialModel: "gemini-4-carbon",
          qualifyHarnessOwned: true,
          permissionBridge: makeAllowPermissionBridge(),
          roleScope: async ({ agentID }) => (agentID === "plan" ? makePlanScope(home) : makeBuildScope()),
          onSetMode: async (_sid, modeId) => {
            if (coldFailSetMode && modeId === "default") throw new Error("cold restore rejected")
          },
        })
      const d1 = makeColdDriver()
      expect(errorMessages(await d1.runTurn({
        sessionID: "ses_plan_parent",
        agent: "plan",
        model: "gemini-4-carbon",
        rows: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        history: [{ id: "msg_u1", kind: "user", text: "draft plan" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "draft plan" }] }],
      }))).toBe("")

      coldFailSetMode = true
      const c1 = await d1.runTurn({
        sessionID: "ses_fork_cold_retry",
        forkParent: "ses_plan_parent",
        agent: "build",
        model: "gemini-4-carbon",
        ...forkPayload("cold"),
      })
      expect(errorMessages(c1)).toContain("default policy failed")
      expect(d1.rpcCalls.filter((c) => c.method === "session/prompt")).toHaveLength(1)
      await d1.driver.close()

      // Cold retry on fresh driver2 without forkParent header while set_mode still fails: refuses before prompt.
      const d2 = makeColdDriver()
      const c2 = await d2.runTurn({
        sessionID: "ses_fork_cold_retry",
        agent: "build",
        model: "gemini-4-carbon",
        ...forkPayload("cold"),
      })
      expect(errorMessages(c2)).toContain("default policy failed")
      expect(d2.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(0)
      expect(d2.rpcCalls.filter((c) => c.method === "session/load")).toHaveLength(1)
      expect(d2.rpcCalls.filter((c) => c.method === "session/prompt")).toHaveLength(0)

      // Cold retry succeeds once restore is permitted: loads existing session, confirms default, prompts once, no duplicate session/new.
      coldFailSetMode = false
      const c3 = await d2.runTurn({
        sessionID: "ses_fork_cold_retry",
        agent: "build",
        model: "gemini-4-carbon",
        ...forkPayload("cold"),
      })
      expect(errorMessages(c3)).toBe("")
      expect(d2.rpcCalls.filter((c) => c.method === "session/new")).toHaveLength(0)
      expect(d2.rpcCalls.filter((c) => c.method === "session/set_mode" && c.modeId === "default")).toHaveLength(1)
      const coldPrompts = d2.rpcCalls.filter((c) => c.method === "session/prompt")
      expect(coldPrompts).toHaveLength(1)
      expect(coldPrompts[0]?.modeId).toBe("default")
      const coldBound = readSessionBindingDocument(coldStorage.map.get(`${ROOT_BINDING_PREFIX}ses_fork_cold_retry`))
      expect(coldBound.kind).toBe("ok")
      if (coldBound.kind === "ok" && coldBound.binding.kind === "owned-trajectory") {
        expect(coldBound.binding.turn).toBe(1)
        expect(coldBound.binding.scopePolicy).toMatchObject({ posture: "resolved", agent: "build" })
        expect(coldBound.binding.baselineModeId).toBe("default")
      }

      // Follow-up Turn 2 continues cleanly on the restored build session without extra set_mode or duplicate Turn 1 prompt.
      const c4 = await d2.runTurn({
        sessionID: "ses_fork_cold_retry",
        agent: "build",
        model: "gemini-4-carbon",
        rows: [
          ...forkPayload("cold").rows,
          { id: "msg_a2", kind: "other", text: "reply:foreign_new_2:default" },
          { id: "msg_u3", kind: "user", text: "next build step" },
        ],
        history: [
          ...forkPayload("cold").history,
          { id: "msg_a2", kind: "assistant", text: "reply:foreign_new_2:default" },
          { id: "msg_u3", kind: "user", text: "next build step" },
        ],
        prompt: [
          ...forkPayload("cold").prompt,
          { role: "assistant", content: [{ type: "text", text: "reply:foreign_new_2:default" }] },
          { role: "user", content: [{ type: "text", text: "next build step" }] },
        ],
      })
      expect(errorMessages(c4)).toBe("")
      expect(d2.rpcCalls.filter((c) => c.method === "session/set_mode")).toHaveLength(1)
      const allColdPrompts = d2.rpcCalls.filter((c) => c.method === "session/prompt")
      expect(allColdPrompts).toHaveLength(2)
      expect(allColdPrompts[1]?.modeId).toBe("default")
      expect(allColdPrompts[1]?.content).toContain("next build step")
      expect(allColdPrompts[1]?.content).not.toContain("implement now")
    })
  })

  describe("5. OpenCode 2.6.7 usage.raw handling & honest compaction tokens", () => {
    test("cancelled turn with raw-only usage emits zero finish part while preserving internal turn-usage journal, and token-bearing cancelled turn still emits finish", async () => {
      // Case A: raw-only usage on preempted cancelled turn -> NO finish part, internal turn-usage journal preserved.
      let rawUsageSent!: () => void
      const rawUsageArrived = new Promise<void>((resolve) => {
        rawUsageSent = resolve
      })
      const rawOnly = buildDriverHarness({
        onPrompt: async ({ sessionId, events, cancelSignal }) => {
          const update: SessionUpdate = {
            sessionUpdate: "usage_update",
            cost: { amount: 0.05, currency: "USD" },
          }
          events.onUpdate?.(sessionId, update, { ...stubMeta("devin", update), creditCost: 0.1 })
          rawUsageSent()
          await cancelSignal()
          return { stopReason: "cancelled", text: "", thoughts: "" }
        },
      })
      const rawPromise = rawOnly.runTurn({
        sessionID: "ses_raw_only_cancel",
        rows: [{ id: "msg_u1", kind: "user", text: "work" }],
        history: [{ id: "msg_u1", kind: "user", text: "work" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "work" }] }],
      })
      await rawUsageArrived
      await rawOnly.driver.preemptTurn?.("ses_raw_only_cancel")
      const rawParts = await rawPromise
      expect(rawParts.some((p) => p.type === "finish")).toBe(false)
      const usageJournal = rawOnly.journalEntries.find((e) => e["event"] === "turn-usage")
      expect(usageJournal).toBeDefined()
      const journalUsage = asPlainRecord(usageJournal?.["usage"])
      expect(asPlainRecord(journalUsage?.["raw"])).toEqual({
        cost: { amount: 0.05, currency: "USD" },
        creditCost: 0.1,
      })

      // Case B: token-bearing interrupted turn still emits cancelled finish + journal.
      let tokenUsageSent!: () => void
      const tokenUsageArrived = new Promise<void>((resolve) => {
        tokenUsageSent = resolve
      })
      const tokenBearing = buildDriverHarness({
        onPrompt: async ({ sessionId, events, cancelSignal }) => {
          const update: SessionUpdate = { sessionUpdate: "usage_update", used: 14_000, size: 200_000 }
          events.onUpdate?.(sessionId, update, { ...stubMeta("devin", update), outputTokens: 320 })
          tokenUsageSent()
          await cancelSignal()
          return { stopReason: "cancelled", text: "", thoughts: "" }
        },
      })
      const tokenPromise = tokenBearing.runTurn({
        sessionID: "ses_token_cancel",
        rows: [{ id: "msg_u1", kind: "user", text: "work" }],
        history: [{ id: "msg_u1", kind: "user", text: "work" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "work" }] }],
      })
      await tokenUsageArrived
      await tokenBearing.driver.preemptTurn?.("ses_token_cancel")
      const tokenParts = await tokenPromise
      const finish = tokenParts.find((p) => p.type === "finish")
      expect(finish).toBeDefined()
      if (finish?.type === "finish") {
        expect(finish.finishReason).toEqual({ unified: "error", raw: "cancelled" })
        expect(finish.usage.inputTokens.total).toBe(14_000)
        expect(finish.usage.outputTokens.total).toBe(320)
      }

      // Case C: normal completed turn (end_turn) with raw-only usage still emits normal finish.
      const normalRaw = buildDriverHarness({
        onPrompt: async ({ sessionId, events }) => {
          const update: SessionUpdate = { sessionUpdate: "usage_update", cost: { amount: 0.02, currency: "USD" } }
          events.onUpdate?.(sessionId, update, stubMeta("devin", update))
          return { stopReason: "end_turn", text: "done", thoughts: "" }
        },
      })
      const normalParts = await normalRaw.runTurn({
        sessionID: "ses_normal_raw_finish",
        rows: [{ id: "msg_u1", kind: "user", text: "work" }],
        history: [{ id: "msg_u1", kind: "user", text: "work" }],
        prompt: [{ role: "user", content: [{ type: "text", text: "work" }] }],
      })
      const normalFinish = normalParts.find((p) => p.type === "finish")
      expect(normalFinish).toBeDefined()
      if (normalFinish?.type === "finish") {
        expect(normalFinish.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
        expect(asPlainRecord(normalFinish.usage.raw)?.["cost"]).toEqual({ amount: 0.02, currency: "USD" })
      }
    })

    test("compaction-sync omits fabricated zero tokens on size/cost-only usage while preserving cost, contextLimit, and actual reported zeros", async () => {
      const runCompactWithUsage = async (update: SessionUpdate, meta: Record<string, unknown>) => {
        const storage = memoryStore()
        const sessionID = "ses_compact_usage"
        const foreignSessionID = "devin-compact-usage-1"
        storage.map.set(`root-bindings/${sessionID}`, {
          kind: "owned-trajectory",
          version: 1,
          harness: devinProfile.id,
          childSessionID: sessionID,
          foreignSessionID,
          turn: 1,
          phase: "acknowledged",
          digest: "d".repeat(64),
          foreignAck: { turn: 1, stopReason: "end_turn" },
        })
        const driver = createNativeDelegationDriver({
          profile: devinProfile,
          cwd: scratchDir("t64-cmp-"),
          storage,
          sessionParentage: rootParentage,
          spawnEngine: async () => {
            throw new Error("unused")
          },
        })
        cleanups.push(() => driver.close())
        const runtime = runtimeForDriver(driver)
        if (runtime === undefined) throw new Error("expected runtime")
        runtime.attached.add(foreignSessionID)
        runtime.foreignToChild.set(foreignSessionID, sessionID)

        let releaseRpc!: () => void
        const rpcGate = new Promise<void>((resolve) => {
          releaseRpc = resolve
        })
        runtime.session = {
          alive: true,
          capabilities: { initialized: { protocolVersion: 1, agentCapabilities: { compaction: true } } },
          close: async () => undefined,
          client: {
            newSession: async () => { throw new Error("unused") },
            resumeSession: async () => { throw new Error("unused") },
            prompt: async () => { throw new Error("unused") },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle", stopReason: "end-turn" }),
            cancelSession: async () => undefined,
            setConfigOption: async () => [],
            close: async () => undefined,
            compactSession: async () => {
              await rpcGate
              return { summary: "Compacted summary" }
            },
          },
        }
        const pending = runSyncedCompaction(driver, { sessionID, pendingInputs: [] })
        for (let i = 0; i < 20 && !runtime.compactionWaiters.has(foreignSessionID); i += 1) {
          await Promise.resolve()
        }
        const waiter = runtime.compactionWaiters.get(foreignSessionID)
        if (waiter === undefined) throw new Error("expected waiter")
        waiter.onUsageUpdate(update, meta)
        waiter.onCompactionUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" })
        releaseRpc()
        return await pending
      }

      // Size + cost only (zero token counters reported): preserve contextLimit and cost, omit fabricated tokens.
      const sizeCostOnly = await runCompactWithUsage(
        { sessionUpdate: "usage_update", size: 200_000, cost: { amount: 0.03, currency: "USD" } },
        {},
      )
      expect(sizeCostOnly.kind).toBe("synced")
      if (sizeCostOnly.kind === "synced") {
        expect(asPlainRecord(sizeCostOnly.result.metadata)?.["contextLimit"]).toBe(200_000)
        expect(asPlainRecord(sizeCostOnly.result.metadata)?.["cost"]).toEqual({ amount: 0.03, currency: "USD" })
        expect(sizeCostOnly.result.tokens).toBeUndefined()
      }

      // Actual reported zeros (used: 0) preserve tokens with zeros.
      const actualZero = await runCompactWithUsage(
        { sessionUpdate: "usage_update", used: 0, size: 200_000, cost: { amount: 0, currency: "USD" } },
        {},
      )
      expect(actualZero.kind).toBe("synced")
      if (actualZero.kind === "synced") {
        expect(asPlainRecord(actualZero.result.metadata)?.["cost"]).toEqual({ amount: 0, currency: "USD" })
        expect(actualZero.result.tokens).toEqual({
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        })
      }

      // Explicit zero token meta preserves tokens with zeros.
      const explicitZeroMeta = await runCompactWithUsage(
        { sessionUpdate: "usage_update", size: 200_000 },
        { inputTokens: 0, outputTokens: 0 },
      )
      expect(explicitZeroMeta.kind).toBe("synced")
      if (explicitZeroMeta.kind === "synced") {
        expect(explicitZeroMeta.result.tokens).toEqual({
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        })
      }
    })
  })
})
