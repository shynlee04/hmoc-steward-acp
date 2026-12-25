import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, standardDialect } from "../src/acp"
import { asRecord, asString } from "../src/acp-types"
import { probeDiscoveryCandidate, type ProbeEnginePort } from "../src/core/discovery-probe"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { devinProfile } from "../src/harness-profile"
import { ensureSession } from "../src/opencode/runtime/engine-session"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { until } from "./support/drive"

const FAKE = new URL("./fake-acp.ts", import.meta.url).pathname

const dirs: string[] = []
const clients: Acp[] = []

const logPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "acp-v2-70-neg-"))
  dirs.push(dir)
  return join(dir, "wire.ndjson")
}

interface ParsedFrame {
  readonly direction?: string
  readonly event?: string
  readonly method?: string
  readonly protocolVersion?: unknown
}

const readFrames = (path: string): readonly ParsedFrame[] => {
  const text = readFileSync(path, "utf8")
  const out: ParsedFrame[] = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    const rec = asRecord(JSON.parse(line))
    if (rec === undefined) continue
    const msg = asRecord(rec.msg)
    const params = asRecord(msg?.params)
    out.push({
      direction: asString(rec.direction),
      event: asString(rec.event),
      method: asString(msg?.method),
      protocolVersion: params?.protocolVersion,
    })
  }
  return out
}

const sentMethods = (path: string): readonly string[] =>
  readFrames(path)
    .filter((frame) => frame.direction === "in" && frame.method !== undefined)
    .map((frame) => frame.method ?? "")

const hasExitMarker = (path: string): boolean =>
  readFrames(path).some((frame) => frame.event === "exit" || frame.event === "sigterm")

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP-V2-70 V2 strict runtime initialize negotiation", () => {
  const rejectedCases: ReadonlyArray<{ readonly label: string; readonly env: Record<string, string> }> = [
    { label: "absent protocolVersion", env: { FAKE_ACP_INIT_PROTOCOL_VERSION: "absent" } },
    { label: "null protocolVersion", env: { FAKE_ACP_INIT_PROTOCOL_VERSION: "null" } },
    { label: "string \"1\" protocolVersion", env: { FAKE_ACP_INIT_PROTOCOL_VERSION: JSON.stringify("1") } },
    { label: "fractional 1.5 protocolVersion", env: { FAKE_ACP_INIT_PROTOCOL_VERSION: "1.5" } },
    { label: "unsafe integer 9007199254740992", env: { FAKE_ACP_INIT_PROTOCOL_VERSION: "9007199254740992" } },
    { label: "zero protocolVersion", env: { FAKE_ACP_INIT_PROTOCOL_VERSION: "0" } },
    { label: "protocolVersion 2", env: { FAKE_ACP_INIT_PROTOCOL_VERSION: "2" } },
    { label: "non-object null initialize result", env: { FAKE_ACP_INIT_RESULT_RAW: "null" } },
    { label: "non-object array initialize result", env: { FAKE_ACP_INIT_RESULT_RAW: "[]" } },
  ]

  for (const scenario of rejectedCases) {
    test(`runtime Acp.spawn rejects ${scenario.label} and closes before any session or prompt call`, async () => {
      const log = logPath()
      await expect(
        Acp.spawn({
          argv: [FAKE, "acp"],
          cwd: process.cwd(),
          autoApprove: false,
          requestTimeoutMs: 5_000,
          dialect: standardDialect,
          env: {
            FAKE_ACP_LOG: log,
            FAKE_ACP_SCENARIO: "basic",
            ...scenario.env,
          },
        }),
      ).rejects.toThrow(/initialize|protocol/i)

      await until(() => hasExitMarker(log), 3_000)
      const frames = readFrames(log)
      const inbound = frames.filter((frame) => frame.direction === "in" && frame.method !== undefined)
      expect(inbound.map((frame) => frame.method)).toEqual(["initialize"])
      expect(inbound[0]?.protocolVersion).toBe(1)
    })
  }

  test("explicit diagnostic mode reads sparse SET-02 facts, invents none, exposes no session API, and sends zero session requests", async () => {
    const log = logPath()
    const inspection = await Acp.spawn({
      argv: [FAKE, "acp"],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5_000,
      dialect: standardDialect,
      mode: "diagnostic",
      env: {
        FAKE_ACP_LOG: log,
        FAKE_ACP_SCENARIO: "basic",
        FAKE_ACP_INIT_MALFORMED: "1",
      },
    })

    expect(inspection.mode).toBe("diagnostic")
    expect(inspection.closed).toBe(true)
    expect(inspection.initialized).toEqual({})
    expect(inspection.rawProtocolVersion).toBe("one")
    expect("newSession" in inspection).toBe(false)
    expect("loadSession" in inspection).toBe(false)
    expect("resumeSession" in inspection).toBe(false)
    expect("prompt" in inspection).toBe(false)
    expect("setMode" in inspection).toBe(false)
    expect("setConfigOption" in inspection).toBe(false)

    await until(() => hasExitMarker(log), 3_000)
    expect(sentMethods(log)).toEqual(["initialize"])
  })

  test("explicit diagnostic mode preserves valid sparse initialize facts without inventing missing fields", async () => {
    const log = logPath()
    const inspection = await Acp.spawn({
      argv: [FAKE, "acp"],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5_000,
      dialect: standardDialect,
      mode: "diagnostic",
      env: {
        FAKE_ACP_LOG: log,
        FAKE_ACP_SCENARIO: "basic",
        FAKE_ACP_INIT_PROTOCOL_VERSION: "absent",
      },
    })

    expect(inspection.mode).toBe("diagnostic")
    expect(inspection.initialized?.protocolVersion).toBeUndefined()
    expect(inspection.initialized?.agentInfo?.name).toBe("fake-devin")
    expect(sentMethods(log)).toEqual(["initialize"])
  })

  test("supplying a diagnostic inspection object to runtime wrappers, engine admission, or discovery probe is explicitly rejected", async () => {
    const log = logPath()
    const inspection = await Acp.spawn({
      argv: [FAKE, "acp"],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5_000,
      dialect: standardDialect,
      mode: "diagnostic",
      env: {
        FAKE_ACP_LOG: log,
        FAKE_ACP_SCENARIO: "basic",
      },
    })

    const forgedEngine: Parameters<typeof wrapV1HarnessEngine>[1] = Object.assign(
      {
        alive: true,
        newSession: async () => {
          throw new Error("should never call newSession")
        },
        loadSession: async () => {
          throw new Error("should never call loadSession")
        },
        prompt: async () => {
          throw new Error("should never call prompt")
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      },
      inspection,
    )

    expect(() => wrapV1HarnessEngine("devin", forgedEngine)).toThrow(/diagnostic/i)

    const runtime = new ProviderRuntime({
      cwd: process.cwd(),
      profile: devinProfile,
      storage: {
        get: async () => undefined,
        set: async () => {},
        remove: async () => {},
      },
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession: async () =>
        Object.assign(
          {
            alive: true,
            capabilities: {},
            close: async () => {},
            client: {
              newSession: async () => {
                throw new Error("unused")
              },
              resumeSession: async () => {
                throw new Error("unused")
              },
              prompt: async () => ({ kind: "dispatched" as const }),
              nextUpdate: async () => {
                throw new Error("unused")
              },
              settleTurn: async () => {
                throw new Error("unused")
              },
              cancelSession: async () => {},
              setConfigOption: async () => [],
              close: async () => {},
            },
          },
          inspection,
        ),
    })

    await expect(ensureSession(runtime)).rejects.toThrow(/diagnostic/i)

    let discoveryNewSessionCalls = 0
    const diagnosticProbeEngine: ProbeEnginePort<{ readonly sessionId: string }> = Object.assign(
      {
        newSession: async () => {
          discoveryNewSessionCalls += 1
          return { sessionId: "unexpected" }
        },
        close: async () => {},
      },
      inspection,
    )
    let storedWrites = 0
    const probeRun = await probeDiscoveryCandidate(
      {
        harness: "devin",
        acpBinary: { path: "/fake/devin", version: "1.0.0" },
        authEpoch: 1,
        cwd: process.cwd(),
        prepare: () => ({
          spawn: async () => diagnosticProbeEngine,
        }),
      },
      2_000,
      {
        storage: {
          get: async () => undefined,
          set: async () => {
            storedWrites += 1
          },
        },
        evidenceKey: (id) => `ev/${id}`,
        parsePriorEvidence: () => undefined,
        extractCatalog: (session, observedAt) => ({
          foreignSessionID: session.sessionId,
          observedAt,
          models: [],
          currentModel: null,
          modes: [],
          currentMode: null,
          thinking: [],
          currentThinking: null,
          permissions: [],
          currentPermissions: null,
          sessionAuthVerified: true,
        }),
        buildEvidence: () => {
          throw new Error("should never build evidence")
        },
        classifyError: () => "failed",
        now: () => new Date("2026-12-24T00:00:00.000Z"),
      },
    )

    expect(probeRun.outcome).toBe("failed")
    expect(probeRun.detail).toMatch(/diagnostic/i)
    expect(discoveryNewSessionCalls).toBe(0)
    expect(storedWrites).toBe(0)
  })

  test("valid integer protocolVersion 1 offers only protocol 1, admits exactly one session/new, and activates no preview v2", async () => {
    const log = logPath()
    const client = await Acp.spawn({
      argv: [FAKE, "acp"],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5_000,
      dialect: standardDialect,
      env: {
        FAKE_ACP_LOG: log,
        FAKE_ACP_SCENARIO: "basic",
        FAKE_ACP_INIT_PROTOCOL_VERSION: "1",
      },
    })
    clients.push(client)

    expect(client.initialized?.protocolVersion).toBe(1)
    const session = await client.newSession(process.cwd())
    expect(session.sessionId).toContain("fake-session")

    const frames = readFrames(log)
    const inbound = frames.filter((frame) => frame.direction === "in" && frame.method !== undefined)
    expect(inbound.map((frame) => frame.method)).toEqual(["initialize", "session/new"])
    expect(inbound[0]?.protocolVersion).toBe(1)
  })
})
