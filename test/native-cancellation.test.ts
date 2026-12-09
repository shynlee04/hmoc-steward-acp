import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Message,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile, type HarnessProfile } from "../src/harness-profile"
import { fakeEngineSpawn, type FakeDialect } from "./support/engine"
import { nativeProviderOptionsNative, simulatedNativeIds } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"

// MH-44 (REQ-HARN-14 amended): child-bound driver abort semantics — pending
// admissions must not create work, live turns must see exactly one cancel.

const CHILD = "ses_child0000000000000000001"
const PARENT = "ses_parent000000000000000001"

const unrestrictedScope: NativeRoleScope = {
  kind: "resolved",
  agent: "devin-delegate",
  rules: [{ action: "*", resource: "*", effect: "allow" }],
}

interface Frame {
  readonly direction?: "in" | "out"
  readonly msg?: { readonly method?: string; readonly params?: Record<string, unknown> }
  readonly event?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isFrame = (value: unknown): value is Frame => {
  if (!isRecord(value)) return false
  if (value.direction !== undefined && value.direction !== "in" && value.direction !== "out") return false
  if (value.event !== undefined && typeof value.event !== "string") return false
  if (value.direction === undefined && value.event === undefined) return false
  if (value.msg === undefined) return true
  if (!isRecord(value.msg)) return false
  return (value.msg.method === undefined || typeof value.msg.method === "string") &&
    (value.msg.params === undefined || isRecord(value.msg.params))
}

interface MemoryStore extends NativeDelegationStore {
  readonly data: Map<string, unknown>
}

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "nd-cancel-"))
  dirs.push(dir)
  return dir
}

const readLog = (path: string): Frame[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const parsed: unknown = JSON.parse(line)
      if (!isFrame(parsed)) throw new Error(`malformed wire frame in ${path}: ${line}`)
      return parsed
    })

const sentParams = (path: string, method: string): Record<string, unknown>[] =>
  readLog(path)
    .filter((frame) => frame.direction === "in" && frame.msg?.method === method)
    .map((frame) => frame.msg?.params ?? {})

// The log may not exist yet while a poll waits for the first frame; any other
// read/parse failure is evidence and must surface.
const sentWhilePolling = (path: string, method: string): Record<string, unknown>[] => {
  try {
    return sentParams(path, method)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
}

const waitFor = async (gate: string, cond: () => boolean, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!cond() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
  if (!cond()) throw new Error(`waitFor gate "${gate}" was not reached within ${ms}ms`)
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

const makeDriver = (
  store: NativeDelegationStore,
  options: {
    readonly env?: Record<string, string>
    readonly scenario?: string
    readonly profile?: HarnessProfile
    readonly dialect?: FakeDialect
    readonly scope?: NativeRoleScope
  },
): NativeDelegationDriver => {
  const driver = createNativeDelegationDriver({
    profile: options.profile ?? devinProfile,
    roleScope: async () => options.scope ?? unrestrictedScope,
    cwd: process.cwd(),
    storage: store,
    spawnEngine: fakeEngineSpawn({
      dialect: options.dialect ?? "devin",
      ...(options.scenario === undefined ? {} : { scenario: options.scenario }),
      env: { FAKE_ACP_NATIVE_POLICY: "1", FAKE_ACP_INITIAL_MODE: "accept-edits", ...(options.env ?? {}) },
    }),
    sessionParentage: verifiedChildParentage(PARENT),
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

const callOptions = (
  headers: Record<string, string>,
  prompt: LanguageModelV3Message[],
  abortSignal?: AbortSignal,
): LanguageModelV3CallOptions => ({
  prompt,
  headers,
  providerOptions: nativeProviderOptionsNative(prompt),
  ...(abortSignal === undefined ? {} : { abortSignal }),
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

afterEach(async () => {
  const failures: unknown[] = []
  for (const driver of drivers.splice(0)) {
    try {
      await driver.close()
    } catch (error) {
      failures.push(error)
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (failures.length > 0) throw failures[0]
})

describe("native delegation admission cancellation (MH-44)", () => {
  test("wire evidence rejects malformed nested fields rather than treating them as absent traffic", () => {
    expect(isFrame({ direction: "in", msg: { method: "session/prompt", params: {} } })).toBe(true)
    expect(isFrame({ event: "cli-version" })).toBe(true)
    expect(isFrame({ direction: "in", msg: { method: 7 } })).toBe(false)
    expect(isFrame({ direction: "in", msg: { method: "session/prompt", params: [] } })).toBe(false)
    expect(isFrame({ direction: "in", msg: [] })).toBe(false)
    expect(isFrame({ event: "exit", direction: 7 })).toBe(false)
    expect(isFrame({})).toBe(false)
  })

  test("abort while the delivered-turn marker write is in flight never reaches session/prompt and restores the pre-turn record", async () => {
    const dir = scratch()
    const log = join(dir, "wire.ndjson")
    const store = memoryStore()
    // The `sent` write is the admission's last storage await before the turn
    // stream exists — holding it parks the pending-admission window
    // deterministically, after foreign session creation is already durable.
    let releaseSent: () => void = () => { }
    let sentHeld = false
    const held = new Promise<void>((resolve) => { releaseSent = resolve })
    const gated: MemoryStore = {
      data: store.data,
      get: store.get,
      remove: store.remove,
      set: async (key, value) => {
        if (
          !sentHeld &&
          typeof value === "object" &&
          value !== null &&
          "phase" in value &&
          value.phase === "sent"
        ) {
          sentHeld = true
          await held
        }
        await store.set(key, value)
      },
    }
    const driver = makeDriver(gated, { scenario: "jobs", env: { FAKE_ACP_LOG: log } })
    const abort = new AbortController()
    const { stream } = await driver.doStream(
      callOptions(childHeaders(CHILD, "primary"), [userMsg("ND-HOLD")], abort.signal),
    )
    const drained = collect(stream)
    try {
      await waitFor("admission parked on the delivered-turn marker write", () => sentHeld)
      abort.abort(new Error("host interrupted the assistant step"))
      releaseSent()
      const parts = await drained
      await waitFor("aborted admission settled", () => driver.inFlightClaim(CHILD) === undefined)
      expect(sentParams(log, "session/new")).toHaveLength(1)
      expect(sentParams(log, "session/prompt")).toHaveLength(0)
      expect(sentParams(log, "session/cancel")).toHaveLength(0)
      expect(parts.find((part) => part.type === "finish")).toBeUndefined()
      expect(parts.find((part) => part.type === "error")).toBeUndefined()
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ phase: "bound", turn: 0 })
      const second = await driver.doStream(
        callOptions(childHeaders(CHILD, "primary"), [userMsg("follow up")]),
      )
      const secondParts = await collect(second.stream)
      expect(sentParams(log, "session/prompt")).toHaveLength(1)
      expect(secondParts.find((part) => part.type === "finish")).toBeDefined()
    } finally {
      releaseSent()
    }
  })

  test("abort during a live admitted turn sends session/cancel exactly once and emits no finish", async () => {
    const dir = scratch()
    const log = join(dir, "wire.ndjson")
    const store = memoryStore()
    const driver = makeDriver(store, { scenario: "jobs", env: { FAKE_ACP_LOG: log } })
    const abort = new AbortController()
    const { stream } = await driver.doStream(
      callOptions(childHeaders(CHILD, "primary"), [userMsg("ND-HOLD")], abort.signal),
    )
    const drained = collect(stream)
    await waitFor("prompt dispatched to the foreign side", () => sentWhilePolling(log, "session/prompt").length === 1)
    abort.abort(new Error("host interrupted the assistant step"))
    const parts = await drained
    await waitFor("cancelled turn settled", () => driver.inFlightClaim(CHILD) === undefined)
    expect(sentParams(log, "session/prompt")).toHaveLength(1)
    expect(sentParams(log, "session/cancel")).toHaveLength(1)
    expect(parts.find((part) => part.type === "finish")).toBeUndefined()
    expect(parts.find((part) => part.type === "error")).toBeUndefined()
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignAck: { turn: 1, stopReason: "cancelled" },
    })
  })

  // Cancellation parity: the same wire proof for the remaining dialects,
  // each driven as its real registered profile through fake-acp.
  for (const row of [
    { profile: claudeAcpProfile, dialect: "claude-acp" as const },
    { profile: cursorProfile, dialect: "cursor" as const },
    { profile: githubCopilotProfile, dialect: "github-copilot" as const },
  ]) {
    test(`abort during a live ${row.dialect} turn sends session/cancel exactly once and emits no finish`, async () => {
      const dir = scratch()
      const log = join(dir, "wire.ndjson")
      const store = memoryStore()
      const driver = makeDriver(store, {
        scenario: "jobs",
        profile: row.profile,
        dialect: row.dialect,
        scope: {
          kind: "resolved",
          agent: row.profile.internalAgent,
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        },
        env: { FAKE_ACP_LOG: log },
      })
      const abort = new AbortController()
      const ids = simulatedNativeIds(row.profile.provider)
      const prompt = [userMsg("ND-HOLD")]
      const { stream } = await driver.doStream({
        prompt,
        headers: childHeaders(CHILD, "primary"),
        providerOptions: ids.providerOptions(prompt),
        abortSignal: abort.signal,
      })
      const drained = collect(stream)
      await waitFor("prompt dispatched to the foreign side", () => sentWhilePolling(log, "session/prompt").length === 1)
      abort.abort(new Error("host interrupted the assistant step"))
      const parts = await drained
      await waitFor("cancelled turn settled", () => driver.inFlightClaim(CHILD) === undefined)
      expect(sentParams(log, "session/prompt")).toHaveLength(1)
      expect(sentParams(log, "session/cancel")).toHaveLength(1)
      expect(parts.find((part) => part.type === "finish")).toBeUndefined()
      expect(parts.find((part) => part.type === "error")).toBeUndefined()
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
        foreignAck: { turn: 1, stopReason: "cancelled" },
      })
    })
  }
})
