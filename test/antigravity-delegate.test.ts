import { verifiedChildParentage } from "./support/parentage"
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, antigravityDialect, parseAcpJson, type AcpEvents } from "../src/acp"
import { consumedStamp, NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { createForeignSubagentReplayRegistry } from "../src/opencode/foreign-subagent-replay"
import {
  evaluateCatalogEvidenceScope,
  parseCatalogEvidence,
  projectCatalogToProviderModels,
  type CatalogBinaryStamp,
} from "../src/acp-session-core"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { recordAuthState } from "../src/opencode/harness-auth-state"
import {
  computeFileSha256,
  isWindowsPlatform,
  pathFor,
  platformOfTarget,
  readArtifactIdentity,
  realPathOf,
  resolveCrossOsEnv,
  SUPPORTED_TARGETS,
} from "../src/cross-os-platform"
import { prepareProfileEngine, spawnProfileEngine, type EngineFsTakeoverEvidence } from "../src/engine-launch"
import * as harnessAntigravity from "../src/harness-antigravity"
import {
  antigravityManagedRoot,
  antigravityPlatform,
  antigravityProfile,
} from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { LaunchResolutionError, resolveLaunch } from "../src/launch-resolution"
import { fakeEngineSpawn, FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { pauseNonceOf } from "./support/resume"
import { AGY_CATALOG, DEVIN_WIRE } from "./support/dialect-fixtures"
import { AGY_1_4_3_CATALOG, AGY_1_4_3_MODEL_THINKING, hostModelRef, hostModelResolveEvent, hostRouteCases, hostSubagentProgressEvent } from "./support/host-route-fixtures"
import {
  AGY_1_5_22_MODEL_IDS,
  AGY_1_5_22_VENDOR_CATALOG,
  agy1522ConfigOptions,
  agy1522ModelThinkingJson,
  agy1522VendorModels,
} from "./support/antigravity-1522-fixture"
import { createSwitchSupport } from "../src/opencode/native-switch"
import { createForeignSubagentTracker } from "../src/opencode/native-subagent-children"
import { foreignToolUpdate } from "../src/acp"
import { createNativeSelectionObserver, decodeNativeSelectionStamp, stampNativeSelection } from "../src/opencode/selection-provenance"
import type { NativeSelectionReceipt } from "../src/opencode/selection-provenance"

// MH-02 (REQ-HARN-06/08): the Antigravity profile — literals and launch
// contract, Harness-owned permission policy for a new unrestricted session
// (no mode write, pinned serving identity, never `yolo`), the advertised
// asking mode asserted for an explicit `edit: ask`, foreign-default model
// with zero writes, advertised-only explicit models, ranked model slots,
// visible thinking refusal on the thinking-less profile, foreground cancel
// settling `stopReason:"cancelled"`, and the auth-class failure surface:
// sign-in copy on the native error path plus a recorded signed-out state.
// The drives are the same public seams the devin profile tests use: the
// real driver over the scripted fake ACP speaking the antigravity dialect,
// wire frames asserted from its own ndjson log.

const CHILD = "ses_agychild0000000000000001"
const CHILD2 = "ses_agychild0000000000000002"
const PARENT = "ses_agyparent000000000000001"
const DIR = process.cwd()

interface Frame {
  readonly direction: "in" | "out"
  readonly msg?: {
    readonly method?: string
    readonly params?: Record<string, unknown>
  }
}

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []
const savedEnv = new Map<string, string | undefined>()

const save = (key: string): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
}
const setEnv = (key: string, value: string | undefined): void => {
  save(key)
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const [key, value] of [...savedEnv.entries()].reverse()) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agy-delegate-"))
  dirs.push(dir)
  return dir
}

// The Antigravity ACP 1.4.0 creation catalog: modes default/auto_edit/yolo,
// model configOption, and thinking_level (category: "thought_level") with
// low/medium/high and currentValue "high".
const AGY_1_4_0_CATALOG = [
  {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto_edit", name: "Auto-approve file edit tools" },
      { value: "yolo", name: "Auto-approve all tools" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-3.8-flash",
    options: [
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { value: "gemini-4-argon", name: "Gemini 4 Argon" },
      { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    ],
  },
  {
    id: "thinking_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
]

const catalogFile = (config: readonly Record<string, unknown>[] = AGY_CATALOG): string => {
  const path = join(tempDir(), "config.json")
  writeFileSync(path, JSON.stringify(config))
  return path
}

const logPath = (): string => join(tempDir(), "wire.ndjson")

const readLog = (path: string): Frame[] => {
  try {
    return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Frame)
  } catch {
    return []
  }
}

const asJsonObject = (value: unknown): Record<string, unknown> | undefined => {
  const parsed = parseAcpJson(value)
  return parsed !== undefined && parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed
    : undefined
}

const readLogStrict = (path: string): Frame[] => {
  const raw = readFileSync(path, "utf8")
  const lines = raw.split("\n").filter((line) => line.trim().length > 0)
  const frames: Frame[] = []
  for (let index = 0; index < lines.length; index++) {
    let parsed: unknown
    try {
      parsed = JSON.parse(lines[index]!)
    } catch (error) {
      throw new Error(`malformed wire log JSON at ${path}:${index + 1}: ${String(error)}`)
    }
    const record = asJsonObject(parsed)
    if (record === undefined) {
      throw new Error(`malformed wire log frame at ${path}:${index + 1}`)
    }
    if (record.direction === "in" || record.direction === "out") {
      const rawMsg = record.msg
      if (rawMsg !== undefined) {
        const msgRecord = asJsonObject(rawMsg)
        if (msgRecord === undefined) {
          throw new Error(`malformed wire log msg at ${path}:${index + 1}`)
        }
        if (msgRecord.method !== undefined && typeof msgRecord.method !== "string") {
          throw new Error(`malformed wire log msg.method at ${path}:${index + 1}`)
        }
        let params: Record<string, unknown> | undefined
        if (msgRecord.params !== undefined) {
          params = asJsonObject(msgRecord.params)
          if (params === undefined) {
            throw new Error(`malformed wire log msg.params at ${path}:${index + 1}`)
          }
        }
        frames.push({
          direction: record.direction,
          msg: {
            ...(typeof msgRecord.method === "string" ? { method: msgRecord.method } : {}),
            ...(params === undefined ? {} : { params }),
          },
        })
        continue
      }
      frames.push({ direction: record.direction })
      continue
    }
    if (typeof record.event === "string") continue
    throw new Error(`malformed wire log frame at ${path}:${index + 1}`)
  }
  return frames
}

const sent = (path: string, method: string): Record<string, unknown>[] =>
  readLog(path).filter((f) => f.direction === "in" && f.msg?.method === method).map((f) => f.msg!.params ?? {})

const sentStrict = (path: string, method: string): Record<string, unknown>[] =>
  readLogStrict(path).filter((f) => f.direction === "in" && f.msg?.method === method).map((f) => f.msg!.params ?? {})

const sentIndex = (path: string, method: string): number =>
  readLog(path).findIndex((f) => f.direction === "in" && f.msg?.method === method)

const memoryStore = (): NativeDelegationStore & { readonly data: Map<string, unknown> } => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
}

const stamped = simulatedNativeIds("antigravity")

const makeDriver = (
  store: NativeDelegationStore,
  options: {
    readonly log: string
    readonly config?: string
    readonly env?: Record<string, string>
    readonly scenario?: string
    readonly journal?: (entry: Record<string, unknown>) => void
    readonly onSelection?: Parameters<typeof createNativeDelegationDriver>[0]["onSelection"]
    readonly creationPolicy?: Parameters<typeof createNativeDelegationDriver>[0]["creationPolicy"]
    readonly profile?: Parameters<typeof createNativeDelegationDriver>[0]["profile"]
    readonly harnessPolicyEvidence?: Parameters<typeof createNativeDelegationDriver>[0]["harnessPolicyEvidence"]
    readonly roleScope?: Parameters<typeof createNativeDelegationDriver>[0]["roleScope"]
    readonly foreignChildren?: Parameters<typeof createNativeDelegationDriver>[0]["foreignChildren"]
    readonly noConfigUpdate?: boolean
  },
): NativeDelegationDriver => {
  const baseSpawn = fakeEngineSpawn({
    dialect: "antigravity",
    scenario: options.scenario,
    env: {
      FAKE_ACP_LOG: options.log,
      ...(options.config === undefined ? {} : { FAKE_ACP_CONFIG: options.config }),
      ...(options.env ?? {}),
    },
  })
  const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
    profile: options.profile ?? antigravityProfile,
    cwd: DIR,
    storage: store,
    ...(options.creationPolicy === undefined ? {} : { creationPolicy: options.creationPolicy }),
    ...(options.harnessPolicyEvidence === undefined ? {} : { harnessPolicyEvidence: options.harnessPolicyEvidence }),
    ...(options.roleScope === undefined ? {} : { roleScope: options.roleScope }),
    ...(options.foreignChildren === undefined ? {} : { foreignChildren: options.foreignChildren }),
    spawnEngine: options.noConfigUpdate
      ? (spawnOpts) =>
          baseSpawn({
            ...spawnOpts,
            events: {
              ...spawnOpts.events,
              onUpdate: (sessionId, update, meta) => {
                if (update.sessionUpdate === "config_option_update") return
                spawnOpts.events.onUpdate?.(sessionId, update, meta)
              },
            },
          })
      : baseSpawn,
    ...(options.journal === undefined ? {} : { bridgeJournal: options.journal }),
    ...(options.onSelection === undefined ? {} : { onSelection: options.onSelection }),
  })
  drivers.push(driver)
  return driver
}

const childHeaders = (sessionID: string, kind?: string, model?: string): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-parent-session-id": PARENT,
  ...(kind === undefined ? {} : { [NATIVE_DELEGATION_KIND_HEADER]: kind }),
  ...(model === undefined ? {} : { [NATIVE_DELEGATION_MODEL_HEADER]: model }),
})

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const errorText = (parts: readonly LanguageModelV3StreamPart[]): string => {
  const error = parts.find((part) => part.type === "error")
  return String(error?.type === "error" ? error.error : "")
}

const callOptions = (
  headers: Record<string, string>,
  prompt: LanguageModelV3Message[],
): LanguageModelV3CallOptions => ({
  prompt,
  headers,
  providerOptions: stamped.providerOptions(prompt),
})

const callOptionsWithHistory = (
  headers: Record<string, string>,
  prompt: LanguageModelV3Message[],
): LanguageModelV3CallOptions => {
  const stamp = stamped.stamp(prompt, { evidence: "verified" })
  const history = stamp.rows.slice(0, -1).map((row) => ({
    id: row.id,
    kind: row.kind === "user" ? ("user" as const) : ("assistant" as const),
    text: row.text,
  }))
  return {
    prompt,
    headers,
    providerOptions: {
      [antigravityProfile.provider]: {
        [NATIVE_CONSUMED_KEY]: {
          ...stamp,
          history,
        },
      },
    },
  }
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

const until = async (condition: () => boolean, label: string): Promise<void> => {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return
    await Bun.sleep(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe("MH-02 antigravity harness", () => {
  test("launch facts and spawn share profile-owned precedence", async () => {
    const dir = tempDir()
    const marker = join(dir, "launch.txt")
    const executable = (tag: string): string => {
      const bin = join(dir, tag)
      writeFileSync(bin, `#!${process.execPath}\nimport { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(marker)}, ${JSON.stringify(tag)})\nawait import(${JSON.stringify(new URL("./fake-acp.ts", import.meta.url).href)})\n`)
      chmodSync(bin, 0o755)
      return bin
    }
    const envBin = executable("env")
    const configuredBin = executable("configured")
    for (const profile of [antigravityProfile, devinProfile]) {
      setEnv(profile.launch.envOverride, envBin)
      for (const facet of ["optionBin", "docBin"] as const) {
        const resolution = resolveLaunch(profile.launch, { [facet]: configuredBin }, DIR, process.env)
        const envFirst = profile === antigravityProfile
        const wanted = envFirst ? envBin : configuredBin
        // The frozen launch binds the canonical real path plus a byte
        // identity — the literal spelling resolves to the same artifact.
        expect(resolution.source).toBe(envFirst ? "default" : facet === "optionBin" ? "options" : "doc")
        expect(resolution.outcome).toMatchObject({
          kind: "resolved",
          executable: realpathSync(wanted),
          argv: profile.launch.argv(realpathSync(wanted)),
        })
        const engine = await spawnProfileEngine(profile, configuredBin)({ cwd: DIR, events: {} })
        try { expect(readFileSync(marker, "utf8")).toBe(envFirst ? "env" : "configured") }
        finally { await engine.close() }
      }
    }
  })

  test("unsupported platforms have no install archive or pinned digest", () => {
    expect(antigravityPlatform("freebsd", "arm64")).toBeUndefined()
    expect(antigravityPlatform("darwin", "riscv64")).toBeUndefined()
    expect(antigravityPlatform("darwin", "arm64")).toMatchObject({
      archive: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.3-darwin-arm64.zip",
      sha256: "c57db0a9b8b712daa9c3c17cdb990a61842ea569f279e8bd79d7aa85a303b20b",
    })
    expect(antigravityPlatform("linux", "x64")).toMatchObject({
      version: "1.5.2",
      archive: "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-x86_64.zip",
      sha256: "99dd8612450805011619d7b8447ce374c289e00549d8557f36790e1dd6256852",
      verificationLevel: "archive",
    })
    expect(antigravityPlatform("linux", "x64")).not.toHaveProperty("members")
  })

  test("profile startup guidance preserves typed executable failure", async () => {
    setEnv("AGY_ACP_BIN", undefined)
    const missing = join(tempDir(), "missing-server")
    const spawn = spawnProfileEngine(antigravityProfile, missing)
    const error: unknown = await spawn({ cwd: DIR, events: {} }).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(LaunchResolutionError)
    expect(error).toMatchObject({
      source: "LOCAL",
      reason: "missing",
      data: { command: missing, checkedLocations: [missing], failures: [{ target: missing, reason: "missing" }] },
    })
    expect(error instanceof Error ? error.cause : undefined).toBeInstanceOf(Error)
    expect(String(error)).toContain(antigravityProfile.copy.install)
    expect(String(error)).not.toContain(devinProfile.copy.install)
  })

  test("antigravity-profile-literals", async () => {
    // REQ-HARN-06 literals — every fixed identity lives on the profile.
    expect(antigravityProfile.id).toBe("antigravity")
    expect(antigravityProfile.provider).toBe("antigravity")
    expect(antigravityProfile.sentinelModel).toBe("nd-delegate")
    expect(antigravityProfile.internalAgent).toBe("antigravity-delegate")
    expect(antigravityProfile.badge).toBe("Antigravity · ")
    expect(antigravityProfile.options).toEqual({ bin: "antigravity_bin" })
    // The delegated lane never runs the vendor's auto-approve mode: `yolo`
    // ("Auto-approve all tools") answers its own asks, so the host card and
    // the acting agent's host permission rules are never consulted.
    expect(antigravityProfile.delegatedMode).toBe("default")
    expect(antigravityProfile.thinkingFacet).toBe(true)
    expect(antigravityProfile.pluginSignIn).toBe(true)
    expect(antigravityProfile.observation).toEqual({
      tool: "antigravity-observation",
      metaKey: "antigravity",
      permissionPrefix: "antigravity-",
    })
    expect(antigravityProfile.dialect.id).toBe("antigravity")
    expect(antigravityProfile.copy.signIn).toBe("sign in with Antigravity")
    expect(antigravityProfile.copy.install).toBe("install the Antigravity CLI or set AGY_ACP_BIN")

    // Launch contract: env override → option → `agy` on PATH / declared
    // install locations → plugin-owned managed `agy_acp_server.{par,exe}` fallback.
    expect(antigravityProfile.launch.envOverride).toBe("AGY_ACP_BIN")
    expect(antigravityProfile.launch.defaultCommand).toBe("agy")
    expect(antigravityProfile.launch.homeFallback).toEqual([
      { base: "home", relPath: ".local/bin/agy", extensions: [".exe", ".cmd"] },
      { base: "localAppData", relPath: "agy/bin/agy.exe" },
      { base: "localAppData", relPath: "Microsoft/WindowsApps/agy.exe" },
    ])
    expect(antigravityProfile.launch.cliCompanion).toEqual({ command: "agy" })
    const platformCtx = resolveCrossOsEnv({})
    const cmdName = isWindowsPlatform(platformCtx.platform) ? "agy_acp_server.exe" : "agy_acp_server.par"
    const pathApi = pathFor(platformCtx.platform)
    const hostRow = antigravityPlatform(platformCtx.platform, platformCtx.arch)
    if (hostRow?.members !== undefined) {
      expect(antigravityProfile.launch.managedInstall).toContain(pathApi.join("opencode", "hmoc-steward-acp", "antigravity-acp", "1.4.3"))
      expect(antigravityProfile.launch.managedInstall?.endsWith(cmdName)).toBe(true)
    } else {
      // Archive-only targets (Linux 1.5.2) intentionally refuse launch-ready managed fallback.
      expect(antigravityProfile.launch.managedInstall).toBeUndefined()
    }
    const darwinManaged = antigravityProfile.launch.managedInstallFor?.(
      { HOME: "/u" },
      antigravityProfile.launch.managedInstall,
      resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: "/u", env: { HOME: "/u" } }),
    )
    expect(darwinManaged).toContain(pathFor("darwin").join("opencode", "hmoc-steward-acp", "antigravity-acp", "1.4.3"))
    expect(darwinManaged?.endsWith("agy_acp_server.par")).toBe(true)
    for (const target of SUPPORTED_TARGETS) {
      const targetPlatform = platformOfTarget(target)!
      const row = antigravityPlatform(targetPlatform, target.endsWith("arm64") ? "arm64" : "x64")
      const binPath = targetPlatform === "win32" ? "C:\\agy\\agy_acp_server.exe" : "/x/bin/agy_acp_server.par"
      expect(row).toBeDefined()
      expect([...antigravityProfile.launch.argv(binPath)]).toEqual(
        targetPlatform === "win32" || platformCtx.platform !== "linux" ? [binPath] : [binPath, "--uid="],
      )
    }

    // Launch order: env wins over the option; the option wins over `agy` and
    // the managed install; nothing configured fails naming install guidance.
    // Every selection is frozen when spawnProfileEngine is called.
    setEnv("AGY_ACP_BIN", "/nonexistent/agy-from-env")
    const envWins = spawnProfileEngine(antigravityProfile, FAKE_BIN)
    await expect(envWins({ cwd: DIR, events: {} })).rejects.toThrow(antigravityProfile.copy.install)

    setEnv("AGY_ACP_BIN", undefined)
    const optionWins = spawnProfileEngine(antigravityProfile, FAKE_BIN)
    setEnv("FAKE_ACP_DIALECT", "antigravity")
    const engine = await optionWins({ cwd: DIR, events: {} })
    await engine.close().catch(() => { })

    // Nothing configured: when `agy` is absent from PATH and fallbacks, the
    // managed install path is the trailing candidate — isolate PATH/HOME so
    // any host-installed `agy` never leaks into this failure check.
    setEnv("FAKE_ACP_DIALECT", undefined)
    const emptyEnvDir = tempDir()
    const isolatedEnv = { PATH: emptyEnvDir, HOME: emptyEnvDir, USERPROFILE: emptyEnvDir, LOCALAPPDATA: emptyEnvDir }
    const managed = spawnProfileEngine(
      { ...antigravityProfile, launch: { ...antigravityProfile.launch, managedInstall: join(tempDir(), "missing-managed-server") } },
      undefined,
      isolatedEnv,
    )
    const failure = await managed({ cwd: DIR, events: {} }).then(() => undefined, (error: unknown) => error)
    expect(String(failure)).toContain(antigravityProfile.copy.install)
    expect(String(failure)).toContain("missing-managed-server")
  })

  test("antigravityProfile.launch.argv appends acp for agy CLI wrappers and preserves agy_acp_server binaries", () => {
    for (const cliBin of [
      "agy",
      "agy.exe",
      "/opt/bin/agy",
      "/repo/.opencode/bin/agy-scoped",
      "C:\\Program Files\\Antigravity\\agy.exe",
      "C:\\Program Files\\Antigravity\\agy-scoped.cmd",
    ] as const) {
      expect([...antigravityProfile.launch.argv(cliBin)]).toEqual([cliBin, "acp"])
    }
    for (const serverBin of [
      "/x/bin/agy_acp_server.par",
      "agy_acp_server.par",
      "agy_acp_server.exe",
      "C:\\agy\\agy_acp_server.exe",
      "/opt/bin/agy_custom_helper",
      "/tmp/fake-acp",
    ] as const) {
      expect([...antigravityProfile.launch.argv(serverBin)].slice(0, 1)).toEqual([serverBin])
      expect(antigravityProfile.launch.argv(serverBin)).not.toContain("acp")
    }
    const deps = antigravityProfile.launch.artifactDependencies?.("C:\\Program Files\\Antigravity\\agy_acp_server.exe")
    expect(deps).toEqual(["C:\\Program Files\\Antigravity\\localharness_external.exe"])
  })

  test("antigravity driver succeeds when auth-state/antigravity is absent (unknown) using existing vendor session", async () => {
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, { log, config: catalogFile() })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("vendor oauth reuse")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(sent(log, "session/new")).toHaveLength(1)
    expect(sent(log, "session/prompt")).toHaveLength(1)
    expect(sent(log, "authenticate")).toEqual([])
    expect(store.data.has("auth-state/antigravity")).toBe(false)
  })

  test("session/new success clears prior signed-out auth-state, stamps updated authEpoch onto catalog evidence without recycling the active engine, and -32000 recycles idle engines for both pluginSignIn:true and pluginSignIn:false", async () => {
    // 1. Prior signed-out state clears to signed-in on session/new success without closing the active engine.
    const agyStore = memoryStore()
    const priorOut = await recordAuthState(agyStore, "antigravity", "signed-out")
    expect(priorOut.authEpoch).toBe(1)
    const agyLog = logPath()
    const agyConfig = catalogFile()
    const baseAgySpawn = fakeEngineSpawn({
      dialect: "antigravity",
      env: { FAKE_ACP_LOG: agyLog, FAKE_ACP_CONFIG: agyConfig },
    })
    let agySpawns = 0
    let agyCloses = 0
    let failNextAgyAuth = false
    const agyDriver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: agyStore,
      spawnEngine: async (opts) => {
        agySpawns++
        const inner = await baseAgySpawn(opts)
        return {
          get alive() { return inner.alive },
          newSession: async (cwd, mcpServers, meta) => {
            if (failNextAgyAuth) {
              throw new AcpError(-32000, "authentication required", undefined, "session/new", antigravityDialect)
            }
            return inner.newSession(cwd, mcpServers, meta)
          },
          loadSession: (sessionId, cwd, mcpServers, meta) => inner.loadSession(sessionId, cwd, mcpServers, meta),
          prompt: (sessionId, blocks, meta) => inner.prompt(sessionId, blocks, meta),
          cancel: (sessionId) => inner.cancel(sessionId),
          setMode: (sessionId, modeId) => inner.setMode(sessionId, modeId),
          setConfigOption: (sessionId, configId, value) => inner.setConfigOption(sessionId, configId, value),
          close: async () => {
            agyCloses++
            await inner.close()
          },
        }
      },
    })
    drivers.push(agyDriver)
    const epochAdvances: Array<{ harnessId: string; authEpoch: number }> = []
    agyDriver.onAuthEpochAdvance?.((harnessId, authEpoch) => {
      epochAdvances.push({ harnessId, authEpoch })
    })

    const recoveredParts = await collect(
      (await agyDriver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("recover signed-out")]))).stream,
    )
    expect(recoveredParts.at(-1)?.type).toBe("finish")
    expect(agyStore.data.get("auth-state/antigravity")).toMatchObject({
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      authEpoch: 2,
    })
    expect(epochAdvances).toEqual([{ harnessId: "antigravity", authEpoch: 2 }])
    const parsedEvidence = parseCatalogEvidence(agyStore.data.get("catalog-evidence/antigravity"))
    expect(parsedEvidence?.updates.at(-1)?.authEpoch).toBe(2)
    expect(agySpawns).toBe(1)
    expect(agyCloses).toBe(0)

    // Subsequent child reuses the same healthy engine rather than recycling it.
    const secondAgyParts = await collect(
      (await agyDriver.doStream(callOptions(childHeaders(CHILD2, "primary"), [userMsg("reuse engine")]))).stream,
    )
    expect(secondAgyParts.at(-1)?.type).toBe("finish")
    expect(agySpawns).toBe(1)
    expect(agyCloses).toBe(0)

    // Wire -32000 on pluginSignIn:true writes signed-out and recycles the idle engine.
    failNextAgyAuth = true
    const child3 = "ses_agychild0000000000000003"
    const agyAuthFailParts = await collect(
      (await agyDriver.doStream(callOptions(childHeaders(child3, "primary"), [userMsg("expired auth")]))).stream,
    )
    expect(errorText(agyAuthFailParts)).toContain(antigravityProfile.copy.signIn)
    expect(agyStore.data.get("auth-state/antigravity")).toMatchObject({ state: "signed-out", authEpoch: 3 })
    expect(agyCloses).toBe(1)

    // 2. Wire -32000 on pluginSignIn:false (devin) writes no auth-state doc yet still recycles idle engines and preserves busy turns.
    const devinStore = memoryStore()
    const devinLog = logPath()
    const devinStamped = simulatedNativeIds("devin")
    const baseDevinSpawn = fakeEngineSpawn({
      dialect: "devin",
      env: { FAKE_ACP_LOG: devinLog },
    })
    let devinSpawns = 0
    let devinCloses = 0
    let failDevinPromptAuth = true
    let holdDevinPrompt = false
    let releaseDevinPrompt: (() => void) | undefined
    const devinDriver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: { ...devinProfile, pluginSignIn: false },
      cwd: DIR,
      storage: devinStore,
      spawnEngine: async (opts) => {
        devinSpawns++
        const inner = await baseDevinSpawn(opts)
        return {
          get alive() { return inner.alive },
          newSession: (cwd, mcpServers, meta) => inner.newSession(cwd, mcpServers, meta),
          loadSession: (sessionId, cwd, mcpServers, meta) => inner.loadSession(sessionId, cwd, mcpServers, meta),
          prompt: async (sessionId, blocks, meta) => {
            if (holdDevinPrompt) {
              holdDevinPrompt = false
              await new Promise<void>((resolve) => { releaseDevinPrompt = resolve })
              return inner.prompt(sessionId, blocks, meta)
            }
            if (failDevinPromptAuth) {
              failDevinPromptAuth = false
              throw new AcpError(-32000, "Authentication required", undefined, "session/prompt", devinProfile.dialect)
            }
            return inner.prompt(sessionId, blocks, meta)
          },
          cancel: (sessionId) => inner.cancel(sessionId),
          setMode: (sessionId, modeId) => inner.setMode(sessionId, modeId),
          setConfigOption: (sessionId, configId, value) => inner.setConfigOption(sessionId, configId, value),
          close: async () => {
            devinCloses++
            await inner.close()
          },
        }
      },
    })
    drivers.push(devinDriver)

    const devinCall = (sessionID: string, text: string): LanguageModelV3CallOptions => ({
      prompt: [userMsg(text)],
      headers: childHeaders(sessionID, "primary"),
      providerOptions: devinStamped.providerOptions([userMsg(text)]),
    })

    // Concurrent sibling keeps engine #1 busy when sibling hits -32000; engine #1 stays alive until busy sibling settles, then recycles.
    holdDevinPrompt = true
    const busyPromise = (async () => {
      const res = await devinDriver.doStream(devinCall("ses_devinchild0000000000001", "busy sibling"))
      return collect(res.stream)
    })()
    await until(() => releaseDevinPrompt !== undefined, "devin busy sibling prompt")
    expect(devinSpawns).toBe(1)

    const authErrParts = await collect((await devinDriver.doStream(devinCall("ses_devinchild0000000000002", "auth error sibling"))).stream)
    expect(errorText(authErrParts)).toContain("devin auth login")
    expect(devinStore.data.has("auth-state/devin")).toBe(false)
    expect(devinCloses).toBe(0)

    releaseDevinPrompt!()
    const busyDevinParts = await busyPromise
    expect(busyDevinParts.at(-1)?.type).toBe("finish")
    expect(devinCloses).toBe(1)

    // Next turn after external login spawns fresh engine #2 and succeeds.
    const nextDevinParts = await collect((await devinDriver.doStream(devinCall("ses_devinchild0000000000003", "after external auth"))).stream)
    expect(nextDevinParts.at(-1)?.type).toBe("finish")
    expect(devinSpawns).toBe(2)
  })

  test("harness-owned-policy-no-mode-write", async () => {
    const store = memoryStore()
    const log = logPath()
    const journal: Record<string, unknown>[] = []
    // A new unrestricted session: the vendor starts in its own auto-approve
    // mode and the host declares no restriction. The profile's Harness-owned
    // declaration qualifies the trajectory at the serving executable's
    // measured identity, so the observed vendor mode is left untouched.
    const vendorMode: readonly Record<string, unknown>[] = AGY_CATALOG.map((option) =>
      option.id === "mode" ? { ...option, currentValue: "yolo" } : option,
    )
    const driver = makeDriver(store, { log, config: catalogFile(vendorMode), journal: (entry) => journal.push(entry) })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("say hi")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(sent(log, "session/new")).toHaveLength(1)
    expect(sent(log, "session/set_mode")).toEqual([])
    expect(sent(log, "session/set_config_option").filter((params) => params.configId === "mode")).toEqual([])
    expect(JSON.stringify(sent(log, "session/prompt"))).not.toContain("yolo")
    const policy = journal.filter((entry) => entry.event === "session-policy")
    expect(policy).toHaveLength(1)
    expect(policy[0]).toMatchObject({
      mode: "yolo",
      effective_mode: null,
      policy_provenance: { kind: "harness-owned" },
    })
    // The binding pins the measured serving artifact it was created under.
    const read = readSessionBindingDocument(await store.get(`bindings/${CHILD}`))
    if (read.kind !== "ok" || read.binding.kind !== "owned-trajectory") throw new Error(`expected stored owned-trajectory binding, got ${read.kind}`)
    const identity = readArtifactIdentity(realPathOf(FAKE_BIN))
    expect(read.binding).toMatchObject({ harness: "antigravity", foreignSessionID: expect.any(String) })
    expect(read.binding.harnessPolicy).toMatchObject({ harness: "antigravity", acpBinary: { sha256: identity.sha256 } })
  })

  test("explicit-edit-ask-asserts-default-mode", async () => {
    const store = memoryStore()
    const log = logPath()
    const journal: Record<string, unknown>[] = []
    // A foreign session restored in the vendor's auto-approve mode: an
    // explicit `edit: ask` is permission intent Steward must enforce, so it
    // asserts the advertised asking mode before the prompt — only then does
    // the vendor route its edit asks to this client.
    const yoloStart: readonly Record<string, unknown>[] = AGY_CATALOG.map((option) =>
      option.id === "mode" ? { ...option, currentValue: "yolo" } : option,
    )
    const driver = makeDriver(store, {
      log,
      config: catalogFile(yoloStart),
      journal: (entry) => journal.push(entry),
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "antigravity-delegate",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("edit please")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    // The asserted-mode write lands after session/new, before the prompt.
    const newIdx = sentIndex(log, "session/new")
    const modeIdx = sentIndex(log, "session/set_mode")
    const promptIdx = sentIndex(log, "session/prompt")
    expect(newIdx).toBeGreaterThanOrEqual(0)
    expect(modeIdx).toBeGreaterThan(newIdx)
    expect(promptIdx).toBeGreaterThan(modeIdx)
    expect(sent(log, "session/set_mode")).toEqual([expect.objectContaining({ modeId: "default" })])
    expect(sent(log, "session/set_config_option").filter((params) => params.configId === "mode")).toEqual([])
    // No client request ever asserts the auto-approve mode.
    expect(JSON.stringify(readLog(log).filter((frame) => frame.direction === "in"))).not.toContain("yolo")
    const policy = journal.filter((entry) => entry.event === "session-policy")
    expect(policy).toHaveLength(1)
    expect(policy[0]).toMatchObject({ effective_mode: "default" })
    // The explicit restriction keeps the legacy asserted path: no pin.
    const read = readSessionBindingDocument(await store.get(`bindings/${CHILD}`))
    if (read.kind !== "ok" || read.binding.kind !== "owned-trajectory") throw new Error(`expected stored owned-trajectory binding, got ${read.kind}`)
    expect(read.binding).toMatchObject({ harness: "antigravity", foreignSessionID: expect.any(String) })
    expect(read.binding.harnessPolicy).toBeUndefined()
  })

  test("harness-owned-policy-explicit-evidence-no-mode-write", async () => {
    const store = memoryStore()
    const log = logPath()
    const firstJournal: Record<string, unknown>[] = []
    // The selected vendor peer already runs its own non-default mode; a
    // qualified Harness-owned path must leave it alone. The qualification
    // witness is keyed to THIS exact fake peer's measured artifact identity.
    const vendorMode = AGY_CATALOG.map((option) =>
      option.id === "mode" ? { ...option, currentValue: "yolo" } : option,
    )
    const bin = realPathOf(FAKE_BIN)
    const identity = readArtifactIdentity(bin)
    const evidence = {
      harness: "antigravity",
      acpBinary: identity,
      evidence: "fixture: the exact fake peer owns its permission policy",
    }
    const driver = makeDriver(store, { log, config: catalogFile(vendorMode), harnessPolicyEvidence: evidence, journal: (entry) => firstJournal.push(entry) })
    const first = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first task")]))).stream,
    )
    expect(first.at(-1)?.type).toBe("finish")
    expect(sent(log, "session/new")).toHaveLength(1)
    expect(sent(log, "session/prompt")).toHaveLength(1)
    expect(sent(log, "session/set_mode")).toEqual([])
    expect(sent(log, "session/set_config_option").filter((params) => params.configId === "mode")).toEqual([])
    expect(JSON.stringify(sent(log, "session/prompt"))).not.toContain("yolo")
    const sessionPolicy = firstJournal.filter((entry) => entry.event === "session-policy")
    expect(sessionPolicy).toHaveLength(1)
    expect(sessionPolicy[0]).toMatchObject({
      mode: "yolo",
      effective_mode: null,
      policy_provenance: { kind: "harness-owned" },
    })
    const read = readSessionBindingDocument(await store.get(`bindings/${CHILD}`))
    if (read.kind !== "ok" || read.binding.kind !== "owned-trajectory") throw new Error(`expected stored owned-trajectory binding, got ${read.kind}`)
    const bound = read.binding
    expect(bound.harnessPolicy).toMatchObject({ harness: "antigravity", acpBinary: { sha256: identity.sha256 } })
    await driver.close()

    // Reattach: a fresh process loads the same foreign ID and writes no mode.
    const reattachLog = logPath()
    const reattachJournal: Record<string, unknown>[] = []
    const reattached = makeDriver(store, {
      log: reattachLog,
      config: catalogFile(vendorMode),
      harnessPolicyEvidence: evidence,
      journal: (entry) => reattachJournal.push(entry),
    })
    const continued = await collect(
      (
        await reattached.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("first task"),
            { role: "assistant", content: [{ type: "text", text: "pong: first task" }] },
            userMsg("continue after restart"),
          ]),
        )
      ).stream,
    )
    expect(continued.at(-1)?.type).toBe("finish")
    expect(sent(reattachLog, "session/new")).toEqual([])
    expect(sent(reattachLog, "session/load").map((params) => params.sessionId)).toEqual([bound.foreignSessionID])
    expect(sent(reattachLog, "session/set_mode")).toEqual([])
    expect(sent(reattachLog, "session/set_config_option").filter((params) => params.configId === "mode")).toEqual([])
    const prompts = sent(reattachLog, "session/prompt")
    expect(prompts.map((params) => params.sessionId)).toEqual([bound.foreignSessionID])
    expect(JSON.stringify(prompts[0])).toContain("continue after restart")
    expect(JSON.stringify(prompts[0])).not.toContain("first task")
    const continuedPolicy = reattachJournal.filter((entry) => entry.event === "session-policy")
    expect(continuedPolicy).toHaveLength(1)
    expect(continuedPolicy[0]).toMatchObject({
      mode: "yolo",
      effective_mode: null,
      policy_provenance: { kind: "harness-owned" },
    })

    // Model change on the reattached trajectory uses an already advertised
    // model; the model config write is the selection, never a mode write.
    const switched = await collect(
      (await reattached.doStream(
        callOptions(childHeaders(CHILD, "primary", "claude-sonnet-4-5"), [userMsg("switch model")]),
      )).stream,
    )
    expect(switched.at(-1)?.type).toBe("finish")
    expect(sent(reattachLog, "session/set_config_option")).toContainEqual(
      expect.objectContaining({ configId: "model", value: "claude-sonnet-4-5" }),
    )
    expect(sent(reattachLog, "session/set_mode")).toEqual([])
    expect(sent(reattachLog, "session/set_config_option").filter((params) => params.configId === "mode")).toEqual([])
    expect(sent(reattachLog, "session/prompt")).toHaveLength(2)
    expect(await store.get(`bindings/${CHILD}`)).toMatchObject({
      foreignSessionID: bound.foreignSessionID,
      turn: 3,
    })
  })

  test("antigravity-default-model", async () => {
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, { log, config: catalogFile() })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("default model please")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    // No model write at all — a new child keeps the foreign default.
    expect(sent(log, "session/set_config_option")).toEqual([])
    // The observed foreign default is recorded verbatim as provenance.
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      creationCatalog: { model: "gemini-3.8-flash-high" },
    })
  })

  test("antigravity-model-refused", async () => {
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, { log, config: catalogFile() })
    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary", "bogus-9"), [userMsg("pick an unadvertised model")]))).stream,
    )
    const failure = parts.find((part) => part.type === "error")
    expect(failure).toBeDefined()
    const message = String(failure && "error" in failure ? failure.error : "")
    expect(message).toContain("bogus-9")
    expect(message).toContain("unadvertised-model")
    // Refused before foreign work: no prompt and no model write — the
    // bound zero-turn marker is the only durable trace.
    expect(sent(log, "session/prompt")).toEqual([])
    expect(sent(log, "session/set_config_option")).toEqual([])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ harness: "antigravity", turn: 0, phase: "bound" })
  })

  test("antigravity-direct-creation-policy applies one model without slot state", async () => {
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, {
      log,
      config: catalogFile(),
      creationPolicy: { model: "claude-sonnet-4-5" },
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("direct model")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    const writes = sent(log, "session/set_config_option")
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ configId: "model", value: "claude-sonnet-4-5" })
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      creationApplied: { model: "claude-sonnet-4-5" },
    })
    expect(store.data.get(`bindings/${CHILD}`)).not.toHaveProperty("creationApplied.slotIndex")
    expect(store.data.get(`bindings/${CHILD}`)).not.toHaveProperty("creationApplied.slotSource")
  })

  test("antigravity-thinking-refused", async () => {
    // (a) On a catalog without thought_level (legacy AGY_CATALOG), both a raw
    // creationPolicy.thinking and an explicit #variant fail closed before any
    // prompt, model write, or mode write: the absent effort catalog is the
    // refusal, never an invented facet.
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, {
      log,
      config: catalogFile(),
      creationPolicy: { thinking: "high" },
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("think hard")]))).stream)
    const failure = parts.find((part) => part.type === "error")
    expect(failure).toBeDefined()
    expect(String(failure && "error" in failure ? failure.error : "")).toContain("no-advertised-catalog")
    expect(sent(log, "session/prompt")).toEqual([])
    expect(sent(log, "session/set_config_option")).toEqual([])
    expect(sent(log, "session/set_mode")).toEqual([])

    const storeVariant = memoryStore()
    const logVariant = logPath()
    const driverVariant = makeDriver(storeVariant, {
      log: logVariant,
      config: catalogFile(),
    })
    const partsVariant = await collect(
      (await driverVariant.doStream(callOptions(childHeaders(CHILD2, "primary", "gemini-3.8-flash-high#high"), [userMsg("variant on no-facet catalog")]))).stream,
    )
    const failureVariant = partsVariant.find((part) => part.type === "error")
    expect(failureVariant).toBeDefined()
    expect(String(failureVariant && "error" in failureVariant ? failureVariant.error : "")).toContain(
      "no-advertised-catalog",
    )
    expect(sentStrict(logVariant, "session/new")).toHaveLength(1)
    expect(sentStrict(logVariant, "session/prompt")).toEqual([])
    expect(sentStrict(logVariant, "session/set_config_option")).toEqual([])
    expect(sentStrict(logVariant, "session/set_mode")).toEqual([])

    // (b) On a facetless profile ({ ...antigravityProfile, thinkingFacet: false }),
    // both creationPolicy.thinking and an explicit #variant fail closed even when
    // the wire catalog advertises thinking_level.
    const facetlessAgy = { ...antigravityProfile, thinkingFacet: false }
    const storeFacetless = memoryStore()
    const logFacetless = logPath()
    const driverFacetless = makeDriver(storeFacetless, {
      log: logFacetless,
      config: catalogFile(AGY_1_4_0_CATALOG),
      profile: facetlessAgy,
      creationPolicy: { thinking: "high" },
    })
    const partsFacetless = await collect(
      (await driverFacetless.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("facetless raw thinking")]))).stream,
    )
    const failureFacetless = partsFacetless.find((part) => part.type === "error")
    expect(failureFacetless).toBeDefined()
    expect(String(failureFacetless && "error" in failureFacetless ? failureFacetless.error : "")).toContain("no thinking facet")
    expect(sent(logFacetless, "session/prompt")).toEqual([])
    expect(sent(logFacetless, "session/set_config_option")).toEqual([])
    expect(sent(logFacetless, "session/set_mode")).toEqual([])

    const storeFacetlessVariant = memoryStore()
    const logFacetlessVariant = logPath()
    const driverFacetlessVariant = makeDriver(storeFacetlessVariant, {
      log: logFacetlessVariant,
      config: catalogFile(AGY_1_4_0_CATALOG),
      profile: facetlessAgy,
    })
    const partsFacetlessVariant = await collect(
      (await driverFacetlessVariant.doStream(callOptions(childHeaders(CHILD2, "primary", "gemini-4-argon#high"), [userMsg("facetless variant")]))).stream,
    )
    const failureFacetlessVariant = partsFacetlessVariant.find((part) => part.type === "error")
    expect(failureFacetlessVariant).toBeDefined()
    expect(String(failureFacetlessVariant && "error" in failureFacetlessVariant ? failureFacetlessVariant.error : "")).toContain(
      "unadvertised-variant — profile has no effort facet",
    )
    expect(sent(logFacetlessVariant, "session/prompt")).toEqual([])
    expect(sent(logFacetlessVariant, "session/set_config_option")).toEqual([])
    expect(sent(logFacetlessVariant, "session/set_mode")).toEqual([])
  })

  test("antigravity-1-4-0-effort-variant-admission-and-rpc-only-observation", async () => {
    const child3 = "ses_agychild0000000000000003"
    // (a) Explicit `gemini-4-argon#medium` writes `model="gemini-4-argon"` then
    // `thinking_level="medium"`, and records `creationApplied: { model: "gemini-4-argon", thinking: "medium" }`.
    const storeA = memoryStore()
    const logA = logPath()
    const driverA = makeDriver(storeA, {
      log: logA,
      config: catalogFile(AGY_1_4_0_CATALOG),
    })
    const partsA = await collect(
      (await driverA.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-4-argon#medium"), [userMsg("argon medium")]))).stream,
    )
    expect(partsA.at(-1)?.type).toBe("finish")
    expect(sent(logA, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-argon" }),
      expect.objectContaining({ configId: "thinking_level", value: "medium" }),
    ])
    expect(storeA.data.get(`bindings/${CHILD}`)).toMatchObject({
      creationApplied: { model: "gemini-4-argon", thinking: "medium" },
    })

    // (b) Explicit `gemini-4-argon#high` (matching currentValue "high") writes only
    // `model="gemini-4-argon"`, records `creationApplied: { model: "gemini-4-argon", thinking: "high" }`,
    // and in RPC-only mode (`FAKE_ACP_NO_CONFIG_UPDATE: "1"`) records a
    // `session/set_config_option` observation row so `projectCatalogToProviderModels`
    // attaches `{ id: "low" }`, `{ id: "medium" }`, `{ id: "high" }` to `gemini-4-argon`.
    const storeB = memoryStore()
    const logB = logPath()
    const driverB = makeDriver(storeB, {
      log: logB,
      config: catalogFile(AGY_1_4_0_CATALOG),
      noConfigUpdate: true,
    })
    const partsB = await collect(
      (await driverB.doStream(callOptions(childHeaders(CHILD2, "primary", "gemini-4-argon#high"), [userMsg("argon high rpc-only")]))).stream,
    )
    expect(partsB.at(-1)?.type).toBe("finish")
    expect(sent(logB, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-argon" }),
    ])
    expect(storeB.data.get(`bindings/${CHILD2}`)).toMatchObject({
      creationApplied: {
        model: "gemini-4-argon",
        receipts: {
          model: { requested: "gemini-4-argon", resolvedEffort: "high", applied: "gemini-4-argon", appliedState: "confirmed" },
          thinking: { requested: "high", applied: "high", appliedState: "confirmed" },
        },
      },
    })
    const rawEvidence = storeB.data.get("catalog-evidence/antigravity")
    const parsedEvidence = parseCatalogEvidence(rawEvidence)
    expect(parsedEvidence).toBeDefined()
    expect(parsedEvidence?.updates).toContainEqual(
      expect.objectContaining({
        source: "session/set_config_option",
        model: { current: "gemini-4-argon", choices: ["gemini-3.8-flash", "gemini-4-argon", "claude-sonnet-4-6"] },
        thinking: { current: "high", choices: ["low", "medium", "high"] },
      }),
    )
    const projected = projectCatalogToProviderModels(antigravityProfile, "workspace-observation", parsedEvidence)
    expect(projected.catalogSustainable).toBe(true)
    expect(projected.models["gemini-4-argon"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
    expect(projected.models["gemini-4-argon"]?.variants).toEqual([{ id: "low" }, { id: "medium" }, { id: "high" }])

    // (c) Explicit `gemini-4-argon#max` fails closed with `not-advertised (low, medium, high)`
    // before `session/prompt`.
    const storeC = memoryStore()
    const logC = logPath()
    const driverC = makeDriver(storeC, {
      log: logC,
      config: catalogFile(AGY_1_4_0_CATALOG),
    })
    const partsC = await collect(
      (await driverC.doStream(callOptions(childHeaders(child3, "primary", "gemini-4-argon#max"), [userMsg("argon max unadvertised")]))).stream,
    )
    const failureC = partsC.find((part) => part.type === "error")
    expect(failureC).toBeDefined()
    expect(String(failureC && "error" in failureC ? failureC.error : "")).toContain(
      "not-advertised (low, medium, high)",
    )
    expect(sent(logC, "session/prompt")).toEqual([])
  })

  test("MH-71 persists the typed vendor catalog on session/new and leaves silent config carriers vendor-less", async () => {
    const vendorModels = {
      currentModelId: "gemini-4-hydrogen-high",
      availableModels: [
        { modelId: "gemini-4-hydrogen-low", name: "Hydrogen Low" },
        { modelId: "gemini-4-hydrogen-medium", name: "Hydrogen Medium" },
        { modelId: "gemini-4-hydrogen-high", name: "Hydrogen High" },
        { modelId: "gemini-4-hydrogen-xhigh", name: "Hydrogen XHigh" },
        { modelId: "gemini-3.8-flash-low", name: "Flash Low" },
        { modelId: "gemini-3.8-flash-medium", name: "Flash Medium" },
        { modelId: "gemini-3.8-flash-high", name: "Flash High" },
      ],
    }
    const store = memoryStore()
    const driver = makeDriver(store, {
      log: logPath(),
      config: catalogFile([
        {
          id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
        {
          id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-hydrogen",
          options: [
            { value: "gemini-4-hydrogen", name: "Hydrogen" },
            { value: "gemini-3.8-flash", name: "Flash" },
          ],
        },
        {
          id: "thinking_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "high",
          options: ["low", "medium", "high", "xhigh"].map((value) => ({ value, name: value })),
        },
      ]),
      env: { FAKE_ACP_VENDOR_MODELS: JSON.stringify(vendorModels) },
    })
    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("vendor catalog")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    const evidence = parseCatalogEvidence(store.data.get("catalog-evidence/antigravity"))
    const created = evidence?.updates.find((update) => update.source === "session/new")
    expect(created?.vendorCatalog).toEqual({
      availableModelIds: vendorModels.availableModels.map((model) => model.modelId),
    })
    const silent = evidence?.updates.filter((update) => update.source !== "session/new" && update.source !== "session/load") ?? []
    expect(silent.length).toBeGreaterThan(0)
    expect(silent.every((update) => update.vendorCatalog === undefined)).toBe(true)
  })

  test("MH-71 leaves an attributable journal entry when dropping a malformed vendor catalog", async () => {
    const journal: Record<string, unknown>[] = []
    const store = memoryStore()
    const driver = makeDriver(store, {
      log: logPath(),
      config: catalogFile(),
      env: { FAKE_ACP_VENDOR_MODELS: JSON.stringify({ availableModels: [{ modelId: 7 }] }) },
      journal: (entry) => journal.push(entry),
    })
    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("vendor catalog")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    expect(journal).toContainEqual(expect.objectContaining({
      event: "catalog-evidence",
      outcome: "malformed-vendor-carrier",
      source: "session/new",
    }))
    const evidence = parseCatalogEvidence(store.data.get("catalog-evidence/antigravity"))
    expect(evidence?.updates.find((entry) => entry.source === "session/new")?.vendorCatalog).toBeUndefined()
  })

  test("antigravity-cancel-settled", async () => {
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, { log, config: catalogFile(), scenario: "jobs" })
    const { stream } = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("ND-HOLD")]))
    const reader = stream.getReader()
    const parts: LanguageModelV3StreamPart[] = []
    const done = (async () => {
      for (; ;) {
        const next = await reader.read()
        if (next.done) return
        parts.push(next.value)
      }
    })()
    // The foreign turn is live once its prompt is on the wire.
    await until(() => sentIndex(log, "session/prompt") >= 0, "foreign prompt")
    await reader.cancel()
    await done
    // session/cancel went out and the settle recorded the cancelled ack.
    expect(sent(log, "session/cancel")).toHaveLength(1)
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignAck: { turn: 1, stopReason: "cancelled" },
    })
  })

  test("antigravity-auth-error-visible", async () => {
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, {
      log,
      config: catalogFile(),
      env: { FAKE_ACP_AUTH_REQUIRED: "1" },
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("auth me")]))).stream)
    const failure = parts.find((part) => part.type === "error")
    expect(failure).toBeDefined()
    const message = String(failure && "error" in failure ? failure.error : "")
    // The auth-class failure ends the child on the native error path with
    // this Harness's own sign-in copy.
    expect(message).toContain("Authentication required")
    expect(message).toContain(antigravityProfile.copy.signIn)
    // A delegated turn never calls authenticate.
    expect(sent(log, "authenticate")).toEqual([])
  })

  test("antigravity-auth-records-signed-out", async () => {
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, {
      log,
      config: catalogFile(),
      env: { FAKE_ACP_AUTH_REQUIRED: "1" },
    })
    await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("auth me")]))).stream)
    expect(store.data.get("auth-state/antigravity")).toMatchObject({
      v: 1,
      harness: "antigravity",
      state: "signed-out",
      recordedAt: expect.any(String),
    })
    expect(sent(log, "authenticate")).toEqual([])
  })

  test("auth state storage failure is journaled without replacing native auth error", async () => {
    const backing = memoryStore()
    const journal: Record<string, unknown>[] = []
    let authWrites = 0
    const driver = makeDriver({
      ...backing,
      set: async (key, value) => {
        if (key === "auth-state/antigravity") { authWrites++; throw new Error("controlled auth-state storage failure") }
        await backing.set(key, value)
      },
    }, { log: logPath(), config: catalogFile(), env: { FAKE_ACP_AUTH_REQUIRED: "1" }, journal: (entry) => journal.push(entry) })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("auth storage failure")]))).stream)
    const errors = parts.flatMap((part) => part.type === "error" ? [part.error] : [])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(AcpError)
    expect(errors[0]).toMatchObject({ code: -32000, wireMessage: "Authentication required", failureClass: "auth" })
    expect(String(errors[0])).toContain("antigravity acp")
    expect(String(errors[0])).toContain(antigravityProfile.copy.signIn)
    expect(authWrites).toBe(1)
    expect(backing.data.has("auth-state/antigravity")).toBe(false)
    expect(journal.filter((entry) => entry.event === "auth-state")).toEqual([
      expect.objectContaining({ harness: "antigravity", outcome: "write-failed", state: "signed-out", message: "controlled auth-state storage failure" }),
    ])
  })

  for (const method of ["session/new", "session/prompt"] as const) {
    test(`non-auth foreign error uses profile label at ${method}`, async () => {
      const store = memoryStore()
      const log = logPath()
      const replay = join(tempDir(), "error.ndjson")
      const data = { message: "raw detail", opaque: "kept" }
      writeFileSync(replay, [
        { direction: "send", msg: { jsonrpc: "2.0", id: 1, method } },
        { direction: "recv", msg: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "raw invalid request", data } } },
      ].map((frame) => JSON.stringify(frame)).join("\n"))
      const driver = makeDriver(store, { log, config: catalogFile(), env: { FAKE_ACP_REPLAY: replay } })
      const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("invalid request")]))).stream)
      const errors = parts.flatMap((part) => part.type === "error" ? [part.error] : [])
      expect(errors).toHaveLength(1)
      expect(errors[0]).toBeInstanceOf(AcpError)
      expect(errors[0]).toMatchObject({ code: -32602, wireMessage: "raw invalid request", failureClass: "invalid", data })
      expect(String(errors[0])).toBe("AcpError: antigravity acp -32602: raw invalid request")
      expect(String(errors[0])).not.toContain(antigravityProfile.copy.signIn)
      expect(store.data.has("auth-state/antigravity")).toBe(false)
      expect(sent(log, method)).toHaveLength(1)
      expect(sent(log, "authenticate")).toEqual([])
    })
  }

  test("outer stream catch presents typed foreign failure exactly once", async () => {
    const backing = memoryStore()
    let authWrites = 0
    const log = logPath()
    const driver = makeDriver({
      ...backing, set: async (key, value) => {
        if (key === "auth-state/antigravity") authWrites++
        await backing.set(key, value)
      }
    }, { log })
    const error = new AcpError(-32000, "controlled outer auth failure", { opaque: "kept" }, "session/prompt", antigravityDialect)
    const call = callOptions(childHeaders(CHILD, "primary"), [userMsg("outer boundary")])
    // A serialization fault precedes admitStream's inner try/catch. This
    // drives the owning outer catch, not a direct presentation-helper call.
    Object.defineProperty(call.prompt, "toJSON", { value: () => { throw error } })
    const parts = await collect((await driver.doStream(call)).stream)
    const errors = parts.flatMap((part) => part.type === "error" ? [part.error] : [])
    expect(errors).toEqual([error])
    expect(String(error)).toContain("antigravity acp -32000: controlled outer auth failure")
    expect(String(error)).toContain(antigravityProfile.copy.signIn)
    expect(error).toMatchObject({ code: -32000, wireMessage: "controlled outer auth failure", failureClass: "auth", data: { opaque: "kept" } })
    expect(authWrites).toBe(1)
    expect(backing.data.get("auth-state/antigravity")).toMatchObject({ state: "signed-out" })
    expect(readLog(log)).toEqual([])
  })

  test("outer stream catch passes untyped transport failures through in the bound dialect's own terms, without changing identity", async () => {
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, { log })
    // Transport labels are emitted natively by the bound dialect — the
    // presentation boundary relabels nothing (MH-33).
    for (const raw of [
      "antigravity acp exited (code 9)",
      "antigravity acp timed out on initialize",
      "antigravity session foreign-id already has a prompt in flight",
    ] as const) {
      const error = new Error(raw)
      const call = callOptions(childHeaders(CHILD, "primary"), [userMsg("transport boundary")])
      Object.defineProperty(call.prompt, "toJSON", { value: () => { throw error } })
      const parts = await collect((await driver.doStream(call)).stream)
      expect(parts.flatMap((part) => part.type === "error" ? [part.error] : [])).toEqual([error])
      expect(error.message).toBe(raw)
      expect(error.message).not.toContain(antigravityProfile.copy.signIn)
      expect(store.data.has("auth-state/antigravity")).toBe(false)
    }
    expect(readLog(log)).toEqual([])
  })

  test("MH-19 antigravity profile has no OAuth sync helpers or prepareLaunch hook", () => {
    expect("prepareLaunch" in antigravityProfile.launch).toBe(false)
    expect("prepareAntigravityLaunch" in harnessAntigravity).toBe(false)
    expect("syncAntigravityOAuthBeforeLaunch" in harnessAntigravity).toBe(false)
    expect("syncAntigravityOAuthAfterSignIn" in harnessAntigravity).toBe(false)
    expect("createDarwinKeychainOAuthStore" in harnessAntigravity).toBe(false)
    expect("createAntigravityDoctorAuthSync" in harnessAntigravity).toBe(false)
    expect("parseAntigravityCliOAuth" in harnessAntigravity).toBe(false)
    expect("encodeAntigravityCliOAuth" in harnessAntigravity).toBe(false)
    expect("parseAntigravityAcpOAuth" in harnessAntigravity).toBe(false)
    expect("encodeAntigravityAcpOAuth" in harnessAntigravity).toBe(false)
  })

  test("MH-19 delegation driver recycles idle engine on authEpoch advance, preserves busy turn, and fails closed on cross-account session/load", async () => {
    const store = memoryStore()
    const log = logPath()
    const config = catalogFile()
    let failLoadCrossAccount = false
    let holdPromptResolve: (() => void) | undefined
    let holdNextPrompt = false
    const baseSpawn = fakeEngineSpawn({
      dialect: "antigravity",
      env: {
        FAKE_ACP_LOG: log,
        FAKE_ACP_CONFIG: config,
      },
    })
    let engineSpawns = 0
    let engineCloses = 0
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      spawnEngine: async (opts) => {
        engineSpawns++
        const inner = await baseSpawn(opts)
        return {
          get alive() { return inner.alive },
          newSession: (cwd) => inner.newSession(cwd),
          loadSession: async (sessionId, cwd) => {
            if (failLoadCrossAccount) {
              throw new AcpError(-32002, "Session not found in the current GEMINI_HOME", undefined, "session/load", antigravityDialect)
            }
            return inner.loadSession(sessionId, cwd)
          },
          prompt: async (sessionId, blocks, meta) => {
            if (holdNextPrompt) {
              holdNextPrompt = false
              await new Promise<void>((resolve) => {
                holdPromptResolve = resolve
              })
            }
            return inner.prompt(sessionId, blocks, meta)
          },
          cancel: (sessionId) => inner.cancel(sessionId),
          setMode: (sessionId, modeId) => inner.setMode(sessionId, modeId),
          setConfigOption: (sessionId, configId, value) => inner.setConfigOption(sessionId, configId, value),
          close: async () => {
            engineCloses++
            await inner.close()
          },
        }
      },
    })
    drivers.push(driver)

    // 1. Initial turn spawns engine #1 at authEpoch 0.
    const firstParts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first turn")]))).stream)
    expect(firstParts.some((p) => p.type === "finish")).toBe(true)
    expect(engineSpawns).toBe(1)
    expect(engineCloses).toBe(0)

    // 2. Advance authEpoch while driver is idle -> immediately recycles engine #1.
    const epoch1 = await recordAuthState(store, "antigravity", "signed-in")
    expect(epoch1.authEpoch).toBe(1)
    await driver.observeAuthEpoch?.(epoch1.authEpoch)
    expect(engineCloses).toBe(1)

    // 3. Start a busy turn on CHILD2 -> spawns engine #2; advance authEpoch while busy -> preserves running turn!
    holdNextPrompt = true
    const busyStreamPromise = (async () => {
      const res = await driver.doStream(callOptions(childHeaders(CHILD2, "primary"), [userMsg("busy turn")]))
      return collect(res.stream)
    })()
    while (!holdPromptResolve) {
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(engineSpawns).toBe(2)

    const epoch2 = await recordAuthState(store, "antigravity", "signed-out")
    expect(epoch2.authEpoch).toBe(2)
    await driver.observeAuthEpoch?.(epoch2.authEpoch)
    // Busy turn is NOT interrupted or closed while running.
    expect(engineCloses).toBe(1)

    holdPromptResolve()
    const busyParts = await busyStreamPromise
    expect(busyParts.some((p) => p.type === "finish")).toBe(true)
    // Once the busy turn settles to idle, engine #2 is recycled.
    expect(engineCloses).toBe(2)

    // 4. Continuation on CHILD after authEpoch advance where foreign session/load fails with cross-account GEMINI_HOME error -> fails closed with zero replacement session/new!
    failLoadCrossAccount = true
    const newSessionsBefore = sent(log, "session/new").length
    const contParts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary", undefined), [
      userMsg("first turn"),
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      userMsg("continue across account"),
    ]))).stream)
    const contErrors = contParts.flatMap((p) => p.type === "error" ? [String(p.error)] : [])
    expect(contErrors).toHaveLength(1)
    expect(contErrors[0]).toMatch(/GEMINI_HOME|cross-account|re-authenticate|session\/load/i)
    expect(sent(log, "session/new").length).toBe(newSessionsBefore)
  })

  test("MH-14 antigravity standard tool names map to native cards and retain name across omitted/null updates", async () => {
    const store = memoryStore()
    const log = logPath()
    const dir = tempDir()
    const script = join(dir, "updates.json")
    writeFileSync(script, JSON.stringify([
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-read-std",
        name: "read",
        status: "pending",
        rawInput: { AbsolutePath: "/repo/src/acp.ts", StartLine: 10, EndLine: 20 },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-read-std",
        name: null,
        status: "completed",
        rawOutput: { output: "file contents" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-unknown-std",
        name: "custom_agy_tool",
        status: "pending",
        rawInput: { TargetFile: "/repo/README.md" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-unknown-std",
        status: "completed",
        rawOutput: { output: "custom done" },
      },
    ]))
    const driver = makeDriver(store, {
      log,
      config: catalogFile(),
      scenario: "observations",
      env: { FAKE_ACP_OBSERVATIONS: script },
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("run tools")]))).stream)
    const toolCalls = parts.filter((part) => part.type === "tool-call")
    const toolResults = parts.filter((part) => part.type === "tool-result")
    expect(toolCalls.map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
      ["agy-read-std", "read", true],
      ["agy-unknown-std", "antigravity-observation", true],
    ])
    expect(JSON.parse(toolCalls[0]!.input)).toEqual({ path: "/repo/src/acp.ts", offset: 10, limit: 11 })
    expect(JSON.parse(toolCalls[1]!.input)).toEqual({
      kind: "custom_agy_tool",
      target: "/repo/README.md",
      name: "custom_agy_tool",
      description: "custom_agy_tool: /repo/README.md",
      path: "/repo/README.md",
    })
    expect(toolResults.map((part) => [part.toolCallId, part.toolName, part.result])).toEqual([
      ["agy-read-std", "read", { type: "text", value: "file contents" }],
      ["agy-unknown-std", "antigravity-observation", { type: "text", value: "custom done" }],
    ])
    expect(toolResults[0]?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
      foreignToolName: "read",
      status: "completed",
    })
    expect(toolResults[1]?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
      foreignToolName: "custom_agy_tool",
      status: "completed",
    })
  })

  test("MH-14 antigravity turn-end flush settles in_progress read tool call with honest missing-terminal error tool-result and zero synthetic thoughts", async () => {
    const store = memoryStore()
    const log = logPath()
    const dir = tempDir()
    const script = join(dir, "updates-unsettled.json")
    writeFileSync(script, JSON.stringify([
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-read-unsettled",
        name: "read",
        title: "Read /repo/src/acp.ts",
        kind: "read",
        status: "pending",
        locations: [{ path: "/repo/src/acp.ts", line: 1 }],
        rawInput: { AbsolutePath: "/repo/src/acp.ts", StartLine: 1, EndLine: 5 },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-read-unsettled",
        name: null,
        status: "in_progress",
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "finished turn without terminal tool update" },
      },
    ]))
    const driver = makeDriver(store, {
      log,
      config: catalogFile(),
      scenario: "observations",
      env: { FAKE_ACP_OBSERVATIONS: script },
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("run unsettled read")]))).stream)
    expect(parts.filter((part) => part.type === "reasoning-start" || part.type === "reasoning-delta" || part.type === "reasoning-end")).toEqual([])
    const toolCalls = parts.filter((part) => part.type === "tool-call")
    const toolResults = parts.filter((part) => part.type === "tool-result")
    expect(toolCalls.map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
      ["agy-read-unsettled", "read", true],
    ])
    expect(JSON.parse(toolCalls[0]!.input)).toEqual({ path: "/repo/src/acp.ts", offset: 1, limit: 5 })
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]).toMatchObject({
      type: "tool-result",
      toolCallId: "agy-read-unsettled",
      toolName: "read",
      isError: true,
      result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
    })
    expect(toolResults[0]?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
      childSessionID: CHILD,
      toolCallId: "agy-read-unsettled",
      foreignToolCallId: "agy-read-unsettled",
      foreignToolName: "read",
      kind: "read",
      title: "Read /repo/src/acp.ts",
      locations: [{ path: "/repo/src/acp.ts", line: 1 }],
      status: "in_progress",
      rawStatus: "in_progress",
      terminalReason: "turn_end_without_terminal_update",
    })
    expect(parts.at(-1)).toMatchObject({ type: "finish" })
  })

  test("MH-22 antigravity view_file, create_file, write_to_file, edit_file, and replace_file_content normalize to native read/write/edit cards while preserving foreignToolName and keeping incomplete or unknown calls on antigravity-observation", async () => {
    const store = memoryStore()
    const log = logPath()
    const dir = tempDir()
    const script = join(dir, "updates-mh22.json")
    writeFileSync(script, JSON.stringify([
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-view-1",
        name: "view_file",
        title: "View /repo/src/acp.ts",
        kind: "read",
        status: "pending",
        locations: [{ path: "/repo/src/acp.ts", line: 10 }],
        rawInput: { AbsolutePath: "/repo/src/acp.ts", StartLine: 10, EndLine: 14 },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-view-1",
        name: null,
        status: "completed",
        rawOutput: { output: "10: line\n" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-create-1",
        name: "create_file",
        title: "Create /repo/src/created.ts",
        kind: "edit",
        status: "pending",
        rawInput: { TargetFile: "/repo/src/created.ts", CodeContent: "export const created = true\n" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-create-1",
        status: "completed",
        rawOutput: { output: "created file" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-write-1",
        name: "write_to_file",
        title: "Write /repo/src/written.ts",
        kind: "edit",
        status: "pending",
        rawInput: {},
        content: [{ type: "diff", path: "/repo/src/written.ts", newText: "export const written = 1\n" }],
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-write-1",
        status: "completed",
        rawOutput: { output: "wrote file" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-edit-1",
        name: "edit_file",
        title: "Edit /repo/src/acp.ts",
        kind: "edit",
        status: "pending",
        rawInput: {
          TargetFile: "/repo/src/acp.ts",
          TargetContent: "const oldVal = 1\n",
          ReplacementContent: "const newVal = 2\nconst extra = 3\n",
        },
        content: [{
          type: "diff",
          path: "/repo/src/acp.ts",
          oldText: "const oldVal = 1\n",
          newText: "const newVal = 2\nconst extra = 3\n",
        }],
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-edit-1",
        status: "completed",
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-replace-1",
        name: "replace_file_content",
        title: "Replace in /repo/src/lane.ts",
        kind: "edit",
        status: "pending",
        rawInput: {},
        content: [{
          type: "diff",
          path: "/repo/src/lane.ts",
          oldText: "alpha\nbeta\n",
          newText: "alpha\ngamma\n",
        }],
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-replace-1",
        status: "completed",
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-edit-incomplete",
        name: "edit_file",
        title: "Incomplete edit",
        kind: "edit",
        status: "pending",
        rawInput: { TargetFile: "/repo/src/incomplete.ts" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-edit-incomplete",
        status: "completed",
        rawOutput: { output: "missing replacement operands" },
      },
    ]))
    const driver = makeDriver(store, {
      log,
      config: catalogFile(),
      scenario: "observations",
      env: { FAKE_ACP_OBSERVATIONS: script },
    })
    const parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("run mh22 tools")]))).stream)
    const toolCalls = parts.filter((part) => part.type === "tool-call")
    const toolResults = parts.filter((part) => part.type === "tool-result")

    expect(toolCalls.map((part) => [part.toolCallId, part.toolName, JSON.parse(part.input)])).toEqual([
      ["agy-view-1", "read", { path: "/repo/src/acp.ts", offset: 10, limit: 5 }],
      ["agy-create-1", "write", { path: "/repo/src/created.ts", content: "export const created = true\n" }],
      ["agy-write-1", "write", { path: "/repo/src/written.ts", content: "export const written = 1\n" }],
      ["agy-edit-1", "edit", {
        path: "/repo/src/acp.ts",
        oldString: "const oldVal = 1\n",
        newString: "const newVal = 2\nconst extra = 3\n",
      }],
      ["agy-replace-1", "edit", {
        path: "/repo/src/lane.ts",
        oldString: "alpha\nbeta\n",
        newString: "alpha\ngamma\n",
      }],
      ["agy-edit-incomplete", "antigravity-observation", {
        kind: "edit_file",
        target: "/repo/src/incomplete.ts",
        name: "edit_file",
        description: "edit_file: /repo/src/incomplete.ts",
        path: "/repo/src/incomplete.ts",
      }],
    ])

    expect(toolResults.map((part) => [part.toolCallId, part.toolName, part.result])).toEqual([
      ["agy-view-1", "read", { type: "text", value: "10: line\n" }],
      ["agy-create-1", "write", { type: "text", value: "created file" }],
      ["agy-write-1", "write", { type: "text", value: "wrote file" }],
      ["agy-edit-1", "edit", { type: "text", value: "Edited /repo/src/acp.ts" }],
      ["agy-replace-1", "edit", { type: "text", value: "Edited /repo/src/lane.ts" }],
      ["agy-edit-incomplete", "antigravity-observation", { type: "text", value: "missing replacement operands" }],
    ])

    expect(toolResults[0]?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
      foreignToolName: "view_file",
      status: "completed",
    })
    expect(toolResults[1]?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
      foreignToolName: "create_file",
      status: "completed",
    })
    expect(toolResults[2]?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
      foreignToolName: "write_to_file",
      status: "completed",
    })
    expect(toolResults[3]?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
      foreignToolName: "edit_file",
      status: "completed",
    })
    expect(toolResults[4]?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
      foreignToolName: "replace_file_content",
      status: "completed",
    })
    expect(toolResults[5]?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
      foreignToolName: "edit_file",
      status: "completed",
    })
  })

  test("MH-26 antigravity leg: a fresh-attach session/load contradicting frozen creationApplied pauses the continuation on the prompt-flow-mode harness — no serving fabrication (SET-16)", async () => {
    const store = memoryStore()
    const journalA: Record<string, unknown>[] = []
    const driverA = makeDriver(store, {
      log: logPath(),
      config: catalogFile(),
      creationPolicy: { model: "claude-sonnet-4-5" },
      journal: (entry) => journalA.push(entry),
    })
    const created = await collect(
      (await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first task")]))).stream,
    )
    expect(created.at(-1)?.type).toBe("finish")
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }
    await driverA.close()

    // A fresh Antigravity process re-serves the recorded global catalog —
    // the bound session's claude selection is foreign-reported as the wire
    // default. ADR-A: cold attach attempts automatic reassertion once, sees
    // the model facet reject the write, and pauses without prompting; the
    // caller's explicit `restore` resolution also rejects and stays paused.
    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB,
      config: catalogFile(),
      env: { FAKE_ACP_REJECT_CONFIG: "model" },
      creationPolicy: { model: "claude-sonnet-4-5" },
      journal: (entry) => journalB.push(entry),
    })
    const parts = await collect(
      (
        await driverB.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("first task"),
            { role: "assistant", content: [{ type: "text", text: "pong: first task" }] },
            userMsg("continue"),
          ]),
        )
      ).stream,
    )
    const notice = errorText(parts)
    expect(notice).toContain("paused")
    expect(notice).toContain('model: frozen "claude-sonnet-4-5", reported "gemini-3.8-flash-high"')
    expect(readLog(logB).filter((f) => f.direction === "in").map((f) => f.msg?.method)).toEqual([
      "initialize",
      "session/load",
      "session/set_config_option",
    ])
    expect(journalB.filter((entry) => entry.event === "continuation-drift")).toEqual([
      expect.objectContaining({
        verdict: "unconfirmed",
        attach: "load",
        foreignSession: bound.foreignSessionID,
        drifts: [{ facet: "model", frozen: "claude-sonnet-4-5", reported: "gemini-3.8-flash-high" }],
      }),
    ])

    // One explicit restore — the model facet refuses the write; the pause
    // stays with zero prompts.
    const stillPaused = await collect(
      (
        await driverB.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("first task"),
            { role: "assistant", content: [{ type: "text", text: "pong: first task" }] },
            userMsg(`<native-resume>${JSON.stringify({ pause: pauseNonceOf(notice), choice: "restore" })}</native-resume>`),
          ]),
        )
      ).stream,
    )
    expect(errorText(stillPaused)).toContain("paused")
    expect(readLog(logB).filter((f) => f.direction === "in").map((f) => f.msg?.method)).toEqual([
      "initialize",
      "session/load",
      "session/set_config_option",
      "session/set_config_option",
    ])
    // The bound record and its foreign identity survive byte-identical.
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      foreignSessionID: bound.foreignSessionID,
      creationApplied: expect.objectContaining({ model: "claude-sonnet-4-5" }),
    })
    // Honest witness channel: the antigravity dialect carries no vendor
    // stopped notification — the actual-serving field stays absent, never
    // a catalog echo.
    const inspection = await driverB.childInspection(CHILD)
    expect(inspection).toMatchObject({
      kind: "bound",
      paused: true,
      creationApplied: { drift: "unconfirmed", current: { model: "gemini-3.8-flash-high" } },
    })
    expect(inspection.kind === "bound" ? inspection.creationApplied?.serving : "n/a").toBeUndefined()
    await driverB.close()
  })

  test("Antigravity native host routes: keeps auxiliary model resolutions out of the primary request queue", async () => {
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async (sessionID) => ({ id: sessionID }),
      agentGet: async () => ({ data: {} }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-primary-only",
    })
    observer.observeModelRequest(hostModelResolveEvent("ses_aux", "build", "title", hostModelRef("gemini-3.8-flash", "high")))
    observer.observeModelRequest(hostModelResolveEvent("ses_aux", "build", "primary", hostModelRef("gemini-4-hydrogen", "xhigh")))
    const stamp = await observer.selectionFor({
      sessionID: "ses_aux",
      agent: "build",
      model: hostModelRef("gemini-4-hydrogen", "xhigh"),
    })
    expect(stamp).toMatchObject({
      kind: "primary",
      requested: "antigravity/gemini-4-hydrogen#xhigh",
      resolved: "antigravity/gemini-4-hydrogen#xhigh",
    })
    expect(stamp?.evidence[0]).toEqual({ kind: "model.resolve", sessionID: "ses_aux", requestKind: "primary" })
  })

  test("Antigravity native host routes: stamps the primary context request when no resolve observation was delivered", async () => {
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async (sessionID) => ({ id: sessionID }),
      agentGet: async () => ({ data: {} }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-primary-context",
    })
    const stamp = await observer.selectionFor({
      sessionID: "ses_primary_context",
      agent: "build",
      model: hostModelRef("gemini-4-hydrogen", "xhigh"),
    })
    expect(stamp).toMatchObject({
      kind: "primary",
      requested: null,
      resolved: "antigravity/gemini-4-hydrogen#xhigh",
    })
    expect(stamp?.evidence).toContainEqual({ kind: "model.resolve", sessionID: "ses_primary_context", requestKind: "primary" })
  })

  test("Antigravity native host routes: does not turn an unavailable session read into root topology", async () => {
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async () => undefined,
      agentGet: async () => ({ data: {} }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-unknown-topology",
    })
    observer.observeModelRequest(hostModelResolveEvent("ses_missing", "build", "primary", hostModelRef("gemini-4-hydrogen", "xhigh")))
    const stamp = await observer.selectionFor({
      sessionID: "ses_missing",
      agent: "build",
      model: hostModelRef("gemini-4-hydrogen", "xhigh"),
    })
    expect(stamp?.origin).toBe("unknown")
    expect(stamp?.evidence).toContainEqual({ kind: "session.get", sessionID: "ses_missing", outcome: "failed" })
  })

  test("Antigravity native host routes: ignores model observations outside its provider", async () => {
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async (sessionID) => ({ id: sessionID }),
      agentGet: async () => ({ data: {} }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-provider-scope",
    })
    observer.observeModelRequest({
      sessionID: "ses_other",
      agent: "build",
      kind: "primary",
      model: { providerID: "opencode", id: "other", variant: "high" },
    })
    const stamp = await observer.selectionFor({
      sessionID: "ses_other",
      agent: "build",
      model: { providerID: "opencode", id: "other", variant: "high" },
    })
    expect(stamp).toBeUndefined()
  })

  test("Antigravity native host routes: rejects malformed selection stamps instead of repairing them", () => {
    const valid = {
      version: 1,
      id: "selection-valid",
      harness: "antigravity",
      provider: "antigravity",
      sessionID: "ses_valid",
      agent: "build",
      kind: "primary",
      requested: null,
      resolved: "antigravity/gemini-4-hydrogen#xhigh",
      origin: "unknown",
      observedAt: "2026-11-26T00:00:00.000Z",
      evidence: [],
    }
    expect(decodeNativeSelectionStamp(valid)).toMatchObject({ kind: "ok", stamp: { id: "selection-valid" } })
    expect(decodeNativeSelectionStamp({ ...valid, observedAt: "not-a-date" })).toEqual({ kind: "invalid" })
    expect(decodeNativeSelectionStamp({ ...valid, evidence: [{ kind: "session.get", sessionID: "ses_valid", outcome: "root", parentID: 7 }] }))
      .toEqual({ kind: "invalid" })
    expect(decodeNativeSelectionStamp({ ...valid, origin: "explicit-model" })).toEqual({ kind: "invalid" })
    const resolved = "antigravity/gemini-4-hydrogen#xhigh"
    const sessionEvidence = { kind: "session.get", sessionID: "ses_valid", outcome: "child", parentID: "ses_parent" }
    const progressEvidence = { kind: "subagent.progress", callID: "call-valid", parentSessionID: "ses_parent", childSessionID: "ses_valid" }
    const explicitBefore = { kind: "subagent.execute.before", callID: "call-valid", parentSessionID: "ses_parent", agent: "build", model: resolved }
    const explicit = { ...valid, requested: resolved, origin: "explicit-model", evidence: [sessionEvidence, explicitBefore, progressEvidence] }
    expect(decodeNativeSelectionStamp(explicit)).toMatchObject({ kind: "ok", stamp: { id: "selection-valid" } })
    expect(decodeNativeSelectionStamp({ ...explicit, evidence: [sessionEvidence, { ...explicitBefore, model: undefined }, progressEvidence] }))
      .toEqual({ kind: "invalid" })
    expect(decodeNativeSelectionStamp({ ...explicit, evidence: [sessionEvidence, { ...explicitBefore, agent: "other" }, progressEvidence] }))
      .toEqual({ kind: "invalid" })
    expect(decodeNativeSelectionStamp({ ...explicit, evidence: [sessionEvidence, { ...explicitBefore, parentSessionID: "ses_other" }, progressEvidence] }))
      .toEqual({ kind: "invalid" })
    const namedBefore = { kind: "subagent.execute.before", callID: "call-valid", parentSessionID: "ses_parent", agent: "build" }
    const agentEvidence = { kind: "agent.get", agentID: "build", model: resolved }
    const named = { ...valid, requested: resolved, origin: "named-agent-model", evidence: [sessionEvidence, namedBefore, agentEvidence, progressEvidence] }
    expect(decodeNativeSelectionStamp(named)).toMatchObject({ kind: "ok", stamp: { id: "selection-valid" } })
    expect(decodeNativeSelectionStamp({ ...named, evidence: [sessionEvidence, namedBefore, progressEvidence] }))
      .toEqual({ kind: "invalid" })
    expect(decodeNativeSelectionStamp({ ...valid, requested: "antigravity/" })).toEqual({ kind: "invalid" })
    expect(decodeNativeSelectionStamp({ ...valid, resolved: "antigravity/gemini-4-hydrogen#xhigh#extra" }))
      .toEqual({ kind: "invalid" })
  })

  test("Antigravity native host routes: requires positive call-to-child correlation before assigning builtin origin", async () => {
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async (sessionID) => ({ id: sessionID, parentID: "ses_parent" }),
      agentGet: async () => ({ data: { model: hostModelRef("gemini-4-hydrogen", "xhigh") } }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-correlated",
    })
    const model = hostModelRef("gemini-4-hydrogen", "xhigh")
    observer.observeSubagentBefore({
      tool: "subagent",
      id: "call-explicit",
      sessionID: "ses_parent",
      input: { agent: "executor", description: "explicit", prompt: "marker", model: "antigravity/gemini-4-hydrogen#xhigh" },
    })
    observer.observeModelRequest(hostModelResolveEvent("ses_command", "executor", "primary", model))
    const command = await observer.selectionFor({ sessionID: "ses_command", agent: "executor", model })
    expect(command?.origin).toBe("unknown")

    observer.observeHostEvent(hostSubagentProgressEvent("ses_parent", "call-explicit", "ses_builtin"))
    observer.observeModelRequest(hostModelResolveEvent("ses_builtin", "executor", "primary", model))
    const builtin = await observer.selectionFor({ sessionID: "ses_builtin", agent: "executor", model })
    expect(builtin?.origin).toBe("explicit-model")
    expect(builtin?.evidence).toContainEqual({
      kind: "subagent.progress",
      callID: "call-explicit",
      parentSessionID: "ses_parent",
      childSessionID: "ses_builtin",
    })
  })

  test("Antigravity native host routes: preserves requested and resolved models when the host reroutes a request", async () => {
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async (sessionID) => ({ id: sessionID }),
      agentGet: async () => ({ data: {} }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-rerouted",
    })
    observer.observeModelRequest(hostModelResolveEvent("ses_reroute", "build", "primary", hostModelRef("gemini-3.8-flash", "high")))
    const stamp = await observer.selectionFor({
      sessionID: "ses_reroute",
      agent: "build",
      model: hostModelRef("gemini-4-hydrogen", "xhigh"),
    })
    expect(stamp).toMatchObject({
      requested: "antigravity/gemini-3.8-flash#high",
      resolved: "antigravity/gemini-4-hydrogen#xhigh",
    })
  })

  test("Antigravity native host routes: records five host paths without inventing command origin", async () => {
    for (const route of hostRouteCases) {
      const observer = createNativeSelectionObserver({
        harness: "antigravity",
        provider: "antigravity",
        sessionGet: async (sessionID) => ({
          id: sessionID,
          ...(route.parentID === undefined ? {} : { parentID: route.parentID }),
        }),
        agentGet: async () => ({ data: { model: route.requested } }),
        now: () => new Date("2026-11-26T00:00:00.000Z"),
        id: () => `selection-${route.path}`,
      })
      if (route.subagent !== undefined) {
        observer.observeSubagentBefore({
          tool: "subagent",
          id: `call-${route.path}`,
          sessionID: route.parentID,
          input: route.subagent,
        })
        observer.observeHostEvent(hostSubagentProgressEvent(route.parentID, `call-${route.path}`, route.sessionID))
      }
      observer.observeModelRequest(hostModelResolveEvent(route.sessionID, route.agent, route.kind, route.requested))
      const stamp = await observer.selectionFor({
        sessionID: route.sessionID,
        agent: route.agent,
        model: route.resolved,
      })
      if (stamp === undefined) throw new Error(`selection receipt missing for ${route.path}`)
      expect(stamp.requested).toBe("antigravity/gemini-4-hydrogen#xhigh")
      expect(stamp.resolved).toBe("antigravity/gemini-4-hydrogen#xhigh")
      expect(stamp.origin).toBe(route.productionOrigin)
      const options: Record<string, unknown> = {}
      stampNativeSelection(options, stamp)
      expect(decodeNativeSelectionStamp(options["nd-selection"])).toMatchObject({
        kind: "ok",
        stamp: { id: `selection-${route.path}`, origin: route.productionOrigin },
      })
    }
  })

  test("Antigravity native host routes: refuses a selection stamp scoped to another session before foreign effects", async () => {
    const receipts: NativeSelectionReceipt[] = []
    const log = logPath()
    const driver = makeDriver(memoryStore(), {
      log,
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
      onSelection: (receipt) => receipts.push(receipt),
    })
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async (sessionID) => ({ id: sessionID, parentID: PARENT }),
      agentGet: async () => ({ data: {} }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-wrong-session",
    })
    const model = hostModelRef("gemini-4-hydrogen", "xhigh")
    observer.observeModelRequest(hostModelResolveEvent("ses_other", "executor", "primary", model))
    const selection = await observer.selectionFor({ sessionID: "ses_other", agent: "executor", model })
    if (selection === undefined) throw new Error("selection receipt missing")
    const options = callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [userMsg("MH73 invalid stamp marker")])
    const nativeOptions = options.providerOptions?.["antigravity"]
    if (nativeOptions === undefined) throw new Error("native provider options missing")
    stampNativeSelection(nativeOptions, selection)

    const result = await driver.doStream(options)
    const parts = await collect(result.stream)
    const last = parts.at(-1)
    expect(last?.type).toBe("error")
    if (last?.type === "error" && last.error instanceof Error) expect(last.error.message).toContain("selection receipt")
    expect(sent(log, "session/new")).toHaveLength(0)
    expect(sent(log, "session/prompt")).toHaveLength(0)
    expect(receipts).toHaveLength(0)
  })

  test("Antigravity native host routes: refuses a selection receipt that disagrees with the model.request header", async () => {
    const receipts: NativeSelectionReceipt[] = []
    const log = logPath()
    const driver = makeDriver(memoryStore(), {
      log,
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
      onSelection: (receipt) => receipts.push(receipt),
    })
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async (sessionID) => ({ id: sessionID, parentID: PARENT }),
      agentGet: async () => ({ data: {} }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-model-mismatch",
    })
    const model = hostModelRef("gemini-4-hydrogen", "xhigh")
    observer.observeModelRequest(hostModelResolveEvent(CHILD, "executor", "primary", model))
    const selection = await observer.selectionFor({ sessionID: CHILD, agent: "executor", model })
    if (selection === undefined) throw new Error("selection receipt missing")
    const options = callOptions(childHeaders(CHILD, "primary", "gemini-3.8-flash#high"), [userMsg("MH73 model mismatch marker")])
    const nativeOptions = options.providerOptions?.["antigravity"]
    if (nativeOptions === undefined) throw new Error("native provider options missing")
    stampNativeSelection(nativeOptions, selection)

    const result = await driver.doStream(options)
    const parts = await collect(result.stream)
    expect(parts.at(-1)?.type).toBe("error")
    expect(sent(log, "session/new")).toHaveLength(0)
    expect(receipts).toHaveLength(0)
  })

  test("Antigravity native host routes: accepts a valid primary selection when a context-only host double omits the model header", async () => {
    const log = logPath()
    const driver = makeDriver(memoryStore(), { log, config: catalogFile(AGY_1_4_3_CATALOG) })
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async (sessionID) => ({ id: sessionID, parentID: PARENT }),
      agentGet: async () => ({ data: {} }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-context-only",
    })
    const selection = await observer.selectionFor({
      sessionID: CHILD,
      agent: "executor",
      model: { providerID: "antigravity", id: "nd-delegate" },
    })
    if (selection === undefined) throw new Error("selection receipt missing")
    const options = callOptions(childHeaders(CHILD, "primary"), [userMsg("context-only marker")])
    const nativeOptions = options.providerOptions?.["antigravity"]
    if (nativeOptions === undefined) throw new Error("native provider options missing")
    stampNativeSelection(nativeOptions, selection)
    const parts = await collect((await driver.doStream(options)).stream)
    expect(errorText(parts)).toBe("")
    expect(parts.at(-1)?.type).toBe("finish")
    expect(sent(log, "session/prompt")).toHaveLength(1)
  })

  test("Antigravity native host routes: emits one confirmed selection receipt and one foreign prompt for a replayed request", async () => {
    const receipts: NativeSelectionReceipt[] = []
    const log = logPath()
    const driver = makeDriver(memoryStore(), {
      log,
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING, FAKE_ACP_DELAY_MS: "250" },
      onSelection: (receipt) => receipts.push(receipt),
    })
    const observer = createNativeSelectionObserver({
      harness: "antigravity",
      provider: "antigravity",
      sessionGet: async (sessionID) => ({ id: sessionID, parentID: PARENT }),
      agentGet: async () => ({ data: { model: hostModelRef("gemini-4-hydrogen", "xhigh") } }),
      now: () => new Date("2026-11-26T00:00:00.000Z"),
      id: () => "selection-mh73-driver",
    })
    const model = hostModelRef("gemini-4-hydrogen", "xhigh")
    observer.observeModelRequest(hostModelResolveEvent(CHILD, "executor", "primary", model))
    const selection = await observer.selectionFor({ sessionID: CHILD, agent: "executor", model })
    if (selection === undefined) throw new Error("driver selection receipt missing")
    const options = callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [userMsg("MH73 receipt marker")])
    const nativeOptions = options.providerOptions?.["antigravity"]
    if (nativeOptions === undefined) throw new Error("native provider options missing")
    stampNativeSelection(nativeOptions, selection)

    const first = await driver.doStream(options)
    await until(() => driver.inFlightClaim(CHILD) === "executing", "MH-73 executing turn")
    const duplicate = await driver.doStream(options)
    const [firstParts, duplicateParts] = await Promise.all([collect(first.stream), collect(duplicate.stream)])
    expect(firstParts.at(-1)?.type).toBe("finish")
    expect(duplicateParts.at(-1)).toMatchObject({
      type: "finish",
      finishReason: { unified: "stop", raw: "duplicate" },
      providerMetadata: { "antigravity": { droppedRequest: "duplicate" } },
    })
    expect(sent(log, "session/prompt")).toHaveLength(1)
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      id: "selection-mh73-driver",
      requested: "antigravity/gemini-4-hydrogen#xhigh",
      resolved: "antigravity/gemini-4-hydrogen#xhigh",
      origin: "unknown",
      confirmed: {
        model: { requested: "gemini-4-hydrogen", resolvedEffort: "xhigh", applied: "gemini-4-hydrogen", appliedState: "confirmed" },
        effort: { requested: "xhigh", applied: "xhigh", appliedState: "confirmed" },
      },
    })
  })

  test("antigravity-1-4-3-hydrogen-xhigh-relearn-and-direct-policy", async () => {
    const storeA = memoryStore()
    const logA = logPath()
    const driverA = makeDriver(storeA, {
      log: logA,
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
    })
    const partsA = await collect(
      (await driverA.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [userMsg("hydrogen xhigh explicit")]))).stream,
    )
    expect(partsA.at(-1)?.type).toBe("finish")
    expect(sent(logA, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-hydrogen" }),
      expect.objectContaining({ configId: "thinking_level", value: "xhigh" }),
    ])
    expect(storeA.data.get(`bindings/${CHILD}`)).toMatchObject({
      creationApplied: {
        model: "gemini-4-hydrogen",
        thinking: "xhigh",
        receipts: {
          model: { requested: "gemini-4-hydrogen", resolvedEffort: "xhigh", applied: "gemini-4-hydrogen", appliedState: "confirmed" },
          thinking: { requested: "xhigh", applied: "xhigh", appliedState: "confirmed" },
        },
      },
    })

    const storeB = memoryStore()
    const logB = logPath()
    const driverB = makeDriver(storeB, {
      log: logB,
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
      creationPolicy: { model: "gemini-4-hydrogen#xhigh" },
    })
    const partsB = await collect(
      (await driverB.doStream(callOptions(childHeaders(CHILD2, "primary"), [userMsg("hydrogen xhigh configured slot")]))).stream,
    )
    expect(partsB.at(-1)?.type).toBe("finish")
    expect(sent(logB, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-hydrogen" }),
      expect.objectContaining({ configId: "thinking_level", value: "xhigh" }),
    ])
    expect(storeB.data.get(`bindings/${CHILD2}`)).toMatchObject({
      creationApplied: { model: "gemini-4-hydrogen", thinking: "xhigh" },
    })

    const storeC = memoryStore()
    const logC = logPath()
    const journalC: Record<string, unknown>[] = []
    const driverC = makeDriver(storeC, {
      log: logC,
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
      journal: (entry) => journalC.push(entry),
      creationPolicy: { model: "gemini-4-hydrogen#max" },
    })
    const partsC = await collect(
      (await driverC.doStream(callOptions(childHeaders("ses_agychild0000000000000003", "primary"), [userMsg("fallback when max unadvertised")]))).stream,
    )
    expect(partsC.some((part) => part.type === "error")).toBe(true)
    expect(journalC.some((entry) => entry.event === "slot-fallback")).toBe(false)
    expect(sent(logC, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-hydrogen" }),
    ])
    expect(sent(logC, "session/prompt")).toEqual([])
    expect(storeC.data.get("bindings/ses_agychild0000000000000003")).not.toHaveProperty("creationApplied")
  })

  test("MH-23-AGY-LOAD hydrogen#xhigh session/load revert auto-reasserts when advertised, pauses when rejected for restore relearn, and refuses when post-relearn omits xhigh", async () => {
    const store = memoryStore()
    const driverA = makeDriver(store, {
      log: logPath(),
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
    })
    const created = await collect(
      (await driverA.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [userMsg("start hydrogen")]))).stream,
    )
    expect(created.at(-1)?.type).toBe("finish")
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }
    await driverA.close()

    // ADR-A: when hydrogen + post-model xhigh are both advertised on the fresh
    // engine, cold session/load automatically reasserts model then relearns
    // thinking_level=xhigh before prompting — zero pause.
    const logB = logPath()
    const journalB: Record<string, unknown>[] = []
    const driverB = makeDriver(store, {
      log: logB,
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
      journal: (entry) => journalB.push(entry),
    })
    const continued = await collect(
      (await driverB.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [
          userMsg("start hydrogen"),
          { role: "assistant", content: [{ type: "text", text: "pong: start hydrogen" }] },
          userMsg("continue on same foreign session"),
        ]),
      )).stream,
    )
    expect(errorText(continued)).toBe("")
    expect(continued.at(-1)?.type).toBe("finish")
    expect(sent(logB, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-hydrogen" }),
      expect.objectContaining({ configId: "thinking_level", value: "xhigh" }),
    ])
    expect(journalB.filter((entry) => entry.event === "continuation-reassert")).toEqual([
      expect.objectContaining({ facet: "model", outcome: "confirmed" }),
      expect.objectContaining({ facet: "thinking", outcome: "confirmed" }),
    ])
    expect(sent(logB, "session/prompt")).toHaveLength(1)
    expect(sent(logB, "session/prompt")[0]).toMatchObject({ sessionId: bound.foreignSessionID })
    expect(await driverB.childInspection(CHILD)).toMatchObject({
      kind: "bound",
      paused: false,
      creationApplied: { model: "gemini-4-hydrogen", thinking: "xhigh" },
    })
    await driverB.close()

    // When the attach reassertion write fails transiently, the continuation pauses
    // for caller restore (which re-applies model + relearns thinking_level=xhigh).
    const logB2 = logPath()
    const journalB2: Record<string, unknown>[] = []
    const driverB2 = makeDriver(store, {
      log: logB2,
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING, FAKE_ACP_SET_FAIL_ONCE: "1" },
      journal: (entry) => journalB2.push(entry),
    })
    const pausedB2 = await collect(
      (await driverB2.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [
          userMsg("start hydrogen"),
          { role: "assistant", content: [{ type: "text", text: "pong: start hydrogen" }] },
          userMsg("continue on same foreign session"),
          { role: "assistant", content: [{ type: "text", text: "pong: continue on same foreign session" }] },
          userMsg("pause then restore"),
        ]),
      )).stream,
    )
    const noticeB2 = errorText(pausedB2)
    expect(noticeB2).toContain("paused")
    expect(sent(logB2, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-hydrogen" }),
    ])
    expect(sent(logB2, "session/prompt")).toEqual([])

    const restoredB2 = await collect(
      (await driverB2.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [
          userMsg("start hydrogen"),
          { role: "assistant", content: [{ type: "text", text: "pong: start hydrogen" }] },
          userMsg("continue on same foreign session"),
          { role: "assistant", content: [{ type: "text", text: "pong: continue on same foreign session" }] },
          userMsg(`<native-resume>${JSON.stringify({ pause: pauseNonceOf(noticeB2), choice: "restore" })}</native-resume>`),
        ]),
      )).stream,
    )
    expect(restoredB2.at(-1)?.type).toBe("finish")
    expect(sent(logB2, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-hydrogen" }),
      expect.objectContaining({ configId: "model", value: "gemini-4-hydrogen" }),
      expect.objectContaining({ configId: "thinking_level", value: "xhigh" }),
    ])
    expect(journalB2.filter((entry) => entry.event === "resume-write")).toEqual([
      expect.objectContaining({ facet: "model", requested: "gemini-4-hydrogen", outcome: "confirmed" }),
      expect.objectContaining({ facet: "thinking", requested: "xhigh", outcome: "confirmed" }),
    ])
    await driverB2.close()

    // When post-model relearn still omits xhigh (no FAKE_ACP_MODEL_THINKING),
    // ADR-A reasserts model once then refuses before any session/prompt, naming xhigh.
    const logC = logPath()
    const journalC: Record<string, unknown>[] = []
    const driverC = makeDriver(store, {
      log: logC,
      config: catalogFile(AGY_1_4_3_CATALOG),
      journal: (entry) => journalC.push(entry),
    })
    const refusedC = await collect(
      (await driverC.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [
          userMsg("start hydrogen"),
          { role: "assistant", content: [{ type: "text", text: "pong: start hydrogen" }] },
          userMsg("continue on same foreign session"),
          { role: "assistant", content: [{ type: "text", text: "pong: continue on same foreign session" }] },
          userMsg("continue without xhigh support"),
        ]),
      )).stream,
    )
    expect(errorText(refusedC)).toContain("xhigh")
    expect(errorText(refusedC)).toContain("not advertised")
    expect(sent(logC, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-hydrogen" }),
    ])
    expect(journalC.filter((entry) => entry.event === "continuation-reassert")).toEqual([
      expect.objectContaining({ facet: "model", outcome: "confirmed" }),
    ])
    expect(journalC.filter((entry) => entry.event === "continuation-drift")).toEqual([
      expect.objectContaining({ verdict: "refused", attach: "load" }),
    ])
    expect(sent(logC, "session/prompt")).toEqual([])
    await driverC.close()
  })

  test("MH-23 antigravity host compaction fence stays separate from foreign continuation", async () => {
    const store = memoryStore()
    const log = logPath()
    const driver = makeDriver(store, {
      log,
      config: catalogFile(AGY_1_4_3_CATALOG),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
    })
    const created = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [userMsg("turn one")]))).stream,
    )
    expect(created.at(-1)?.type).toBe("finish")
    const bound = store.data.get(`bindings/${CHILD}`) as { foreignSessionID: string }
    await driver.close()

    const log2 = logPath()
    const hydratedCatalog = AGY_1_4_3_CATALOG.map((opt) =>
      opt.id === "model"
        ? { ...opt, currentValue: "gemini-4-hydrogen" }
        : opt.id === "thinking_level"
          ? {
              ...opt,
              currentValue: "xhigh",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
                { value: "xhigh", name: "Extra" },
              ],
            }
          : opt,
    )
    const driver2 = makeDriver(store, {
      log: log2,
      config: catalogFile(hydratedCatalog),
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
    })
    const fenced = await collect(
      (await driver2.doStream(callOptions(childHeaders(CHILD, "compaction"), [userMsg("unfulfilled compaction")]))).stream,
    )
    expect(errorText(fenced)).toContain("compaction")
    expect(sent(log2, "initialize")).toEqual([])
    expect(sent(log2, "session/load")).toEqual([])
    expect(sent(log2, "session/prompt")).toEqual([])

    const continued = await collect(
      (await driver2.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-4-hydrogen#xhigh"), [
          userMsg("turn one"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn one" }] },
          userMsg("turn two after compaction"),
        ]),
      )).stream,
    )
    expect(continued.at(-1)?.type).toBe("finish")
    expect(sent(log2, "session/new")).toEqual([])
    expect(sent(log2, "session/prompt")).toMatchObject([{ sessionId: bound.foreignSessionID }])
    await driver2.close()
  })

  test("post-signout recovery re-stamps catalog-evidence authEpoch so provider projection stays fresh", async () => {
    const store = memoryStore()
    const cfg = catalogFile(AGY_1_4_3_CATALOG)
    const driverA = makeDriver(store, {
      log: logPath(),
      config: cfg,
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
    })
    const initial = await collect(
      (await driverA.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-3.8-flash#high"), [userMsg("seed epoch 0")]))).stream,
    )
    expect(initial.at(-1)?.type).toBe("finish")
    const rawInitial = store.data.get("catalog-evidence/antigravity") as {
      v: 1
      harness: string
      updates: Array<{ authEpoch?: number; acpBinary?: CatalogBinaryStamp; cwd?: string }>
    }
    expect(rawInitial.updates[0]?.authEpoch).toBe(0)
    // Stamp top-level scope (as doctor --depth session / publication does) so
    // recovery on the same binary + cwd must advance docAuthEpoch from 0 -> 2.
    store.data.set("catalog-evidence/antigravity", {
      ...rawInitial,
      acpBinary: rawInitial.updates[0]!.acpBinary!,
      authEpoch: 0,
      cwd: DIR,
    })
    await driverA.close()

    await recordAuthState(store, "antigravity", "signed-out", 1)

    const driverB = makeDriver(store, {
      log: logPath(),
      config: cfg,
      env: { FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING },
    })
    const recovered = await collect(
      (await driverB.doStream(callOptions(childHeaders(CHILD2, "primary", "gemini-4-hydrogen#xhigh"), [userMsg("recover epoch 2")]))).stream,
    )
    expect(recovered.at(-1)?.type).toBe("finish")
    expect(store.data.get("auth-state/antigravity")).toMatchObject({ state: "signed-in", authEpoch: 2 })
    const evidence = parseCatalogEvidence(store.data.get("catalog-evidence/antigravity"))
    expect(evidence?.authEpoch).toBe(2)
    expect(
      evaluateCatalogEvidenceScope(evidence, {
        kind: "workspace-observation",
        harness: "antigravity",
        acpBinary: evidence!.acpBinary!,
        authEpoch: 2,
        cwd: DIR,
      }).status,
    ).toBe("fresh")
    await driverB.close()
  })

  test("wrapped cross-account load AcpError flags pendingAuthRecycle and recovers on next turn", async () => {
    const store = memoryStore()
    const cfg = catalogFile()
    const driver1 = makeDriver(store, { log: logPath(), config: cfg })
    const turn1 = await collect(
      (await driver1.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("initial bind")]))).stream,
    )
    expect(turn1.at(-1)?.type).toBe("finish")
    await driver1.close()

    const log2 = logPath()
    const baseSpawn = fakeEngineSpawn({
      dialect: "antigravity",
      env: { FAKE_ACP_LOG: log2, FAKE_ACP_CONFIG: cfg },
    })
    let spawns = 0
    let closes = 0
    const driver2 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      spawnEngine: async (spawnOpts) => {
        spawns += 1
        const spawnIndex = spawns
        const engine = await baseSpawn(spawnOpts)
        return {
          get alive() { return engine.alive },
          get initialized() { return engine.initialized },
          get clientCapabilities() { return engine.clientCapabilities },
          acpBinaryProvenance: engine.acpBinaryProvenance,
          newSession: (cwd, mcpServers, meta) => engine.newSession(cwd, mcpServers, meta),
          loadSession: async (sessionId, cwd, mcpServers, meta) => {
            if (spawnIndex === 1) {
              // Real wire AcpError on session/load is wrapped by ensureAttached into
              // a cross-account Error with `cause: AcpError`, exercising the unwrap path.
              throw new AcpError(-32000, "unauthorized access", undefined, "session/load", antigravityDialect)
            }
            return engine.loadSession(sessionId, cwd, mcpServers, meta)
          },
          prompt: (sessionId, content, signal) => engine.prompt(sessionId, content, signal),
          cancel: (sessionId) => engine.cancel(sessionId),
          setMode: (sessionId, modeId) => engine.setMode(sessionId, modeId),
          setConfigOption: (sessionId, id, value) => engine.setConfigOption(sessionId, id, value),
          close: async () => {
            closes += 1
            await engine.close()
          },
        }
      },
    })
    drivers.push(driver2)

    const failed = await collect(
      (await driver2.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("initial bind"),
          { role: "assistant", content: [{ type: "text", text: "pong: initial bind" }] },
          userMsg("cross-account resume"),
        ]),
      )).stream,
    )
    expect(errorText(failed)).toMatch(/cross-account|re-authenticate|sign in/i)
    expect(store.data.get("auth-state/antigravity")).toMatchObject({ state: "signed-out", authEpoch: 1 })
    expect(spawns).toBe(1)

    const recovered = await collect(
      (await driver2.doStream(callOptions(childHeaders(CHILD2, "primary", "gemini-3.8-flash"), [userMsg("new turn after switch")]))).stream,
    )
    expect(recovered.at(-1)?.type).toBe("finish")
    expect(spawns).toBe(2)
    expect(closes).toBe(1)
    expect(store.data.get("auth-state/antigravity")).toMatchObject({ state: "signed-in", authEpoch: 2 })

    const steady = await collect(
      (await driver2.doStream(
        callOptions(childHeaders(CHILD2, "primary", "gemini-3.8-flash"), [
          userMsg("new turn after switch"),
          { role: "assistant", content: [{ type: "text", text: "pong: new turn after switch" }] },
          userMsg("follow-up steady"),
        ]),
      )).stream,
    )
    expect(steady.at(-1)?.type).toBe("finish")
    expect(spawns).toBe(2)
  })
})

describe("Antigravity cold attach and pre-action coverage", () => {
  const PINNED_PAR_SHA256 = "1251927db3e21f3d693fd042d6890d82f65eb00587e97f1f3d8f0d798e7f0954"

  test("prepared fake launch advertises no fs/terminal coverage, even with a claim stamped for the managed PAR", () => {
    const row = antigravityPlatform("darwin", "arm64")
    if (row?.members === undefined) throw new Error("expected the darwin-arm64 managed PAR row")
    const parMember = row.members.find((member) => member.name === "agy_acp_server.par")
    expect(parMember?.sha256).toBe(PINNED_PAR_SHA256)
    const parPath = join(antigravityManagedRoot(process.env, "darwin", undefined, "arm64"), "agy_acp_server.par")
    const events = {
      onPermission: async () => ({ outcome: "cancelled" }),
      onReadTextFile: async () => { throw new Error("unexpected read during launch preparation") },
      onWriteTextFile: async () => { throw new Error("unexpected write during launch preparation") },
    }
    const prepare = prepareProfileEngine(antigravityProfile, FAKE_BIN, process.env)

    const unevidenced = prepare({ cwd: tempDir(), events, hostPermissionAssertAvailable: true })
    expect(unevidenced.acpBinaryProvenance.path).toBe(realpathSync(FAKE_BIN))
    expect(unevidenced.acpBinaryProvenance.version).toBeNull()
    expect(unevidenced.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false } })
    expect(unevidenced.foreignCoverage.channels).toEqual([])
    expect(unevidenced.foreignCoverage.notes.join(" ")).toContain("fs:false terminal:false")

    const claimed: EngineFsTakeoverEvidence = {
      harness: "antigravity",
      acpBinary: {
        path: parPath,
        version: "1.4.3",
        identity: { path: parPath, realpath: parPath, sha256: PINNED_PAR_SHA256, dependencies: [] },
      },
      readTextFile: true,
      writeTextFile: true,
      evidence: "claimed client fs takeover for the exact selected PAR",
    }
    const forged = prepare({ cwd: tempDir(), events, hostPermissionAssertAvailable: true, fsTakeoverEvidence: claimed })
    expect(forged.acpBinaryProvenance.version).toBeNull()
    expect(forged.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false } })
    expect(forged.foreignCoverage.channels).toEqual([])
    expect(forged.foreignCoverage.notes.join(" ")).toContain("fs:false terminal:false")
  })

  test("a restricted read role refuses before any ACP initialize or session traffic on the unqualified artifact", async () => {
    const log = logPath()
    const store = memoryStore()
    const env = {
      ...process.env,
      FAKE_ACP_LOG: log,
      FAKE_ACP_DIALECT: "antigravity",
      FAKE_ACP_INITIAL_MODE: antigravityProfile.delegatedMode,
    }
    const spawn = spawnProfileEngine(antigravityProfile, FAKE_BIN, env)
    let spawnAttempts = 0
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      spawnEngine: (input) => {
        spawnAttempts += 1
        return spawn(input)
      },
      prepareEngine: prepareProfileEngine(antigravityProfile, FAKE_BIN, env),
      assertPermission: async () => { throw new Error("unexpected permission assertion before admission") },
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "explore",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*", effect: "ask" },
        ],
      }),
    })
    drivers.push(driver)

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("restricted read attempt")]))).stream,
    )
    expect(errorText(parts)).toContain('role "explore"')
    expect(errorText(parts)).toContain("restricted action classes [read]")
    expect(errorText(parts)).toContain("fs:false")
    expect(spawnAttempts).toBe(0)
    expect(readLog(log)).toEqual([])
    expect(store.data.has(`bindings/${CHILD}`)).toBe(false)
  })

  test("a fresh fake process loads and prompts the bound session without re-sending the acknowledged turn", async () => {
    const store = memoryStore()
    const config = catalogFile()
    const preparedDriver = (log: string) => {
      const env = {
        ...process.env,
        FAKE_ACP_LOG: log,
        FAKE_ACP_CONFIG: config,
        FAKE_ACP_DIALECT: "antigravity",
        FAKE_ACP_INITIAL_MODE: antigravityProfile.delegatedMode,
      }
      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(),
        profile: antigravityProfile,
        cwd: DIR,
        storage: store,
        spawnEngine: spawnProfileEngine(antigravityProfile, FAKE_BIN, env),
        prepareEngine: prepareProfileEngine(antigravityProfile, FAKE_BIN, env),
        assertPermission: async () => { throw new Error("text-only fixture requested permission") },
      })
      drivers.push(driver)
      return driver
    }
    const driverA = preparedDriver(logPath())
    const first = await collect(
      (await driverA.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("first task")]))).stream,
    )
    expect(first.at(-1)?.type).toBe("finish")
    const read = readSessionBindingDocument(await store.get(`bindings/${CHILD}`))
    if (read.kind !== "ok") throw new Error(`expected stored binding, got ${read.kind}`)
    const bound = read.binding
    expect(bound).toMatchObject({ phase: "acknowledged", turn: 1, foreignAck: { turn: 1 } })
    await driverA.close()

    const logB = logPath()
    const driverB = preparedDriver(logB)
    const continued = await collect(
      (
        await driverB.doStream(
          callOptions(childHeaders(CHILD, "primary"), [
            userMsg("first task"),
            { role: "assistant", content: [{ type: "text", text: "pong: first task" }] },
            userMsg("continue after restart"),
          ]),
        )
      ).stream,
    )
    expect(continued.at(-1)?.type).toBe("finish")

    expect(sent(logB, "initialize")).toHaveLength(1)
    expect(sent(logB, "session/load").map((params) => params.sessionId)).toEqual([bound.foreignSessionID])
    expect(sent(logB, "session/new")).toEqual([])
    expect(sentIndex(logB, "session/load")).toBeLessThan(sentIndex(logB, "session/prompt"))
    const prompts = sent(logB, "session/prompt")
    expect(prompts.map((params) => params.sessionId)).toEqual([bound.foreignSessionID])
    const delivered = JSON.stringify(prompts[0])
    expect(delivered).toContain("continue after restart")
    expect(delivered).not.toContain("first task")
    expect(await store.get(`bindings/${CHILD}`)).toMatchObject({
      foreignSessionID: bound.foreignSessionID,
      phase: "acknowledged",
      turn: 2,
      foreignAck: { turn: 2 },
    })
  })

  test("agy acp 1.5.22 thought_level and vendorCatalog enforce per-model effort admission and effort-less orchestrator switching", async () => {
    const wireEnv = {
      FAKE_ACP_VENDOR_MODELS: JSON.stringify(agy1522VendorModels("gemini-4-neon-high")),
      FAKE_ACP_MODEL_THINKING: agy1522ModelThinkingJson(),
    }

    // (1) Startup on gemini-4-neon -> gemini-4-carbon#xhigh refuses BEFORE any model/effort/prompt write.
    const logRefuseCarbon = logPath()
    const driverRefuseCarbon = makeDriver(memoryStore(), {
      log: logRefuseCarbon,
      config: catalogFile(agy1522ConfigOptions("gemini-4-neon", true)),
      env: wireEnv,
    })
    const refuseCarbon = await collect(
      (await driverRefuseCarbon.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-4-carbon#xhigh"), [userMsg("carbon xhigh")]))).stream,
    )
    expect(errorText(refuseCarbon)).toContain("unadvertised-effort")
    expect(sentStrict(logRefuseCarbon, "session/new")).toHaveLength(1)
    expect(sentStrict(logRefuseCarbon, "session/set_config_option")).toEqual([])
    expect(sentStrict(logRefuseCarbon, "session/prompt")).toEqual([])

    // (2) Startup on gemini-4-neon -> gemini-pro-orchestrator-neon#high refuses BEFORE any write.
    const logRefuseOrch = logPath()
    const driverRefuseOrch = makeDriver(memoryStore(), {
      log: logRefuseOrch,
      config: catalogFile(agy1522ConfigOptions("gemini-4-neon", true)),
      env: wireEnv,
    })
    const refuseOrch = await collect(
      (await driverRefuseOrch.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-pro-orchestrator-neon#high"), [userMsg("orch high")]))).stream,
    )
    expect(errorText(refuseOrch)).toContain("unadvertised-effort")
    expect(sentStrict(logRefuseOrch, "session/new")).toHaveLength(1)
    expect(sentStrict(logRefuseOrch, "session/set_config_option")).toEqual([])
    expect(sentStrict(logRefuseOrch, "session/prompt")).toEqual([])

    // (2b) Bare-only vendorCatalog (zero -<effort> SKUs) refuses orchestrator#high with ZERO writes.
    const bareOnlyLog = logPath()
    const bareOnlyConfig = [
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [{ value: "default", name: "Default" }],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-pro-orchestrator",
        options: [
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator Neon" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator" },
        ],
      },
    ]
    const bareOnlyDriver = makeDriver(memoryStore(), {
      log: bareOnlyLog,
      config: catalogFile(bareOnlyConfig),
      env: {
        FAKE_ACP_VENDOR_MODELS: JSON.stringify({
          currentModelId: "gemini-pro-orchestrator",
          availableModels: [
            { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator Neon" },
            { modelId: "gemini-pro-orchestrator", name: "Orchestrator" },
          ],
        }),
      },
    })
    const bareOnlyRefuse = await collect(
      (await bareOnlyDriver.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-pro-orchestrator-neon#high"), [userMsg("bare only high")]))).stream,
    )
    expect(errorText(bareOnlyRefuse)).toContain("unadvertised-effort")
    expect(sentStrict(bareOnlyLog, "session/new")).toHaveLength(1)
    expect(sentStrict(bareOnlyLog, "session/set_config_option")).toEqual([])
    expect(sentStrict(bareOnlyLog, "session/prompt")).toEqual([])

    // (3) Startup on gemini-4-neon -> bare gemini-pro-orchestrator-neon writes ONLY model and zero thought_level.
    const logBareOrch = logPath()
    const driverBareOrch = makeDriver(memoryStore(), {
      log: logBareOrch,
      config: catalogFile(agy1522ConfigOptions("gemini-4-neon", true)),
      env: wireEnv,
    })
    const bareOrch = await collect(
      (await driverBareOrch.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-pro-orchestrator-neon"), [userMsg("orch bare")]))).stream,
    )
    expect(errorText(bareOrch)).toBe("")
    expect(bareOrch.at(-1)?.type).toBe("finish")
    expect(sentStrict(logBareOrch, "session/new")).toHaveLength(1)
    expect(sentStrict(logBareOrch, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-pro-orchestrator-neon" }),
    ])

    // (4) Startup on effort-less gemini-pro-orchestrator-neon (no thought_level!) -> gemini-4-neon#xhigh
    // writes model, relearns thought_level, and writes xhigh; requesting orchestrator#high refuses.
    const logOrchToNeon = logPath()
    const driverOrchToNeon = makeDriver(memoryStore(), {
      log: logOrchToNeon,
      config: catalogFile(agy1522ConfigOptions("gemini-pro-orchestrator-neon", false)),
      env: wireEnv,
    })
    const orchRefuseSelf = await collect(
      (await driverOrchToNeon.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-pro-orchestrator-neon#high"), [userMsg("orch self high")]))).stream,
    )
    expect(errorText(orchRefuseSelf)).toContain("unadvertised-effort")
    expect(sentStrict(logOrchToNeon, "session/new")).toHaveLength(1)
    expect(sentStrict(logOrchToNeon, "session/set_config_option")).toEqual([])
    expect(sentStrict(logOrchToNeon, "session/prompt")).toEqual([])

    const orchToNeon = await collect(
      (await driverOrchToNeon.doStream(callOptions(childHeaders(CHILD2, "primary", "gemini-4-neon#xhigh"), [userMsg("orch to neon xhigh")]))).stream,
    )
    expect(errorText(orchToNeon)).toBe("")
    expect(orchToNeon.at(-1)?.type).toBe("finish")
    expect(sentStrict(logOrchToNeon, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-neon" }),
      expect.objectContaining({ configId: "thought_level", value: "xhigh" }),
    ])

    // (5) Bound in-place switch: Turn 1 on gemini-4-neon#xhigh (freezes thinking="xhigh"),
    // Turn 2 bare switch to effort-less gemini-pro-orchestrator-neon writes ONLY model (does NOT carry over frozen xhigh!).
    const switchStore = memoryStore()
    const switchLog = logPath()
    const switchDriver = makeDriver(switchStore, {
      log: switchLog,
      config: catalogFile(agy1522ConfigOptions("gemini-4-neon", true)),
      env: wireEnv,
    })
    const turn1 = await collect(
      (await switchDriver.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-4-neon#xhigh"), [userMsg("turn 1 neon")]))).stream,
    )
    expect(errorText(turn1)).toBe("")
    expect(turn1.at(-1)?.type).toBe("finish")
    const savedSwitchTurn1 = readSessionBindingDocument(switchStore.data.get(`bindings/${CHILD}`))
    if (savedSwitchTurn1.kind !== "ok") throw new Error("expected ok binding after turn 1")
    const foreignId = savedSwitchTurn1.binding.foreignSessionID

    const turn2 = await collect(
      (await switchDriver.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-pro-orchestrator-neon"), [
          userMsg("turn 1 neon"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 neon" }] },
          userMsg("turn 2 orchestrator"),
        ]),
      )).stream,
    )
    expect(errorText(turn2)).toBe("")
    expect(turn2.at(-1)?.type).toBe("finish")
    expect(sentStrict(switchLog, "session/new")).toHaveLength(1)
    expect(sentStrict(switchLog, "session/set_config_option")).toEqual([
      { sessionId: foreignId, configId: "thought_level", value: "xhigh" },
      { sessionId: foreignId, configId: "model", value: "gemini-pro-orchestrator-neon" },
    ])
  })

  test("resolveSwitchVerdict handles effort-less orchestrators, per-model vendorCatalog, deferred 1.4.3 relearn, and drops unsupported frozen thinking on bare model switch", async () => {
    const agy1522Choices = [...AGY_1_5_22_MODEL_IDS]
    const agy1522VendorCatalog = AGY_1_5_22_VENDOR_CATALOG
    const support = createSwitchSupport({
      profile: antigravityProfile,
      cwd: DIR,
      evidenceKey: "catalog-evidence/antigravity",
      storage: { get: async () => undefined },
      journal: () => {},
      live: () => ({ running: true, boundAuthEpoch: 1, knownAuthEpoch: 1 }),
      sessionCatalogs: new Map(),
      writeEvidenceRow: () => {},
      evidenceQueue: async () => {},
    })
    const makeCatalog = (currentModel: string, thinkingValues: readonly string[] | undefined, currentThinking?: string, includeVendor = true) => ({
      rawConfigOptions: [],
      otherOptions: new Map(),
      model: {
        optionId: "model",
        currentValue: currentModel,
        values: agy1522Choices,
        options: agy1522Choices.map((value) => ({ value, name: value })),
      },
      ...(thinkingValues === undefined
        ? {}
        : {
            thinking: {
              optionId: "thought_level",
              ...(currentThinking === undefined ? {} : { currentValue: currentThinking }),
              values: thinkingValues,
              options: thinkingValues.map((value) => ({ value, name: value })),
            },
          }),
      ...(includeVendor ? { vendorCatalog: agy1522VendorCatalog } : {}),
    })

    // Bare switch from effort-bearing neon (frozen xhigh, live drifted high) to effort-less orchestrator
    // MUST NOT carry frozen thinking "xhigh" onto orchestrator (resolvedEffort must be undefined).
    const bareToOrchestrator = await support.resolveSwitchVerdict({
      bound: {
        harness: "antigravity",
        childSessionID: CHILD,
        foreignSessionID: "fs_agy_1",
        creationCatalog: { source: "session/new", model: "gemini-4-neon", thinking: "high" },
        creationApplied: { model: "gemini-4-neon", thinking: "xhigh" },
      },
      wireModel: "gemini-pro-orchestrator-neon",
      observed: makeCatalog("gemini-4-neon", ["low", "medium", "high", "xhigh"], "high"),
    })
    expect(bareToOrchestrator).toMatchObject({
      kind: "in-place",
      resolvedModel: "gemini-pro-orchestrator-neon",
    })
    expect(bareToOrchestrator.kind === "in-place" ? bareToOrchestrator.resolvedEffort : "unexpected").toBeUndefined()

    // Bare switch from neon (frozen xhigh, live high) to carbon (supports only low/medium/high) drops unsupported xhigh.
    const bareToCarbon = await support.resolveSwitchVerdict({
      bound: {
        harness: "antigravity",
        childSessionID: CHILD,
        foreignSessionID: "fs_agy_1",
        creationCatalog: { source: "session/new", model: "gemini-4-neon", thinking: "high" },
        creationApplied: { model: "gemini-4-neon", thinking: "xhigh" },
      },
      wireModel: "gemini-4-carbon",
      observed: makeCatalog("gemini-4-neon", ["low", "medium", "high", "xhigh"], "high"),
    })
    expect(bareToCarbon).toMatchObject({ kind: "in-place", resolvedModel: "gemini-4-carbon" })
    expect(bareToCarbon.kind === "in-place" ? bareToCarbon.resolvedEffort : "unexpected").toBeUndefined()

    // Explicit switch from effort-less orchestrator (thinking undefined) to neon#xhigh succeeds via vendorCatalog.
    const orchToNeonXhigh = await support.resolveSwitchVerdict({
      bound: {
        harness: "antigravity",
        childSessionID: CHILD,
        foreignSessionID: "fs_agy_2",
        creationCatalog: { source: "session/new", model: "gemini-pro-orchestrator-neon" },
        creationApplied: { model: "gemini-pro-orchestrator-neon" },
      },
      wireModel: "gemini-4-neon#xhigh",
      observed: makeCatalog("gemini-pro-orchestrator-neon", undefined),
    })
    expect(orchToNeonXhigh).toMatchObject({
      kind: "in-place",
      resolvedModel: "gemini-4-neon",
      resolvedEffort: "xhigh",
    })

    // Refuses carbon#xhigh and orchestrator#high via vendorCatalog.
    expect(
      await support.resolveSwitchVerdict({
        bound: {
          harness: "antigravity",
          childSessionID: CHILD,
          foreignSessionID: "fs_agy_1",
          creationCatalog: { source: "session/new", model: "gemini-4-neon", thinking: "high" },
          creationApplied: { model: "gemini-4-neon", thinking: "high" },
        },
        wireModel: "gemini-4-carbon#xhigh",
        observed: makeCatalog("gemini-4-neon", ["low", "medium", "high", "xhigh"], "high"),
      }),
    ).toEqual({ kind: "refused", reason: "unadvertised-effort", requestedEffort: "xhigh" })

    expect(
      await support.resolveSwitchVerdict({
        bound: {
          harness: "antigravity",
          childSessionID: CHILD,
          foreignSessionID: "fs_agy_1",
          creationCatalog: { source: "session/new", model: "gemini-4-neon", thinking: "high" },
          creationApplied: { model: "gemini-4-neon", thinking: "high" },
        },
        wireModel: "gemini-pro-orchestrator-neon#high",
        observed: makeCatalog("gemini-4-neon", ["low", "medium", "high", "xhigh"], "high"),
      }),
    ).toEqual({ kind: "refused", reason: "unadvertised-effort", requestedEffort: "high" })

    // Without vendorCatalog (e.g. agy_acp_server.par 1.4.3), switching from carbon to hydrogen#xhigh defers to post-model relearn.
    const deferred143 = await support.resolveSwitchVerdict({
      bound: {
        harness: "antigravity",
        childSessionID: CHILD,
        foreignSessionID: "fs_agy_143",
        creationCatalog: { source: "session/new", model: "gemini-4-carbon", thinking: "high" },
        creationApplied: { model: "gemini-4-carbon", thinking: "high" },
      },
      wireModel: "gemini-4-hydrogen#xhigh",
      observed: makeCatalog("gemini-4-carbon", ["low", "medium", "high"], "high", false),
    })
    expect(deferred143).toMatchObject({
      kind: "in-place",
      resolvedModel: "gemini-4-hydrogen",
      resolvedEffort: "xhigh",
    })
  })

  test("bare model switch rechecks frozen effort when server resets thought_level on target model", async () => {
    const store = memoryStore()
    const log = logPath()
    const wireEnv = {
      FAKE_ACP_VENDOR_MODELS: JSON.stringify(agy1522VendorModels("gemini-4-neon-medium")),
      FAKE_ACP_MODEL_THINKING: agy1522ModelThinkingJson(),
    }
    const driver = makeDriver(store, {
      log,
      // Start neon at medium so explicit gemini-4-neon#high writes and freezes creationApplied.thinking = "high".
      config: catalogFile(agy1522ConfigOptions("gemini-4-neon", true, "medium")),
      env: wireEnv,
    })
    const turn1 = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-4-neon#high"), [userMsg("turn 1 neon high")]))).stream,
    )
    expect(errorText(turn1)).toBe("")
    expect(turn1.at(-1)?.type).toBe("finish")
    const savedRecheckTurn1 = readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))
    if (savedRecheckTurn1.kind !== "ok") throw new Error("expected ok binding after turn 1")
    const foreignId = savedRecheckTurn1.binding.foreignSessionID

    // Turn 2: bare gemini-4-carbon — server resets Carbon's thought_level to "medium" on model write,
    // so Steward MUST recheck after relearn and write thought_level="high".
    const turn2 = await collect(
      (await driver.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-4-carbon"), [
          userMsg("turn 1 neon high"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 neon high" }] },
          userMsg("turn 2 carbon bare"),
        ]),
      )).stream,
    )
    expect(errorText(turn2)).toBe("")
    expect(turn2.at(-1)?.type).toBe("finish")
    expect(sentStrict(log, "session/new")).toHaveLength(1)
    expect(sentStrict(log, "session/set_config_option")).toEqual([
      { sessionId: foreignId, configId: "thought_level", value: "high" },
      { sessionId: foreignId, configId: "model", value: "gemini-4-carbon" },
      { sessionId: foreignId, configId: "thought_level", value: "high" },
    ])

    // Turn 3 continues cleanly on gemini-4-carbon with zero drift pause.
    const turn3 = await collect(
      (await driver.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-4-carbon"), [
          userMsg("turn 1 neon high"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 neon high" }] },
          userMsg("turn 2 carbon bare"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 2 carbon bare" }] },
          userMsg("turn 3 carbon continue"),
        ]),
      )).stream,
    )
    expect(errorText(turn3)).toBe("")
    expect(turn3.at(-1)?.type).toBe("finish")
  })

  test("in-place effort switch whose target model already defaults to the requested effort persists currentApplied.thinking without drift on Turn 3", async () => {
    const store = memoryStore()
    const log = logPath()
    // Carbon defaults thought_level to "high" on model switch (so writing "high" is skipped on the wire!).
    const wireEnv = {
      FAKE_ACP_VENDOR_MODELS: JSON.stringify(agy1522VendorModels("gemini-4-neon-high")),
      FAKE_ACP_MODEL_THINKING: agy1522ModelThinkingJson({
        "gemini-4-carbon": {
          optionId: "thought_level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      }),
    }
    const driver = makeDriver(store, {
      log,
      config: catalogFile(agy1522ConfigOptions("gemini-4-neon", true, "high")),
      env: wireEnv,
    })

    // Turn 1 freezes creationApplied.thinking = "xhigh".
    const turn1 = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-4-neon#xhigh"), [userMsg("t1 neon xhigh")]))).stream,
    )
    expect(errorText(turn1)).toBe("")
    const savedRecheckTurn1 = readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))
    if (savedRecheckTurn1.kind !== "ok") throw new Error("expected ok binding after turn 1")
    const foreignId = savedRecheckTurn1.binding.foreignSessionID

    // Turn 2 switches to gemini-4-carbon#high: model writes carbon, Carbon defaults thought_level to "high" (RPC skipped!).
    const turn2 = await collect(
      (await driver.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-4-carbon#high"), [
          userMsg("t1 neon xhigh"),
          { role: "assistant", content: [{ type: "text", text: "pong: t1 neon xhigh" }] },
          userMsg("t2 carbon high"),
        ]),
      )).stream,
    )
    expect(errorText(turn2)).toBe("")
    expect(turn2.at(-1)?.type).toBe("finish")
    expect(sentStrict(log, "session/set_config_option")).toEqual([
      { sessionId: foreignId, configId: "thought_level", value: "xhigh" },
      { sessionId: foreignId, configId: "model", value: "gemini-4-carbon" },
    ])
    expect(readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))).toMatchObject({
      kind: "ok",
      binding: {
        currentApplied: {
          model: "gemini-4-carbon",
          thinking: "high",
        },
      },
    })

    // Turn 3 continues cleanly without merging stale creationApplied.thinking="xhigh" and pausing with drift!
    const turn3 = await collect(
      (await driver.doStream(
        callOptions(childHeaders(CHILD, "primary", "gemini-4-carbon#high"), [
          userMsg("t1 neon xhigh"),
          { role: "assistant", content: [{ type: "text", text: "pong: t1 neon xhigh" }] },
          userMsg("t2 carbon high"),
          { role: "assistant", content: [{ type: "text", text: "pong: t2 carbon high" }] },
          userMsg("t3 carbon continue"),
        ]),
      )).stream,
    )
    expect(errorText(turn3)).toBe("")
    expect(turn3.at(-1)?.type).toBe("finish")
  })

  test("cold effort rotation succeeds after session/load when stored binding lacks cached thinking choices and evidence", async () => {
    const store = memoryStore()
    const log1 = logPath()
    const config = catalogFile(agy1522ConfigOptions("gemini-4-neon", true, "high"))
    const wireEnv = {
      FAKE_ACP_VENDOR_MODELS: JSON.stringify(agy1522VendorModels("gemini-4-neon-high")),
      FAKE_ACP_MODEL_THINKING: agy1522ModelThinkingJson(),
    }
    const driver1 = makeDriver(store, { log: log1, config, env: wireEnv })
    const turn1 = await collect(
      (await driver1.doStream(callOptions(childHeaders(CHILD, "primary", "gemini-4-neon#high"), [userMsg("t1 cold seed")]))).stream,
    )
    expect(errorText(turn1)).toBe("")
    await driver1.close()

    // Simulate an older binding / evicted cache: strip creationCatalog.choices.thinking and catalog-evidence.
    const saved = asJsonObject(store.data.get(`bindings/${CHILD}`))
    const creationCatalog = asJsonObject(saved?.["creationCatalog"])
    const choices = asJsonObject(creationCatalog?.["choices"])
    if (saved === undefined || creationCatalog === undefined || choices === undefined) {
      throw new Error("expected persisted binding with creationCatalog.choices")
    }
    const strippedBinding = {
      ...saved,
      creationCatalog: {
        ...creationCatalog,
        choices: { model: choices["model"] },
      },
    }
    const savedBeforeCold = readSessionBindingDocument(saved)
    if (savedBeforeCold.kind !== "ok") throw new Error("expected ok binding before cold restart")
    const foreignId = savedBeforeCold.binding.foreignSessionID
    store.data.set(`bindings/${CHILD}`, strippedBinding)
    store.data.delete("catalog-evidence/antigravity")

    // BUG-4: Cold restart switching #high -> #medium rotates directly to a fresh trajectory
    // (zero session/load on the prior session) and applies target model + thought_level="medium" on session/new.
    const log2 = logPath()
    const driver2 = makeDriver(store, { log: log2, config, env: wireEnv })
    const turn2 = await collect(
      (await driver2.doStream(
        callOptionsWithHistory(childHeaders(CHILD, "primary", "gemini-4-neon#medium"), [
          userMsg("t1 cold seed"),
          { role: "assistant", content: [{ type: "text", text: "pong: t1 cold seed" }] },
          userMsg("t2 cold medium"),
        ]),
      )).stream,
    )
    expect(errorText(turn2)).toBe("")
    expect(turn2.at(-1)?.type).toBe("finish")
    expect(sentStrict(log2, "session/load")).toEqual([])
    const new2 = sentStrict(log2, "session/new")
    expect(new2).toHaveLength(1)
    expect(sentStrict(log2, "session/set_config_option")).toEqual(
      expect.arrayContaining([
        { sessionId: expect.any(String), configId: "thought_level", value: "medium" },
      ]),
    )
    expect(store.data.has(`switched-out/${CHILD}/antigravity/${foreignId}`)).toBe(true)
    await driver2.close()

    // Negative control: cold restart requesting unsupported effort (#bogus) rotates fresh to session/new
    // and refuses with zero config writes and zero prompt (never loading the prior foreign session).
    store.data.set(`bindings/${CHILD}`, strippedBinding)
    store.data.delete("catalog-evidence/antigravity")
    const log3 = logPath()
    const driver3 = makeDriver(store, { log: log3, config, env: wireEnv })
    const turn3 = await collect(
      (await driver3.doStream(
        callOptionsWithHistory(childHeaders(CHILD, "primary", "gemini-4-neon#bogus"), [
          userMsg("t1 cold seed"),
          { role: "assistant", content: [{ type: "text", text: "pong: t1 cold seed" }] },
          userMsg("t3 cold bogus"),
        ]),
      )).stream,
    )
    expect(errorText(turn3)).toContain("unknown-effort")
    expect(sentStrict(log3, "session/load")).toEqual([])
    expect(sentStrict(log3, "session/set_config_option")).toEqual([])
    expect(sentStrict(log3, "session/prompt")).toEqual([])
  })

  test("pinned managed agy_acp_server.par continuation still resolves and spawns pinned PAR after agy is installed on PATH, and fails closed if tampered", async () => {
    const binDir = tempDir()
    const parDir = tempDir()
    const parBin = join(parDir, "agy_acp_server.par")
    const companion = join(parDir, "localharness_external")
    const agyBin = join(binDir, "agy")
    const parLog = logPath()
    const agyLog = logPath()
    const config = catalogFile(AGY_1_4_0_CATALOG)

    // Write real executable fake-acp wrappers: PAR logs to parLog, agy CLI logs to agyLog.
    const writeFakeBin = (target: string, wireLog: string, requireAcpSubcommand: boolean): void => {
      const checkArg = requireAcpSubcommand
        ? `if [ "$1" != "acp" ]; then echo "expected acp subcommand, got '$1'" >&2; exit 2; fi\n`
        : `if [ "$1" = "acp" ]; then echo "unexpected acp subcommand for PAR" >&2; exit 2; fi\n`
      writeFileSync(
        target,
        `#!/bin/sh\n${checkArg}export FAKE_ACP_DIALECT=antigravity\nexport FAKE_ACP_LOG=${JSON.stringify(wireLog)}\nexport FAKE_ACP_CONFIG=${JSON.stringify(config)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`,
      )
      chmodSync(target, 0o755)
    }
    writeFakeBin(parBin, parLog, false)
    writeFileSync(companion, "companion-v1")
    writeFakeBin(agyBin, agyLog, true)

    const store = memoryStore()
    const baseEnv: NodeJS.ProcessEnv = { ...process.env }
    delete baseEnv.AGY_ACP_BIN

    // Driver 1: before `agy` is installed, bind CHILD directly to managed `agy_acp_server.par`.
    const parPrepare = prepareProfileEngine(antigravityProfile, parBin, baseEnv)
    const driver1 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: parPrepare,
      spawnEngine: (input) => parPrepare(input).spawn(),
    })
    drivers.push(driver1)
    const turn1 = await collect(
      (await driver1.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("turn 1 on par")]))).stream,
    )
    expect(errorText(turn1)).toBe("")
    expect(turn1.at(-1)?.type).toBe("finish")
    const bound = readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))
    expect(bound.kind).toBe("ok")
    if (bound.kind !== "ok" || bound.binding.kind !== "owned-trajectory") throw new Error("expected ok owned-trajectory binding")
    expect(bound.binding.harnessPolicy?.acpBinary.realpath).toBe(realPathOf(parBin))
    expect(bound.binding.harnessPolicy?.acpBinary.dependencies.map((d) => d.realpath)).toEqual([realPathOf(companion)])
    expect(sentStrict(parLog, "session/new")).toHaveLength(1)
    await driver1.close()

    // Now install `agy` on PATH! Default resolution picks `agyBin`, NOT `parBin`.
    const envWithAgy: NodeJS.ProcessEnv = { ...baseEnv, PATH: `${binDir}${delimiter}${baseEnv.PATH ?? ""}` }
    const agyDefaultPrepare = prepareProfileEngine(antigravityProfile, undefined, envWithAgy)

    // Driver 2: cold continuation of pinned CHILD resolves & spawns the pinned PAR cleanly (zero frames on agyLog).
    const driver2 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: agyDefaultPrepare,
      spawnEngine: (input) => agyDefaultPrepare(input).spawn(),
    })
    drivers.push(driver2)
    const turn2 = await collect(
      (await driver2.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("turn 1 on par"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 on par" }] },
          userMsg("turn 2 continue pinned par"),
        ]),
      )).stream,
    )
    expect(errorText(turn2)).toBe("")
    expect(turn2.at(-1)?.type).toBe("finish")
    expect(sentStrict(parLog, "session/load")).toHaveLength(1)
    expect(sentStrict(parLog, "session/prompt")).toHaveLength(2)
    expect(existsSync(agyLog)).toBe(false)
    await driver2.close()

    // Driver 3: start an idle `agy` engine via a NEW child (CHILD2), then continue pinned CHILD —
    // idle `agy` engine must recycle so pinned CHILD still loads on its pinned PAR!
    const driver3 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: agyDefaultPrepare,
      spawnEngine: (input) => agyDefaultPrepare(input).spawn(),
    })
    drivers.push(driver3)
    const child2Turn = await collect(
      (await driver3.doStream(callOptions(childHeaders(CHILD2, "primary"), [userMsg("new child on agy")]))).stream,
    )
    expect(errorText(child2Turn)).toBe("")
    expect(sentStrict(agyLog, "session/new")).toHaveLength(1)

    const turn3 = await collect(
      (await driver3.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("turn 1 on par"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 on par" }] },
          userMsg("turn 2 continue pinned par"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 2 continue pinned par" }] },
          userMsg("turn 3 recycle idle agy to par"),
        ]),
      )).stream,
    )
    expect(errorText(turn3)).toBe("")
    expect(turn3.at(-1)?.type).toBe("finish")
    expect(sentStrict(parLog, "session/load")).toHaveLength(2)
    expect(sentStrict(agyLog, "session/load")).toEqual([])
    await driver3.close()

    // Tampering with the pinned PAR companion MUST fail closed — NEVER fall back to `agy`!
    writeFileSync(companion, "companion-tampered")
    const driver4 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: agyDefaultPrepare,
      spawnEngine: (input) => agyDefaultPrepare(input).spawn(),
    })
    drivers.push(driver4)
    const turn4 = await collect(
      (await driver4.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("turn 1 on par"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 on par" }] },
          userMsg("turn 2 continue pinned par"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 2 continue pinned par" }] },
          userMsg("turn 3 recycle idle agy to par"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 3 recycle idle agy to par" }] },
          userMsg("turn 4 tampered par"),
        ]),
      )).stream,
    )
    expect(errorText(turn4)).toContain("artifact changed")
    expect(sentStrict(agyLog, "session/load")).toEqual([])
    expect(sentStrict(parLog, "session/load")).toHaveLength(2)
  })

  test("pinned PAR at antigravityManagedRoot fails closed on managed integrity mismatch, symlinked member, and non-executable mode without reading unscrubbed env", async () => {
    const xdgDataHome = tempDir()
    const binDir = tempDir()
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, XDG_DATA_HOME: xdgDataHome }
    delete baseEnv.AGY_ACP_BIN
    const managedDir = antigravityManagedRoot(baseEnv)
    mkdirSync(managedDir, { recursive: true })
    const parBin = join(managedDir, "agy_acp_server.par")
    const companion = join(managedDir, "localharness_external")
    const agyBin = join(binDir, "agy")
    const parLog = logPath()
    const agyLog = logPath()
    const config = catalogFile(AGY_1_4_0_CATALOG)

    const writeFakeBin = (target: string, wireLog: string, requireAcpSubcommand: boolean): void => {
      const checkArg = requireAcpSubcommand
        ? `if [ "$1" != "acp" ]; then echo "expected acp subcommand, got '$1'" >&2; exit 2; fi\n`
        : `if [ "$1" = "acp" ]; then echo "unexpected acp subcommand for PAR" >&2; exit 2; fi\n`
      writeFileSync(
        target,
        `#!/bin/sh\n${checkArg}export FAKE_ACP_DIALECT=antigravity\nexport FAKE_ACP_LOG=${JSON.stringify(wireLog)}\nexport FAKE_ACP_CONFIG=${JSON.stringify(config)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`,
      )
      chmodSync(target, 0o755)
    }
    writeFakeBin(parBin, parLog, false)
    writeFileSync(companion, "managed-companion-bytes")
    writeFakeBin(agyBin, agyLog, true)

    const envWithAgy: NodeJS.ProcessEnv = { ...baseEnv, PATH: `${binDir}${delimiter}${baseEnv.PATH ?? ""}` }

    // (a) Real antigravityProfile with official 1.4.3 measured manifest rejects unmeasured/tampered bytes at antigravityManagedRoot
    // even when the persisted binding's pin matches the on-disk bytes!
    const parIdentity = readArtifactIdentity(parBin, [companion])
    const storeTampered = memoryStore()
    const turn1Ids = stamped.stamp([userMsg("turn 1")]).rows.map((row) => row.id)
    storeTampered.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "antigravity",
      childSessionID: CHILD,
      foreignSessionID: "fs_managed_tampered",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: turn1Ids,
      creationAdmission: "admitted",
      harnessPolicy: { harness: "antigravity", acpBinary: parIdentity },
    })
    const hostHasMeasuredManaged = antigravityPlatform()?.members !== undefined
    const officialManagedProfile = hostHasMeasuredManaged
      ? antigravityProfile
      : {
          ...antigravityProfile,
          launch: {
            ...antigravityProfile.launch,
            managedInstall: parBin,
            managedInstallFor: undefined,
            managedManifest: () => antigravityProfile.launch.managedManifest?.("darwin", "arm64"),
          },
        }
    if (!hostHasMeasuredManaged) {
      expect(antigravityProfile.launch.managedInstallFor?.(envWithAgy, antigravityProfile.launch.managedInstall)).toBeUndefined()
    }
    const officialPrepare = prepareProfileEngine(officialManagedProfile, undefined, envWithAgy)
    const driverTampered = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: officialManagedProfile,
      cwd: DIR,
      storage: storeTampered,
      prepareEngine: officialPrepare,
      spawnEngine: (input) => officialPrepare(input).spawn(),
    })
    drivers.push(driverTampered)
    const tamperedParts = await collect(
      (await driverTampered.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("turn 1"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1" }] },
          userMsg("turn 2 tampered managed"),
        ]),
      )).stream,
    )
    const tamperedErr = tamperedParts.find((part) => part.type === "error")
    expect(tamperedErr).toBeDefined()
    expect(tamperedErr && "error" in tamperedErr ? tamperedErr.error : undefined).toBeInstanceOf(LaunchResolutionError)
    expect(tamperedErr && "error" in tamperedErr && tamperedErr.error instanceof LaunchResolutionError ? tamperedErr.error.reason : undefined).toBe("integrity")
    expect(errorText(tamperedParts)).toMatch(/managed artifact integrity verification failed/i)
    expect(existsSync(parLog)).toBe(false)
    expect(existsSync(agyLog)).toBe(false)
    await driverTampered.close()

    // (b) Custom managed profile matching the fixture's bytes binds cleanly on Turn 1,
    // then rejects BOTH non-executable chmod 0o644 (unchanged bytes!) AND symlinked companion member!
    const parSha = computeFileSha256(parBin)
    const companionSha = computeFileSha256(companion)
    const fixtureManagedProfile = {
      ...antigravityProfile,
      launch: {
        ...antigravityProfile.launch,
        managedInstall: parBin,
        managedInstallFor: undefined,
        managedManifest: () => ({
          binary: "agy_acp_server.par",
          members: [
            { name: "agy_acp_server.par", sha256: parSha },
            { name: "localharness_external", sha256: companionSha },
          ],
        }),
      },
    }
    const envWithoutAgy: NodeJS.ProcessEnv = { ...baseEnv, PATH: tempDir(), HOME: tempDir() }
    const fixtureManagedPrepare = prepareProfileEngine(fixtureManagedProfile, undefined, envWithoutAgy)
    const storeManaged = memoryStore()
    const driver1 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: fixtureManagedProfile,
      cwd: DIR,
      storage: storeManaged,
      prepareEngine: fixtureManagedPrepare,
      spawnEngine: (input) => fixtureManagedPrepare(input).spawn(),
    })
    drivers.push(driver1)
    const turn1 = await collect(
      (await driver1.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("turn 1 managed")]))).stream,
    )
    expect(errorText(turn1)).toBe("")
    expect(turn1.at(-1)?.type).toBe("finish")
    await driver1.close()

    // Non-executable (chmod 0o644 without changing bytes!) fails closed with reason: "non-executable".
    chmodSync(parBin, 0o644)
    const fixtureWithAgyPrepare = prepareProfileEngine(fixtureManagedProfile, undefined, envWithAgy)
    expect(() =>
      fixtureWithAgyPrepare({
        cwd: DIR,
        events: {},
        launch: { kind: "resolved", executable: realPathOf(parBin), argv: [realPathOf(parBin)], identity: parIdentity },
      }),
    ).toThrow(LaunchResolutionError)
    const driverNonExec = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: fixtureManagedProfile,
      cwd: DIR,
      storage: storeManaged,
      prepareEngine: fixtureWithAgyPrepare,
      spawnEngine: (input) => fixtureWithAgyPrepare(input).spawn(),
    })
    drivers.push(driverNonExec)
    const nonExecParts = await collect(
      (await driverNonExec.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("turn 1 managed"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 managed" }] },
          userMsg("turn 2 non-exec"),
        ]),
      )).stream,
    )
    const nonExecErr = nonExecParts.find((part) => part.type === "error")
    expect(nonExecErr && "error" in nonExecErr && nonExecErr.error instanceof LaunchResolutionError ? nonExecErr.error.reason : undefined).toBe("non-executable")
    expect(sentStrict(parLog, "session/load")).toEqual([])
    expect(existsSync(agyLog)).toBe(false)
    await driverNonExec.close()

    // Restore executable bit, replace companion with a symlink pointing to an external identical-byte file,
    // and pin the symlinked identity so verifyArtifactIdentity passes while verifyManagedSelection rejects the symlink!
    chmodSync(parBin, 0o755)
    const externalCompanion = join(tempDir(), "external_companion")
    writeFileSync(externalCompanion, "managed-companion-bytes")
    rmSync(companion)
    symlinkSync(externalCompanion, companion)
    const symlinkPinIdentity = readArtifactIdentity(parBin, [companion])
    const storeSymlink = memoryStore()
    const turn1ManagedIds = stamped.stamp([userMsg("turn 1 managed")]).rows.map((row) => row.id)
    storeSymlink.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "antigravity",
      childSessionID: CHILD,
      foreignSessionID: "fs_managed_symlink",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: turn1ManagedIds,
      creationAdmission: "admitted",
      harnessPolicy: { harness: "antigravity", acpBinary: symlinkPinIdentity },
    })
    const driverSymlink = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: fixtureManagedProfile,
      cwd: DIR,
      storage: storeSymlink,
      prepareEngine: fixtureWithAgyPrepare,
      spawnEngine: (input) => fixtureWithAgyPrepare(input).spawn(),
    })
    drivers.push(driverSymlink)
    const symlinkParts = await collect(
      (await driverSymlink.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("turn 1 managed"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 managed" }] },
          userMsg("turn 2 symlink member"),
        ]),
      )).stream,
    )
    const symlinkErr = symlinkParts.find((part) => part.type === "error")
    expect(symlinkErr && "error" in symlinkErr && symlinkErr.error instanceof LaunchResolutionError ? symlinkErr.error.reason : undefined).toBe("integrity")
    expect(errorText(symlinkParts)).toMatch(/managed artifact integrity verification failed/i)
    expect(sentStrict(parLog, "session/load")).toEqual([])
    expect(existsSync(agyLog)).toBe(false)
  })

  test("idle pinned PAR engine recycles back to default agy for a brand-new child session (REQ-HM-16)", async () => {
    const binDir = tempDir()
    const parDir = tempDir()
    const parBin = join(parDir, "agy_acp_server.par")
    const companion = join(parDir, "localharness_external")
    const agyBin = join(binDir, "agy")
    const parLog = logPath()
    const agyLog = logPath()
    const config = catalogFile(AGY_1_4_0_CATALOG)

    const writeFakeBin = (target: string, wireLog: string, requireAcpSubcommand: boolean): void => {
      const checkArg = requireAcpSubcommand
        ? `if [ "$1" != "acp" ]; then echo "expected acp subcommand, got '$1'" >&2; exit 2; fi\n`
        : `if [ "$1" = "acp" ]; then echo "unexpected acp subcommand for PAR" >&2; exit 2; fi\n`
      writeFileSync(
        target,
        `#!/bin/sh\n${checkArg}export FAKE_ACP_DIALECT=antigravity\nexport FAKE_ACP_LOG=${JSON.stringify(wireLog)}\nexport FAKE_ACP_CONFIG=${JSON.stringify(config)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`,
      )
      chmodSync(target, 0o755)
    }
    writeFakeBin(parBin, parLog, false)
    writeFileSync(companion, "companion-v1")
    writeFakeBin(agyBin, agyLog, true)

    const store = memoryStore()
    const baseEnv: NodeJS.ProcessEnv = { ...process.env }
    delete baseEnv.AGY_ACP_BIN

    // Bind CHILD on PAR first, then close Driver 1.
    const parPrepare = prepareProfileEngine(antigravityProfile, parBin, baseEnv)
    const driver1 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: parPrepare,
      spawnEngine: (input) => parPrepare(input).spawn(),
    })
    drivers.push(driver1)
    const turn1 = await collect(
      (await driver1.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("turn 1 on par")]))).stream,
    )
    expect(errorText(turn1)).toBe("")
    await driver1.close()

    // Driver 2 has default `agy` on PATH. First continue pinned CHILD (spawns PAR and leaves PAR idle),
    // then start brand-new CHILD2 on the SAME driver — idle PAR MUST recycle back to default `agy`!
    const envWithAgy: NodeJS.ProcessEnv = { ...baseEnv, PATH: `${binDir}${delimiter}${baseEnv.PATH ?? ""}` }
    const agyDefaultPrepare = prepareProfileEngine(antigravityProfile, undefined, envWithAgy)
    const driver2 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: agyDefaultPrepare,
      spawnEngine: (input) => agyDefaultPrepare(input).spawn(),
    })
    drivers.push(driver2)

    const turn2 = await collect(
      (await driver2.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("turn 1 on par"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 on par" }] },
          userMsg("turn 2 pinned par"),
        ]),
      )).stream,
    )
    expect(errorText(turn2)).toBe("")
    expect(sentStrict(parLog, "session/load")).toHaveLength(1)
    expect(existsSync(agyLog)).toBe(false)

    // Brand-new CHILD2 on the same live driver MUST recycle idle PAR back to default `agy` and pin `agy`!
    const child2Turn = await collect(
      (await driver2.doStream(callOptions(childHeaders(CHILD2, "primary"), [userMsg("brand new child")]))).stream,
    )
    expect(errorText(child2Turn)).toBe("")
    expect(child2Turn.at(-1)?.type).toBe("finish")
    expect(sentStrict(agyLog, "session/new")).toHaveLength(1)
    expect(sentStrict(parLog, "session/new")).toHaveLength(1)
    const child2Bound = readSessionBindingDocument(store.data.get(`bindings/${CHILD2}`))
    expect(child2Bound.kind).toBe("ok")
    if (child2Bound.kind !== "ok" || child2Bound.binding.kind !== "owned-trajectory") throw new Error("expected ok owned-trajectory binding for CHILD2")
    expect(child2Bound.binding.harnessPolicy?.acpBinary.realpath).toBe(realPathOf(agyBin))
    expect(child2Bound.binding.harnessPolicy?.acpBinary.realpath).not.toBe(realPathOf(parBin))
  })

  test("ambiguous pinned PAR binding reconciles by recycling an idle default agy engine to the pinned PAR (REQ-HM-16)", async () => {
    const binDir = tempDir()
    const parDir = tempDir()
    const parBin = join(parDir, "agy_acp_server.par")
    const companion = join(parDir, "localharness_external")
    const agyBin = join(binDir, "agy")
    const parLog = logPath()
    const agyLog = logPath()
    const transcript = join(tempDir(), "transcript.json")
    const config = catalogFile(AGY_1_4_0_CATALOG)

    const writeFakeBin = (target: string, wireLog: string, requireAcpSubcommand: boolean, withRecovery: boolean): void => {
      const checkArg = requireAcpSubcommand
        ? `if [ "$1" != "acp" ]; then echo "expected acp subcommand, got '$1'" >&2; exit 2; fi\n`
        : `if [ "$1" = "acp" ]; then echo "unexpected acp subcommand for PAR" >&2; exit 2; fi\n`
      const recoveryEnv = withRecovery
        ? `export FAKE_ACP_SCENARIO=recovery\nexport FAKE_ACP_TRANSCRIPT=${JSON.stringify(transcript)}\n`
        : ""
      writeFileSync(
        target,
        `#!/bin/sh\n${checkArg}${recoveryEnv}export FAKE_ACP_DIALECT=antigravity\nexport FAKE_ACP_LOG=${JSON.stringify(wireLog)}\nexport FAKE_ACP_CONFIG=${JSON.stringify(config)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`,
      )
      chmodSync(target, 0o755)
    }
    writeFakeBin(parBin, parLog, false, true)
    writeFileSync(companion, "companion-v1")
    writeFakeBin(agyBin, agyLog, true, false)

    const store = memoryStore()
    const baseEnv: NodeJS.ProcessEnv = { ...process.env }
    delete baseEnv.AGY_ACP_BIN

    // Driver 1 runs Turn 1 on pinned PAR (persisting real echo + answer into `transcript`), then simulate a lost ack (`phase: "sent"`).
    const parPrepare = prepareProfileEngine(antigravityProfile, parBin, baseEnv)
    const driver1 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: parPrepare,
      spawnEngine: (input) => parPrepare(input).spawn(),
    })
    drivers.push(driver1)
    const turn1 = await collect(
      (await driver1.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("turn 1 on par")]))).stream,
    )
    expect(errorText(turn1)).toBe("")
    await driver1.close()

    const saved = readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))
    if (saved.kind !== "ok") throw new Error("expected ok binding after Turn 1")
    store.data.set(`bindings/${CHILD}`, {
      ...saved.binding,
      phase: "sent",
      foreignAck: null,
    })

    // Driver 2 has default `agy` on PATH. Run CHILD2 first so an idle default `agy` engine is live,
    // then reconcile ambiguous pinned CHILD — MUST recycle idle `agy` to pinned PAR (never artifact-identity-drift!).
    const envWithAgy: NodeJS.ProcessEnv = { ...baseEnv, PATH: `${binDir}${delimiter}${baseEnv.PATH ?? ""}` }
    const agyDefaultPrepare = prepareProfileEngine(antigravityProfile, undefined, envWithAgy)
    const driver2 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: agyDefaultPrepare,
      spawnEngine: (input) => agyDefaultPrepare(input).spawn(),
    })
    drivers.push(driver2)
    const child2Turn = await collect(
      (await driver2.doStream(callOptions(childHeaders(CHILD2, "primary"), [userMsg("idle agy")]))).stream,
    )
    expect(errorText(child2Turn)).toBe("")
    expect(sentStrict(agyLog, "session/new")).toHaveLength(1)

    const reconcilePrompt = [
      userMsg("turn 1 on par"),
      { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] },
      userMsg("turn 2 reconcile pinned par"),
    ]
    // ADR-008 Decision 28 Row 1 (reinstated by ADR-23B): recycling idle `agy`
    // to pinned PAR verifies the exact Turn 1 echo via `session/load`, persists
    // `phase: "accepted"` with `foreignAck: null`, and pauses visibly on both
    // initial and repeated recovery without resending or drifting onto `agy`.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const turn2 = await collect(
        (await driver2.doStream(callOptions(childHeaders(CHILD, "primary"), reconcilePrompt))).stream,
      )
      expect(errorText(turn2)).toContain("ambiguous and paused")
      expect(errorText(turn2)).toContain('phase: "accepted"')
      expect(turn2.at(-1)?.type).toBe("error")
      expect(sentStrict(parLog, "session/load")).toHaveLength(attempt)
      expect(sentStrict(parLog, "session/prompt")).toHaveLength(1)
      expect(sentStrict(agyLog, "session/load")).toEqual([])
      expect(sentStrict(agyLog, "session/prompt")).toHaveLength(1)

      const persisted = readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))
      expect(persisted.kind).toBe("ok")
      if (persisted.kind !== "ok" || persisted.binding.kind !== "owned-trajectory") {
        throw new Error("expected ok owned-trajectory binding for CHILD after pinned PAR reconcile")
      }
      expect(persisted.binding.phase).toBe("accepted")
      expect(persisted.binding.foreignAck).toBeNull()
      expect(persisted.binding.turn).toBe(1)
      expect(persisted.binding.recoveredAt).toBeUndefined()
      expect(persisted.binding.harnessPolicy?.acpBinary.realpath).toBe(realPathOf(parBin))
      expect(persisted.binding.harnessPolicy?.acpBinary.realpath).not.toBe(realPathOf(agyBin))
    }
  })

  test("symlinked ~/.local/bin/agy pointing to a non-agy target retains acp argv across cold pinned continuation", async () => {
    const homeDir = tempDir()
    const optDir = tempDir()
    const emptyPathDir = tempDir()
    const homeBinDir = join(homeDir, ".local", "bin")
    mkdirSync(homeBinDir, { recursive: true })
    const cortexBin = join(optDir, "cortex-cli")
    const agySymlink = join(homeBinDir, "agy")
    const wireLog = logPath()
    const config = catalogFile(AGY_1_4_0_CATALOG)

    writeFileSync(
      cortexBin,
      `#!/bin/sh\nif [ "$1" != "acp" ]; then echo "expected acp subcommand, got '$1'" >&2; exit 2; fi\nexport FAKE_ACP_DIALECT=antigravity\nexport FAKE_ACP_LOG=${JSON.stringify(wireLog)}\nexport FAKE_ACP_CONFIG=${JSON.stringify(config)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`,
    )
    chmodSync(cortexBin, 0o755)
    symlinkSync(cortexBin, agySymlink)

    const store = memoryStore()
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, PATH: emptyPathDir }
    delete env.AGY_ACP_BIN

    const prepare1 = prepareProfileEngine(antigravityProfile, undefined, env)
    const driver1 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: prepare1,
      spawnEngine: (input) => prepare1(input).spawn(),
    })
    drivers.push(driver1)
    const turn1 = await collect(
      (await driver1.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("turn 1 symlink agy")]))).stream,
    )
    expect(errorText(turn1)).toBe("")
    expect(turn1.at(-1)?.type).toBe("finish")
    const bound = readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))
    expect(bound.kind).toBe("ok")
    if (bound.kind !== "ok" || bound.binding.kind !== "owned-trajectory") throw new Error("expected ok owned-trajectory binding")
    expect(bound.binding.harnessPolicy?.acpBinary.path).toBe(agySymlink)
    expect(bound.binding.harnessPolicy?.acpBinary.realpath).toBe(realPathOf(cortexBin))
    await driver1.close()

    // Cold Turn 2 continuation MUST keep `argv: ["<realpath>/cortex-cli", "acp"]`!
    const prepare2 = prepareProfileEngine(antigravityProfile, undefined, env)
    const driver2 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: DIR,
      storage: store,
      prepareEngine: prepare2,
      spawnEngine: (input) => prepare2(input).spawn(),
    })
    drivers.push(driver2)
    const turn2 = await collect(
      (await driver2.doStream(
        callOptions(childHeaders(CHILD, "primary"), [
          userMsg("turn 1 symlink agy"),
          { role: "assistant", content: [{ type: "text", text: "pong: turn 1 symlink agy" }] },
          userMsg("turn 2 cold symlink agy"),
        ]),
      )).stream,
    )
    expect(errorText(turn2)).toBe("")
    expect(turn2.at(-1)?.type).toBe("finish")
    expect(sentStrict(wireLog, "session/new")).toHaveLength(1)
    expect(sentStrict(wireLog, "session/load")).toHaveLength(1)
    expect(sentStrict(wireLog, "session/prompt")).toHaveLength(2)
  })
})

describe("Phase 3D 1.4: Antigravity subagent tracking (invoke_subagent, run_workflow, swarm)", () => {
  test("bare invoke_subagent, run_workflow, and swarm without wire child identity project outer subagent cards and create ZERO fabricated ses_fsub children (REQ-HM-10)", async () => {
    const dir = tempDir()
    const script = join(dir, "updates-bare.json")
    const release = join(dir, "release-bare")
    writeFileSync(
      script,
      JSON.stringify([
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-bare-sub-1",
          name: "invoke_subagent",
          kind: "other",
          title: "Run invoke_subagent",
          rawInput: {
            Model: "inherit",
            Prompt: "Inspect src/core/tool-bridge.ts",
            Role: "Codebase Researcher",
            TypeName: "research",
          },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-bare-sub-1",
          status: "completed",
          rawOutput: "Found 3 projection paths",
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-bare-wf-1",
          name: "run_workflow",
          kind: "other",
          title: "Run run_workflow",
          rawInput: { Description: "Fan out lint checks", Script: "pass" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-bare-wf-1",
          status: "completed",
          rawOutput: "All checks green",
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-bare-sw-1",
          name: "swarm",
          kind: "other",
          title: "Run swarm",
          rawInput: { Description: "Parallel review", TypeName: "reviewer", Prompt: "Audit boundary rules" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-bare-sw-1",
          status: "failed",
          rawOutput: "Found 1 boundary violation",
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-define-1",
          name: "define_subagent",
          kind: "other",
          status: "completed",
          rawInput: { Name: "custom-scout" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-manage-1",
          name: "manage_subagents",
          kind: "other",
          status: "completed",
          rawInput: { Action: "list" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-msg-1",
          name: "send_message",
          kind: "other",
          status: "completed",
          rawInput: { Recipient: "conv-123", Message: "ping" },
        },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Bare subagents observed." } },
      ]),
    )
    writeFileSync(release, "release")

    const creates: Array<Record<string, unknown>> = []
    const prompts: Array<Record<string, unknown>> = []
    const store = memoryStore()
    const driver = makeDriver(store, {
      log: logPath(),
      config: catalogFile(AGY_CATALOG),
      scenario: "observations",
      env: {
        FAKE_ACP_OBSERVATIONS: script,
        FAKE_ACP_OBSERVATIONS_RELEASE: release,
      },
      foreignChildren: {
        create: async (input) => {
          creates.push({ id: input.id, parentID: input.parentID, title: input.title, agent: input.agent })
          return { id: input.id, parentID: input.parentID, metadata: input.metadata }
        },
        prompt: async (input) => {
          prompts.push(input)
          return {}
        },
      },
    })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("bare subagents")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")

    // Zero wire child identity -> ZERO fabricated ses_fsub child sessions or replay prompts!
    expect(creates).toEqual([])
    expect(prompts).toEqual([])

    // Outer stream STILL projects native `subagent` cards for invoke_subagent/run_workflow/swarm
    // and generic antigravity-observation cards for vendor-owned control tools.
    const toolCalls = parts.filter((part) => part.type === "tool-call")
    expect(toolCalls.map((part) => [part.toolCallId, part.toolName])).toEqual([
      ["agy-bare-sub-1", "subagent"],
      ["agy-bare-wf-1", "subagent"],
      ["agy-bare-sw-1", "subagent"],
      ["agy-define-1", "antigravity-observation"],
      ["agy-manage-1", "antigravity-observation"],
      ["agy-msg-1", "antigravity-observation"],
    ])
  })

  test("correlated invoke_subagent, run_workflow, and swarm carrying wire child identity materialize ses_fsub children, route child tools, and settle cleanly", async () => {
    const dir = tempDir()
    const script = join(dir, "updates.json")
    const release = join(dir, "release")
    writeFileSync(
      script,
      JSON.stringify([
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-sub-1",
          name: "invoke_subagent",
          kind: "other",
          title: "Run invoke_subagent",
          rawInput: {
            Model: "inherit",
            Prompt: "Inspect src/core/tool-bridge.ts",
            Role: "Codebase Researcher",
            TypeName: "research",
          },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-sub-1",
          status: "completed",
          rawOutput: { conversationId: "conv-sub-1", output: "Found 3 projection paths" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-wf-1",
          name: "run_workflow",
          kind: "other",
          title: "Run run_workflow",
          rawInput: { Description: "Fan out lint checks", Script: "pass" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-wf-1",
          status: "completed",
          rawOutput: { subagentId: "conv-wf-1", output: "All checks green" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-sw-1",
          name: "swarm",
          kind: "other",
          title: "Run swarm",
          rawInput: {
            Description: "Parallel review",
            TypeName: "reviewer",
            Prompt: "Audit boundary rules",
          },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-sw-1",
          status: "failed",
          rawOutput: { agentId: "conv-sw-1", output: "Found 1 boundary violation" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-bare-uncorrelated",
          name: "invoke_subagent",
          kind: "other",
          status: "completed",
          rawInput: { Role: "Uncorrelated Helper", Prompt: "No wire id" },
          rawOutput: "done without id",
        },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Subagents complete." } },
      ]),
    )
    writeFileSync(release, "release")

    const creates: Array<{
      readonly id: string
      readonly parentID: string
      readonly title?: string
      readonly agent?: string
      readonly metadata?: Record<string, unknown>
    }> = []
    const prompts: Array<{
      readonly sessionID: string
      readonly id?: string
      readonly text: string
      readonly metadata?: Record<string, unknown>
      readonly delivery?: "steer" | "queue"
      readonly resume?: boolean
    }> = []
    const store = memoryStore()
    const driver = makeDriver(store, {
      log: logPath(),
      config: catalogFile(AGY_CATALOG),
      scenario: "observations",
      env: {
        FAKE_ACP_OBSERVATIONS: script,
        FAKE_ACP_OBSERVATIONS_RELEASE: release,
      },
      foreignChildren: {
        create: async (input) => {
          creates.push({ id: input.id, parentID: input.parentID, title: input.title, agent: input.agent, metadata: input.metadata })
          return { id: input.id, parentID: input.parentID, metadata: input.metadata }
        },
        prompt: async (input) => {
          prompts.push(input)
          return {}
        },
      },
    })

    const drainReplay = async (promptRow: typeof prompts[number]): Promise<LanguageModelV3StreamPart[]> => {
      const stamp = consumedStamp({
        rows: [{ id: promptRow.id!, kind: "user", text: promptRow.text }],
        role: { agent: antigravityProfile.internalAgent, system: "", updates: [] },
      })
      return collect(
        (await driver.doStream({
          prompt: [userMsg(promptRow.text)],
          headers: childHeaders(promptRow.sessionID, "primary"),
          providerOptions: { [antigravityProfile.provider]: { [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)) } },
        })).stream,
      )
    }

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("run subagents")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")

    // Exactly the 3 wire-correlated subagent calls materialize ses_fsub children; the bare call does NOT.
    expect(creates).toHaveLength(3)
    expect(creates.every((entry) => entry.id.startsWith("ses_fsub") && entry.parentID === CHILD && entry.agent === antigravityProfile.internalAgent)).toBe(true)
    expect(creates[0]).toMatchObject({
      title: "Codebase Researcher (research)",
      metadata: {
        source: "native-delegation",
        foreignSubagent: {
          parentSessionID: CHILD,
          toolCallId: "agy-sub-1",
          typeName: "research",
          role: "Codebase Researcher",
          model: "inherit",
        },
      },
    })
    expect(creates[1]).toMatchObject({
      title: "Fan out lint checks",
      metadata: {
        source: "native-delegation",
        foreignSubagent: {
          parentSessionID: CHILD,
          toolCallId: "agy-wf-1",
          role: "Fan out lint checks",
        },
      },
    })
    expect(creates[2]).toMatchObject({
      title: "Parallel review (reviewer)",
      metadata: {
        source: "native-delegation",
        foreignSubagent: {
          parentSessionID: CHILD,
          toolCallId: "agy-sw-1",
          typeName: "reviewer",
          role: "Parallel review",
        },
      },
    })

    // Each child receives a single replay prompt with its task and streams its output/status natively!
    expect(prompts).toHaveLength(3)
    const p0 = prompts.find((row) => row.sessionID === creates[0]!.id)!
    const p1 = prompts.find((row) => row.sessionID === creates[1]!.id)!
    const p2 = prompts.find((row) => row.sessionID === creates[2]!.id)!
    expect(p0).toMatchObject({ text: "Inspect src/core/tool-bridge.ts", delivery: "steer", resume: true })
    expect(p1).toMatchObject({ text: "Fan out lint checks", delivery: "steer", resume: true })
    expect(p2).toMatchObject({ text: "Audit boundary rules", delivery: "steer", resume: true })

    const replay0 = await drainReplay(p0)
    const replay1 = await drainReplay(p1)
    const replay2 = await drainReplay(p2)
    expect(replay0.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("Found 3 projection paths")
    expect(replay0.at(-1)?.type).toBe("finish")
    expect(replay1.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("All checks green")
    expect(replay1.at(-1)?.type).toBe("finish")
    const err2 = replay2.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
    expect(String(err2?.error)).toContain("Found 1 boundary violation")

    const toolCalls = parts.filter((part) => part.type === "tool-call")
    expect(toolCalls.map((part) => [part.toolCallId, part.toolName])).toEqual([
      ["agy-sub-1", "subagent"],
      ["agy-wf-1", "subagent"],
      ["agy-sw-1", "subagent"],
      ["agy-bare-uncorrelated", "subagent"],
    ])
    for (const part of parts.filter((entry) => entry.type === "tool-call" || entry.type === "tool-result")) {
      expect(JSON.stringify(part.providerMetadata ?? {})).not.toContain("ses_fsub")
    }
    expect(readSessionBindingDocument(store.data.get(`bindings/${creates[0]!.id}`))).toMatchObject({
      kind: "ok",
      binding: { foreignSubagent: { status: "idle", agentId: "conv-sub-1", title: "Codebase Researcher (research)" } },
    })
    expect(readSessionBindingDocument(store.data.get(`bindings/${creates[2]!.id}`))).toMatchObject({
      kind: "ok",
      binding: { foreignSubagent: { status: "failed", agentId: "conv-sw-1", title: "Parallel review (reviewer)" } },
    })

    // Mid-flight wire correlation (_meta / subagentStarted + subagentParent child tool routing):
    // verifies child tools route into the correlated ses_fsub child and unknown parents stay orphaned.
    const trackerStore = memoryStore()
    const trackerCreates: Array<{ readonly id: string; readonly title?: string }> = []
    const trackerPrompts: Array<{ readonly sessionID: string; readonly id?: string; readonly text: string }> = []
    const trackerJournal: Record<string, unknown>[] = []
    const trackerReplay = createForeignSubagentReplayRegistry()
    const tracker = createForeignSubagentTracker(CHILD, "fs_agy_corr", {
      port: {
        create: async (input) => {
          trackerCreates.push({ id: input.id, title: input.title })
          return { id: input.id, parentID: input.parentID, metadata: input.metadata }
        },
        prompt: async (input) => {
          trackerPrompts.push({ sessionID: input.sessionID, id: input.id, text: input.text })
          return {}
        },
      },
      profile: antigravityProfile,
      storage: trackerStore,
      journal: (entry) => trackerJournal.push(entry),
      read: readSessionBindingDocument,
      persist: async (key, mutate) => {
        const next = mutate(readSessionBindingDocument(trackerStore.data.get(key)))
        if (next !== undefined) trackerStore.data.set(key, next)
      },
      bindingKey: (id) => `bindings/${id}`,
      replay: trackerReplay,
    })

    const decodeUpdate = (raw: Record<string, unknown>) => {
      const meta = antigravityDialect.updateMeta?.(raw) ?? {}
      const observation = foreignToolUpdate(raw, meta)
      if (observation === undefined) throw new Error("expected valid foreign tool update")
      return { observation, meta }
    }
    const subCall = decodeUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "corr-sub-1",
      name: "invoke_subagent",
      kind: "other",
      rawInput: { Role: "Live Researcher", TypeName: "research", Prompt: "Trace wire" },
      _meta: { conversationId: "conv-live-1" },
    })
    tracker.observe(subCall.observation, subCall.meta)
    const childToolCall = decodeUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "corr-child-read",
      name: "view_file",
      kind: "read",
      title: "Read tool-bridge.ts",
      status: "in_progress",
      _meta: { subagentParent: "conv-live-1" },
    })
    expect(tracker.observeTool(childToolCall.observation)).toBe(true)
    const childToolDone = decodeUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "corr-child-read",
      status: "completed",
      rawOutput: "file contents",
      _meta: { subagentParent: "conv-live-1" },
    })
    expect(tracker.observeTool(childToolDone.observation)).toBe(true)
    const orphanTool = decodeUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "corr-orphan-read",
      name: "view_file",
      kind: "read",
      status: "in_progress",
      _meta: { subagentParent: "conv-unknown" },
    })
    expect(tracker.observeTool(orphanTool.observation)).toBe(false)
    const rootTool = decodeUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "corr-root-read",
      name: "view_file",
      kind: "read",
      status: "in_progress",
      _meta: { subagentParent: "root" },
    })
    expect(tracker.observeTool(rootTool.observation)).toBe(false)
    const subDone = decodeUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "corr-sub-1",
      status: "completed",
      rawOutput: "Trace complete",
    })
    tracker.observe(subDone.observation, subDone.meta)
    await tracker.drain()

    expect(trackerCreates).toHaveLength(1)
    expect(trackerCreates[0]?.title).toBe("Live Researcher (research)")
    const liveChildId = trackerCreates[0]!.id
    expect(trackerPrompts).toEqual([expect.objectContaining({ sessionID: liveChildId, text: "Trace wire" })])
    const channel = trackerReplay.get(liveChildId)
    expect(channel).toBeDefined()
    const liveParts = await collect(channel!.attach(new AbortController().signal, { onDrained: () => trackerReplay.markDrained(liveChildId) }))
    expect(liveParts.some((p) => p.type === "tool-call" && p.toolCallId === "corr-child-read" && p.providerExecuted === true)).toBe(true)
    expect(liveParts.some((p) => p.type === "tool-result" && p.toolCallId === "corr-child-read" && !p.isError && JSON.stringify(p.result).includes("file contents"))).toBe(true)
    expect(liveParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("Trace complete")
    expect(liveParts.at(-1)?.type).toBe("finish")
    expect(trackerJournal).toContainEqual(
      expect.objectContaining({ event: "foreign-subagent-tool-orphan", toolCallId: "corr-orphan-read", subagentParent: "conv-unknown" }),
    )
    trackerReplay.disposeAll()
  })

  test("end-to-end driver.doStream decodes Antigravity _meta through antigravityDialect.updateMeta for child progress, child tools, root exclusion, and subagentCompleted settlement", async () => {
    const dir = tempDir()
    const script = join(dir, "updates-meta.json")
    const release = join(dir, "release-meta")
    writeFileSync(
      script,
      JSON.stringify([
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-meta-sub-1",
          name: "invoke_subagent",
          kind: "other",
          title: "Run invoke_subagent",
          rawInput: { Role: "Stream Researcher", TypeName: "research", Prompt: "Audit dialect meta" },
          _meta: { conversationId: "conv-meta-1" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-meta-root-tool",
          name: "view_file",
          kind: "read",
          title: "Read root file",
          status: "completed",
          rawInput: { Path: "README.md" },
          _meta: { subagentParent: "root" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-meta-child-tool",
          name: "view_file",
          kind: "read",
          title: "Read src/wire-dialect.ts",
          status: "in_progress",
          rawInput: { Path: "src/wire-dialect.ts" },
          _meta: { subagentParent: "conv-meta-1" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-meta-child-tool",
          status: "completed",
          rawOutput: "dialect contents",
          _meta: { subagentParent: "conv-meta-1" },
        },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Scanning updateMeta seam..." },
          _meta: { subagentParent: "conv-meta-1" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-meta-sub-1",
          status: "in_progress",
          _meta: {
            subagentCompleted: {
              agentId: "conv-meta-1",
              success: true,
              summary: "Verified dialect updateMeta routing",
            },
          },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "agy-meta-sub-fail",
          name: "swarm",
          kind: "other",
          rawInput: { Description: "Failing worker", Prompt: "Check failing summary" },
          _meta: {
            subagentStarted: {
              conversationId: "conv-meta-fail",
              title: "Failing Worker",
              task: "Check failing summary",
              isBackground: true,
            },
          },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-meta-sub-fail",
          status: "completed",
          rawOutput: "launched background",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "agy-meta-sub-fail",
          status: "completed",
          _meta: {
            subagentCompleted: {
              conversationId: "conv-meta-fail",
              success: false,
              summary: "Background worker failed check",
            },
          },
        },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parent final reply." } },
      ]),
    )
    writeFileSync(release, "release")

    const creates: Array<{ readonly id: string; readonly parentID: string; readonly title?: string }> = []
    const prompts: Array<{
      readonly sessionID: string
      readonly id?: string
      readonly text: string
      readonly metadata?: Record<string, unknown>
    }> = []
    const store = memoryStore()
    const driver = makeDriver(store, {
      log: logPath(),
      config: catalogFile(AGY_CATALOG),
      scenario: "observations",
      env: {
        FAKE_ACP_OBSERVATIONS: script,
        FAKE_ACP_OBSERVATIONS_RELEASE: release,
      },
      foreignChildren: {
        create: async (input) => {
          creates.push({ id: input.id, parentID: input.parentID, title: input.title })
          return { id: input.id, parentID: input.parentID, metadata: input.metadata }
        },
        prompt: async (input) => {
          prompts.push({ sessionID: input.sessionID, id: input.id, text: input.text, metadata: input.metadata })
          return {}
        },
      },
    })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("run meta subagents")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")

    expect(creates).toHaveLength(2)
    const childOkId = creates[0]!.id
    const childFailId = creates[1]!.id
    expect(childOkId.startsWith("ses_fsub")).toBe(true)
    expect(childFailId.startsWith("ses_fsub")).toBe(true)

    // Root-tagged tool stays on the outer parent stream; child tool does NOT appear on parent stream.
    const parentToolIds = parts.filter((part) => part.type === "tool-call").map((part) => part.toolCallId)
    expect(parentToolIds).toContain("agy-meta-root-tool")
    expect(parentToolIds).not.toContain("agy-meta-child-tool")

    // Child progress chunk, child tool lifecycle, and subagentCompleted summary all stream natively on ses_fsub child!
    const okPrompt = prompts.find((row) => row.sessionID === childOkId)!
    const failPrompt = prompts.find((row) => row.sessionID === childFailId)!
    expect(okPrompt.text).toBe("Audit dialect meta")
    const drainChild = async (row: typeof prompts[number]) => {
      const stamp = consumedStamp({
        rows: [{ id: row.id!, kind: "user", text: row.text }],
        role: { agent: antigravityProfile.internalAgent, system: "", updates: [] },
      })
      return collect(
        (await driver.doStream({
          prompt: [userMsg(row.text)],
          headers: childHeaders(row.sessionID, "primary"),
          providerOptions: { [antigravityProfile.provider]: { [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)) } },
        })).stream,
      )
    }
    const okParts = await drainChild(okPrompt)
    expect(okParts.some((p) => p.type === "tool-call" && p.toolCallId === "agy-meta-child-tool" && p.providerExecuted === true)).toBe(true)
    expect(okParts.some((p) => p.type === "tool-result" && p.toolCallId === "agy-meta-child-tool" && JSON.stringify(p.result).includes("dialect contents"))).toBe(true)
    const okText = okParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    expect(okText).toContain("Scanning updateMeta seam...")
    expect(okText).toContain("Verified dialect updateMeta routing")
    expect(okParts.at(-1)?.type).toBe("finish")

    const failParts = await drainChild(failPrompt)
    const failErr = failParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
    expect(String(failErr?.error)).toContain("Background worker failed check")
  })

  test("Finding #5: subagent tracker rejects conflicting IDs, completion-only/non-call/child-parented launches, agentCalls hijacks, wrong-parent tool updates, and post-terminal mutations", async () => {
    const dir = tempDir()
    const script = join(dir, "updates-finding5.json")
    const release = join(dir, "release-finding5")
    writeFileSync(
      script,
      JSON.stringify([
        // 1. Conflicting IDs between _meta and rawOutput -> rejected.
        {
          sessionUpdate: "tool_call",
          toolCallId: "bad-conflict",
          name: "invoke_subagent",
          kind: "other",
          rawInput: { Role: "Conflicting" },
          rawOutput: { conversationId: "conv-rhs" },
          _meta: { conversationId: "conv-lhs" },
        },
        // 2. Completion-only update on untracked call -> never creates a child.
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "bad-complete-only",
          status: "completed",
          _meta: { subagentCompleted: { agentId: "conv-ghost", success: true, summary: "ghost" } },
        },
        // 3. Non-call update on standard subagent tool without subagentStarted -> rejected.
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "bad-non-call",
          name: "run_subagent",
          status: "in_progress",
        },
        // 4. Child-parented call attempting to launch a root subagent -> rejected.
        {
          sessionUpdate: "tool_call",
          toolCallId: "bad-nested",
          name: "invoke_subagent",
          _meta: { subagentParent: "conv-real", subagentStarted: { agentId: "conv-nested", title: "Nested" } },
        },
        // 5. Real subagent launch.
        {
          sessionUpdate: "tool_call",
          toolCallId: "good-sub",
          name: "invoke_subagent",
          rawInput: { Role: "Legit", Prompt: "Initial work" },
          _meta: { subagentStarted: { agentId: "conv-real", title: "Legit" } },
        },
        // 6. Attempted hijack of conv-real by a second toolCallId -> rejected.
        {
          sessionUpdate: "tool_call",
          toolCallId: "hijack-sub",
          name: "invoke_subagent",
          rawInput: { Role: "Hijack" },
          _meta: { subagentStarted: { agentId: "conv-real", title: "Hijack" } },
        },
        // 7. Real child tool under conv-real, then wrong-parent attempt, then complete, then post-terminal mutation.
        {
          sessionUpdate: "tool_call",
          toolCallId: "child-tool-1",
          name: "view_file",
          status: "in_progress",
          _meta: { subagentParent: "conv-real" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "child-tool-1",
          status: "completed",
          rawOutput: "first output",
          _meta: { subagentParent: "conv-real" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "child-tool-1",
          status: "failed",
          rawOutput: "late overwrite should be ignored",
          _meta: { subagentParent: "conv-real" },
        },
        // 8. Complete good-sub, then attempt late post-terminal overwrite.
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "good-sub",
          status: "completed",
          _meta: { subagentCompleted: { agentId: "conv-real", success: true, summary: "Final answer" } },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "good-sub",
          status: "failed",
          _meta: { subagentCompleted: { agentId: "conv-real", success: false, summary: "Post-terminal overwrite" } },
        },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
      ]),
    )
    writeFileSync(release, "release")

    const creates: Array<{ readonly id: string }> = []
    const prompts: Array<{ readonly sessionID: string; readonly id?: string; readonly text: string }> = []
    const journal: Array<Record<string, unknown>> = []
    const store = memoryStore()
    const driver = makeDriver(store, {
      log: logPath(),
      config: catalogFile(AGY_CATALOG),
      scenario: "observations",
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_OBSERVATIONS: script, FAKE_ACP_OBSERVATIONS_RELEASE: release },
      foreignChildren: {
        create: async (input) => {
          creates.push({ id: input.id })
          return { id: input.id, parentID: input.parentID, metadata: input.metadata }
        },
        prompt: async (input) => {
          prompts.push({ sessionID: input.sessionID, id: input.id, text: input.text })
        },
      },
    })

    const parts = await collect(
      (await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("run finding 5")]))).stream,
    )
    expect(parts.at(-1)?.type).toBe("finish")
    expect(creates).toHaveLength(1)
    expect(journal.some((e) => e.event === "foreign-subagent-id-mismatch" && e.reason === "conflicting-ids")).toBe(true)
    expect(journal.some((e) => e.event === "foreign-subagent-id-mismatch" && e.reason === "agent-id-already-owned")).toBe(true)
    const p = prompts[0]!
    const stamp = consumedStamp({
      rows: [{ id: p.id!, kind: "user", text: p.text }],
      role: { agent: antigravityProfile.internalAgent, system: "", updates: [] },
    })
    const childParts = await collect(
      (await driver.doStream({
        prompt: [userMsg(p.text)],
        headers: childHeaders(p.sessionID, "primary"),
        providerOptions: { [antigravityProfile.provider]: { [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)) } },
      })).stream,
    )
    const childText = childParts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("\n")
    expect(childText).not.toContain("late overwrite should be ignored")
    expect(childText).not.toContain("Post-terminal overwrite")
    expect(childParts.at(-1)?.type).toBe("finish")
    expect(readSessionBindingDocument(store.data.get(`bindings/${creates[0]!.id}`))).toMatchObject({
      kind: "ok",
      binding: { foreignSubagent: { status: "idle" } },
    })
  })
})

describe("Phase 3D Remediation Units 1.2-1.3: pinned fallback (#9), Decision 178 strict refusal & switched-out (#10), and effort parity (#11)", () => {
  const assistantMsg = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] })
  test("Finding #9 & #10: operational in-place fallback spawns unpinned newSession, reconnects with new trajectory pin, and preserves same-Harness switched-out row", async () => {
    const store = memoryStore()
    const oldIdentity = { path: "/old/agy", realpath: "/old/agy", sha256: "1".repeat(64), dependencies: [] }
    const newIdentity = { path: "/new/agy", realpath: "/new/agy", sha256: "2".repeat(64), dependencies: [] }
    const driver2Pins: Array<string | undefined> = []
    let sessionSeq = 0

    const makeSession = (
      identity: typeof oldIdentity,
      events: AcpEvents,
      failModelWrite: "always" | "drop-once" | "never",
      sharedModel: { value: string },
    ) => {
      let alive = true
      let localWrites = 0
      const id = ++sessionSeq
      const sessionId = `f-sess-${id}`
      const wireOptionsFor = (model: string) => [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: "m-a", name: "A" }, { value: "m-b", name: "B" }] },
      ]
      const optionsFor = (model: string) =>
        wireOptionsFor(model).map((o) => ({ configId: o.id, name: o.name, category: o.category, type: "select" as const, currentValue: o.currentValue, options: o.options }))
      return {
        get alive() { return alive },
        provenance: { path: identity.path, version: "1.4.3", identity },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
        client: {
          newSession: async () => {
            sharedModel.value = "m-a"
            return { sessionId, configOptions: optionsFor("m-a"), observation: { configOptions: wireOptionsFor("m-a") } }
          },
          resumeSession: async () => ({
            configOptions: optionsFor(sharedModel.value),
            observation: { configOptions: wireOptionsFor(sharedModel.value) },
          }),
          setConfigOption: async (req: { configId: string; value: string | boolean }, ctx?: { observe?: (response: unknown) => void }) => {
            const val = String(req.value)
            localWrites += 1
            if (failModelWrite === "always" && req.configId === "model" && val === "m-b") {
              throw new AcpError(-32601, "set_config_option unsupported operationally", undefined, "session/set_config_option", antigravityDialect)
            }
            if (failModelWrite === "drop-once" && localWrites === 1 && req.configId === "model" && val === "m-b") {
              alive = false
              throw new AcpError(-32603, "temporary transport drop", undefined, "session/set_config_option", antigravityDialect)
            }
            if (req.configId === "model") sharedModel.value = val
            const nextWire = wireOptionsFor(sharedModel.value)
            ctx?.observe?.({ configOptions: nextWire })
            events.onUpdate?.(sessionId, { sessionUpdate: "config_option_update", configOptions: nextWire }, {})
            return optionsFor(sharedModel.value)
          },
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "ok", thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => { alive = false },
        },
        close: async () => { alive = false },
      }
    }

    const oldModel = { value: "m-a" }
    const newModel = { value: "m-a" }
    const workdir = tempDir()
    const seq = simulatedNativeIds(antigravityProfile.provider)

    // Turn 1 binds child under oldIdentity on m-a, then driver1 closes (cold restart boundary).
    const driver1 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: workdir,
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => makeSession(oldIdentity, input.events, "never", oldModel),
    })
    const t1 = await collect(
      (await driver1.doStream(seq.call({ headers: { ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-a" }, prompt: [userMsg("u1")] }))).stream,
    )
    expect(t1.at(-1)?.type).toBe("finish")
    await driver1.close()

    // Turn 2 on cold-restarted driver2: initial attach pins /old/agy; operational write refusal
    // recycles pinned /old/agy and spawns unpinned newSession -> /new/agy, which drops on its
    // first config write and reconnects pinned to /new/agy (never /old/agy).
    const driver2 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: workdir,
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      assessFailure: ({ error }) =>
        error instanceof AcpError && error.code === -32603
          ? { delivery: { kind: "rejected", response: error, evidence: "rejected before mutation" }, retryAfterMs: 0 }
          : { delivery: { kind: "unknown" } },
      retryClock: { now: () => Date.now(), wait: async () => {} },
      openSession: async (input) => {
        const pin = input.launch?.identity?.path
        driver2Pins.push(pin)
        if (pin === "/old/agy") return makeSession(oldIdentity, input.events, "always", oldModel)
        if (pin === "/new/agy") return makeSession(newIdentity, input.events, "never", newModel)
        return makeSession(newIdentity, input.events, "drop-once", newModel)
      },
    })
    const t2Prompt = [userMsg("u1"), assistantMsg("ok"), userMsg("u2")]
    const t2Stamp = seq.stamp(t2Prompt, { evidence: "verified" })
    const t2Call: LanguageModelV3CallOptions = {
      headers: { ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-b" },
      prompt: t2Prompt,
      providerOptions: {
        [antigravityProfile.provider]: {
          [NATIVE_CONSUMED_KEY]: {
            ...t2Stamp,
            history: [
              { id: t2Stamp.rows[0]!.id, kind: "user", text: "u1" },
              { id: t2Stamp.rows[1]!.id, kind: "assistant", text: "ok" },
            ],
          },
        },
      },
    }
    const t2 = await collect((await driver2.doStream(t2Call)).stream)
    await driver2.close()
    expect(t2.at(-1)?.type).toBe("finish")
    // BUG-4: cold model switch rotates directly via unpinned newSession (never loading /old/agy),
    // drops on first config write, and reconnects pinned to /new/agy.
    expect(driver2Pins).toEqual([undefined, "/new/agy"])

    // Same-Harness canonical replacement MUST preserve prior trajectory under switched-out/ (Finding #10).
    const switchedOutKeys = [...store.data.keys()].filter((k) => k.startsWith("switched-out/"))
    expect(switchedOutKeys).toHaveLength(1)
    expect(switchedOutKeys[0]).toContain("f-sess-1")
  })

  test("Finding #10: Decision 178 strictly refuses post-model-write unadvertised effort and -32602 with best-effort model rollback and zero session/new fallback", async () => {
    const store = memoryStore()
    let newSessionCount = 0
    const writes: Array<{ configId: string; value: string }> = []
    let currentModel = "m-a"
    let rejectThinking32602 = false

    const configOptsFor = (model: string) =>
      model === "m-a"
        ? [
            { configId: "model", name: "Model", category: "model", type: "select" as const, currentValue: "m-a", options: [{ value: "m-a", name: "A" }, { value: "m-b", name: "B" }, { value: "m-c", name: "C" }] },
            { configId: "thinking_level", name: "Thinking", category: "thought_level", type: "select" as const, currentValue: "high", options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] },
          ]
        : model === "m-b"
          ? [
              { configId: "model", name: "Model", category: "model", type: "select" as const, currentValue: "m-b", options: [{ value: "m-a", name: "A" }, { value: "m-b", name: "B" }, { value: "m-c", name: "C" }] },
              { configId: "thinking_level", name: "Thinking", category: "thought_level", type: "select" as const, currentValue: "low", options: [{ value: "low", name: "low" }] },
            ]
          : [
              { configId: "model", name: "Model", category: "model", type: "select" as const, currentValue: "m-c", options: [{ value: "m-a", name: "A" }, { value: "m-b", name: "B" }, { value: "m-c", name: "C" }] },
              { configId: "thinking_level", name: "Thinking", category: "thought_level", type: "select" as const, currentValue: "low", options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] },
            ]
    const wireOptsFor = (model: string) =>
      configOptsFor(model).map((o) => ({ id: o.configId, name: o.name, category: o.category, type: o.type, currentValue: o.currentValue, options: o.options }))

    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => ({
        alive: true,
        provenance: { path: "/agy", version: "1.4.3", identity: { path: "/agy", realpath: "/agy", sha256: "3".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
        client: {
          newSession: async () => {
            newSessionCount += 1
            return { sessionId: "f-d178", configOptions: configOptsFor("m-a"), observation: { configOptions: wireOptsFor("m-a") } }
          },
          resumeSession: async () => ({ configOptions: configOptsFor(currentModel), observation: { configOptions: wireOptsFor(currentModel) } }),
          setConfigOption: async (req: { configId: string; value: string | boolean }, ctx?: { observe?: (response: unknown) => void }) => {
            const val = String(req.value)
            writes.push({ configId: req.configId, value: val })
            if (req.configId === "thinking_level" && rejectThinking32602) {
              throw new AcpError(-32602, "invalid effort for model", undefined, "session/set_config_option", antigravityDialect)
            }
            if (req.configId === "model") currentModel = val
            const nextWire = wireOptsFor(currentModel)
            ctx?.observe?.({ configOptions: nextWire })
            input.events.onUpdate?.("f-d178", { sessionUpdate: "config_option_update", configOptions: nextWire }, {})
            return configOptsFor(currentModel)
          },
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "ok", thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })

    // Turn 1 creates f-d178 on m-a#high.
    const t1 = await collect(
      (await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-a#high" }, [userMsg("u1")]))).stream,
    )
    expect(t1.at(-1)?.type).toBe("finish")
    expect(newSessionCount).toBe(1)

    // Turn 2 asks for m-b#high: after writing model=m-b, live catalog narrows thinking to ["low"] only ->
    // MUST refuse visibly (NOT fallback to session/new!) AND roll back model to m-a.
    const t2 = await collect(
      (await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-b#high" }, [userMsg("u1"), assistantMsg("ok"), userMsg("u2")]))).stream,
    )
    const err2 = t2.find((p) => p.type === "error")
    expect(String(err2?.type === "error" ? err2.error : "")).toContain("unadvertised-variant")
    expect(String(err2?.type === "error" ? err2.error : "")).toContain('rolled back to "m-a"')
    expect(newSessionCount).toBe(1)
    expect(currentModel).toBe("m-a")

    // Turn 3 asks for m-c#high: wire returns JSON-RPC -32602 on thinking write -> MUST refuse & roll back model to m-a (zero session/new).
    rejectThinking32602 = true
    const t3 = await collect(
      (await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-c#high" }, [userMsg("u1"), assistantMsg("ok"), userMsg("u3")]))).stream,
    )
    const err3 = t3.find((p) => p.type === "error")
    expect(String(err3?.type === "error" ? err3.error : "")).toContain("rejected as invalid")
    expect(String(err3?.type === "error" ? err3.error : "")).toContain('rolled back to "m-a"')
    expect(newSessionCount).toBe(1)
    expect(currentModel).toBe("m-a")
    expect(writes).toContainEqual({ configId: "model", value: "m-a" })
  })

  test("Finding #11: carriedEffort preserves frozen thinking onto supporting target, clears onto effort-less target, and Devin facetless ID-encoded effort stays NOOP / skips missing thinking facet", async () => {
    const store = memoryStore()
    const writes: Array<{ configId: string; value: string }> = []
    let currentModel = "m-a"
    let currentThinking: string | undefined = "high"

    const wireOptsFor = (model: string, thinking: string | undefined) => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: "m-a", name: "A" }, { value: "m-b", name: "B" }, { value: "m-plain", name: "Plain" }] },
      ...(model === "m-plain"
        ? []
        : [{ id: "thinking_level", name: "Thinking", category: "thought_level", type: "select", currentValue: thinking ?? "low", options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] }]),
    ]
    const canonOptsFor = (model: string, thinking: string | undefined) =>
      wireOptsFor(model, thinking).map((o) => ({ configId: o.id, name: o.name, category: o.category, type: "select" as const, currentValue: o.currentValue, options: o.options }))

    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => ({
        alive: true,
        provenance: { path: "/agy", version: "1.4.3", identity: { path: "/agy", realpath: "/agy", sha256: "4".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
        client: {
          newSession: async () => ({ sessionId: "f-carry", configOptions: canonOptsFor("m-a", "high"), observation: { configOptions: wireOptsFor("m-a", "high") } }),
          resumeSession: async () => ({ configOptions: canonOptsFor(currentModel, currentThinking), observation: { configOptions: wireOptsFor(currentModel, currentThinking) } }),
          setConfigOption: async (req: { configId: string; value: string | boolean }, ctx?: { observe?: (response: unknown) => void }) => {
            const val = String(req.value)
            writes.push({ configId: req.configId, value: val })
            if (req.configId === "model") {
              currentModel = val
              // Simulate vendor resetting thinking to "low" on model switch so carriedEffort must actively re-apply "high".
              currentThinking = val === "m-plain" ? undefined : "low"
            } else {
              currentThinking = val
            }
            const nextWire = wireOptsFor(currentModel, currentThinking)
            ctx?.observe?.({ configOptions: nextWire })
            input.events.onUpdate?.("f-carry", { sessionUpdate: "config_option_update", configOptions: nextWire }, {})
            return canonOptsFor(currentModel, currentThinking)
          },
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "ok", thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })

    // Turn 1 binds on m-a#high.
    await collect((await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-a#high" }, [userMsg("u1")]))).stream)
    // Turn 2 switches bare to m-b (target choices unknown pre-switch): carriedEffort re-applies "high" after model write!
    const t2 = await collect((await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-b" }, [userMsg("u1"), assistantMsg("ok"), userMsg("u2")]))).stream)
    expect(t2.at(-1)?.type).toBe("finish")
    expect(writes).toContainEqual({ configId: "model", value: "m-b" })
    expect(writes).toContainEqual({ configId: "thinking_level", value: "high" })
    expect(currentThinking).toBe("high")

    // Turn 3 switches bare to effort-less m-plain: clears thinking cleanly without failing!
    const t3 = await collect((await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-plain" }, [userMsg("u1"), assistantMsg("ok"), userMsg("u2"), assistantMsg("ok"), userMsg("u3")]))).stream)
    expect(t3.at(-1)?.type).toBe("finish")
    expect(currentModel).toBe("m-plain")
    const bindingAfterPlain = store.data.get(`bindings/${CHILD}`) as { currentApplied?: { thinkingCleared?: boolean } }
    expect(bindingAfterPlain.currentApplied?.thinkingCleared).toBe(true)

    // Devin facetless ID-encoded effort parity: swe-2-high -> swe-2#high is NOOP, swe-2-medium -> swe-2#high switches model only (zero thinking write).
    const devinStore = memoryStore()
    const devinWrites: Array<{ configId: string; value: string }> = []
    let devinModel = "swe-2-medium"
    const devinOpts = (model: string) => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: "swe-2-medium", name: "SWE-2 Medium" }, { value: "swe-2-high", name: "SWE-2 High" }] },
    ]
    const devinDriver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: devinProfile,
      cwd: tempDir(),
      storage: devinStore,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => ({
        alive: true,
        provenance: { path: "/devin", version: null, identity: { path: "/devin", realpath: "/devin", sha256: "5".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
        client: {
          newSession: async () => ({ sessionId: "f-devin-id", configOptions: devinOpts("swe-2-medium").map((o) => ({ ...o, configId: o.id, type: "select" as const })), observation: { configOptions: devinOpts("swe-2-medium") } }),
          resumeSession: async () => ({ configOptions: devinOpts(devinModel).map((o) => ({ ...o, configId: o.id, type: "select" as const })), observation: { configOptions: devinOpts(devinModel) } }),
          setConfigOption: async (req: { configId: string; value: string | boolean }, ctx?: { observe?: (response: unknown) => void }) => {
            const val = String(req.value)
            devinWrites.push({ configId: req.configId, value: val })
            if (req.configId === "model") devinModel = val
            const next = devinOpts(devinModel)
            ctx?.observe?.({ configOptions: next })
            input.events.onUpdate?.("f-devin-id", { sessionUpdate: "config_option_update", configOptions: next }, {})
            return next.map((o) => ({ ...o, configId: o.id, type: "select" as const }))
          },
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "ok", thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })
    const devinStamp = simulatedNativeIds(devinProfile.provider).call
    const d1 = await collect((await devinDriver.doStream(devinStamp({ headers: { ...childHeaders("child-devin-id", "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-medium" }, prompt: [userMsg("d1")] }))).stream)
    expect(d1.at(-1)?.type).toBe("finish")
    const d2 = await collect((await devinDriver.doStream(devinStamp({ headers: { ...childHeaders("child-devin-id", "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2#high" }, prompt: [userMsg("d1"), assistantMsg("ok"), userMsg("d2")] }))).stream)
    expect(d2.at(-1)?.type).toBe("finish")
    expect(devinModel).toBe("swe-2-high")
    expect(devinWrites).toEqual([{ configId: "model", value: "swe-2-high" }])
    const d3 = await collect((await devinDriver.doStream(devinStamp({ headers: { ...childHeaders("child-devin-id", "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2#high" }, prompt: [userMsg("d1"), assistantMsg("ok"), userMsg("d2"), assistantMsg("ok"), userMsg("d3")] }))).stream)
    expect(d3.at(-1)?.type).toBe("finish")
    expect(devinWrites).toEqual([{ configId: "model", value: "swe-2-high" }])
  })

  test("Finding #11: cold defer-after-load re-evaluates effort against live session/load catalog before applying in place or refusing", async () => {
    const store = memoryStore()
    let loadedCount = 0
    let currentModel = "m-a"
    let currentThinking = "low"
    const wireOptsFor = (model: string, thinking: string) => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: "m-a", name: "A" }, { value: "m-b", name: "B" }] },
      { id: "thinking_level", name: "Thinking", category: "thought_level", type: "select", currentValue: thinking, options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] },
    ]
    const canonOptsFor = (model: string, thinking: string) =>
      wireOptsFor(model, thinking).map((o) => ({ configId: o.id, name: o.name, category: o.category, type: "select" as const, currentValue: o.currentValue, options: o.options }))

    const makeColdDriver = () => createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => ({
        alive: true,
        provenance: { path: "/agy", version: "1.4.3", identity: { path: "/agy", realpath: "/agy", sha256: "6".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
        client: {
          newSession: async () => ({
            sessionId: "f-cold-defer",
            configOptions: canonOptsFor("m-a", "low").slice(0, 1),
            observation: { configOptions: wireOptsFor("m-a", "low").slice(0, 1) },
          }),
          resumeSession: async () => {
            loadedCount += 1
            return { configOptions: canonOptsFor(currentModel, currentThinking), observation: { configOptions: wireOptsFor(currentModel, currentThinking) } }
          },
          setConfigOption: async (req: { configId: string; value: string | boolean }, ctx?: { observe?: (response: unknown) => void }) => {
            const val = String(req.value)
            if (req.configId === "model") currentModel = val
            else currentThinking = val
            const nextWire = wireOptsFor(currentModel, currentThinking)
            ctx?.observe?.({ configOptions: nextWire })
            input.events.onUpdate?.("f-cold-defer", { sessionUpdate: "config_option_update", configOptions: nextWire }, {})
            return canonOptsFor(currentModel, currentThinking)
          },
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "ok", thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })

    // Lifetime 1: bind child with creationCatalog carrying model choices ONLY (no cached thinking menu).
    const first = makeColdDriver()
    const t1 = await collect((await first.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-a" }, [userMsg("u1")]))).stream)
    expect(t1.at(-1)?.type).toBe("finish")
    await first.close()

    // Lifetime 2 (cold): BUG-4 direct rotate-fresh spawns session/new directly (zero session/load) and applies m-b#high!
    const second = makeColdDriver()
    const t2 = await collect(
      (await second.doStream(
        callOptionsWithHistory(
          { ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "m-b#high" },
          [userMsg("u1"), assistantMsg("ok"), userMsg("u2")],
        ),
      )).stream,
    )
    expect(t2.at(-1)?.type).toBe("finish")
    expect(loadedCount).toBe(0)
    expect(currentModel).toBe("m-b")
    expect(currentThinking).toBe("high")
    await second.close()
  })

  test("Decision 180: named .opencode/agents/executor-2.md and configured antigravity-delegate resolve gemini-4-neon#xhigh and fail over to gemini-4-hydrogen#xhigh on out-of-credit with sticky Turn 2", async () => {
    const store = memoryStore()
    const events: Record<string, unknown>[] = []
    const selectionReceipts: NativeSelectionReceipt[] = []
    const writes: Array<{ readonly configId: string; readonly value: string }> = []
    const promptedModels: string[] = []
    let currentModel = "gemini-4-neon"
    let currentThinking = "high"
    let neonQuotaExhausted = false
    let sessionSeq = 0

    const wireOptsFor = (model: string, thinking: string) => [
      { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        ],
      },
      {
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        type: "select",
        currentValue: thinking,
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
      },
    ]
    const canonOptsFor = (model: string, thinking: string) =>
      wireOptsFor(model, thinking).map((o) => ({
        configId: o.id,
        name: o.name,
        category: o.category,
        type: "select" as const,
        currentValue: o.currentValue,
        options: o.options,
      }))

    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: store,
      bridgeJournal: (entry) => events.push(entry),
      onSelection: (receipt) => selectionReceipts.push(receipt),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => ({
        alive: true,
        provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "7".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
        client: {
          newSession: async () => {
            const sid = `f-agy-d180-${++sessionSeq}`
            currentModel = "gemini-4-neon"
            currentThinking = "high"
            return {
              sessionId: sid,
              configOptions: canonOptsFor(currentModel, currentThinking),
              observation: { configOptions: wireOptsFor(currentModel, currentThinking), vendorCatalog: AGY_1_5_22_VENDOR_CATALOG },
            }
          },
          resumeSession: async () => ({
            configOptions: canonOptsFor(currentModel, currentThinking),
            observation: { configOptions: wireOptsFor(currentModel, currentThinking), vendorCatalog: AGY_1_5_22_VENDOR_CATALOG },
          }),
          setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (response: unknown) => void }) => {
            const val = String(req.value)
            writes.push({ configId: req.configId, value: val })
            if (req.configId === "model") {
              currentModel = val
              currentThinking = "high"
            } else {
              currentThinking = val
            }
            const nextWire = wireOptsFor(currentModel, currentThinking)
            ctx?.observe?.({ configOptions: nextWire })
            input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: nextWire }, {})
            return canonOptsFor(currentModel, currentThinking)
          },
          prompt: async (req: { sessionId: string }) => {
            promptedModels.push(`${currentModel}#${currentThinking}`)
            if (neonQuotaExhausted && currentModel === "gemini-4-neon") {
              throw new AcpError(-32603, "You have exhausted your quota on this model.", undefined, "session/prompt", antigravityDialect)
            }
            input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `served-by:${currentModel}#${currentThinking}` } }, {})
            return { kind: "dispatched" as const }
          },
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: `served-by:${currentModel}#${currentThinking}`, thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })
    drivers.push(driver)

    const observer = createNativeSelectionObserver({
      harness: antigravityProfile.id,
      provider: antigravityProfile.provider,
      sessionGet: async (sessionID) => ({ id: sessionID, parentID: PARENT }),
      agentGet: async (agentID) => ({
        data: {
          id: agentID,
          mode: "subagent",
          model: hostModelRef("gemini-4-neon", "xhigh"),
        },
      }),
    })

    // 1. Named `.opencode/agents/executor-2.md` route works cleanly with model: antigravity/gemini-4-neon#xhigh.
    observer.observeSubagentBefore({ id: "call-exec2", tool: "subagent", sessionID: PARENT, input: { agent: "executor-2", prompt: "do work" } })
    observer.observeHostEvent(hostSubagentProgressEvent(PARENT, "call-exec2", CHILD))
    observer.observeModelRequest(hostModelResolveEvent(CHILD, "executor-2", "primary", hostModelRef("gemini-4-neon", "xhigh")))
    const exec2Stamp = await observer.selectionFor({ sessionID: CHILD, agent: "executor-2", model: hostModelRef("gemini-4-neon", "xhigh") })
    expect(exec2Stamp?.origin).toBe("named-agent-model")
    expect(exec2Stamp?.resolved).toBe("antigravity/gemini-4-neon#xhigh")

    const exec2Call = callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("u1")])
    stampNativeSelection(exec2Call.providerOptions!["antigravity"]!, exec2Stamp!)
    const p1 = await collect((await driver.doStream(exec2Call)).stream)
    expect(p1.at(-1)?.type).toBe("finish")
    expect(promptedModels).toEqual(["gemini-4-neon#xhigh"])
    expect(selectionReceipts.at(-1)?.confirmed).toMatchObject({
      model: { applied: "gemini-4-neon", appliedState: "confirmed" },
      effort: { applied: "xhigh", appliedState: "confirmed" },
    })

    // 2. Configured `antigravity-delegate` on `gemini-4-neon#xhigh` hits out-of-credit -> fails over once to `gemini-4-hydrogen#xhigh`.
    neonQuotaExhausted = true
    writes.length = 0
    promptedModels.length = 0
    observer.observeSubagentBefore({ id: "call-agydel", tool: "subagent", sessionID: PARENT, input: { agent: "antigravity-delegate", prompt: "run failover" } })
    observer.observeHostEvent(hostSubagentProgressEvent(PARENT, "call-agydel", CHILD2))
    observer.observeModelRequest(hostModelResolveEvent(CHILD2, "antigravity-delegate", "primary", hostModelRef("gemini-4-neon", "xhigh")))
    const delStamp = await observer.selectionFor({ sessionID: CHILD2, agent: "antigravity-delegate", model: hostModelRef("gemini-4-neon", "xhigh") })
    expect(delStamp?.origin).toBe("named-agent-model")

    const delCall1 = callOptions({ ...childHeaders(CHILD2, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("f1")])
    stampNativeSelection(delCall1.providerOptions!["antigravity"]!, delStamp!)
    const f1 = await collect((await driver.doStream(delCall1)).stream)
    expect(f1.at(-1)?.type).toBe("finish")
    expect(promptedModels).toEqual(["gemini-4-neon#xhigh", "gemini-4-hydrogen#xhigh"])
    expect(writes).toEqual([
      { configId: "thought_level", value: "xhigh" },
      { configId: "model", value: "gemini-4-hydrogen" },
      { configId: "thought_level", value: "xhigh" },
    ])
    const f1Text = f1.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("\n")
    expect(f1Text).toContain("served-by:gemini-4-hydrogen#xhigh")
    expect(f1Text).toContain('[failover] model "gemini-4-neon#xhigh" reported quota/credit exhaustion — failed over to "gemini-4-hydrogen#xhigh"')
    expect(events.some((e) => e.event === "quota-failover" && e.outcome === "applied" && e.to === "gemini-4-hydrogen#xhigh")).toBe(true)

    const savedBinding = readSessionBindingDocument(store.data.get(`bindings/${CHILD2}`))
    expect(savedBinding.kind).toBe("ok")
    if (savedBinding.kind === "ok" && savedBinding.binding.kind === "owned-trajectory") {
      expect(savedBinding.binding.quotaFailover).toEqual({ from: "gemini-4-neon#xhigh", to: "gemini-4-hydrogen#xhigh" })
      expect(savedBinding.binding.currentApplied?.model).toBe("gemini-4-hydrogen")
      expect(savedBinding.binding.currentApplied?.thinking).toBe("xhigh")
    }

    // 3. Turn 2 continuation forwarding `creationTransportRef` (`gemini-4-neon#xhigh`) stays on `gemini-4-hydrogen#xhigh` with ZERO config writes.
    writes.length = 0
    promptedModels.length = 0
    const delCall2 = callOptions(
      { ...childHeaders(CHILD2, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" },
      [userMsg("f1"), assistantMsg("served-by:gemini-4-hydrogen#xhigh"), userMsg("f2")],
    )
    const f2 = await collect((await driver.doStream(delCall2)).stream)
    expect(f2.at(-1)?.type).toBe("finish")
    expect(writes).toEqual([])
    expect(promptedModels).toEqual(["gemini-4-hydrogen#xhigh"])
  })

  test("Decision 180: quota stopReason fails over for subagent, already-hydrogen never loops, and root sessions never auto-failover", async () => {
    const store = memoryStore()
    let currentModel = "gemini-4-neon"
    let currentThinking = "high"
    let hydrogenAlsoOutOfCredit = false
    const promptedModels: string[] = []
    let sessionSeq = 0

    const wireOptsFor = (model: string, thinking: string) => [
      { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        ],
      },
      {
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        type: "select",
        currentValue: thinking,
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
      },
    ]
    const canonOptsFor = (model: string, thinking: string) =>
      wireOptsFor(model, thinking).map((o) => ({
        configId: o.id,
        name: o.name,
        category: o.category,
        type: "select" as const,
        currentValue: o.currentValue,
        options: o.options,
      }))

    const makeOpenSession = (): Parameters<typeof createNativeDelegationDriver>[0]["openSession"] => async (input) => ({
      alive: true,
      provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
      capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
      client: {
        newSession: async () => {
          const sid = `f-d180-neg-${++sessionSeq}`
          currentModel = "gemini-4-neon"
          currentThinking = "high"
          return {
            sessionId: sid,
            configOptions: canonOptsFor(currentModel, currentThinking),
            observation: { configOptions: wireOptsFor(currentModel, currentThinking), vendorCatalog: AGY_1_5_22_VENDOR_CATALOG },
          }
        },
        resumeSession: async () => ({
          configOptions: canonOptsFor(currentModel, currentThinking),
          observation: { configOptions: wireOptsFor(currentModel, currentThinking), vendorCatalog: AGY_1_5_22_VENDOR_CATALOG },
        }),
        setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (response: unknown) => void }) => {
          const val = String(req.value)
          if (req.configId === "model") currentModel = val
          else currentThinking = val
          const nextWire = wireOptsFor(currentModel, currentThinking)
          ctx?.observe?.({ configOptions: nextWire })
          input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: nextWire }, {})
          return canonOptsFor(currentModel, currentThinking)
        },
        prompt: async (req: { sessionId: string }) => {
          promptedModels.push(`${currentModel}#${currentThinking}`)
          if (currentModel === "gemini-4-hydrogen" && hydrogenAlsoOutOfCredit) {
            throw new AcpError(-32603, "INSUFFICIENT_G1_CREDITS_BALANCE: Out of credits", undefined, "session/prompt", antigravityDialect)
          }
          if (currentModel === "gemini-4-hydrogen") {
            input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hydrogen-ok" } }, {})
          }
          return { kind: "dispatched" as const }
        },
        nextUpdate: async () => { throw new Error("unused") },
        settleTurn: async () => {
          if (currentModel === "gemini-4-neon") {
            return { state: "idle" as const, stopReason: "QUOTA_EXHAUSTED", observation: { text: "", thoughts: "" } }
          }
          return { state: "idle" as const, stopReason: "end_turn", observation: { text: "hydrogen-ok", thoughts: "" } }
        },
        cancelSession: async () => {},
        close: async () => {},
      },
      close: async () => {},
    })

    // A. Subagent stopReason: "QUOTA_EXHAUSTED" -> fails over once to gemini-4-hydrogen#xhigh.
    const childDriver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpenSession(),
    })
    drivers.push(childDriver)

    const r1 = await collect((await childDriver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("q1")]))).stream)
    expect(r1.at(-1)?.type).toBe("finish")
    expect(promptedModels).toEqual(["gemini-4-neon#xhigh", "gemini-4-hydrogen#xhigh"])

    // B. Loop prevention: subagent already on gemini-4-hydrogen#xhigh hitting out-of-credit surfaces error immediately without looping.
    hydrogenAlsoOutOfCredit = true
    promptedModels.length = 0
    const r2 = await collect((await childDriver.doStream(callOptions({ ...childHeaders(CHILD2, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen#xhigh" }, [userMsg("q2")]))).stream)
    const r2Err = r2.find((part) => part.type === "error")
    expect(r2Err?.type).toBe("error")
    expect(promptedModels).toEqual(["gemini-4-hydrogen#xhigh"])

    // C. Root session negative control: root session never auto-failovers on quota exhaustion.
    hydrogenAlsoOutOfCredit = false
    promptedModels.length = 0
    const rootDriver = createNativeDelegationDriver({
      sessionParentage: async () => ({ kind: "root" as const }),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: memoryStore(),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpenSession(),
    })
    drivers.push(rootDriver)
    const rootSessionID = "ses_agyroot000000000000001"
    const r3 = await collect((await rootDriver.doStream(callOptions({ ...childHeaders(rootSessionID, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("root-q1")]))).stream)
    const r3Err = r3.find((part) => part.type === "error")
    expect(r3Err?.type).toBe("error")
    expect(promptedModels).toEqual(["gemini-4-neon#xhigh"])
  })
})

describe("M2 remediation: root pending-switch guard, Hydrogen startup edge, post-work quota stop, side-effects/acceptance, cancel race, reconnect cursor, and pre-execution rejection recovery", () => {
  const assistantMsg = (text: string): LanguageModelV3Message => ({ role: "assistant", content: [{ type: "text", text }] })
  const devinStamped = simulatedNativeIds("devin")
  const makeWireOpts = (model: string, thinking: string) => [
    { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
    },
    {
      id: "thought_level",
      name: "Thought Level",
      category: "thought_level",
      type: "select",
      currentValue: thinking,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "XHigh" },
      ],
    },
  ]
  const toCanonOpts = (wire: ReturnType<typeof makeWireOpts>) =>
    wire.map((o) => ({
      configId: o.id,
      name: o.name,
      category: o.category,
      type: "select" as const,
      currentValue: o.currentValue,
      options: o.options,
    }))

  test("Item #8A: root cross-harness and same-harness pending-switch replacements never fail over on quota errors or quota stopReason", async () => {
    const ROOT_ID = "ses_agyrootswitch0000000001"
    for (const mode of ["cross-init", "cross-prompt", "cross-stop", "fallback-init", "fallback-prompt"] as const) {
      const store = memoryStore()
      const writes: Array<{ configId: string; value: string }> = []
      const prompts: string[] = []
      const events: Record<string, unknown>[] = []
      const priorCanonical =
        mode.startsWith("cross-")
          ? {
              version: 1,
              harness: "devin",
              childSessionID: ROOT_ID,
              foreignSessionID: "devin-root-foreign-1",
              turn: 1,
              phase: "acknowledged",
              digest: "d1",
              sentText: "prior root turn",
              foreignAck: { turn: 1, stopReason: "end_turn" },
              consumedInputs: ["msg_root_1"],
            }
          : {
              version: 1,
              harness: "antigravity",
              childSessionID: ROOT_ID,
              foreignSessionID: "agy-root-foreign-1",
              turn: 1,
              phase: "acknowledged",
              digest: "d1",
              sentText: "prior root turn",
              foreignAck: { turn: 1, stopReason: "end_turn" },
              consumedInputs: ["msg_root_1"],
              creationAdmission: "admitted",
              creationCatalog: {
                source: "session/new",
                model: "gemini-4-carbon",
                thinking: "high",
                observedAt: "2026-12-03T00:00:00.000Z",
                choices: {
                  model: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"],
                  thinking: ["low", "medium", "high", "xhigh"],
                },
              },
              creationApplied: { model: "gemini-4-carbon", thinking: "high" },
              creationTransportRef: "gemini-4-carbon#high",
            }
      store.data.set(`root-bindings/${ROOT_ID}`, priorCanonical)

      let currentModel = "gemini-4-carbon"
      let currentThinking = "high"
      let sessionSeq = 0

      const driver = createNativeDelegationDriver({
        sessionParentage: async () => ({ kind: "root" as const }),
        profile: antigravityProfile,
        cwd: tempDir(),
        storage: store,
        bridgeJournal: (entry) => events.push(entry),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async () => ({
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const sid = `f-rootsw-${++sessionSeq}`
              currentModel = "gemini-4-carbon"
              currentThinking = "high"
              const wire = makeWireOpts(currentModel, currentThinking)
              return { sessionId: sid, configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            resumeSession: async () => {
              const wire = makeWireOpts(currentModel, currentThinking)
              return { configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              const val = String(req.value)
              writes.push({ configId: req.configId, value: val })
              if ((mode === "fallback-init" || mode === "fallback-prompt") && sessionSeq === 0 && req.configId === "model" && val === "gemini-4-neon") {
                throw new Error("temporary in-place reject triggering fallback")
              }
              if ((mode === "cross-init" || mode === "fallback-init") && sessionSeq >= 1 && req.configId === "model" && val === "gemini-4-neon") {
                throw new AcpError(-32603, "OUT_OF_CREDITS", undefined, "session/set_config_option", antigravityDialect)
              }
              if (req.configId === "model") currentModel = val
              else currentThinking = val
              const wire = makeWireOpts(currentModel, currentThinking)
              ctx?.observe?.({ configOptions: wire })
              return toCanonOpts(wire)
            },
            prompt: async () => {
              prompts.push(`${currentModel}#${currentThinking}`)
              if (mode === "cross-prompt" || mode === "fallback-prompt") {
                throw new AcpError(-32603, "INSUFFICIENT_G1_CREDITS_BALANCE: Out of credits", undefined, "session/prompt", antigravityDialect)
              }
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({
              state: "idle" as const,
              stopReason: mode === "cross-stop" ? "QUOTA_EXHAUSTED" : "end_turn",
              observation: { text: "", thoughts: "" },
            }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const history = [userMsg("prior root turn"), assistantMsg("ok"), userMsg("switch root turn")]
      const baseStamp = stamped.stamp(history, { ids: ["msg_root_1", "msg_root_2", "msg_root_3"] })
      const call: LanguageModelV3CallOptions = {
        prompt: history,
        headers: { ...childHeaders(ROOT_ID, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" },
        providerOptions: {
          antigravity: {
            [NATIVE_CONSUMED_KEY]: {
              ...baseStamp,
              history: [
                { id: "msg_root_1", kind: "user", text: "prior root turn" },
                { id: "msg_root_2", kind: "assistant", text: "ok" },
              ],
            },
          },
        },
      }
      const parts = await collect((await driver.doStream(call)).stream)
      expect(errorText(parts)).toContain(
        mode.endsWith("-stop") ? "QUOTA_EXHAUSTED" : mode.endsWith("-init") ? "OUT_OF_CREDITS" : "Out of credits",
      )
      expect(events.some((e) => e.event === "quota-failover")).toBe(false)
      expect(writes.some((w) => w.value === "gemini-4-hydrogen")).toBe(false)
      expect(store.data.get(`root-bindings/${ROOT_ID}`)).toEqual(priorCanonical)
      if (mode.endsWith("-prompt") || mode.endsWith("-stop")) {
        expect(prompts).toEqual(["gemini-4-neon#xhigh"])
      } else {
        expect(prompts).toEqual([])
      }
    }
  })

  test("Item #8B: Hydrogen startup edge recovers when session/new starts on gemini-4-hydrogen (high or xhigh) and Neon fails quota", async () => {
    for (const startupThinking of ["high", "xhigh"] as const) {
      const store = memoryStore()
      const writes: Array<{ configId: string; value: string }> = []
      const promptedModels: string[] = []
      const events: Record<string, unknown>[] = []
      let currentModel = "gemini-4-hydrogen"
      let currentThinking: string = startupThinking

      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(PARENT),
        profile: antigravityProfile,
        cwd: tempDir(),
        storage: store,
        bridgeJournal: (entry) => events.push(entry),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => ({
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              currentModel = "gemini-4-hydrogen"
              currentThinking = startupThinking
              const wire = makeWireOpts(currentModel, currentThinking)
              return { sessionId: `f-h2-start-${startupThinking}`, configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            resumeSession: async () => {
              const wire = makeWireOpts(currentModel, currentThinking)
              return { configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              const val = String(req.value)
              writes.push({ configId: req.configId, value: val })
              if (req.configId === "model" && val === "gemini-4-neon") {
                throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/set_config_option", antigravityDialect)
              }
              if (req.configId === "model") currentModel = val
              else currentThinking = val
              const wire = makeWireOpts(currentModel, currentThinking)
              ctx?.observe?.({ configOptions: wire })
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
              return toCanonOpts(wire)
            },
            prompt: async (req: { sessionId: string }) => {
              promptedModels.push(`${currentModel}#${currentThinking}`)
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok-${currentModel}` } }, {})
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: `ok-${currentModel}`, thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const c1 = callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("t1")])
      const p1 = await collect((await driver.doStream(c1)).stream)
      expect(p1.at(-1)?.type).toBe("finish")
      expect(promptedModels).toEqual(["gemini-4-hydrogen#xhigh"])
      if (startupThinking === "high") {
        expect(writes).toEqual([
          { configId: "model", value: "gemini-4-neon" },
          { configId: "thought_level", value: "xhigh" },
        ])
      } else {
        expect(writes).toEqual([{ configId: "model", value: "gemini-4-neon" }])
      }
      const saved = readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))
      expect(saved.kind).toBe("ok")
      if (saved.kind === "ok" && saved.binding.kind === "owned-trajectory") {
        expect(saved.binding.quotaFailover).toEqual({ from: "gemini-4-neon#xhigh", to: "gemini-4-hydrogen#xhigh" })
        expect(saved.binding.creationApplied?.receipts?.model).toMatchObject({ applied: "gemini-4-hydrogen", appliedState: "confirmed" })
        expect(saved.binding.creationApplied?.receipts?.thinking).toMatchObject({ applied: "xhigh", appliedState: "confirmed" })
      }
      expect(events.some((e) => e.event === "quota-failover" && e.stage === "init" && e.outcome === "applied")).toBe(true)

      writes.length = 0
      promptedModels.length = 0
      const c2 = callOptions(
        { ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" },
        [userMsg("t1"), assistantMsg("ok-gemini-4-hydrogen"), userMsg("t2")],
      )
      const p2 = await collect((await driver.doStream(c2)).stream)
      expect(p2.at(-1)?.type).toBe("finish")
      expect(writes).toEqual([])
      expect(promptedModels).toEqual(["gemini-4-hydrogen#xhigh"])
    }

    // Negative control: requested = gemini-4-hydrogen#xhigh hitting quota during init surfaces error without looping.
    const negStore = memoryStore()
    let negWrites = 0
    const negDriver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: negStore,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async () => ({
        alive: true,
        provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
        client: {
          newSession: async () => {
            const wire = makeWireOpts("gemini-4-hydrogen", "high")
            return { sessionId: "f-h2-neg", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
          },
          resumeSession: async () => ({ configOptions: [] }),
          setConfigOption: async () => {
            negWrites += 1
            throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/set_config_option", antigravityDialect)
          },
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "", thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })
    drivers.push(negDriver)
    const negParts = await collect((await negDriver.doStream(callOptions({ ...childHeaders(CHILD2, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen#xhigh" }, [userMsg("neg")]))).stream)
    expect(negParts.find((p) => p.type === "error")).toBeDefined()
    expect(negWrites).toBe(1)
  })

  test("Item #9 integration: non-Antigravity profile returning QUOTA_EXHAUSTED stopReason surfaces StopReasonViolationError", async () => {
    const store = memoryStore()
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: devinProfile,
      cwd: tempDir(),
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async () => ({
        alive: true,
        provenance: { path: "/devin", version: "1", identity: { path: "/devin", realpath: "/devin", sha256: "7".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
        client: {
          newSession: async () => ({
            sessionId: "f-devin-stop",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            configOptions: [],
          }),
          resumeSession: async () => ({ configOptions: [] }),
          setMode: async () => ({}),
          setConfigOption: async () => [],
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "QUOTA_EXHAUSTED", observation: { text: "", thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })
    drivers.push(driver)
    const devinPrompt = [userMsg("devin-stop")]
    const parts = await collect((await driver.doStream({
      prompt: devinPrompt,
      headers: childHeaders(CHILD, "primary"),
      providerOptions: devinStamped.providerOptions(devinPrompt),
    })).stream)
    const errPart = parts.find((p) => p.type === "error")
    expect(errPart?.type).toBe("error")
    expect(errPart?.type === "error" && errPart.error instanceof Error ? errPart.error.name : "").toBe("StopReasonViolationError")
  })

  test("Item #10: post-work QUOTA_EXHAUSTED stopReason surfaces terminal quota AcpError without failover or StopReasonViolationError", async () => {
    const store = memoryStore()
    const writes: Array<{ configId: string; value: string }> = []
    let promptCalls = 0
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => ({
        alive: true,
        provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
        client: {
          newSession: async () => {
            const wire = makeWireOpts("gemini-4-neon", "xhigh")
            return { sessionId: "f-postwork-stop", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
          },
          resumeSession: async () => ({ configOptions: [] }),
          setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
            writes.push({ configId: req.configId, value: String(req.value) })
            const wire = makeWireOpts(String(req.value), "xhigh")
            ctx?.observe?.({ configOptions: wire })
            return toCanonOpts(wire)
          },
          prompt: async (req: { sessionId: string }) => {
            promptCalls += 1
            input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial answer before quota" } }, {})
            return { kind: "dispatched" as const }
          },
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "QUOTA_EXHAUSTED", observation: { text: "partial answer before quota", thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })
    drivers.push(driver)

    const parts = await collect((await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("post-work-stop")]))).stream)
    const errPart = parts.find((p) => p.type === "error")
    expect(errPart?.type).toBe("error")
    if (errPart?.type === "error") {
      expect(errPart.error).toBeInstanceOf(AcpError)
      if (errPart.error instanceof AcpError) {
        expect(errPart.error.failureClass).toBe("quota")
      }
      expect((errPart.error as Error).name).not.toBe("StopReasonViolationError")
    }
    expect(promptCalls).toBe(1)
    expect(writes).toEqual([])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ phase: "sent", turn: 1 })
  })

  test("Item #10: metadata/empty updates allow failover (and reset usage), while every substantive side-effect/acceptance update blocks failover", async () => {
    // Positive: metadata + empty updates before quota -> failover succeeds & usage resets.
    {
      const store = memoryStore()
      let currentModel = "gemini-4-neon"
      let currentThinking = "xhigh"
      let attempt = 0
      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(PARENT),
        profile: antigravityProfile,
        cwd: tempDir(),
        storage: store,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => ({
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const wire = makeWireOpts(currentModel, currentThinking)
              return { sessionId: "f-meta-ok", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            resumeSession: async () => ({ configOptions: [] }),
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              if (req.configId === "model") currentModel = String(req.value)
              else currentThinking = String(req.value)
              const wire = makeWireOpts(currentModel, currentThinking)
              ctx?.observe?.({ configOptions: wire })
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
              return toCanonOpts(wire)
            },
            prompt: async (req: { sessionId: string }) => {
              attempt += 1
              if (attempt === 1) {
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: makeWireOpts(currentModel, currentThinking) }, {})
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "current_mode_update", currentModeId: "default" }, {})
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] }, {})
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "usage_update", used: 999 }, { inputTokens: 999, outputTokens: 50 })
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "session_info_update", title: "init" }, {})
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "notice", text: "notice" }, {})
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } }, {})
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } }, {})
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "" } }, {})
                throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
              }
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-after-meta" } }, {})
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "ok-after-meta", thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const parts = await collect((await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("meta-only")]))).stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish?.type).toBe("finish")
      expect(attempt).toBe(2)
      if (finish?.type === "finish") {
        expect(finish.usage.inputTokens.total).toBeUndefined()
      }
    }

    // Negative matrix: each real side-effect / acceptance update blocks failover.
    const blockers = [
      "thought",
      "user-echo",
      "deferred-edit",
      "plan",
      "subagent",
      "permission",
      "fs-read",
      "fs-write",
    ] as const

    for (const blocker of blockers) {
      const dir = tempDir()
      writeFileSync(join(dir, "sample.txt"), "hello\n")
      const store = memoryStore()
      let promptCalls = 0
      let failoverWrites = 0
      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(PARENT),
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        assertPermission: async () => {},
        permissionBridge: {
          ask: async (q) => ({ kind: "decided", id: q.id, effect: "allow", source: "user" }),
        },
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => ({
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const wire = makeWireOpts("gemini-4-neon", "xhigh")
              return { sessionId: `f-block-${blocker}`, configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            resumeSession: async () => ({ configOptions: [] }),
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              failoverWrites += 1
              const wire = makeWireOpts(String(req.value), "xhigh")
              ctx?.observe?.({ configOptions: wire })
              return toCanonOpts(wire)
            },
            prompt: async (req: { sessionId: string }) => {
              promptCalls += 1
              if (blocker === "thought") {
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "reasoning..." } }, {})
              } else if (blocker === "user-echo") {
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "user-prompt" } }, {})
              } else if (blocker === "deferred-edit") {
                input.events.onUpdate?.(req.sessionId, {
                  sessionUpdate: "tool_call",
                  toolCallId: "edit-call-1",
                  name: "edit_file",
                  kind: "edit",
                  status: "in_progress",
                  rawInput: { file_path: join(dir, "sample.txt"), old_string: "hello", new_string: "world" },
                }, { toolName: "edit_file" })
              } else if (blocker === "plan") {
                input.events.onUpdate?.(req.sessionId, {
                  sessionUpdate: "plan",
                  entries: [{ content: "step 1", priority: "high", status: "pending" }],
                }, {})
              } else if (blocker === "subagent") {
                input.events.onUpdate?.(req.sessionId, {
                  sessionUpdate: "tool_call",
                  toolCallId: "sub-call-1",
                  name: "invoke_subagent",
                  kind: "other",
                  status: "in_progress",
                  rawInput: { description: "helper", prompt: "go" },
                }, { toolName: "invoke_subagent", subagentId: "sub-child-1", subagentStarted: { agentId: "sub-child-1", title: "helper" } })
              } else if (blocker === "permission") {
                await input.events.onPermission?.({
                  sessionId: req.sessionId,
                  toolCall: { toolCallId: "perm-1", title: "Run cmd", kind: "execute", rawInput: { command: "echo ok" } },
                  options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
                })
              } else if (blocker === "fs-read") {
                await input.events.onReadTextFile?.({ sessionId: req.sessionId, path: join(dir, "sample.txt") })
              } else if (blocker === "fs-write") {
                await input.events.onWriteTextFile?.({ sessionId: req.sessionId, path: join(dir, "out.txt"), content: "written" })
              }
              throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "", thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const parts = await collect((await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg(`block-${blocker}`)]))).stream)
      expect(parts.find((p) => p.type === "error")).toBeDefined()
      expect(promptCalls).toBe(1)
      expect(failoverWrites).toBe(0)
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ phase: "sent", turn: 1 })
    }
  })

  test("Item #10: per-attempt cancel race — late callbacks during failover are rejected/ignored while Attempt 2 succeeds; preemptTurn and stream.cancel abort failover cleanly without spurious session/cancel", async () => {
    // A. Late callbacks between Attempt 1 and Attempt 2 are rejected/ignored, Attempt 2 finishes cleanly.
    {
      const dir = tempDir()
      writeFileSync(join(dir, "a.txt"), "data\n")
      const store = memoryStore()
      let currentModel = "gemini-4-neon"
      let attempt = 0
      let latePermResult: unknown
      let lateReadErr: unknown
      let capturedEvents: AcpEvents | undefined
      let enterSetConfig = () => {}
      const inFailoverWrite = new Promise<void>((resolve) => { enterSetConfig = resolve })
      let releaseSetConfig = () => {}
      const heldSetConfig = new Promise<void>((resolve) => { releaseSetConfig = resolve })

      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(PARENT),
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        assertPermission: async () => {},
        permissionBridge: {
          ask: async (q) => ({ kind: "decided", id: q.id, effect: "allow", source: "user" }),
        },
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => {
          capturedEvents = input.events
          return {
            alive: true,
            provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
            capabilities: { clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
            client: {
              newSession: async () => {
                const wire = makeWireOpts(currentModel, "xhigh")
                return { sessionId: "f-late-race", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
              },
              resumeSession: async () => ({ configOptions: [] }),
              setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
                enterSetConfig()
                await heldSetConfig
                currentModel = String(req.value)
                const wire = makeWireOpts(currentModel, "xhigh")
                ctx?.observe?.({ configOptions: wire })
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
                return toCanonOpts(wire)
              },
              prompt: async (req: { sessionId: string }) => {
                attempt += 1
                if (attempt === 1) throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "attempt2-ok" } }, {})
                return { kind: "dispatched" as const }
              },
              nextUpdate: async () => { throw new Error("unused") },
              settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "attempt2-ok", thoughts: "" } }),
              cancelSession: async () => {},
              close: async () => {},
            },
            close: async () => {},
          }
        },
      })
      drivers.push(driver)

      const { stream } = await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("race")]))
      const done = collect(stream)
      await inFailoverWrite

      // Fire late callbacks while Attempt 1 is settled and failover setConfigOption is in flight:
      capturedEvents?.onUpdate?.("f-late-race", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stale-attempt1-chunk" } }, {})
      latePermResult = await capturedEvents?.onPermission?.({
        sessionId: "f-late-race",
        toolCall: { toolCallId: "late-perm", title: "Late", kind: "execute", rawInput: { command: "echo late" } },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      })
      try {
        await capturedEvents?.onReadTextFile?.({ sessionId: "f-late-race", path: join(dir, "a.txt") })
      } catch (err) {
        lateReadErr = err
      }

      releaseSetConfig()
      const parts = await done
      expect(parts.at(-1)?.type).toBe("finish")
      expect(attempt).toBe(2)
      expect(latePermResult).toEqual({ outcome: "cancelled" })
      expect(lateReadErr).toBeDefined()
      const textOut = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
      expect(textOut).toContain("attempt2-ok")
      expect(textOut).not.toContain("stale-attempt1-chunk")
    }

    // B. preemptTurn and stream.cancel during failover setConfigOption abort cleanly with zero session/cancel and zero Attempt 2.
    for (const mode of ["preempt", "stream-cancel-before-confirm", "stream-cancel-after-confirm"] as const) {
      const store = memoryStore()
      let currentModel = "gemini-4-neon"
      let attempt = 0
      let cancelCalls = 0
      let enterHook = () => {}
      const hookReached = new Promise<void>((resolve) => { enterHook = resolve })
      let releaseHook = () => {}
      const heldHook = new Promise<void>((resolve) => { releaseHook = resolve })

      const storageWrapped: NativeDelegationStore = {
        get: (k) => store.get(k),
        set: async (k, v) => {
          const rec = v as { quotaFailover?: unknown; phase?: string }
          if (mode === "stream-cancel-after-confirm" && rec?.quotaFailover !== undefined && rec?.phase === "sent") {
            enterHook()
            await heldHook
          }
          await store.set(k, v)
        },
        remove: (k) => store.remove(k),
      }

      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(PARENT),
        profile: antigravityProfile,
        cwd: tempDir(),
        storage: storageWrapped,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => ({
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const wire = makeWireOpts(currentModel, "xhigh")
              return { sessionId: `f-abort-${mode}`, configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            resumeSession: async () => ({ configOptions: [] }),
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              if (mode !== "stream-cancel-after-confirm") {
                enterHook()
                await heldHook
              }
              currentModel = String(req.value)
              const wire = makeWireOpts(currentModel, "xhigh")
              ctx?.observe?.({ configOptions: wire })
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
              return toCanonOpts(wire)
            },
            prompt: async () => {
              attempt += 1
              throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "", thoughts: "" } }),
            cancelSession: async () => { cancelCalls += 1 },
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const { stream } = await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("abort-fo")]))
      const reader = stream.getReader()
      await hookReached
      try {
        if (mode === "preempt") {
          const settled = await Promise.race([driver.preemptTurn!(CHILD).then(() => true), Bun.sleep(1000).then(() => false)])
          expect(settled).toBe(true)
        } else if (mode === "stream-cancel-before-confirm") {
          const cancelled = await Promise.race([reader.cancel().then(() => true), Bun.sleep(1000).then(() => false)])
          expect(cancelled).toBe(true)
        } else {
          const cancelPromise = reader.cancel()
          await Bun.sleep(20)
          expect(attempt).toBe(1)
          releaseHook()
          const cancelled = await Promise.race([cancelPromise.then(() => true), Bun.sleep(1000).then(() => false)])
          expect(cancelled).toBe(true)
        }
      } finally {
        releaseHook()
        reader.releaseLock()
      }
      expect(attempt).toBe(1)
      expect(cancelCalls).toBe(0)
      const saved = readSessionBindingDocument(store.data.get(`bindings/${CHILD}`))
      expect(saved.kind).toBe("ok")
      if (saved.kind === "ok" && saved.binding.kind === "owned-trajectory") {
        expect(saved.binding.phase).toBe("bound")
        if (mode === "stream-cancel-after-confirm") {
          expect(saved.binding.currentApplied?.model).toBe("gemini-4-hydrogen")
          expect(saved.binding.quotaFailover).toEqual({ from: "gemini-4-neon#xhigh", to: "gemini-4-hydrogen#xhigh" })
        }
      }
    }
  })

  test("Item #11A: reconnect cursor.prior updates immediately on failover so mid-Attempt-2 reconnect verifies against gemini-4-hydrogen#xhigh", async () => {
    const store = memoryStore()
    let currentModel = "gemini-4-neon"
    let currentThinking = "xhigh"
    let spawnCount = 0
    let promptCalls = 0
    let loadCalls = 0
    const events: Record<string, unknown>[] = []

    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: store,
      bridgeJournal: (entry) => events.push(entry),
      assessFailure: ({ error }) => ({
        delivery: error instanceof AcpError && error.wireMessage === "transient transport blip"
          ? { kind: "rejected", response: error, evidence: "pre-exec transient blip" }
          : { kind: "unknown" },
      }),
      retryClock: { now: () => 0, wait: async () => {} },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => {
        const mySpawn = ++spawnCount
        let alive = true
        return {
          get alive() { return alive },
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const wire = makeWireOpts(currentModel, currentThinking)
              return { sessionId: "f-reconnect-cur", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            resumeSession: async () => {
              loadCalls += 1
              const wire = makeWireOpts(currentModel, currentThinking)
              return { configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              if (req.configId === "model") currentModel = String(req.value)
              else currentThinking = String(req.value)
              const wire = makeWireOpts(currentModel, currentThinking)
              ctx?.observe?.({ configOptions: wire })
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
              return toCanonOpts(wire)
            },
            prompt: async (req: { sessionId: string }) => {
              promptCalls += 1
              if (promptCalls === 1) {
                throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
              }
              if (promptCalls === 2 && mySpawn === 1) {
                alive = false
                throw new AcpError(-32099, "transient transport blip", undefined, "session/prompt", antigravityDialect)
              }
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reconnected-ok" } }, {})
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "reconnected-ok", thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }
      },
    })
    drivers.push(driver)

    const parts = await collect((await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("reconnect-cursor")]))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(spawnCount).toBe(2)
    expect(loadCalls).toBe(1)
    expect(promptCalls).toBe(3)
    expect(events.some((e) => e.event === "continuation-drift" && e.verdict === "refused")).toBe(false)
  })

  test("Item #11B: wire-proven pre-execution rejections restore prior cleanly (single-hop, second-hop, stopReason) while post-thought rejections preserve phase: sent", async () => {
    // 1. Root quota AcpError & child already-hydrogen quota stopReason restore prior instead of stranding phase: "sent".
    for (const variant of ["root-acp-error", "child-hydrogen-stop-reason", "second-hop-quota-stop"] as const) {
      const store = memoryStore()
      let currentModel = variant === "child-hydrogen-stop-reason" ? "gemini-4-hydrogen" : "gemini-4-neon"
      let currentThinking = "xhigh"
      let allowSuccess = false
      let promptCalls = 0
      const targetSessionID = variant === "root-acp-error" ? "ses_agyroot_rej00000001" : CHILD
      const bindingKey = variant === "root-acp-error" ? `root-bindings/${targetSessionID}` : `bindings/${targetSessionID}`

      const driver = createNativeDelegationDriver({
        sessionParentage: variant === "root-acp-error" ? async () => ({ kind: "root" as const }) : verifiedChildParentage(PARENT),
        profile: antigravityProfile,
        cwd: tempDir(),
        storage: store,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => ({
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const wire = makeWireOpts(currentModel, currentThinking)
              return { sessionId: `f-rej-${variant}`, configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            resumeSession: async () => {
              const wire = makeWireOpts(currentModel, currentThinking)
              return { configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              if (req.configId === "model") currentModel = String(req.value)
              else currentThinking = String(req.value)
              const wire = makeWireOpts(currentModel, currentThinking)
              ctx?.observe?.({ configOptions: wire })
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
              return toCanonOpts(wire)
            },
            prompt: async (req: { sessionId: string }) => {
              promptCalls += 1
              if (!allowSuccess && variant === "root-acp-error") {
                throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
              }
              if (allowSuccess) {
                input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "follow-up-ok" } }, {})
              }
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => {
              if (!allowSuccess && (variant === "child-hydrogen-stop-reason" || variant === "second-hop-quota-stop")) {
                return { state: "idle" as const, stopReason: "QUOTA_EXHAUSTED", observation: { text: "", thoughts: "" } }
              }
              return { state: "idle" as const, stopReason: "end_turn", observation: { text: "follow-up-ok", thoughts: "" } }
            },
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const initModel = variant === "child-hydrogen-stop-reason" ? "gemini-4-hydrogen#xhigh" : "gemini-4-neon#xhigh"
      const p1 = await collect((await driver.doStream(callOptions({ ...childHeaders(targetSessionID, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: initModel }, [userMsg("try1")]))).stream)
      expect(p1.find((p) => p.type === "error")).toBeDefined()
      if (variant === "second-hop-quota-stop") {
        expect(promptCalls).toBe(2)
      } else {
        expect(promptCalls).toBe(1)
      }
      const savedAfterReject = readSessionBindingDocument(store.data.get(bindingKey))
      expect(savedAfterReject.kind).toBe("ok")
      if (savedAfterReject.kind === "ok" && savedAfterReject.binding.kind === "owned-trajectory") {
        expect(savedAfterReject.binding.phase).toBe("bound")
        expect(savedAfterReject.binding.turn).toBe(0)
        if (variant === "second-hop-quota-stop") {
          expect(savedAfterReject.binding.currentApplied?.model).toBe("gemini-4-hydrogen")
          expect(savedAfterReject.binding.quotaFailover).toEqual({ from: "gemini-4-neon#xhigh", to: "gemini-4-hydrogen#xhigh" })
        }
      }

      // Follow-up prompt proceeds cleanly without reconcileAmbiguous pause!
      allowSuccess = true
      const p2 = await collect((await driver.doStream(callOptions({ ...childHeaders(targetSessionID, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: initModel }, [userMsg("try1"), assistantMsg("error"), userMsg("try2")]))).stream)
      expect(p2.at(-1)?.type).toBe("finish")
    }

    // 2. Post-thought AcpError keeps phase: "sent" (not restored as rejected).
    {
      const store = memoryStore()
      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(PARENT),
        profile: antigravityProfile,
        cwd: tempDir(),
        storage: store,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => ({
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const wire = makeWireOpts("gemini-4-neon", "xhigh")
              return { sessionId: "f-post-thought-sent", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            resumeSession: async () => ({ configOptions: [] }),
            setConfigOption: async (_req, ctx?: { observe?: (r: unknown) => void }) => {
              const wire = makeWireOpts("gemini-4-neon", "xhigh")
              ctx?.observe?.({ configOptions: wire })
              return toCanonOpts(wire)
            },
            prompt: async (req: { sessionId: string }) => {
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "real thought" } }, {})
              throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "", thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const parts = await collect((await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("post-thought")]))).stream)
      expect(parts.find((p) => p.type === "error")).toBeDefined()
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ phase: "sent", turn: 1 })
    }
  })

  test("Item #8 regression: child sentinel model with creationPolicy thinking starting on gemini-4-hydrogen does not loop on quota", async () => {
    const store = memoryStore()
    const writes: Array<{ configId: string; value: string }> = []
    const events: Record<string, unknown>[] = []
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: store,
      creationPolicy: { thinking: "xhigh" },
      bridgeJournal: (entry) => events.push(entry),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async () => ({
        alive: true,
        provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
        client: {
          newSession: async () => {
            const wire = makeWireOpts("gemini-4-hydrogen", "high")
            return { sessionId: "f-sentinel-h2", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
          },
          resumeSession: async () => ({ configOptions: [] }),
          setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }) => {
            writes.push({ configId: req.configId, value: String(req.value) })
            throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/set_config_option", antigravityDialect)
          },
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "", thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })
    drivers.push(driver)

    const parts = await collect((await driver.doStream(callOptions({
      ...childHeaders(CHILD, "primary"),
      [NATIVE_DELEGATION_MODEL_HEADER]: antigravityProfile.sentinelModel,
    }, [userMsg("sentinel-h2-quota")]))).stream)
    expect(parts.find((p) => p.type === "error")).toBeDefined()
    expect(writes).toEqual([{ configId: "thought_level", value: "xhigh" }])
    expect(events.some((e) => e.event === "quota-failover")).toBe(false)
  })

  test("Item #10 regression: late onPermission between Attempt 1 and Attempt 2 returns cancelled without leaking turn-cancelled note into Attempt 2 output", async () => {
    const dir = tempDir()
    const store = memoryStore()
    let currentModel = "gemini-4-neon"
    let attempt = 0
    let capturedEvents: AcpEvents | undefined
    let enterSetConfig = () => {}
    const inFailoverWrite = new Promise<void>((resolve) => { enterSetConfig = resolve })
    let releaseSetConfig = () => {}
    const heldSetConfig = new Promise<void>((resolve) => { releaseSetConfig = resolve })

    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: dir,
      storage: store,
      assertPermission: async () => {},
      permissionBridge: {
        ask: async (q) => ({ kind: "decided", id: q.id, effect: "allow", source: "user" }),
      },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => {
        capturedEvents = input.events
        return {
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const wire = makeWireOpts(currentModel, "xhigh")
              return { sessionId: "f-late-note", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
            },
            resumeSession: async () => ({ configOptions: [] }),
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              enterSetConfig()
              await heldSetConfig
              currentModel = String(req.value)
              const wire = makeWireOpts(currentModel, "xhigh")
              ctx?.observe?.({ configOptions: wire })
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
              return toCanonOpts(wire)
            },
            prompt: async (req: { sessionId: string }) => {
              attempt += 1
              if (attempt === 1) throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "clean-ok" } }, {})
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "clean-ok", thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }
      },
    })
    drivers.push(driver)

    const { stream } = await driver.doStream(callOptions({ ...childHeaders(CHILD, "primary"), [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh" }, [userMsg("late-note")]))
    const done = collect(stream)
    await inFailoverWrite

    const latePermResult = await capturedEvents?.onPermission?.({
      sessionId: "f-late-note",
      toolCall: { toolCallId: "late-p-2", title: "Late", kind: "execute", rawInput: { command: "echo late" } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    })

    releaseSetConfig()
    const parts = await done
    expect(latePermResult).toEqual({ outcome: "cancelled" })
    expect(parts.at(-1)?.type).toBe("finish")
    expect(attempt).toBe(2)
    const textOut = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
    expect(textOut).toContain("clean-ok")
    expect(textOut).not.toContain("[permission]")
    expect(textOut).not.toContain("reason: turn-cancelled")
  })
})

describe("M3 remediation: positive failover effort evidence, cold defer-after-load, picker switch-back, bare switch effort sync, and busy pinned engine refusal", () => {
  const assistantMsg = (text: string): LanguageModelV3Message => ({ role: "assistant", content: [{ type: "text", text }] })
  const makeWireOpts = (model: string, thinking: string) => [
    { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
    },
    {
      id: "thought_level",
      name: "Thought Level",
      category: "thought_level",
      type: "select",
      currentValue: thinking,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "XHigh" },
      ],
    },
  ]
  const toCanonOpts = (wire: ReturnType<typeof makeWireOpts>) =>
    wire.map((o) => ({
      configId: o.id,
      name: o.name,
      category: o.category,
      type: "select" as const,
      currentValue: o.currentValue,
      options: o.options,
    }))

  test("Item #12 regression: quota failover blocks synthetic effortVocabulary fallback when vendorCatalog is absent, while admitting mixed base+SKU catalogs", async () => {
    // 1. Prompt & Init quota failover refuse cleanly without mutating model when vendorCatalog is undefined and no direct effort evidence exists for gemini-4-hydrogen.
    for (const stage of ["init", "prompt"] as const) {
      const store = memoryStore()
      const writes: Array<{ configId: string; value: string }> = []
      const events: Record<string, unknown>[] = []
      let currentModel = "gemini-4-neon"
      let currentThinking = "high"

      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(PARENT),
        profile: antigravityProfile,
        cwd: tempDir(),
        storage: store,
        bridgeJournal: (entry) => events.push(entry),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => ({
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const wire = makeWireOpts(currentModel, currentThinking)
              return { sessionId: `f-nosynth-${stage}`, configOptions: toCanonOpts(wire), observation: { configOptions: wire } }
            },
            resumeSession: async () => ({ configOptions: [] }),
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              const val = String(req.value)
              writes.push({ configId: req.configId, value: val })
              if (stage === "init" && req.configId === "thought_level" && val === "xhigh") {
                throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/set_config_option", antigravityDialect)
              }
              if (req.configId === "model") currentModel = val
              else currentThinking = val
              const wire = makeWireOpts(currentModel, currentThinking)
              ctx?.observe?.({ configOptions: wire })
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
              return toCanonOpts(wire)
            },
            prompt: async () => {
              throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "", thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const parts = await collect((await driver.doStream(callOptions({
        ...childHeaders(CHILD, "primary"),
        [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh",
      }, [userMsg("no-synth-failover")]))).stream)
      expect(parts.find((p) => p.type === "error")).toBeDefined()
      expect(writes.some((w) => w.configId === "model" && w.value === "gemini-4-hydrogen")).toBe(false)
      expect(events.some((e) => e.event === "quota-failover" && e.stage === stage && e.outcome === "unavailable")).toBe(true)
    }

    // 2. Mixed base+SKU vendorCatalog ([base, base-low, ..., base-xhigh]) admits failover to gemini-4-hydrogen#xhigh.
    {
      const store = memoryStore()
      const mixedVendor = {
        availableModelIds: [
          "gemini-4-neon",
          "gemini-4-neon-low",
          "gemini-4-neon-medium",
          "gemini-4-neon-high",
          "gemini-4-neon-xhigh",
          "gemini-4-hydrogen",
          "gemini-4-hydrogen-low",
          "gemini-4-hydrogen-medium",
          "gemini-4-hydrogen-high",
          "gemini-4-hydrogen-xhigh",
        ],
      }
      let currentModel = "gemini-4-neon"
      let currentThinking = "high"
      let attempt = 0
      const driver = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(PARENT),
        profile: antigravityProfile,
        cwd: tempDir(),
        storage: store,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => ({
          alive: true,
          provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              const wire = makeWireOpts(currentModel, currentThinking)
              return { sessionId: "f-mixed-fo", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: mixedVendor } }
            },
            resumeSession: async () => ({ configOptions: [] }),
            setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
              const val = String(req.value)
              if (req.configId === "model") currentModel = val
              else currentThinking = val
              const wire = makeWireOpts(currentModel, currentThinking)
              ctx?.observe?.({ configOptions: wire })
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
              return toCanonOpts(wire)
            },
            prompt: async (req: { sessionId: string }) => {
              attempt += 1
              if (attempt === 1) throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${currentModel}#${currentThinking}` } }, {})
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: `ok:${currentModel}#${currentThinking}`, thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const parts = await collect((await driver.doStream(callOptions({
        ...childHeaders(CHILD, "primary"),
        [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh",
      }, [userMsg("mixed-fo")]))).stream)
      expect(parts.at(-1)?.type).toBe("finish")
      expect(currentModel).toBe("gemini-4-hydrogen")
      expect(currentThinking).toBe("xhigh")
    }
  })

  test("Item #13 regression: direct child picker session.model.selected sets explicit-model, unblocks switch-back after quota failover, and cold bindings defer-after-load", async () => {
    // 1. Direct child picker session.model.selected provenance + switch-back across warm & cold restart (including creationCatalog.model === durableModel and variant-only switch-back).
    const store = memoryStore()
    const dir = tempDir()
    const sessionGetMap = new Map<string, { id: string; parentID?: string }>([
      [CHILD, { id: CHILD, parentID: PARENT }],
      ["ses_root_only", { id: "ses_root_only" }],
    ])
    const observer = createNativeSelectionObserver({
      harness: antigravityProfile.id,
      provider: antigravityProfile.provider,
      sessionGet: async (sessionID) => sessionGetMap.get(sessionID),
      agentGet: async () => ({ data: { id: "antigravity-delegate", mode: "subagent", model: hostModelRef("gemini-4-neon", "xhigh") } }),
    })

    // Root session.model.selected stays "unknown"; non-selected child turns stay "unknown".
    observer.observeHostEvent({ type: "session.model.selected", data: { sessionID: "ses_root_only", model: hostModelRef("gemini-4-neon", "xhigh") } })
    const rootStamp = await observer.selectionFor({ sessionID: "ses_root_only", agent: "build", model: hostModelRef("gemini-4-neon", "xhigh") })
    expect(rootStamp?.origin).toBe("unknown")

    let currentModel = "gemini-4-hydrogen"
    let currentThinking = "high"
    let failNeonQuota = true
    const prompted: string[] = []
    const makeOpen = (): Parameters<typeof createNativeDelegationDriver>[0]["openSession"] => async (input) => ({
      alive: true,
      provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
      capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
      client: {
        newSession: async () => {
          const wire = makeWireOpts(currentModel, currentThinking)
          return { sessionId: "f-switchback", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
        },
        resumeSession: async () => {
          const wire = makeWireOpts(currentModel, currentThinking)
          return { configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
        },
        setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
          const val = String(req.value)
          if (req.configId === "model") currentModel = val
          else currentThinking = val
          const wire = makeWireOpts(currentModel, currentThinking)
          ctx?.observe?.({ configOptions: wire })
          input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
          return toCanonOpts(wire)
        },
        prompt: async (req: { sessionId: string }) => {
          prompted.push(`${currentModel}#${currentThinking}`)
          if (failNeonQuota && currentModel === "gemini-4-neon") {
            throw new AcpError(-32603, "MODEL_QUOTA_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
          }
          input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${currentModel}#${currentThinking}` } }, {})
          return { kind: "dispatched" as const }
        },
        nextUpdate: async () => { throw new Error("unused") },
        settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: `ok:${currentModel}#${currentThinking}`, thoughts: "" } }),
        cancelSession: async () => {},
        close: async () => {},
      },
      close: async () => {},
    })

    const driver1 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: dir,
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpen(),
    })
    drivers.push(driver1)

    // Turn 1: requested gemini-4-neon#xhigh, startup creationCatalog.model === gemini-4-hydrogen, fails over to gemini-4-hydrogen#xhigh.
    const t1 = await collect((await driver1.doStream(callOptions({
      ...childHeaders(CHILD, "primary"),
      [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh",
    }, [userMsg("t1")]))).stream)
    expect(t1.at(-1)?.type).toBe("finish")
    expect(prompted).toEqual(["gemini-4-neon#xhigh", "gemini-4-hydrogen#xhigh"])

    // Turn 2 (unchanged host forwarding, origin === "unknown"): stays on gemini-4-hydrogen#xhigh.
    failNeonQuota = false
    const unknownStamp = await observer.selectionFor({ sessionID: CHILD, agent: "antigravity-delegate", model: hostModelRef("gemini-4-neon", "xhigh") })
    expect(unknownStamp?.origin).toBe("unknown")
    const t2Call = callOptions({
      ...childHeaders(CHILD, "primary"),
      [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh",
    }, [userMsg("t1"), assistantMsg("ok:gemini-4-hydrogen#xhigh"), userMsg("t2")])
    stampNativeSelection(t2Call.providerOptions!["antigravity"]!, unknownStamp!)
    const t2 = await collect((await driver1.doStream(t2Call)).stream)
    expect(t2.at(-1)?.type).toBe("finish")
    expect(prompted.at(-1)).toBe("gemini-4-hydrogen#xhigh")

    // Turn 3 (warm direct child picker selects gemini-4-neon#xhigh via session.model.selected): MUST switch back even though creationCatalog.model === durableModel ("gemini-4-hydrogen")!
    observer.observeHostEvent({ type: "session.model.selected", data: { sessionID: CHILD, model: hostModelRef("gemini-4-neon", "xhigh") } })
    observer.observeModelRequest(hostModelResolveEvent(CHILD, "antigravity-delegate", "primary", hostModelRef("gemini-4-neon", "xhigh")))
    const pickerStamp = await observer.selectionFor({ sessionID: CHILD, agent: "antigravity-delegate", model: hostModelRef("gemini-4-neon", "xhigh") })
    expect(pickerStamp?.origin).toBe("explicit-model")
    expect(decodeNativeSelectionStamp(pickerStamp).kind).toBe("ok")
    expect(decodeNativeSelectionStamp({ ...pickerStamp, evidence: [...pickerStamp!.evidence, { kind: "subagent.progress", callID: "c1", parentSessionID: PARENT, childSessionID: CHILD }] }).kind).toBe("invalid")
    expect(decodeNativeSelectionStamp({ ...pickerStamp, sessionID: "ses_other" }).kind).toBe("invalid")

    const t3Call = callOptions({
      ...childHeaders(CHILD, "primary"),
      [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh",
    }, [userMsg("t1"), assistantMsg("ok:gemini-4-hydrogen#xhigh"), userMsg("t2"), assistantMsg("ok:gemini-4-hydrogen#xhigh"), userMsg("t3")])
    stampNativeSelection(t3Call.providerOptions!["antigravity"]!, pickerStamp!)
    const t3 = await collect((await driver1.doStream(t3Call)).stream)
    expect(t3.at(-1)?.type).toBe("finish")
    expect(prompted.at(-1)).toBe("gemini-4-neon#xhigh")
    expect((store.data.get(`bindings/${CHILD}`) as { quotaFailover?: unknown }).quotaFailover).toBeUndefined()

    // Turn 4 (cold restart variant-only switch-back): bind currently on gemini-4-neon#low after an in-place change, creationCatalog.model === "gemini-4-neon", creationTransportRef === "gemini-4-neon#xhigh"; cold explicit pick of gemini-4-neon#xhigh rotates fresh cleanly with verified history!
    await driver1.close()
    const currentBinding = store.data.get(`bindings/${CHILD}`) as Record<string, unknown>
    currentModel = "gemini-4-neon"
    currentThinking = "low"
    store.data.set(`bindings/${CHILD}`, {
      ...currentBinding,
      currentTransportRef: "gemini-4-neon#low",
      creationCatalog: { source: "session/new", model: "gemini-4-neon", thinking: "high" },
      currentApplied: {
        model: "gemini-4-neon",
        thinking: "low",
        receipts: {
          model: { requested: "gemini-4-neon", applied: "gemini-4-neon", appliedState: "confirmed" },
          thinking: { requested: "low", applied: "low", appliedState: "confirmed" },
        },
      },
    })
    const driver2 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: dir,
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpen(),
    })
    drivers.push(driver2)
    observer.observeHostEvent({ type: "session.model.selected", data: { sessionID: CHILD, model: hostModelRef("gemini-4-neon", "xhigh") } })
    const coldPickerStamp = await observer.selectionFor({ sessionID: CHILD, agent: "antigravity-delegate", model: hostModelRef("gemini-4-neon", "xhigh") })
    expect(coldPickerStamp?.origin).toBe("explicit-model")
    const t4Call = callOptionsWithHistory({
      ...childHeaders(CHILD, "primary"),
      [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh",
    }, [userMsg("t1"), assistantMsg("ok:gemini-4-hydrogen#xhigh"), userMsg("t2"), assistantMsg("ok:gemini-4-hydrogen#xhigh"), userMsg("t3"), assistantMsg("ok:gemini-4-neon#xhigh"), userMsg("t4")])
    stampNativeSelection(t4Call.providerOptions!["antigravity"]!, coldPickerStamp!)
    const t4 = await collect((await driver2.doStream(t4Call)).stream)
    expect(t4.at(-1)?.type).toBe("finish")
    expect(prompted.at(-1)).toBe("gemini-4-neon#xhigh")

    // 2. Cold binding lacking catalogValues (`choices` absent) rotates fresh directly under BUG-4 without loading stale trajectory.
    const coldStore = memoryStore()
    let loadCalls = 0
    let newCalls = 0
    let coldModel = "gemini-4-neon"
    let coldThinking = "high"
    coldStore.data.set(`bindings/${CHILD}`, {
      version: 1,
      kind: "owned-trajectory",
      harness: "antigravity",
      childSessionID: CHILD,
      foreignSessionID: "f-cold-nocatalog",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      sentText: "hello",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_u1"],
      creationAdmission: "admitted",
      currentTransportRef: "gemini-4-neon#high",
      creationCatalog: { source: "session/new", model: "gemini-4-neon", thinking: "high" },
      creationApplied: {
        model: "gemini-4-neon",
        thinking: "high",
        receipts: {
          model: { requested: "gemini-4-neon", applied: "gemini-4-neon", appliedState: "confirmed" },
          thinking: { requested: "high", applied: "high", appliedState: "confirmed" },
        },
      },
    })
    const coldDriver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: coldStore,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => ({
        alive: true,
        provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
        client: {
          newSession: async () => {
            newCalls += 1
            const wire = makeWireOpts(coldModel, coldThinking)
            return { sessionId: "f-cold-rotated", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
          },
          resumeSession: async () => {
            loadCalls += 1
            const wire = makeWireOpts(coldModel, coldThinking)
            return { configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: AGY_1_5_22_VENDOR_CATALOG } }
          },
          setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
            const val = String(req.value)
            if (req.configId === "model") coldModel = val
            else coldThinking = val
            const wire = makeWireOpts(coldModel, coldThinking)
            ctx?.observe?.({ configOptions: wire })
            input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
            return toCanonOpts(wire)
          },
          prompt: async (req: { sessionId: string }) => {
            input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `cold:${coldModel}#${coldThinking}` } }, {})
            return { kind: "dispatched" as const }
          },
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: `cold:${coldModel}#${coldThinking}`, thoughts: "" } }),
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })
    drivers.push(coldDriver)

    const coldPrompt = [userMsg("hello"), assistantMsg("ack"), userMsg("switch-cold")]
    const coldParts = await collect((await coldDriver.doStream({
      headers: {
        ...childHeaders(CHILD, "primary"),
        [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon#medium",
      },
      prompt: coldPrompt,
      providerOptions: {
        [antigravityProfile.provider]: {
          [NATIVE_CONSUMED_KEY]: {
            v: 1,
            evidence: "verified",
            rows: [
              { id: "msg_u1", kind: "user", text: "hello" },
              { id: "msg_a1", kind: "other", text: "ack" },
              { id: "msg_u2", kind: "user", text: "switch-cold" },
            ],
            history: [
              { id: "msg_u1", kind: "user", text: "hello" },
              { id: "msg_a1", kind: "assistant", text: "ack" },
            ],
            system: [],
            role: { agent: "devin-delegate", system: "", updates: [] },
          },
        },
      },
    })).stream)
    expect(coldParts.at(-1)?.type).toBe("finish")
    expect(loadCalls).toBe(0)
    expect(newCalls).toBe(1)
    expect(coldModel).toBe("gemini-4-carbon")
    expect(coldThinking).toBe("medium")
  })

  test("Item #14 regression: bare model switch syncs currentApplied.thinking to postThinking.currentValue across warm continuation and cold restart", async () => {
    const store = memoryStore()
    const dir = tempDir()
    const carbonNarrowVendor = {
      availableModelIds: [
        "gemini-4-neon-low",
        "gemini-4-neon-medium",
        "gemini-4-neon-high",
        "gemini-4-neon-xhigh",
        "gemini-4-carbon-low",
        "gemini-4-carbon-medium",
        "gemini-4-hydrogen-low",
        "gemini-4-hydrogen-medium",
      ],
    }
    let currentModel = "gemini-4-neon"
    let currentThinking = "high"
    const makeOpen = (): Parameters<typeof createNativeDelegationDriver>[0]["openSession"] => async (input) => ({
      alive: true,
      provenance: { path: "/agy", version: "1.5.22", identity: { path: "/agy", realpath: "/agy", sha256: "8".repeat(64), dependencies: [] } },
      capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
      client: {
        newSession: async () => {
          const wire = makeWireOpts(currentModel, currentThinking)
          return { sessionId: "f-bare-sync", configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: carbonNarrowVendor } }
        },
        resumeSession: async () => {
          const wire = makeWireOpts(currentModel, currentThinking)
          return { configOptions: toCanonOpts(wire), observation: { configOptions: wire, vendorCatalog: carbonNarrowVendor } }
        },
        setConfigOption: async (req: { sessionId: string; configId: string; value: string | boolean }, ctx?: { observe?: (r: unknown) => void }) => {
          const val = String(req.value)
          if (req.configId === "model") {
            currentModel = val
            // Foreign model switch resets thinking to "low" while live choices still advertise ["low","medium","high","xhigh"].
            currentThinking = "low"
          } else {
            currentThinking = val
          }
          const wire = makeWireOpts(currentModel, currentThinking)
          ctx?.observe?.({ configOptions: wire })
          input.events.onUpdate?.(req.sessionId, { sessionUpdate: "config_option_update", configOptions: wire }, {})
          return toCanonOpts(wire)
        },
        prompt: async (req: { sessionId: string }) => {
          input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${currentModel}#${currentThinking}` } }, {})
          return { kind: "dispatched" as const }
        },
        nextUpdate: async () => { throw new Error("unused") },
        settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: `ok:${currentModel}#${currentThinking}`, thoughts: "" } }),
        cancelSession: async () => {},
        close: async () => {},
      },
      close: async () => {},
    })

    const driver1 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: dir,
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpen(),
    })
    drivers.push(driver1)

    // Turn 1: explicit gemini-4-neon#high.
    const t1 = await collect((await driver1.doStream(callOptions({
      ...childHeaders(CHILD, "primary"),
      [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#high",
    }, [userMsg("t1")]))).stream)
    expect(t1.at(-1)?.type).toBe("finish")

    // Turn 2: bare model switch to gemini-4-carbon -> carriedEffort is undefined (vendorCatalog lacked carbon-high),
    // while live postThinking still offers ["low","medium","high","xhigh"] and confirms currentValue="low".
    // currentApplied.thinking MUST sync to "low" (never retain stale "high").
    const t2 = await collect((await driver1.doStream(callOptions({
      ...childHeaders(CHILD, "primary"),
      [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon",
    }, [userMsg("t1"), assistantMsg("ok:gemini-4-neon#high"), userMsg("t2")]))).stream)
    expect(t2.at(-1)?.type).toBe("finish")
    const afterBare = store.data.get(`bindings/${CHILD}`) as { currentApplied?: { model?: string; thinking?: string } }
    expect(afterBare.currentApplied?.model).toBe("gemini-4-carbon")
    expect(afterBare.currentApplied?.thinking).toBe("low")

    // Turn 3 (warm): switching to gemini-4-carbon#high MUST actually write thinking="high" (not think it is already "high").
    const t3 = await collect((await driver1.doStream(callOptions({
      ...childHeaders(CHILD, "primary"),
      [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon#high",
    }, [userMsg("t1"), assistantMsg("ok:gemini-4-neon#high"), userMsg("t2"), assistantMsg("ok:gemini-4-carbon#low"), userMsg("t3")]))).stream)
    expect(t3.at(-1)?.type).toBe("finish")
    expect(currentThinking).toBe("high")

    // Turn 4 (bare switch to gemini-4-hydrogen -> "low") followed by Turn 5 (cold restart): no continuation-drift pause!
    const t4 = await collect((await driver1.doStream(callOptions({
      ...childHeaders(CHILD, "primary"),
      [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen",
    }, [userMsg("t1"), assistantMsg("ok:gemini-4-neon#high"), userMsg("t2"), assistantMsg("ok:gemini-4-carbon#low"), userMsg("t3"), assistantMsg("ok:gemini-4-carbon#high"), userMsg("t4")]))).stream)
    expect(t4.at(-1)?.type).toBe("finish")
    expect((store.data.get(`bindings/${CHILD}`) as { currentApplied?: { thinking?: string } }).currentApplied?.thinking).toBe("low")
    await driver1.close()

    const driver2 = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: dir,
      storage: store,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpen(),
    })
    drivers.push(driver2)
    const t5 = await collect((await driver2.doStream(callOptions(childHeaders(CHILD, "primary"), [
      userMsg("t1"), assistantMsg("ok:gemini-4-neon#high"), userMsg("t2"), assistantMsg("ok:gemini-4-carbon#low"),
      userMsg("t3"), assistantMsg("ok:gemini-4-carbon#high"), userMsg("t4"), assistantMsg("ok:gemini-4-hydrogen#low"), userMsg("t5"),
    ]))).stream)
    expect(errorText(t5)).toBe("")
    expect(t5.at(-1)?.type).toBe("finish")
  })

  test("Item #15 regression: busy pinned engine refuses mismatched or unpinned request without reusing pinned engine or re-freezing its acpBinary", async () => {
    const store = memoryStore()
    const events: Record<string, unknown>[] = []
    const spawnedFor: Array<{ tag: string; launchExe?: string }> = []
    const newSessionsOnPar: string[] = []
    const binDir = tempDir()
    const parBin = join(binDir, "agy_acp_server.par")
    const agyBin = join(binDir, "agy")
    writeFileSync(parBin, "#!/bin/sh\n")
    writeFileSync(agyBin, "#!/bin/sh\n")
    const parIdentity = { path: parBin, realpath: parBin, sha256: "a".repeat(64), dependencies: [] }
    const agyIdentity = { path: agyBin, realpath: agyBin, sha256: "b".repeat(64), dependencies: [] }

    let releaseTurn = () => {}
    const heldTurn = new Promise<void>((resolve) => { releaseTurn = resolve })
    let notifyEnteredTurn = () => {}
    const enteredTurn = new Promise<void>((resolve) => { notifyEnteredTurn = resolve })
    let holdAgy = false
    let releaseAgy = () => {}
    const heldAgy = new Promise<void>((resolve) => { releaseAgy = resolve })
    let notifyEnteredAgy = () => {}
    const enteredAgy = new Promise<void>((resolve) => { notifyEnteredAgy = resolve })

    store.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "antigravity",
      childSessionID: CHILD,
      foreignSessionID: "f-pinned-par",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      sentText: "t1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_u1"],
      creationAdmission: "admitted",
      harnessPolicy: { harness: "antigravity", acpBinary: parIdentity },
    })

    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(PARENT),
      profile: antigravityProfile,
      cwd: tempDir(),
      storage: store,
      bridgeJournal: (entry) => events.push(entry),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => {
        const isPar = input.launch?.identity?.sha256 === parIdentity.sha256
        spawnedFor.push({ tag: isPar ? "par" : "agy", launchExe: input.launch?.executable })
        return {
          alive: true,
          provenance: {
            path: isPar ? parBin : agyBin,
            version: isPar ? "1.4.3" : "1.5.22",
            identity: isPar ? parIdentity : agyIdentity,
          },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true }, initialized: { agentCapabilities: { loadSession: true } } },
          client: {
            newSession: async () => {
              if (isPar) newSessionsOnPar.push("unexpected-par-new")
              const wire = makeWireOpts("gemini-4-neon", "high")
              return { sessionId: isPar ? "f-par-new" : "f-agy-new", configOptions: toCanonOpts(wire), observation: { configOptions: wire } }
            },
            resumeSession: async () => {
              const wire = makeWireOpts("gemini-4-neon", "high")
              return { configOptions: toCanonOpts(wire), observation: { configOptions: wire } }
            },
            setConfigOption: async (_req, ctx) => {
              const wire = makeWireOpts("gemini-4-neon", "high")
              ctx?.observe?.({ configOptions: wire })
              return toCanonOpts(wire)
            },
            prompt: async (req: { sessionId: string }) => {
              if (req.sessionId === "f-pinned-par") {
                notifyEnteredTurn()
                await heldTurn
              }
              if (req.sessionId === "f-agy-new" && holdAgy) {
                notifyEnteredAgy()
                await heldAgy
              }
              input.events.onUpdate?.(req.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-par" } }, {})
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle" as const, stopReason: "end_turn", observation: { text: "ok-par", thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }
      },
    })
    drivers.push(driver)

    // Start pinned CHILD turn on PAR and hold it in-flight ("executing").
    const { stream } = await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [userMsg("t1"), assistantMsg("ack"), userMsg("t2")]))
    const childDone = collect(stream)
    try {
      await enteredTurn

      // While PAR is busy executing CHILD, brand-new unpinned CHILD2 MUST be refused with TrajectoryAdmissionRefusal (busy-pinned-engine), never spawning newSession on PAR or freezing parIdentity.
      const child2Parts = await collect((await driver.doStream(callOptions(childHeaders(CHILD2, "primary"), [userMsg("new-unpinned")]))).stream)
      expect(child2Parts.at(-1)?.type).toBe("error")
      expect(errorText(child2Parts)).toContain("busy")
      expect(newSessionsOnPar).toEqual([])
      expect(store.data.get(`bindings/${CHILD2}`)).toBeUndefined()
      expect(events.some((e) => e.event === "refused" && e.reason === "busy-pinned-engine" && e.session === CHILD2)).toBe(true)
    } finally {
      releaseTurn()
    }
    const child1Parts = await childDone
    expect(child1Parts.at(-1)?.type).toBe("finish")

    // Once PAR is idle, CHILD2 recycles PAR back to default AGY cleanly and freezes agyIdentity.
    const child2Retry = await collect((await driver.doStream(callOptions(childHeaders(CHILD2, "primary"), [userMsg("new-unpinned-after-idle")]))).stream)
    expect(child2Retry.at(-1)?.type).toBe("finish")
    const child2Bound = readSessionBindingDocument(store.data.get(`bindings/${CHILD2}`))
    expect(child2Bound.kind).toBe("ok")
    if (child2Bound.kind === "ok" && child2Bound.binding.kind === "owned-trajectory") {
      expect(child2Bound.binding.harnessPolicy?.acpBinary.sha256).toBe(agyIdentity.sha256)
    }
    expect(spawnedFor.map((s) => s.tag)).toEqual(["par", "agy"])

    // Reverse direction: while default AGY is busy executing CHILD2, pinned CHILD (PAR) MUST be refused without reusing AGY.
    holdAgy = true
    const { stream: agyBusyStream } = await driver.doStream(callOptions(childHeaders(CHILD2, "primary"), [
      userMsg("new-unpinned-after-idle"), assistantMsg("ok-par"), userMsg("hold-agy"),
    ]))
    const agyBusyDone = collect(agyBusyStream)
    try {
      await enteredAgy
      const pinnedRefused = await collect((await driver.doStream(callOptions(childHeaders(CHILD, "primary"), [
        userMsg("t1"), assistantMsg("ack"), userMsg("t2"), assistantMsg("ok-par"), userMsg("pinned-while-agy-busy"),
      ]))).stream)
      expect(pinnedRefused.at(-1)?.type).toBe("error")
      expect(errorText(pinnedRefused)).toContain("busy")
      expect(events.some((e) => e.event === "refused" && e.reason === "busy-pinned-engine" && e.session === CHILD)).toBe(true)
    } finally {
      releaseAgy()
    }
    expect((await agyBusyDone).at(-1)?.type).toBe("finish")
  })
})
