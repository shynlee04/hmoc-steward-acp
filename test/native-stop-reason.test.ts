import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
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
import { devinProfile } from "../src/harness-profile"
import { fakeEngineSpawn } from "./support/engine"
import { nativeProviderOptionsNative } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"

// MH-44 (REQ-HARN-14 amended): the stop-reason table is total and explicit.
//
// ACP v1's `PromptResponse.stopReason` is REQUIRED and its `StopReason` enum
// has exactly five members (schema/v1 `StopReason`):
// `end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled`.
// Two further rows are vendor extensions outside that enum and are preserved
// as themselves: `error` (a real failure) and `stop_sequence` (a clean stop).
// There is NO catch-all: an absent reason, an unrecognised reason and a
// `cancelled` this client never asked for are each a named, structured error.
//
// Unified `other` is what the pinned host normalizes to `unknown` and then
// fails as `InvalidProviderOutputError(classification: "incomplete-stream")`,
// which `isRetryable` retries — so it must never be emitted from this path.
//
// The real `src/acp.ts` client is in the path: the peer is a deterministic
// replay fixture whose `session/prompt` result is varied per case, so the
// client's own decode of the response is under test, not a stub of it.

const CHILD = "ses_child0000000000000000001"
const PARENT = "ses_parent000000000000000001"
const FOREIGN = "foreign-stop-reason-1"

const unrestrictedScope: NativeRoleScope = {
  kind: "resolved",
  agent: "devin-delegate",
  rules: [{ action: "*", resource: "*", effect: "allow" }],
}

interface Frame {
  readonly direction: "in" | "out"
  readonly msg?: { readonly method?: string; readonly params?: Record<string, unknown> }
}

interface MemoryStore extends NativeDelegationStore {
  readonly data: Map<string, unknown>
}

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "nd-stop-"))
  dirs.push(dir)
  return dir
}

const readLog = (path: string): Frame[] => {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Frame)
  } catch {
    return []
  }
}

const sentParams = (path: string, method: string): Record<string, unknown>[] =>
  readLog(path)
    .filter((frame) => frame.direction === "in" && frame.msg?.method === method)
    .map((frame) => frame.msg!.params ?? {})

const waitFor = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!cond() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
}

// The deterministic peer: a full ndjson replay of one fresh-child turn whose
// `session/prompt` result is the case under test. `promptResult` is written
// verbatim, so a case can omit `stopReason` entirely or send a value ACP v1
// does not define.
const peerFixture = (dir: string, promptResult: Record<string, unknown>): string => {
  const frames: Record<string, unknown>[] = [
    { direction: "send", msg: { jsonrpc: "2.0", id: 1, method: "initialize" } },
    {
      direction: "recv",
      msg: { jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } },
    },
    { direction: "send", msg: { jsonrpc: "2.0", id: 2, method: "session/new" } },
    {
      direction: "recv",
      msg: {
        jsonrpc: "2.0",
        id: 2,
        result: {
          sessionId: FOREIGN,
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        },
      },
    },
    { direction: "send", msg: { jsonrpc: "2.0", id: 3, method: "session/prompt" } },
    { direction: "recv", msg: { jsonrpc: "2.0", id: 3, result: promptResult } },
  ]
  const path = join(dir, "peer.ndjson")
  writeFileSync(path, `${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`)
  return path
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
  options: { readonly env?: Record<string, string>; readonly scenario?: string },
): NativeDelegationDriver => {
  const driver = createNativeDelegationDriver({
    profile: devinProfile,
    roleScope: async () => unrestrictedScope,
    cwd: process.cwd(),
    storage: store,
    spawnEngine: fakeEngineSpawn({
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

const finishOf = (parts: readonly LanguageModelV3StreamPart[]): LanguageModelV3FinishReason | undefined => {
  const finish = parts.find((part) => part.type === "finish")
  return finish?.type === "finish" ? finish.finishReason : undefined
}

const errorPartOf = (parts: readonly LanguageModelV3StreamPart[]): unknown => {
  const error = parts.find((part) => part.type === "error")
  return error?.type === "error" ? error.error : undefined
}

const errorTextOf = (parts: readonly LanguageModelV3StreamPart[]): string => String(errorPartOf(parts) ?? "")

const errorNameOf = (parts: readonly LanguageModelV3StreamPart[]): string => {
  const error = errorPartOf(parts)
  return error instanceof Error ? error.name : ""
}

// Drive one fresh child turn against a peer whose `session/prompt` result is
// `promptResult` and return the stream parts the driver emitted.
const runTurn = async (promptResult: Record<string, unknown>): Promise<LanguageModelV3StreamPart[]> => {
  const dir = scratch()
  const driver = makeDriver(memoryStore(), { env: { FAKE_ACP_REPLAY: peerFixture(dir, promptResult) } })
  const { stream } = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("stop-reason case")]))
  return await collect(stream)
}

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Unified = LanguageModelV3FinishReason["unified"]

// The table. Each row is the raw reason the peer reported, the unified value
// this provider must emit, and the part that must carry it. The five ACP v1
// members map one-to-one; the two vendor rows are preserved as themselves.
const mappedRows: ReadonlyArray<readonly [string, Unified, string]> = [
  ["end_turn", "stop", "the ACP v1 clean stop (the seam's `complete`)"],
  ["max_tokens", "length", "the ACP v1 token ceiling"],
  ["max_turn_requests", "length", "the ACP v1 turn ceiling — never `other`"],
  ["refusal", "content-filter", "the ACP v1 refusal (the seam's refusal class)"],
  ["stop_sequence", "stop", "the preserved vendor extension — a clean stop"],
  ["error", "error", "the preserved vendor extension — a real failure"],
]

describe("native delegation stop-reason table (MH-44)", () => {
  for (const [raw, unified, why] of mappedRows) {
    test(`mapped-stop-reason: raw ${raw} ends the turn as ${unified} (${why})`, async () => {
      const parts = await runTurn({ stopReason: raw })
      expect(finishOf(parts)).toEqual({ unified, raw })
      expect(errorTextOf(parts)).toBe("")
    })
  }

  test("absent-stop-reason: an omitted stopReason is a named protocol violation quoting the omission, never a fabricated value", async () => {
    const parts = await runTurn({})
    expect(finishOf(parts)).toBeUndefined()
    const text = errorTextOf(parts)
    expect(text).toContain("stopReason")
    expect(text.toLowerCase()).toContain("omitted")
    expect(errorNameOf(parts)).toBe("StopReasonViolationError")
    // The deleted invention must not survive in any form.
    expect(JSON.stringify(parts)).not.toContain("unknown")
  })

  test("unrecognised-stop-reason: an unknown raw reason is a named error quoting the raw string verbatim", async () => {
    const parts = await runTurn({ stopReason: "totally_made_up_reason" })
    expect(finishOf(parts)).toBeUndefined()
    expect(errorTextOf(parts)).toContain("totally_made_up_reason")
    expect(errorNameOf(parts)).toBe("StopReasonViolationError")
  })

  test("malformed-stop-reason: a present non-string reason is named by its own value, never reported as an omission", async () => {
    const parts = await runTurn({ stopReason: 42 })
    expect(finishOf(parts)).toBeUndefined()
    const text = errorTextOf(parts)
    // The peer did not omit the field, so claiming an omission would be a lie.
    expect(text).not.toContain("omitted")
    expect(text).toContain("unrecognised")
    expect(text).toContain("42")
    expect(errorNameOf(parts)).toBe("StopReasonViolationError")
  })

  test("cancelled-without-client-cancel: a cancelled the peer volunteered is a named error stating no session/cancel was sent", async () => {
    const dir = scratch()
    const log = join(dir, "wire.ndjson")
    const driver = makeDriver(memoryStore(), {
      env: { FAKE_ACP_REPLAY: peerFixture(dir, { stopReason: "cancelled" }), FAKE_ACP_LOG: log },
    })
    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("no cancel sent")]))).stream,
    )
    // This client never cancelled: the foreign side volunteered `cancelled`.
    expect(sentParams(log, "session/cancel")).toHaveLength(0)
    expect(finishOf(parts)).toBeUndefined()
    const text = errorTextOf(parts)
    expect(text).toContain("cancelled")
    expect(text).toContain("session/cancel")
    expect(errorNameOf(parts)).toBe("StopReasonViolationError")
  })

  test("cancelled-after-client-cancel: a client-initiated interruption ends the turn with no finish and no error — never `other`, never a failure", async () => {
    const dir = scratch()
    const log = join(dir, "wire.ndjson")
    const store = memoryStore()
    // The `jobs` peer holds the turn until this client's session/cancel.
    const driver = makeDriver(store, { scenario: "jobs", env: { FAKE_ACP_LOG: log } })
    const { stream } = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("ND-HOLD")]))
    const parts: LanguageModelV3StreamPart[] = []
    const done = (async () => {
      const reader = stream.getReader()
      for (; ;) {
        const next = await reader.read()
        if (next.done) return
        parts.push(next.value)
      }
    })()
    await waitFor(() => sentParams(log, "session/prompt").length === 1)
    // The steer seam preempts the live turn: this is the route a future
    // preempt takes, and it must not enqueue a finish for the aborted turn.
    if (driver.preemptTurn === undefined) throw new Error("the native driver must expose the steer preempt seam")
    await driver.preemptTurn(CHILD)
    await done
    expect(sentParams(log, "session/cancel")).toHaveLength(1)
    expect(finishOf(parts)).toBeUndefined()
    expect(errorTextOf(parts)).toBe("")
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignAck: { turn: 1, stopReason: "cancelled" },
    })
  })

  test("no-other: no row of the table ever emits the unified `other` the host retries as an unknown finish", async () => {
    const rows: readonly Record<string, unknown>[] = [
      ...mappedRows.map(([raw]) => ({ stopReason: raw })),
      {},
      { stopReason: "totally_made_up_reason" },
      { stopReason: "cancelled" },
    ]
    for (const row of rows) {
      const parts = await runTurn(row)
      expect(finishOf(parts)?.unified).not.toBe("other")
      expect(JSON.stringify(parts)).not.toContain('"other"')
    }
  })
})
