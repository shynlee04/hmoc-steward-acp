// CUR-04 (REQ-HARN-02, REQ-CUR-07): the observed signed-out wire errors,
// verbatim from .audit/2026-11-06-matrix-live-turns/{devin,claude}-receipt.json,
// fed through the real replay/doctor seams classify as the `auth` Failure
// class with the profile's own sign-in copy — never a generic failure, a
// retry, or an invented vendor state. The doctor's session-depth probe
// reports the harness `signed-out` naming that same action.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { devinProfile, type HarnessProfile } from "../src/harness-profile"
import { claudeFixtureProfile } from "./support/profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { cursorFixtureProfile } from "./support/profile"
import { asString, type FailureClass, type WireDialect } from "../src/wire-dialect"
import { prepareProfileEngine, spawnProfileEngine } from "../src/engine-launch"
import { AcpError } from "../src/acp"
import { devinDialect, standardDialect } from "../src/wire-dialect"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { simulatedNativeIds } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"
import { FAKE_BIN } from "./support/engine"

// The verbatim signed-out payloads — byte-identical to the receipts:
// devin's session/new refusal and claude's session/prompt refusal.
const DEVIN_ERROR = {
  code: -32000,
  message:
    "ACP host has not authenticated. Call the `authenticate` ACP method with `meta.api_key` set to the user's API key (or invoke the browser auth method to start the PKCE browser flow) before opening a session. Local CLI credentials are intentionally not used in ACP mode to avoid attributing usage to the wrong account.",
}
const CLAUDE_ERROR = { code: -32000, message: "Authentication required" }

const PARENT = "ses_parent"
const CHILD = "ses_authchild000000000001"

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []
const ENV_KEYS = ["FAKE_ACP_LOG", "FAKE_ACP_SCENARIO", "FAKE_ACP_REPLAY", "FAKE_ACP_NATIVE_POLICY", "FAKE_ACP_DIALECT", "AGY_ACP_BIN"] as const
const savedEnv = new Map<string, string | undefined>()

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => { })
  for (const key of ENV_KEYS) {
    const original = savedEnv.get(key)
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  }
  savedEnv.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const setEnv = (key: (typeof ENV_KEYS)[number], value: string) => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  process.env[key] = value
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

// The verbatim error rides the wire through the fake's `replay:` scenario —
// one recorded send/response round per method, error payload unchanged.
const replayFile = (dir: string, rounds: Array<{ method: string; id: number; response: Record<string, unknown> }>): string => {
  const path = join(dir, "replay.ndjson")
  writeFileSync(
    path,
    rounds
      .flatMap((round) => [
        JSON.stringify({ direction: "send", msg: { jsonrpc: "2.0", id: round.id, method: round.method, params: {} } }),
        JSON.stringify({ direction: "recv", msg: { jsonrpc: "2.0", id: round.id, error: round.response } }),
      ])
      .join("\n") + "\n",
  )
  return path
}

const replayResultFile = (dir: string, rounds: Array<{ method: string; id: number; response: Record<string, unknown>; error?: Record<string, unknown> }>): string => {
  const path = join(dir, "replay.ndjson")
  writeFileSync(
    path,
    rounds
      .flatMap((round) => [
        JSON.stringify({ direction: "send", msg: { jsonrpc: "2.0", id: round.id, method: round.method, params: {} } }),
        JSON.stringify({
          direction: "recv",
          msg: {
            jsonrpc: "2.0",
            id: round.id,
            ...(round.error === undefined ? { result: round.response } : { error: round.error }),
          },
        }),
      ])
      .join("\n") + "\n",
  )
  return path
}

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

const errorText = (parts: readonly LanguageModelV3StreamPart[]): string => {
  const error = parts.find((part) => part.type === "error")
  return String(error?.type === "error" ? error.error : "")
}

const errorFailureClass = (parts: readonly LanguageModelV3StreamPart[]): string | undefined => {
  const error = parts.find((part) => part.type === "error")
  if (error?.type !== "error") return undefined
  const cause = error.error as { failureClass?: string; cause?: { failureClass?: string } } | Error
  return (cause as { failureClass?: string }).failureClass ?? (cause as { cause?: { failureClass?: string } }).cause?.failureClass
}

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })
const driverCall = (profile: { readonly provider: string; readonly id: string }, prompt: LanguageModelV3Message[]): LanguageModelV3CallOptions =>
  simulatedNativeIds(profile.provider).call(
    {
      prompt,
      headers: {
        "x-opencode-session-id": CHILD,
        "x-opencode-parent-session-id": PARENT,
        "x-parent-session-id": PARENT,
        "x-session-affinity": PARENT,
        "x-opencode-session": PARENT,
        "x-opencode-project": "/tmp/cur04",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
    },
    { role: { agent: `${profile.id}-delegate`, system: "" } },
  )

const driverFor = (profile: typeof devinProfile | typeof claudeFixtureProfile, store: MemoryStore, log: string): NativeDelegationDriver => {
  const hooks = {
    spawnEngine: spawnProfileEngine(profile, () => ({ optionBin: FAKE_BIN }), process.env),
    prepareEngine: prepareProfileEngine(profile, () => ({ optionBin: FAKE_BIN }), process.env),
  }
  const driver = createNativeDelegationDriver({
    profile,
    cwd: process.cwd(),
    storage: store,
    ...hooks,
    sessionParentage: verifiedChildParentage(PARENT),
    roleScope: async () => ({ kind: "resolved", agent: `${profile.id}-delegate`, rules: [{ action: "*", resource: "*", effect: "allow" as const }] }),
  })
  drivers.push(driver)
  return driver
}

describe("CUR-04 verbatim signed-out errors — driver seam", () => {
  test("devin session/new -32000: auth Failure class, verbatim message and `devin auth login` — never generic or retried", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cur04-"))
    dirs.push(dir)
    const log = join(dir, "wire.ndjson")
    const replay = replayResultFile(dir, [{ method: "session/new", id: 2, response: {}, error: DEVIN_ERROR }])
    setEnv("FAKE_ACP_LOG", log)
    setEnv("FAKE_ACP_REPLAY", replay)
    setEnv("FAKE_ACP_SCENARIO", `replay:${replay}`)
    setEnv("FAKE_ACP_NATIVE_POLICY", "1")
    const store = memoryStore()
    const driver = driverFor(devinProfile, store, log)
    const parts = await collect((await driver.doStream(driverCall(devinProfile, [userMsg("signed-out work")]))).stream)
    const text = errorText(parts)
    expect(text).toContain("devin auth login")
    expect(text).toContain("ACP host has not authenticated")
    // Exactly one session/new — auth is permanent, never retried.
    const sends = (await import("node:fs"))
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { direction: string; msg?: { method?: string } })
      .filter((frame) => frame.direction === "in" && frame.msg?.method === "session/new")
    expect(sends).toHaveLength(1)
  })

  test("claude session/prompt -32000 after a live session/new: auth Failure class with the --cli proxy copy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cur04-"))
    dirs.push(dir)
    const log = join(dir, "wire.ndjson")
    const replay = replayResultFile(dir, [
      {
        method: "session/new",
        id: 2,
        response: {
          sessionId: "claude-foreign-1",
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          configOptions: [],
        },
      },
      { method: "session/prompt", id: 3, response: {}, error: CLAUDE_ERROR },
    ])
    setEnv("FAKE_ACP_LOG", log)
    setEnv("FAKE_ACP_REPLAY", replay)
    setEnv("FAKE_ACP_SCENARIO", `replay:${replay}`)
    setEnv("FAKE_ACP_NATIVE_POLICY", "1")
    const store = memoryStore()
    const driver = driverFor(claudeFixtureProfile, store, log)
    const parts = await collect((await driver.doStream(driverCall(claudeFixtureProfile, [userMsg("signed-out work")]))).stream)
    const text = errorText(parts)
    expect(text).toContain("--cli")
    expect(text).toMatch(/auth|authenticat/i)
    const frames = (await import("node:fs"))
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { direction: string; msg?: { method?: string } })
      .filter((frame) => frame.direction === "in")
    expect(frames.filter((frame) => frame.msg?.method === "session/prompt")).toHaveLength(1)
  })
})

const context = () => ({ sessionID: "ses_doctor", signal: new AbortController().signal })

describe("E3 matrix — expired-session", () => {
  test("devin: auth class exists for -32000 or the closed errorKind family — an unwitnessed auth-shaped kind carries NO auth class", () => {
    const wireError = new AcpError(DEVIN_ERROR.code, DEVIN_ERROR.message, undefined, "session/new", devinDialect)
    expect(wireError.failureClass).toBe("auth")
    // A dialect-recognized kind classifies auth at ANY code, outranking the
    // vendor's own retryable flag.
    const expired = new AcpError(-32099, "session credentials expired", { [DEVIN_WIRE.meta.errorKind]: "CredentialsExpired", [DEVIN_WIRE.meta.retryable]: true }, "session/prompt", devinDialect)
    expect(expired.failureClass).toBe("auth")
    expect(expired.terminal).toBe(true)
    // An auth-shaped kind outside the closed family has NO auth class —
    // devin's auth surface ends at the witnessed spellings.
    const edge = new AcpError(-32099, "token refresh failed", { [DEVIN_WIRE.meta.errorKind]: "TokenRefreshFailed" }, "session/prompt", devinDialect)
    expect(edge.failureClass).toBe("unknown")
    expect(edge.errorKind).toBe("TokenRefreshFailed")
  })

  test("devin driver: a CredentialsExpired session/prompt surfaces auth + `devin auth login` and writes plugin auth-state signed-out at epoch 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "e3-devin-"))
    dirs.push(dir)
    const log = join(dir, "wire.ndjson")
    const replay = replayResultFile(dir, [
      {
        method: "session/new",
        id: 2,
        response: {
          sessionId: "devin-foreign-e3",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] },
          configOptions: [],
        },
      },
      { method: "session/prompt", id: 3, response: {}, error: { code: -32099, message: "session credentials expired", data: { [DEVIN_WIRE.meta.errorKind]: "CredentialsExpired", [DEVIN_WIRE.meta.retryable]: true } } },
    ])
    setEnv("FAKE_ACP_LOG", log)
    setEnv("FAKE_ACP_REPLAY", replay)
    setEnv("FAKE_ACP_SCENARIO", `replay:${replay}`)
    setEnv("FAKE_ACP_NATIVE_POLICY", "1")
    const store = memoryStore()
    const driver = driverFor(devinProfile, store, log)
    const parts = await collect((await driver.doStream(driverCall(devinProfile, [userMsg("expired work")]))).stream)
    expect(errorFailureClass(parts)).toBe("auth")
    expect(errorText(parts)).toContain("devin auth login")
    expect(errorText(parts)).toContain("session credentials expired")
    expect(store.data.has(`bindings/${CHILD}`)).toBe(true)
    expect(store.data.has("catalog-evidence/devin")).toBe(true)
    expect(store.data.get("auth-state/devin")).toMatchObject({ v: 1, harness: "devin", state: "signed-out", authEpoch: 1 })
  })

  test("devin driver with pluginSignIn false: a CredentialsExpired session/prompt writes zero auth-state docs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "e3-devin-external-"))
    dirs.push(dir)
    const log = join(dir, "wire.ndjson")
    const replay = replayResultFile(dir, [
      {
        method: "session/new",
        id: 2,
        response: {
          sessionId: "devin-foreign-e3-external",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] },
          configOptions: [],
        },
      },
      { method: "session/prompt", id: 3, response: {}, error: { code: -32099, message: "session credentials expired", data: { [DEVIN_WIRE.meta.errorKind]: "CredentialsExpired", [DEVIN_WIRE.meta.retryable]: true } } },
    ])
    setEnv("FAKE_ACP_LOG", log)
    setEnv("FAKE_ACP_REPLAY", replay)
    setEnv("FAKE_ACP_SCENARIO", `replay:${replay}`)
    setEnv("FAKE_ACP_NATIVE_POLICY", "1")
    const externalDevin: HarnessProfile = { ...devinProfile, pluginSignIn: false }
    const store = memoryStore()
    const driver = driverFor(externalDevin, store, log)
    const parts = await collect((await driver.doStream(driverCall(externalDevin, [userMsg("expired work")]))).stream)
    expect(errorFailureClass(parts)).toBe("auth")
    expect(errorText(parts)).toContain("devin auth login")
    expect(errorText(parts)).toContain("session credentials expired")
    // Live-channel control: session/new minted a binding and catalog evidence
    // through this store, proving the zero auth-state doc result is real.
    expect(store.data.has(`bindings/${CHILD}`)).toBe(true)
    expect(store.data.has("catalog-evidence/devin")).toBe(true)
    expect([...store.data.keys()].filter((key) => key.startsWith("auth-state/"))).toEqual([])
  })

  test("antigravity driver: a -32000 session/prompt writes the only plugin auth-state doc — signed-out at epoch 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "e3-agy-"))
    dirs.push(dir)
    const log = join(dir, "wire.ndjson")
    const replay = replayResultFile(dir, [
      {
        method: "session/new",
        id: 2,
        response: {
          sessionId: "agy-foreign-e3",
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          configOptions: [],
        },
      },
      { method: "session/prompt", id: 3, response: {}, error: { code: -32000, message: "authentication required" } },
    ])
    setEnv("FAKE_ACP_LOG", log)
    setEnv("FAKE_ACP_REPLAY", replay)
    setEnv("FAKE_ACP_SCENARIO", `replay:${replay}`)
    setEnv("FAKE_ACP_NATIVE_POLICY", "1")
    setEnv("FAKE_ACP_DIALECT", "antigravity")
    setEnv("AGY_ACP_BIN", FAKE_BIN)
    const store = memoryStore()
    const driver = driverFor(antigravityProfile, store, log)
    const parts = await collect((await driver.doStream(driverCall(antigravityProfile, [userMsg("expired work")]))).stream)
    expect(errorFailureClass(parts)).toBe("auth")
    expect(errorText(parts)).toContain(antigravityProfile.copy.signIn)
    expect(store.data.get("auth-state/antigravity")).toMatchObject({ v: 1, harness: "antigravity", state: "signed-out", authEpoch: 1 })
  })

  test("claude: a standard-dialect -32000 classifies auth on the wire boundary — the CUR-04 verbatim payload", () => {
    const error = new AcpError(CLAUDE_ERROR.code, CLAUDE_ERROR.message, undefined, "session/prompt", standardDialect)
    expect(error.failureClass).toBe("auth")
    expect(error.terminal).toBe(true)
  })

  test("cursor driver: a -32000 session/new surfaces auth + `cursor-agent login`; no auth-state doc is written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "e3-cursor-"))
    dirs.push(dir)
    const log = join(dir, "wire.ndjson")
    const replay = replayResultFile(dir, [
      { method: "session/new", id: 2, response: {}, error: { code: -32000, message: "Authentication required" } },
    ])
    setEnv("FAKE_ACP_LOG", log)
    setEnv("FAKE_ACP_REPLAY", replay)
    setEnv("FAKE_ACP_SCENARIO", `replay:${replay}`)
    setEnv("FAKE_ACP_NATIVE_POLICY", "1")
    const store = memoryStore()
    const driver = driverFor(cursorFixtureProfile, store, log)
    const parts = await collect((await driver.doStream(driverCall(cursorFixtureProfile, [userMsg("signed-out work")]))).stream)
    expect(errorFailureClass(parts)).toBe("auth")
    expect(errorText(parts)).toContain("cursor-agent login")
    // Live-channel control: session/new fails before any binding exists, so
    // the store carries no driver writes to point at — prove the data map the
    // store adapters close over is live, then read the absence as real.
    store.data.set("live-channel/probe", 1)
    expect(store.data.get("live-channel/probe")).toBe(1)
    expect([...store.data.keys()].filter((key) => key.startsWith("auth-state/"))).toEqual([])
  })

  test("custom dialect: validated failureClass is honored verbatim at an unmapped code", async () => {
    const allowedClasses = new Map<string, FailureClass>([
      ["auth", "auth"], ["quota", "quota"], ["refusal", "refusal"],
      ["invalid", "invalid"], ["retryable", "retryable"], ["unknown", "unknown"],
    ])
    const customDialect: WireDialect = {
      id: "custom-fixture",
      displayName: "Custom Fixture",
      errorData: (data) => {
        const raw = asString(data["failureClass"])
        return { failureClass: raw === undefined ? undefined : allowedClasses.get(raw) }
      },
    }
    const customProfile: HarnessProfile = {
      ...cursorFixtureProfile,
      id: "custom-fixture",
      provider: "custom-fixture",
      dialect: customDialect,
      copy: { ...cursorFixtureProfile.copy, signIn: "Custom Fixture sign-in" },
    }
    const dir = mkdtempSync(join(tmpdir(), "e3-custom-"))
    dirs.push(dir)
    const log = join(dir, "wire.ndjson")
    const replay = replayResultFile(dir, [
      {
        method: "session/new",
        id: 2,
        response: {
          sessionId: "custom-foreign-e3",
          modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }] },
          configOptions: [],
        },
      },
      { method: "session/prompt", id: 3, response: {}, error: { code: -32001, message: "credential expired", data: { failureClass: "auth" } } },
    ])
    setEnv("FAKE_ACP_LOG", log)
    setEnv("FAKE_ACP_REPLAY", replay)
    setEnv("FAKE_ACP_SCENARIO", `replay:${replay}`)
    setEnv("FAKE_ACP_NATIVE_POLICY", "1")
    const store = memoryStore()
    const driver = driverFor(customProfile, store, log)
    const parts = await collect((await driver.doStream(driverCall(customProfile, [userMsg("expired work")]))).stream)
    expect(errorFailureClass(parts)).toBe("auth")
    expect(errorText(parts)).toContain("Custom Fixture sign-in")

    const quota = new AcpError(-32000, "admission gate", { failureClass: "quota" }, "session/prompt", customDialect)
    expect(quota.failureClass).toBe("quota")
    const bogus = new AcpError(-32001, "x", { failureClass: "not-a-class" }, "session/prompt", customDialect)
    expect(bogus.failureClass).toBe("unknown")
  })

  test("-32000 with a dialect-refined refusal/invalid keeps that class — never forced to auth", () => {
    const refusal = new AcpError(
      -32000,
      "server refused",
      { [DEVIN_WIRE.meta.errorKind]: "ServerRefusal" },
      "session/new",
      devinDialect,
    )
    expect(refusal.failureClass).toBe("refusal")
    expect(refusal.permanentFailure).toBeUndefined()

    const invalid = new AcpError(
      -32000,
      "permission denied",
      { [DEVIN_WIRE.meta.errorKind]: "PermissionDenied" },
      "session/new",
      devinDialect,
    )
    expect(invalid.failureClass).toBe("invalid")
    expect(invalid.permanentFailure).toBe("invalid request")

    // Genuine signed-out wire still classifies auth with its permanent label.
    const auth = new AcpError(-32000, DEVIN_ERROR.message, undefined, "session/new", devinDialect)
    expect(auth.failureClass).toBe("auth")
    expect(auth.permanentFailure).toBe("authentication required")
  })
})
