import { afterEach, describe, expect, test } from "bun:test"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { AcpAuthStatusObservation, ConfigOption, LoadSessionResult, NewSessionResult } from "../src/acp"
import { parseCatalogEvidence } from "../src/acp-session-catalog"
import { claudeAcpProfile } from "../src/harness-profile"
import { parseAuthState, type AuthStateDocument } from "../src/opencode/harness-auth-state"
import {
  BINDING_PREFIX,
  NATIVE_DELEGATION_KIND_HEADER,
  createNativeDelegationDriver,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { simulatedNativeIds } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"

const PARENT = "ses_parent000000000000000001"
const CHILD = "ses_child0000000000000000001"
const ACCOUNT_ID = "acct_01"
const CWD = "/workspace/sample"
const RECORDED_AT = "2026-12-21T00:00:00.000Z"
const AUTH_KEY = "auth-state/claude-acp"
const EVIDENCE_KEY = "catalog-evidence/claude-acp"

const UNAUTHENTICATED: AcpAuthStatusObservation = { state: "unauthenticated", source: "auth/status_update" }
const AUTHENTICATED: AcpAuthStatusObservation = { state: "authenticated", source: "auth/status_update" }
const UNKNOWN_AUTH: AcpAuthStatusObservation = { state: "unknown", source: "auth/status_update" }

const SYNTHETIC_BINARY = {
  path: "/opt/bin/claude-acp",
  version: "0.118.1",
  identity: {
    path: "/opt/bin/claude-acp",
    realpath: "/opt/bin/claude-acp",
    sha256: "a".repeat(64),
    dependencies: [],
  },
}

const MODEL_INVENTORY: readonly ConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "default",
    options: [{ value: "default", name: "Default" }],
  },
]

const unrestrictedScope: NativeRoleScope = {
  kind: "resolved",
  agent: claudeAcpProfile.internalAgent,
  rules: [{ action: "*", resource: "*", effect: "allow" }],
}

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

const headersFor = (sessionID: string): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-parent-session-id": PARENT,
  "x-parent-session-id": PARENT,
  "x-session-affinity": PARENT,
  "x-opencode-session": PARENT,
  "x-opencode-project": CWD,
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
})

const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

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

const pendingAccountAuthState = (authEpoch: number): AuthStateDocument => ({
  v: 1,
  harness: "claude-acp",
  state: "signed-out",
  recordedAt: RECORDED_AT,
  authEpoch,
  activeAccountId: ACCOUNT_ID,
  accounts: [
    {
      accountId: ACCOUNT_ID,
      label: "Test Account",
      recordedAt: RECORDED_AT,
      authStatus: "pending-login",
      ownership: { kind: "steward-local" },
    },
  ],
})

const verifiedAccountAuthState = (authEpoch: number): AuthStateDocument => ({
  v: 1,
  harness: "claude-acp",
  state: "signed-in",
  recordedAt: RECORDED_AT,
  authEpoch,
  activeAccountId: ACCOUNT_ID,
  accounts: [
    {
      accountId: ACCOUNT_ID,
      label: "Test Account",
      recordedAt: RECORDED_AT,
      authStatus: "verified",
      ownership: { kind: "steward-local" },
    },
  ],
})

const ambientSignedOutState = (authEpoch: number): AuthStateDocument => ({
  v: 1,
  harness: "claude-acp",
  state: "signed-out",
  recordedAt: RECORDED_AT,
  authEpoch,
})

interface ScriptedCounters {
  newSessionCalls: number
  loadSessionCalls: number
  promptCalls: number
}

const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close()
})

const createScriptedDriver = (input: {
  readonly store: MemoryStore
  readonly onNewSession: () => NewSessionResult
  readonly onLoadSession: (sessionId: string) => LoadSessionResult
  readonly epochAdvances: number[]
}): { readonly driver: NativeDelegationDriver; readonly counters: ScriptedCounters } => {
  const counters: ScriptedCounters = { newSessionCalls: 0, loadSessionCalls: 0, promptCalls: 0 }
  const driver = createNativeDelegationDriver({
    profile: claudeAcpProfile,
    cwd: CWD,
    storage: input.store,
    roleScope: async () => unrestrictedScope,
    sessionParentage: verifiedChildParentage(PARENT),
    onAuthEpochChange: (_harness, epoch) => {
      input.epochAdvances.push(epoch)
    },
    spawnEngine: async () => {
      let alive = true
      return {
        get alive() {
          return alive
        },
        acpBinaryProvenance: SYNTHETIC_BINARY,
        initialized: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          agentInfo: { name: "claude-agent-acp", version: "0.118.1" },
        },
        newSession: async () => {
          counters.newSessionCalls += 1
          return input.onNewSession()
        },
        loadSession: async (sessionId) => {
          counters.loadSessionCalls += 1
          return input.onLoadSession(sessionId)
        },
        prompt: async () => {
          counters.promptCalls += 1
          return { stopReason: "end_turn", text: "", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({ configOptions: [] }),
        close: async () => {
          alive = false
        },
      }
    },
  })
  drivers.push(driver)
  return { driver, counters }
}

const seedBoundSession = async (input: {
  readonly store: MemoryStore
  readonly foreignSessionId: string
  readonly stamp: ReturnType<typeof simulatedNativeIds>
  readonly prompt: LanguageModelV3Message[]
}) => {
  await input.store.set(AUTH_KEY, verifiedAccountAuthState(1))
  const seedEpochs: number[] = []
  const { driver, counters } = createScriptedDriver({
    store: input.store,
    epochAdvances: seedEpochs,
    onNewSession: () => ({
      sessionId: input.foreignSessionId,
      latestAuthStatus: AUTHENTICATED,
    }),
    onLoadSession: () => ({ latestAuthStatus: AUTHENTICATED }),
  })
  const result = await driver.doStream(input.stamp.call({ prompt: input.prompt, headers: headersFor(CHILD) }))
  const parts = await collect(result.stream)
  expect(parts.some((part) => part.type === "error")).toBe(false)
  expect(counters.promptCalls).toBe(1)
  expect(await driver.childInspection(CHILD)).toMatchObject({ kind: "bound", turn: 1 })
  await driver.close()
  drivers.pop()
}

describe("ACP-V2-68 driver auth observation regressions", () => {
  for (const variant of [
    { label: "absent inventory", configOptions: undefined },
    { label: "present inventory", configOptions: MODEL_INVENTORY },
  ] as const) {
    test(`session/new with explicit unauthenticated observation and ${variant.label} does not promote auth, prompt, or attach`, async () => {
      const store = memoryStore()
      await store.set(AUTH_KEY, pendingAccountAuthState(1))
      const epochAdvances: number[] = []
      const { driver, counters } = createScriptedDriver({
        store,
        epochAdvances,
        onNewSession: () => ({
          sessionId: "sess_new_unauth_01",
          ...(variant.configOptions === undefined ? {} : { configOptions: variant.configOptions }),
          latestAuthStatus: UNAUTHENTICATED,
        }),
        onLoadSession: () => ({ latestAuthStatus: UNAUTHENTICATED }),
      })
      const stamp = simulatedNativeIds("claude-acp")
      const prompt = [userMsg("hello unauth new")]

      const first = await collect((await driver.doStream(stamp.call({ prompt, headers: headersFor(CHILD) }))).stream)
      expect(first.some((part) => part.type === "error")).toBe(true)
      expect(counters.newSessionCalls).toBe(1)
      expect(counters.promptCalls).toBe(0)
      expect(epochAdvances).toEqual([2])
      expect(parseAuthState(store.data.get(AUTH_KEY))).toMatchObject({
        state: "signed-out",
        authEpoch: 2,
        activeAccountId: ACCOUNT_ID,
        accounts: [{ accountId: ACCOUNT_ID, authStatus: "auth-failed" }],
      })
      expect(driver.ownsChild(CHILD)).toBe(false)
      expect(await driver.childInspection(CHILD)).toEqual({ kind: "unbound" })
      expect(store.data.get(`${BINDING_PREFIX}${CHILD}`)).toBeUndefined()
      expect(parseCatalogEvidence(store.data.get(EVIDENCE_KEY))?.sessionAuthVerified).toBe(false)

      const second = await collect((await driver.doStream(stamp.call({ prompt, headers: headersFor(CHILD) }))).stream)
      expect(second.some((part) => part.type === "error")).toBe(true)
      expect(counters.newSessionCalls).toBe(2)
      expect(counters.promptCalls).toBe(0)
    })
  }

  test("a negative live observation revokes prior account verification before another turn", async () => {
    const store = memoryStore()
    await store.set(AUTH_KEY, verifiedAccountAuthState(1))
    const epochAdvances: number[] = []
    const { driver, counters } = createScriptedDriver({
      store,
      epochAdvances,
      onNewSession: () => ({ sessionId: "sess_expired", latestAuthStatus: UNAUTHENTICATED }),
      onLoadSession: () => ({ latestAuthStatus: UNAUTHENTICATED }),
    })
    const call = simulatedNativeIds("claude-acp").call({ prompt: [userMsg("expired")], headers: headersFor(CHILD) })
    const parts = await collect((await driver.doStream(call)).stream)
    expect(parts.some((part) => part.type === "error")).toBe(true)
    expect(counters.promptCalls).toBe(0)
    expect(parseAuthState(store.data.get(AUTH_KEY))).toMatchObject({
      state: "signed-out",
      authEpoch: 2,
      accounts: [{ accountId: ACCOUNT_ID, authStatus: "auth-failed" }],
    })
    expect(epochAdvances).toEqual([2])
  })

  test("session/new with explicit unauthenticated observation and ambient signed-out state does not promote auth or prompt", async () => {
    const store = memoryStore()
    await store.set(AUTH_KEY, ambientSignedOutState(1))
    const epochAdvances: number[] = []
    const { driver, counters } = createScriptedDriver({
      store,
      epochAdvances,
      onNewSession: () => ({
        sessionId: "sess_new_ambient_unauth_01",
        latestAuthStatus: UNAUTHENTICATED,
      }),
      onLoadSession: () => ({ latestAuthStatus: UNAUTHENTICATED }),
    })
    const stamp = simulatedNativeIds("claude-acp")
    const prompt = [userMsg("hello ambient unauth")]

    const first = await collect((await driver.doStream(stamp.call({ prompt, headers: headersFor(CHILD) }))).stream)
    expect(first.some((part) => part.type === "error")).toBe(true)
    expect(counters.newSessionCalls).toBe(1)
    expect(counters.promptCalls).toBe(0)
    expect(epochAdvances).toEqual([2])
    expect(parseAuthState(store.data.get(AUTH_KEY))).toMatchObject({
      state: "signed-out",
      authEpoch: 2,
    })
    expect(driver.ownsChild(CHILD)).toBe(false)
    expect(await driver.childInspection(CHILD)).toEqual({ kind: "unbound" })
    expect(parseCatalogEvidence(store.data.get(EVIDENCE_KEY))?.sessionAuthVerified).toBe(false)

    const second = await collect((await driver.doStream(stamp.call({ prompt, headers: headersFor(CHILD) }))).stream)
    expect(second.some((part) => part.type === "error")).toBe(true)
    expect(counters.newSessionCalls).toBe(2)
    expect(counters.promptCalls).toBe(0)
  })

  for (const variant of [
    { label: "absent inventory", configOptions: undefined },
    { label: "present inventory", configOptions: MODEL_INVENTORY },
  ] as const) {
    test(`loaded session with explicit unauthenticated observation and ${variant.label} does not promote auth, prompt, or attach`, async () => {
      const store = memoryStore()
      const stamp = simulatedNativeIds("claude-acp")
      const turn1Prompt = [userMsg("seed authenticated turn")]
      await seedBoundSession({
        store,
        foreignSessionId: "sess_load_unauth_01",
        stamp,
        prompt: turn1Prompt,
      })

      await store.set(AUTH_KEY, pendingAccountAuthState(2))
      const epochAdvances: number[] = []
      const { driver, counters } = createScriptedDriver({
        store,
        epochAdvances,
        onNewSession: () => ({ sessionId: "sess_unexpected_new", latestAuthStatus: UNAUTHENTICATED }),
        onLoadSession: () => ({
          ...(variant.configOptions === undefined ? {} : { configOptions: variant.configOptions }),
          latestAuthStatus: UNAUTHENTICATED,
        }),
      })
      const turn2Prompt = [...turn1Prompt, userMsg("resume under unauth load")]

      const first = await collect((await driver.doStream(stamp.call({ prompt: turn2Prompt, headers: headersFor(CHILD) }))).stream)
      expect(first.some((part) => part.type === "error")).toBe(true)
      expect(counters.newSessionCalls).toBe(0)
      expect(counters.loadSessionCalls).toBe(1)
      expect(counters.promptCalls).toBe(0)
      expect(epochAdvances).toEqual([3])
      expect(parseAuthState(store.data.get(AUTH_KEY))).toMatchObject({
        state: "signed-out",
        authEpoch: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: [{ accountId: ACCOUNT_ID, authStatus: "auth-failed" }],
      })
      expect(await driver.childInspection(CHILD)).toMatchObject({ kind: "bound", turn: 1 })
      const evidenceAfterFirst = parseCatalogEvidence(store.data.get(EVIDENCE_KEY))
      if (evidenceAfterFirst?.authEpoch === 2) {
        expect(evidenceAfterFirst.sessionAuthVerified).not.toBe(true)
      }
      const epoch2Rows = (evidenceAfterFirst?.updates ?? []).filter((row) => row.authEpoch === 2)
      expect(epoch2Rows.at(-1)?.sessionAuthVerified).toBe(false)

      const second = await collect((await driver.doStream(stamp.call({ prompt: turn2Prompt, headers: headersFor(CHILD) }))).stream)
      expect(second.some((part) => part.type === "error")).toBe(true)
      expect(counters.loadSessionCalls).toBe(2)
      expect(counters.promptCalls).toBe(0)
    })
  }

  for (const fallback of [
    { label: "unknown auth status", latestAuthStatus: UNKNOWN_AUTH },
    { label: "absent auth status", latestAuthStatus: undefined },
  ] as const) {
    test(`session/new falls back to valid sessionId for ${fallback.label} with absent inventory`, async () => {
      const store = memoryStore()
      await store.set(AUTH_KEY, pendingAccountAuthState(1))
      const epochAdvances: number[] = []
      const { driver, counters } = createScriptedDriver({
        store,
        epochAdvances,
        onNewSession: () => ({
          sessionId: "sess_new_fallback_01",
          ...(fallback.latestAuthStatus === undefined ? {} : { latestAuthStatus: fallback.latestAuthStatus }),
        }),
        onLoadSession: () => ({}),
      })
      const stamp = simulatedNativeIds("claude-acp")
      const prompt = [userMsg("hello fallback new")]

      const parts = await collect((await driver.doStream(stamp.call({ prompt, headers: headersFor(CHILD) }))).stream)
      expect(parts.some((part) => part.type === "error")).toBe(false)
      expect(counters.newSessionCalls).toBe(1)
      expect(counters.promptCalls).toBe(1)
      expect(epochAdvances).toEqual([2])
      expect(parseAuthState(store.data.get(AUTH_KEY))).toMatchObject({
        state: "signed-in",
        authEpoch: 2,
        activeAccountId: ACCOUNT_ID,
        accounts: [{ accountId: ACCOUNT_ID, authStatus: "verified" }],
      })
      expect(driver.ownsChild(CHILD)).toBe(true)
      expect(await driver.childInspection(CHILD)).toMatchObject({ kind: "bound", turn: 1 })
      await driver.close()
      expect(parseCatalogEvidence(store.data.get(EVIDENCE_KEY))?.sessionAuthVerified).toBe(true)
    })

    test(`loaded session falls back to valid sessionId for ${fallback.label} with absent inventory`, async () => {
      const store = memoryStore()
      const stamp = simulatedNativeIds("claude-acp")
      const turn1Prompt = [userMsg("seed authenticated turn")]
      await seedBoundSession({
        store,
        foreignSessionId: "sess_load_fallback_01",
        stamp,
        prompt: turn1Prompt,
      })

      await store.set(AUTH_KEY, pendingAccountAuthState(2))
      const epochAdvances: number[] = []
      const { driver, counters } = createScriptedDriver({
        store,
        epochAdvances,
        onNewSession: () => ({ sessionId: "sess_unexpected_new" }),
        onLoadSession: () => ({
          ...(fallback.latestAuthStatus === undefined ? {} : { latestAuthStatus: fallback.latestAuthStatus }),
        }),
      })
      const turn2Prompt = [...turn1Prompt, userMsg("resume fallback turn 2")]
      const turn2Parts = await collect((await driver.doStream(stamp.call({ prompt: turn2Prompt, headers: headersFor(CHILD) }))).stream)
      expect(turn2Parts.some((part) => part.type === "error")).toBe(false)
      expect(counters.newSessionCalls).toBe(0)
      expect(counters.loadSessionCalls).toBe(1)
      expect(counters.promptCalls).toBe(1)
      expect(epochAdvances).toEqual([3])
      expect(parseAuthState(store.data.get(AUTH_KEY))).toMatchObject({
        state: "signed-in",
        authEpoch: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: [{ accountId: ACCOUNT_ID, authStatus: "verified" }],
      })
      expect(await driver.childInspection(CHILD)).toMatchObject({ kind: "bound", turn: 2 })

      const turn3Prompt = [...turn2Prompt, userMsg("turn 3 reuses attached session")]
      const turn3Parts = await collect((await driver.doStream(stamp.call({ prompt: turn3Prompt, headers: headersFor(CHILD) }))).stream)
      expect(turn3Parts.some((part) => part.type === "error")).toBe(false)
      expect(counters.loadSessionCalls).toBe(1)
      expect(counters.promptCalls).toBe(2)
      await driver.close()
      expect(parseCatalogEvidence(store.data.get(EVIDENCE_KEY))?.sessionAuthVerified).toBe(true)
    })
  }
})
