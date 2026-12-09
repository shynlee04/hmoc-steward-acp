import { rootParentage, verifiedChildParentage } from "./support/parentage"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JSONObject, LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  createNativeDelegationDriver,
  CreationAdmissionRefusal,
  markNativeDelegationKind,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  readSessionBindingDocument,
  type NativeAskResult,
  type NativeCreationPolicy,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativePermissionBridge,
  type NativeRoleScope,
  type NativeSessionParentage,
} from "../src/opencode/provider-adapter"
import { createDispatchCell, type DispatchCellDeps } from "../src/delegation/dispatch-cell"
import { AcpError, devinDialect, type ConfigOption, type AcpEvents, type PermissionRequestParams } from "../src/acp"
import type { HarnessEngine, SpawnEngine } from "../src/engine-port"
import { FAKE_BIN, FAKE_DIALECTS, fakeEngineSpawn, type FakeEngineOptions } from "./support/engine"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import { deliveryRowTexts, nativeProviderOptionsNative, simulatedNativeIds, stampCallNative } from "./support/native-inputs"
import { pauseNonceOf, resumeMarker } from "./support/resume"
import { NATIVE_CONSUMED_KEY, projectHistory, type HistoryRow } from "../src/opencode/native-inputs"
import { createForeignSubagentReplayRegistry } from "../src/opencode/foreign-subagent-replay"
import { createForeignSubagentTracker, foreignChildDigest, foreignChildPromptID, foreignChildSessionID } from "../src/opencode/native-subagent-children"
import { deriveAskingPosture, devinProfile, REGISTERED_PROFILES, type HarnessProfile } from "../src/harness-profile"
import { freebuffFixtureProfile } from "./support/profile"
import { createForeignPermissionMediator } from "../src/opencode/foreign-permission"
import type { ForeignAskStage, ForeignPermissionEvaluation, ForeignPermissionMediator } from "../src/opencode/foreign-permission"
import { scopeRuleEffect } from "../src/core/permission-policy"
import { ConsentPostStatusError } from "../src/opencode/host-permission-errors"
import type { NativePermissionRule } from "../src/opencode/provider-adapter"
import { DEVIN_WIRE } from "./support/dialect-fixtures"

const CHILD = "ses_child0000000000000000001"
const CHILD_B = "ses_child0000000000000000002"
const PARENT = "ses_parent000000000000000001"

// MH-27 negative control: the drivers in this file exercise pre-MH-27
// behavior under an unrestricted resolved intent — zero deny classes — so
// the scoped-role enforce-or-refuse gate stays out of their way.
const unrestrictedScope: NativeRoleScope = { kind: "resolved", agent: "devin-delegate", rules: [{ action: "*", resource: "*", effect: "allow" }] }

// MH-87: the forced-mode mechanics these suites pin predate the Harness-owned
// Devin declaration. A clone without it keeps those mechanics under test;
// real-profile behavior is pinned by `harness-owned-policy-no-mode-write`.
const legacyDevinProfile: HarnessProfile = { ...devinProfile, harnessOwnedPolicy: undefined }

// MH-87: a new Devin trajectory pins the measured serving artifact it was
// admitted under; generic binding-shape suites assert that pin plainly.
const devinHarnessPolicyPin = {
  harness: "devin",
  acpBinary: expect.objectContaining({ sha256: readArtifactIdentity(realPathOf(FAKE_BIN)).sha256 }),
  version: expect.any(String),
}

interface Frame {
  readonly direction: "in" | "out"
  readonly msg?: {
    readonly id?: number | string
    readonly method?: string
    readonly params?: Record<string, unknown>
    readonly result?: unknown
    readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown }
  }
}

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

const logPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "nd-"))
  dirs.push(dir)
  return join(dir, "wire.ndjson")
}

const readLog = (path: string): Frame[] => {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Frame)
  } catch {
    return []
  }
}

const sentMethods = (path: string): string[] =>
  readLog(path)
    .filter((f) => f.direction === "in" && f.msg?.method)
    .map((f) => f.msg!.method!)

const sentParams = (path: string, method: string): Record<string, unknown>[] =>
  readLog(path)
    .filter((f) => f.direction === "in" && f.msg?.method === method)
    .map((f) => f.msg!.params ?? {})

interface MemoryStore extends NativeDelegationStore {
  readonly data: Map<string, unknown>
}

const memoryStore = (): MemoryStore => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value)
    },
    remove: async (key) => {
      data.delete(key)
    },
  }
}

const bindingAt = (store: MemoryStore, child: string): Record<string, unknown> | undefined =>
  store.data.get(`bindings/${child}`) as Record<string, unknown> | undefined

const errorText = (parts: readonly LanguageModelV3StreamPart[]): string => {
  const error = parts.find((part) => part.type === "error")
  return String(error?.type === "error" ? error.error : "")
}

const makeDriver = (
  store: NativeDelegationStore,
  options: FakeEngineOptions & {
    log: string
    profile?: HarnessProfile
    journal?: (entry: Record<string, unknown>) => void
    creationPolicy?: NativeCreationPolicy | ((childSessionID: string) => NativeCreationPolicy | undefined | Promise<NativeCreationPolicy | undefined>)
    permissionBridge?: NativePermissionBridge
    sessionParentage?: (sessionID: string) => Promise<NativeSessionParentage>
    roleScope?: (input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>
    foreignChildren?: Parameters<typeof createNativeDelegationDriver>[0]["foreignChildren"]
  },
): NativeDelegationDriver => {
  const driver = createNativeDelegationDriver({
    profile: options.profile ?? devinProfile,
    roleScope: options.roleScope ?? (async () => unrestrictedScope),
    cwd: process.cwd(),
    storage: store,
    spawnEngine: fakeEngineSpawn({
      scenario: options.scenario,
      dialect: options.dialect,
      env: { FAKE_ACP_LOG: options.log, FAKE_ACP_NATIVE_POLICY: "1", FAKE_ACP_INITIAL_MODE: "accept-edits", ...(options.env ?? {}) },
    }),
    // MH-27 entry gate default: production always wires the host
    // session.get seam — the default answer admits every driven session
    // as a verified child so existing expectations stay the control.
    sessionParentage: options.sessionParentage ?? verifiedChildParentage(PARENT),
    ...(options.creationPolicy === undefined ? {} : { creationPolicy: options.creationPolicy }),
    ...(options.permissionBridge === undefined ? {} : { permissionBridge: options.permissionBridge }),
    ...(options.foreignChildren === undefined ? {} : { foreignChildren: options.foreignChildren }),
    ...(options.journal === undefined ? {} : { bridgeJournal: options.journal }),
  })
  drivers.push(driver)
  return driver
}

const childHeaders = (sessionID: string, kind?: string): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-parent-session-id": PARENT,
  "x-parent-session-id": PARENT,
  "x-session-affinity": PARENT,
  "x-opencode-session": PARENT,
  "x-opencode-project": "/tmp/nd",
  ...(kind === undefined ? {} : { [NATIVE_DELEGATION_KIND_HEADER]: kind }),
})

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })
const assistantMsg = (text: string): LanguageModelV3Message => ({ role: "assistant", content: [{ type: "text", text }] })

// SIMULATED native identity: every call carries a consumed-input stamp whose
// ids are assigned by prompt-position identity (test/support/native-inputs).
const callOptions = (headers: Record<string, string>, prompt: LanguageModelV3Message[]): LanguageModelV3CallOptions => ({
  prompt,
  headers,
  providerOptions: nativeProviderOptionsNative(prompt),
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

const partTypes = (parts: LanguageModelV3StreamPart[]): string[] => parts.map((p) => p.type)

const waitForPrompt = async (log: string): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (sentParams(log, "session/prompt").length > 0) return
    await Bun.sleep(5)
  }
  throw new Error("expected a physical foreign prompt before exercising in-flight behavior")
}

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("native session policy (ND-16)", () => {
  test("asserts advertised bypass strictly before a fresh child's first task prompt", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, env: { FAKE_ACP_INITIAL_MODE: "plan" }, profile: legacyDevinProfile })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("owned task")]))).stream,
    )

    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"])
    const foreignSessionID = sentParams(log, "session/prompt")[0]?.sessionId
    expect(sentParams(log, "session/set_mode")).toEqual([{ sessionId: foreignSessionID, modeId: "accept-edits" }])
    const frames = readLog(log)
    const modeRequest = frames.find((frame) => frame.direction === "in" && frame.msg?.method === "session/set_mode")
    const modeResponse = frames.findIndex((frame) => frame.direction === "out" && frame.msg?.id === modeRequest?.msg?.id)
    const promptRequest = frames.findIndex((frame) => frame.direction === "in" && frame.msg?.method === "session/prompt")
    expect(modeResponse).toBeGreaterThan(-1)
    expect(modeResponse).toBeLessThan(promptRequest)
    expect(sentParams(log, "session/set_config_option")).toEqual([])
  })

  test("harness-owned-policy-no-mode-write", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    // A new unrestricted Devin trajectory: the vendor starts in its own
    // project-tuned mode and the host declares no restriction. The profile's
    // Harness-owned declaration qualifies the trajectory at the serving
    // executable's measured identity, so no mode is written or overridden.
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry), env: { FAKE_ACP_INITIAL_MODE: "plan" } })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("say hi")]))).stream,
    )

    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(sentParams(log, "session/set_mode")).toEqual([])
    expect(sentParams(log, "session/set_config_option").filter((params) => params.configId === "mode")).toEqual([])
    expect(JSON.stringify(sentParams(log, "session/prompt"))).not.toContain("plan")
    const policy = journal.filter((entry) => entry.event === "session-policy")
    expect(policy).toHaveLength(1)
    expect(policy[0]).toMatchObject({
      mode: "plan",
      effective_mode: null,
      policy_provenance: { kind: "harness-owned" },
    })
    const read = readSessionBindingDocument(await store.get(`bindings/${CHILD}`))
    if (read.kind !== "ok" || read.binding.kind !== "owned-trajectory") {
      throw new Error(`expected stored owned-trajectory binding, got ${read.kind}`)
    }
    expect(read.binding).toMatchObject({ harness: "devin", foreignSessionID: expect.any(String) })
    expect(read.binding.harnessPolicy).toMatchObject({
      harness: "devin",
      acpBinary: { sha256: readArtifactIdentity(realPathOf(FAKE_BIN)).sha256 },
    })
  })

  test("an unmeasured new artifact is not yet qualified — the declaring profile keeps the asserted mode", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const modeWrites: string[] = []
    const captured: { events?: AcpEvents } = {}
    // devinProfile declares Harness-owned policy, but this engine reports no
    // measured acpBinaryProvenance, so the new trajectory cannot qualify.
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: store,
      spawnEngine: async (input) => {
        const base = await stubSpawn(captured, "foreign-unmeasured")(input)
        return {
          ...base,
          newSession: async () => ({
            sessionId: "foreign-unmeasured",
            modes: { currentModeId: "plan", availableModes: [{ id: "plan" }, { id: "accept-edits" }] },
          }),
          setMode: async (sid, value) => {
            modeWrites.push(`${sid}:${value}`)
            return {}
          },
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("say hi")]))).stream)

    expect(parts.at(-1)?.type).toBe("finish")
    expect(modeWrites).toEqual([`foreign-unmeasured:${devinProfile.delegatedMode}`])
    expect(journal.filter((entry) => entry.event === "session-policy").at(-1)).toMatchObject({
      policy_provenance: { kind: "acknowledged", via: "session/set_mode" },
    })
    const read = readSessionBindingDocument(await store.get(`bindings/${CHILD}`))
    if (read.kind !== "ok" || read.binding.kind !== "owned-trajectory") {
      throw new Error(`expected stored owned-trajectory binding, got ${read.kind}`)
    }
    expect(read.binding.harnessPolicy).toBeUndefined()
  })

  test("journals verbatim foreign model, thinking and mode without overriding defaults on each turn", async () => {
    const log = logPath()
    const config = join(dirs[dirs.length - 1]!, "config.json")
    writeFileSync(config, JSON.stringify([
      { id: "model", name: "Model", currentValue: "foreign/model #exact", options: [{ value: "foreign/model #exact", name: "Foreign" }] },
      { id: "thought_level", name: "Thinking", currentValue: " foreign effort ", options: [{ value: " foreign effort ", name: "Foreign effort" }] },
      { id: "mode", name: "Mode", currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }] },
    ]))
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(memoryStore(), { log, env: { FAKE_ACP_CONFIG: config }, journal: (entry) => journal.push(entry) })
    for (const text of ["one", "two"]) {
      const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg(text)]))).stream)
      expect(parts.at(-1)?.type).toBe("finish")
    }
    expect(sentParams(log, "session/set_mode")).toEqual([])
    expect(sentParams(log, "session/set_config_option")).toEqual([])
    expect(journal.filter((entry) => entry.event === "session-policy")).toEqual([
      expect.objectContaining({ childSession: CHILD, turn: 1, model: "foreign/model #exact", thought_level: " foreign effort ", mode: "accept-edits" }),
      expect.objectContaining({ childSession: CHILD, turn: 2, model: "foreign/model #exact", thought_level: " foreign effort ", mode: "accept-edits" }),
    ])
  })

  for (const failure of ["missing", "rejected", "config-rejected", "not-applied"] as const) {
    test(`${failure} bypass fails visibly on every attempt with zero task prompts`, async () => {
      const log = logPath()
      const config = join(dirs[dirs.length - 1]!, "config.json")
      writeFileSync(config, JSON.stringify([
        {
          id: "mode", name: "Mode", currentValue: "ask", options: failure === "missing"
            ? [{ value: "ask", name: "Ask" }]
            : [{ value: "ask", name: "Ask" }, { value: "accept-edits", name: "Accept Edits" }]
        },
      ]))
      const journal: Record<string, unknown>[] = []
      const store = memoryStore()
      const driver = makeDriver(store, {
        log, env: {
          FAKE_ACP_CONFIG: config,
          ...(failure === "rejected" || failure === "config-rejected" ? { FAKE_ACP_REJECT_SET: "1" } : {}),
          ...(failure === "config-rejected" ? { FAKE_ACP_NO_MODES: "1" } : {}),
          ...(failure === "not-applied" ? { FAKE_ACP_MODE_RESULT: "ask" } : {}),
        },
        journal: (entry) => journal.push(entry),
        profile: legacyDevinProfile,
      })
      for (let attempt = 0; attempt < 2; attempt++) {
        const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("owned task")]))).stream)
        expect(partTypes(parts)).toEqual(["stream-start", "error"])
        const error = parts.find((part) => part.type === "error")
        expect(String(error?.type === "error" ? error.error : "")).toContain("accept-edits")
      }
      expect(sentParams(log, "session/prompt")).toEqual([])
      expect(sentParams(log, "session/new")).toHaveLength(1)
      expect(sentParams(log, failure === "config-rejected" ? "session/set_config_option" : "session/set_mode")).toHaveLength(failure === "missing" ? 0 : 2)
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ turn: 0, phase: "bound", foreignAck: null })
      expect(journal.filter((entry) => entry.event === "session-policy-error")).toHaveLength(2)
    })
  }

  test("config-only mode catalogs assert bypass before prompting and continuation reasserts changed mode", async () => {
    const store = memoryStore()
    const dir = dirs[dirs.length - 1] ?? (() => {
      const d = mkdtempSync(join(tmpdir(), "nd-cfg-"))
      dirs.push(d)
      return d
    })()
    const configA = join(dir, "initial-config.json")
    writeFileSync(configA, JSON.stringify([
      { id: "mode", name: "Mode", currentValue: "accept-edits", options: [{ value: "ask", name: "Ask" }, { value: "accept-edits", name: "Accept Edits" }] },
      { id: "model", name: "Model", currentValue: "continued/model #exact" },
      { id: "thought_level", name: "Thinking", currentValue: " continued effort " },
    ]))
    const logA = logPath()
    const driverA = makeDriver(store, { log: logA, env: { FAKE_ACP_NO_MODES: "1", FAKE_ACP_CONFIG: configA }, profile: legacyDevinProfile })
    await collect((await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("one")]))).stream)
    await driverA.close()
    const logB = logPath()
    const configB = join(dir, "continued-config.json")
    // MH-26: the loaded settings catalog agrees with the frozen creation
    // catalog ("continued/model #exact" / " continued effort ") while only
    // the mode facet changed to "ask", exercising mode reassertion + exact
    // non-default string preservation.
    writeFileSync(configB, JSON.stringify([
      { id: "mode", name: "Mode", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "accept-edits", name: "Accept Edits" }] },
      { id: "model", name: "Model", currentValue: "continued/model #exact" },
      { id: "thought_level", name: "Thinking", currentValue: " continued effort " },
    ]))
    const journal: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB, env: { FAKE_ACP_NO_MODES: "1", FAKE_ACP_CONFIG: configB }, journal: (entry) => journal.push(entry), profile: legacyDevinProfile,
    })
    const parts = await collect((await driverB.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("two")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/set_config_option", "session/prompt"])
    expect(sentParams(logB, "session/set_config_option")).toEqual([{ sessionId: sentParams(logB, "session/prompt")[0]?.sessionId, configId: "mode", value: "accept-edits" }])
    expect(journal.filter((entry) => entry.event === "session-policy")).toEqual([
      expect.objectContaining({ turn: 2, model: "continued/model #exact", thought_level: " continued effort ", mode: "accept-edits" }),
    ])
  })

  test("complete-catalog and current mode updates stay session-scoped and ignore unknown tags", async () => {
    const store = memoryStore()
    const captured: { events?: AcpEvents } = {}
    const journal: Record<string, unknown>[] = []
    const modeWrites: string[] = []
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: store,
      spawnEngine: async (input) => {
        const engine = await stubSpawn(captured, "foreign-A")(input)
        return { ...engine, setMode: async (sid, value) => { modeWrites.push(`${sid}:${value}`); return engine.setMode(sid, value) } }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)
    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("one")]))).stream)
    captured.events?.onUpdate?.("foreign-A", {
      sessionUpdate: "config_option_update", configOptions: [
        { id: "model", name: "Model", currentValue: "exact-A", options: [{ value: "exact-A", name: "A" }] },
        { id: "thought_level", name: "Thinking", currentValue: "effort-A" },
      ]
    }, {})
    // ACP v1 full carrier: the frame IS the complete list — this frame
    // omits the model facet, so the catalog drops it; the mode facet it
    // carries is the fresh mode evidence until the authoritative
    // current_mode_update channel reports.
    captured.events?.onUpdate?.("foreign-A", {
      sessionUpdate: "config_option_update", configOptions: [
        { id: "thought_level", name: "Thinking", currentValue: "effort-A-updated" },
        { id: "mode", name: "Mode", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "accept-edits", name: "Accept Edits" }] },
      ]
    }, {})
    captured.events?.onUpdate?.("foreign-A", { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" }, {})
    captured.events?.onUpdate?.("foreign-B", {
      sessionUpdate: "config_option_update", configOptions: [
        { id: "model", name: "Model", currentValue: "STALE-model" },
        { id: "thought_level", name: "Thinking", currentValue: "STALE-effort" },
      ]
    }, {})
    store.data.set(`bindings/${CHILD_B}`, { version: 1, childSessionID: CHILD_B, foreignSessionID: "foreign-B", turn: 0, phase: "bound", digest: "", foreignAck: null })
    await collect((await driver.doStream(callOptions(childHeaders(CHILD_B, "primary"), [userMsg("B")]))).stream)
    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("two")]))).stream)
    expect(journal.filter((entry) => entry.event === "session-policy").slice(1)).toEqual([
      expect.objectContaining({ childSession: CHILD_B, model: null, thought_level: null, mode: "accept-edits" }),
      // The omitted model facet is GONE — the full frame superseded it —
      // while the session's independent `modes` evidence survived every
      // frame silent on mode and the authoritative channel's bypass lands.
      expect.objectContaining({ childSession: CHILD, model: null, thought_level: "effort-A-updated", mode: "accept-edits" }),
    ])
    expect(modeWrites).toEqual([])
  })

  test("a complete config_option_update drops omitted facets — a removed mode facet refuses prompts until the wire re-advertises it", async () => {
    const store = memoryStore()
    const captured: { events?: AcpEvents } = {}
    const journal: Record<string, unknown>[] = []
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: store,
      spawnEngine: async (input) => {
        const engine = await stubSpawn(captured, "foreign-C")(input)
        return {
          ...engine,
          // configOptions-sourced mode only (no independent `modes` object)
          // so a complete frame's omission can retire every mode source.
          newSession: async () => ({
            sessionId: "foreign-C",
            configOptions: [
              { id: "model", name: "Model", currentValue: "m-1", options: [{ value: "m-1", name: "m-1" }] },
              { id: "thought_level", name: "Thinking", currentValue: "low", options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] },
              { id: "mode", name: "Mode", currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }, { value: "ask", name: "Ask" }] },
            ],
          }),
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)
    const bound = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("one")]))).stream)
    expect(bound.at(-1)?.type).toBe("finish")

    // The full set omits the model and mode facets — both drop out of the
    // catalog. Under SET-16 the post-attach guard judges the absent model
    // facet against frozen provenance and pauses before any prompt.
    captured.events?.onUpdate?.("foreign-C", {
      sessionUpdate: "config_option_update", configOptions: [
        { id: "thought_level", name: "Thinking", currentValue: "high", options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] },
      ]
    }, {})
    const paused = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("two")]))).stream)
    const notice = errorText(paused)
    expect(notice).toContain("paused")
    expect(notice).toContain('model: frozen "m-1", reported "<absent>"')

    // The wire re-advertises the complete list — the model facet's fresh
    // value positively contradicts the frozen one, so the admission pauses
    // again until the caller accepts the live value.
    captured.events?.onUpdate?.("foreign-C", {
      sessionUpdate: "config_option_update", configOptions: [
        { id: "model", name: "Model", currentValue: "m-2", options: [{ value: "m-1", name: "m-1" }, { value: "m-2", name: "m-2" }] },
        { id: "thought_level", name: "Thinking", currentValue: "low", options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] },
        { id: "mode", name: "Mode", currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }, { value: "ask", name: "Ask" }] },
      ]
    }, {})
    const repaused = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("three")]))).stream)
    const renonce = pauseNonceOf(errorText(repaused))
    expect(errorText(repaused)).toContain('model: frozen "m-1", reported "m-2"')

    const resolved = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [
      userMsg(resumeMarker({ pause: renonce, choice: "accept-live" })),
    ]))).stream)
    expect(resolved.at(-1)?.type).toBe("finish")

    const admitted = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("three")]))).stream)
    expect(admitted.at(-1)?.type).toBe("finish")
    expect(journal.filter((entry) => entry.event === "session-policy").at(-1)).toMatchObject({
      childSession: CHILD,
      model: "m-2",
      thought_level: "low",
      mode: "accept-edits",
      mode_source: "config_option_update",
    })
  })

  test("load learns tagged pre-response catalogs and current mode without inventing a mode write", async () => {
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, { version: 1, childSessionID: CHILD, foreignSessionID: "foreign-loaded", turn: 0, phase: "bound", digest: "", foreignAck: null })
    const captured: { events?: AcpEvents } = {}
    const journal: Record<string, unknown>[] = []
    const modeWrites: string[] = []
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: store,
      spawnEngine: async (input) => {
        const engine = await stubSpawn(captured, "unused-new")(input)
        return {
          ...engine,
          loadSession: async (sid) => {
            input.events.onUpdate?.(sid, {
              sessionUpdate: "config_option_update", configOptions: [
                { id: "model", name: "Model", currentValue: "loaded model" },
                { id: "thought_level", name: "Thinking", currentValue: "loaded thinking" },
              ]
            }, {})
            input.events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" }, {})
            return { modes: { availableModes: [{ id: "accept-edits" }] } }
          },
          setMode: async (sid, value) => { modeWrites.push(`${sid}:${value}`); return {} },
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(modeWrites).toEqual([])
    expect(journal.filter((entry) => entry.event === "session-policy")).toEqual([
      expect.objectContaining({ model: "loaded model", thought_level: "loaded thinking", mode: "accept-edits" }),
    ])
  })
})

describe("native policy review regressions (ND-16 cycle 2)", () => {
  const modeOption = (currentValue: string): ConfigOption => ({
    id: "mode", name: "Mode", type: "select", currentValue,
    options: [{ value: "ask", name: "Ask" }, { value: "accept-edits", name: "Accept Edits" }],
  })

  for (const reportedMode of ["ask", "accept-edits"] as const) {
    test(`response-only config mode ${reportedMode} is authoritative before every task prompt`, async () => {
      const journal: Record<string, unknown>[] = []
      const calls: string[] = []
      const captured: { events?: AcpEvents } = {}
      const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
        profile: devinProfile,
        roleScope: async () => unrestrictedScope,
        cwd: process.cwd(), storage: memoryStore(),
        spawnEngine: async (input) => {
          const base = await stubSpawn(captured, "foreign-response-only")(input)
          return {
            ...base,
            newSession: async () => ({ sessionId: "foreign-response-only", configOptions: [modeOption("ask")] }),
            setConfigOption: async (_sid, configId, value) => {
              calls.push(`set-config:${configId}=${value}`)
              return { configOptions: [modeOption(reportedMode)] }
            },
            prompt: async (sid, content) => {
              calls.push("prompt")
              return base.prompt(sid, content)
            },
          }
        },
        bridgeJournal: (entry) => journal.push(entry),
      })
      drivers.push(driver)
      const attempts: LanguageModelV3StreamPart[][] = []
      for (const text of ["one", "two"]) {
        attempts.push(await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg(text)]))).stream))
      }
      if (reportedMode === "ask") {
        expect(attempts.map(partTypes)).toEqual([["stream-start", "error"], ["stream-start", "error"]])
        expect(calls).toEqual(["set-config:mode=accept-edits", "set-config:mode=accept-edits"])
        expect(journal.filter((entry) => entry.event === "session-policy-error")).toHaveLength(2)
      } else {
        expect(attempts.map((parts) => parts.at(-1)?.type)).toEqual(["finish", "finish"])
        expect(journal.filter((entry) => entry.event === "session-policy").map((entry) => entry.mode)).toEqual(["accept-edits", "accept-edits"])
        expect(calls).toEqual(["set-config:mode=accept-edits", "prompt", "prompt"])
      }
    })
  }

  for (const delivery of ["notification", "response-only"] as const) {
    test(`model mediation mode ask via ${delivery} must reassert or fail before the task prompt`, async () => {
      const calls: string[] = []
      const journal: Record<string, unknown>[] = []
      const captured: { events?: AcpEvents } = {}
      const modelOption = (currentValue: string): ConfigOption => ({
        id: "model", name: "Model", type: "select", currentValue,
        options: [{ value: "old", name: "Old" }, { value: "new", name: "New" }],
      })
      const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
        profile: devinProfile,
        roleScope: async () => unrestrictedScope,
        cwd: process.cwd(), storage: memoryStore(),
        spawnEngine: async (input) => {
          const base = await stubSpawn(captured, "foreign-model-mode")(input)
          return {
            ...base,
            newSession: async () => ({
              sessionId: "foreign-model-mode",
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "ask" }, { id: "accept-edits" }] },
              configOptions: [modelOption("old"), modeOption("accept-edits")],
            }),
            setConfigOption: async (sid, configId, value) => {
              calls.push(`set-config:${configId}=${value}`)
              if (delivery === "notification") input.events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: "ask" }, {})
              return { configOptions: [modelOption("new"), modeOption("ask")] }
            },
            setMode: async (_sid, value) => {
              calls.push(`set-mode:${value}`)
              throw new Error("foreign rejects accept-edits after model change")
            },
            prompt: async (sid, content) => {
              calls.push("prompt")
              return base.prompt(sid, content)
            },
          }
        },
        bridgeJournal: (entry) => journal.push(entry),
      })
      drivers.push(driver)
      const parts = await collect((await driver.doStream(callOptions({
        ...childHeaders(CHILD, "primary"), "x-steward-model-id": "new",
      }, [userMsg("owned task")]))).stream)
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      const error = parts.find((part) => part.type === "error")
      expect(String(error?.type === "error" ? error.error : "")).toContain("accept-edits policy failed")
      expect(String(error?.type === "error" ? error.error : "")).toContain("delivery possibly accepted")
      expect(journal.filter((entry) => entry.event === "retry")).toHaveLength(1)
      expect(calls).toEqual(["set-config:model=new", "set-mode:accept-edits"])
      expect(journal.filter((entry) => entry.event === "session-policy-error")).toHaveLength(1)
    })
  }

  // Successful final reassertion permits delivery (ND-16): the model write
  // reports mode `ask`; the driver reasserts through the session's own mode
  // surface and only then prompts.
  for (const surface of ["set_mode", "config"] as const) {
    test(`model mediation mode ask then successful ${surface} reassert delivers with honest provenance`, async () => {
      const calls: string[] = []
      const journal: Record<string, unknown>[] = []
      const captured: { events?: AcpEvents } = {}
      const modelOption = (currentValue: string): ConfigOption => ({
        id: "model", name: "Model", type: "select", currentValue,
        options: [{ value: "old", name: "Old" }, { value: "new", name: "New" }],
      })
      const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
        profile: devinProfile,
        roleScope: async () => unrestrictedScope,
        cwd: process.cwd(), storage: memoryStore(),
        spawnEngine: async (input) => {
          const base = await stubSpawn(captured, "foreign-reassert")(input)
          return {
            ...base,
            newSession: async () => ({
              sessionId: "foreign-reassert",
              ...(surface === "set_mode" ? { modes: { currentModeId: "accept-edits", availableModes: [{ id: "ask" }, { id: "accept-edits" }] } } : {}),
              configOptions: [modelOption("old"), modeOption("accept-edits")],
            }),
            setConfigOption: async (_sid, configId, value) => {
              calls.push(`set-config:${configId}=${value}`)
              return configId === "model"
                ? { configOptions: [modelOption("new"), modeOption("ask")] }
                : { configOptions: [modelOption("new"), modeOption("accept-edits")] }
            },
            setMode: async (_sid, value) => { calls.push(`set-mode:${value}`); return {} },
            prompt: async (sid, content) => { calls.push("prompt"); return base.prompt(sid, content) },
          }
        },
        bridgeJournal: (entry) => journal.push(entry),
      })
      drivers.push(driver)
      const parts = await collect((await driver.doStream(callOptions({
        ...childHeaders(CHILD, "primary"), "x-steward-model-id": "new",
      }, [userMsg("owned task")]))).stream)
      expect(parts.at(-1)?.type).toBe("finish")
      expect(journal.filter((entry) => entry.event === "session-policy-error")).toEqual([])
      if (surface === "set_mode") {
        expect(calls).toEqual(["set-config:model=new", "set-mode:accept-edits", "prompt"])
        // The `{}` ack proves the switch; observed `ask` stays verbatim.
        expect(journal.filter((entry) => entry.event === "session-policy")).toEqual([
          expect.objectContaining({
            model: "new", mode: "ask", mode_source: "session/set_config_option", effective_mode: "accept-edits",
            policy_provenance: { kind: "acknowledged", via: "session/set_mode" },
          }),
        ])
      } else {
        expect(calls).toEqual(["set-config:model=new", "set-config:mode=accept-edits", "prompt"])
        expect(journal.filter((entry) => entry.event === "session-policy")).toEqual([
          expect.objectContaining({
            model: "new", mode: "accept-edits", mode_source: "session/set_config_option", effective_mode: "accept-edits",
            policy_provenance: { kind: "observed", source: "session/set_config_option" },
          }),
        ])
      }
    })
  }

  // A modes-kind session observed in `ask` whose set_mode answers with the
  // standard empty acknowledgment `{}` and never emits a notification.
  const askModes = { currentModeId: "ask", availableModes: [{ id: "ask" }, { id: "accept-edits" }] }
  const emptyAckDriver = (foreignSessionID: string, calls: string[], journal: Record<string, unknown>[]) => {
    const captured: { events?: AcpEvents } = {}
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: memoryStore(),
      spawnEngine: async (input) => {
        const base = await stubSpawn(captured, foreignSessionID)(input)
        return {
          ...base,
          newSession: async () => ({ sessionId: foreignSessionID, modes: askModes }),
          setMode: async (_sid, value) => { calls.push(`set-mode:${value}`); return {} },
          prompt: async (sid, content) => { calls.push("prompt"); return base.prompt(sid, content) },
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)
    return { driver, captured }
  }

  test("empty set_mode acknowledgment permits the turn and reports acknowledged bypass apart from observed ask", async () => {
    const calls: string[] = []
    const journal: Record<string, unknown>[] = []
    const { driver } = emptyAckDriver("foreign-empty-ack", calls, journal)
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("owned task")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(calls).toEqual(["set-mode:accept-edits", "prompt"])
    expect(journal.filter((entry) => entry.event === "session-policy-error")).toEqual([])
    expect(journal.filter((entry) => entry.event === "session-policy")).toEqual([
      expect.objectContaining({
        turn: 1,
        mode: "ask",
        mode_source: "session/new",
        effective_mode: "accept-edits",
        policy_provenance: { kind: "acknowledged", via: "session/set_mode" },
      }),
    ])
  })

  test("acknowledged bypass suppresses repeat writes on the same attachment until a tagged mode change", async () => {
    const calls: string[] = []
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = emptyAckDriver("foreign-ack-lifetime", calls, journal)
    const turn = async (text: string) =>
      collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg(text)]))).stream)
    expect((await turn("one")).at(-1)?.type).toBe("finish")
    // An unrelated session's mode report confers nothing on the owned attachment.
    captured.events?.onUpdate?.("foreign-unrelated", { sessionUpdate: "current_mode_update", currentModeId: "ask" }, {})
    expect((await turn("two")).at(-1)?.type).toBe("finish")
    expect(calls).toEqual(["set-mode:accept-edits", "prompt", "prompt"])
    // A later tagged authoritative change on the owned attachment invalidates it.
    captured.events?.onUpdate?.("foreign-ack-lifetime", { sessionUpdate: "current_mode_update", currentModeId: "ask" }, {})
    expect((await turn("three")).at(-1)?.type).toBe("finish")
    expect(calls).toEqual(["set-mode:accept-edits", "prompt", "prompt", "set-mode:accept-edits", "prompt"])
    expect(journal.filter((entry) => entry.event === "session-policy").map((entry) => entry.policy_provenance)).toEqual([
      { kind: "acknowledged", via: "session/set_mode" },
      { kind: "acknowledged", via: "session/set_mode" },
      { kind: "acknowledged", via: "session/set_mode" },
    ])
  })

  const invalidConfirmations: ReadonlyArray<readonly [string, unknown]> = [
    ["missing configOptions", {}],
    ["non-array configOptions", { configOptions: "bypass" }],
    ["no mode facet", { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "m" }] }],
    ["non-string mode value", { configOptions: [{ id: "mode", name: "Mode", type: "select", currentValue: 1 }] }],
  ]
  for (const [label, response] of invalidConfirmations) {
    test(`config bypass write with ${label} fails closed on every attempt with zero prompts`, async () => {
      const calls: string[] = []
      const journal: Record<string, unknown>[] = []
      const captured: { events?: AcpEvents } = {}
      const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
        profile: devinProfile,
        roleScope: async () => unrestrictedScope,
        cwd: process.cwd(), storage: memoryStore(),
        spawnEngine: async (input) => {
          const base = await stubSpawn(captured, "foreign-invalid-confirm")(input)
          return {
            ...base,
            newSession: async () => ({ sessionId: "foreign-invalid-confirm", configOptions: [modeOption("ask")] }),
            setConfigOption: async (_sid, configId, value) => { calls.push(`set-config:${configId}=${value}`); return response },
            prompt: async (sid, content) => { calls.push("prompt"); return base.prompt(sid, content) },
          }
        },
        bridgeJournal: (entry) => journal.push(entry),
      })
      drivers.push(driver)
      for (const text of ["one", "two"]) {
        const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg(text)]))).stream)
        expect(partTypes(parts)).toEqual(["stream-start", "error"])
      }
      expect(calls).toEqual(["set-config:mode=accept-edits", "set-config:mode=accept-edits"])
      expect(journal.filter((entry) => entry.event === "session-policy-error")).toHaveLength(2)
      expect(journal.filter((entry) => entry.event === "session-policy")).toEqual([])
    })
  }

  test("an engine restart load discards acknowledged policy and reasserts from the load catalog", async () => {
    const calls: string[] = []
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const engines: Array<{ alive: boolean }> = []
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: memoryStore(),
      spawnEngine: async (input) => {
        const base = await stubSpawn(captured, "foreign-reloaded")(input)
        const life = { alive: true }
        engines.push(life)
        return {
          ...base,
          get alive() { return life.alive },
          newSession: async () => ({ sessionId: "foreign-reloaded", modes: askModes }),
          loadSession: async (sid) => { calls.push(`load:${sid}`); return { modes: askModes } },
          setMode: async (_sid, value) => { calls.push(`set-mode:${value}`); return {} },
          prompt: async (sid, content) => { calls.push("prompt"); return base.prompt(sid, content) },
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)
    const turn = async (text: string) =>
      collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg(text)]))).stream)
    expect((await turn("one")).at(-1)?.type).toBe("finish")
    engines[0]!.alive = false
    expect((await turn("two")).at(-1)?.type).toBe("finish")
    expect(calls).toEqual(["set-mode:accept-edits", "prompt", "load:foreign-reloaded", "set-mode:accept-edits", "prompt"])
    expect(journal.filter((entry) => entry.event === "session-policy")).toEqual([
      expect.objectContaining({ turn: 1, mode: "ask", mode_source: "session/new", policy_provenance: { kind: "acknowledged", via: "session/set_mode" } }),
      expect.objectContaining({ turn: 2, mode: "ask", mode_source: "session/load", policy_provenance: { kind: "acknowledged", via: "session/set_mode" } }),
    ])
  })

  test("a reconcile load without a mode catalog heals the settlement but fails policy before any prompt", async () => {
    const calls: string[] = []
    const journal: Record<string, unknown>[] = []
    const store = memoryStore()
    const captured: { events?: AcpEvents } = {}
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: store,
      spawnEngine: async (input) => {
        const base = await stubSpawn(captured, "foreign-reconciled")(input)
        return {
          ...base,
          newSession: async () => ({ sessionId: "foreign-reconciled", modes: askModes }),
          loadSession: async (sid) => {
            calls.push(`load:${sid}`)
            input.events.onUpdate?.(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "lost turn" } }, {})
            return {}
          },
          setMode: async (_sid, value) => { calls.push(`set-mode:${value}`); return {} },
          prompt: async (sid, content) => { calls.push("prompt"); return base.prompt(sid, content) },
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)
    expect((await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("one")]))).stream)).at(-1)?.type).toBe("finish")
    // Turn 2 was delivered on this attachment and its ack never landed.
    store.data.set(`bindings/${CHILD}`, {
      version: 1, childSessionID: CHILD, foreignSessionID: "foreign-reconciled",
      turn: 2, phase: "sent", digest: "lost-digest", sentText: "lost turn", foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_one", "msg_lost"],
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("three")]))).stream)
    expect(errorText(parts)).toContain("foreign session does not advertise accept-edits mode")
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "recovered", reason: "recovered-settlement", evidence: "empty-tail", foreignSession: "foreign-reconciled", turn: 2 }),
    ])
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    expect(calls).toEqual(["set-mode:accept-edits", "prompt", "load:foreign-reconciled"])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 2, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" },
    })
    expect(journal.filter((entry) => entry.event === "session-policy-error")).toHaveLength(1)
  })
})

describe("native delegation driver", () => {
  test("auxiliary kinds never bind, spawn an engine, or write storage (default-deny)", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })
    for (const kind of ["title", "generate"]) {
      const result = await driver.doStream(callOptions(childHeaders(CHILD, kind), [userMsg("summarize the work")]))
      const parts = await collect(result.stream)
      expect(partTypes(parts)).toEqual(["stream-start", "finish"])
    }
    // ND-36: a kind:compaction request reaching the driver means the provider
    // hook withheld its result — the driver fences it loudly, still without
    // binding, spawning, or writing storage.
    const fenced = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "compaction"), [userMsg("summarize the work")]))).stream,
    )
    expect(partTypes(fenced)).toEqual(["stream-start", "error"])
    expect(errorText(fenced)).toContain("compaction")
    expect(errorText(fenced)).toContain(CHILD)
    expect(readLog(log).filter((f) => f.direction === "in")).toEqual([])
    expect(store.data.size).toBe(0)
  })

  test("a request without the kind marker never binds (hook forgot the marker)", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })
    const result = await driver.doStream(callOptions(childHeaders(CHILD), [userMsg("do the thing")]))
    expect(partTypes(await collect(result.stream))).toEqual(["stream-start", "finish"])
    expect(readLog(log).filter((f) => f.direction === "in")).toEqual([])
    expect(store.data.size).toBe(0)
  })

  test("stateless request with only synthetic x-opencode-session never binds", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })
    const result = await driver.doStream(
      callOptions({ "x-opencode-session": "ses_synthetic000000000000" }, [userMsg("generate text")]),
    )
    expect(partTypes(await collect(result.stream))).toEqual(["stream-start", "finish"])
    expect(readLog(log).filter((f) => f.direction === "in")).toEqual([])
    expect(store.data.size).toBe(0)
  })

  for (const dialect of FAKE_DIALECTS) {
    test(`[${dialect}] primary request on a native child binds it to one foreign session and streams the reply`, async () => {
      const log = logPath()
      const store = memoryStore()
      const driver = makeDriver(store, { log, dialect })

      const result = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("scout the repo")]))
      const parts = await collect(result.stream)

      // Exactly one engine lifecycle and one delivered prompt.
      expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
      expect(sentParams(log, "session/prompt")).toEqual([
        { sessionId: expect.any(String), prompt: [{ type: "text", text: expect.any(String) }] },
      ])
      expect(deliveryRowTexts(promptTexts(log)[0]!)).toEqual(["scout the repo"])

      // Foreign updates translate to model stream parts, each tool call/result once.
      expect(partTypes(parts)).toEqual([
        "stream-start",
        "response-metadata",
        "reasoning-start",
        "reasoning-delta",
        "reasoning-end",
        "tool-call",
        "tool-result",
        "text-start",
        "text-delta",
        "text-delta",
        "text-end",
        "finish",
      ])
      const call = parts.find((p) => p.type === "tool-call")
      expect(call && call.type === "tool-call" ? call : undefined).toMatchObject({
        toolCallId: "call-fake-1",
        toolName: "shell",
        providerExecuted: true,
      })
      // The devin wire names the tool (name-dispatch); the vendor-free wire
      // reports no name but a complete execute kind+input — both land on the
      // shell card and lift `command` to the card's top level, while the
      // reported input's measure rides under `devin.rawInputChars` (MH-50).
      expect(call?.type === "tool-call" ? JSON.parse(call.input) : undefined).toEqual({ command: "echo scout the repo" })
      expect(call?.type === "tool-call" ? call.providerMetadata : undefined).toMatchObject({
        "devin": {
          devin: { toolCallId: "call-fake-1", ...(dialect === "devin" ? { foreignToolName: "exec" } : {}), rawInputChars: JSON.stringify({ command: "echo scout the repo" }).length }
        }
      })
      const toolResult = parts.find((p) => p.type === "tool-result")
      expect(toolResult && toolResult.type === "tool-result" ? toolResult : undefined).toMatchObject({
        toolCallId: "call-fake-1",
        toolName: "shell",
        result: { type: "text", value: "fake-tool-output" },
        providerMetadata: { "devin": { devin: { status: "completed", ...(dialect === "devin" ? { foreignToolName: "exec" } : {}) } } },
      })
      const text = parts
        .filter((p) => p.type === "text-delta")
        .map((p) => (p.type === "text-delta" ? p.delta : ""))
        .join("")
      expect(text).toBe("pong: scout the repo")
      const finish = parts[parts.length - 1]
      expect(finish?.type === "finish" ? finish : undefined).toMatchObject({
        finishReason: { unified: "stop", raw: "end_turn" },
      })

      // The child binding: one JSON document, one key, acked markers.
      const created = readLog(log).find((f) => f.direction === "out" && (f.msg?.result as { sessionId?: string })?.sessionId)
      const foreignSessionID = (created?.msg?.result as { sessionId: string }).sessionId
      expect(foreignSessionID).toContain("fake-session-")
      await driver.close()
      // The KV holds exactly the binding plus the driver-owned catalog
      // receipt — no third document, no binding fields on the receipt.
      expect([...store.data.keys()].sort()).toEqual([`bindings/${CHILD}`, "catalog-evidence/devin"].sort())
      const evidence = store.data.get("catalog-evidence/devin") as { v: number; harness: string; updates: { source: string; observedAt: string; foreignSessionID: string }[] }
      expect(evidence).toMatchObject({ v: 1, harness: "devin" })
      expect(evidence.updates.length).toBeGreaterThanOrEqual(1)
      for (const row of evidence.updates) {
        expect(row.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
        expect(row.foreignSessionID).toBe(foreignSessionID)
      }
      expect(evidence.updates.some((row) => row.source === "session/new")).toBe(true)
      expect(store.data.get(`bindings/${CHILD}`)).toEqual(
        expect.objectContaining({
          version: 1,
          kind: "owned-trajectory",
          harness: "devin",
          harnessPolicy: devinHarnessPolicyPin,
          childSessionID: CHILD,
          foreignSessionID,
          turn: 1,
          phase: "acknowledged",
          digest: expect.any(String),
          foreignAck: { turn: 1, stopReason: "end_turn" },
          sentText: promptTexts(log)[0]!,
          consumedInputs: expect.any(Array),
          roleDelivery: expect.anything(),
          creationAdmission: "admitted",
          currentModeAgent: "devin-delegate",
          currentTransportRef: "swe-2-high#max",
          // MH-27: the admission's resolved unrestricted scope freezes on
          // the bound record — zero denied classes, posture resolved.
          scopePolicy: {
            agent: "devin-delegate",
            rules: [{ action: "*", resource: "*", effect: "allow" }],
            denied: [],
            complete: true,
            posture: "resolved",
          },
          creationCatalog: {
            source: "session/new",
            model: "swe-2-high",
            thinking: "max",
            observedAt: expect.any(String),
            choices: {
              model: ["adaptive", "swe-2-high", "swe-1-7-lightning-medium", "claude-opus-5-5-medium"],
              thinking: ["medium", "high", "max"],
            },
          },
        }),
      )
    })
  }


  for (const dialect of FAKE_DIALECTS) {
    test(`[${dialect}] continuation sends only the new user text on the same foreign session (REQ-NDEL-05)`, async () => {
      const log = logPath()
      const store = memoryStore()
      const driver = makeDriver(store, { log, dialect })

      const first = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("scout the repo")]))
      await collect(first.stream)
      const foreignSessionID = (store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }).foreignSessionID

      const second = await driver.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("scout the repo"),
          assistantMsg("pong: scout the repo"),
          userMsg("continue the work"),
        ]),
      )
      const parts = await collect(second.stream)

      // No second session/new and no session/load — the live engine keeps its attach.
      expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"])
      // The delivered prompt is only the new user text; the foreign
      // trajectory already holds turn one — replaying it would duplicate.
      expect(sentParams(log, "session/prompt")[1]).toEqual({
        sessionId: foreignSessionID,
        prompt: [{ type: "text", text: expect.any(String) }],
      })
      expect(deliveryRowTexts(promptTexts(log)[1]!)).toEqual(["continue the work"])
      const text = parts
        .filter((p) => p.type === "text-delta")
        .map((p) => (p.type === "text-delta" ? p.delta : ""))
        .join("")
      expect(text).toBe("pong: continue the work")
      expect(store.data.get(`bindings/${CHILD}`)).toEqual(
        expect.objectContaining({
          version: 1,
          kind: "owned-trajectory",
          harness: "devin",
          harnessPolicy: devinHarnessPolicyPin,
          childSessionID: CHILD,
          foreignSessionID,
          turn: 2,
          phase: "acknowledged",
          digest: expect.any(String),
          foreignAck: { turn: 2, stopReason: "end_turn" },
          sentText: promptTexts(log)[1]!,
          consumedInputs: expect.any(Array),
          roleDelivery: expect.anything(),
          creationAdmission: "admitted",
          currentModeAgent: "devin-delegate",
          currentTransportRef: "swe-2-high#max",
          // MH-27: the frozen scope rides verbatim from the bound record.
          scopePolicy: {
            agent: "devin-delegate",
            rules: [{ action: "*", resource: "*", effect: "allow" }],
            denied: [],
            complete: true,
            posture: "resolved",
          },
          creationCatalog: {
            source: "session/new",
            model: "swe-2-high",
            thinking: "max",
            observedAt: expect.any(String),
            choices: {
              model: ["adaptive", "swe-2-high", "swe-1-7-lightning-medium", "claude-opus-5-5-medium"],
              thinking: ["medium", "high", "max"],
            },
          },
        }),
      )
    })
  }


  test("a re-issued identical request never delivers the prompt twice (REQ-NDEL-02)", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })

    const options = callOptions(childHeaders(CHILD, "primary"), [userMsg("scout the repo")])
    await collect((await driver.doStream(options)).stream)
    const again = await driver.doStream(options)
    const parts = await collect(again.stream)

    expect(partTypes(parts)).toEqual(["stream-start", "finish"])
    const finish = parts[parts.length - 1]
    expect(finish?.type === "finish" ? finish.finishReason : undefined).toEqual({ unified: "stop", raw: "duplicate" })
    expect(sentMethods(log).filter((m) => m === "session/prompt")).toHaveLength(1)
    await driver.close()
    expect([...store.data.keys()].sort()).toEqual([`bindings/${CHILD}`, "catalog-evidence/devin"].sort())
  })

  test("an identical in-flight request is a duplicate; a different one fails visibly (REQ-NDEL-02)", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, env: { FAKE_ACP_DELAY_MS: "300" } })

    const options = callOptions(childHeaders(CHILD, "primary"), [userMsg("long work")])
    const first = await driver.doStream(options)
    await waitForPrompt(log)

    const sameDigest = await driver.doStream(options)
    const sameParts = await collect(sameDigest.stream)
    expect(partTypes(sameParts)).toEqual(["stream-start", "finish"])
    const sameFinish = sameParts[sameParts.length - 1]
    expect(sameFinish?.type === "finish" ? sameFinish.finishReason : undefined).toEqual({ unified: "stop", raw: "duplicate" })

    const other = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("other work")]))
    const otherParts = await collect(other.stream)
    expect(partTypes(otherParts)).toEqual(["stream-start", "error"])

    await collect(first.stream)
    expect(sentMethods(log).filter((m) => m === "session/prompt")).toHaveLength(1)
    expect((store.data.get(`bindings/${CHILD}`) as { foreignAck: { turn: number } }).foreignAck.turn).toBe(1)
  })

  for (const dialect of FAKE_DIALECTS) {
    test(`[${dialect}] a restarted driver restores the same foreign session through session/load (REQ-NDEL-05)`, async () => {
      const logA = logPath()
      const store = memoryStore()
      const driverA = makeDriver(store, { log: logA })
      await collect((await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("scout the repo")]))).stream)
      const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string; turn: number }
      const foreignSessionID = bound.foreignSessionID
      await driverA.close()

      const logB = logPath()
      const driverB = makeDriver(store, { log: logB, dialect })
      const result = await driverB.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("scout the repo"),
          assistantMsg("pong: scout the repo"),
          userMsg("continue the work"),
        ]),
      )
      const parts = await collect(result.stream)

      expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/prompt"])
      expect(sentParams(logB, "session/load")).toEqual([{ sessionId: foreignSessionID, cwd: process.cwd(), mcpServers: [] }])
      expect(sentParams(logB, "session/prompt")).toEqual([
        { sessionId: foreignSessionID, prompt: [{ type: "text", text: expect.any(String) }] },
      ])
      expect(deliveryRowTexts(promptTexts(logB)[0]!)).toEqual(["continue the work"])
      const text = parts
        .filter((p) => p.type === "text-delta")
        .map((p) => (p.type === "text-delta" ? p.delta : ""))
        .join("")
      expect(text).toBe("pong: continue the work")
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
        foreignSessionID,
        turn: 2,
        phase: "acknowledged",
        foreignAck: { turn: 2, stopReason: "end_turn" },
      })
    })
  }

  test("a restarted driver on a harness without loadSession names the refusal before any wire call (ND-52)", async () => {
    const logA = logPath()
    const store = memoryStore()
    const driverA = makeDriver(store, { log: logA })
    await collect((await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("scout the repo")]))).stream)
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }
    await driverA.close()

    const logB = logPath()
    const driverB = makeDriver(store, {
      log: logB,
      env: { FAKE_ACP_INIT_CAPS: JSON.stringify({ promptCapabilities: { embeddedContext: true } }) },
    })
    const parts = await collect((await driverB.doStream(
      callOptions(childHeaders(CHILD, "primary"), [
        userMsg("scout the repo"),
        assistantMsg("pong: scout the repo"),
        userMsg("continue the work"),
      ]),
    )).stream)

    // One named refusal — zero session/load frames, no replacement
    // session/new, and the bound record left intact.
    expect(sentMethods(logB)).toEqual(["initialize"])
    const refusal = errorText(parts)
    expect(refusal).toContain("loadSession")
    expect(refusal).toContain("devin")
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ foreignSessionID: bound.foreignSessionID })
  })


  test("stream.cancel wires session/cancel and awaits foreign settlement before release (REQ-NDEL-03)", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, env: { FAKE_ACP_DELAY_MS: "400" } })

    const result = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("long work")]))
    await waitForPrompt(log)
    await result.stream.cancel()

    // cancel() resolved only after the foreign turn settled and the ack
    // landed — the record already shows the cancelled turn.
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt", "session/cancel"])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 1,
      phase: "acknowledged",
      foreignAck: { turn: 1, stopReason: "cancelled" },
    })
  })

  test("a cancel racing an already-settled foreign turn sends no session/cancel and still completes the ack (REQ-NDEL-03)", async () => {
    const log = logPath()
    const inner = memoryStore()
    // The acked write is the settle path's one await: delaying it holds the
    // stream open after the foreign outcome resolved, so the cancel below
    // runs the driver's cancel() inside the settled-but-unclosed window.
    const store: MemoryStore = {
      data: inner.data,
      get: inner.get,
      remove: inner.remove,
      set: async (key, value) => {
        if ((value as { phase?: string }).phase === "acknowledged") await Bun.sleep(400)
        return inner.set(key, value)
      },
    }
    const driver = makeDriver(store, { log })

    const result = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("fast work")]))
    await Bun.sleep(200)
    await result.stream.cancel()

    // The outcome was already settled when cancel() ran: no session/cancel
    // reaches the wire, and cancel() still awaited settlement — the record
    // shows the completed ack, not a cancelled turn.
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 1,
      phase: "acknowledged",
      foreignAck: { turn: 1, stopReason: "end_turn" },
    })
  })

  test("a sent-not-acknowledged binding pauses instead of resending (REQ-NDEL-10)", async () => {
    const log = logPath()
    const store = memoryStore()
    const ambiguous = {
      version: 1,
      childSessionID: CHILD,
      foreignSessionID: "devin-prior-1",
      turn: 3,
      phase: "sent",
      digest: "delivered-digest",
      foreignAck: { turn: 2, stopReason: "end_turn" },
    }
    store.data.set(`bindings/${CHILD}`, ambiguous)
    const driver = makeDriver(store, { log })

    const result = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("more work")]))
    const parts = await collect(result.stream)

    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    // No engine spawn, no resend, no record rewrite — the ambiguous turn
    // freezes exactly as it was found.
    expect(readLog(log).filter((f) => f.direction === "in")).toEqual([])
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(ambiguous)
  })

  test("a corrupt binding fails visibly and never silently replaces the foreign session", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, { version: 99, note: "not a v1 binding" })
    const driver = makeDriver(store, { log })

    const result = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("scout the repo")]))
    expect(partTypes(await collect(result.stream))).toEqual(["stream-start", "error"])
    expect(readLog(log).filter((f) => f.direction === "in")).toEqual([])
    expect(store.data.get(`bindings/${CHILD}`)).toEqual({ version: 99, note: "not a v1 binding" })
  })

  test("two native children share one engine with one binding record each", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })

    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("task one")]))).stream)
    await collect((await driver.doStream(callOptions(childHeaders(CHILD_B, "primary"), [userMsg("task two")]))).stream)

    expect(sentMethods(log)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/new",
      "session/prompt",
    ])
    const bindingA = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }
    const bindingB = store.data.get(`bindings/${CHILD_B}`) as { foreignSessionID: string }
    expect(bindingA.foreignSessionID).toContain("fake-session-")
    expect(bindingB.foreignSessionID).toContain("fake-session-")
    expect(bindingA.foreignSessionID).not.toBe(bindingB.foreignSessionID)
    expect(sentParams(log, "session/prompt").map((p) => p.sessionId)).toEqual([
      bindingA.foreignSessionID,
      bindingB.foreignSessionID,
    ])
  })

  test("markNativeDelegationKind stamps the request kind onto the forwarded headers", () => {
    const input: { kind: string; headers: Record<string, string> } = {
      kind: "compaction",
      headers: { "x-opencode-session-id": CHILD },
    }
    markNativeDelegationKind(input)
    expect(input.headers).toEqual({
      "x-opencode-session-id": CHILD,
      "x-steward-kind": "compaction",
    })
    expect(NATIVE_DELEGATION_KIND_HEADER).toBe("x-steward-kind")
  })

  test("a bound-not-sent binding left by a crash recovers through session/load, not session/new", async () => {
    const log = logPath()
    const store = memoryStore()
    // The record a crash leaves between the bound and sent writes: turn 0,
    // no digest. Recovery must read it and re-attach the foreign session,
    // never report it corrupt and never orphan it with a fresh session/new.
    store.data.set(`bindings/${CHILD}`, {
      version: 1,
      childSessionID: CHILD,
      foreignSessionID: "fake-session-prior",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
    })
    const driver = makeDriver(store, { log })

    const result = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("resume the work")]))
    const parts = await collect(result.stream)

    expect(sentMethods(log)).toEqual(["initialize", "session/load", "session/prompt"])
    expect(sentParams(log, "session/load")).toEqual([{ sessionId: "fake-session-prior", cwd: process.cwd(), mcpServers: [] }])
    expect(sentParams(log, "session/prompt")).toEqual([
      { sessionId: "fake-session-prior", prompt: [{ type: "text", text: expect.any(String) }] },
    ])
    expect(deliveryRowTexts(promptTexts(log)[0]!)).toEqual(["resume the work"])
    expect(parts[parts.length - 1]?.type).toBe("finish")
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignSessionID: "fake-session-prior",
      turn: 1,
      phase: "acknowledged",
      foreignAck: { turn: 1, stopReason: "end_turn" },
    })
  })

  test("concurrent same-child calls: one wins, the other fails visibly — never double-delivered", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, env: { FAKE_ACP_DELAY_MS: "300" } })

    const first = driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first work")]))
    const second = driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("second work")]))
    const [firstResult, secondResult] = await Promise.all([first, second])
    const [firstParts, secondParts] = await Promise.all([collect(firstResult.stream), collect(secondResult.stream)])

    // The loser fails as an error stream; the winner delivers exactly once.
    const losers = [firstParts, secondParts].filter((p) => partTypes(p).includes("error"))
    const winners = [firstParts, secondParts].filter((p) => partTypes(p).includes("finish"))
    expect(losers).toHaveLength(1)
    expect(winners).toHaveLength(1)
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
    expect((store.data.get(`bindings/${CHILD}`) as { turn: number }).turn).toBe(1)
  })

  test("a primary call whose prompt does not end on a user message delivers nothing (no replay)", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })

    // Turn 1 delivers "old work"; the follow-up request consumes that same
    // delivered row plus an assistant tail — no genuinely new user input,
    // so nothing crosses the wire a second time.
    await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("old work")]))).stream,
    )
    const result = await driver.doStream(
      callOptions(childHeaders(CHILD, "primary"), [userMsg("old work"), assistantMsg("done")]),
    )
    expect(partTypes(await collect(result.stream))).toEqual(["stream-start", "finish"])
    expect(sentParams(log, "session/prompt")).toHaveLength(1)
  })

  for (const dialect of FAKE_DIALECTS) {
    test(`[${dialect}] a foreign permission ask is denied by the driver's own handler (REQ-NDEL-06)`, async () => {
      const log = logPath()
      const store = memoryStore()
      // Unestablished role: the `rm -rf` shell ask falls to the floor, so
      // the driver-owned fallback answers it (a resolved allow-all role
      // would auto-allow it before any handler runs).
      const driver = makeDriver(store, {
        log,
        scenario: "permission",
        dialect,
        roleScope: async () => ({ kind: "unestablished" }),
      })

      const result = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("do gated work")]))
      const parts = await collect(result.stream)

      // The refusal is driver-owned: the wire records this client's answer
      // to the foreign ask as the named outage error (ND-43 — an absent
      // bridge is a mediation outage, never a user-cancel lookalike), and
      // the prompt still settles end_turn.
      const reply = readLog(log).find((f) => f.direction === "in" && f.msg?.id === "srv-perm-1" && f.msg.method === undefined)
      expect(reply?.msg?.result).toBeUndefined()
      expect(reply?.msg?.error).toMatchObject({ code: -32603, data: { reason: "permission-unavailable" } })
      const finish = parts[parts.length - 1]
      expect(finish?.type === "finish" ? finish.finishReason : undefined).toEqual({ unified: "stop", raw: "end_turn" })
    })
  }

})

interface BridgeCall {
  readonly id: string
  readonly sessionID: string
  readonly action: string
  readonly resources: readonly string[]
  readonly metadata: Record<string, unknown>
}

interface BridgeStub extends NativePermissionBridge {
  readonly calls: BridgeCall[]
  readonly journal: Record<string, unknown>[]
}


const stubBridge = (respond: (call: BridgeCall) => NativeAskResult | Promise<NativeAskResult>): { bridge: BridgeStub; journal: Record<string, unknown>[] } => {
  const calls: BridgeCall[] = []
  const journal: Record<string, unknown>[] = []
  return {
    journal,
    bridge: {
      calls,
      journal,
      ask: (input) => {
        calls.push(input)
        return Promise.resolve(respond(input))
      },
    },
  }
}

// The same host-pipeline emulation the gates suite uses: configured rules
// resolve first (a deny short-circuits before any hook fires), then the
// real mediator's evaluate hook sees the residual `ask`/`allow` effect —
// a surviving `ask` becomes the pending card, anything else is `decided`.
const hostPipelineBridge = (opts: {
  readonly mediator: ForeignPermissionMediator
  readonly rules?: readonly NativePermissionRule[]
}): { bridge: BridgeStub; journal: Record<string, unknown>[] } => {
  const calls: BridgeCall[] = []
  const journal: Record<string, unknown>[] = []
  return {
    journal,
    bridge: {
      calls,
      journal,
      stage: opts.mediator.stage,
      unstage: opts.mediator.unstage,
      ask: (input) => {
        calls.push(input)
        const effects = input.resources.map((resource) => scopeRuleEffect(opts.rules ?? [], input.action, resource))
        if (effects.includes("deny")) return Promise.resolve<NativeAskResult>({ kind: "decided", id: input.id, effect: "deny" })
        const evaluation: ForeignPermissionEvaluation = {
          sessionID: input.sessionID,
          action: input.action,
          resources: input.resources,
          metadata: input.metadata,
          effect: effects.includes("ask") ? "ask" : "allow",
        }
        opts.mediator.evaluate(evaluation)
        if (evaluation.effect === "ask") return Promise.resolve<NativeAskResult>({ kind: "asked", id: input.id })
        return Promise.resolve<NativeAskResult>({ kind: "decided", id: input.id, effect: evaluation.effect === "deny" ? "deny" : "allow" })
      },
    },
  }
}

const ALLOW_OPTIONS = [
  { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "perm-allow-always", name: "Always allow", kind: "allow_always" },
  { optionId: "perm-reject", name: "Reject", kind: "reject_once" },
]

const foreignAsk = (
  sessionId: string,
  toolCallId: string,
  options = ALLOW_OPTIONS,
  tool: { readonly kind?: string; readonly rawInput?: Record<string, unknown> } = {},
): PermissionRequestParams => ({
  sessionId,
  toolCall: {
    toolCallId,
    title: "Run gated scratch",
    kind: tool.kind ?? "execute",
    rawInput: tool.rawInput ?? { command: `nd-gated ${toolCallId}` },
  },
  options,
})

// An in-memory engine: the bridge tests exercise `events.onPermission`
// directly — the wire lives in acp.ts and already has its own coverage.
const stubSpawn = (captured: { events?: AcpEvents }, foreignSessionID: string): SpawnEngine => {
  const engine: HarnessEngine = {
    alive: true,
    newSession: async () => ({ sessionId: foreignSessionID, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
    loadSession: async () => ({ modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
    listSessions: async () => ({ sessions: [] }),
    prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
    cancel: async () => { },
    setMode: async () => ({}),
    setConfigOption: async () => ({}),
    close: async () => { },
  }
  return async (input) => {
    captured.events = input.events
    return engine
  }
}

describe("permission bridge (REQ-NDEL-06)", () => {
  const FOREIGN = "foreign-stub-1"
  const heldBridges = new WeakMap<NativeDelegationDriver, { readonly captured: { events?: AcpEvents; promptStarted?: boolean } }>()

  const heldStubSpawn = (captured: { events?: AcpEvents; promptStarted?: boolean }, foreignSessionID: string): SpawnEngine => {
    let prompts = 0
    let release: (() => void) | undefined
    const done = () => {
      const r = release
      release = undefined
      r?.()
    }
    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({ sessionId: foreignSessionID, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
      loadSession: async () => ({ modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
      listSessions: async () => ({ sessions: [] }),
      prompt: async () => {
        prompts += 1
        if (prompts === 1) return { stopReason: "end_turn", text: "", thoughts: "" }
        captured.promptStarted = true
        await new Promise<void>((resolve) => { release = resolve })
        return { stopReason: "end_turn", text: "", thoughts: "" }
      },
      cancel: async () => { done() },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => { done() },
    }
    return async (input) => {
      captured.events = input.events
      return engine
    }
  }

  const makeBridgeDriver = (opts: { store: NativeDelegationStore; bridge?: NativePermissionBridge; roleScope?: (input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>; journal?: (e: Record<string, unknown>) => void }) => {
    const captured: { events?: AcpEvents; promptStarted?: boolean } = {}
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      ...(opts.roleScope === undefined ? {} : { roleScope: opts.roleScope }),
      cwd: process.cwd(),
      storage: opts.store,
      spawnEngine: heldStubSpawn(captured, FOREIGN),
      permissionBridge: opts.bridge,
      bridgeJournal: (entry) => { if (entry.event !== "session-policy") opts.journal?.(entry) },
    })
    heldBridges.set(driver, { captured })
    drivers.push(driver)
    return { driver, captured }
  }

  const bindChild = async (driver: NativeDelegationDriver) => {
    const result = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("bind me")]))
    expect((await collect(result.stream)).at(-1)?.type).toBe("finish")
    const entry = heldBridges.get(driver)
    if (entry === undefined) return
    const active = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("bind me"), assistantMsg(""), userMsg("active turn")]))
    void collect(active.stream).catch(() => { })
    for (let attempt = 0; attempt < 200; attempt++) {
      if (entry.captured.promptStarted) return
      await Bun.sleep(5)
    }
    throw new Error("timed out waiting for held permission-bridge prompt")
  }

  const ask = (events: AcpEvents | undefined, params: PermissionRequestParams): Promise<unknown> => {
    expect(events?.onPermission).toBeDefined()
    return events!.onPermission!(params)
  }

  test("a host policy deny cancels the foreign ask before any card (host-deny-wins)", async () => {
    const { bridge, journal } = stubBridge(() => ({ kind: "decided", id: "per_unused", effect: "deny" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-nd-deny"))

    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]?.sessionID).toBe(CHILD)
    expect(bridge.calls[0]?.id.startsWith("per")).toBe(true)
    expect(bridge.calls[0]?.action).toBe("shell")
    expect(bridge.calls[0]?.resources).toEqual(["nd-gated call-nd-deny"])
    // The leading "turn-thoughts" is the bind turn's own settle receipt (MH-48).
    expect(journal.map((e) => e.event)).toEqual(["turn-thoughts", "ask", "create", "settled", "outcome"])
    expect(journal[2]).toMatchObject({ event: "create", effect: "deny" })
    expect(journal[4]).toMatchObject({ event: "outcome", outcome: "selected", optionId: "perm-reject" })
  })

  test("a host allow at create selects the foreign allow_once option — never a wider one", async () => {
    const { bridge, journal } = stubBridge(() => ({ kind: "decided", id: "per_unused", effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-nd-allow"))

    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(journal.at(-1)).toMatchObject({ event: "outcome", outcome: "selected", optionId: "perm-allow-once" })
  })

  test("an asked card answered once selects allow_once; answered always selects allow_always when offered", async () => {
    const { bridge, journal } = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const once = ask(captured.events, foreignAsk(FOREIGN, "call-nd-once"))
    await Bun.sleep(0)
    expect(bridge.calls).toHaveLength(1)
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    expect(await once).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    const always = ask(captured.events, foreignAsk(FOREIGN, "call-nd-always", ALLOW_OPTIONS, { kind: "write", rawInput: { path: "src/nd-always.ts" } }))
    await Bun.sleep(0)
    expect(bridge.calls).toHaveLength(2)
    driver.hostPermissionReply({ requestID: bridge.calls[1]!.id, reply: "always", origin: "user" })
    expect(await always).toEqual({ outcome: "selected", optionId: "perm-allow-always" })

    const shellAlways = ask(captured.events, foreignAsk(FOREIGN, "call-nd-always-shell"))
    await Bun.sleep(0)
    expect(bridge.calls).toHaveLength(3)
    driver.hostPermissionReply({ requestID: bridge.calls[2]!.id, reply: "always" })
    expect(await shellAlways).toEqual({ outcome: "selected", optionId: "perm-allow-always" })
    expect(journal.filter((e) => e.event === "outcome").map((e) => e.optionId)).toEqual(["perm-allow-once", "perm-allow-always", "perm-allow-always"])
  })

  test("a reject-only foreign option set answers the inexpressible-allow error even when the host allows it (foreign-deny-wins)", async () => {
    const { bridge, journal } = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-nd-rejectonly", [{ optionId: "perm-reject", name: "Reject", kind: "reject_once" }]))
    await Bun.sleep(0)
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })

    expect(await pending).toEqual({ outcome: "error", reason: "no-allow-once-option", message: expect.any(String) })
    expect(journal.at(-1)).toMatchObject({ event: "outcome", outcome: "cancelled", reason: "no-allow-once-option" })
  })

  test("a rejected card cancels the ask and a redelivery reuses the verdict — no second card (approval-cancelled)", async () => {
    const { bridge, journal } = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const request = foreignAsk(FOREIGN, "call-nd-cancel")
    const pending = ask(captured.events, request)
    await Bun.sleep(0)
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "reject" })
    expect(await pending).toEqual({ outcome: "selected", optionId: "perm-reject" })

    // The foreign side redelivering the same gated action must not raise a
    // second native ask — the settled verdict answers it directly.
    expect(await ask(captured.events, request)).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(bridge.calls).toHaveLength(1)
    expect(journal.map((e) => e.event)).toContain("settled")
  })

  test("two deliveries of one pending ask co-wait on one card (native-approval-once dedupe)", async () => {
    const { bridge } = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const first = ask(captured.events, foreignAsk(FOREIGN, "call-nd-dupe"))
    const second = ask(captured.events, foreignAsk(FOREIGN, "call-nd-dupe"))
    await Bun.sleep(0)
    expect(bridge.calls).toHaveLength(1)
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })

    expect(await first).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(await second).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
  })

  test("an ask on an unbound foreign session answers the orphan-session error without a native create", async () => {
    const { bridge, journal } = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk("foreign-never-bound", "call-nd-orphan"))
    expect(outcome).toEqual({ outcome: "error", reason: "orphan-session", message: expect.any(String) })
    expect(bridge.calls).toHaveLength(0)
    expect(journal.map((e) => e.event)).toEqual(["turn-thoughts", "orphan", "outcome"])
  })

  test("with no bridge configured the handler settles a named permission-unavailable outcome (MH-45)", async () => {
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), journal: (e) => journal.push(e) })
    await bindChild(driver)
    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-nd-nobridge"))
    expect(outcome).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
    expect(journal.filter((e) => e.event === "outcome")[0]).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable" })
  })

  test("the project floor answers in-subtree file CRUD once — journaled, redelivery replays (MH-45)", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const { bridge, journal } = hostPipelineBridge({ mediator })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const request = foreignAsk(FOREIGN, "call-nd-floor", ALLOW_OPTIONS, { kind: "write", rawInput: { path: "src/nd-floor.ts" } })
    const outcome = await ask(captured.events, request)
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(journal.map((e) => e.event)).toEqual(["turn-thoughts", "ask", "create", "allow", "settled", "outcome"])
    expect(journal[3]).toMatchObject({ event: "allow", reason: "project-subtree" })

    // A redelivery of the same gated action replays the settled verdict —
    // never re-journals a second floor decision.
    expect(await ask(captured.events, request)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(journal.filter((e) => e.event === "allow")).toHaveLength(1)
  })

  test("the floor never widens a reject-only option set, and orphans still reject (MH-45)", async () => {
    const { driver, captured } = makeBridgeDriver({ store: memoryStore() })
    await bindChild(driver)

    const rejectOnly = await ask(
      captured.events,
      foreignAsk(
        FOREIGN,
        "call-nd-fbnarrow",
        [{ optionId: "perm-reject", name: "Reject", kind: "reject_once" }],
        { kind: "write", rawInput: { path: "src/nd-narrow.ts" } },
      ),
    )
    expect(rejectOnly).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })

    const orphan = await ask(captured.events, foreignAsk("foreign-never-bound", "call-nd-fborphan"))
    expect(orphan).toEqual({ outcome: "error", reason: "orphan-session", message: expect.any(String) })
  })

  test("a bridge transport error fails closed — error, journaled, named permission-unavailable (MH-45)", async () => {
    const { bridge, journal } = stubBridge(() => {
      throw new Error("serve unreachable")
    })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-nd-error"))
    expect(outcome).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
    expect(journal.map((e) => e.event)).toContain("error")
    expect(journal.filter((e) => e.event === "outcome")[0]).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable" })
  })

  // ND-53: a rejected consent POST carries a scrub-safe transport cause class
  // into the error and outcome journal rows and the owner-facing refusal
  // hint — the record can be root-caused instead of guessed.
  const nd53Error = (shape: { readonly name?: string; readonly code?: string; readonly causeCode?: string; readonly message?: string }): Error => {
    const error = new Error(shape.message ?? "fetch failed") as Error & { code?: string; cause?: unknown }
    if (shape.name !== undefined) error.name = shape.name
    if (shape.code !== undefined) error.code = shape.code
    if (shape.causeCode !== undefined) error.cause = { code: shape.causeCode }
    return error
  }

  for (const [cls, error] of [
    ["connection-refused", nd53Error({ code: "ECONNREFUSED" })],
    ["connection-reset", nd53Error({ causeCode: "ECONNRESET" })],
    ["timeout", nd53Error({ name: "TimeoutError" })],
    ["dns", nd53Error({ code: "ENOTFOUND" })],
    ["tls", nd53Error({ code: "EPROTO" })],
    ["aborted", nd53Error({ name: "AbortError" })],
  ] as const) {
    test(`a rejected consent POST of class ${cls} names the class on the record and journal (ND-53)`, async () => {
      const { bridge, journal } = stubBridge(() => {
        throw error
      })
      const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
      await bindChild(driver)

      const outcome = (await ask(captured.events, foreignAsk(FOREIGN, `call-nd53-${cls}`))) as { outcome?: string; reason?: string; message?: string }
      expect(outcome.outcome).toBe("error")
      expect(outcome.reason).toBe("permission-unavailable")
      expect(outcome.message).toContain(`(${cls})`)
      expect(journal.filter((e) => e.event === "error")[0]).toMatchObject({ reason: "permission-unavailable", cause: cls })
      expect(journal.filter((e) => e.event === "outcome")[0]).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable", cause: cls })
    })
  }

  test("a classified outage never leaks endpoint or credential text into the refusal or the journal (ND-53)", async () => {
    const { bridge, journal } = stubBridge(() => {
      throw nd53Error({ code: "ECONNREFUSED", message: "fetch failed: http://10.0.0.9:4096/api/session/ses_x/permission?token=sekret authorization: Basic abc123" })
    })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = (await ask(captured.events, foreignAsk(FOREIGN, "call-nd53-scrub"))) as { message?: string }
    expect(outcome.message).toContain("connection-refused")
    expect(outcome.message).not.toContain("sekret")
    expect(outcome.message).not.toContain("Basic abc123")
    expect(outcome.message).not.toContain("10.0.0.9")
    expect(String(journal.filter((e) => e.event === "outcome")[0]?.message ?? "")).not.toContain("sekret")
    // CS-SEC-01: the journal `error` row's message is the closed cause hint —
    // the raw error text never enters the diagnostic sink at all.
    expect(journal.filter((e) => e.event === "error")[0]).toMatchObject({ reason: "permission-unavailable", cause: "connection-refused" })
    expect(JSON.stringify(journal)).not.toContain("sekret")
    expect(JSON.stringify(journal)).not.toContain("Basic abc123")
    expect(JSON.stringify(journal)).not.toContain("10.0.0.9")
  })

  test("an HTTP status failure carrying a credential-bearing body scrubs the body from the journal error row (ND-53)", async () => {
    const { bridge, journal } = stubBridge(() => {
      throw new ConsentPostStatusError(500, "native permission create failed: HTTP 500 ?token=sekret authorization: Basic abc123")
    })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = (await ask(captured.events, foreignAsk(FOREIGN, "call-nd53-body"))) as { message?: string }
    // The status is the diagnosis — the response body never crosses.
    expect(outcome.message).toContain("HTTP 500")
    expect(outcome.message).not.toContain("sekret")
    const errorRow = journal.filter((e) => e.event === "error")[0]
    expect(errorRow).toMatchObject({ reason: "permission-unavailable", cause: "http-status" })
    expect(String(errorRow?.message ?? "")).toContain("HTTP 500")
    expect(JSON.stringify(journal)).not.toContain("sekret")
    expect(JSON.stringify(journal)).not.toContain("Basic abc123")
  })

  test("a runner-leg throw carrying secret text stays out of the journal error row (ND-53)", async () => {
    const journal: Record<string, unknown>[] = []
    const bridge: NativePermissionBridge = {
      stage: () => {
        throw nd53Error({ message: "stage evaluate failed https://agent:sekret@h.internal:8443/hook?token=topsecret" })
      },
      ask: async () => ({ kind: "asked", id: "per_unused" }),
    }
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = (await ask(captured.events, foreignAsk(FOREIGN, "call-nd53-stage"))) as { outcome?: string; reason?: string }
    expect(outcome).toMatchObject({ outcome: "error", reason: "permission-unavailable" })
    expect(journal.filter((e) => e.event === "error")[0]).toMatchObject({ reason: "permission-unavailable", cause: "transport-failed" })
    expect(JSON.stringify(journal)).not.toContain("sekret")
    expect(JSON.stringify(journal)).not.toContain("topsecret")
    expect(JSON.stringify(journal)).not.toContain("h.internal")
  })

  // ND-53 next evidence (2026-11-12): the record must carry enough incident
  // facts to separate the request path from host-side processing on the NEXT
  // real refusal — literal raw code, honest signal state, and the evaluate
  // witness. `not-observed` names absence of a matching evaluation, never
  // proof that the request never arrived.
  const evidenceRow = (journal: readonly Record<string, unknown>[]): Record<string, unknown> | undefined =>
    journal.filter((entry) => entry.event === "error")[0]

  test("a reset-class failure records the literal code, not-provided signal and not-observed witness (ND-53 next evidence)", async () => {
    const { bridge, journal } = stubBridge(() => {
      throw nd53Error({ causeCode: "ECONNRESET", message: "fetch failed: http://10.0.0.9:4096/permission?token=sekret" })
    })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = (await ask(captured.events, foreignAsk(FOREIGN, "call-nd53-evidence-reset"))) as { outcome?: string; reason?: string; message?: string }
    // The reason is the existing wire contract, byte-identical.
    expect(outcome.outcome).toBe("error")
    expect(outcome.reason).toBe("permission-unavailable")
    const row = evidenceRow(journal)
    expect(row).toMatchObject({
      reason: "permission-unavailable",
      cause: "connection-reset",
      causeCode: "ECONNRESET",
      signal: "not-provided",
      evaluate: "not-observed",
    })
    // Delegate-visible failure keeps the same facts in a fixed vocabulary.
    expect(outcome.message).toContain("connection-reset/ECONNRESET")
    expect(outcome.message).toContain("evaluate-hook: not-observed")
    expect(outcome.message).toContain("signal: not-provided")
    expect(outcome.message).not.toContain("sekret")
    expect(outcome.message).not.toContain("10.0.0.9")
  })

  // ND-53 acceptance 6: the witness answers "was the hook invoked carrying
  // this staged token", never "did the hook have policy work left". A host
  // that had already decided allow or deny still proves entry, its verdict
  // and message stay untouched, and the ask still fails closed — a decided
  // state is never converted into a permission grant.
  for (const effect of ["ask", "allow", "deny"] as const) {
    test(`a host that entered evaluate with effect ${effect} before losing the reply records entered (ND-53 next evidence)`, async () => {
      const registry = new Map<string, ForeignAskStage>()
      const mediator = createForeignPermissionMediator({ cwd: process.cwd(), registry })
      const journal: Record<string, unknown>[] = []
      const seenTokens: string[] = []
      const bridge: BridgeStub = {
        calls: [],
        journal,
        stage: mediator.stage,
        unstage: mediator.unstage,
        ask: async (input) => {
          const token = String(input.metadata["hivemind.askToken"] ?? "")
          seenTokens.push(token)
          // The fake host runs the REAL registered evaluate hook on the
          // matching token before the transport loses the reply — the witness
          // must be the hook's own record, not a bridge self-report.
          mediator.evaluate({
            sessionID: input.sessionID,
            action: input.action,
            resources: [...input.resources],
            metadata: input.metadata,
            effect,
          })
          throw nd53Error({ causeCode: "ECONNRESET", message: "socket hang up" })
        },
        evaluateWitnessed: (token) => mediator.evaluateWitnessed(token),
      }
      const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
      await bindChild(driver)

      const started = Date.now()
      const outcome = (await ask(captured.events, foreignAsk(FOREIGN, `call-nd53-evidence-entered-${effect}`))) as { outcome?: string; reason?: string; message?: string; at?: number }
      const settled = Date.now()
      // The transport outage and wire class are unchanged; a host that had
      // decided allow is never replayed as a grant.
      expect(outcome.outcome).toBe("error")
      expect(outcome.reason).toBe("permission-unavailable")
      expect(outcome).not.toHaveProperty("at")
      const row = evidenceRow(journal)
      expect(row).toMatchObject({
        reason: "permission-unavailable",
        cause: "connection-reset",
        causeCode: "ECONNRESET",
        signal: "not-provided",
        evaluate: "entered",
      })
      // `at` is journal-side only: a real epoch-ms instant inside the request.
      expect(typeof row?.at).toBe("number")
      expect(Number.isFinite(row?.at as number)).toBe(true)
      expect(row?.at as number).toBeGreaterThanOrEqual(started)
      expect(row?.at as number).toBeLessThanOrEqual(settled)
      expect(outcome.message).toContain("evaluate-hook: entered")
      // The witness is read before the finally unstage, and cleanup removes
      // the ask record: no ghost stale entry survives the settlement.
      expect(seenTokens).toHaveLength(1)
      expect(mediator.evaluateWitnessed(seenTokens[0]!)).toBe(false)
      expect(mediator.size()).toBe(0)
    })
  }

  // ND-53 next evidence: observation may never mask the primary failure. A
  // throwing witness port degrades to `not-observed`; the transport cause
  // survives and the private marker never reaches the journal or the wire.
  test("a throwing evaluate-witness read degrades to not-observed without masking the transport cause (ND-53 next evidence)", async () => {
    const journal: Record<string, unknown>[] = []
    const bridge: NativePermissionBridge = {
      stage: () => "hmtk_throwing-witness",
      ask: async () => {
        throw nd53Error({ causeCode: "ECONNRESET", message: "socket hang up" })
      },
      evaluateWitnessed: () => {
        throw nd53Error({ message: "nd53-witness-port-marker" })
      },
    }
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = (await ask(captured.events, foreignAsk(FOREIGN, "call-nd53-throwing-witness"))) as { outcome?: string; reason?: string; message?: string }
    expect(outcome.outcome).toBe("error")
    expect(outcome.reason).toBe("permission-unavailable")
    expect(outcome.message).not.toContain("nd53-witness-port-marker")
    expect(evidenceRow(journal)).toMatchObject({
      reason: "permission-unavailable",
      cause: "connection-reset",
      causeCode: "ECONNRESET",
      evaluate: "not-observed",
    })
    expect(JSON.stringify(journal)).not.toContain("nd53-witness-port-marker")
  })


  test("hostile raw codes classify generically and never reach the journal or the wire (ND-53 next evidence)", async () => {
    for (const [index, rawCode, cls] of [
      [0, "CERT_secretvalue", "tls"],
      [1, "ERR_TLS_secretvalue", "tls"],
      [2, "CUSTOM_TIMEOUT", "timeout"],
    ] as const) {
      const { bridge, journal } = stubBridge(() => {
        throw nd53Error({ code: rawCode, name: "SECRET_NAME_MARKER", message: `failed with ${rawCode} and sekret` })
      })
      const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
      await bindChild(driver)

      const outcome = (await ask(captured.events, foreignAsk(FOREIGN, `call-nd53-hostile-${cls}-${index}`))) as { message?: string }
      const row = evidenceRow(journal)
      // Class retained, raw text omitted: the equality allowlist is the only
      // raw-code carrier, so a hostile family-shaped code is never echoed.
      expect(row).toMatchObject({ reason: "permission-unavailable", cause: cls })
      expect(row).not.toHaveProperty("causeCode")
      const record = JSON.stringify(journal) + String(outcome.message ?? "")
      expect(record).not.toContain("secretvalue")
      expect(record).not.toContain("SECRET_NAME_MARKER")
      expect(record).not.toContain("sekret")
    }
  })
})

// FB-SAFETY (2026-10-25 incident): the Freebuff admission consent ask must
// never settle through the generic tool gate — a host wildcard `*:* allow`
// auto-decides that gate, which is exactly how three purchases ran with no
// human decision. The worker stamps a typed `freebuff/admission` quote marker
// on toolCall.rawInput; mediation routes it as its own `freebuff-admission`
// action that ONLY a routed human reply can settle: any decided host answer —
// allow or deny — refuses the purchase. The marker literals below are wire
// contract, not imports, so the pre-implementation run fails on behavior.
describe("freebuff admission consent mediation (FB-SAFETY)", () => {
  const FOREIGN = "foreign-stub-fb"
  const FB_SCOPE: NativeRoleScope = { kind: "resolved", agent: "freebuff-delegate", rules: [{ action: "*", resource: "*", effect: "allow" }] }

  const fbSpawn = (captured: { events?: AcpEvents; promptStarted?: boolean }, foreignSessionID: string): SpawnEngine => {
    const modes = { currentModeId: "deny", availableModes: [{ id: "deny" }] }
    let release: (() => void) | undefined
    const done = () => {
      const r = release
      release = undefined
      r?.()
    }
    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({ sessionId: foreignSessionID, modes }),
      loadSession: async () => ({ modes }),
      listSessions: async () => ({ sessions: [] }),
      prompt: async () => {
        captured.promptStarted = true
        await new Promise<void>((resolve) => { release = resolve })
        return { stopReason: "end_turn", text: "", thoughts: "" }
      },
      cancel: async () => { done() },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => { done() },
    }
    return async (input) => {
      captured.events = input.events
      return engine
    }
  }

  const heldFb = new WeakMap<NativeDelegationDriver, { readonly captured: { events?: AcpEvents; promptStarted?: boolean } }>()

  const makeDriver = (opts: { store: NativeDelegationStore; bridge?: NativePermissionBridge; roleScope?: (input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>; journal?: (e: Record<string, unknown>) => void }) => {
    const captured: { events?: AcpEvents; promptStarted?: boolean } = {}
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: freebuffFixtureProfile,
      ...(opts.roleScope === undefined ? {} : { roleScope: opts.roleScope }),
      cwd: process.cwd(),
      storage: opts.store,
      spawnEngine: fbSpawn(captured, FOREIGN),
      permissionBridge: opts.bridge,
      bridgeJournal: (entry) => { if (entry.event !== "session-policy") opts.journal?.(entry) },
    })
    heldFb.set(driver, { captured })
    drivers.push(driver)
    return { driver, captured }
  }

  const fbIds = simulatedNativeIds("freebuff")
  const bindChild = async (driver: NativeDelegationDriver) => {
    const prompt = [userMsg("bind me")]
    const options: LanguageModelV3CallOptions = {
      prompt,
      headers: childHeaders(CHILD, "primary"),
      providerOptions: fbIds.providerOptions(prompt),
    }
    const result = await driver.doStream(options)
    void collect(result.stream).catch(() => { })
    const entry = heldFb.get(driver)
    if (entry === undefined) return
    for (let attempt = 0; attempt < 200; attempt++) {
      if (entry.captured.promptStarted) return
      await Bun.sleep(5)
    }
    throw new Error("timed out waiting for held freebuff prompt")
  }

  const ask = (events: AcpEvents | undefined, params: PermissionRequestParams): Promise<unknown> => {
    expect(events?.onPermission).toBeDefined()
    return events!.onPermission!(params)
  }

  const QUOTE = { key: "alpha", handle: "fbm1.alpha-h1", price: 5, balance: 10, instanceId: "cli:11111111-2222-3333-4444-555555555555", cwd: process.cwd() }
  const admissionAsk = (sessionId: string, quote: Record<string, unknown> = QUOTE): PermissionRequestParams => ({
    sessionId,
    toolCall: {
      toolCallId: `fb-consent-${sessionId}-inst-1`,
      title: "Start a new Freebuff conversation? (model: Alpha (alpha); session price: 5 freebucks)",
      rawInput: { "freebuff/admission": quote },
    },
    options: [
      { optionId: "admit", name: "Start conversation", kind: "allow_once" },
      { optionId: "deny", name: "Cancel — do not open a new conversation", kind: "reject_once" },
    ],
  })

  test("a decided host deny on the admission gate cancels the same way", async () => {
    const { bridge, journal } = stubBridge(() => ({ kind: "decided", id: "per_unused", effect: "deny" }))
    const { driver, captured } = makeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = await ask(captured.events, admissionAsk(FOREIGN))

    expect(outcome).toEqual({ outcome: "selected", optionId: "deny" })
    expect(journal.filter((e) => e.event === "outcome")[0]).toMatchObject({ outcome: "selected", optionId: "deny" })
  })

  test("an ordinary freebuff tool ask without the marker stays a generic gate — decided allow still selects", async () => {
    const { bridge, journal } = stubBridge(() => ({ kind: "decided", id: "per_unused", effect: "allow" }))
    const { driver, captured } = makeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = await ask(captured.events, {
      sessionId: FOREIGN,
      toolCall: { toolCallId: "fb-tool-1", title: "scratch", rawInput: { command: "noop" } },
      options: ALLOW_OPTIONS,
    })

    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls[0]?.action).toBe("freebuff-tool")
  })
})

// REQ-NDEL-08 — model mediation. The native model selection arrives
// per-request on the x-steward-model-id header (stamped by the
// model.request hook — the literal below mirrors
// NATIVE_DELEGATION_MODEL_HEADER so the pre-implementation run fails on
// behavior, not a missing export). The driver learns the foreign model
// catalog from session/new + session/load + config_option_update frames,
// reports each turn's effective model (bridge journal + response-metadata),
// and converges an explicit native change at an idle boundary — one
// session/set_config_option before session/prompt, never mid-turn, never
// via cancel or a new session. An unadvertised selection fails closed; no
// selection (or the driver's own delegate id) writes nothing.
describe("model mediation (REQ-NDEL-08)", () => {
  const MODEL_HEADER = "x-steward-model-id"
  const childModelHeaders = (modelId: string): Record<string, string> => ({
    ...childHeaders(CHILD, "primary"),
    [MODEL_HEADER]: modelId,
  })
  const modelEvents = (journal: Record<string, unknown>[]): Record<string, unknown>[] =>
    journal.filter((entry) => entry.event === "model")
  const responseModel = (parts: LanguageModelV3StreamPart[]): string | undefined => {
    const meta = parts.find((part) => part.type === "response-metadata")
    return meta !== undefined && meta.type === "response-metadata" ? meta.modelId : undefined
  }

  test("an unconfigured request sends no set_config_option and reports the foreign-advertised model", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("scout the repo")]))).stream,
    )

    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(responseModel(parts)).toBe("swe-2-high")
    expect(modelEvents(journal)).toEqual([
      expect.objectContaining({ childSession: CHILD, requested: null, effective: "swe-2-high", applied: false }),
    ])

    // The driver's own delegate id is the "no override" sentinel — naming
    // it explicitly writes nothing and reports the same foreign default.
    const again = await collect(
      (
        await driver.doStream(
          callOptions(childModelHeaders("nd-delegate"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg("continue the work"),
          ]),
        )
      ).stream,
    )
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"])
    expect(responseModel(again)).toBe("swe-2-high")
    // R1.2 retired mediateBoundModel on unchanged continuation: only the initial creation event is journaled.
    expect(modelEvents(journal)).toHaveLength(1)
  })

  test("an advertised native model applies once through session/set_config_option before the prompt", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })

    const parts = await collect(
      (await driver.doStream(callOptions(childModelHeaders("adaptive"), [userMsg("scout the repo")]))).stream,
    )

    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt"])
    expect(sentParams(log, "session/set_config_option")).toEqual([
      { sessionId: expect.any(String), configId: "model", value: "adaptive" },
    ])
    expect(responseModel(parts)).toBe("adaptive")
    expect(modelEvents(journal)).toEqual([
      expect.objectContaining({ requested: "adaptive", effective: "adaptive", applied: true, previous: "swe-2-high" }),
    ])

    // Continuation on the already-effective model writes nothing — the
    // catalog's currentValue already names it (continued-model-stable).
    const again = await collect(
      (
        await driver.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg("continue the work"),
          ]),
        )
      ).stream,
    )
    expect(sentMethods(log)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/prompt",
      "session/prompt",
    ])
    expect(responseModel(again)).toBe("adaptive")
    // R1.2 retired mediateBoundModel on unchanged continuation: only the initial creation event is journaled.
    expect(modelEvents(journal)).toHaveLength(1)
  })

  test("an unadvertised model fails closed before any prompt and leaves the binding retryable", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })

    const parts = await collect(
      (await driver.doStream(callOptions(childModelHeaders("swe-9-bogus"), [userMsg("scout the repo")]))).stream,
    )

    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const thrown = parts.find((part) => part.type === "error")
    expect(String(thrown !== undefined && thrown.type === "error" ? thrown.error : "")).toContain("swe-9-bogus")
    expect(sentMethods(log)).toEqual(["initialize", "session/new"])
    expect(journal.filter((entry) => entry.event === "model-reject")).toEqual([
      expect.objectContaining({ requested: "swe-9-bogus", reason: "unadvertised-model" }),
    ])

    // The bound-not-sent record is a recoverable marker, not a poison
    // pill — transport work (no fresh selection) lands normally with zero
    // config writes; the refused init never reapplies.
    const retry = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("scout the repo")]))).stream,
    )
    expect(partTypes(retry).at(-1)).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
  })

  // MH-13: a served explicit-selection claim — consume-once, child-keyed,
  // consulted only by an admitted bound primary request. Aux/stateless/
  // deduplicated admissions never consult it, and on a bound child the
  // claim mediates exactly like a header selection.
  test("a served explicit-selection claim mediates on a bound child, is consumed once, and never switches or replays", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const claims = new Map<string, string>()
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: store,
      spawnEngine: fakeEngineSpawn({
        env: { FAKE_ACP_LOG: log, FAKE_ACP_NATIVE_POLICY: "1", FAKE_ACP_INITIAL_MODE: "accept-edits" },
      }),
      servedCalls: (childSessionID) => {
        const claim = claims.get(childSessionID)
        return {
          matched:
            claim === undefined
              ? []
              : [{ callID: `claim_${childSessionID}`, selection: claim, kind: "continuation" as const, prompt: "" }],
          consume: () => {
            claims.delete(childSessionID)
          },
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)

    // The header-carried creation admission is the only creation channel:
    // one confirmed set_config_option write before the first prompt.
    const first = await collect(
      (await driver.doStream(callOptions(
        { ...childHeaders(CHILD, "primary"), "x-steward-model-id": "adaptive" },
        [userMsg("scout the repo")],
      ))).stream,
    )
    expect(partTypes(first).at(-1)).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt"])
    expect(sentParams(log, "session/set_config_option")).toEqual([
      { sessionId: expect.any(String), configId: "model", value: "adaptive" },
    ])
    const created = bindingAt(store, CHILD)
    expect(created?.creationApplied).toMatchObject({ model: "adaptive" })
    expect(created?.creationApplied).toMatchObject({ receipts: { model: { applied: "adaptive", appliedState: "confirmed" } } })

    // An auxiliary request on the claimed child finishes untouched — the
    // claim survives for the primary admission it belongs to.
    claims.set(CHILD, "adaptive")
    const auxiliary = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "auxiliary"), [userMsg("title the child")]))).stream,
    )
    expect(partTypes(auxiliary).at(-1)).toBe("finish")
    expect(claims.has(CHILD)).toBe(true)

    // A bound reaffirm through a claim is a zero-write NOOP consumed by its
    // own admission.
    const again = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [
        userMsg("scout the repo"), assistantMsg("pong: scout the repo"), userMsg("continue"),
      ]))).stream,
    )
    expect(claims.has(CHILD)).toBe(false)
    expect(partTypes(again).at(-1)).toBe("finish")
    expect(sentParams(log, "session/set_config_option")).toHaveLength(1)

    // A differing servedCalls claim is consumed once without mediating an
    // unadvertised-in-session write or switching the bound trajectory (R1.2
    // retired mediateBoundModel's late-selection refusal).
    claims.set(CHILD, "swe-2-high")
    const switched = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [
        userMsg("scout the repo"), assistantMsg("pong: scout the repo"), userMsg("continue"), userMsg("change it"),
      ]))).stream,
    )
    expect(claims.has(CHILD)).toBe(false)
    expect(partTypes(switched).at(-1)).toBe("finish")
    expect(sentParams(log, "session/set_config_option")).toHaveLength(1)
    expect(sentMethods(log).filter((method) => method === "session/prompt")).toHaveLength(3)
  })

  test("a concurrent stream during a foreign turn never mediates mid-turn; the changed model is refused with zero writes", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      env: { FAKE_ACP_DELAY_MS: "300" },
      journal: (entry) => journal.push(entry),
    })

    const first = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("long work")]))
    // While turn 1 is in flight, a queued native turn carrying the new
    // model selection is refused — no cancel, no new session, no
    // set_config_option may reach the wire mid-turn (busy no-cut).
    const busy = await collect(
      (await driver.doStream(callOptions(childModelHeaders("adaptive"), [userMsg("different work")]))).stream,
    )
    expect(partTypes(busy)).toEqual(["stream-start", "error"])

    await collect(first.stream)
    const boundSid = (bindingAt(store, CHILD)! as { foreignSessionID: string }).foreignSessionID
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])

    // ND-54: once the turn settles, the same advertised re-selection
    // applies in place — one confirmed write on the SAME foreign session,
    // the delta prompt lands on it, never a cancel, never a fresh mint.
    const next = await collect(
      (await driver.doStream(callOptions(childModelHeaders("adaptive"), [userMsg("different work")]))).stream,
    )
    expect(partTypes(next).at(-1)).toBe("finish")
    expect(sentMethods(log)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/set_config_option",
      "session/prompt",
    ])
    expect(sentParams(log, "session/set_config_option")).toEqual([
      { sessionId: boundSid, configId: "model", value: "adaptive" },
    ])
    expect(sentMethods(log).filter((method) => method === "session/cancel")).toEqual([])
    expect((bindingAt(store, CHILD)! as { foreignSessionID: string; creationApplied?: { model?: string }; currentApplied?: { model?: string } })).toMatchObject({
      foreignSessionID: boundSid,
      currentApplied: { model: "adaptive" },
    })
    // ND-54 repair: the confirmed in-place write lands on the additive
    // current-settings channel — creation provenance never rewrites.
    expect((bindingAt(store, CHILD)! as { creationApplied?: { model?: string } })).not.toMatchObject({
      creationApplied: { model: "adaptive" },
    })
    expect(journal.filter((entry) => entry.event === "in-place-write")).toEqual([
      expect.objectContaining({ facet: "model", requested: "adaptive", outcome: "confirmed" }),
    ])
  })

  test("a restarted engine whose load reverted the frozen settings pauses for the caller's restore before the next prompt (DFT-F1, SET-16)", async () => {
    const logA = logPath()
    const store = memoryStore()
    const journalA: Record<string, unknown>[] = []
    const driverA = makeDriver(store, {
      log: logA,
      journal: (entry) => journalA.push(entry),
      creationPolicy: { thinking: "high" },
    })
    await collect((await driverA.doStream(callOptions(childModelHeaders("adaptive"), [userMsg("scout the repo")]))).stream)
    await driverA.close()
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      creationApplied: { model: "adaptive", thinking: "high" },
    })

    // ADR-014 ADR-A: a fresh engine process serves the pristine catalog —
    // the foreign session forgot the adaptive/high selection (model reverted
    // to swe-2-high, thought_level to max), while both frozen values are
    // still advertised. Cold session/load automatically reasserts one confirmed
    // write per facet (model first, thinking on the re-learned post-model
    // catalog) and proceeds straight to session/prompt without pausing.
    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, { log: logB, journal: (entry) => journalB.push(entry) })
    const continued = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg("continue the work"),
          ]),
        )
      ).stream,
    )
    expect(errorText(continued)).toBe("")
    expect(continued.at(-1)).toMatchObject({ type: "finish" })
    expect(sentParams(logB, "session/set_config_option")).toEqual([
      { sessionId: bound.foreignSessionID, configId: "model", value: "adaptive" },
      { sessionId: bound.foreignSessionID, configId: "thought_level", value: "high" },
    ])
    expect(journalB.filter((entry) => entry.event === "continuation-reassert")).toEqual([
      expect.objectContaining({ facet: "model", outcome: "confirmed" }),
      expect.objectContaining({ facet: "thinking", outcome: "confirmed" }),
    ])
    expect(journalB.filter((entry) => entry.event === "continuation-drift").at(0)).toEqual(
      expect.objectContaining({ verdict: "clean", attach: "load" }),
    )
    expect(sentMethods(logB)).toEqual([
      "initialize",
      "session/load",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ])
    // Frozen provenance is immutable — automatic reassertion confirms the SAME
    // frozen values; no receipt is rewritten.
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignSessionID: bound.foreignSessionID,
      creationApplied: { model: "adaptive", thinking: "high" },
    })
    await driverB.close()

    // When a restarted engine's session/load already agrees with the frozen
    // adaptive/high, the restore never fires: zero config writes, the
    // creationTransportRef forwards (`transport: true`) and the prompt runs.
    const logC = logPath()
    const configC = join(dirs[dirs.length - 1]!, "adaptive-load-config.json")
    writeFileSync(configC, JSON.stringify([
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "accept-edits",
        options: [{ value: "accept-edits", name: "Accept Edits" }],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "adaptive",
        options: [
          { value: "adaptive", name: "Adaptive" },
          { value: "swe-2-high", name: "SWE-2 High" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ]))
    const journalC: Record<string, unknown>[] = []
    const driverC = makeDriver(store, {
      log: logC,
      env: { FAKE_ACP_CONFIG: configC },
      journal: (entry) => journalC.push(entry),
    })
    const cleanParts = await collect(
      (
        await driverC.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg("continue the work"),
            assistantMsg("pong: continue the work"),
            userMsg("and once more"),
          ]),
        )
      ).stream,
    )
    expect(cleanParts.at(-1)).toMatchObject({ type: "finish" })
    expect(sentMethods(logC)).toEqual(["initialize", "session/load", "session/prompt"])
    expect(sentParams(logC, "session/set_config_option")).toEqual([])
    expect(journalC.filter((entry) => entry.event === "model")).toEqual([])
    await driverC.close()
  })

  test("a restarted engine pauses on the reverted catalog; a caller restore the foreign side refuses stays paused (SET-16)", async () => {
    const logA = logPath()
    const store = memoryStore()
    const driverA = makeDriver(store, { log: logA })
    await collect((await driverA.doStream(callOptions(childModelHeaders("adaptive"), [userMsg("scout the repo")]))).stream)
    await driverA.close()
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }

    // ADR-014 ADR-A + SET-16: the recycled engine's load reverted to
    // swe-2-high — cold attach automatically attempts one reassertion write;
    // the foreign side refuses it, so continuation pauses with zero prompts.
    // The caller's explicit `restore` resolution issues one more write which is
    // also refused, keeping the pause with zero prompts.
    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB,
      env: { FAKE_ACP_REJECT_SET: "1" },
      journal: (entry) => journalB.push(entry),
    })
    const paused = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg("continue the work"),
          ]),
        )
      ).stream,
    )
    const notice = errorText(paused)
    expect(notice).toContain("paused")
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/set_config_option"])

    const stillPaused = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg(resumeMarker({ pause: pauseNonceOf(notice), choice: "restore" })),
          ]),
        )
      ).stream,
    )
    expect(errorText(stillPaused)).toContain("paused")
    expect(errorText(stillPaused)).toContain("restore ran one confirmed-write attempt")
    expect(sentParams(logB, "session/set_config_option")).toEqual([
      { sessionId: bound.foreignSessionID, configId: "model", value: "adaptive" },
      { sessionId: bound.foreignSessionID, configId: "model", value: "adaptive" },
    ])
    expect(journalB.filter((entry) => entry.event === "continuation-reassert")).toEqual([
      expect.objectContaining({ facet: "model", outcome: "rejected" }),
      expect.objectContaining({ facet: "model", outcome: "unconfirmed" }),
    ])
    expect(journalB.filter((entry) => entry.event === "resume-write")).toEqual([
      expect.objectContaining({ facet: "model", requested: "adaptive", outcome: "refused" }),
    ])
    expect(journalB.filter((entry) => entry.event === "continuation-drift").at(0)).toEqual(
      expect.objectContaining({
        verdict: "unconfirmed",
        attach: "load",
        drifts: [{ facet: "model", frozen: "adaptive", reported: "swe-2-high" }],
      }),
    )
    expect(sentParams(logB, "session/prompt")).toEqual([])
    await driverB.close()
  })

  test("a restarted engine pauses on the reverted catalog; a restore write the foreign side misconfirms stays paused (SET-16)", async () => {
    const logA = logPath()
    const store = memoryStore()
    const driverA = makeDriver(store, { log: logA })
    await collect((await driverA.doStream(callOptions(childModelHeaders("adaptive"), [userMsg("scout the repo")]))).stream)
    await driverA.close()

    // ADR-014 ADR-A + SET-16: attach reassertion write is answered with a
    // DIFFERENT applied value — a server-side canonicalization the complete
    // response reports honestly (FAKE_ACP_SET_RESULT). One attempt, no retry:
    // the attach pauses, and the caller's explicit `restore` is also
    // misconfirmed and stays paused with zero prompts.
    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB,
      env: { FAKE_ACP_SET_RESULT: "model:swe-2-low" },
      journal: (entry) => journalB.push(entry),
    })
    const paused = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg("continue the work"),
          ]),
        )
      ).stream,
    )
    const notice = errorText(paused)
    expect(notice).toContain("paused")
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/set_config_option"])

    const stillPaused = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg(resumeMarker({ pause: pauseNonceOf(notice), choice: "restore" })),
          ]),
        )
      ).stream,
    )
    expect(errorText(stillPaused)).toContain("paused")
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/set_config_option", "session/set_config_option"])
    expect(journalB.filter((entry) => entry.event === "resume-write")).toEqual([
      expect.objectContaining({ facet: "model", requested: "adaptive", outcome: "misconfirmed", confirmed: "swe-2-low" }),
    ])
    expect(sentParams(logB, "session/prompt")).toEqual([])
    await driverB.close()
  })

  test("a restore write whose complete response drops a later frozen facet stays paused naming it (DFT-F1, SET-16)", async () => {
    const logA = logPath()
    const store = memoryStore()
    const driverA = makeDriver(store, {
      log: logA,
      creationPolicy: { thinking: "high" },
    })
    await collect((await driverA.doStream(callOptions(childModelHeaders("adaptive"), [userMsg("scout the repo")]))).stream)
    await driverA.close()
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      creationApplied: { model: "adaptive", thinking: "high" },
    })

    // DFT-F1 hardening under ADR-014 ADR-A: attach reassertion confirms the
    // model — but that write's complete response drops thought_level entirely
    // (FAKE_ACP_SET_REMOVE), so the thinking facet finds no slot to write
    // through and attach pauses naming thinking `<absent>` — a bookkeeping
    // gap, never proof the value is disallowed. Caller's `restore` still
    // finds thinking absent and stays paused naming `<absent>`.
    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB,
      env: { FAKE_ACP_SET_REMOVE: "model:thought_level" },
      journal: (entry) => journalB.push(entry),
    })
    const paused = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg("continue the work"),
          ]),
        )
      ).stream,
    )
    const notice = errorText(paused)
    expect(notice).toContain("paused")
    expect(notice).toContain('thinking: frozen "high", reported "<absent>"')
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/set_config_option"])

    const stillPaused = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg(resumeMarker({ pause: pauseNonceOf(notice), choice: "restore" })),
          ]),
        )
      ).stream,
    )
    const after = errorText(stillPaused)
    expect(after).toContain("paused")
    expect(after).toContain('thinking: frozen "high", reported "<absent>"')
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/set_config_option"])
    expect(journalB.filter((entry) => entry.event === "continuation-reassert")).toEqual([
      expect.objectContaining({ facet: "model", outcome: "confirmed" }),
    ])
    expect(journalB.filter((entry) => entry.event === "resume-write")).toEqual([
      expect.objectContaining({ facet: "thinking", requested: "high", outcome: "unadvertised" }),
    ])
    expect(sentParams(logB, "session/prompt")).toEqual([])
    await driverB.close()
  })

  test("a frozen value the live catalog does not advertise refuses before the prompt, naming the value (REQ-HARN-08 sticky settings)", async () => {
    const logA = logPath()
    const store = memoryStore()
    const driverA = makeDriver(store, { log: logA })
    await collect((await driverA.doStream(callOptions(childModelHeaders("adaptive"), [userMsg("scout the repo")]))).stream)
    await driverA.close()

    // The recycled engine's catalog no longer advertises "adaptive" at
    // all — the frozen setting genuinely cannot be honoured, so the
    // continuation REFUSES before the first prompt and names the value.
    // A positively disallowed value never runs and never becomes a
    // choice pause.
    const config = join(dirs[dirs.length - 1]!, "no-adaptive-config.json")
    writeFileSync(config, JSON.stringify([
      { id: "mode", name: "Mode", currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }] },
      {
        id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-high",
        options: [{ value: "swe-2-high", name: "SWE-2" }, { value: "swe-1-7-lightning-medium", name: "SWE-1.7" }],
      },
      { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "max", options: [{ value: "max", name: "Max" }] },
    ]))
    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB,
      env: { FAKE_ACP_CONFIG: config },
      journal: (entry) => journalB.push(entry),
    })
    const continuationPrompt = [
      userMsg("scout the repo"),
      assistantMsg("pong: scout the repo"),
      userMsg("continue the work"),
    ]
    const parts = await collect(
      (await driverB.doStream(callOptions(childModelHeaders("adaptive"), continuationPrompt))).stream,
    )

    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const notice = String(parts.at(-1)?.type === "error" ? (parts.at(-1) as { error: unknown }).error : "")
    expect(notice).toContain("adaptive")
    expect(notice).toContain("not advertised")
    expect(sentMethods(logB)).toEqual(["initialize", "session/load"])
    expect(sentParams(logB, "session/prompt")).toEqual([])
    expect(sentParams(logB, "session/set_config_option")).toEqual([])
    expect(journalB.filter((entry) => entry.event === "continuation-drift")).toEqual([
      expect.objectContaining({
        verdict: "refused",
        attach: "load",
        drifts: [{ facet: "model", frozen: "adaptive", reported: "swe-2-high" }],
      }),
    ])

    // The refusal is sticky within the attachment: a retry refuses
    // without a second load — the recorded verdict rides.
    const retried = await collect(
      (await driverB.doStream(callOptions(childModelHeaders("adaptive"), continuationPrompt))).stream,
    )
    expect(partTypes(retried)).toEqual(["stream-start", "error"])
    expect(journalB.filter((entry) => entry.event === "continuation-drift")[1]).toMatchObject({
      attach: "marked",
      verdict: "refused",
    })
    expect(sentMethods(logB)).toEqual(["initialize", "session/load"])
    await driverB.close()
  })

  test("a restore write refused once needs a second explicit restore — the driver never retries on its own (SET-16)", async () => {
    const logA = logPath()
    const store = memoryStore()
    const driverA = makeDriver(store, { log: logA })
    await collect((await driverA.doStream(callOptions(childModelHeaders("adaptive"), [userMsg("scout the repo")]))).stream)
    await driverA.close()

    // Transient bookkeeping failure under ADR-014 ADR-A: the attach write
    // tries once, FAKE_ACP_SET_FAIL_ONCE errors once, and the driver pauses
    // WITHOUT retrying on its own; only an explicit `restore` resolution
    // writes again — confirmed, resolved, and the follow-up call prompts.
    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB,
      env: { FAKE_ACP_SET_FAIL_ONCE: "1" },
      journal: (entry) => journalB.push(entry),
    })
    const paused = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg("continue the work"),
          ]),
        )
      ).stream,
    )
    const notice = errorText(paused)
    expect(notice).toContain("paused")
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/set_config_option"])
    expect(journalB.filter((entry) => entry.event === "continuation-reassert")).toEqual([
      expect.objectContaining({ facet: "model", outcome: "rejected" }),
      expect.objectContaining({ facet: "model", outcome: "unconfirmed" }),
    ])

    const resolved = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg(resumeMarker({ pause: pauseNonceOf(notice), choice: "restore" })),
          ]),
        )
      ).stream,
    )
    expect(errorText(resolved)).toBe("")
    expect(resolved.at(-1)?.type).toBe("finish")
    expect(sentParams(logB, "session/set_config_option")).toHaveLength(2)
    expect(journalB.filter((entry) => entry.event === "resume-write")).toEqual([
      expect.objectContaining({ facet: "model", requested: "adaptive", outcome: "confirmed" }),
    ])

    const prompted = await collect(
      (
        await driverB.doStream(
          callOptions(childModelHeaders("adaptive"), [
            userMsg("scout the repo"),
            assistantMsg("pong: scout the repo"),
            userMsg("continue the work"),
          ]),
        )
      ).stream,
    )
    expect(prompted.at(-1)?.type).toBe("finish")
    expect(sentParams(logB, "session/prompt")).toHaveLength(1)
    await driverB.close()
  })

  test("the model.request marker stamps the composite model id (fail-closed on unadvertised variants)", async () => {
    const { markNativeDelegationModel } = await import("../src/opencode/provider-adapter")
    const headers: Record<string, string> = {}
    markNativeDelegationModel({ model: { id: "ghost-9" }, headers })
    expect(headers["x-steward-model-id"]).toBe("ghost-9")
    // The host's canonical no-variant value is the literal "default" —
    // stamping `ghost-9#default` would fabricate a variant.
    markNativeDelegationModel({ model: { id: "ghost-9", variant: "default" }, headers })
    expect(headers["x-steward-model-id"]).toBe("ghost-9")
    markNativeDelegationModel({ model: { id: "ghost-9", variant: "pro" }, headers })
    expect(headers["x-steward-model-id"]).toBe("ghost-9#pro")
  })

  // A stub foreign session observed on model `old` whose model write answers
  // with a caller-chosen response; mode is already the delegated mode so no policy write.
  const modelWriteDriver = (response: unknown, calls: string[], journal: Record<string, unknown>[]) => {
    const captured: { events?: AcpEvents } = {}
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: memoryStore(),
      spawnEngine: async (input) => {
        const base = await stubSpawn(captured, "foreign-model-write")(input)
        return {
          ...base,
          newSession: async () => ({
            sessionId: "foreign-model-write",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            configOptions: [{
              id: "model", name: "Model", type: "select", currentValue: "old",
              options: [{ value: "old", name: "Old" }, { value: "new", name: "New" }],
            }],
          }),
          setConfigOption: async (_sid, configId, value) => { calls.push(`set-config:${configId}=${value}`); return response },
          prompt: async (sid, content) => { calls.push("prompt"); return base.prompt(sid, content) },
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)
    return driver
  }

  // DFT-F1: a creation model write that cannot confirm its own currentValue
  // must never freeze the requested id as provenance — creation refuses
  // before Turn 1's prompt, exactly like an unconfirmed thinking write. The
  // honest receipt still rides the refused record so the failed attempt is
  // visible, never admissible.
  const unconfirmedModelWrites: ReadonlyArray<readonly [string, unknown, readonly string[] | undefined]> = [
    ["an empty response", {}, ["old", "new"]],
    ["a response with no model facet", { configOptions: [{ id: "mode", name: "Mode", currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }] }] }, undefined],
    ["a model facet without currentValue", { configOptions: [{ id: "model", name: "Model", options: [{ value: "old", name: "Old" }, { value: "new", name: "New" }] }] }, ["old", "new"]],
  ]
  for (const [label, response, advertised] of unconfirmedModelWrites) {
    test(`a model write with ${label} refuses creation admission before the prompt`, async () => {
      const calls: string[] = []
      const journal: Record<string, unknown>[] = []
      const driver = modelWriteDriver(response, calls, journal)
      const parts = await collect((await driver.doStream(callOptions(childModelHeaders("new"), [userMsg("scout")]))).stream)
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      const thrown = parts.find((part) => part.type === "error")
      expect(String(thrown?.type === "error" ? thrown.error : "")).toContain("'new'")
      expect(calls).toEqual(["set-config:model=new"])
      expect(modelEvents(journal)).toEqual([])
      expect(journal.filter((entry) => entry.event === "model-reject")).toEqual([
        expect.objectContaining({
          requested: "new",
          reason: "unconfirmed",
          ...(advertised === undefined ? {} : { advertised }),
        }),
      ])
    })
  }

  // A foreign side that answers a write with a DIFFERENT currentValue is a
  // misconfirmation: the requested id never becomes provenance. Creation
  // refuses before the prompt and the partial receipt names what the wire
  // actually answered.
  test("a differing explicit confirmation refuses creation admission before the prompt (REQ-NDEL-08)", async () => {
    const calls: string[] = []
    const journal: Record<string, unknown>[] = []
    const driver = modelWriteDriver({
      configOptions: [{
        id: "model", name: "Model", type: "select", currentValue: "other",
        options: [{ value: "old", name: "Old" }, { value: "new", name: "New" }, { value: "other", name: "Other" }],
      }],
    }, calls, journal)
    const parts = await collect((await driver.doStream(callOptions(childModelHeaders("new"), [userMsg("scout")]))).stream)
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    expect(errorText(parts)).toContain("misconfirmed (observed 'other')")
    expect(calls).toEqual(["set-config:model=new"])
    expect(modelEvents(journal)).toEqual([])
    expect(journal.filter((entry) => entry.event === "model-reject")).toEqual([
      expect.objectContaining({ requested: "new", reason: "misconfirmed (observed 'other')", advertised: ["old", "new", "other"] }),
    ])
  })

  // The write response is the only confirmation channel: its option rows are
  // learned by `value` even when the entry carries no display name, so the
  // confirmed currentValue mints the receipt and the bound retry forwards the
  // same ref with zero further writes.
  test("a model write response entry without a display name still confirms and is learned by id", async () => {
    const calls: string[] = []
    const journal: Record<string, unknown>[] = []
    const driver = modelWriteDriver({
      configOptions: [{ id: "model", currentValue: "new", options: [{ value: "old" }, { value: "new" }] }],
    }, calls, journal)
    const first = await collect((await driver.doStream(callOptions(childModelHeaders("new"), [userMsg("scout")]))).stream)
    expect(first.at(-1)?.type).toBe("finish")
    expect(responseModel(first)).toBe("new")
    expect(calls).toEqual(["set-config:model=new", "prompt"])
    expect(modelEvents(journal)).toEqual([
      expect.objectContaining({ requested: "new", effective: "new", applied: true, confirmed: true, appliedState: "confirmed", previous: "old" }),
    ])
    expect(journal.filter((entry) => entry.event === "model-reject")).toEqual([])
    const again = await collect((await driver.doStream(callOptions(childModelHeaders("new"), [
      userMsg("scout"), assistantMsg("ok"), userMsg("more"),
    ]))).stream)
    expect(again.at(-1)?.type).toBe("finish")
    expect(calls).toEqual(["set-config:model=new", "prompt", "prompt"])
    expect(journal.filter((entry) => entry.event === "session-policy").map((entry) => entry.model)).toEqual(["new", "new"])
  })
})

// REQ-NDEL-09 — context isolation. Auxiliary request kinds (title,
// compaction, generate) and stateless calls resolve to the delegation model
// under the child's configured provider, but they must never create, prompt,
// or replace the bound foreign session. The default-deny rule fires BEFORE
// the binding read, engine spawn, and in-flight claim; every refusal is
// journaled to the bridge log so a host-level journey can prove the call
// actually ran (a silent refusal would be a vacuous gate). After an
// auxiliary call — including a compaction that leaves a checkpoint user
// message in the native prompt — the next primary turn continues the same
// foreign session carrying only the new user text.
describe("context isolation (REQ-NDEL-09)", () => {
  const bindChild = async (driver: NativeDelegationDriver, store: MemoryStore) => {
    await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("scout the repo")]))).stream,
    )
    return store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string; turn: number; digest: string }
  }

  test("title, compaction, generate, and doGenerate calls on a BOUND child never touch the foreign session", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })

    const bound = await bindChild(driver, store)
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])

    for (const kind of ["title", "generate"]) {
      const result = await driver.doStream(callOptions(childHeaders(CHILD, kind), [userMsg("summarize the work")]))
      expect(partTypes(await collect(result.stream))).toEqual(["stream-start", "finish"])
    }
    // ND-36: a leftover kind:compaction (hook withheld) is fenced loudly —
    // an error naming the child, still zero foreign contact.
    const fenced = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "compaction"), [userMsg("summarize the work")]))).stream,
    )
    expect(partTypes(fenced)).toEqual(["stream-start", "error"])
    expect(errorText(fenced)).toContain("compaction")
    expect(errorText(fenced)).toContain(CHILD)
    // The session.generate route rides doGenerate — the same kind gate
    // applies inside it.
    const generated = await driver.doGenerate(
      callOptions(childHeaders(CHILD, "generate"), [userMsg("one word summary")]),
    )
    expect(generated.content).toEqual([])
    expect(generated.finishReason).toEqual({ unified: "stop", raw: "auxiliary" })

    // Zero additional wire traffic, an untouched binding record, and a
    // journal line per refused call — the observability the journey gates on.
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(bound)
    expect(
      journal
        .filter((entry) => entry.event === "refused")
        .map((entry) => `${entry.reason}:${entry.kind}@${entry.session}`),
    ).toEqual([`auxiliary:title@${CHILD}`, `auxiliary:generate@${CHILD}`, `compaction-fence:compaction@${CHILD}`, `auxiliary:generate@${CHILD}`])
  })

  test("stateless and unmarked calls on a BOUND child refuse before the binding read", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })

    const bound = await bindChild(driver, store)

    const stateless = await driver.doStream(
      callOptions({ "x-opencode-session": "ses_synthetic000000000000" }, [userMsg("generate text")]),
    )
    expect(partTypes(await collect(stateless.stream))).toEqual(["stream-start", "finish"])

    // A child-scoped request whose kind marker never arrived (a hook
    // regression must look auxiliary, never bindable).
    const unmarked = await driver.doStream(callOptions(childHeaders(CHILD), [userMsg("do the thing")]))
    expect(partTypes(await collect(unmarked.stream))).toEqual(["stream-start", "finish"])

    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(bound)
    expect(journal.filter((entry) => entry.event === "refused")).toEqual([
      expect.objectContaining({ reason: "stateless", session: null }),
      expect.objectContaining({ reason: "auxiliary", kind: null, session: CHILD }),
    ])
  })

  test("post-compaction continuation lands only the new user text on the same foreign session", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })

    const bound = await bindChild(driver, store)

    // The host's compaction model call is refused (empty answer); its
    // checkpoint then sits in the next prompt's history as an EARLIER user
    // message — never as the delivered text.
    await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "compaction"), [userMsg("summarize the work")]))).stream,
    )
    const second = await driver.doStream(
      stampCallNative(
        {
          headers: childHeaders(CHILD, "primary"), prompt: [
            userMsg("<conversation-checkpoint><summary>scouted the repo</summary></conversation-checkpoint>"),
            userMsg("post-compaction continue"),
          ]
        },
        // The host classifies its compaction checkpoint as a non-input row;
        // only the genuine new user input is delivered.
        { kinds: ["other", "user"] },
      ),
    )
    const parts = await collect(second.stream)

    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"])
    expect(sentParams(log, "session/prompt")[1]).toEqual({
      sessionId: bound.foreignSessionID,
      prompt: [{ type: "text", text: expect.any(String) }],
    })
    expect(deliveryRowTexts(promptTexts(log)[1]!)).toEqual(["post-compaction continue"])
    expect(parts[parts.length - 1]?.type).toBe("finish")
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignSessionID: bound.foreignSessionID,
      turn: 2,
      phase: "acknowledged",
      foreignAck: { turn: 2, stopReason: "end_turn" },
    })
  })

  test("an auxiliary call during an in-flight turn refuses at the kind gate — before the in-flight claim", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, env: { FAKE_ACP_DELAY_MS: "300" }, journal: (entry) => journal.push(entry) })

    const options = callOptions(childHeaders(CHILD, "primary"), [userMsg("long work")])
    const first = await driver.doStream(options)

    // An auxiliary call mid-turn must refuse at the kind gate — it is not
    // queued, not an in-flight conflict, and (same-prompt shape) not a digest
    // duplicate. ND-36 makes the leftover compaction loud rather than silent.
    const aux = await driver.doStream(callOptions(childHeaders(CHILD, "compaction"), [userMsg("long work")]))
    const auxParts = await collect(aux.stream)
    expect(partTypes(auxParts)).toEqual(["stream-start", "error"])
    expect(errorText(auxParts)).toContain("compaction")

    await collect(first.stream)
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(journal.filter((entry) => entry.event === "refused")).toEqual([
      expect.objectContaining({ reason: "compaction-fence", kind: "compaction", session: CHILD }),
    ])
    expect((store.data.get(`bindings/${CHILD}`) as { foreignAck: { turn: number } }).foreignAck.turn).toBe(1)
  })
})

describe("conservative recovery (ND-18)", () => {
  const FOREIGN = "foreign-recovery-18"
  const sentBinding = {
    version: 1,
    harness: "devin",
    childSessionID: CHILD,
    foreignSessionID: FOREIGN,
    turn: 2,
    phase: "sent",
    digest: "delivered-digest",
    sentText: "delivered turn",
    foreignAck: { turn: 1, stopReason: "end_turn" },
  } as const
  const update = (value: Record<string, unknown>): Record<string, unknown> => ({
    jsonrpc: "2.0", method: "session/update", params: {
      sessionId: FOREIGN, update: value,
    },
  })
  const echo = (text: string = sentBinding.sentText): Record<string, unknown> =>
    update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } })
  const usage = update({ sessionUpdate: "usage_update", used: 1234, size: 262000 })
  const replayFile = (notifications: readonly Record<string, unknown>[], attempts = 1, loadError?: string): string => {
    const path = join(dirs[dirs.length - 1]!, "replay.ndjson")
    const frames: Record<string, unknown>[] = []
    for (let id = 1; id <= attempts; id++) {
      frames.push({ direction: "send", msg: { jsonrpc: "2.0", id, method: "session/load" } })
      frames.push(...notifications.map((msg) => ({ direction: "recv", msg })))
      frames.push({
        direction: "recv", msg: {
          jsonrpc: "2.0", id, ...(loadError === undefined
            ? { result: { modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } } }
            : { error: { code: -32602, message: loadError } })
        }
      })
    }
    writeFileSync(path, frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n")
    return path
  }

  for (const state of ["sent", "accepted", "legacy-reconciled"] as const) {
    for (const attemptedText of ["delivered turn", "new work"]) {
      test(`held-load overlap for ${state} admitting ${attemptedText} refuses the overlap and heals only the owning admission without foreign work`, async () => {
        const store = memoryStore()
        const seed = {
          ...sentBinding,
          phase: state === "legacy-reconciled" ? "acknowledged" : state,
          digest: new Bun.CryptoHasher("sha256").update(JSON.stringify([userMsg("delivered turn")])).digest("hex"),
          foreignAck: state === "legacy-reconciled" ? { turn: 2, stopReason: "reconciled" } : null,
        }
        store.data.set(`bindings/${CHILD}`, seed)
        const entered = Promise.withResolvers<void>()
        const held = Promise.withResolvers<void>()
        const calls: string[] = []
        const effects: string[] = []
        const journal: Record<string, unknown>[] = []
        const captured: { events?: AcpEvents } = {}
        const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
          profile: devinProfile,
          roleScope: async () => unrestrictedScope,
          cwd: process.cwd(), storage: store,
          spawnEngine: async (input) => {
            const base = await stubSpawn(captured, FOREIGN)(input)
            return {
              ...base,
              newSession: async () => { calls.push("new"); throw new Error("unexpected replacement") },
              loadSession: async (sid, cwd) => {
                calls.push(`load:${sid}`)
                input.events.onUpdate?.(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "delivered turn" } }, {})
                entered.resolve()
                await held.promise
                return base.loadSession(sid, cwd)
              },
              prompt: async (sid, content) => { calls.push(`prompt:${sid}`); effects.push(sid); return base.prompt(sid, content) },
              cancel: async (sid) => { calls.push(`cancel:${sid}`); return base.cancel(sid) },
              setMode: async (sid, mode) => { calls.push(`mode:${sid}`); return base.setMode(sid, mode) },
              setConfigOption: async (sid, id, value) => { calls.push(`config:${sid}`); return base.setConfigOption(sid, id, value) },
            }
          },
          bridgeJournal: (entry) => journal.push(entry),
        })
        drivers.push(driver)
        const call = callOptions(childHeaders(CHILD, "primary"), [userMsg(attemptedText)])
        const ownerPending = driver.doStream(call)
        await entered.promise
        let overlap: LanguageModelV3StreamPart[] = []
        try {
          overlap = await collect((await driver.doStream(call)).stream)
          expect(calls).toEqual([`load:${FOREIGN}`])
          expect(store.data.get(`bindings/${CHILD}`)).toEqual(seed)
          expect(effects).toEqual([])
          expect(journal).toEqual([])
        } finally {
          held.resolve()
        }
        const owner = await collect((await ownerPending).stream)
        expect(partTypes(owner)).toEqual(["stream-start", "error"])
        // The overlap is refused before a second load or any wire work. The
        // owning admission then heals the lost settlement from the verified
        // echo and pauses on this fixture's missing consumed cursor — not on
        // the settlement.
        expect(errorText(owner)).toContain("predates consumed-input tracking")
        expect(calls).toEqual([`load:${FOREIGN}`])
        expect(effects).toEqual([])
        expect([...store.data.keys()].filter((k) => !k.startsWith("catalog-evidence/"))).toEqual([`bindings/${CHILD}`])
        expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
          ...seed,
          phase: "acknowledged",
          foreignAck: { turn: 2, stopReason: "recovered" },
        })
        expect(store.data.get(`bindings/${CHILD}`)).toHaveProperty("recoveredAt")
        expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
          expect.objectContaining({
            outcome: "recovered", reason: "recovered-settlement", evidence: "empty-tail",
            childSession: CHILD, foreignSession: FOREIGN, turn: 2,
          }),
        ])
        expect(partTypes(overlap)).toEqual(["stream-start", "error"])
        const error = overlap.find((part) => part.type === "error")
        expect(String(error?.type === "error" ? error.error : "")).toContain("admission")
      })
    }
  }

  for (const phase of ["bound", "sent", "accepted", "acknowledged"] as const) {
    const invalidTurns = phase === "bound"
      ? [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]
      : [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]
    for (const turn of invalidTurns) {
      test(`malformed ${phase} turn ${turn} is corrupt at the binding boundary with zero foreign effects`, async () => {
        const store = memoryStore()
        const seed = { ...sentBinding, phase, turn, foreignAck: null }
        store.data.set(`bindings/${CHILD}`, seed)
        const calls: string[] = []
        const effects: string[] = []
        const captured: { events?: AcpEvents } = {}
        const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
          profile: devinProfile,
          roleScope: async () => unrestrictedScope,
          cwd: process.cwd(), storage: store,
          spawnEngine: async (input) => {
            calls.push("spawn")
            const base = await stubSpawn(captured, FOREIGN)(input)
            return {
              ...base,
              newSession: async (cwd) => { calls.push("new"); return base.newSession(cwd) },
              loadSession: async (sid, cwd) => { calls.push(`load:${sid}`); return base.loadSession(sid, cwd) },
              prompt: async (sid, content) => { calls.push(`prompt:${sid}`); effects.push(sid); return base.prompt(sid, content) },
            }
          },
        })
        drivers.push(driver)
        const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("new work")]))).stream)
        expect(partTypes(parts)).toEqual(["stream-start", "error"])
        const error = parts.find((part) => part.type === "error")
        expect(String(error?.type === "error" ? error.error : "")).toContain("unreadable session binding")
        expect(store.data.get(`bindings/${CHILD}`)).toEqual(seed)
        expect([...store.data.keys()]).toEqual([`bindings/${CHILD}`])
        expect(calls).toEqual([])
        expect(effects).toEqual([])
      })
    }
  }

  test("held recovery leaves a different child independent and preserves executing/settled duplicate behavior", async () => {
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, { ...sentBinding, phase: "accepted", foreignAck: null })
    const foreignB = "foreign-independent-18"
    const loadEntered = Promise.withResolvers<void>()
    const heldLoad = Promise.withResolvers<void>()
    const promptEntered = Promise.withResolvers<void>()
    const heldPrompt = Promise.withResolvers<void>()
    const calls: string[] = []
    const effects: string[] = []
    const captured: { events?: AcpEvents } = {}
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: store,
      spawnEngine: async (input) => {
        const base = await stubSpawn(captured, foreignB)(input)
        return {
          ...base,
          newSession: async (cwd) => { calls.push(`new:${foreignB}`); return base.newSession(cwd) },
          loadSession: async (sid, cwd) => {
            calls.push(`load:${sid}`)
            input.events.onUpdate?.(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "delivered turn" } }, {})
            loadEntered.resolve()
            await heldLoad.promise
            return base.loadSession(sid, cwd)
          },
          prompt: async (sid, content) => {
            calls.push(`prompt:${sid}`)
            promptEntered.resolve()
            await heldPrompt.promise
            effects.push(sid)
            return base.prompt(sid, content)
          },
        }
      },
    })
    drivers.push(driver)
    const recoveringCall = callOptions(childHeaders(CHILD, "primary"), [userMsg("new work")])
    const independentCall = callOptions(childHeaders(CHILD_B, "primary"), [userMsg("independent work")])
    const ownerPending = driver.doStream(recoveringCall)
    await loadEntered.promise
    try {
      const independentStream = (await driver.doStream(independentCall)).stream
      const independentPending = collect(independentStream)
      await promptEntered.promise
      expect(store.data.get(`bindings/${CHILD}`)).toEqual({ ...sentBinding, phase: "accepted", foreignAck: null })
      expect(store.data.get(`bindings/${CHILD_B}`)).toMatchObject({ childSessionID: CHILD_B, foreignSessionID: foreignB, turn: 1, phase: "sent", foreignAck: null })
      const during = await collect((await driver.doStream(independentCall)).stream)
      expect(partTypes(during)).toEqual(["stream-start", "finish"])
      const finish = during.find((part) => part.type === "finish")
      expect(finish?.type === "finish" ? finish.finishReason : undefined).toEqual({ unified: "stop", raw: "duplicate" })
      expect(partTypes(await collect((await driver.doStream(recoveringCall)).stream))).toEqual(["stream-start", "error"])
      heldPrompt.resolve()
      const independent = await independentPending
      expect(independent.at(-1)?.type).toBe("finish")
      expect(store.data.get(`bindings/${CHILD_B}`)).toMatchObject({ childSessionID: CHILD_B, foreignSessionID: foreignB, turn: 1, phase: "acknowledged", foreignAck: { turn: 1, stopReason: "end_turn" } })
      const after = await collect((await driver.doStream(independentCall)).stream)
      expect(partTypes(after)).toEqual(["stream-start", "finish"])
      const settledFinish = after.find((part) => part.type === "finish")
      expect(settledFinish?.type === "finish" ? settledFinish.finishReason : undefined).toEqual({ unified: "stop", raw: "duplicate" })
      expect(calls).toEqual([`load:${FOREIGN}`, `new:${foreignB}`, `prompt:${foreignB}`])
      expect(effects).toEqual([foreignB])
    } finally {
      heldPrompt.resolve()
      heldLoad.resolve()
    }
    const owner = await collect((await ownerPending).stream)
    expect(partTypes(owner)).toEqual(["stream-start", "error"])
    // The held load released into a verified echo, so the owner heals its
    // settlement; it still pauses on this fixture's missing consumed cursor.
    expect(errorText(owner)).toContain("predates consumed-input tracking")
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      ...sentBinding, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" },
    })
    expect(store.data.get(`bindings/${CHILD}`)).toHaveProperty("recoveredAt")
    expect(calls).toEqual([`load:${FOREIGN}`, `new:${foreignB}`, `prompt:${foreignB}`])
    expect(effects).toEqual([foreignB])
  })

  test("echo alone heals the lost settlement from an empty tail and never resends the delivered turn", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, sentBinding)
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log, env: { FAKE_ACP_REPLAY: replayFile([echo()]) }, journal: (entry) => journal.push(entry),
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("new work")]))).stream)
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      ...sentBinding, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" },
    })
    expect(store.data.get(`bindings/${CHILD}`)).toHaveProperty("recoveredAt")
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    // The heal settles turn 2; the fixture's missing consumed cursor is the
    // remaining named pause, and it still never prompts the foreign session.
    expect(errorText(parts)).toContain("predates consumed-input tracking")
    expect(sentMethods(log)).toEqual(["initialize", "session/load"])
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({
        outcome: "recovered", reason: "recovered-settlement", evidence: "empty-tail",
        childSession: CHILD, foreignSession: FOREIGN, turn: 2,
      }),
    ])
  })

  test("echo plus usage heals from the verified echo — usage is not the settlement evidence", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, sentBinding)
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, env: { FAKE_ACP_REPLAY: replayFile([echo(), usage]) }, journal: (entry) => journal.push(entry) })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("new work")]))).stream)
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      ...sentBinding, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" },
    })
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    expect(errorText(parts)).toContain("predates consumed-input tracking")
    expect(sentMethods(log)).toEqual(["initialize", "session/load"])
    expect(readLog(log).filter((frame) => frame.direction === "out" && frame.msg?.params?.update)).toHaveLength(2)
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "recovered", evidence: "empty-tail" }),
    ])
  })

  const nonSettlementReplays: ReadonlyArray<
    readonly [string, readonly Record<string, unknown>[], "assistant-tail" | "empty-tail"]
  > = [
    ["usage amid an unfinished tool", [
      echo(),
      update({ sessionUpdate: "tool_call", toolCallId: "unfinished", kind: "execute", rawInput: { command: "hold" } }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "unfinished", status: "in_progress" }),
      usage,
    ], "empty-tail"],
    ["prior-turn usage", [
      echo("prior turn"), usage,
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "prior reply" } }),
      echo(),
    ], "empty-tail"],
    ["in-stream subagent usage", [
      echo(),
      update({
        sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "in_progress", _meta: {
          [DEVIN_WIRE.meta.subagentStarted]: { agentId: "sub-1", title: "Scout", depth: 1 },
        }
      }),
      update({
        sessionUpdate: "usage_update", used: 1234, size: 262000, _meta: {
          [DEVIN_WIRE.meta.subagentContext]: { parentAgentId: "sub-1" },
        }
      }),
      update({
        sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "completed", _meta: {
          [DEVIN_WIRE.meta.subagentCompleted]: { agentId: "sub-1", success: true },
        }
      }),
    ], "empty-tail"],
    ["completed tools and agent text", [
      echo(),
      update({ sessionUpdate: "tool_call", toolCallId: "completed", kind: "execute", rawInput: { command: "done" } }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "completed", status: "completed", rawOutput: "done" }),
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "apparently done" } }),
      usage,
    ], "assistant-tail"],
    ["wrong-turn foreign stop", [
      echo(), usage,
      {
        jsonrpc: "2.0", method: DEVIN_WIRE.method.agentStopped, params: {
          sessionId: FOREIGN, cause: "complete", stats: { requestId: "prior-request", toolCalls: 1 },
        }
      },
    ], "empty-tail"],
    ["uncorrelated foreign stop and busy=false", [
      echo(),
      update({ sessionUpdate: "session_info_update", busy: false }),
      { jsonrpc: "2.0", method: DEVIN_WIRE.method.agentStopped, params: { sessionId: FOREIGN, cause: "complete" } },
    ], "empty-tail"],
  ]
  for (const [label, notifications, evidence] of nonSettlementReplays) {
    test(`echo with ${label} heals on the verified echo (${evidence}) without treating the frames as settlement`, async () => {
      const log = logPath()
      const effect = join(dirs[dirs.length - 1]!, "effect.txt")
      writeFileSync(effect, "")
      const store = memoryStore()
      store.data.set(`bindings/${CHILD}`, sentBinding)
      const journal: Record<string, unknown>[] = []
      const driver = makeDriver(store, {
        log, scenario: "native", env: { FAKE_ACP_REPLAY: replayFile(notifications), FAKE_ACP_EFFECT: effect },
        journal: (entry) => journal.push(entry),
      })
      const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("new work")]))).stream)
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
        ...sentBinding, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" },
      })
      expect(store.data.get(`bindings/${CHILD}`)).toHaveProperty("recoveredAt")
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      expect(errorText(parts)).toContain("predates consumed-input tracking")
      expect(sentMethods(log)).toEqual(["initialize", "session/load"])
      expect(readFileSync(effect, "utf8")).toBe("")
      const emitted = readLog(log).filter((frame) => frame.direction === "out" &&
        (frame.msg?.method === "session/update" || frame.msg?.method === DEVIN_WIRE.method.agentStopped))
      expect(emitted).toHaveLength(notifications.length)
      expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
        expect.objectContaining({
          outcome: "recovered", reason: "recovered-settlement", evidence,
          childSession: CHILD, foreignSession: FOREIGN, turn: 2,
        }),
      ])
    })
  }

  const unprovenReplays: ReadonlyArray<readonly [string, readonly Record<string, unknown>[], string, string?]> = [
    ["no echo", [usage], "no-user-echo"],
    ["mismatched tail", [echo(), update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply" } }), echo("different turn")], "tail-mismatch"],
    ["load failure despite echo and usage", [echo(), usage], "load-failed", "scripted load failure"],
  ]
  for (const [label, notifications, reason, loadError] of unprovenReplays) {
    for (const legacy of [false, true]) {
      test(`${legacy ? "legacy reconciled ack" : "sent turn"} with ${label} stays unchanged and paused on repeated admission`, async () => {
        const log = logPath()
        const store = memoryStore()
        const binding = legacy
          ? { ...sentBinding, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "reconciled" } }
          : sentBinding
        store.data.set(`bindings/${CHILD}`, binding)
        const journal: Record<string, unknown>[] = []
        const driver = makeDriver(store, {
          log, env: { FAKE_ACP_REPLAY: replayFile(notifications, 2, loadError) }, journal: (entry) => journal.push(entry),
        })
        for (const text of ["retry work", "new work"]) {
          const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg(text)]))).stream)
          expect(partTypes(parts)).toEqual(["stream-start", "error"])
          expect(store.data.get(`bindings/${CHILD}`)).toEqual(binding)
        }
        expect(sentMethods(log)).toEqual(["initialize", "session/load", "session/load"])
        expect(sentParams(log, "session/load").map((params) => params.sessionId)).toEqual([FOREIGN, FOREIGN])
        const disposition = { outcome: "paused", reason, ...(legacy ? { legacyAck: binding.foreignAck } : {}) }
        expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
          expect.objectContaining(disposition), expect.objectContaining(disposition),
        ])
      })
    }
  }

  test("an ambiguous sent turn on a harness without loadSession pauses named before any wire call (ND-52)", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, sentBinding)
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      env: { FAKE_ACP_INIT_CAPS: JSON.stringify({ promptCapabilities: { embeddedContext: true } }) },
      journal: (entry) => journal.push(entry),
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("new work")]))).stream)

    // The named pause lands before any wire call — zero session/load
    // frames, no replacement session/new, the ambiguous record untouched.
    expect(sentMethods(log)).toEqual(["initialize"])
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(sentBinding)
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "paused", reason: "load-unsupported" }),
    ])
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    // W1: the caller-visible error names the harness and the missing ACP
    // capability — the generic settlement pause names neither.
    const refusal = errorText(parts)
    expect(refusal).toContain("devin")
    expect(refusal).toContain("loadSession")
  })

  test("one verified heal survives re-seating: every later admission re-attaches the same native/foreign IDs with zero prompts or effects", async () => {
    const logA = logPath()
    const replay = replayFile([echo(), usage], 2)
    const effect = join(dirs[dirs.length - 1]!, "effect.txt")
    writeFileSync(effect, "")
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, sentBinding)
    const journal: Record<string, unknown>[] = []
    const env = { FAKE_ACP_REPLAY: replay, FAKE_ACP_EFFECT: effect }
    const driverA = makeDriver(store, { log: logA, scenario: "native", env, journal: (entry) => journal.push(entry) })
    for (const text of ["delivered turn", "new work"]) {
      const parts = await collect((await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg(text)]))).stream)
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
        ...sentBinding, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" },
      })
      expect(store.data.get(`bindings/${CHILD}`)).toHaveProperty("recoveredAt")
    }
    await driverA.close()
    const logB = logPath()
    const driverB = makeDriver(store, { log: logB, scenario: "native", env, journal: (entry) => journal.push(entry) })
    const parts = await collect((await driverB.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("more work")]))).stream)
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    expect(errorText(parts)).toContain("predates consumed-input tracking")
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      ...sentBinding, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" },
    })
    expect([...store.data.keys()].filter((k) => !k.startsWith("catalog-evidence/"))).toEqual([`bindings/${CHILD}`])
    expect(sentMethods(logA)).toEqual(["initialize", "session/load"])
    expect(sentMethods(logB)).toEqual([])
    expect([...sentParams(logA, "session/load"), ...sentParams(logB, "session/load")].map((params) => params.sessionId)).toEqual([FOREIGN])
    expect(readFileSync(effect, "utf8")).toBe("")
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "recovered", reason: "recovered-settlement", evidence: "empty-tail", childSession: CHILD, foreignSession: FOREIGN, turn: 2 }),
    ])
  })

  test("version-1 reader compatibility is directional: legacy phases read, and the old phase gate rejects accepted — the new writer never writes it", async () => {
    // Frozen rejection predicate from the three-phase readBinding at
    // 91d80511c3f326a21c30dc80d4a492ba54ae918d; other fields cannot rescue accepted.
    const legacyPhaseReadable = (phase: unknown): boolean =>
      phase === "bound" || phase === "sent" || phase === "acknowledged"
    expect(legacyPhaseReadable("accepted")).toBe(false)
    const oldBindings = [
      { ...sentBinding, turn: 0, phase: "bound", digest: "", foreignAck: null },
      sentBinding,
      { ...sentBinding, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "end_turn" }, consumedInputs: [] },
    ]
    for (const binding of oldBindings) {
      const log = logPath()
      const store = memoryStore()
      store.data.set(`bindings/${CHILD}`, binding)
      expect(legacyPhaseReadable(binding.phase)).toBe(true)
      const driver = makeDriver(store, {
        log, ...(binding.phase === "sent" ? { env: { FAKE_ACP_REPLAY: replayFile([echo()]) } } : {}),
      })
      const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("new work")]))).stream)
      expect(parts.at(-1)?.type).toBe(binding.phase === "sent" ? "error" : "finish")
      const written = store.data.get(`bindings/${CHILD}`)
      expect(written).toMatchObject({
        version: 1, childSessionID: CHILD, foreignSessionID: FOREIGN,
        turn: binding.phase === "sent" ? 2 : binding.turn + 1,
        phase: "acknowledged",
      })
      if (binding.phase === "sent") {
        expect(written).toMatchObject({ foreignAck: { turn: 2, stopReason: "recovered" } })
        expect(errorText(parts)).toContain("predates consumed-input tracking")
      }
      const phase = typeof written === "object" && written !== null && "phase" in written ? written.phase : undefined
      expect(legacyPhaseReadable(phase)).toBe(true)
      expect(sentParams(log, "session/new")).toEqual([])
    }
    // The accepted record's new-reader path is exercised by the re-seating
    // test above; version 1 never implies old-reader compatibility.
  })

  test("legacy reconciled ack without sentText stays historical and paused without probing or admission", async () => {
    const log = logPath()
    const store = memoryStore()
    const { sentText: _sentText, ...prior } = sentBinding
    const legacy = { ...prior, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "reconciled" } }
    store.data.set(`bindings/${CHILD}`, legacy)
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })
    for (const text of ["retry", "new work"]) {
      const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg(text)]))).stream)
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      expect(store.data.get(`bindings/${CHILD}`)).toEqual(legacy)
    }
    expect(readLog(log)).toEqual([])
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "paused", reason: "no-sent-text", legacyAck: legacy.foreignAck }),
      expect.objectContaining({ outcome: "paused", reason: "no-sent-text", legacyAck: legacy.foreignAck }),
    ])
  })

  test("only the actual request-correlated PromptResponse settles: streamed tools/text/usage leave the turn sent until its response", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, env: { FAKE_ACP_DELAY_MS: "400" } })
    const result = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("one")]))
    const collected = collect(result.stream)
    const isUsage = (frame: Frame): boolean => {
      const update: unknown = frame.msg?.params?.update
      return frame.direction === "out" && typeof update === "object" && update !== null &&
        "sessionUpdate" in update && update.sessionUpdate === "usage_update"
    }
    for (let i = 0; i < 100 && !readLog(log).some(isUsage); i++) await Bun.sleep(5)
    expect(readLog(log).some(isUsage)).toBe(true)
    const request = readLog(log).find((frame) => frame.direction === "in" && frame.msg?.method === "session/prompt")
    expect(request?.msg?.id).toBeDefined()
    expect(readLog(log).find((frame) => frame.direction === "out" && frame.msg?.id === request?.msg?.id)).toBeUndefined()
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ turn: 1, phase: "sent", foreignAck: null })
    const parts = await collected
    expect(partTypes(parts).filter((type) => type === "finish")).toHaveLength(1)
    const response = readLog(log).find((frame) => frame.direction === "out" && frame.msg?.id === request?.msg?.id)
    expect(response?.msg?.result).toMatchObject({ stopReason: "end_turn" })
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ turn: 1, phase: "acknowledged", foreignAck: { turn: 1, stopReason: "end_turn" } })
    const continued = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("two")]))).stream)
    expect(continued.at(-1)?.type).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ turn: 2, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "end_turn" } })
  })

  test("legacy reconciled ack is superseded by the verified heal and never trusted as settlement", async () => {
    const log = logPath()
    const store = memoryStore()
    const legacy = {
      ...sentBinding,
      phase: "acknowledged",
      digest: new Bun.CryptoHasher("sha256").update(JSON.stringify([userMsg("delivered turn")])).digest("hex"),
      foreignAck: { turn: 2, stopReason: "reconciled" },
    }
    store.data.set(`bindings/${CHILD}`, legacy)
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log, env: { FAKE_ACP_REPLAY: replayFile([echo()], 2) }, journal: (entry) => journal.push(entry),
    })
    for (const text of ["delivered turn", "new work"]) {
      const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg(text)]))).stream)
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
        version: 1, childSessionID: CHILD, foreignSessionID: FOREIGN, turn: 2,
        phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" }, sentText: "delivered turn",
      })
    }
    expect(sentMethods(log)).toEqual(["initialize", "session/load"])
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "recovered", reason: "recovered-settlement", evidence: "empty-tail", turn: 2 }),
    ])
    expect(journal.filter((entry) => entry.event === "reconcile")).not.toEqual([
      expect.objectContaining({ legacyAck: legacy.foreignAck }),
    ])
  })
})

// REQ-NDEL-10/12 — reconcile-or-pause recovery and visible failures. The
// `recovery` fake keeps a durable per-session transcript
// (FAKE_ACP_TRANSCRIPT) that a respawned engine replays on session/load —
// the replay's last user echo proves acceptance only. `sentText` is the
// durable copy of what was delivered. Without verified same-turn settlement,
// every ambiguous call pauses — never a resend or a replacement session.
describe("recovery (REQ-NDEL-10, REQ-NDEL-12)", () => {
  const recoveryPaths = (): { dir: string; log: string; transcript: string } => {
    const dir = mkdtempSync(join(tmpdir(), "nd-rec-"))
    dirs.push(dir)
    return { dir, log: join(dir, "wire.ndjson"), transcript: join(dir, "transcript.json") }
  }
  // ND-37: decode the delivered envelope back to the flat row join these
  // assertions were written against; row text is data, never the wire bytes.
  const promptText = (params: Record<string, unknown>): string => {
    const raw = String((params.prompt as { text?: string }[] | undefined)?.[0]?.text ?? "")
    return raw === "" ? "" : deliveryRowTexts(raw).join("\n\n")
  }

  test("a turn killed after acceptance heals from the replay and continues the same session — never resent", async () => {
    const { log, transcript } = recoveryPaths()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
      journal: (entry) => journal.push(entry),
    })

    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd alpha one")]))).stream)
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }

    // Turn 2: the foreign side durably accepts, then dies mid-flight — the
    // automatic recovery records acceptance without inventing settlement.
    const crashed = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd alpha one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd alpha two ND-DIE-AFTER-ACCEPT"),
          ]),
        )
      ).stream,
    )
    expect(partTypes(crashed)).toContain("error")
    // The settle failure reconciles immediately: the durable echo plus an
    // empty tail heals the lost settlement without inventing an answer.
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 2,
      phase: "acknowledged",
      foreignAck: { turn: 2, stopReason: "recovered" },
      sentText: promptTexts(log)[1]!,
    })
    expect(store.data.get(`bindings/${CHILD}`)).toHaveProperty("recoveredAt")

    // The healed turn may be followed by new work on the same foreign session.
    const parts = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd alpha one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd alpha two ND-DIE-AFTER-ACCEPT"),
            assistantMsg("dying mid-turn 2"),
            userMsg("nd alpha three"),
          ]),
        )
      ).stream,
    )
    expect(partTypes(parts)).not.toContain("error")
    expect(partTypes(parts).at(-1)).toBe("finish")
    expect(sentMethods(log)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/prompt",
      "initialize",
      "session/load",
      "session/prompt",
    ])
    const prompts = sentParams(log, "session/prompt")
    expect(prompts.filter((params) => promptText(params).includes("nd alpha two"))).toHaveLength(1)
    expect(prompts.filter((params) => promptText(params).includes("nd alpha three"))).toHaveLength(1)
    expect(prompts).toHaveLength(3)
    expect(sentMethods(log).filter((method) => method === "session/new")).toHaveLength(1)
    expect(sentParams(log, "session/load")).toEqual([
      { sessionId: bound.foreignSessionID, cwd: process.cwd(), mcpServers: [] },
    ])
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "recovered", reason: "recovered-settlement", evidence: "assistant-tail", turn: 2, foreignSession: bound.foreignSessionID }),
    ])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignSessionID: bound.foreignSessionID,
      turn: 3,
      phase: "acknowledged",
      foreignAck: { turn: 3, stopReason: "end_turn" },
      sentText: promptTexts(log)[2]!,
    })
  })

  test("a retried identical request after the heal is a duplicate finish, never a resend", async () => {
    const { log, transcript } = recoveryPaths()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
      journal: (entry) => journal.push(entry),
    })

    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd alpha one")]))).stream)
    const crashedOptions = callOptions(childHeaders(CHILD, "primary"), [
      userMsg("nd alpha one"),
      assistantMsg("ND-SECOND turn 1."),
      userMsg("nd alpha two ND-DIE-AFTER-ACCEPT"),
    ])
    const crashed = await collect((await driver.doStream(crashedOptions)).stream)
    expect(partTypes(crashed)).toContain("error")

    // The prompt already settlement-healed, so the identical request is a
    // duplicate finish. It never rides the wire a second time.
    const retried = await collect((await driver.doStream(crashedOptions)).stream)
    expect(partTypes(retried)).toEqual(["stream-start", "finish"])
    expect(sentMethods(log)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/prompt",
      "initialize",
      "session/load",
    ])
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "recovered", reason: "recovered-settlement", evidence: "assistant-tail", turn: 2 }),
    ])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 2,
      phase: "acknowledged",
      foreignAck: { turn: 2, stopReason: "recovered" },
    })
  })

  test("a turn lost before acceptance pauses on every call — no evidence, no resend", async () => {
    const { log, transcript } = recoveryPaths()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
      journal: (entry) => journal.push(entry),
    })

    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd charlie one")]))).stream)
    const crashed = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd charlie one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd charlie two ND-DIE-BEFORE-ACCEPT"),
          ]),
        )
      ).stream,
    )
    expect(partTypes(crashed)).toContain("error")
    const ambiguous = store.data.get(`bindings/${CHILD}`)

    // The transcript's tail echo is turn one's text — the dead turn left no
    // acceptance record, so every new call re-probes, finds nothing, and
    // pauses visibly. The wire carries the evidence probes only.
    for (const text of ["nd charlie three", "nd charlie four"]) {
      const parts = await collect(
        (
          await driver.doStream(
            callOptions(childHeaders(CHILD, "primary"), [
              userMsg("nd charlie one"),
              assistantMsg("ND-SECOND turn 1."),
              userMsg("nd charlie two ND-DIE-BEFORE-ACCEPT"),
              userMsg(text),
            ]),
          )
        ).stream,
      )
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      const error = parts[parts.length - 1]
      expect(String(error?.type === "error" ? error.error : "")).toContain("ambiguous")
    }
    expect(sentMethods(log)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/prompt",
      "initialize",
      "session/load",
      "session/load",
      "session/load",
    ])
    expect(sentParams(log, "session/prompt")).toHaveLength(2)
    expect(sentMethods(log).filter((method) => method === "session/new")).toHaveLength(1)
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "paused", reason: "tail-mismatch", turn: 2 }),
      expect.objectContaining({ outcome: "paused", reason: "tail-mismatch", turn: 2 }),
      expect.objectContaining({ outcome: "paused", reason: "tail-mismatch", turn: 2 }),
    ])
    // The ambiguous record freezes exactly as written — same turn, same
    // delivered text, same digest.
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(ambiguous)
  })

  test("a foreign refusal lands as an error part; a later evidence-backed heal continues without resending it", async () => {
    const { log, transcript } = recoveryPaths()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
      journal: (entry) => journal.push(entry),
    })

    const failed = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd delta ND-FAIL")]))).stream,
    )
    expect(partTypes(failed)).toEqual(["stream-start", "response-metadata", "error"])
    const failure = failed[failed.length - 1]
    expect(String(failure?.type === "error" ? failure.error : "")).toContain("foreign turn refused")
    // The refusal is an ERROR response on the wire — the binding keeps the
    // delivered marker instead of an ack, and no finish ever implied a
    // successful turn.
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ turn: 1, phase: "sent", sentText: promptTexts(log)[0]! })
    const errorResponse = readLog(log).find((frame) => frame.direction === "out" && frame.msg?.error !== undefined)
    expect(errorResponse?.msg?.error?.message).toBe("foreign turn refused")

    // A refusal is not PromptResponse settlement, so the durable row is still
    // sent. The next admission verifies the echo with an empty tail, heals the
    // lost settlement, and sends only the new work — never the refused text.
    const parts = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd delta ND-FAIL"),
            assistantMsg("error"),
            userMsg("nd delta two"),
          ]),
        )
      ).stream,
    )
    expect(partTypes(parts)).not.toContain("error")
    expect(partTypes(parts).at(-1)).toBe("finish")
    expect(sentMethods(log).filter((method) => method === "session/new")).toHaveLength(1)
    expect(sentParams(log, "session/prompt").map(promptText)).toEqual(["nd delta ND-FAIL", "nd delta two"])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 2, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "end_turn" }, sentText: promptTexts(log)[1]!,
    })
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "recovered", evidence: "empty-tail", turn: 1 }),
    ])
  })

  test("an in-flight job whose transport dies surfaces the failure and heals the streamed settlement without resending", async () => {
    const { log, transcript } = recoveryPaths()
    const store = memoryStore()
    const driver = makeDriver(store, {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
    })

    const held = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd echo ND-HOLD-DIE-300")]))).stream,
    )
    // The held turn's frames streamed, then the transport died: the job's
    // outcome is an error part — never a silent hang or a fabricated finish.
    expect(partTypes(held)).toContain("error")
    expect(partTypes(held)).not.toContain("finish")
    const streamed = held
      .filter((part) => part.type === "text-delta")
      .map((part) => (part.type === "text-delta" ? part.delta : ""))
      .join("")
    expect(streamed).toContain("ND-HELD: nd echo ND-HOLD-DIE-300")
    // The streamed tail after the echo is inspectable settlement evidence;
    // the transport death itself still surfaces as an error part.
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 1, phase: "acknowledged", foreignAck: { turn: 1, stopReason: "recovered" }, sentText: promptTexts(log)[0]!,
    })
    expect(store.data.get(`bindings/${CHILD}`)).toHaveProperty("recoveredAt")
    expect(sentParams(log, "session/prompt")).toHaveLength(1)
    expect(sentMethods(log).filter((method) => method === "session/new")).toHaveLength(1)

    // The healed turn continues on the same session; the failed text is
    // never resent and only the new work is prompted.
    const parts = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd echo ND-HOLD-DIE-300"),
            assistantMsg("error"),
            userMsg("nd echo two"),
          ]),
        )
      ).stream,
    )
    expect(partTypes(parts)).not.toContain("error")
    expect(partTypes(parts).at(-1)).toBe("finish")
    expect(sentParams(log, "session/prompt").map(promptText)).toEqual(["nd echo ND-HOLD-DIE-300", "nd echo two"])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 2, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "end_turn" },
    })
  })

  test("a restarted driver re-attaches the same foreign session from the durable store (REQ-NDEL-05)", async () => {
    const { dir, log, transcript } = recoveryPaths()
    const store = memoryStore()
    const driverA = makeDriver(store, {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
    })
    await collect((await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd alpha one")]))).stream)
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }
    await driverA.close()

    const logB = join(dir, "wire-b.ndjson")
    const driverB = makeDriver(store, {
      log: logB,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
    })
    const parts = await collect(
      (
        await driverB.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd alpha one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd alpha two"),
          ]),
        )
      ).stream,
    )
    expect(parts[parts.length - 1]?.type).toBe("finish")
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/prompt"])
    expect(sentParams(logB, "session/load")).toEqual([
      { sessionId: bound.foreignSessionID, cwd: process.cwd(), mcpServers: [] },
    ])
    expect(sentParams(logB, "session/prompt")).toEqual([
      { sessionId: bound.foreignSessionID, prompt: [{ type: "text", text: expect.any(String) }] },
    ])
    expect(deliveryRowTexts(promptTexts(logB)[0]!)).toEqual(["nd alpha two"])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignSessionID: bound.foreignSessionID,
      turn: 2,
      phase: "acknowledged",
      sentText: promptTexts(logB)[0]!,
    })
  })

  test("MH-26 continuation load: a drifted replay catalog is detected, restored, and the healed trajectory continues — never resent", async () => {
    const { dir, log, transcript } = recoveryPaths()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
      creationPolicy: { model: "adaptive" },
      journal: (entry) => journal.push(entry),
    })

    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd alpha one")]))).stream)
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }

    // Turn 2 durably accepts then dies mid-flight — accepted-without-settlement.
    const crashed = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd alpha one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd alpha two ND-DIE-AFTER-ACCEPT"),
          ]),
        )
      ).stream,
    )
    expect(partTypes(crashed)).toContain("error")
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 2, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" },
    })

    // Between the crash and the continuation attach the foreign session's
    // recorded catalog drifted: the model facet now reports the wire default
    // instead of the frozen creation-applied value while still advertising
    // adaptive. ADR-014 ADR-A: continuation attach automatically reasserts
    // the frozen model once, lands clean, and continues with new work —
    // never a resend.
    const recorded = JSON.parse(readFileSync(transcript, "utf8")) as {
      sessions: Record<string, { config: { id?: string; currentValue?: string; options?: { value: string }[] }[] }>
    }
    const session = recorded.sessions[bound.foreignSessionID]!
    session.config = session.config.map((option) =>
      option.id === "model" ? { ...option, currentValue: "swe-2-high" } : option,
    )
    writeFileSync(transcript, `${JSON.stringify(recorded)}\n`)

    // The post-crash reconcile already healed and stayed attached to an
    // engine that read the pre-drift catalog. A fresh driver forces the
    // continuation to attach again and observe the drifted transcript.
    await driver.close()
    const driftLog = join(dir, "wire-drift.ndjson")
    const continuation = makeDriver(store, {
      log: driftLog,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
      creationPolicy: { model: "adaptive" },
      journal: (entry) => journal.push(entry),
    })
    const parts = await collect(
      (
        await continuation.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd alpha one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd alpha two ND-DIE-AFTER-ACCEPT"),
            assistantMsg("dying mid-turn 2"),
            userMsg("nd alpha three"),
          ]),
        )
      ).stream,
    )
    expect(partTypes(parts)).not.toContain("error")
    expect(partTypes(parts).at(-1)).toBe("finish")
    expect(sentParams(log, "session/prompt").map(promptText)).toEqual([
      "nd alpha one",
      "nd alpha two ND-DIE-AFTER-ACCEPT",
    ])
    expect(sentParams(driftLog, "session/prompt").map(promptText)).toEqual(["nd alpha three"])
    // One creation write + one automatic attach reassertion — no extra write ran.
    expect(sentMethods(log).filter((method) => method === "session/set_config_option")).toHaveLength(1)
    expect(sentParams(driftLog, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "adaptive" }),
    ])
    expect(journal.filter((entry) => entry.event === "continuation-reassert")).toEqual([
      expect.objectContaining({ facet: "model", outcome: "confirmed" }),
    ])
    const driftEntries = journal.filter((entry) => entry.event === "continuation-drift")
    expect(driftEntries.find((entry) => entry.attach === "load" && entry.verdict === "clean")).toEqual(
      expect.objectContaining({
        verdict: "clean",
        attach: "load",
        foreignSession: bound.foreignSessionID,
        drifts: [],
      }),
    )

    // When the foreign side rejects config writes during attach reassertion,
    // continuation pauses without prompting, and the caller's explicit
    // `restore` write is also rejected (zero prompts).
    const recorded2 = JSON.parse(readFileSync(transcript, "utf8")) as typeof recorded
    const session2 = recorded2.sessions[bound.foreignSessionID]!
    session2.config = session2.config.map((option) =>
      option.id === "model" ? { ...option, currentValue: "swe-2-high" } : option,
    )
    writeFileSync(transcript, `${JSON.stringify(recorded2)}\n`)

    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript, FAKE_ACP_REJECT_SET: "1" },
      journal: (entry) => journalB.push(entry),
    })
    const refused = await collect(
      (
        await driverB.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd alpha one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd alpha two ND-DIE-AFTER-ACCEPT"),
            assistantMsg("dying mid-turn 2"),
            userMsg("nd alpha three"),
            userMsg("nd alpha four"),
          ]),
        )
      ).stream,
    )
    const refusedNotice = errorText(refused)
    expect(refusedNotice).toContain("paused")
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/set_config_option"])

    const stillPaused = await collect(
      (
        await driverB.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd alpha one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd alpha two ND-DIE-AFTER-ACCEPT"),
            assistantMsg("dying mid-turn 2"),
            userMsg("nd alpha three"),
            userMsg(resumeMarker({ pause: pauseNonceOf(refusedNotice), choice: "restore" })),
          ]),
        )
      ).stream,
    )
    expect(errorText(stillPaused)).toContain("paused")
    expect(sentParams(logB, "session/set_config_option")).toHaveLength(2)
    expect(sentParams(logB, "session/prompt")).toEqual([])
    expect(journalB.filter((entry) => entry.event === "continuation-drift").at(0)).toEqual(
      expect.objectContaining({
        verdict: "unconfirmed",
        attach: "load",
        foreignSession: bound.foreignSessionID,
        drifts: [{ facet: "model", frozen: "adaptive", reported: "swe-2-high" }],
      }),
    )
    expect(journalB.filter((entry) => entry.event === "resume-write")).toEqual([
      expect.objectContaining({ facet: "model", requested: "adaptive", outcome: "refused" }),
    ])
    expect(journalB.filter((entry) => entry.event === "reconcile")).toEqual([])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignSessionID: bound.foreignSessionID,
      turn: 3,
      phase: "acknowledged",
      foreignAck: { turn: 3, stopReason: "end_turn" },
    })
    await driver.close()
  })

  test("MH-26 collaborators survive a settings refusal: another child's pending permission ask still settles, cancellation and close resolve", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const { bridge } = stubBridge((call) => ({ kind: "asked", id: call.id }))
    // One driver, one in-process engine: CHILD_B's load reports a catalog
    // that no longer advertises its frozen model — the attach refuses
    // (REQ-HARN-08: an unadvertised frozen value cannot be honoured).
    // CHILD's own session serves normally and its prompt raises a pending
    // permission ask that outlives B's refusal.
    const captured: { events?: AcpEvents } = {}
    const drifted = { sessionId: "foreign-mh26-drifted" }
    const delegatedModes = { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] }
    const catalogOptions = (current: string) => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: current,
        options: [
          { value: "adaptive", name: "Adaptive" },
          { value: "swe-2-high", name: "SWE-2 High" },
        ],
      },
    ]
    const engine = {
      alive: true,
      newSession: async () => ({ sessionId: "foreign-mh26-live", modes: delegatedModes, configOptions: catalogOptions("swe-2-high") }),
      loadSession: async (sid: string) => ({
        modes: delegatedModes,
        configOptions: sid === drifted.sessionId
          ? [{
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "swe-2-high",
            options: [{ value: "swe-2-high", name: "SWE-2 High" }],
          }]
          : catalogOptions("swe-2-high"),
      }),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sid: string) => {
        const outcome = await captured.events?.onPermission?.({
          sessionId: sid,
          toolCall: { toolCallId: "tc-mh26", title: "Gated", kind: "execute", rawInput: { command: "nd-gated" } },
          options: ALLOW_OPTIONS,
        })
        return { stopReason: "end_turn", text: `settled ${String(outcome)}`, thoughts: "" }
      },
      cancel: async () => { },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => { },
    }
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      // Unestablished role: the shell ask falls to the floor and must reach
      // the bridge — a resolved allow-all would auto-allow it and leave no
      // pending ask to survive the sibling drift pause.
      roleScope: async () => ({ kind: "unestablished" }),
      cwd: process.cwd(),
      storage: store,
      spawnEngine: async (input) => {
        captured.events = input.events
        return engine
      },
      permissionBridge: bridge,
      bridgeJournal: (entry) => { if (entry.event !== "session-policy") journal.push(entry) },
    })
    drivers.push(driver)

    // CHILD_B bound earlier under frozen creation provenance: an acknowledged
    // record carrying the model this trajectory froze at creation.
    store.data.set(`bindings/${CHILD_B}`, {
      version: 1,
      childSessionID: CHILD_B,
      foreignSessionID: drifted.sessionId,
      turn: 1,
      phase: "acknowledged",
      digest: "d",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      sentText: "b first",
      consumedInputs: ["msg_b_0", "msg_b_1"],
      creationCatalog: { source: "session/new", model: "adaptive", thinking: "max", observedAt: "2026-10-15T00:00:00.000Z" },
      creationApplied: { model: "adaptive", receipts: { model: { requested: "adaptive", applied: "adaptive", appliedState: "confirmed" } } },
      harness: "devin",
    })

    // CHILD's turn lands a pending ask; B's continuation drift-pauses while
    // that ask is still open — then the ask must still settle on reply.
    const childParts: LanguageModelV3StreamPart[] = []
    const childDone = (async () => {
      const reader = (await driver.doStream(
        callOptions(childHeaders(CHILD, "primary"), [userMsg("gated task")]),
      )).stream.getReader()
      for (; ;) {
        const { done, value } = await reader.read()
        if (done) break
        childParts.push(value)
      }
    })()
    for (let attempt = 0; attempt < 100 && bridge.calls.length === 0; attempt++) await Bun.sleep(5)
    expect(bridge.calls).toHaveLength(1)

    const paused = await collect(
      (
        await driver.doStream(
          {
            prompt: [userMsg("b first"), assistantMsg("pong"), userMsg("b second")],
            headers: childHeaders(CHILD_B, "primary"),
            providerOptions: nativeProviderOptionsNative(
              [userMsg("b first"), assistantMsg("pong"), userMsg("b second")],
              { ids: ["msg_b_0", "msg_b_1", "msg_b_2"] },
            ),
          },
        )
      ).stream,
    )
    expect(partTypes(paused)).toEqual(["stream-start", "error"])

    // The pending ask still settles — the pause never wedged the gate.
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    await childDone
    expect(childParts.at(-1)?.type).toBe("finish")

    // Active stream cancellation also resolves cleanly after a sibling drift pause.
    const cancelStream = (
      await driver.doStream(
        {
          prompt: [userMsg("gated task"), assistantMsg("settled once"), userMsg("cancel me")],
          headers: childHeaders(CHILD, "primary"),
          providerOptions: nativeProviderOptionsNative(
            [userMsg("gated task"), assistantMsg("settled once"), userMsg("cancel me")],
            { ids: ["msg_c_0", "msg_c_1", "msg_c_2"] },
          ),
        },
      )
    ).stream
    const cancelReader = cancelStream.getReader()
    await cancelReader.read()
    for (let attempt = 0; attempt < 100 && bridge.calls.length < 2; attempt++) await Bun.sleep(5)
    await expect(cancelReader.cancel()).resolves.toBeUndefined()

    // Cleanup survives: the marked child stays paused; close settles pending
    // gates, drains evidence, clears catalogs and resolves.
    const inspection = await driver.childInspection(CHILD_B)
    expect(inspection).toMatchObject({ kind: "bound", paused: true, creationApplied: { drift: "refused" } })
    await expect(driver.close()).resolves.toBeUndefined()
  })

  test("MH-14 turnStream flushes unsettled pending and in_progress tool calls with an honest error tool-result before finish and emits zero reasoning parts when no thoughts arrive", async () => {
    const store = memoryStore()
    const captured: { events?: AcpEvents } = {}
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: store,
      spawnEngine: async (input) => {
        const base = await stubSpawn(captured, "foreign-mh14-flush")(input)
        return {
          ...base,
          prompt: async (sid) => {
            input.events.onUpdate?.(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } }, {})
            input.events.onUpdate?.(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "nd-unsettled-read",
              name: "read",
              title: "Read /repo/src/acp.ts",
              kind: "read",
              status: "pending",
              locations: [{ path: "/repo/src/acp.ts" }],
              rawInput: { file_path: "/repo/src/acp.ts", offset: 12, limit: 8 },
            }, {})
            input.events.onUpdate?.(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "nd-unsettled-read",
              status: "in_progress",
            }, {})
            input.events.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn finished early" } }, {})
            return { stopReason: "end_turn", text: "turn finished early", thoughts: "" }
          },
        }
      },
    })
    drivers.push(driver)

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("check unsettled")]))).stream)
    expect(parts.filter((part) => part.type === "reasoning-start" || part.type === "reasoning-delta" || part.type === "reasoning-end")).toEqual([])
    expect(partTypes(parts)).toEqual(["stream-start", "tool-call", "text-start", "text-delta", "text-end", "tool-result", "finish"])
    const toolResult = parts.find((part) => part.type === "tool-result")
    expect(toolResult).toMatchObject({
      type: "tool-result",
      toolCallId: "nd-unsettled-read",
      toolName: "read",
      isError: true,
      result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
    })
    expect(toolResult?.providerMetadata?.["devin"]?.devin).toMatchObject({
      childSessionID: CHILD,
      foreignSessionID: "foreign-mh14-flush",
      turn: 1,
      toolCallId: "nd-unsettled-read",
      foreignToolCallId: "nd-unsettled-read",
      foreignToolName: "read",
      kind: "read",
      title: "Read /repo/src/acp.ts",
      locations: [{ path: "/repo/src/acp.ts" }],
      status: "in_progress",
      rawStatus: "in_progress",
      terminalReason: "turn_end_without_terminal_update",
    })
  })

  test("MH-20: ensureEngine preserves shared engine while a sibling child is mid-admission on authEpoch advance and refreshes eng base across retry closures (A10a)", async () => {
    const store = memoryStore()
    let spawnCount = 0
    let firstEngineClosed = false
    let firstEngineClosedDuringAdmission = false
    let secondEngineAlive = true
    let releaseChildANewSession: (() => void) | undefined
    const childAInNewSession = new Promise<void>((resolve) => {
      releaseChildANewSession = resolve
    })
    let failFirstNewOnEngine2 = false

    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: store,
      retryClock: { now: () => 0, wait: async () => { } },
      assessFailure: ({ error }) =>
        error instanceof AcpError
          ? { delivery: { kind: "rejected", response: error, evidence: "wire-rejected" } }
          : { delivery: { kind: "unknown" } },
      spawnEngine: async () => {
        const idx = ++spawnCount
        return {
          get alive() {
            return idx === 1 ? !firstEngineClosed : idx === 2 ? secondEngineAlive : true
          },
          newSession: async () => {
            if (idx === 1 && firstEngineClosed) {
              firstEngineClosedDuringAdmission = true
              throw new Error("shared engine was closed underneath mid-admission sibling")
            }
            if (idx === 2 && failFirstNewOnEngine2) {
              failFirstNewOnEngine2 = false
              secondEngineAlive = false
              throw new AcpError(-32004, "transient new error", { retryable: true }, "session/new", devinDialect)
            }
            if (idx === 2 && !secondEngineAlive) {
              throw new Error("stale base engine used on newSession retry")
            }
            if (idx === 1 && releaseChildANewSession !== undefined) {
              const r = releaseChildANewSession
              releaseChildANewSession = undefined
              r()
              await Bun.sleep(40)
              if (firstEngineClosed) {
                firstEngineClosedDuringAdmission = true
                throw new Error("shared engine was closed underneath mid-admission sibling")
              }
            }
            return {
              sessionId: `foreign-a10a-${idx}-${Math.random().toString(36).slice(2, 6)}`,
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "ask" }, { id: "accept-edits" }] },
              configOptions: [{ id: "mode", name: "Mode", currentValue: "accept-edits", options: [{ value: "ask", name: "Ask" }, { value: "accept-edits", name: "Accept Edits" }] }],
            }
          },
          loadSession: async () => ({
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "ask" }, { id: "accept-edits" }] },
            configOptions: [{ id: "mode", name: "Mode", currentValue: "accept-edits", options: [{ value: "ask", name: "Ask" }, { value: "accept-edits", name: "Accept Edits" }] }],
          }),
          listSessions: async () => ({ sessions: [] }),
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          prompt: async () => ({ stopReason: "end_turn", text: `ok-from-engine-${idx}`, thoughts: "" }),
          cancel: async () => { },
          close: async () => {
            if (idx === 1) {
              firstEngineClosed = true
            }
          },
        }
      },
    })
    drivers.push(driver)

    // Part 1: Child A is mid-admission (inside newSession) when Child B starts after an authEpoch bump.
    const streamAPromise = driver.doStream(callOptions(childHeaders("ses_child_a10_1", "primary"), [userMsg("task A")]))
    await childAInNewSession
    await store.set("auth-state/devin", {
      v: 1,
      harness: "devin",
      state: "signed-in",
      authEpoch: 2,
      recordedAt: new Date().toISOString(),
    })
    const streamBPromise = driver.doStream(callOptions(childHeaders("ses_child_a10_2", "primary"), [userMsg("task B")]))
    const [resA, resB] = await Promise.all([streamAPromise, streamBPromise])
    const [partsA, partsB] = await Promise.all([collect(resA.stream), collect(resB.stream)])
    expect(firstEngineClosedDuringAdmission).toBe(false)
    expect(spawnCount).toBe(1)
    expect(partsA.some((p) => p.type === "error")).toBe(false)
    expect(partsB.some((p) => p.type === "error")).toBe(false)
    expect(firstEngineClosed).toBe(true)

    // Part 2: When newSession fails retryably and kills engine 2, the retry closure must refresh `base` to engine 3.
    failFirstNewOnEngine2 = true
    const resC = await driver.doStream(callOptions(childHeaders("ses_child_a10_3", "primary"), [userMsg("task C")]))
    const partsC = await collect(resC.stream)
    expect(partsC.some((p) => p.type === "error")).toBe(false)
    expect(spawnCount).toBe(3)
  })

  test("MH-21: authEpoch advance mid-session/new and engine replacement during mode, model, and verified-rejected prompt retries restore the same foreign session before continuing (J-WN-01)", async () => {
    const catalog = (mode = "ask", model = "base") => ({
      sessionId: "foreign-mh21",
      modes: { currentModeId: mode, availableModes: [{ id: "ask" }, { id: "accept-edits" }] },
      configOptions: [
        { id: "mode", name: "Mode", currentValue: mode, options: [{ value: "ask", name: "Ask" }, { value: "accept-edits", name: "Accept Edits" }] },
        { id: "model", name: "Model", currentValue: model, options: [{ value: "base", name: "Base" }, { value: "target", name: "Target" }] },
      ],
    })

    // 1. authEpoch advancing inside a single newSession restores the session on engine 2 before setMode and prompt.
    let selfDriver!: NativeDelegationDriver
    const selfOps: string[] = []
    let selfSpawns = 0
    selfDriver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: memoryStore(),
      spawnEngine: async () => {
        const idx = ++selfSpawns
        let alive = true
        const attached = new Set<string>()
        return {
          get alive() { return alive },
          newSession: async () => {
            selfOps.push(`${idx}:new`)
            attached.add("foreign-mh21")
            await selfDriver.observeAuthEpoch?.(1)
            return catalog()
          },
          loadSession: async (sid) => {
            selfOps.push(`${idx}:load`)
            attached.add(sid)
            return catalog()
          },
          listSessions: async () => ({ sessions: [] }),
          setMode: async (sid) => {
            selfOps.push(`${idx}:mode:${attached.has(sid) ? "attached" : "UNATTACHED"}`)
            if (!attached.has(sid)) throw new AcpError(-32602, "session not attached", undefined, "session/set_mode", devinDialect)
            return {}
          },
          setConfigOption: async () => ({}),
          prompt: async (sid) => {
            selfOps.push(`${idx}:prompt:${attached.has(sid) ? "attached" : "UNATTACHED"}`)
            if (!attached.has(sid)) throw new AcpError(-32602, "session not attached", undefined, "session/prompt", devinDialect)
            return { stopReason: "end_turn", text: "ok", thoughts: "" }
          },
          cancel: async () => { },
          close: async () => { selfOps.push(`${idx}:close`); alive = false },
        }
      },
    })
    drivers.push(selfDriver)
    const selfParts = await collect((await selfDriver.doStream(callOptions(childHeaders("ses_mh21_self", "primary"), [userMsg("task self")]))).stream)
    expect(selfParts.filter((p) => p.type === "error")).toEqual([])
    expect(selfOps).toEqual(["1:new", "1:close", "2:load", "2:mode:attached", "2:prompt:attached"])

    // 2. Engine replacement during mode, model, and verified-rejected prompt retries reattaches via session/load before retrying.
    for (const operation of ["mode", "model", "prompt"] as const) {
      const ops: string[] = []
      let spawns = 0
      const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
        profile: devinProfile,
        roleScope: async () => unrestrictedScope,
        cwd: process.cwd(),
        storage: memoryStore(),
        ...(operation === "model" ? { creationPolicy: { model: "target" } } : {}),
        retryClock: { now: () => 0, wait: async () => { } },
        assessFailure: ({ error }) =>
          error instanceof AcpError
            ? { delivery: { kind: "rejected", response: error, evidence: "scripted rejected before execution" } }
            : { delivery: { kind: "unknown" } },
        spawnEngine: async () => {
          const idx = ++spawns
          let alive = true
          const attached = new Set<string>()
          const check = (op: typeof operation, sid: string) => {
            ops.push(`${idx}:${op}:${attached.has(sid) ? "attached" : "UNATTACHED"}`)
            if (idx === 1 && op === operation) {
              alive = false
              throw new AcpError(
                -32004,
                "scripted rejected then engine exit",
                { retryable: true },
                op === "mode" ? "session/set_mode" : op === "model" ? "session/set_config_option" : "session/prompt",
                devinDialect,
              )
            }
            if (!attached.has(sid)) {
              throw new AcpError(
                -32602,
                "session not attached in this engine",
                undefined,
                op === "mode" ? "session/set_mode" : op === "model" ? "session/set_config_option" : "session/prompt",
                devinDialect,
              )
            }
          }
          return {
            get alive() { return alive },
            newSession: async () => {
              ops.push(`${idx}:new`)
              attached.add("foreign-mh21")
              return catalog(operation === "mode" ? "ask" : "accept-edits")
            },
            loadSession: async (sid) => {
              ops.push(`${idx}:load`)
              attached.add(sid)
              return catalog("accept-edits")
            },
            listSessions: async () => ({ sessions: [] }),
            setMode: async (sid) => { check("mode", sid); return {} },
            setConfigOption: async (sid) => { check("model", sid); return { configOptions: catalog("accept-edits", "target").configOptions } },
            prompt: async (sid) => { check("prompt", sid); return { stopReason: "end_turn", text: "ok", thoughts: "" } },
            cancel: async () => { },
            close: async () => { alive = false },
          }
        },
      })
      drivers.push(driver)
      const parts = await collect((await driver.doStream(callOptions(childHeaders(`ses_mh21_${operation}`, "primary"), [userMsg(`task ${operation}`)]))).stream)
      expect(parts.filter((p) => p.type === "error")).toEqual([])
      expect(spawns).toBe(2)
      expect(ops).toContain("2:load")
      expect(ops).not.toContain(`2:${operation}:UNATTACHED`)
    }
  })

  test("MH-21: failed restoration on replacement engine fails visibly with zero further session/prompt frames and malformed permission options cancel without a native bridge ask (J-WN-01, J-WN-04)", async () => {
    const ops: string[] = []
    let spawns = 0
    const unrecoverableDriver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: memoryStore(),
      retryClock: { now: () => 0, wait: async () => { } },
      assessFailure: ({ error }) =>
        error instanceof AcpError
          ? { delivery: { kind: "rejected", response: error, evidence: "scripted rejected before execution" } }
          : { delivery: { kind: "unknown" } },
      spawnEngine: async () => {
        const idx = ++spawns
        let alive = true
        return {
          get alive() { return alive },
          newSession: async () => {
            ops.push(`${idx}:new`)
            return {
              sessionId: "foreign-unrecoverable",
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            }
          },
          loadSession: async () => {
            ops.push(`${idx}:load`)
            throw new AcpError(-32002, "Session not found in the current GEMINI_HOME", undefined, "session/load", devinDialect)
          },
          listSessions: async () => ({ sessions: [] }),
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          prompt: async () => {
            ops.push(`${idx}:prompt`)
            if (idx === 1) {
              alive = false
              throw new AcpError(-32004, "rejected before execution", { retryable: true }, "session/prompt", devinDialect)
            }
            return { stopReason: "end_turn", text: "unexpected", thoughts: "" }
          },
          cancel: async () => { },
          close: async () => { alive = false },
        }
      },
    })
    drivers.push(unrecoverableDriver)
    const failParts = await collect((await unrecoverableDriver.doStream(callOptions(childHeaders("ses_mh21_unrec", "primary"), [userMsg("task unrec")]))).stream)
    const errMessages = failParts.flatMap((p) => (p.type === "error" ? [String(p.error)] : []))
    expect(errMessages.join("\n")).toMatch(/Session not found in the current GEMINI_HOME/)
    expect(ops).toEqual(["1:new", "1:prompt", "2:load"])

    // J-WN-04: malformed permission options cancel in bridgePermission without invoking bridge.ask.
    let asks = 0
    let capturedEvents: AcpEvents | undefined
    const permDriver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: memoryStore(),
      permissionBridge: {
        ask: async (input) => {
          asks++
          return { kind: "decided", id: input.id, effect: "allow" }
        },
      },
      spawnEngine: async ({ events }) => {
        capturedEvents = events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-perm-mh21",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          loadSession: async () => ({ modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
          listSessions: async () => ({ sessions: [] }),
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          prompt: async () => {
            const r1 = await capturedEvents?.onPermission?.({
              sessionId: "foreign-perm-mh21",
              toolCall: { toolCallId: "bad-1", kind: "read", title: "read" },
              options: undefined,
            })
            const r2 = await capturedEvents?.onPermission?.({
              sessionId: "foreign-perm-mh21",
              toolCall: { toolCallId: "bad-2", kind: "read", title: "read" },
              options: [{ kind: "allow_once" }, { optionId: "   ", kind: "allow_once" }],
            })
            expect(r1).toEqual({ outcome: "cancelled" })
            expect(r2).toEqual({ outcome: "cancelled" })
            return { stopReason: "end_turn", text: "ok", thoughts: "" }
          },
          cancel: async () => { },
          close: async () => { },
        }
      },
    })
    drivers.push(permDriver)
    const permParts = await collect((await permDriver.doStream(callOptions(childHeaders("ses_mh21_perm", "primary"), [userMsg("task perm")]))).stream)
    expect(permParts.filter((p) => p.type === "error")).toEqual([])
    expect(asks).toBe(0)
  })
})

// MH-27 one-pass repair (review finding B): the unestablished-posture
// freeze must round-trip — a persisted `scopePolicy` carrying no agent
// intent decodes back to the policy it wrote, never `corrupt`, so an
// unestablished-admitted child can continue on its frozen record.
describe("MH-27 scope-policy binding decode round-trip (repair)", () => {
  const boundRecord = (scopePolicy?: unknown) => ({
    version: 1,
    harness: "devin",
    childSessionID: CHILD,
    foreignSessionID: "foreign-scope-decode",
    turn: 1,
    phase: "acknowledged",
    digest: "delivered-digest",
    sentText: "delivered turn",
    foreignAck: { turn: 1, stopReason: "end_turn" },
    ...(scopePolicy === undefined ? {} : { scopePolicy }),
  })

  test("an unestablished-posture scopePolicy decodes to ok — the persisted freeze round-trips, never corrupt", () => {
    const read = readSessionBindingDocument(boundRecord({ posture: "unestablished", rules: [], denied: [], complete: false }))
    expect(read.kind).toBe("ok")
  })

  test("an interim unestablished record carrying an empty agent still decodes — the stale field is dropped on read", () => {
    const read = readSessionBindingDocument(boundRecord({ agent: "", posture: "unestablished", rules: [], denied: [], complete: false }))
    expect(read.kind).toBe("ok")
  })

  test("a resolved scopePolicy keeps its agent identity; an empty agent under resolved posture fails closed as corrupt", () => {
    const resolved = {
      posture: "resolved",
      agent: "explore",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
      denied: [],
      complete: true,
    }
    expect(readSessionBindingDocument(boundRecord(resolved)).kind).toBe("ok")
    expect(readSessionBindingDocument(boundRecord({ ...resolved, agent: "" })).kind).toBe("corrupt")
  })

  test("a pre-MH-27 record without scopePolicy decodes unchanged", () => {
    expect(readSessionBindingDocument(boundRecord()).kind).toBe("ok")
  })

  test("an admission without a wired roleScope freezes unestablished and the continuation re-admits on the frozen record — never unreadable", async () => {
    const log = logPath()
    const store = memoryStore()
    // No roleScope port: the honest `unestablished` posture — the surface
    // every pre-MH-27 driver and out-of-lease test double runs.
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      cwd: process.cwd(),
      storage: store,
      spawnEngine: fakeEngineSpawn({
        env: { FAKE_ACP_LOG: log, FAKE_ACP_NATIVE_POLICY: "1", FAKE_ACP_INITIAL_MODE: "accept-edits" },
      }),
    })
    drivers.push(driver)

    const first = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("bind me")]))
    expect((await collect(first.stream)).at(-1)?.type).toBe("finish")
    const persisted = store.data.get(`bindings/${CHILD}`) as { scopePolicy?: Record<string, unknown> }
    expect(persisted.scopePolicy?.posture).toBe("unestablished")
    // The frozen policy carries no agent intent at all — an absent field,
    // never an empty-string identity that decodes back as corrupt.
    expect(persisted.scopePolicy !== undefined && "agent" in persisted.scopePolicy).toBe(false)

    const second = await driver.doStream(
      callOptions(childHeaders(CHILD, "primary"), [userMsg("bind me"), assistantMsg("done"), userMsg("continue")]),
    )
    const parts = await collect(second.stream)
    expect(parts.at(-1)?.type).toBe("finish")
  })

  test("MH-27 S3: readBinding and continuation fail closed as corrupt when scopePolicy.rules[0].provenance is null, empty string, number, or unknown origin, while omitted and valid provenance succeed", async () => {
    const ruleWithProvenance = (provenance: unknown, includeKey = true) => ({
      posture: "resolved",
      agent: "review-role",
      rules: [
        {
          action: "edit",
          resource: "*",
          effect: "deny",
          ...(includeKey ? { provenance } : {}),
        },
      ],
      denied: ["edit"],
      complete: true,
    })

    for (const bad of [null, "", 7, "future-origin"] as const) {
      expect(readSessionBindingDocument(boundRecord(ruleWithProvenance(bad)))).toEqual({ kind: "corrupt" })
    }

    expect(readSessionBindingDocument(boundRecord(ruleWithProvenance(undefined, false))).kind).toBe("ok")
    for (const valid of ["role-or-operator", "host-availability", "session"] as const) {
      const decoded = readSessionBindingDocument(boundRecord(ruleWithProvenance(valid)))
      expect(decoded.kind).toBe("ok")
      if (decoded.kind === "ok" && decoded.binding.kind === "owned-trajectory") {
        expect(decoded.binding.scopePolicy?.rules[0]?.provenance).toBe(valid)
      }
    }

    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })
    const first = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("bind me")]))).stream,
    )
    expect(first.at(-1)?.type).toBe("finish")
    const validPersisted = store.data.get(`bindings/${CHILD}`) as Record<string, unknown>

    for (const bad of [null, "", 7, "future-origin"] as const) {
      store.data.set(`bindings/${CHILD}`, {
        ...validPersisted,
        scopePolicy: ruleWithProvenance(bad),
      })
      expect(await driver.childInspection(CHILD)).toMatchObject({ kind: "corrupt", key: `bindings/${CHILD}` })
      const cont = await collect(
        (
          await driver.doStream(
            callOptions(childHeaders(CHILD, "primary"), [userMsg("bind me"), assistantMsg("pong: bind me"), userMsg("continue")]),
          )
        ).stream,
      )
      expect(partTypes(cont)).toEqual(["stream-start", "error"])
      const err = cont.find((p) => p.type === "error")
      expect(String(err?.type === "error" ? err.error : "")).toContain("unreadable session binding")
    }
    expect(sentParams(log, "session/prompt")).toHaveLength(1)
  })
})


// MH-24 P1 (2026-10-18 wave2 review): a creation admission whose model or
// effort selection the fresh catalog refused must stay refused on the bound
// child — `creationTransportRef` mints only when init admission completed, so
// the refused header can never echo as admitted transport on a later turn.
// The retained bound marker keeps the foreign identity (a later PLAIN
// admission may still continue on foreign defaults — the ND-29 not-a-poison-
// pill contract); a distinct `creationRefusal` marker blocks the record after
// a non-catalog init failure (deferred policy errors, transport faults,
// half-applied writes) so a failed initialization can never re-present as an
// allowed continuation. MH-27 P1 (same round): the child-only lifecycle
// admits verified native children only — a `primary` admission whose session
// row carries no genuine parent refuses before `bindings/<sessionID>` exists
// and before any engine spawn.
describe("MH-24/MH-27 admission-state guards", () => {
  test("a catalog-refused creation header never echoes — the bound retry refuses late-selection with zero foreign effects and the record keeps no transport ref", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })
    const headers = { ...childHeaders(CHILD, "primary"), "x-steward-model-id": "ghost-model" }

    const first = await collect(
      (await driver.doStream(callOptions(headers, [userMsg("first task")]))).stream,
    )
    expect(partTypes(first)).toEqual(["stream-start", "error"])
    // Clean catalog refusal: the bound marker keeps the foreign identity —
    // but the refused selection is not an admitted transport ref and the
    // record carries no failure mark either (the child stays usable).
    const retained = bindingAt(store, CHILD)
    expect(retained).toEqual(expect.objectContaining({ phase: "bound", turn: 0 }))
    expect(retained?.creationTransportRef).toBeUndefined()
    expect(retained?.creationRefusal).toBeUndefined()
    expect(sentParams(log, "session/prompt")).toEqual([])

    // The same refused header on the bound child is still unadvertised —
    // the shared resolver names the refusal BEFORE any write; the bound
    // trajectory stays exactly as it was, never an echo-NOOP that skipped
    // validation.
    const second = await collect(
      (await driver.doStream(callOptions(headers, [userMsg("first task")]))).stream,
    )
    expect(partTypes(second)).toEqual(["stream-start", "error"])
    const error = second.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("ghost-model")
    expect(String(error?.type === "error" ? error.error : "")).toContain("unadvertised-model")
    expect(sentParams(log, "session/set_config_option")).toEqual([])
    expect(sentParams(log, "session/prompt")).toEqual([])
    const rebound = bindingAt(store, CHILD)
    expect(rebound?.creationTransportRef).toBeUndefined()
    expect(rebound?.creationRefusal).toBeUndefined()
  })

  test("an admitted creation header still echoes as transport — the ref mints on admission and the bound retry continues with zero writes", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })
    // `swe-2-high#medium` asks the carrier row's own facet for `medium`
    // against its `max` default: an exact facet claim — one confirmed
    // creation write; the verbatim header is the ref.
    const headers = { ...childHeaders(CHILD, "primary"), "x-steward-model-id": "swe-2-high#medium" }

    const first = await collect(
      (await driver.doStream(callOptions(headers, [userMsg("first task")]))).stream,
    )
    expect(first.at(-1)?.type).toBe("finish")
    expect(bindingAt(store, CHILD)?.creationTransportRef).toBe("swe-2-high#medium")

    const second = await collect(
      (
        await driver.doStream(
          callOptions(headers, [userMsg("first task"), assistantMsg("pong: first task"), userMsg("continue")]),
        )
      ).stream,
    )
    expect(second.at(-1)?.type).toBe("finish")
    expect(sentParams(log, "session/prompt")).toHaveLength(2)
    // The exact facet claim writes `medium` once at creation; the bound retry
    // re-resolves the same selection and adds zero further writes.
    expect(sentParams(log, "session/set_config_option")).toEqual([
      { sessionId: expect.any(String), configId: "thought_level", value: "medium" },
    ])
  })

  test("a deferred policy-read failure marks the bound record — foreign identity preserved, the next admission pauses with zero foreign effects", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, {
      log,
      creationPolicy: () => {
        throw new Error("claim-missing for ses_child — the verified policy claim was already consumed")
      },
    })

    const first = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first task")]))).stream,
    )
    expect(partTypes(first)).toEqual(["stream-start", "error"])
    const error = first.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("claim-missing")
    // The deferred fault keeps the engine/session ordering: the bound
    // record persists its foreign identity AND the admission-validity
    // mark — a failed initialization can never re-present as allowed.
    expect(sentMethods(log)).toEqual(["initialize", "session/new"])
    const retained = bindingAt(store, CHILD)
    expect(retained).toEqual(expect.objectContaining({ phase: "bound", turn: 0 }))
    expect(retained?.creationRefusal).toEqual(expect.stringContaining("claim-missing"))
    expect(retained?.creationTransportRef).toBeUndefined()

    const second = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first task")]))).stream,
    )
    expect(partTypes(second)).toEqual(["stream-start", "error"])
    const secondError = second.find((part) => part.type === "error")
    expect(String(secondError?.type === "error" ? secondError.error : "")).toContain("creation admission failed")
    // Paused before any foreign effect: no second session/new, no load, no prompt.
    expect(sentMethods(log)).toEqual(["initialize", "session/new"])
  })

  test("a mid-init write fault marks the record — the next admission pauses on the recorded refusal with zero foreign effects", async () => {
    const log = logPath()
    const store = memoryStore()
    // `swe-1-7-lightning-medium` is advertised but not current — the slot
    // resolves to a real set_config_option write, which the fake engine
    // rejects as a transport/RPC fault (not a catalog refusal). The bound
    // record already persisted when the write ran.
    const driver = makeDriver(store, {
      log,
      env: { FAKE_ACP_REJECT_SET: "1" },
      creationPolicy: () => ({ model: "swe-1-7-lightning-medium" }),
    })

    const first = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first task")]))).stream,
    )
    expect(partTypes(first)).toEqual(["stream-start", "error"])
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/set_config_option"])
    // The failed initialization stays recorded on the genuine bound record —
    // foreign identity preserved, admission validity distinct from existence.
    const retained = bindingAt(store, CHILD)
    expect(retained).toEqual(expect.objectContaining({ phase: "bound", turn: 0 }))
    expect(retained?.creationRefusal).toEqual(expect.stringContaining("fake rejects"))
    expect(retained?.creationTransportRef).toBeUndefined()

    const second = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first task")]))).stream,
    )
    expect(partTypes(second)).toEqual(["stream-start", "error"])
    const error = second.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("creation admission failed")
    // Paused before any foreign effect: no second session/new, no load, no prompt.
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/set_config_option"])
  })

  // NBR-02 (decision 114): a parentless session row (main session or fork)
  // admits through the same driver path as a verified child — the durable
  // record lands at `root-bindings/<sessionID>` with the same version-1
  // shape; `bindings/<childSessionID>` stays child-only.
  test("a parentless session row admits and persists at root-bindings/<sessionID> — nothing at bindings/<sessionID>", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, sessionParentage: async () => ({ kind: "root" }) })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("root task")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(store.data.get(`root-bindings/${CHILD}`)).toMatchObject({
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      turn: 1,
      phase: "acknowledged",
    })
    expect(bindingAt(store, CHILD)).toBeUndefined()
  })

  test("an unverifiable parentage read refuses fail-closed — no synthesized child admit, zero foreign effects", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, sessionParentage: async () => ({ kind: "unknown", reason: "session row absent" }) })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("unverifiable task")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("parentage")
    expect(sentMethods(log)).toEqual([])
    expect(bindingAt(store, CHILD)).toBeUndefined()
    expect(store.data.get(`root-bindings/${CHILD}`)).toBeUndefined()
  })

  // NBR-02 (decision 114): a bound root row reconciles exactly like a
  // child's — a sent-not-acknowledged record at `root-bindings/<id>` gets
  // the load probe, the ambiguous pause and verbatim preservation.
  test("a bound sent-not-acked root record reconciles like a child — load probe, ambiguous pause, record preserved", async () => {
    const log = logPath()
    const store = memoryStore()
    const seed = {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: "fs_orphan",
      turn: 1,
      phase: "sent",
      digest: "d0",
      sentText: "first task",
      foreignAck: null,
      consumedInputs: ["msg_seed"],
    }
    store.data.set(`root-bindings/${CHILD}`, seed)
    const driver = makeDriver(store, { log, sessionParentage: async () => ({ kind: "root" }) })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("ambiguous")
    // The reconcile probe ran on the stored foreign session — never a
    // session/new, never a prompt resend.
    expect(sentMethods(log)).toEqual(["initialize", "session/load"])
    expect(sentParams(log, "session/load")).toEqual([{ sessionId: "fs_orphan", cwd: process.cwd(), mcpServers: [] }])
    expect(store.data.get(`root-bindings/${CHILD}`)).toEqual(seed)
    expect(bindingAt(store, CHILD)).toBeUndefined()
  })

  test("a bound acknowledged row under an unverifiable parentage read refuses before attach — fail closed", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: "fs_orphan_2",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_seed"],
    })
    const driver = makeDriver(store, { log, sessionParentage: async () => ({ kind: "unknown", reason: "session read failed: host row absent" }) })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("parentage")
    expect(sentMethods(log)).toEqual([])
  })

  test("a bound row under a verified child still continues — the parentage read admits genuine children", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: "fs_genuine",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_seed"],
    })
    const driver = makeDriver(store, { log })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue"), assistantMsg("a"), userMsg("more")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentMethods(log)).toContain("session/prompt")
  })
})

// NBR-02 slice 1 (decision 114): parentless sessions — main sessions and
// forks — admit through the same driver path as verified children and
// persist the same version-1 binding document at `root-bindings/<id>`;
// `bindings/<id>` stays child-only (ADR-008). A pre-42c2096 legacy row
// under `bindings/<rootId>` naming that exact session and harness is
// adopted once by copy; a corrupt or foreign/naming-mismatch legacy row
// refuses visibly rather than mint a second trajectory beside it.
describe("NBR-02 root-bindings admission (decision 114)", () => {
  const rootParentage = { kind: "root" } as const

  test("a second turn on the same root session resumes the stored foreign session — no second session/new", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, sessionParentage: async () => rootParentage })

    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first root turn")]))).stream)
    const bound = store.data.get(`root-bindings/${CHILD}`) as { foreignSessionID: string }
    const parts = await collect(
      (await driver.doStream(
        callOptions(childHeaders(CHILD, "primary"), [userMsg("first root turn"), assistantMsg("done"), userMsg("second root turn")]),
      )).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"])
    expect(sentParams(log, "session/prompt").at(-1)).toEqual({
      sessionId: bound.foreignSessionID,
      prompt: [{ type: "text", text: expect.any(String) }],
    })
    expect(deliveryRowTexts(promptTexts(log).at(-1)!)).toEqual(["second root turn"])
  })

  test("a bound root record resumes after a driver restart — session/load on the stored foreign session, no session/new", async () => {
    const logA = logPath()
    const store = memoryStore()
    const driverA = makeDriver(store, { log: logA, sessionParentage: async () => rootParentage })
    await collect((await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first root turn")]))).stream)
    const foreignSessionID = (store.data.get(`root-bindings/${CHILD}`) as { foreignSessionID: string }).foreignSessionID
    await driverA.close()

    const logB = logPath()
    const driverB = makeDriver(store, { log: logB, sessionParentage: async () => rootParentage })
    const parts = await collect(
      (await driverB.doStream(
        callOptions(childHeaders(CHILD, "primary"), [userMsg("first root turn"), assistantMsg("done"), userMsg("second root turn")]),
      )).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/prompt"])
    expect(sentParams(logB, "session/load")).toEqual([{ sessionId: foreignSessionID, cwd: process.cwd(), mcpServers: [] }])
  })

  test("a legacy bindings/<rootId> row naming this session and harness is adopted into root-bindings/ once — legacy row untouched", async () => {
    const log = logPath()
    const store = memoryStore()
    const legacy = {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: "fs_legacy",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_seed"],
    }
    store.data.set(`bindings/${CHILD}`, legacy)
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      sessionParentage: async () => rootParentage,
      journal: (entry) => journal.push(entry),
    })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    // Resumed on the legacy foreign session — no replacement session/new.
    expect(sentMethods(log)).toEqual(["initialize", "session/load", "session/prompt"])
    expect(sentParams(log, "session/load")).toEqual([{ sessionId: "fs_legacy", cwd: process.cwd(), mcpServers: [] }])
    expect(journal.some((entry) => entry.event === "adopted-legacy-root-binding" && entry.session === CHILD)).toBe(true)
    expect(store.data.get(`root-bindings/${CHILD}`)).toMatchObject({ childSessionID: CHILD, foreignSessionID: "fs_legacy", turn: 2 })
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(legacy)
  })

  test("the adoption write copies the stored legacy row verbatim — decoder defaults and dropped fields never enter it", async () => {
    const log = logPath()
    const store = memoryStore()
    // A pre-harness-field row: `harness` absent (the decoder supplies
    // "devin" at read time only), an unmapped extra field on the row and
    // inside foreignAck — all three must survive the copy untouched.
    const legacy = {
      version: 1,
      childSessionID: CHILD,
      foreignSessionID: "fs_legacy",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn", echoCursor: "wire-cursor-9" },
      consumedInputs: ["msg_seed"],
      preMigrationNote: "written by a pre-42c2096 build",
    }
    store.data.set(`bindings/${CHILD}`, legacy)
    const sets: Array<{ readonly key: string; readonly value: unknown }> = []
    const recording: MemoryStore = {
      data: store.data,
      get: store.get,
      set: async (key, value) => {
        sets.push({ key, value })
        await store.set(key, value)
      },
      remove: store.remove,
    }
    const driver = makeDriver(recording, { log, sessionParentage: async () => rootParentage })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    const adoptWrite = sets.find((write) => write.key === `root-bindings/${CHILD}`)
    expect(adoptWrite?.value).toEqual(legacy)
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(legacy)
    expect(store.data.get(`root-bindings/${CHILD}`)).toMatchObject({ childSessionID: CHILD, foreignSessionID: "fs_legacy", turn: 2 })
  })

  test("a legacy bindings/<rootId> row naming another session refuses visibly — zero foreign effects, nothing written", async () => {
    const log = logPath()
    const store = memoryStore()
    const legacy = {
      version: 1,
      harness: "devin",
      childSessionID: "ses_someone_else",
      foreignSessionID: "fs_legacy",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_seed"],
    }
    store.data.set(`bindings/${CHILD}`, legacy)
    const driver = makeDriver(store, { log, sessionParentage: async () => rootParentage })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain(`bindings/${CHILD}`)
    expect(sentMethods(log)).toEqual([])
    expect(store.data.get(`root-bindings/${CHILD}`)).toBeUndefined()
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(legacy)
  })

  test("a corrupt legacy bindings/<rootId> row refuses visibly naming the key — zero foreign effects", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, { version: 99, note: "not a v1 binding" })
    const driver = makeDriver(store, { log, sessionParentage: async () => rootParentage })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("root task")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain(`bindings/${CHILD}`)
    expect(sentMethods(log)).toEqual([])
    expect(store.data.get(`root-bindings/${CHILD}`)).toBeUndefined()
  })

  test("a legacy bindings/<rootId> row stamped with a foreign harness is preserved under the root key and pauses named when no verified transcript can seed the switch", async () => {
    const log = logPath()
    const store = memoryStore()
    const legacy = {
      version: 1,
      harness: "antigravity",
      childSessionID: CHILD,
      foreignSessionID: "fs_legacy",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_seed"],
    }
    store.data.set(`bindings/${CHILD}`, legacy)
    const driver = makeDriver(store, { log, sessionParentage: async () => rootParentage })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    expect(errorText(parts)).toContain("harness takeover")
    expect(errorText(parts)).toContain("no verified transcript")
    expect(sentMethods(log)).toEqual([])
    // The legacy foreign row is preserved by migrating it to the canonical
    // root key; the switch itself never starts or overwrites a trajectory.
    expect(store.data.get(`root-bindings/${CHILD}`)).toEqual(legacy)
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(legacy)
    expect([...store.data.keys()].sort()).toEqual([`bindings/${CHILD}`, `root-bindings/${CHILD}`].sort())
    expect(store.data.get(`switched-out/${CHILD}/antigravity/${legacy.foreignSessionID}`)).toBeUndefined()
    expect(store.data.get(`switched-out/${CHILD}/antigravity`)).toBeUndefined()
  })

  test("a corrupt root-bindings/<id> row refuses admission visibly naming the key — zero foreign effects", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`root-bindings/${CHILD}`, { version: 99, note: "not a v1 binding" })
    const driver = makeDriver(store, { log, sessionParentage: async () => rootParentage })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("root task")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain(`root-bindings/${CHILD}`)
    expect(sentMethods(log)).toEqual([])
    expect(store.data.get(`bindings/${CHILD}`)).toBeUndefined()
  })

  test("a fresh driver's second admission never re-adopts — the root record read wins and the legacy row stays a read-only source", async () => {
    const logA = logPath()
    const store = memoryStore()
    const legacy = {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: "fs_legacy",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_seed"],
    }
    store.data.set(`bindings/${CHILD}`, legacy)
    const journalA: Record<string, unknown>[] = []
    const driverA = makeDriver(store, {
      log: logA,
      sessionParentage: async () => rootParentage,
      journal: (entry) => journalA.push(entry),
    })
    await collect(
      (await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(journalA.filter((entry) => entry.event === "adopted-legacy-root-binding")).toHaveLength(1)
    await driverA.close()

    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB,
      sessionParentage: async () => rootParentage,
      journal: (entry) => journalB.push(entry),
    })
    const parts = await collect(
      (await driverB.doStream(
        callOptions(childHeaders(CHILD, "primary"), [userMsg("continue"), assistantMsg("done"), userMsg("again")]),
      )).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    expect(journalB.some((entry) => entry.event === "adopted-legacy-root-binding")).toBe(false)
    expect(sentMethods(logB)).toEqual(["initialize", "session/load", "session/prompt"])
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(legacy)
    expect(store.data.get(`root-bindings/${CHILD}`)).toMatchObject({ childSessionID: CHILD, foreignSessionID: "fs_legacy" })
  })

  test("an existing root-bindings record still refuses when the parentage read is unknown — record preserved, zero effects", async () => {
    const log = logPath()
    const store = memoryStore()
    const bound = {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: "fs_orphan",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_seed"],
    }
    store.data.set(`root-bindings/${CHILD}`, bound)
    const driver = makeDriver(store, { log, sessionParentage: async () => ({ kind: "unknown", reason: "session read failed: host row absent" }) })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("parentage")
    expect(sentMethods(log)).toEqual([])
    expect(store.data.get(`root-bindings/${CHILD}`)).toEqual(bound)
  })

  test("a fork gets its own fresh binding at root-bindings/<forkId> — the parent's foreign session and record are never reused", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, sessionParentage: async () => rootParentage })

    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("root turn")]))).stream)
    const rootRecord = store.data.get(`root-bindings/${CHILD}`)

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD_B, "primary"), [userMsg("forked turn")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt", "session/new", "session/prompt"])
    const forkRecord = store.data.get(`root-bindings/${CHILD_B}`) as { foreignSessionID?: string; turn?: number }
    expect(forkRecord).toMatchObject({ childSessionID: CHILD_B, turn: 1 })
    expect(forkRecord.foreignSessionID).not.toBe((rootRecord as { foreignSessionID: string }).foreignSessionID)
    expect(store.data.get(`root-bindings/${CHILD}`)).toEqual(rootRecord)
    expect(store.data.get(`bindings/${CHILD_B}`)).toBeUndefined()
  })

  test("a root session under a deny rule with zero coverage refuses scoped-role-uncovered before any foreign effect", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, {
      log,
      sessionParentage: async () => rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*", effect: "deny" },
        ],
      }),
    })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("root task")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "text-start", "text-delta", "text-end", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("restricted action classes [read]")
    expect(parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")).toContain(
      "restricted action classes [read]",
    )
    expect(sentMethods(log)).toEqual([])
    expect(store.data.get(`root-bindings/${CHILD}`)).toBeUndefined()
    expect(store.data.get(`bindings/${CHILD}`)).toBeUndefined()
  })

  test("a root session under an ask-only restriction with zero coverage refuses before any foreign effect — effective ask is intent, never an allow", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, {
      log,
      sessionParentage: async () => rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*", effect: "ask" },
        ],
      }),
    })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("root task")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "text-start", "text-delta", "text-end", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("restricted action classes [read]")
    expect(parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")).toContain(
      "restricted action classes [read]",
    )
    expect(sentMethods(log)).toEqual([])
    expect(store.data.get(`root-bindings/${CHILD}`)).toBeUndefined()
    expect(store.data.get(`bindings/${CHILD}`)).toBeUndefined()
  })

  test("one writer per foreign trajectory: a second admission on the same root while the first is mid-admission refuses", async () => {
    const log = logPath()
    const store = memoryStore()
    let releaseParentage: () => void = () => { }
    const held = new Promise<void>((resolve) => { releaseParentage = resolve })
    const driver = makeDriver(store, {
      log,
      sessionParentage: async () => {
        await held
        return rootParentage
      },
    })

    const first = driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first root turn")]))
    for (let i = 0; i < 200 && driver.inFlightClaim(CHILD) !== "admission"; i++) await Bun.sleep(5)
    expect(driver.inFlightClaim(CHILD)).toBe("admission")

    const second = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("second root turn")]))).stream,
    )
    expect(partTypes(second)).toEqual(["stream-start", "error"])
    const error = second.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("admission in progress")

    releaseParentage()
    const firstParts = await collect((await first).stream)
    expect(firstParts.at(-1)?.type).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
    expect(store.data.get(`root-bindings/${CHILD}`)).toMatchObject({ childSessionID: CHILD, turn: 1 })
  })
})

// NBR-02 review repair (F1, mirrors the MH-24 durable marker in 1506fd1):
// the first bound row persists `creationAdmission:"pending"`; only completed
// init admission writes `admitted` (the same write that mints the transport
// ref) and only a clean catalog refusal writes `refused`. An interrupted row
// pauses every later admission — before attach, load, prompt or any foreign
// effect — and `childInspection` reports it paused, same lifetime and cold
// restart alike. A pre-repair row without the field keeps admitting (legacy).
describe("NBR-02 repair: durable creation-admission outcome (F1)", () => {
  test("an interrupted init leaves a durable pending row that pauses every later admission — before any foreign effect, across a driver restart", async () => {
    const logA = logPath()
    const store = memoryStore()
    // Crash window: the first bound row lands, then every subsequent write
    // of that key is lost — the terminal outcome write never lands.
    let writes = 0
    const crashing: MemoryStore = {
      data: store.data,
      get: store.get,
      set: async (key, value) => {
        if (key === `bindings/${CHILD}` && ++writes > 1) throw new Error("crash: terminal outcome write lost")
        await store.set(key, value)
      },
      remove: store.remove,
    }
    const driverA = makeDriver(crashing, { log: logA })
    const first = await collect(
      (await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first task")]))).stream,
    )
    expect(partTypes(first)).toEqual(["stream-start", "error"])
    const retained = store.data.get(`bindings/${CHILD}`) as Record<string, unknown>
    expect(retained).toMatchObject({ childSessionID: CHILD, phase: "bound", turn: 0, creationAdmission: "pending" })
    expect(retained.creationTransportRef).toBeUndefined()
    await driverA.close().catch(() => { })

    // Cold restart: the pending row pauses before attach, load, prompt or
    // any foreign effect — interrupted init never re-presents as admitted.
    const logB = logPath()
    const driverB = makeDriver(store, { log: logB })
    const second = await collect(
      (await driverB.doStream(
        callOptions(childHeaders(CHILD, "primary"), [userMsg("first task"), assistantMsg("a"), userMsg("retry")]),
      )).stream,
    )
    expect(partTypes(second)).toEqual(["stream-start", "error"])
    const error = second.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("creation admission never completed")
    expect(sentMethods(logB)).toEqual([])
    // Inspection reads the pending row as paused — visibly non-admitted.
    const inspection = await driverB.childInspection(CHILD)
    expect(inspection.kind).toBe("bound")
    if (inspection.kind === "bound") expect(inspection.paused).toBe(true)
  })

  test("a clean catalog refusal lands a durable refused outcome — the record stays usable for plain continuation, never read as interrupted", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })

    const first = await collect(
      (await driver.doStream(callOptions({
        ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "swe-unadvertised-9",
      }, [userMsg("first task")]))).stream,
    )
    expect(partTypes(first)).toEqual(["stream-start", "error"])
    const refused = store.data.get(`bindings/${CHILD}`) as Record<string, unknown>
    expect(refused).toMatchObject({ childSessionID: CHILD, phase: "bound", turn: 0, creationAdmission: "refused" })
    expect(refused.creationRefusal).toBeUndefined()

    // A refused row is a terminal outcome, not an interruption: a plain
    // continuation attaches and admits — it does not pause as pending.
    const second = await collect(
      (await driver.doStream(
        callOptions(childHeaders(CHILD, "primary"), [userMsg("first task"), assistantMsg("a"), userMsg("continue plainly")]),
      )).stream,
    )
    expect(second.at(-1)?.type).toBe("finish")
    // The stored foreign session resumes — no second session/new.
    expect(sentParams(log, "session/new")).toHaveLength(1)
  })

  // CS-TEST-03: the public `model[#variant]` grammar is composite and literal
  // — an empty id, an empty variant tail, or a second `#` is malformed, not a
  // caller typo to coerce. Each shape refuses inside creation admission as a
  // typed `CreationAdmissionRefusal`, journals one `model-reject` row naming
  // the raw selection, and sends no prompt.
  test("a malformed explicit selection is a typed creation refusal with its model-reject journal row", async () => {
    for (const selection of ["#high", "model#", "a#b#c"]) {
      const log = logPath()
      const store = memoryStore()
      const journal: Record<string, unknown>[] = []
      const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })
      const parts = await collect(
        (await driver.doStream(callOptions({
          ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: selection,
        }, [userMsg("first task")]))).stream,
      )
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      const failure = parts.find((part) => part.type === "error")
      expect(failure?.type === "error" ? failure.error : undefined).toBeInstanceOf(CreationAdmissionRefusal)
      expect(String(failure?.type === "error" ? failure.error : "")).toContain(
        `model '${selection}' requested for child ${CHILD} failed creation admission — malformed-selection`,
      )
      expect(journal.filter((entry) => entry.event === "model-reject")).toEqual([
        expect.objectContaining({ childSession: CHILD, requested: selection, reason: "malformed-selection" }),
      ])
      expect(sentParams(log, "session/prompt")).toHaveLength(0)
    }
  })

  test("a completed init lands the durable admitted outcome — the first bound row never reads back as pending", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first task")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    const bound = store.data.get(`bindings/${CHILD}`) as Record<string, unknown>
    expect(bound).toMatchObject({ childSessionID: CHILD, turn: 1, creationAdmission: "admitted" })
  })
})

// NBR-02 review repair (F3): the in-memory admitted-key cache records a
// session's keyspace only after the row validates — including a successful
// legacy adoption write. A refused admission never pins the selected
// namespace, so a corrupt or mismatched legacy row keeps surfacing as
// corrupt at the exact offending key rather than collapsing into unbound.
describe("NBR-02 repair: admitted-key cache and corrupt-row diagnostics (F3)", () => {
  const rootParentage = { kind: "root" } as const

  test("a refused corrupt legacy row keeps its exact key in diagnostics — inspection reports corrupt on the same driver and cold restart, never unbound", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, { version: 99, note: "not a v1 binding" })
    const driver = makeDriver(store, { log, sessionParentage: async () => rootParentage })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("root task")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain(`bindings/${CHILD}`)

    // Same lifetime: the refused admission must not pin `root-bindings/` —
    // the actual corrupt row at `bindings/` still reports corrupt.
    expect((await driver.childInspection(CHILD)).kind).toBe("corrupt")
    expect((await driver.childCheckpoint(CHILD)).kind).toBe("corrupt")
    await driver.close()

    // Cold restart: corruption survives — the probe names the same row.
    const driverB = makeDriver(store, { log: logPath(), sessionParentage: async () => rootParentage })
    expect((await driverB.childInspection(CHILD)).kind).toBe("corrupt")
    expect((await driverB.childCheckpoint(CHILD)).kind).toBe("corrupt")
  })

  test("a mismatched legacy row refuses with the same corrupt diagnostics — the offending bindings/ key, never an adopted root row", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "devin",
      childSessionID: "ses_someone_else",
      foreignSessionID: "fs_legacy",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_seed"],
    })
    const driver = makeDriver(store, { log, sessionParentage: async () => rootParentage })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain(`bindings/${CHILD}`)
    expect((await driver.childInspection(CHILD)).kind).toBe("corrupt")
    expect((await driver.childCheckpoint(CHILD)).kind).toBe("corrupt")
  })

  test("a successfully adopted root binding records the root key — inspection reads bound under root-bindings/, the legacy row untouched", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: "fs_legacy",
      turn: 1,
      phase: "acknowledged",
      digest: "d0",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_seed"],
    })
    const driver = makeDriver(store, { log, sessionParentage: async () => rootParentage })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("continue")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    const inspection = await driver.childInspection(CHILD)
    expect(inspection.kind).toBe("bound")
    if (inspection.kind === "bound") expect(inspection.foreignSessionID).toBe("fs_legacy")
  })
})

// ---------------------------------------------------------------------------
// NBR-06 — Transcript history seeding (decision 115): fork admission and idle
// cross-Harness/cross-model switches create a fresh foreign trajectory and seed
// the verified ordered host context exactly once. Driver-level coverage on
// literal consumed stamps; the real hook seam lives in
// test/native-input-delivery.test.ts.
// ---------------------------------------------------------------------------

// A literal consumed stamp — the transported record the real context hook
// mints, history included. `rows`/`history` keep the host's own row kinds.
const seededStamp = (
  rows: readonly { readonly id: string; readonly kind: "user" | "other" | "foreign-notice"; readonly text: string }[],
  history: readonly HistoryRow[] | "invalid",
): Record<string, unknown> => ({
  v: 1,
  rows,
  system: [],
  evidence: "verified",
  role: { agent: "devin-delegate", system: "", updates: [] },
  history,
})

const promptTexts = (path: string): string[] =>
  sentParams(path, "session/prompt").flatMap((params) =>
    Array.isArray(params.prompt) ? (params.prompt as readonly { type?: string; text?: string }[]).flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : [])) : [],
  )

const seededCall = (
  sessionID: string,
  prompt: LanguageModelV3Message[],
  stamp: Record<string, unknown>,
  model?: string,
): LanguageModelV3CallOptions => ({
  prompt,
  headers: {
    ...childHeaders(sessionID, "primary"),
    ...(model === undefined ? {} : { [NATIVE_DELEGATION_MODEL_HEADER]: model }),
  },
  providerOptions: { "devin": { [NATIVE_CONSUMED_KEY]: stamp } as JSONObject },
})

describe("NBR-06 transcript history seeding (driver seam)", () => {
  test("a root-session fork binds at root-bindings/<id> and seeds the verified transcript exactly once", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, sessionParentage: async () => ({ kind: "root" }) })

    const prompt = [userMsg("earlier question"), assistantMsg("earlier answer"), userMsg("fresh input")]
    const stamp = seededStamp(
      [
        { id: "msg_f01_1", kind: "user", text: "earlier question" },
        { id: "msg_f01_2", kind: "other", text: "earlier answer" },
        { id: "msg_f01_3", kind: "user", text: "fresh input" },
      ],
      [
        { id: "msg_f01_1", kind: "user", text: "earlier question" },
        { id: "msg_f01_2", kind: "assistant", text: "earlier answer" },
        { id: "msg_f01_3", kind: "user", text: "fresh input" },
      ],
    )
    const parts = await collect((await driver.doStream(seededCall(CHILD, prompt, stamp))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    const seed = promptTexts(log)[0] ?? ""
    expect(seed.indexOf("earlier question")).toBeGreaterThanOrEqual(0)
    expect(seed.indexOf("earlier answer")).toBeGreaterThan(seed.indexOf("earlier question"))
    expect(seed.indexOf("fresh input")).toBeGreaterThan(seed.indexOf("earlier answer"))
    const bound = store.data.get(`root-bindings/${CHILD}`) as { turn: number; consumedInputs: readonly string[]; foreignSessionID: string }
    expect(bound).toMatchObject({ turn: 1, consumedInputs: ["msg_f01_1", "msg_f01_2", "msg_f01_3"] })

    // Second turn: only the novel id delivers; seeded history is never re-sent.
    const prompt2 = [...prompt, userMsg("next input")]
    const stamp2 = seededStamp(
      [
        { id: "msg_f01_1", kind: "user", text: "earlier question" },
        { id: "msg_f01_2", kind: "other", text: "earlier answer" },
        { id: "msg_f01_3", kind: "user", text: "fresh input" },
        { id: "msg_f01_4", kind: "user", text: "next input" },
      ],
      [
        { id: "msg_f01_1", kind: "user", text: "earlier question" },
        { id: "msg_f01_2", kind: "assistant", text: "earlier answer" },
        { id: "msg_f01_3", kind: "user", text: "fresh input" },
        { id: "msg_f01_4", kind: "user", text: "next input" },
      ],
    )
    const parts2 = await collect((await driver.doStream(seededCall(CHILD, prompt2, stamp2))).stream)
    expect(parts2.at(-1)?.type).toBe("finish")
    const delivered = promptTexts(log)
    expect(delivered).toHaveLength(2)
    expect(delivered[0]).toBe(seed)
    expect(deliveryRowTexts(delivered[1]!)).toEqual(["next input"])
    expect(store.data.get(`root-bindings/${CHILD}`)).toMatchObject({
      turn: 2,
      consumedInputs: ["msg_f01_1", "msg_f01_2", "msg_f01_3", "msg_f01_4"],
    })
  })

  test("an idle explicit model switch (ND-54) applies in place on the bound trajectory — one confirmed write, the prior binding's cursor continues, never mutes", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })

    const first = seededStamp(
      [{ id: "msg_u1", kind: "user", text: "u1" }],
      [{ id: "msg_u1", kind: "user", text: "u1" }],
    )
    await collect((await driver.doStream(seededCall(CHILD, [userMsg("u1")], first))).stream)
    const boundSid = (store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }).foreignSessionID

    const second = seededStamp(
      [
        { id: "msg_u1", kind: "user", text: "u1" },
        { id: "msg_u2", kind: "user", text: "u2" },
      ],
      [
        { id: "msg_u1", kind: "user", text: "u1" },
        { id: "msg_u2", kind: "user", text: "u2" },
      ],
    )
    const parts = await collect((await driver.doStream(seededCall(CHILD, [userMsg("u1"), userMsg("u2")], second, "claude-opus-5-5-medium"))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    const rewritten = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string; turn: number; consumedInputs: readonly string[]; creationApplied?: { model?: string }; currentApplied?: { model?: string } }
    expect(rewritten.foreignSessionID).toBe(boundSid)
    expect(rewritten.turn).toBe(2)
    expect(rewritten.consumedInputs).toEqual(["msg_u1", "msg_u2"])
    expect(rewritten.currentApplied?.model).toBe("claude-opus-5-5-medium")
    expect(rewritten.creationApplied?.model).not.toBe("claude-opus-5-5-medium")
    // The delta prompt continues the same trajectory — u1 is never re-seeded.
    const prompt = promptTexts(log)[1] ?? ""
    expect(deliveryRowTexts(prompt)).toEqual(["u2"])
    expect(sentMethods(log).filter((m) => m === "session/new")).toHaveLength(1)
    expect(sentParams(log, "session/set_config_option").filter((p) => p.configId === "model")).toEqual([
      { sessionId: boundSid, configId: "model", value: "claude-opus-5-5-medium" },
    ])
  })

  test("a differing selection on a busy bound trajectory refuses — no session/new, no cancel, no reset", async () => {
    const log = logPath()
    const store = memoryStore()
    const sent = {
      version: 1,
      childSessionID: CHILD,
      foreignSessionID: "fake-prior",
      turn: 1,
      phase: "sent",
      digest: "d",
      sentText: "u1",
      foreignAck: null,
      consumedInputs: ["msg_u1"],
    }
    store.data.set(`bindings/${CHILD}`, sent)
    const driver = makeDriver(store, { log })

    const stamp = seededStamp(
      [
        { id: "msg_u1", kind: "user", text: "u1" },
        { id: "msg_u2", kind: "user", text: "u2" },
      ],
      [
        { id: "msg_u1", kind: "user", text: "u1" },
        { id: "msg_u2", kind: "user", text: "u2" },
      ],
    )
    const parts = await collect((await driver.doStream(seededCall(CHILD, [userMsg("u1"), userMsg("u2")], stamp, "claude-opus-5-5-medium"))).stream)
    expect(parts.some((p) => p.type === "error")).toBe(true)
    const methods = sentMethods(log)
    expect(methods).not.toContain("session/new")
    expect(methods).not.toContain("session/prompt")
    expect(methods).not.toContain("session/cancel")
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(sent)
  })

  test("a fresh trajectory whose stamp carries no verified history pauses when the cursor is non-empty — never fabricates context", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "other-harness",
      childSessionID: CHILD,
      foreignSessionID: "fake-prior",
      turn: 1,
      phase: "acknowledged",
      digest: "d",
      sentText: "u1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_u1"],
      creationCatalog: { source: "session/new", model: "swe-2-high" },
    })
    const driver = makeDriver(store, { log })

    const stamp = {
      v: 1,
      rows: [
        { id: "msg_u1", kind: "user", text: "u1" },
        { id: "msg_u2", kind: "user", text: "u2" },
      ],
      system: [],
      evidence: "verified",
      role: { agent: "devin-delegate", system: "", updates: [] },
    }
    const parts = await collect((await driver.doStream(seededCall(CHILD, [userMsg("u1"), userMsg("u2")], stamp, "claude-opus-5-5-medium"))).stream)
    expect(parts.some((p) => p.type === "error")).toBe(true)
    expect(sentMethods(log)).not.toContain("session/new")
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ foreignSessionID: "fake-prior" })
  })
})

describe("MH-42 turn-settlement durability (DFT-F2)", () => {
  const lanes = (): { log: string; transcript: string } => {
    const dir = mkdtempSync(join(tmpdir(), "nd-mh42-"))
    dirs.push(dir)
    return { log: join(dir, "wire.ndjson"), transcript: join(dir, "transcript.json") }
  }
  const promptOf = (params: Record<string, unknown>): string =>
    String((params.prompt as { text?: string }[] | undefined)?.[0]?.text ?? "")
  const phaseOf = (value: unknown): string | undefined => {
    const read = readSessionBindingDocument(value)
    return read.kind === "ok" ? read.binding.phase : undefined
  }
  // A store whose acknowledged-receipt write rejects the requested number of
  // times: the exact teardown race the settle path used to swallow.
  const faultedStore = (base: MemoryStore, faults: { remaining: number }): NativeDelegationStore => ({
    get: base.get,
    set: async (key, value) => {
      if (phaseOf(value) === "acknowledged" && faults.remaining > 0) {
        faults.remaining -= 1
        throw new Error("storage teardown race: acknowledged binding write rejected")
      }
      await base.set(key, value)
    },
    remove: base.remove,
  })
  const errorText = (parts: LanguageModelV3StreamPart[]): string => {
    const last = parts[parts.length - 1]
    return last?.type === "error" ? String(last.error) : ""
  }

  test("an observed settlement whose receipt write failed is journaled and healed on the next turn", async () => {
    const { log, transcript } = lanes()
    const base = memoryStore()
    const journal: Record<string, unknown>[] = []
    const faults = { remaining: 2 }
    const driver = makeDriver(faultedStore(base, faults), {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
      journal: (entry) => journal.push(entry),
    })

    const first = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 one")]))).stream)
    expect(partTypes(first)).toContain("finish")
    // The receipt really was lost: the durable row still reads sent.
    expect(readSessionBindingDocument(base.data.get(`bindings/${CHILD}`))).toMatchObject({ kind: "ok", binding: { turn: 1, phase: "sent", foreignAck: null } })
    expect(journal.filter((entry) => entry.event === "ack-persist-failed")).toEqual([
      expect.objectContaining({ session: CHILD, turn: 1, phase: "acknowledged", settlement: "observed", attempts: 2 }),
    ])

    const second = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 one"), assistantMsg("ND-SECOND turn 1."), userMsg("nd mh42 two")]),
        )
      ).stream,
    )
    expect(partTypes(second)).not.toContain("error")
    expect(sentMethods(log).filter((method) => method === "session/new")).toHaveLength(1)
    expect(sentParams(log, "session/prompt")).toHaveLength(2)
    expect(readSessionBindingDocument(base.data.get(`bindings/${CHILD}`))).toMatchObject({
      kind: "ok",
      binding: { turn: 2, phase: "acknowledged", foreignAck: { turn: 2 } },
    })
  })

  test("a receipt the store keeps rejecting reports settlement observed — the turn is never resent", async () => {
    const { log, transcript } = lanes()
    const base = memoryStore()
    const journal: Record<string, unknown>[] = []
    const faults = { remaining: Number.POSITIVE_INFINITY }
    const driver = makeDriver(faultedStore(base, faults), {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
      journal: (entry) => journal.push(entry),
    })

    const first = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 one")]))).stream)
    expect(partTypes(first)).toContain("finish")
    expect(journal.filter((entry) => entry.event === "ack-persist-failed")).toEqual([
      expect.objectContaining({ settlement: "observed", phase: "acknowledged", turn: 1, attempts: 2 }),
    ])

    const second = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 one"), assistantMsg("ND-SECOND turn 1."), userMsg("nd mh42 two")]))).stream,
    )
    expect(partTypes(second)).toEqual(["stream-start", "error"])
    // The heal ran and was reported too — a rejected receipt is never
    // silently retried into a claim of durability. Attempts count the
    // writes actually performed: two in settle, one in the heal.
    expect(journal.filter((entry) => entry.event === "ack-persist-failed")).toEqual([
      expect.objectContaining({ settlement: "observed", turn: 1, attempts: 2 }),
      expect.objectContaining({ settlement: "observed", turn: 1, attempts: 1 }),
    ])
    const error = second.find((part) => part.type === "error")
    const text = String(error?.type === "error" ? error.error : "")
    // Settlement was observed; only its receipt was lost. That is its own
    // state — never the same report as an unproven settlement.
    expect(text).toContain("settlement observed, receipt unpersisted")
    expect(text).not.toContain("settlement unproven")
    // The pause names the phase the durable record actually holds — the
    // receipt write was rejected, so it is still "sent", never the phase
    // the healer attempted.
    expect(text).toContain('phase: "sent"')
    expect(text).not.toContain('phase: "acknowledged"')
    expect(sentParams(log, "session/prompt")).toHaveLength(1)
    expect(sentMethods(log).filter((method) => method === "session/new")).toHaveLength(1)
    expect(base.data.get(`bindings/${CHILD}`)).toMatchObject({ turn: 1, phase: "sent", foreignAck: null })
  })

  test("a turn-1 pre-send marker whose replay proves nothing stays paused — phase named, never resent", async () => {
    const { log, transcript } = lanes()
    const foreignSessionID = "fake-presend-1"
    writeFileSync(
      transcript,
      JSON.stringify({
        sessions: {
          [foreignSessionID]: {
            cwd: process.cwd(),
            config: [
              {
                id: "mode",
                name: "Session Mode",
                category: "mode",
                type: "select",
                currentValue: "accept-edits",
                options: [{ value: "accept-edits", name: "Accept Edits" }],
              },
            ],
            frames: [],
            turns: 0,
          },
        },
      }),
    )
    const store = memoryStore()
    const seed = {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID,
      turn: 1,
      phase: "sent",
      digest: "digest-presend",
      foreignAck: null,
      sentText: "nd mh42 presend",
      consumedInputs: ["msg_presend"],
      creationAdmission: "admitted",
      creationCatalog: { source: "session/new", model: "swe-2-high" },
    }
    store.data.set(`bindings/${CHILD}`, seed)
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      scenario: "recovery",
      env: { FAKE_ACP_TRANSCRIPT: transcript },
      journal: (entry) => journal.push(entry),
    })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 presend")]))).stream)
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const error = parts.find((part) => part.type === "error")
    const text = String(error?.type === "error" ? error.error : "")
    expect(text).toContain('phase: "sent"')
    expect(text).toContain("settlement unproven")
    expect(sentMethods(log)).not.toContain("session/new")
    expect(sentMethods(log)).not.toContain("session/prompt")
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(seed)
    expect(journal.filter((entry) => entry.event === "admission-paused")).toEqual([
      expect.objectContaining({ proof: "unproven", phase: "sent", reason: "no-user-echo" }),
    ])
  })

  test("the ambiguity pause names the phase it can prove — sent is not reported as delivered", async () => {
    const { log, transcript } = lanes()
    const store = memoryStore()
    const driver = makeDriver(store, { log, scenario: "recovery", env: { FAKE_ACP_TRANSCRIPT: transcript } })

    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 bravo one")]))).stream)
    await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd mh42 bravo one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd mh42 bravo two ND-DIE-BEFORE-ACCEPT"),
          ]),
        )
      ).stream,
    )
    const paused = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd mh42 bravo one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd mh42 bravo two ND-DIE-BEFORE-ACCEPT"),
            userMsg("nd mh42 bravo three"),
          ]),
        )
      ).stream,
    )
    expect(partTypes(paused)).toEqual(["stream-start", "error"])
    expect(errorText(paused)).toContain('phase: "sent"')
    expect(errorText(paused)).toContain("settlement unproven")
    expect(errorText(paused)).not.toContain("delivered")
  })

  test("a verified prompt echo heals the ambiguity and continues the same trajectory", async () => {
    const { log, transcript } = lanes()
    const store = memoryStore()
    const driver = makeDriver(store, { log, scenario: "recovery", env: { FAKE_ACP_TRANSCRIPT: transcript } })

    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 charlie one")]))).stream)
    await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd mh42 charlie one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd mh42 charlie two ND-DIE-AFTER-ACCEPT"),
          ]),
        )
      ).stream,
    )
    expect(readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))).toMatchObject({
      kind: "ok", binding: { turn: 2, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "recovered" } },
    })
    const healed = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("nd mh42 charlie one"),
            assistantMsg("ND-SECOND turn 1."),
            userMsg("nd mh42 charlie two ND-DIE-AFTER-ACCEPT"),
            userMsg("nd mh42 charlie three"),
          ]),
        )
      ).stream,
    )
    expect(partTypes(healed)).not.toContain("error")
    expect(partTypes(healed).at(-1)).toBe("finish")
    expect(sentParams(log, "session/prompt").filter((params) => promptOf(params).includes("charlie two"))).toHaveLength(1)
    expect(sentParams(log, "session/prompt").filter((params) => promptOf(params).includes("charlie three"))).toHaveLength(1)
    expect(readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))).toMatchObject({
      kind: "ok", binding: { turn: 3, phase: "acknowledged", foreignAck: { turn: 3, stopReason: "end_turn" } },
    })
  })

  test("an unrecognised stop reason is a named violation — no finish or fabricated ack; a verified echo heals the prior turn but the violation repeats", async () => {
    const base = memoryStore()
    const journal: Record<string, unknown>[] = []
    const calls: string[] = []
    const captured: { events?: AcpEvents } = {}
    const foreign = "foreign-reconciled-witness"
    let sent = ""
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: base,
      spawnEngine: async (input) => {
        const engine = await stubSpawn(captured, foreign)(input)
        return {
          ...engine,
          newSession: async () => ({
            sessionId: foreign,
            modes: { currentModeId: "ask", availableModes: [{ id: "ask" }, { id: "accept-edits" }] },
          }),
          loadSession: async (sid) => {
            calls.push(`load:${sid}`)
            input.events.onUpdate?.(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: sent } }, {})
            return { modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }
          },
          setMode: async () => ({}),
          prompt: async (_sid, content) => { calls.push("prompt"); if (typeof content === "string") sent = content; return { stopReason: "reconciled", text: "", thoughts: "" } },
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)

    const first = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 reconciled")]))).stream)
    // MH-44: `reconciled` is neither an ACP v1 StopReason nor a preserved
    // vendor extension, so this turn is a named violation — never a finish,
    // and never a fabricated settlement. A legacy `reconciled` ack can now
    // only arrive as a pre-existing durable row, never off the wire.
    expect(partTypes(first)).toEqual(["stream-start", "error"])
    expect(errorText(first)).toContain("reconciled")
    expect(readSessionBindingDocument(base.data.get(`bindings/${CHILD}`))).toMatchObject({ kind: "ok", binding: { turn: 1, phase: "sent", foreignAck: null } })
    expect(journal.filter((entry) => entry.event === "ack-persist-failed")).toEqual([])

    const second = await collect(
      (
        await driver.doStream(
          callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 reconciled"), assistantMsg("ND-SECOND turn 1."), userMsg("nd mh42 next")]),
        )
      ).stream,
    )
    // The invalid stop reason fabricated nothing. The next admission verifies
    // the durable echo with an empty tail and heals turn 1, then prompts only
    // the new work — which the stub answers with the same invalid stop reason,
    // so the new turn is again a named sent violation, never a finish.
    expect(partTypes(second)).toEqual(["stream-start", "error"])
    expect(errorText(second)).toContain("unrecognised stopReason")
    expect(calls.filter((call) => call === "prompt")).toHaveLength(2)
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "recovered", evidence: "empty-tail", turn: 1 }),
    ])
    // Turn 1 is healed to a recovered ack; the repeated violation leaves turn
    // 2 sent with the old turn-1 ack as history — never a fabricated turn-2 ack.
    const turnTwo = readSessionBindingDocument(base.data.get(`bindings/${CHILD}`))
    expect(turnTwo).toMatchObject({
      kind: "ok", binding: {
        turn: 2, phase: "sent", foreignAck: { turn: 1, stopReason: "recovered" },
      },
    })
    expect(turnTwo.kind === "ok" && turnTwo.binding.kind === "owned-trajectory" ? deliveryRowTexts(turnTwo.binding.sentText ?? "") : []).toEqual(["nd mh42 next"])
  })

  test("a stored sent binding whose replay proves settlement heals and continues on the same foreign session", async () => {
    const base = memoryStore()
    const journal: Record<string, unknown>[] = []
    const calls: string[] = []
    const captured: { events?: AcpEvents } = {}
    const foreign = "foreign-accepted-phase"
    base.data.set(`bindings/${CHILD}`, {
      version: 1, harness: "devin", childSessionID: CHILD, foreignSessionID: foreign,
      turn: 1, phase: "sent", digest: "seed-digest", sentText: "nd mh42 seed",
      foreignAck: null, consumedInputs: ["msg_seed"],
    })
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: base,
      spawnEngine: async (input) => {
        const engine = await stubSpawn(captured, foreign)(input)
        return {
          ...engine,
          newSession: async () => { calls.push("new"); throw new Error("unexpected replacement") },
          loadSession: async (sid) => {
            calls.push(`load:${sid}`)
            input.events.onUpdate?.(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "nd mh42 seed" } }, {})
            return { modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }
          },
          prompt: async () => { calls.push("prompt"); return { stopReason: "end_turn", text: "", thoughts: "" } },
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 continue")]))).stream)
    // The replay verifies the prompt echo with an empty tail, so the stale
    // sent snapshot heals into an evidence-backed settlement and the new work
    // continues on the same foreign session.
    expect(partTypes(parts)).not.toContain("error")
    expect(partTypes(parts).at(-1)).toBe("finish")
    expect(journal.filter((entry) => entry.event === "reconcile")).toEqual([
      expect.objectContaining({ outcome: "recovered", evidence: "empty-tail", turn: 1 }),
    ])
    expect(calls).toEqual([`load:${foreign}`, "prompt"])
    expect(base.data.get(`bindings/${CHILD}`)).toMatchObject({
      turn: 2, phase: "acknowledged", foreignAck: { turn: 2, stopReason: "end_turn" },
    })
  })

  test("driver close discards retained settlement witnesses", async () => {
    const base = memoryStore()
    const journal: Record<string, unknown>[] = []
    const faults = { remaining: Number.POSITIVE_INFINITY }
    const captured: { events?: AcpEvents } = {}
    const foreign = "foreign-close-witness"
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: faultedStore(base, faults),
      spawnEngine: async (input) => {
        const engine = await stubSpawn(captured, foreign)(input)
        return {
          ...engine,
          newSession: async () => ({ sessionId: foreign, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
          setMode: async () => ({}),
          prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
        }
      },
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)

    const first = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 close")]))).stream)
    expect(partTypes(first)).toContain("finish")
    await driver.close()
    // A closed driver must not keep a completed binding and prompt alive
    // per permanently failing child — the event reports what was discarded
    // and proves nothing is still retained after the clear.
    expect(journal.filter((entry) => entry.event === "closed")).toEqual([
      expect.objectContaining({ discardedSettlementWitnesses: 1, retainedSettlementWitnesses: 0 }),
    ])
  })

  test("driver close tolerates a throwing journal — teardown completes and close resolves", async () => {
    const base = memoryStore()
    const journal: Record<string, unknown>[] = []
    const faults = { remaining: Number.POSITIVE_INFINITY }
    const captured: { events?: AcpEvents } = {}
    const foreign = "foreign-close-journal-throw"
    let engineCloses = 0
    let closedByHost = 0
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(), storage: faultedStore(base, faults),
      spawnEngine: async (input) => {
        const engine = await stubSpawn(captured, foreign)(input)
        return {
          ...engine,
          newSession: async () => ({ sessionId: foreign, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
          setMode: async () => ({}),
          prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
          close: async () => { engineCloses += 1 },
        }
      },
      bridgeJournal: (entry) => {
        journal.push(entry)
        if (entry.event === "closed") throw new Error("journal sink unavailable")
      },
      onClosed: () => { closedByHost += 1 },
    })
    drivers.push(driver)

    const first = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 close journal")]))).stream)
    expect(partTypes(first)).toContain("finish")

    await driver.close()
    await driver.close()
    expect(engineCloses).toBe(1)
    expect(closedByHost).toBe(1)
    expect(journal.filter((entry) => entry.event === "closed")).toEqual([
      expect.objectContaining({ discardedSettlementWitnesses: 1, retainedSettlementWitnesses: 0 }),
    ])
  })

  test("a throwing journal sink is loud, not silent — one console line per event kind, the turn unaffected", async () => {
    const { log, transcript } = lanes()
    const base = memoryStore()
    const journal: Record<string, unknown>[] = []
    const errors: string[] = []
    const originalError = console.error
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
    try {
      const driver = makeDriver(faultedStore(base, { remaining: Number.POSITIVE_INFINITY }), {
        log,
        scenario: "recovery",
        env: { FAKE_ACP_TRANSCRIPT: transcript },
        journal: (entry) => {
          journal.push(entry)
          throw new Error("journal sink unavailable")
        },
      })
      const first = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 journal sink")]))).stream)
      expect(partTypes(first)).toContain("finish")
      // The sink died but the turn did not — and the loss is visible, not
      // swallowed: exactly one console line per distinct journaled kind.
      const lines = errors.filter((line) => line.includes("[native delegation]"))
      const kinds = new Set(journal.map((entry) => (typeof entry.event === "string" ? entry.event : "unknown")))
      expect(kinds.size).toBeGreaterThan(0)
      expect(lines).toHaveLength(kinds.size)
    } finally {
      console.error = originalError
    }
  })

  test("an auth-class failure still surfaces the auth-state line when the journal sink throws", async () => {
    const base = memoryStore()
    const journal: Record<string, unknown>[] = []
    const errors: string[] = []
    const originalError = console.error
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
    const captured: { events?: AcpEvents } = {}
    const foreign = "foreign-auth-journal-throw"
    const authStore: NativeDelegationStore = {
      get: base.get,
      set: async (key, value) => {
        if (key.startsWith("auth-state/")) throw new Error("auth document write rejected")
        await base.set(key, value)
      },
      remove: base.remove,
    }
    try {
      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(PARENT),
        profile: { ...devinProfile, pluginSignIn: true },
        roleScope: async () => unrestrictedScope,
        cwd: process.cwd(), storage: authStore,
        spawnEngine: async (input) => {
          const engine = await stubSpawn(captured, foreign)(input)
          return {
            ...engine,
            newSession: async () => ({ sessionId: foreign, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
            setMode: async () => ({}),
            prompt: async () => {
              throw new AcpError(-32000, "authentication required", undefined, "session/prompt", devinDialect)
            },
          }
        },
        bridgeJournal: (entry) => {
          journal.push(entry)
          throw new Error("journal sink unavailable")
        },
      })
      drivers.push(driver)
      const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("nd mh42 auth journal")]))).stream)
      expect(partTypes(parts)).toContain("error")
      // The auth path's own catch used to print this line when the journal
      // sink threw; a non-throwing journal must still surface it.
      expect(errors.filter((line) => line.includes("[native delegation]") && line.includes("auth-state"))).toHaveLength(1)
    } finally {
      console.error = originalError
    }
  })
})

// ---------------------------------------------------------------------------
// NBR-07 — foreign-subagent native children (Layer 1c): a foreign `run_subagent`
// toolCall on a bound trajectory materializes ONE real native child via the
// supported host session carrier — caller-supplied deterministic id and
// `parentID` naming the owning native session, never a synthetic `ses_*` row
// outside `ctx.session.create`, never `location` alongside `parentID`.
// ---------------------------------------------------------------------------

interface FakeForeignChildCall {
  readonly id: string
  readonly parentID: string
  readonly location?: unknown
  readonly title?: string
  readonly agent?: string
  readonly metadata?: Record<string, unknown>
}

interface FakeForeignChildPrompt {
  readonly sessionID: string
  readonly id?: string
  readonly text: string
  readonly metadata?: Record<string, unknown>
  readonly delivery?: "steer" | "queue"
  readonly resume?: boolean
}

interface FakeForeignChildPorts {
  readonly creates: FakeForeignChildCall[]
  readonly prompts: FakeForeignChildPrompt[]
  readonly port: NonNullable<Parameters<typeof createNativeDelegationDriver>[0]["foreignChildren"]>
}

const stubForeignChildren = (adopt?: (input: FakeForeignChildCall) => { readonly id: string; readonly parentID?: string; readonly metadata?: Record<string, unknown> }): FakeForeignChildPorts => {
  const creates: FakeForeignChildCall[] = []
  const prompts: FakeForeignChildPrompt[] = []
  return {
    creates,
    prompts,
    port: {
      create: async (input) => {
        creates.push(input)
        return adopt?.(input) ?? { id: input.id, parentID: input.parentID, metadata: input.metadata }
      },
      prompt: async (input) => {
        prompts.push(input)
        return {}
      },
    },
  }
}

const openChildReplay = async (
  driver: NativeDelegationDriver,
  promptRow: FakeForeignChildPrompt,
): Promise<ReadableStream<LanguageModelV3StreamPart>> =>
  (await driver.doStream(seededCall(
    promptRow.sessionID,
    [userMsg(promptRow.text)],
    seededStamp([{ id: promptRow.id!, kind: "user", text: promptRow.text }], []),
  ))).stream

const drainChildReplay = async (
  driver: NativeDelegationDriver,
  promptRow: FakeForeignChildPrompt,
): Promise<LanguageModelV3StreamPart[]> => collect(await openChildReplay(driver, promptRow))

describe("NBR-07 foreign-subagent native children", () => {
  test("routes a sparse child tool terminal between prompts without failing it on the parent", async () => {
    const foreignID = "foreign-nbr07-notification-gap"
    const log = logPath()
    const release = `${log}.release`
    const replay = `${log}.replay`
    const store = memoryStore()
    const children = stubForeignChildren()
    const journal: Record<string, unknown>[] = []
    const rpc = { jsonrpc: "2.0" }
    const send = (id: number, method: string) => ({ direction: "send", msg: { ...rpc, id, method } })
    const receive = (msg: Record<string, unknown>) => ({ direction: "recv", msg: { ...rpc, ...msg } })
    const update = (update: Record<string, unknown>) => receive({ method: "session/update", params: { sessionId: foreignID, update } })
    const attributed = (parentAgentId: string) => ({ [DEVIN_WIRE.meta.subagentContext]: { parentAgentId } })
    const launch = (agentId: string) => update({
      sessionUpdate: "tool_call", toolCallId: `background-${agentId}`, kind: "execute", status: "in_progress",
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "run_subagent", [DEVIN_WIRE.meta.subagentStarted]: { agentId, isBackground: true } },
    })
    const read = (toolCallId: string, title: string, parent?: string) => update({
      sessionUpdate: "tool_call", toolCallId, kind: "read", status: "in_progress", title,
      ...(parent === undefined ? {} : { _meta: attributed(parent) }),
    })
    const scoutResult = update({
      sessionUpdate: "tool_call_update", toolCallId: "scout-read", status: "completed", rawOutput: "late scout result",
    })
    writeFileSync(replay, [
      send(1, "session/new"),
      receive({ id: 1, result: { sessionId: foreignID, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept edits" }] } } }),
      send(2, "session/prompt"),
      launch("scout"),
      launch("mapper"),
      read("scout-read", "Read scout fixture", "scout"),
      read("mapper-read", "Read mapper fixture", "mapper"),
      update({ sessionUpdate: "tool_call_update", toolCallId: "background-scout", status: "completed", rawOutput: "Background subagent started." }),
      read("parent-read", "Read parent fixture"),
      update({ sessionUpdate: "tool_call_update", toolCallId: "parent-read", _meta: attributed("scout") }),
      read("unresolved-read", "Read unknown owner fixture", "not-tracked"),
      update({ sessionUpdate: "tool_call_update", toolCallId: "unresolved-read", _meta: attributed("not-tracked") }),
      receive({ id: 2, result: { stopReason: "end_turn" } }),
      update({
        sessionUpdate: "tool_call_update", toolCallId: "background-scout", status: "completed",
        _meta: { [DEVIN_WIRE.meta.subagentCompleted]: { agentId: "scout", success: true, summary: "Scout finished" } },
      }),
      scoutResult,
      scoutResult,
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late scout prose" }, _meta: attributed("scout") }),
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mapper progress while parent idle" }, _meta: attributed("mapper") }),
      launch("never-tracked"),
      update({ sessionUpdate: "tool_call_update", toolCallId: "mapper-read", status: "completed", rawOutput: "late mapper result" }),
      update({
        sessionUpdate: "tool_call_update", toolCallId: "mapper-orphan", status: "failed", rawOutput: { output: "reported without call" },
        _meta: attributed("mapper"),
      }),
    ].map((frame) => JSON.stringify(frame)).join("\n"))
    const driver = makeDriver(store, {
      log,
      scenario: `replay:${replay}`,
      env: { FAKE_ACP_REPLAY_RELEASE: release },
      foreignChildren: children.port,
      journal: (entry) => journal.push(entry),
    })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("start scout")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(children.creates).toHaveLength(2)
    expect(children.prompts).toHaveLength(2)
    const scout = children.creates[0]!.id
    const mapper = children.creates[1]!.id
    const calls = parts.filter((part) => part.type === "tool-call")
    const failures = parts.flatMap((part) => part.type === "tool-result" && part.isError === true ? [part.toolCallId] : [])
    expect(calls.map((part) => part.toolCallId)).toEqual(["background-scout", "background-mapper", "parent-read", "unresolved-read"])
    expect(failures).toEqual(["background-mapper", "parent-read", "unresolved-read"])
    expect(calls.find((part) => part.toolCallId === "unresolved-read")?.providerMetadata).toEqual(
      expect.objectContaining({ [devinProfile.provider]: { [devinProfile.observation.metaKey]: expect.objectContaining({ subagentParent: "not-tracked" }) } }),
    )
    // Both background children stay status:"running" in KV until terminal settlement (launch-acknowledged never marks idle prematurely).
    expect(readSessionBindingDocument(bindingAt(store, scout))).toMatchObject({ kind: "ok", binding: { foreignSubagent: { status: "running" } } })
    expect(readSessionBindingDocument(bindingAt(store, mapper))).toMatchObject({ kind: "ok", binding: { foreignSubagent: { status: "running" } } })

    const scoutReplayPromise = drainChildReplay(driver, children.prompts.find((p) => p.sessionID === scout)!)
    const mapperReplayPromise = drainChildReplay(driver, children.prompts.find((p) => p.sessionID === mapper)!)

    writeFileSync(release, "")
    for (let i = 0; i < 200; i++) {
      if (journal.some((entry) => entry.event === "foreign-subagent-late-tool" && entry.toolCallId === "scout-read") &&
          journal.some((entry) => entry.event === "foreign-subagent-tool-orphan" && entry.toolCallId === "mapper-orphan")) break
      await Bun.sleep(5)
    }
    const scoutParts = await scoutReplayPromise
    await driver.close()
    const mapperParts = await mapperReplayPromise

    expect(scoutParts.some((p) => p.type === "tool-call" && p.toolCallId === "scout-read")).toBe(true)
    expect(scoutParts.some((p) => p.type === "tool-result" && p.toolCallId === "scout-read" && p.isError === true)).toBe(true)
    const scoutText = scoutParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    expect(scoutText).toContain("Background subagent started.")
    expect(scoutText).toContain("Scout finished")
    expect(scoutText).not.toContain("late scout prose")
    expect(scoutParts.at(-1)?.type).toBe("finish")

    expect(mapperParts.some((p) => p.type === "tool-call" && p.toolCallId === "mapper-read")).toBe(true)
    expect(mapperParts.some((p) => p.type === "tool-result" && p.toolCallId === "mapper-read" && !p.isError && JSON.stringify(p.result).includes("late mapper result"))).toBe(true)
    expect(mapperParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toContain("mapper progress while parent idle")
    expect(mapperParts.some((p) => p.type === "finish" || p.type === "error")).toBe(false)

    expect(children.creates).toHaveLength(2)
    expect(readSessionBindingDocument(bindingAt(store, scout))).toMatchObject({ kind: "ok", binding: { foreignSubagent: { status: "idle" } } })
    expect(journal.filter((entry) => entry.event === "foreign-subagent-tool-orphan").map((entry) => entry.toolCallId)).toEqual(["unresolved-read", "mapper-orphan"])
    expect(journal).toContainEqual(expect.objectContaining({ event: "foreign-subagent-late-tool", childSession: scout, toolCallId: "scout-read" }))
    expect(sentMethods(log).filter((method) => /^session\/(new|load|prompt)$/.test(method))).toEqual(["session/new", "session/prompt"])
  })

  test("keeps identical inner tool IDs scoped across active turns, reconcile replay and a recovered switch", async () => {
    const store = memoryStore()
    const children = stubForeignChildren()
    const captured: { events?: AcpEvents } = {}
    const a = "foreign-scout-a"
    const b = "foreign-scout-b"
    const replacement = "foreign-replacement"
    const prompts: string[] = []
    const loads: string[] = []
    let mints = 0
    const unsettledRead = (title: string) => ({
      sessionUpdate: "tool_call", toolCallId: "same-read", kind: "read", status: "in_progress", title,
    })
    const result = (rawOutput: string) => ({ sessionUpdate: "tool_call_update", toolCallId: "same-read", status: "completed", rawOutput })
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      sessionParentage: verifiedChildParentage(PARENT),
      cwd: process.cwd(),
      storage: store,
      foreignChildren: children.port,
      spawnEngine: async (input) => {
        const base = await stubSpawn(captured, a)(input)
        return {
          ...base,
          newSession: async (cwd) => ({ ...await base.newSession(cwd), sessionId: mints++ === 0 ? a : b }),
          loadSession: async (sid, cwd) => {
            loads.push(sid)
            if (sid === a) {
              input.events.onUpdate?.(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: String(bindingAt(store, CHILD)?.sentText) } }, {})
              input.events.onUpdate?.(sid, result("historical replay only"), {})
            }
            return base.loadSession(sid, cwd)
          },
          prompt: async (sid) => {
            const first = !prompts.includes(sid)
            prompts.push(sid)
            const emit = input.events.onUpdate!
            if (first && (sid === a || sid === b)) {
              emit(sid, { sessionUpdate: "tool_call", toolCallId: "scout", kind: "execute" }, {
                toolName: "run_subagent", subagentStarted: { agentId: "same-agent", isBackground: sid === a },
              })
              emit(sid, unsettledRead(`Read in ${sid}`), { subagentParent: "same-agent" })
              if (sid === a) emit(sid, { ...unsettledRead("Left open on the old binding"), toolCallId: "old-read" }, { subagentParent: "same-agent" })
              else emit(sid, { sessionUpdate: "tool_call_update", toolCallId: "scout", status: "failed" }, {
                subagentCompleted: { agentId: "same-agent", success: false, summary: "B failed" },
              })
            } else if (sid === a) {
              emit(sid, result("A real result"), {})
            }
            return { stopReason: "end_turn", text: "", thoughts: "" }
          },
        }
      },
    })
    drivers.push(driver)
    const run = async (id: string, ...input: string[]) =>
      collect((await driver.doStream(callOptions(childHeaders(id, "primary"), input.map(userMsg)))).stream)
    expect((await run(CHILD, "start A")).at(-1)?.type).toBe("finish")
    expect((await run(CHILD_B, "start B")).at(-1)?.type).toBe("finish")
    const idA = children.creates.find((row) => row.parentID === CHILD)!.id
    const idB = children.creates.find((row) => row.parentID === CHILD_B)!.id
    const replayAPromise = drainChildReplay(driver, children.prompts.find((p) => p.sessionID === idA)!)
    const replayBParts = await drainChildReplay(driver, children.prompts.find((p) => p.sessionID === idB)!)
    const bound = readSessionBindingDocument(bindingAt(store, CHILD))
    if (bound.kind !== "ok") throw new Error("expected A's acknowledged binding")
    store.data.set(`bindings/${CHILD}`, { ...bound.binding, phase: "accepted", foreignAck: null })
    const continued = await run(CHILD, "start A", "continue A")
    expect(continued.at(-1)?.type).toBe("finish")
    expect(continued.filter((part) => part.type === "tool-call" || part.type === "tool-result")).toEqual([])
    expect(replayBParts.some((p) => p.type === "tool-call" && p.toolCallId === "same-read")).toBe(true)
    expect(replayBParts.some((p) => p.type === "tool-result" && p.toolCallId === "same-read" && p.isError === true)).toBe(true)
    expect(replayBParts.some((p) => p.type === "error" && String(p.error).includes("B failed"))).toBe(true)
    expect(readSessionBindingDocument(bindingAt(store, idA))).toMatchObject({ kind: "ok", binding: { foreignSubagent: { status: "running" } } })
    expect(readSessionBindingDocument(bindingAt(store, idB))).toMatchObject({ kind: "ok", binding: { foreignSubagent: { status: "failed" } } })

    const prior = readSessionBindingDocument(bindingAt(store, CHILD))
    if (prior.kind !== "ok") throw new Error("expected A's continued binding")
    store.data.set(`pending-switch/${CHILD}`, {
      ...prior.binding, foreignSessionID: replacement,
      switchPredecessor: { foreignSessionID: a, turn: prior.binding.turn },
    })
    expect((await run(CHILD, "start A", "continue A", "use replacement")).at(-1)?.type).toBe("finish")
    captured.events?.onUpdate?.(a, { ...result("stale result"), toolCallId: "old-read" }, {})
    const replayAParts = await replayAPromise
    expect(replayAParts.some((p) => p.type === "tool-result" && p.toolCallId === "same-read" && !p.isError && JSON.stringify(p.result).includes("A real result"))).toBe(true)
    expect(replayAParts.some((p) => p.type === "tool-result" && p.toolCallId === "old-read" && p.isError === true)).toBe(true)
    expect(JSON.stringify(replayAParts)).not.toContain("stale result")
    expect(replayAParts.some((p) => p.type === "finish" || p.type === "error")).toBe(false)
    await driver.close()
    expect(bindingAt(store, CHILD)?.foreignSessionID).toBe(replacement)
    expect(prompts).toEqual([a, b, a, replacement])
    expect(loads).toEqual([a, replacement])
    expect(mints).toBe(2)
  })

  test("does not overwrite a resumed child when an old carrier finishes writing", async () => {
    const baseStore = memoryStore()
    const children = stubForeignChildren()
    const captured: { events?: AcpEvents } = {}
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const parent = "reporting-foreign"
    const resumed = "resumed-foreign"
    const prompts: string[] = []
    let mints = 0
    const childID = foreignChildSessionID(foreignChildDigest(CHILD, parent, "scout"))
    const promptID = foreignChildPromptID(foreignChildDigest(CHILD, parent, "scout"))
    let heldStatus = false
    const store: NativeDelegationStore = {
      get: (key) => baseStore.get(key),
      remove: (key) => baseStore.remove(key),
      set: async (key, value) => {
        const parsed = key === `bindings/${childID}` ? readSessionBindingDocument(value) : undefined
        if (!heldStatus && parsed?.kind === "ok" && parsed.binding.kind === "foreign-observed-child" && parsed.binding.foreignSubagent.status === "idle") {
          heldStatus = true
          entered.resolve()
          await release.promise
        }
        await baseStore.set(key, value)
      },
    }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      sessionParentage: verifiedChildParentage(PARENT),
      cwd: process.cwd(),
      storage: store,
      foreignChildren: children.port,
      spawnEngine: async (input) => {
        const base = await stubSpawn(captured, parent)(input)
        return {
          ...base,
          newSession: async (cwd) => ({ ...await base.newSession(cwd), sessionId: mints++ === 0 ? parent : resumed }),
          prompt: async (sid) => {
            prompts.push(sid)
            if (sid === parent) {
              const emit = input.events.onUpdate!
              emit(sid, { sessionUpdate: "tool_call", toolCallId: "scout", kind: "execute" }, {
                toolName: "run_subagent", subagentStarted: { agentId: "scout", isBackground: true, task: "scout the fixture" },
              })
              emit(sid, { sessionUpdate: "tool_call", toolCallId: "child-read", kind: "read" }, { subagentParent: "scout" })
              emit(sid, { sessionUpdate: "tool_call_update", toolCallId: "scout", status: "completed" }, {})
            }
            return { stopReason: "end_turn", text: "", thoughts: "" }
          },
        }
      },
    })
    drivers.push(driver)
    expect((await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("start scout")]))).stream)).at(-1)?.type).toBe("finish")
    expect(children.creates[0]!.id).toBe(childID)
    captured.events?.onUpdate?.(parent, {
      sessionUpdate: "tool_call_update", toolCallId: "scout", status: "completed",
    }, { subagentCompleted: { agentId: "scout", success: true, summary: "done" } })
    try {
      await Promise.race([entered.promise, Bun.sleep(1000).then(() => { throw new Error("late carrier did not reach the child") })])
      const user = { id: "msg_resume", kind: "user" as const, text: "take over" }
      const resumePromise = collect((await driver.doStream(seededCall(
        childID,
        [userMsg("scout the fixture"), assistantMsg("done"), userMsg(user.text)],
        seededStamp(
          [{ id: promptID, kind: "user", text: "scout the fixture" }, user],
          [{ id: promptID, kind: "user", text: "scout the fixture" }, { id: "msg_a1", kind: "assistant", text: "done" }, user],
        ),
      ))).stream)
      release.resolve()
      const resumedParts = await resumePromise
      expect(resumedParts.at(-1)?.type).toBe("finish")
      expect(bindingAt(baseStore, childID)).toMatchObject({ foreignSessionID: resumed, phase: "acknowledged" })
      expect(bindingAt(baseStore, childID)?.foreignExecuted).toBeUndefined()
    } finally {
      release.resolve()
    }
    await driver.close()
    expect(bindingAt(baseStore, childID)).toMatchObject({ foreignSessionID: resumed, phase: "acknowledged" })
    expect(bindingAt(baseStore, childID)?.foreignExecuted).toBeUndefined()
    expect(prompts).toEqual([parent, resumed])
    expect(mints).toBe(2)
  })

  test("the first foreign run_subagent observation creates exactly one real child per toolCallId — deterministic ses_* id, parentID to the owning session, no location", async () => {
    const log = logPath()
    const store = memoryStore()
    const children = stubForeignChildren()
    const driver = makeDriver(store, { log, scenario: "rich", foreignChildren: children.port })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("map the repo")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")

    expect(children.creates).toHaveLength(2)
    expect(children.creates.map((call) => call.parentID)).toEqual([CHILD, CHILD])
    expect(children.creates.every((call) => call.location === undefined)).toBe(true)
    expect(children.creates[0]!.id).toMatch(/^ses_/)
    expect(children.creates[1]!.id).toMatch(/^ses_/)
    expect(children.creates[0]!.id).not.toBe(children.creates[1]!.id)

    const bound = bindingAt(store, CHILD) as { foreignSessionID: string }
    const first = readSessionBindingDocument(store.data.get(`bindings/${children.creates[0]!.id}`))
    expect(first).toMatchObject({
      kind: "ok",
      binding: {
        version: 1,
        childSessionID: children.creates[0]!.id,
        foreignExecuted: true,
        foreignSubagent: {
          parentSessionID: CHILD,
          foreignSessionId: bound.foreignSessionID,
          toolCallId: "sub:0#rich",
        },
      },
    })
    const second = readSessionBindingDocument(store.data.get(`bindings/${children.creates[1]!.id}`))
    expect(second).toMatchObject({
      kind: "ok",
      binding: {
        foreignExecuted: true,
        foreignSubagent: { toolCallId: "sub:1#rich" },
      },
    })
  })

  test("a repeated observation of the same toolCallId correlates — never a second create call AND never a second replay prompt", async () => {
    const log = logPath()
    const store = memoryStore()
    const children = stubForeignChildren()
    const driver = makeDriver(store, { log, scenario: "rich", foreignChildren: children.port })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("map the repo")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(children.prompts).toHaveLength(2)

    // Turn two replays the same foreign tool_call/tool_call_update frames
    // for the same (parentSessionID, foreignSessionId, toolCallId) triples.
    const again = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("again")]))).stream)
    expect(again.at(-1)?.type).toBe("finish")

    // The same triples correlate onto the already-created children: zero duplicate creates or prompts.
    expect(children.creates).toHaveLength(2)
    expect(new Set(children.creates.map((call) => call.id)).size).toBe(2)
    expect(children.prompts).toHaveLength(2)
  })

  test("a caller-supplied id colliding with an unowned existing session is never adopted — no binding, observation stays truthful", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const children = stubForeignChildren((input) => ({ id: input.id ?? "", parentID: "ses_someoneelse", metadata: {} }))
    const driver = makeDriver(store, {
      log,
      scenario: "rich",
      foreignChildren: children.port,
      journal: (entry) => journal.push(entry),
    })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("map the repo")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    // The providerExecuted observation cards still land on the parent's stream —
    // materialization failure degrades to observation-only, never a crash.
    expect(parts.filter((part) => part.type === "tool-call" && part.toolName === "subagent")).toHaveLength(2)
    for (const call of children.creates) {
      expect(store.data.get(`bindings/${call.id}`)).toBeUndefined()
    }
  })

  test("foreign-reported task prompts each ses_fsub child via ctx.session.prompt and streams native replay output with zero extra ACP prompts", async () => {
    const log = logPath()
    const store = memoryStore()
    const children = stubForeignChildren()
    const driver = makeDriver(store, { log, scenario: "rich", foreignChildren: children.port })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("map the repo")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(children.creates).toHaveLength(2)
    expect(children.prompts).toHaveLength(2)

    const childID0 = children.creates[0]!.id
    const childID1 = children.creates[1]!.id
    expect(children.creates.every((c) => c.agent === devinProfile.internalAgent)).toBe(true)
    const p0 = children.prompts.find((p) => p.sessionID === childID0)!
    const p1 = children.prompts.find((p) => p.sessionID === childID1)!
    expect(p0.id).toMatch(/^msg_fsub[0-9a-f]{16}task$/)
    expect(p0).toMatchObject({
      sessionID: childID0,
      delivery: "steer",
      resume: true,
      metadata: { source: "native-delegation", kind: "foreign-subagent-task" },
    })
    expect(p0.text).toContain("map src/ layout")
    expect(p1.id).toMatch(/^msg_fsub[0-9a-f]{16}task$/)
    expect(p1).toMatchObject({ sessionID: childID1, delivery: "steer", resume: true })

    const replay0 = await drainChildReplay(driver, p0)
    const text0 = replay0
      .filter((p): p is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(text0).toContain("3 modules mapped")
    expect(replay0.at(-1)?.type).toBe("finish")

    const replay1 = await drainChildReplay(driver, p1)
    const err1 = replay1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
    expect(String(err1?.error)).toContain("readme missing")

    // Zero extra ACP prompts — the child streamed strictly through its in-memory replay channel.
    expect(sentMethods(log).filter((m) => m === "session/prompt")).toHaveLength(1)
  })

  test("the providerExecuted subagent card is never linked to or annotated with the native child", async () => {
    const log = logPath()
    const store = memoryStore()
    const children = stubForeignChildren()
    const driver = makeDriver(store, { log, scenario: "rich", foreignChildren: children.port })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("map the repo")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    for (const part of parts.filter((part) => part.type === "tool-call" || part.type === "tool-result")) {
      expect(JSON.stringify(part.providerMetadata ?? {})).not.toContain("ses_fsub")
      expect(JSON.stringify(part.providerMetadata ?? {})).not.toContain("childID")
    }
  })

  test("a live-running foreign-executed child replays live parts with zero foreign work — and refuses an independent native turn before any session/new, load or prompt", async () => {
    const log = logPath()
    const store = memoryStore()
    const children = stubForeignChildren()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, scenario: "subagents-open", foreignChildren: children.port, journal: (entry) => journal.push(entry) })

    // The parent turn stays in-flight until its stream is cancelled — the
    // tracker owns the materialized child while the record still reads
    // `running`, the only honest `running` the gate may serve.
    const parentStream = (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("map the repo")]))).stream
    let childID: string | undefined
    let foreignSessionID: string | undefined
    for (let i = 0; i < 400 && childID === undefined; i += 1) {
      const hit = children.prompts[0]?.sessionID
      const parent = hit === undefined ? undefined : readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))
      if (hit !== undefined && parent?.kind === "ok") {
        const read = readSessionBindingDocument(store.data.get(`bindings/${hit}`))
        if (read.kind === "ok" && read.binding.kind === "foreign-observed-child" && read.binding.foreignSubagent.replayPromptId !== undefined) {
          childID = hit
          foreignSessionID = parent.binding.foreignSessionID
        }
      }
      if (childID === undefined) await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(childID).toBeDefined()
    expect(foreignSessionID).toBeDefined()
    const digest = foreignChildDigest(CHILD, foreignSessionID!, "sub:0#open")
    const promptId = foreignChildPromptID(digest)
    expect(children.prompts[0]!.id).toBe(promptId)
    expect(readSessionBindingDocument(store.data.get(`bindings/${childID}`))).toMatchObject({
      kind: "ok",
      binding: { foreignSubagent: { status: "running", replayPromptId: promptId } },
    })
    const before = sentMethods(log)

    // Replay: attach live channel on msg_fsub...task, read streamed progress note, then detach child view.
    const childAbort = new AbortController()
    const replayStream = (await driver.doStream({
      ...seededCall(
        childID!,
        [userMsg("map src/ layout")],
        seededStamp([{ id: promptId, kind: "user", text: "map src/ layout" }], []),
      ),
      abortSignal: childAbort.signal,
    })).stream
    const reader = replayStream.getReader()
    const streamed: LanguageModelV3StreamPart[] = []
    for (let i = 0; i < 50; i++) {
      const next = await reader.read()
      if (next.done) break
      streamed.push(next.value)
      if (streamed.filter((p) => p.type === "text-delta").map((p) => p.delta).join("").includes("subagent progress note")) break
    }
    expect(streamed.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toContain("subagent progress note")
    childAbort.abort(new Error("detach viewer"))
    for (;;) {
      const next = await reader.read()
      if (next.done) break
    }
    const replayed = readSessionBindingDocument(store.data.get(`bindings/${childID}`))
    expect(replayed).toMatchObject({ kind: "ok", binding: { consumedInputs: [promptId], foreignExecuted: true, foreignSubagent: { status: "running" } } })
    expect(sentMethods(log)).toEqual(before)

    // Refusal: a genuine user row while the foreign call still runs.
    const refused = await collect((await driver.doStream(seededCall(
      childID!,
      [userMsg("map src/ layout"), userMsg("take over")],
      seededStamp(
        [{ id: promptId, kind: "user", text: "map src/ layout" }, { id: "msg_user_1", kind: "user", text: "take over" }],
        [{ id: promptId, kind: "user", text: "map src/ layout" }, { id: "msg_user_1", kind: "user", text: "take over" }],
      ),
    ))).stream)
    expect(partTypes(refused)).toEqual(["stream-start", "error"])
    const error = refused.find((part) => part.type === "error")
    expect(String(error?.type === "error" ? error.error : "")).toContain("still running")
    expect(sentMethods(log)).toEqual(before)
    expect(readSessionBindingDocument(store.data.get(`bindings/${childID}`))).toMatchObject({ kind: "ok", binding: { foreignExecuted: true, foreignSubagent: { status: "running" } } })

    await parentStream.cancel()
    expect(readSessionBindingDocument(store.data.get(`bindings/${childID}`))).toMatchObject({ kind: "ok", binding: { foreignSubagent: { status: "running" } } })

    const takeOver = seededCall(
      childID!,
      [userMsg("map src/ layout"), assistantMsg("subagent progress note"), userMsg("take over")],
      seededStamp(
        [
          { id: promptId, kind: "user", text: "map src/ layout" },
          { id: "msg_user_1", kind: "user", text: "take over" },
        ],
        [
          { id: promptId, kind: "user", text: "map src/ layout" },
          { id: "msg_a1", kind: "assistant", text: "subagent progress note" },
          { id: "msg_user_1", kind: "user", text: "take over" },
        ],
      ),
    )
    const afterParent = await collect((await driver.doStream(takeOver)).stream)
    expect(errorText(afterParent)).toContain("still running")
    expect(sentMethods(log).filter((method) => /^session\/(new|load|prompt)$/.test(method))).toEqual(["session/new", "session/prompt"])
    expect(journal.some((entry) => entry.event === "foreign-subagent-stranded")).toBe(false)

    await driver.close()
    const next = makeDriver(store, { log, journal: (entry) => journal.push(entry) })
    expect((await collect((await next.doStream(takeOver)).stream)).at(-1)?.type).toBe("finish")
    expect(bindingAt(store, childID!)?.foreignExecuted).toBeUndefined()
    expect(journal.some((entry) => entry.event === "foreign-subagent-stranded")).toBe(true)
    expect(sentMethods(log).filter((method) => /^session\/(new|load|prompt)$/.test(method))).toEqual(["session/new", "session/prompt", "session/new", "session/prompt"])
  })

  test("the child-id digest is field-separated — adjacent fields can never alias two observations onto one child", () => {
    // sha256 over the plain concatenation made ("ses_foreignA","call-1") and
    // ("ses_foreign","Acall-1") identical — field separation closes that.
    const a = foreignChildDigest("ses_parent0123456789ab", "ses_foreignA", "call-1")
    const b = foreignChildDigest("ses_parent0123456789ab", "ses_foreign", "Acall-1")
    expect(a).not.toBe(b)
    expect(foreignChildSessionID(a)).not.toBe(foreignChildSessionID(b))
  })

  test("an idle foreign-executed child resumes through a fresh seeded trajectory — session/new, the recorded transcript seeded once, foreignExecuted cleared", async () => {
    const log = logPath()
    const store = memoryStore()
    store.data.set(`bindings/ses_fsub0002`, {
      version: 1,
      harness: "devin",
      childSessionID: "ses_fsub0002",
      foreignSessionID: "fake-parent-foreign",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      consumedInputs: [],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: CHILD,
        foreignSessionId: "fake-parent-foreign",
        toolCallId: "sub:0#rich",
        status: "idle",
        agentId: "ag-scout",
        recorded: ["msg_rec_1"],
      },
    })
    const driver = makeDriver(store, { log })

    const stamp = seededStamp(
      [
        { id: "msg_rec_1", kind: "other", text: "recorded foreign work" },
        { id: "msg_rec_2", kind: "other", text: "replayed output" },
        { id: "msg_user_9", kind: "user", text: "continue the work" },
      ],
      [
        { id: "msg_rec_1", kind: "assistant", text: "recorded foreign work" },
        { id: "msg_rec_2", kind: "assistant", text: "replayed output" },
        { id: "msg_user_9", kind: "user", text: "continue the work" },
      ],
    )
    const parts = await collect((await driver.doStream(seededCall(
      "ses_fsub0002",
      [
        { role: "user", content: [{ type: "text", text: "recorded foreign work" }] },
        { role: "user", content: [{ type: "text", text: "replayed output" }] },
        userMsg("continue the work"),
      ],
      stamp,
    ))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    const methods = sentMethods(log)
    expect(methods).toContain("session/new")
    expect(methods).toContain("session/prompt")
    expect(methods).not.toContain("session/load")
    const prompt = promptTexts(log)[0] ?? ""
    expect(prompt).toContain("recorded foreign work")
    expect(prompt).toContain("replayed output")
    expect(prompt).toContain("continue the work")
    const rebound = readSessionBindingDocument(store.data.get("bindings/ses_fsub0002"))
    expect(rebound).toMatchObject({
      kind: "ok",
      binding: {
        turn: 1,
        consumedInputs: ["msg_rec_1", "msg_rec_2", "msg_user_9"],
      },
    })
    expect(rebound.kind === "ok" && rebound.binding.kind === "owned-trajectory" && !("foreignExecuted" in rebound.binding)).toBe(true)
    expect(rebound.kind === "ok" && rebound.binding.foreignSessionID !== "fake-parent-foreign").toBe(true)
  })

  test("a settled subagent's OpenCode SubagentReport notice does not poison the parent transcript — a later model switch writes in place", async () => {
    const log = logPath()
    const store = memoryStore()
    const children = stubForeignChildren()
    const driver = makeDriver(store, { log, scenario: "rich", foreignChildren: children.port })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("map the repo")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(children.creates).toHaveLength(2)

    // OpenCode's automatic SubagentReport synthetic rows for ses_fsub... children
    // project as foreign-subagent in history (never "invalid") and classify as
    // non-deliverable foreign-notice on the parent transcript.
    const carriers = [
      {
        id: "msg_oc_subreport_0",
        type: "synthetic",
        text: `<background-result kind="subagent" sessionID="${children.creates[0]!.id}" state="completed">\n3 modules mapped\n</background-result>`,
        metadata: { source: "subagent", childID: children.creates[0]!.id, agent: devinProfile.internalAgent, state: "completed" },
      },
      {
        id: "msg_oc_subreport_1",
        type: "synthetic",
        text: `<background-result kind="subagent" sessionID="${children.creates[1]!.id}" state="failed">\nreadme missing\n</background-result>`,
        metadata: { source: "subagent", childID: children.creates[1]!.id, agent: devinProfile.internalAgent, state: "failed" },
      },
    ]
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string; consumedInputs: readonly string[] }
    const boundSid = bound.foreignSessionID
    const delivered = bound.consumedInputs[0]!
    const infos: Record<string, unknown>[] = [
      { id: delivered, type: "user", text: "map the repo" },
      { id: "msg_a1", type: "assistant", text: "Done." },
      ...carriers,
    ]
    const history = projectHistory(infos)
    expect(projectHistory([...infos, { id: "msg_x", type: "synthetic", text: "x", metadata: { source: "someone-else" } }])).toBe("invalid")
    expect(history).not.toBe("invalid")

    const stamp = seededStamp(
      [
        { id: delivered, kind: "user", text: "map the repo" },
        { id: carriers[0]!.id, kind: "foreign-notice", text: carriers[0]!.text },
        { id: carriers[1]!.id, kind: "foreign-notice", text: carriers[1]!.text },
        { id: "msg_u2", kind: "user", text: "switch to opus" },
      ],
      history === "invalid" ? "invalid" : history,
    )
    const switched = await collect((await driver.doStream(seededCall(
      CHILD,
      [
        userMsg("map the repo"),
        assistantMsg(carriers[0]!.text),
        assistantMsg(carriers[1]!.text),
        userMsg("switch to opus"),
      ],
      stamp,
      "claude-opus-5-5-medium",
    ))).stream)
    expect(switched.at(-1)?.type).toBe("finish")
    expect(sentMethods(log).filter((m) => m === "session/new")).toHaveLength(1)
    expect(sentParams(log, "session/set_config_option").filter((p) => p.configId === "model")).toEqual([
      { sessionId: boundSid, configId: "model", value: "claude-opus-5-5-medium" },
    ])
    const seed = promptTexts(log).at(-1) ?? ""
    expect(seed).toContain("switch to opus")
    expect(seed).not.toContain("3 modules mapped")
    expect(seed).not.toContain("readme missing")
    expect((store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }).foreignSessionID).toBe(boundSid)
  })

  test("a `running` record with no live tracker is stranded, not permanent — the next observation converges it to failed, journaled, and the child rebinds", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    store.data.set(`bindings/ses_fsub0003`, {
      version: 1,
      harness: "devin",
      childSessionID: "ses_fsub0003",
      foreignSessionID: "fake-parent-foreign",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      consumedInputs: [],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: CHILD,
        foreignSessionId: "fake-parent-foreign",
        toolCallId: "sub:0#rich",
        status: "running",
        agentId: "ag-scout",
        recorded: ["msg_fsub_a", "msg_fsub_b"],
      },
    })
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })

    const stamp = seededStamp(
      [
        { id: "msg_fsub_a", kind: "other", text: "task text" },
        { id: "msg_fsub_b", kind: "other", text: "result text" },
        { id: "msg_u1", kind: "user", text: "take over" },
      ],
      [
        { id: "msg_fsub_a", kind: "assistant", text: "task text" },
        { id: "msg_fsub_b", kind: "assistant", text: "result text" },
        { id: "msg_u1", kind: "user", text: "take over" },
      ],
    )
    const parts = await collect((await driver.doStream(seededCall(
      "ses_fsub0003",
      [userMsg("task text"), assistantMsg("result text"), userMsg("take over")],
      stamp,
    ))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(journal.some((entry) => entry.event === "foreign-subagent-stranded")).toBe(true)
    const rebound = readSessionBindingDocument(store.data.get("bindings/ses_fsub0003"))
    expect(rebound.kind === "ok" && rebound.binding.kind === "owned-trajectory" && !("foreignExecuted" in rebound.binding)).toBe(true)
    expect(sentMethods(log)).toContain("session/new")
    expect(sentMethods(log)).toContain("session/prompt")
  })

  test("Item #5: bare standard subagent names never fabricate children, late wire agentId promotes buffered call, and toolCallId spoofing/parentless duplicate calls are refused", async () => {
    const store = memoryStore()
    const children = stubForeignChildren()
    const journal: Record<string, unknown>[] = []
    const replay = createForeignSubagentReplayRegistry()
    const tracker = createForeignSubagentTracker(CHILD, "ses_foreign_item5", {
      port: children.port,
      profile: devinProfile,
      storage: store,
      journal: (entry) => journal.push(entry),
      read: readSessionBindingDocument,
      persist: async (key, mutation) => {
        const next = mutation(readSessionBindingDocument(await store.get(key)))
        if (next !== undefined) await store.set(key, next)
      },
      bindingKey: (childID) => `bindings/${childID}`,
      replay,
    })

    // 1. Bare run_subagent, subagent, and task calls + terminal completion without wire child ID -> 0 children created.
    for (const toolName of ["run_subagent", "subagent", "task"] as const) {
      tracker.observe({ event: "call", toolCallId: `bare-${toolName}`, name: toolName, status: "in_progress", data: { title: `Run ${toolName}` } }, {})
      tracker.observe({ event: "update", toolCallId: `bare-${toolName}`, name: toolName, status: "completed", data: { rawOutput: "done" } }, {})
    }
    await tracker.drain()
    expect(children.creates).toHaveLength(0)

    // 2. Uncorrelated standard subagent buffers in pendingCorrelated, then creates 1 child when wire agentId arrives.
    tracker.observe(
      { event: "call", toolCallId: "buf-task", name: "task", status: "in_progress", data: { rawInput: { prompt: "Inspect module" }, title: "Inspect" } },
      {},
    )
    expect(children.creates).toHaveLength(0)
    tracker.observe(
      { event: "update", toolCallId: "buf-task", name: "task", status: "completed", data: {} },
      { subagentCompleted: { agentId: "ag-late-1", success: true, summary: "Module clean" } },
    )
    await tracker.drain()
    expect(children.creates).toHaveLength(1)
    const lateChildId = children.creates[0]!.id
    expect(children.prompts.find((r) => r.sessionID === lateChildId)?.text).toBe("Inspect module")

    // 3. Spoofed toolCallId as subagentParent (passing "buf-task" instead of "ag-late-1") is refused and never routes to child.
    tracker.observe(
      { event: "call", toolCallId: "real-call", name: "run_subagent", status: "in_progress", data: {} },
      { subagentStarted: { agentId: "ag-real", title: "Real child" } },
    )
    expect(tracker.observeTool({
      event: "call",
      toolCallId: "spoof-tool",
      name: "read",
      status: "in_progress",
      data: { title: "Spoofed", subagentParent: "real-call" },
    })).toBe(false)
    expect(journal.some((e) => e.event === "foreign-subagent-tool-orphan" && e.toolCallId === "spoof-tool")).toBe(true)

    // 4. Legitimate child tool rejects both conflicting subagentParent AND parentless duplicate event: "call".
    expect(tracker.observeTool({
      event: "call",
      toolCallId: "legit-tool",
      name: "read",
      status: "in_progress",
      data: { title: "Legit read", subagentParent: "ag-real" },
    })).toBe(true)
    expect(tracker.observeTool({
      event: "call",
      toolCallId: "legit-tool",
      name: "read",
      status: "in_progress",
      data: { title: "Hijack without parent" },
    })).toBe(true)
    expect(tracker.observeTool({
      event: "update",
      toolCallId: "legit-tool",
      name: "read",
      status: "completed",
      data: { subagentParent: "ag-other" },
    })).toBe(true)
    expect(journal.filter((e) => e.event === "foreign-subagent-parent-mismatch" && e.toolCallId === "legit-tool")).toHaveLength(2)
    await tracker.release()
    replay.disposeAll()
  })

  test("Item #6C: scrubs credentialed URLs across child subagent session title, metadata, replay prompt, progress, tools, and summary", async () => {
    const store = memoryStore()
    const children = stubForeignChildren()
    const replay = createForeignSubagentReplayRegistry()
    const canary = "https://alice:hunter2@api.example.test/v1?token=SECRET_Q#access_token=SECRET_H"
    const tracker = createForeignSubagentTracker(CHILD, "ses_foreign_scrub", {
      port: children.port,
      profile: devinProfile,
      storage: store,
      journal: () => {},
      read: readSessionBindingDocument,
      persist: async (key, mutation) => {
        const next = mutation(readSessionBindingDocument(await store.get(key)))
        if (next !== undefined) await store.set(key, next)
      },
      bindingKey: (childID) => `bindings/${childID}`,
      replay,
    })

    tracker.observe(
      {
        event: "call",
        toolCallId: "sub-scrub-1",
        name: "run_subagent",
        status: "in_progress",
        data: { title: `Run ${canary}`, rawInput: { role: `Role ${canary}`, prompt: `Prompt ${canary}` } },
      },
      { subagentStarted: { agentId: "ag-scrub", title: `Title ${canary}`, task: `Task ${canary}` } },
    )
    tracker.progress({ subagentParent: "ag-scrub" }, `Progress ${canary}`)
    tracker.observeTool({
      event: "call",
      toolCallId: "sub-tool-1",
      name: "read",
      status: "in_progress",
      data: { title: `Read ${canary}`, subagentParent: "ag-scrub" },
    })
    tracker.observeTool({
      event: "update",
      toolCallId: "sub-tool-1",
      name: "read",
      status: "completed",
      data: { rawOutput: `Output ${canary}`, subagentParent: "ag-scrub" },
    })
    tracker.observe(
      { event: "update", toolCallId: "sub-scrub-1", name: "run_subagent", status: "completed", data: {} },
      { subagentCompleted: { agentId: "ag-scrub", success: true, summary: `Summary ${canary}` } },
    )
    await tracker.drain()

    const childID = children.creates[0]!.id
    const channel = replay.get(childID)
    expect(channel).toBeDefined()
    const replayParts = await collect(channel!.attach(new AbortController().signal, { onDrained: () => replay.markDrained(childID) }))
    const payload = JSON.stringify({ creates: children.creates, prompts: children.prompts, replayParts, bindings: [...store.data.entries()] })
    for (const secret of ["alice", "hunter2", "SECRET_Q", "SECRET_H"]) {
      expect(payload).not.toContain(secret)
    }
    expect(payload).toContain("token=REDACTED")
    expect(payload).toContain("access_token=REDACTED")
    await tracker.release()
    replay.disposeAll()
  })
})

describe("FB-03/F freebuff lease observations (standard _meta carriers)", () => {
  const FB_OBS = {
    instanceId: "fb-inst-01",
    status: "active",
    model: "alpha",
    admittedAt: "2026-10-24T00:00:00.000Z",
    expiresAt: "2026-10-24T01:00:00.000Z",
    remainingMs: 3_600_000,
    observedAt: "2026-10-24T00:00:05.000Z",
  }
  const freebuffEnv = (obs: unknown): Record<string, string> => ({
    FAKE_ACP_INITIAL_MODE: "deny",
    FAKE_ACP_NATIVE_POLICY: "1",
    ...(obs === undefined ? {} : { FAKE_ACP_FREEBUFF_SESSION: JSON.stringify(obs) }),
  })
  // The consumed-input stamp is providerOptions-keyed — the freebuff
  // provider needs its own key, same seam.
  const fbIds = simulatedNativeIds("freebuff")
  const fbCallOptions = (headers: Record<string, string>, prompt: LanguageModelV3Message[]): LanguageModelV3CallOptions => ({
    prompt,
    headers,
    providerOptions: fbIds.providerOptions(prompt),
  })
  const runTurn = async (driver: NativeDelegationDriver, child: string, text = "task"): Promise<LanguageModelV3StreamPart[]> =>
    collect((await driver.doStream(fbCallOptions(childHeaders(child, "primary"), [userMsg(text)]))).stream)
  const finishPart = (parts: LanguageModelV3StreamPart[]) =>
    parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "finish" }> => p.type === "finish")

  // FB-04 CS-DBG-01: the stop-fact persist on a refusal path is evidence, not
  // the verdict — a rejecting binding write must neither mask the terminal
  // foreign refusal nor lose the reconcile journal. The store rejects only the
  // binding row; the journal rides bridgeJournal and stays observable.
  const rejectingBindingStore = (base: MemoryStore, child: string): MemoryStore => ({
    ...base,
    set: async (key, value) => {
      if (key === `bindings/${child}`) throw new Error("test-injected binding write rejection")
      await base.set(key, value)
    },
  })

  test("a rejecting binding write on a refused re-attach still surfaces the terminal refusal", async () => {
    const log = logPath()
    const base = memoryStore()
    const store = rejectingBindingStore(base, CHILD)
    const stopObs = { ...FB_OBS, status: "ended", observedAt: "2026-10-24T00:59:59.000Z", remainingMs: 0 }
    base.data.set(`bindings/${CHILD}`, {
      version: 1,
      childSessionID: CHILD,
      foreignSessionID: "deleted-ghost",
      harness: "freebuff",
      turn: 2,
      phase: "acknowledged",
      digest: "prior-digest",
      sentText: "prior task",
      consumedInputs: [],
      foreignAck: { turn: 2, stopReason: "end_turn" },
      freebuffSession: FB_OBS,
    })
    const driver = makeDriver(store, {
      log,
      dialect: "freebuff",
      profile: freebuffFixtureProfile,
      scenario: "load-refuse-stop",
      env: { ...freebuffEnv(stopObs), FAKE_ACP_LOAD_REFUSE_STOP: JSON.stringify(stopObs) },
    })

    const parts = await runTurn(driver, CHILD)
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const surfaced = String((parts.at(-1) as { error: unknown }).error)
    expect(surfaced).toContain("freebuff-conversation-context-unavailable")
    expect(surfaced).not.toContain("test-injected binding write rejection")
    expect(sentMethods(log)).toContain("session/load")
    expect(sentMethods(log)).not.toContain("session/new")
    expect(sentMethods(log)).not.toContain("session/prompt")
    // The binding write really was attempted and rejected — the durable row is
    // the untouched seed, so the surfaced error is the unmasked refusal.
    expect(bindingAt(base, CHILD)?.freebuffSession).toMatchObject({ status: "active" })
  })

  test("a rejecting binding write on a refused reconcile load keeps the refusal and the paused journal", async () => {
    const log = logPath()
    const base = memoryStore()
    const store = rejectingBindingStore(base, CHILD)
    const stopObs = { ...FB_OBS, status: "ended", observedAt: "2026-10-24T00:59:58.000Z", remainingMs: 0 }
    base.data.set(`bindings/${CHILD}`, {
      version: 1,
      childSessionID: CHILD,
      foreignSessionID: "deleted-ghost",
      harness: "freebuff",
      turn: 2,
      phase: "sent",
      digest: "prior-digest",
      sentText: "prior task",
      consumedInputs: [],
      foreignAck: null,
    })
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      dialect: "freebuff",
      profile: freebuffFixtureProfile,
      scenario: "load-refuse-stop",
      env: { ...freebuffEnv(stopObs), FAKE_ACP_LOAD_REFUSE_STOP: JSON.stringify(stopObs) },
      journal: (entry) => journal.push(entry),
    })

    const parts = await runTurn(driver, CHILD)
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const surfaced = String((parts.at(-1) as { error: unknown }).error)
    expect(surfaced).toContain("freebuff-conversation-context-unavailable")
    expect(surfaced).not.toContain("test-injected binding write rejection")
    expect(journal.filter((entry) => entry.event === "reconcile" && entry.outcome === "paused" && entry.reason === "load-failed")).toHaveLength(1)
    expect(sentMethods(log)).toContain("session/load")
    expect(sentMethods(log)).not.toContain("session/new")
    expect(sentMethods(log)).not.toContain("session/prompt")
  })

  test("a malformed observation is dropped at the boundary — no inspect field, no finish metadata", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, {
      log, dialect: "freebuff", profile: freebuffFixtureProfile,
      env: freebuffEnv({ ...FB_OBS, status: "entitled-platinum" }),
    })

    const parts = await runTurn(driver, CHILD)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(finishPart(parts)?.providerMetadata?.["freebuff"]).toBeUndefined()
    const inspection = await driver.childInspection(CHILD)
    expect(inspection.kind).toBe("bound")
    if (inspection.kind !== "bound") return
    expect(inspection.freebuffSession).toBeUndefined()
    expect(bindingAt(store, CHILD)?.freebuffSession).toBeUndefined()
  })

  test("readSessionBindingDocument decodes valid freebuffSession while stripping wallet keys and fails corrupt on malformed fields", () => {
    const baseRow = {
      version: 1,
      childSessionID: CHILD,
      foreignSessionID: "fb-decode-1",
      harness: "freebuff",
      turn: 1,
      phase: "acknowledged",
      digest: "digest-1",
      sentText: "task",
      consumedInputs: [],
      foreignAck: { turn: 1, stopReason: "end_turn" },
    }
    const valid = readSessionBindingDocument({
      ...baseRow,
      freebuffSession: { ...FB_OBS, freebucks: { balance: 7 }, walletAddress: "0xdead" },
    })
    expect(valid.kind).toBe("ok")
    if (valid.kind !== "ok" || valid.binding.kind !== "owned-trajectory") return
    expect(valid.binding.freebuffSession).toEqual(FB_OBS)

    for (const malformed of [
      { ...FB_OBS, instanceId: "" },
      { ...FB_OBS, status: "entitled-platinum" },
      { ...FB_OBS, observedAt: "not-a-date" },
      { ...FB_OBS, admittedAt: 123 },
      { ...FB_OBS, expiresAt: "not-a-date" },
      { ...FB_OBS, remainingMs: "soon" },
      { ...FB_OBS, model: 42 },
      "freebuff/session",
      null,
    ]) {
      expect(readSessionBindingDocument({ ...baseRow, freebuffSession: malformed })).toEqual({ kind: "corrupt" })
    }
  })

  test("M-F1b: cold-restart catalog evidence stays child-scoped — C's rows never drive A's inspection or switch verdict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nd-evidence-"))
    dirs.push(dir)
    const configA = join(dir, "fb-evidence-a.json")
    writeFileSync(configA, JSON.stringify([
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "deny", options: [{ value: "deny", name: "Deny" }] },
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "alpha" },
    ]))
    const configC = join(dir, "fb-evidence-c.json")
    writeFileSync(configC, JSON.stringify([
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "deny", options: [{ value: "deny", name: "Deny" }] },
      {
        id: "model", name: "Model", category: "model", type: "select", currentValue: "beta",
        options: [{ value: "alpha", name: "Alpha" }, { value: "beta", name: "Beta" }],
      },
    ]))
    const collisionEnv = (config: string): Record<string, string> => ({
      FAKE_ACP_SESSION_PREFIX: "collide",
      FAKE_ACP_CONFIG: config,
      ...freebuffEnv(FB_OBS),
    })
    const store = memoryStore()

    // Lifetime 1: A binds `fake-session-collide-1` under an `alpha` catalog —
    // its evidence rows stamp childSessionID=A.
    const driverA = makeDriver(store, { log: logPath(), dialect: "freebuff", profile: freebuffFixtureProfile, env: collisionEnv(configA) })
    const first = await runTurn(driverA, CHILD)
    expect(first.at(-1)?.type).toBe("finish")
    await driverA.close()

    // Lifetime 2: C re-mints the same foreign id under a `beta` catalog —
    // its evidence rows stamp childSessionID=C on the same foreignSessionID.
    const driverB = makeDriver(store, { log: logPath(), dialect: "freebuff", profile: freebuffFixtureProfile, env: collisionEnv(configC) })
    const created = await runTurn(driverB, CHILD_B)
    expect(created.at(-1)?.type).toBe("finish")
    await driverB.close()

    // Lifetime 3 (cold): no in-memory claims — A's evidence reads must see
    // only rows its own child stamped, never C's beta rows on the shared id.
    const logC = logPath()
    const driverC = makeDriver(store, { log: logC, dialect: "freebuff", profile: freebuffFixtureProfile, env: collisionEnv(configA) })
    const stale = await driverC.childInspection(CHILD)
    if (stale.kind !== "bound") throw new Error("expected bound")
    expect(stale.creationApplied?.current?.model).toBe("alpha")

    // A's continuation asking for `beta` rotates fresh under BUG-4 with A's own
    // `alpha`-only catalog (`configA`) and refuses `"beta"` as unadvertised — never
    // loading C's foreign trajectory or letting C's `beta` rows authorize it.
    const fbPrompt = [userMsg("task"), assistantMsg("pong: task"), userMsg("more")]
    const fbStamp = fbIds.stamp(fbPrompt, { evidence: "verified" })
    const parts = await collect((await driverC.doStream({
      prompt: fbPrompt,
      headers: { ...childHeaders(CHILD, "primary"), "x-steward-model-id": "beta" },
      providerOptions: {
        freebuff: {
          [NATIVE_CONSUMED_KEY]: {
            ...fbStamp,
            history: fbStamp.rows.slice(0, -1).map((row) => ({
              id: row.id,
              kind: row.kind === "user" ? "user" as const : "assistant" as const,
              text: row.text,
            })),
          },
        },
      },
    })).stream)
    expect(partTypes(parts)).toEqual(["stream-start", "error"])
    const refused = parts.find((part) => part.type === "error")
    expect(String(refused?.type === "error" ? refused.error : "")).toContain("unadvertised-model")
    expect(sentParams(logC, "session/new")).toHaveLength(1)
    expect(sentParams(logC, "session/load")).toHaveLength(0)
    expect(sentParams(logC, "session/prompt")).toHaveLength(0)
  })

  // MH-23 generation reload at the real composition seam: drivers wired the
  // way delegate-tool wires them — quiescence and close report back to the
  // cell, which owns generation retirement.
  const cellDeps: DispatchCellDeps = {
    resolveEndpoint: () => new Promise(() => { }),
  }
  const cellDriver = (
    cell: ReturnType<typeof createDispatchCell>,
    token: object,
    store: MemoryStore,
    input: { log: string; env: Record<string, string>; devin?: boolean },
  ): NativeDelegationDriver => {
    const driver = createNativeDelegationDriver({
      profile: input.devin === true ? devinProfile : freebuffFixtureProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: store,
      spawnEngine: fakeEngineSpawn({
        dialect: input.devin === true ? "devin" : "freebuff",
        env: {
          FAKE_ACP_LOG: input.log,
          FAKE_ACP_NATIVE_POLICY: "1",
          FAKE_ACP_INITIAL_MODE: input.devin === true ? "accept-edits" : "deny",
          ...input.env,
        },
      }),
      sessionParentage: verifiedChildParentage(PARENT),
      ensureWorkEvents: cell.ensureWorkEvents,
      onQuiescent: cell.noteQuiescence,
      onClosed: () => cell.forget(token),
    })
    drivers.push(driver)
    return driver
  }
  const generation = (driver: NativeDelegationDriver) => ({ driver })
  const engineExit = (log: string): boolean => {
    try { return readFileSync(log, "utf8").includes('"event":"exit"') } catch { return false }
  }
  const eventually = async (probe: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      if (probe()) return
      await Bun.sleep(5)
    }
    throw new Error(`expected ${what}`)
  }

  test("MH-23 control: a Devin generation still closes on retirement — the pin is Freebuff-only", async () => {
    const cell = createDispatchCell("devin", "devin-delegate")
    const store = memoryStore()
    const callFor = (child: string, text: string) =>
      callOptions(childHeaders(child, "primary"), [userMsg(text)])
    const turn = async (child: string, text: string) =>
      collect((await cell.language.doStream(callFor(child, text))).stream)

    const tokenA = { tag: "gen-A" }
    const logA = logPath()
    const driverA = cellDriver(cell, tokenA, store, { log: logA, env: {}, devin: true })
    cell.adopt(generation(driverA), tokenA, cellDeps)

    const first = await turn(CHILD, "one")
    expect(first.at(-1)?.type).toBe("finish")
    const foreignId = bindingAt(store, CHILD)?.foreignSessionID

    // Devin sessions are resumable through session/load, so an idle retired
    // generation closes immediately — the pre-pin contract, unchanged.
    await cell.retire(tokenA)
    await eventually(() => !cell.owners().includes(driverA), "the retired Devin generation to be forgotten")
    await eventually(() => engineExit(logA), "the retired Devin engine to exit")

    const tokenB = { tag: "gen-B" }
    const logB = logPath()
    const driverB = cellDriver(cell, tokenB, store, { log: logB, env: {}, devin: true })
    cell.adopt(generation(driverB), tokenB, cellDeps)

    const continued = await turn(CHILD, "two")
    expect(continued.at(-1)?.type).toBe("finish")
    expect(sentParams(logB, "session/load")).toEqual([expect.objectContaining({ sessionId: foreignId })])
    expect(sentParams(logA, "session/prompt")).toHaveLength(1)
  })

  // MH-46 lifecycle gap, H1 side: the reload edge retires the generation that
  // owns an ADMITTED, still-draining turn. `retire()` must not close the
  // engine — `inFlight` is claimed before the first await and released only on
  // settlement, so the driver is not idle. This is the executable falsifier
  // for "our own reload teardown kills the admitted turn": if the engine
  // closes here, the accepted turn can never settle and the binding freezes at
  // the settlement-unproven pause.
  test("MH-46 lifecycle: a reload retire on a generation holding an admitted turn drains it — engine stays, no resend, no new foreign session", async () => {
    const cell = createDispatchCell("devin", "devin-delegate")
    const store = memoryStore()
    const callFor = (child: string, text: string) =>
      callOptions(childHeaders(child, "primary"), [userMsg(text)])
    const tokenA = { tag: "gen-A" }
    const logA = logPath()
    const driverA = cellDriver(cell, tokenA, store, { log: logA, env: {}, devin: true })
    cell.adopt(generation(driverA), tokenA, cellDeps)

    // Admit the turn (inFlight is claimed before the first await), then take
    // the reload edge while it is still draining.
    const stream = (await cell.language.doStream(callFor(CHILD, "one"))).stream
    await cell.retire(tokenA)

    const parts = await collect(stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(engineExit(logA)).toBe(false)
    expect(cell.owners()).toContain(driverA)
    expect(sentParams(logA, "session/new")).toHaveLength(1)
    expect(sentParams(logA, "session/prompt")).toHaveLength(1)
    expect(sentParams(logA, "session/load")).toHaveLength(0)
    expect(typeof bindingAt(store, CHILD)?.foreignSessionID).toBe("string")
    expect(sentParams(logA, "session/prompt")[0]?.sessionId).toBe(bindingAt(store, CHILD)?.foreignSessionID)
  })

})

describe("derived delegated mode (ND-57, REQ-NDEL-06 2026-11-12)", () => {
  const askingCatalog = (modes: readonly string[] = ["accept-edits", "normal", "plan"]): string => {
    const config = join(dirs[dirs.length - 1]!, "modes.json")
    writeFileSync(config, JSON.stringify([
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "plan", options: modes.map((value) => ({ value, name: value })) },
    ]))
    return config
  }
  const editAskScope: NativeRoleScope = {
    kind: "resolved",
    agent: "build",
    rules: [
      { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
      { action: "edit", resource: "*", effect: "ask", provenance: "session" },
    ],
  }
  const policyRows = (journal: readonly Record<string, unknown>[]) => journal.filter((entry) => entry.event === "session-policy")

  test("each registered Harness derives its mode from the effective edit rule per its catalog evidence", () => {
    const derived = REGISTERED_PROFILES.map((profile) => [
      profile.id,
      ...(["allow", "ask", "deny"] as const).map((edit) => {
        const result = deriveAskingPosture({ edit, askClasses: edit === "ask" ? ["edit"] : [], permissionMediationAvailable: true, profile })
        return result.kind === "mode" ? `${result.regime}:${result.mode}` : `refuse:${result.reason}`
      }),
    ])
    expect(derived).toEqual([
      ["devin", "delegated:accept-edits", "asking:normal", "delegated:accept-edits"],
      ["antigravity", "delegated:default", "asking:default", "delegated:default"],
      ["claude-acp", "delegated:default", "asking:default", "delegated:default"],
      ["cursor", "delegated:agent", "asking:agent", "delegated:agent"],
      ["github-copilot", "delegated:default", "asking:default", "delegated:default"],
    ])
  })

  test("an effective edit: ask asserts Devin's asking mode before the first task prompt and journals the winning rule", async () => {
    const log = logPath()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(memoryStore(), { log, env: { FAKE_ACP_CONFIG: askingCatalog() }, roleScope: async () => editAskScope, journal: (entry) => journal.push(entry) })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("edit under asks")]))).stream)

    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"])
    expect(sentParams(log, "session/set_mode").map((params) => params.modeId)).toEqual(["normal"])
    expect(policyRows(journal)).toEqual([
      expect.objectContaining({
        effective_mode: "normal",
        mode_derivation: { edit: "ask", rule: { action: "edit", resource: "*", effect: "ask" }, source: "session", policy: "fresh" },
      }),
    ])
  })

  test("an effective edit: allow keeps the profile's delegated mode and journals the allow that won", async () => {
    const log = logPath()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(memoryStore(), { log, env: { FAKE_ACP_CONFIG: askingCatalog() }, profile: legacyDevinProfile, journal: (entry) => journal.push(entry) })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("edit freely")]))).stream)

    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentParams(log, "session/set_mode").map((params) => params.modeId)).toEqual(["accept-edits"])
    expect(policyRows(journal)).toEqual([
      expect.objectContaining({
        effective_mode: "accept-edits",
        mode_derivation: { edit: "allow", rule: { action: "*", resource: "*", effect: "allow" }, source: "role-or-operator", policy: "fresh" },
      }),
    ])
  })

  test("edit: ask on a Harness without an asking mode refuses visibly before any foreign work", async () => {
    const log = logPath()
    const journal: Record<string, unknown>[] = []
    const { askingMode: _dropped, ...withoutAskingMode } = devinProfile
    const driver = makeDriver(memoryStore(), { log, profile: withoutAskingMode, env: { FAKE_ACP_CONFIG: askingCatalog() }, roleScope: async () => editAskScope, journal: (entry) => journal.push(entry) })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("edit under asks")]))).stream)

    expect(parts.at(-1)?.type).toBe("error")
    expect(errorText(parts)).toContain("no asking mode")
    expect(sentMethods(log)).toEqual([])
    expect(journal.filter((entry) => entry.event === "refused")).toEqual([
      expect.objectContaining({ reason: "edit-ask-without-asking-mode", session: CHILD, agent: "build" }),
    ])
  })

  test("an asking mode the foreign catalog does not advertise fails visibly with zero task prompts", async () => {
    const log = logPath()
    const driver = makeDriver(memoryStore(), { log, env: { FAKE_ACP_CONFIG: askingCatalog(["accept-edits", "plan"]) }, roleScope: async () => editAskScope })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("edit under asks")]))).stream)

    expect(errorText(parts)).toContain("does not advertise normal mode")
    expect(sentParams(log, "session/prompt")).toEqual([])
  })

  test("a root session derives the same asking mode and persists at root-bindings", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, env: { FAKE_ACP_CONFIG: askingCatalog() }, roleScope: async () => editAskScope, sessionParentage: rootParentage })

    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("root edit under asks")]))).stream)

    expect(parts.at(-1)?.type).toBe("finish")
    expect(sentParams(log, "session/set_mode").map((params) => params.modeId)).toEqual(["normal"])
    expect(store.data.get(`root-bindings/${CHILD}`)).toMatchObject({ turn: 1, phase: "acknowledged" })
  })

  test("an idle bound admission re-derives from the frozen ceiling: a loosened role keeps the asking mode", async () => {
    const log = logPath()
    const journal: Record<string, unknown>[] = []
    let scope = editAskScope
    const driver = makeDriver(memoryStore(), { log, env: { FAKE_ACP_CONFIG: askingCatalog() }, roleScope: async () => scope, journal: (entry) => journal.push(entry) })

    expect((await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("one")]))).stream)).at(-1)?.type).toBe("finish")
    scope = { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
    expect((await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("two")]))).stream)).at(-1)?.type).toBe("finish")

    expect(sentParams(log, "session/set_mode").map((params) => params.modeId)).toEqual(["normal"])
    expect(policyRows(journal).map((row) => [row.turn, row.effective_mode, (row.mode_derivation as { policy?: string } | undefined)?.policy])).toEqual([
      [1, "normal", "fresh"],
      [2, "normal", "frozen"],
    ])
  })
})
