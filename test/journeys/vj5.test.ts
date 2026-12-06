import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import plugin from "../../index"
import { admitServerHost, HostCompatibilityError } from "../../src/host-compatibility"
import { deleteHostContextPath, hostDoubleProviderRows, pluginHostDouble, setHostAppVersion } from "../support/plugin-host"
import { AGY_1_4_3_CATALOG, AGY_1_4_3_MODEL_THINKING } from "../support/host-route-fixtures"
import {
  bootJourney,
  errorText,
  isRecord,
  readWire,
  releaseJourney,
  sentMethods,
  sentParams,
  tempJourneyDir,
  trackJourneyDir,
  type JourneyBoot,
} from "./support"

const PEER = fileURLToPath(new URL("../fixtures/acp-sdk-peer.ts", import.meta.url))
const TEST_TIMEOUT_MS = 30_000
const boots: JourneyBoot[] = []

afterEach(async () => {
  await releaseJourney(boots)
})

const tempDir = (): string => tempJourneyDir("vj5-")

const peerRequests = (path: string) =>
  readFileSync(path, "utf8")
    .trimEnd().split("\n")
    .map((line, index) => {
      const row: unknown = JSON.parse(line)
      if (!isRecord(row) || typeof row.method !== "string" || row.method === "" || !isRecord(row.params)) {
        throw new Error(`${path}:${index + 1}: malformed peer request evidence`)
      }
      return { method: row.method, params: row.params }
    })

const runIsolated = async (args: string[], logPath: string, input?: string) => {
  const child = Bun.spawn([process.execPath, "--no-env-file", ...args], {
    cwd: dirname(logPath),
    env: { ACP_SDK_PEER_LOG: logPath },
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
    killSignal: "SIGKILL",
  })
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(`isolated ACP fixture exited ${code}: ${stderr}`)
    return stdout
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await child.exited
  }
}

const initializePeer = async (
  params: Record<string, unknown>,
): Promise<{ readonly result: Record<string, unknown>; readonly logPath: string }> => {
  const logPath = join(tempDir(), "peer.ndjson")
  const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params }) + "\n"
  const answer = await runIsolated([PEER, "raw-v1"], logPath, request)
  const decoded: unknown = JSON.parse(answer)
  if (!isRecord(decoded) || decoded.jsonrpc !== "2.0" || decoded.id !== 1 || !isRecord(decoded.result) || "error" in decoded) {
    throw new Error("malformed initialize reply from scripted peer")
  }
  return { result: decoded.result, logPath }
}

const launchStewardAgainstProtocol2 = (directory: string, logPath: string) => {
  const modulePath = (name: string) => JSON.stringify(new URL(`../../src/${name}.ts`, import.meta.url).href)
  // Acp.spawn merges its ambient env. Run the client itself in the minimal environment.
  return runIsolated(["-e", `
    import { Acp, standardDialect } from ${modulePath("acp")}
    import { createProcessOwnership } from ${modulePath("process-ownership")}
    const client = await Acp.spawn({
      argv: [process.execPath, "--no-env-file", ${JSON.stringify(PEER)}, "raw-malformed-v2"],
      cwd: ${JSON.stringify(directory)},
      autoApprove: false,
      requestTimeoutMs: 8_000,
      dialect: standardDialect,
      ownership: createProcessOwnership({ dataDir: ${JSON.stringify(join(directory, "ownership"))} }),
    }).catch((cause) => {
      if (!(cause instanceof Error) || !cause.message.includes("selected protocol 2")) throw cause
      console.log(cause.message)
      return undefined
    })
    if (client !== undefined) {
      try {
        throw new Error("Steward accepted the peer's protocol 2 reply")
      } finally {
        await client.close()
      }
    }
  `], logPath)
}

const expectInitialize = (wire: ReturnType<typeof readWire>, capabilities: Record<string, unknown>): void => {
  const request = wire.find((row) => row.direction === "in" && row.kind === "method" && row.method === "initialize")
  if (request?.kind !== "method" || request.id === undefined) throw new Error("missing initialize request")
  expect(request.params.protocolVersion).toBe(1)
  const replies = wire.filter((row) => row.direction === "out" && row.kind !== "method" && row.id === request.id)
  expect(replies).toEqual([expect.objectContaining({
    kind: "result",
    result: expect.objectContaining({ protocolVersion: 1, agentCapabilities: capabilities }),
  })])
}

describe("VJ-5 compatibility and truthful degradation", () => {
  test("wire evidence rejects malformed rows instead of hiding possible requests", () => {
    const logPath = join(tempDir(), "malformed.ndjson")
    const initialize = '{"direction":"in","msg":{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}}\n'
    writeFileSync(logPath, initialize + '{"direction":"out","event":"noise"}\n{"event":"exit","code":0}\n')
    expect(sentMethods(logPath)).toEqual(["initialize"])
    writeFileSync(logPath, "")
    expect(readWire(logPath)).toEqual([])
    for (const malformed of [
      '{"direction":"typo","msg":{"jsonrpc":"2.0","id":2,"method":"session/new","params":{}}}',
      '{"direction":"in","msg":{"jsonrpc":"2.0","id":2,"method":"session/new","params":[]}}',
      '{"direction":"out","event":"init-skipped"}',
    ]) {
      writeFileSync(logPath, `${initialize}${malformed}\n`)
      expect(() => sentMethods(logPath)).toThrow(/:2: malformed wire evidence/)
    }
  }, TEST_TIMEOUT_MS)

  test("host admission is capability-first: an older and a newer host both register", async () => {
    const older = await bootJourney({ appVersion: "2.1.4" })
    boots.push(older)
    const newer = await bootJourney({ appVersion: "2.4.2" })
    boots.push(newer)

    const expectedProviders = ["antigravity", "claude-acp", "cursor", "devin", "github-copilot-acp"]
    expect([...hostDoubleProviderRows(older.context).keys()].sort()).toEqual(expectedProviders)
    expect([...hostDoubleProviderRows(newer.context).keys()].sort()).toEqual(expectedProviders)
    expect([...older.languages.keys()].sort()).toEqual(expectedProviders)
    expect([...newer.languages.keys()].sort()).toEqual(expectedProviders)
    expect(hostDoubleProviderRows(older.context).has("freebuff")).toBe(false)
    expect(older.languages.has("freebuff")).toBe(false)

    const versioned = pluginHostDouble({})
    trackJourneyDir(versioned.context.location.directory)
    setHostAppVersion(versioned.context, "2.1.4")
    expect(admitServerHost(versioned.context)).toEqual({ kind: "admitted", version: "2.1.4" })
    setHostAppVersion(versioned.context, "2.4.2")
    expect(admitServerHost(versioned.context)).toEqual({ kind: "admitted", version: "2.4.2" })
  }, TEST_TIMEOUT_MS)

  test("a missing required contract refuses before registration with a named diagnostic", async () => {
    const host = pluginHostDouble({})
    trackJourneyDir(host.context.location.directory)
    expect(deleteHostContextPath(host.context, "tool.hook")).toBe(true)

    const failure = Promise.resolve().then(() => plugin.setup(host.context))
    await expect(failure).rejects.toBeInstanceOf(HostCompatibilityError)
    const cause = await failure.then(
      () => undefined,
      (error: unknown) => error,
    )
    if (!(cause instanceof HostCompatibilityError)) throw new Error("expected host compatibility refusal", { cause })
    const diagnostic = cause.diagnostic
    expect(diagnostic.missingContract).toBe("tool.hook")
    expect(diagnostic.feature).toBe("delegation")
    expect(host.tools.size).toBe(0)
    expect(host.providers.size).toBe(0)
  }, TEST_TIMEOUT_MS)

  test("absent optional RPC and skill surfaces never block native registration", async () => {
    const host = await bootJourney()
    boots.push(host)
    const raw = pluginHostDouble({})
    trackJourneyDir(raw.context.location.directory)
    expect(deleteHostContextPath(raw.context, "rpc")).toBe(true)
    expect(deleteHostContextPath(raw.context, "skill.transform")).toBe(true)
    expect(admitServerHost(raw.context).kind).toBe("admitted")
    const expectedProviders = ["antigravity", "claude-acp", "cursor", "devin", "github-copilot-acp"]
    expect([...hostDoubleProviderRows(host.context).keys()].sort()).toEqual(expectedProviders)
    expect([...host.languages.keys()].sort()).toEqual(expectedProviders)
    expect(hostDoubleProviderRows(host.context).has("freebuff")).toBe(false)
    expect(host.languages.has("freebuff")).toBe(false)
  }, TEST_TIMEOUT_MS)

  test("the scripted peer answers a v2 offer with v1 shape, and Steward refuses a protocol-2 reply to its v1 offer", async () => {
    const downgrade = await initializePeer({
      protocolVersion: 2,
      info: { name: "vj5-offer", version: "0.0.1" },
      capabilities: {},
    })
    expect(downgrade.result["protocolVersion"]).toBe(1)
    expect(downgrade.result["agentCapabilities"]).toEqual({ loadSession: false })
    expect(peerRequests(downgrade.logPath)).toEqual([
      { method: "initialize", params: expect.objectContaining({ protocolVersion: 2 }) },
    ])

    const dir = tempDir()
    const logPath = join(dir, "misnegotiated.ndjson")
    const refusal = await launchStewardAgainstProtocol2(dir, logPath)
    expect(refusal).toContain("ACP initialize selected protocol 2; this connection offered protocol 1")
    expect(peerRequests(logPath)).toEqual([
      { method: "initialize", params: expect.objectContaining({ protocolVersion: 1 }) },
    ])
  }, TEST_TIMEOUT_MS)

  test("an unadvertised optional capability refuses reattachment truthfully instead of loading", async () => {
    const first = await bootJourney({
      runtimeEnv: { FAKE_ACP_INIT_CAPS: JSON.stringify({ loadSession: true, promptCapabilities: {} }) },
    })
    boots.push(first)
    first.sessions.set("ses_vj5_caps", { id: "ses_vj5_caps", model: { providerID: "devin", id: "swe-2-high" } })
    first.listings.set("ses_vj5_caps", [{ id: "msg_1", type: "user", text: "u1" }])
    const before = await first.turn({ sessionID: "ses_vj5_caps", prompt: "u1" })
    expect(errorText(before.parts)).toBe("")
    expectInitialize(readWire(first.wirePath), { loadSession: true, promptCapabilities: {} })
    const foreign = first.binding("ses_vj5_caps")?.["foreignSessionID"]
    if (typeof foreign !== "string" || foreign === "") throw new Error("missing original foreign session ID")
    await first.close()

    const second = await bootJourney({
      storage: first.storage,
      executables: first.executables,
      runtimeEnv: { FAKE_ACP_INIT_CAPS: JSON.stringify({ promptCapabilities: {} }) },
    })
    boots.push(second)
    second.sessions.set("ses_vj5_caps", { id: "ses_vj5_caps", model: { providerID: "devin", id: "swe-2-high" } })
    second.listings.set("ses_vj5_caps", [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
    ])
    const after = await second.turn({
      sessionID: "ses_vj5_caps",
      prompt: ["u1", "u2"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
      ],
    })

    expect(errorText(after.parts)).toContain("did not advertise the ACP loadSession capability")
    expect(sentMethods(second.wirePath)).toEqual(["initialize"])
    const wire = readWire(second.wirePath)
    expect(wire).toHaveLength(2)
    expectInitialize(wire, { promptCapabilities: {} })
    expect(second.binding("ses_vj5_caps")?.["foreignSessionID"]).toBe(foreign)
    expect(sentParams(second.wirePath, "initialize")[0]?.["protocolVersion"]).toBe(1)
  }, TEST_TIMEOUT_MS)

  test("Antigravity refuses reattachment truthfully when loadSession is not advertised", async () => {
    const dir = tempDir()
    const configPath = join(dir, "agy-config.json")
    writeFileSync(configPath, JSON.stringify(AGY_1_4_3_CATALOG))
    const baseAgyEnv = {
      FAKE_ACP_CONFIG: configPath,
      FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
      FAKE_ACP_NATIVE_POLICY: "1",
    }
    const first = await bootJourney({
      harnesses: { antigravity: baseAgyEnv },
      runtimeEnv: { FAKE_ACP_INIT_CAPS: JSON.stringify({ loadSession: true, promptCapabilities: {} }) },
    })
    boots.push(first)
    const sessionID = "ses_vj5_agy_caps"
    first.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "high" },
    })
    first.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "agy u1" }])
    const before = await first.turn({ sessionID, prompt: "agy u1" })
    expect(errorText(before.parts)).toBe("")
    expectInitialize(readWire(first.wirePaths.antigravity), { loadSession: true, promptCapabilities: {} })
    const foreign = first.binding(sessionID)?.["foreignSessionID"]
    if (typeof foreign !== "string" || foreign === "") throw new Error("missing Antigravity foreignSessionID")
    await first.close()

    const second = await bootJourney({
      storage: first.storage,
      executables: first.executables,
      runtimeEnv: { FAKE_ACP_INIT_CAPS: JSON.stringify({ promptCapabilities: {} }) },
    })
    boots.push(second)
    second.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "high" },
    })
    second.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "agy u1" },
      { id: "msg_2", type: "user", text: "agy u2" },
    ])
    const after = await second.turn({
      sessionID,
      prompt: ["agy u1", "agy u2"],
      messages: [
        { id: "msg_1", role: "user", text: "agy u1" },
        { id: "msg_2", role: "user", text: "agy u2" },
      ],
    })

    expect(errorText(after.parts)).toContain("did not advertise the ACP loadSession capability")
    expect(sentMethods(second.wirePaths.antigravity)).toEqual(["initialize"])
    expectInitialize(readWire(second.wirePaths.antigravity), { promptCapabilities: {} })
    expect(second.binding(sessionID)?.["foreignSessionID"]).toBe(foreign)
  }, TEST_TIMEOUT_MS)
})
