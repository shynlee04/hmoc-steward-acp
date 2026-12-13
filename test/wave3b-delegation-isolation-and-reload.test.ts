import { afterEach, describe, expect, test } from "bun:test"
import { testToken } from "./support/test-tokens"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3Message,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin"
import { Acp } from "../src/acp"
import type { CatalogEvidence } from "../src/acp-session-core"
import { resolveCrossOsEnv, resolveOsDirs } from "../src/cross-os-platform"
import { createAccountLaunchCache } from "../src/delegation/account-launch-cache"
import { createDispatchCell } from "../src/delegation/dispatch-cell"
import type { DispatchCellDeps, DispatchGeneration } from "../src/delegation/dispatch-cell"
import { createPostAuthDiscoveryScheduler } from "../src/delegation/post-auth-discovery"
import type { PostAuthDiscoveryDeps } from "../src/delegation/post-auth-discovery"
import { createProviderRegistrations } from "../src/delegation/provider-registrations"
import { setupDelegation } from "../src/delegation/server"
import { createStartupEventPump, type DeferredCredentialReplayEvent } from "../src/delegation/startup-events"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { readAuthState, type AuthAccountRecord, type AuthStateDocument } from "../src/opencode/harness-auth-state"
import type { NativeIntegrationBridgeDeps } from "../src/opencode/native-integration-bridge"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  readSessionBindingDocument,
  type NativeChildInspection,
  type NativeDelegationDriver,
} from "../src/opencode/provider-adapter"
import { PLUGIN_ID } from "../src/process-ownership"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

// ADR-15D / ADR-015 Bug #5 and the Wave 3B delegation fixes:
// - an undefined accountId is the default CLI and never inherits a
//   `/connect` account's directory or secret,
// - `/connect` secrets resolve in memory (zero account-secret disk reads),
// - the host-cached provider language stays gen-stable across a settings
//   reload that disables the provider,
// - startup discovery skips disabled Harnesses and is abortable.

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const withEnvOverrides = async <T>(
  overrides: Readonly<Record<string, string | undefined>>,
  run: () => Promise<T>,
): Promise<T> => {
  const prev = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    prev.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of prev.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const platform = resolveCrossOsEnv({ env: {} })

const account = (
  accountId: string,
  label: string,
  accountDir: string,
  ownership: AuthAccountRecord["ownership"],
): AuthAccountRecord => ({
  accountId,
  label,
  recordedAt: "2026-12-06T00:00:00.000Z",
  accountDir,
  ownership,
})

const signedIn = (
  harness: string,
  activeAccountId: string,
  accounts: readonly AuthAccountRecord[],
): AuthStateDocument => ({
  v: 1,
  harness,
  state: "signed-in",
  recordedAt: "2026-12-06T00:00:00.000Z",
  authEpoch: 0,
  activeAccountId,
  accounts,
})

const connectOwnership = (credentialId: string): AuthAccountRecord["ownership"] =>
  ({ kind: "opencode-connect", credentialId })
const localOwnership = (): AuthAccountRecord["ownership"] => ({ kind: "steward-local" })

const devinConnect = account("acct_connect", "Connect account", "connect-dir", connectOwnership("cred_dev"))
const devinLocal = account("acct_local", "Local account", "local-dir", localOwnership())
const devinDocument = signedIn("devin", devinConnect.accountId, [devinConnect, devinLocal])
const antigravityConnect = account("acct_agy", "Connect agy", "agy-dir", connectOwnership("cred_agy"))
const antigravityDocument = signedIn("antigravity", antigravityConnect.accountId, [antigravityConnect])

const createCache = (input?: {
  readonly connectEnv?: Readonly<Record<string, string>>
  readonly diskSecret?: string
  readonly onDiskRead?: () => void
}) => {
  const cache = createAccountLaunchCache({
    profiles: [devinProfile, antigravityProfile],
    osEnv: platform,
    settingsStore: {
      cachedHarnessEnv: (harnessId: string): Readonly<Record<string, string>> =>
        harnessId === "devin" ? { DEVIN_API_KEY: "ambient", KEEP: "keep" } : {},
      getAccountSecret: async (_harnessId, _accountId, _key) => {
        input?.onDiskRead?.()
        return input?.diskSecret
      },
    },
    accountsRootFor: (harnessId) => `/tmp/accounts/${harnessId}`,
    baseLaunchFor: (profile) => ({ optionBin: `/opt/${profile.id}` }),
    effectiveBinaryFor: () => "/opt/agy",
    resolvedConnectEnv: (harnessId, accountId) =>
      harnessId === "devin" && accountId === "acct_connect" ? input?.connectEnv : undefined,
  })
  return cache
}

const CONNECT_FIXTURE = "connect-secret"
const DISK_FIXTURE = "disk-secret"
const AMBIENT_LOWER = "ambient-lower"
const AMBIENT_MIXED = "ambient-mixed"
const AMBIENT_UPPER = "ambient-upper"

describe("account launch cache: default CLI isolation (ADR-15D)", () => {
  test("an undefined accountId never inherits the active /connect account directory", async () => {
    const cache = createCache({ connectEnv: { DEVIN_API_KEY: CONNECT_FIXTURE } })
    await cache.syncFromAuthState("devin", devinDocument)
    await cache.syncFromAuthState("antigravity", antigravityDocument)

    expect(cache.activeAccountId("devin")).toBe("acct_connect")
    expect(cache.accountDirFor("devin", "acct_connect")).toBe("/tmp/accounts/devin/connect-dir")

    const devinLaunch = cache.configuredLaunchFor(devinProfile, undefined, undefined)
    expect(devinLaunch).toEqual({ optionBin: "/opt/devin" })
    expect(devinLaunch.extraArgs).toBeUndefined()

    const agyLaunch = cache.configuredLaunchFor(antigravityProfile, undefined, undefined)
    expect(agyLaunch.extraArgs).toBeUndefined()
  })

  test("an undefined accountId injects zero account secrets and never strips ambient env", async () => {
    let diskReads = 0
    const cache = createCache({
      connectEnv: { DEVIN_API_KEY: CONNECT_FIXTURE },
      diskSecret: DISK_FIXTURE,
      onDiskRead: () => { diskReads += 1 },
    })
    await cache.syncFromAuthState("devin", devinDocument)

    expect(cache.accountIsolatesEnv("devin", undefined)).toBe(false)
    expect(cache.extraEnvFor("devin", undefined)).toEqual({ DEVIN_API_KEY: "ambient", KEEP: "keep" })
    expect(cache.accountIsolatesEnv("antigravity", undefined)).toBe(false)
    expect(cache.extraEnvFor("antigravity", undefined)).toEqual({})
    expect(diskReads).toBe(1)
  })

  test("a defined account keeps its mount and strips the profile's ambient credentials", async () => {
    const cache = createCache({ connectEnv: { DEVIN_API_KEY: CONNECT_FIXTURE } })
    await cache.syncFromAuthState("devin", devinDocument)
    await cache.syncFromAuthState("antigravity", antigravityDocument)

    expect(cache.accountIsolatesEnv("devin", "acct_connect")).toBe(true)
    const connectEnv = cache.extraEnvFor("devin", "acct_connect")
    expect(connectEnv.DEVIN_API_KEY).toBe(CONNECT_FIXTURE)
    expect(connectEnv.KEEP).toBe("keep")
    expect(connectEnv.XDG_CONFIG_HOME).toBe("/tmp/accounts/devin/connect-dir/config")

    const agyLaunch = cache.configuredLaunchFor(antigravityProfile, undefined, "acct_agy")
    expect(agyLaunch.extraArgs).toEqual(["--gemini-dir", "/tmp/accounts/antigravity/agy-dir", "--app-data-dir", "antigravity-acp"])
  })

  test("`/connect` secrets resolve in memory while steward-local secrets come from the store", async () => {
    let diskReads = 0
    const cache = createCache({
      connectEnv: { DEVIN_API_KEY: CONNECT_FIXTURE },
      diskSecret: DISK_FIXTURE,
      onDiskRead: () => { diskReads += 1 },
    })
    await cache.syncFromAuthState("devin", devinDocument)

    expect(diskReads).toBe(1)
    expect(cache.extraEnvFor("devin", "acct_connect").DEVIN_API_KEY).toBe(CONNECT_FIXTURE)
    expect(cache.extraEnvFor("devin", "acct_local").WINDSURF_API_KEY).toBe(DISK_FIXTURE)
  })

  test("a signed-out document clears the active account but the default CLI stays ambient", async () => {
    const cache = createCache({ connectEnv: { DEVIN_API_KEY: CONNECT_FIXTURE } })
    await cache.syncFromAuthState("devin", devinDocument)
    await cache.syncFromAuthState("devin", {
      v: 1,
      harness: "devin",
      state: "signed-out",
      recordedAt: "2026-12-06T00:00:00.000Z",
      authEpoch: 1,
      accounts: [],
    })

    expect(cache.activeAccountId("devin")).toBeUndefined()
    expect(cache.accountDirFor("devin", "acct_connect")).toBeUndefined()
    expect(cache.extraEnvFor("devin", undefined)).toEqual({ DEVIN_API_KEY: "ambient", KEEP: "keep" })
  })

  test("async swap atomicity: readers during slow getAccountSecret still see prior complete entry with zero half-empty window", async () => {
    let releaseNextSecret: ((value: string | undefined) => void) | undefined
    let enteredSecondRead: () => void = () => undefined
    const secondReadEntered = new Promise<void>((resolve) => { enteredSecondRead = resolve })
    let rejectThirdRead = false

    const cache = createAccountLaunchCache({
      profiles: [devinProfile],
      osEnv: platform,
      settingsStore: {
        cachedHarnessEnv: () => ({ DEVIN_API_KEY: "ambient", KEEP: "keep" }),
        getAccountSecret: async (_harnessId, accountId) => {
          if (accountId === "acct_old") return "secret-old"
          if (accountId === "acct_fail" && rejectThirdRead) throw new Error("secret store read failed")
          enteredSecondRead()
          return await new Promise<string | undefined>((resolve) => {
            releaseNextSecret = resolve
          })
        },
      },
      accountsRootFor: (harnessId) => `/tmp/accounts/${harnessId}`,
      baseLaunchFor: (profile) => ({ optionBin: `/opt/${profile.id}` }),
      effectiveBinaryFor: () => "/opt/agy",
      resolvedConnectEnv: () => undefined,
    })

    const oldDoc = signedIn("devin", "acct_old", [
      account("acct_old", "Old local", "old-dir", localOwnership()),
    ])
    const nextDoc = signedIn("devin", "acct_new", [
      account("acct_new", "New local", "new-dir", localOwnership()),
    ])
    await cache.syncFromAuthState("devin", oldDoc)
    expect(cache.activeAccountId("devin")).toBe("acct_old")
    expect(cache.accountDirFor("devin", "acct_old")).toBe("/tmp/accounts/devin/old-dir")
    expect(cache.extraEnvFor("devin", "acct_old").WINDSURF_API_KEY).toBe("secret-old")

    const pendingSwap = cache.syncFromAuthState("devin", nextDoc)
    await secondReadEntered

    // Mid-async: prior complete entry and activeAccountId remain intact; new entry is not half-populated.
    expect(cache.activeAccountId("devin")).toBe("acct_old")
    expect(cache.accountDirFor("devin", "acct_old")).toBe("/tmp/accounts/devin/old-dir")
    expect(cache.extraEnvFor("devin", "acct_old").WINDSURF_API_KEY).toBe("secret-old")
    expect(cache.accountDirFor("devin", "acct_new")).toBeUndefined()

    releaseNextSecret?.("secret-new")
    await pendingSwap

    expect(cache.activeAccountId("devin")).toBe("acct_new")
    expect(cache.accountDirFor("devin", "acct_old")).toBeUndefined()
    expect(cache.accountDirFor("devin", "acct_new")).toBe("/tmp/accounts/devin/new-dir")
    expect(cache.extraEnvFor("devin", "acct_new").WINDSURF_API_KEY).toBe("secret-new")

    // A failing sync leaves the prior complete state intact rather than wiping the cache.
    rejectThirdRead = true
    const failingDoc = signedIn("devin", "acct_fail", [
      account("acct_fail", "Failing local", "fail-dir", localOwnership()),
    ])
    await expect(cache.syncFromAuthState("devin", failingDoc)).rejects.toThrow("secret store read failed")
    expect(cache.activeAccountId("devin")).toBe("acct_new")
    expect(cache.accountDirFor("devin", "acct_new")).toBe("/tmp/accounts/devin/new-dir")
    expect(cache.extraEnvFor("devin", "acct_new").WINDSURF_API_KEY).toBe("secret-new")
  })

  test("live on-demand resolvedConnectEnv lookup tracks key rotation and disposal without stale copies", async () => {
    const liveConnectSecrets = new Map<string, Readonly<Record<string, string>>>([
      ["devin:acct_connect", { DEVIN_API_KEY: testToken("connect", "-v1") }],
      ["devin:acct_ext_connect", { DEVIN_API_KEY: testToken("ext", "-v1") }],
    ])
    const cache = createAccountLaunchCache({
      profiles: [devinProfile],
      osEnv: platform,
      settingsStore: {
        cachedHarnessEnv: () => ({ DEVIN_API_KEY: "ambient", KEEP: "keep" }),
        getAccountSecret: async () => { throw new Error("must not read disk secret for /connect accounts") },
      },
      accountsRootFor: (harnessId) => `/tmp/accounts/${harnessId}`,
      baseLaunchFor: (profile) => ({ optionBin: `/opt/${profile.id}` }),
      effectiveBinaryFor: () => "/opt/agy",
      resolvedConnectEnv: (harnessId, accountId) => liveConnectSecrets.get(`${harnessId}:${accountId}`),
    })

    const apiKeyConnect: AuthAccountRecord = {
      accountId: "acct_connect",
      label: "Connect Key",
      recordedAt: "2026-12-06T00:00:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: connectOwnership("cred_dev_key"),
    }
    const extConnect: AuthAccountRecord = {
      accountId: "acct_ext_connect",
      label: "Connect External",
      recordedAt: "2026-12-06T00:00:00.000Z",
      oauthBinaryKind: "external",
      ownership: connectOwnership("cred_dev_ext"),
    }
    await cache.syncFromAuthState("devin", signedIn("devin", "acct_connect", [apiKeyConnect, extConnect]))

    expect(cache.extraEnvFor("devin", "acct_connect")).toEqual({ DEVIN_API_KEY: testToken("connect", "-v1"), KEEP: "keep" })
    expect(cache.accountIsolatesEnv("devin", "acct_ext_connect")).toBe(true)

    // Rotate secret in memory without calling syncFromAuthState again: live lookup sees the rotated key immediately.
    liveConnectSecrets.set("devin:acct_connect", { DEVIN_API_KEY: testToken("connect", "-v2") })
    expect(cache.extraEnvFor("devin", "acct_connect")).toEqual({ DEVIN_API_KEY: testToken("connect", "-v2"), KEEP: "keep" })

    // Simulate integrationBridge.dispose() clearing connectSecrets: zero stale secret remains, ambient still stripped for api-key.
    liveConnectSecrets.clear()
    expect(cache.extraEnvFor("devin", "acct_connect")).toEqual({ KEEP: "keep" })
    expect(cache.accountIsolatesEnv("devin", "acct_connect")).toBe(true)
    expect(cache.accountIsolatesEnv("devin", "acct_ext_connect")).toBe(false)
  })

  test("isolated settings strip secret families case-insensitively and honor platform case for other profile keys", async () => {
    const isolation = devinProfile.accountIsolation
    if (isolation === undefined) throw new Error("Devin needs an account isolation spec")
    const profile = {
      ...devinProfile,
      accountIsolation: { ...isolation, envVars: [...isolation.envVars, "FIXTURE_ACCOUNT_HOME"] },
    }
    const makePlatformCache = (targetPlatform: "win32" | "linux") =>
      createAccountLaunchCache({
        profiles: [profile],
        osEnv: resolveCrossOsEnv({ platform: targetPlatform, arch: "x64", env: {} }),
        settingsStore: {
          cachedHarnessEnv: () => ({
            devin_api_key: AMBIENT_LOWER,
            Devin_Api_Key: AMBIENT_MIXED,
            DEVIN_API_KEY: AMBIENT_UPPER,
            fixture_account_home: "custom-home",
            KEEP: "keep",
          }),
          getAccountSecret: async () => undefined,
        },
        accountsRootFor: (harnessId) =>
          targetPlatform === "win32" ? `C:\\accounts\\${harnessId}` : `/tmp/accounts/${harnessId}`,
        baseLaunchFor: (profile) => ({ optionBin: `/opt/${profile.id}` }),
        effectiveBinaryFor: () => "/opt/agy",
        resolvedConnectEnv: (harnessId, accountId) =>
          harnessId === "devin" && accountId === "acct_connect" ? { DEVIN_API_KEY: CONNECT_FIXTURE } : undefined,
      })

    const winCache = makePlatformCache("win32")
    await winCache.syncFromAuthState("devin", devinDocument)
    const winIsolated = winCache.extraEnvFor("devin", "acct_connect")
    expect("devin_api_key" in winIsolated).toBe(false)
    expect("Devin_Api_Key" in winIsolated).toBe(false)
    expect("fixture_account_home" in winIsolated).toBe(false)
    expect(winIsolated.DEVIN_API_KEY).toBe(CONNECT_FIXTURE)
    expect(winIsolated.KEEP).toBe("keep")
    // Default CLI (`accountId: undefined`) keeps ambient env intact even on win32.
    expect(winCache.extraEnvFor("devin", undefined)).toEqual({
      devin_api_key: AMBIENT_LOWER,
      Devin_Api_Key: AMBIENT_MIXED,
      DEVIN_API_KEY: AMBIENT_UPPER,
      fixture_account_home: "custom-home",
      KEEP: "keep",
    })

    const posixCache = makePlatformCache("linux")
    await posixCache.syncFromAuthState("devin", devinDocument)
    const posixIsolated = posixCache.extraEnvFor("devin", "acct_connect")
    expect(posixIsolated.DEVIN_API_KEY).toBe(CONNECT_FIXTURE)
    expect("devin_api_key" in posixIsolated).toBe(false)
    expect("Devin_Api_Key" in posixIsolated).toBe(false)
    expect(posixIsolated.fixture_account_home).toBe("custom-home")
    expect(posixIsolated.KEEP).toBe("keep")
  })
})

const usage = (): LanguageModelV3Usage => ({
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
})

const settledStream = (raw: string): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw }, usage: usage() })
      controller.close()
    },
  })

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const reader = stream.getReader()
  const parts: LanguageModelV3StreamPart[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const call = (): LanguageModelV3CallOptions => ({
  prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
})

const inspection = (): NativeChildInspection => ({ kind: "unbound" })

const fakeDriver = (provider: string, onStream: () => void): NativeDelegationDriver => ({
  specificationVersion: "v3",
  provider,
  modelId: "nd-delegate",
  supportedUrls: {},
  doStream: async () => {
    onStream()
    return { stream: settledStream("stop") }
  },
  doGenerate: async (): Promise<LanguageModelV3GenerateResult> => ({
    content: [],
    warnings: [],
    usage: usage(),
    finishReason: { unified: "stop", raw: "generate" },
  }),
  close: async () => undefined,
  childCheckpoint: async () => ({ kind: "unbound" }),
  childInspection: async () => inspection(),
  childState: async () => "settled",
  inFlightClaim: () => undefined,
  ownsChild: () => false,
  isIdle: () => true,
  hostPermissionReply: () => undefined,
  retire: async () => undefined,
  dropPermissionReplies: () => undefined,
})

const cellDeps = (): DispatchCellDeps => ({
  resolveEndpoint: async () => new Promise<never>(() => undefined),
  journal: () => undefined,
})

describe("dispatch cell: gen-stable enablement reload", () => {
  test("the host-cached language object reads the live generation's disabled verdict", async () => {
    const cell = createDispatchCell("devin", "nd-delegate")
    const token1 = {}
    const token2 = {}
    const token3 = {}
    let gen1Streams = 0
    let gen2Streams = 0

    const gen1: DispatchGeneration = {
      driver: fakeDriver("devin", () => { gen1Streams += 1 }),
      harnessId: "devin",
      resolveEnabled: () => false,
    }
    cell.adopt(gen1, token1, cellDeps())
    const language = cell.language

    const disabledParts = await collect((await language.doStream(call())).stream)
    expect(disabledParts.map((part) => part.type)).toEqual(["stream-start", "error"])
    const errorPart = disabledParts[1]
    if (errorPart?.type !== "error") throw new Error("expected an error part after stream-start")
    expect(String(errorPart.error)).toContain(
      'Provider "devin" (devin) is disabled in Hivemind Steward settings.',
    )
    expect(gen1Streams).toBe(0)
    await expect(language.doGenerate(call())).rejects.toThrow("is disabled in Hivemind Steward settings.")

    const gen2: DispatchGeneration = {
      driver: fakeDriver("devin", () => { gen2Streams += 1 }),
      harnessId: "devin",
      resolveEnabled: () => true,
    }
    cell.adopt(gen2, token2, cellDeps())
    const enabledParts = await collect((await language.doStream(call())).stream)
    expect(enabledParts.map((part) => part.type)).toEqual(["stream-start", "finish"])
    expect(gen1Streams).toBe(0)
    expect(gen2Streams).toBe(1)

    const gen3: DispatchGeneration = {
      driver: fakeDriver("devin", () => { gen2Streams += 100 }),
      harnessId: "devin",
      resolveEnabled: () => false,
    }
    cell.adopt(gen3, token3, cellDeps())
    const reDisabled = await collect((await language.doStream(call())).stream)
    expect(reDisabled.map((part) => part.type)).toEqual(["stream-start", "error"])
    expect(gen2Streams).toBe(1)
  })

  test("a generation without an enablement probe keeps the prior dispatch path", async () => {
    const cell = createDispatchCell("devin", "nd-delegate")
    let streams = 0
    cell.adopt({ driver: fakeDriver("devin", () => { streams += 1 }) }, {}, cellDeps())
    const parts = await collect((await cell.language.doStream(call())).stream)
    expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"])
    expect(streams).toBe(1)
  })
})

const discoveryDeps = (input: {
  readonly enabled: Readonly<Record<string, boolean>>
  readonly fallback: Readonly<Record<string, boolean>>
  readonly prepared: string[]
  readonly activeReads: string[]
  readonly startupCatalog?: Record<string, CatalogEvidence>
  readonly preparedEngineFor?: PostAuthDiscoveryDeps["preparedEngineFor"]
}): PostAuthDiscoveryDeps => {
  const startupCatalog: Record<string, CatalogEvidence> = input.startupCatalog ?? {}
  return {
    pluginId: "hivemind-steward",
    cwd: process.cwd(),
    launchEnv: {},
    profiles: [devinProfile, antigravityProfile],
    storage: { get: async () => undefined, set: async () => undefined },
    providerRegistrations: createProviderRegistrations(),
    liveAuthEpoch: { devin: 0, antigravity: 0 },
    signIn: {},
    startupCatalog,
    acpBinary: {
      devin: { path: "/opt/devin", version: null, source: "options", ...(input.fallback["devin"] === true ? { packageRunnerFallback: true } : {}) },
      antigravity: { path: "/opt/agy", version: null, source: "options", ...(input.fallback["antigravity"] === true ? { packageRunnerFallback: true } : {}) },
    },
    readActiveAccountId: (harnessId) => {
      input.activeReads.push(harnessId)
      return undefined
    },
    syncAccountLaunchCache: async () => undefined,
    refreshAcpBinary: () => ({ path: "/opt/refreshed", version: null, source: "options" }),
    resolveLiveEnabled: (harnessId) => input.enabled[harnessId] !== false,
    preparedEngineFor: input.preparedEngineFor ?? ((profile) => {
      input.prepared.push(profile.id)
      return () => { throw new Error("prepare must not run") }
    }),
  }
}

const writeDiscoveryPeerScript = (dir: string, modelId: string): string => {
  const scriptPath = join(dir, "discovery-peer.cjs")
  writeFileSync(
    scriptPath,
    `const readline = require("node:readline");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "disc_session_1",
        modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        configOptions: [{
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: ${JSON.stringify(modelId)},
          options: [{ value: ${JSON.stringify(modelId)}, name: ${JSON.stringify(modelId)} }],
        }],
      },
    });
  }
});
`,
    "utf8",
  )
  return scriptPath
}

const spawnDiscoveryAcp = async (scriptPath: string, cwd: string, onClose?: () => void): Promise<Acp> => {
  const acp = await Acp.spawn({
    argv: [process.execPath, scriptPath],
    cwd,
    dialect: devinProfile.dialect,
    autoApprove: false,
  })
  if (onClose !== undefined) {
    const origClose = acp.close.bind(acp)
    acp.close = async () => {
      await origClose()
      onClose()
    }
  }
  return acp
}

describe("post-auth startup discovery", () => {
  test("a disabled Harness never prepares or probes its vendor binary", async () => {
    const prepared: string[] = []
    const activeReads: string[] = []
    const scheduler = createPostAuthDiscoveryScheduler(discoveryDeps({
      enabled: { devin: false },
      fallback: { antigravity: true },
      prepared,
      activeReads,
    }))
    await scheduler.runStartupDiscovery()
    await scheduler.dispose()

    expect(activeReads).toEqual([])
    expect(prepared).toEqual([])
  })

  test("enabled Harnesses still feed startup discovery (fallback filtering preserved)", async () => {
    const prepared: string[] = []
    const activeReads: string[] = []
    const scheduler = createPostAuthDiscoveryScheduler(discoveryDeps({
      enabled: {},
      fallback: { devin: true },
      prepared,
      activeReads,
    }))
    await scheduler.runStartupDiscovery()
    await scheduler.dispose()

    expect(activeReads).toEqual(["antigravity"])
    expect(prepared).toEqual(["antigravity"])
  })

  test("abort cancels an unsettled startup spawn without writing startup catalog evidence", async () => {
    const activeReads: string[] = []
    let spawnEntered: () => void = () => undefined
    const entered = new Promise<void>((resolve) => { spawnEntered = resolve })
    const deps = discoveryDeps({
      enabled: {},
      fallback: {},
      prepared: [],
      activeReads,
      preparedEngineFor: () => () => ({
        acpBinaryProvenance: { path: "/opt/devin", version: null, source: "options" },
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        foreignCoverage: { channels: [], notes: [] },
        spawn: () => {
          spawnEntered()
          return new Promise<never>(() => undefined)
        },
      }),
    })
    const scheduler = createPostAuthDiscoveryScheduler(deps)

    const running = scheduler.runStartupDiscovery()
    await entered
    scheduler.abort(new Error("wave3b abort"))
    const outcome = await Promise.race([
      running.then(() => "settled" as const),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 3000)),
    ])
    expect(outcome).toBe("settled")
    expect(deps.startupCatalog).toEqual({})
    await scheduler.dispose()
  })

  test("abort around evidence settlement suppresses startupCatalog publication while unaborted run publishes it", async () => {
    const dir = scratchDir("wave3b-discovery-abort-")
    const scriptPath = writeDiscoveryPeerScript(dir, "swe-2-high")
    const makeEngineDeps = (onClose?: () => void) =>
      discoveryDeps({
        enabled: { antigravity: false },
        fallback: {},
        prepared: [],
        activeReads: [],
        preparedEngineFor: (profile) => () => ({
          acpBinaryProvenance: { path: `/opt/${profile.id}`, version: null, source: "options" },
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
          foreignCoverage: { channels: [], notes: [] },
          spawn: () => spawnDiscoveryAcp(scriptPath, dir, onClose),
        }),
      })

    // Positive control: without abort, settled discovery writes real evidence into startupCatalog.
    const positiveDeps = makeEngineDeps()
    const positiveScheduler = createPostAuthDiscoveryScheduler(positiveDeps)
    await positiveScheduler.runStartupDiscovery()
    expect(positiveDeps.startupCatalog["devin"]?.models).toEqual(["swe-2-high"])
    await positiveScheduler.dispose()

    // Aborted right as acp.close() settles after session/new already returned real evidence:
    // runCatalogDiscovery produces evidence, but post-auth-discovery must NOT write startupCatalog.
    let abortOnSettle: (() => void) | undefined
    const abortedDeps = makeEngineDeps(() => { abortOnSettle?.() })
    const abortedScheduler = createPostAuthDiscoveryScheduler(abortedDeps)
    abortOnSettle = () => abortedScheduler.abort(new Error("abort during settle"))
    await abortedScheduler.runStartupDiscovery()
    expect(abortedDeps.startupCatalog).toEqual({})
    await abortedScheduler.dispose()
  })
})

type TestHostEvent = { readonly type: string; readonly data?: Record<string, unknown> }

const makeEventStream = () => {
  const queue: TestHostEvent[] = []
  let wake: (() => void) | undefined
  const push = (event: TestHostEvent): void => {
    queue.push(event)
    wake?.()
    wake = undefined
  }
  const subscribe = ({ signal }: { readonly signal: AbortSignal }): AsyncIterable<TestHostEvent> => ({
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<TestHostEvent>> => {
        while (queue.length === 0) {
          if (signal.aborted) return { done: true, value: undefined }
          await new Promise<void>((resolve) => {
            const onAbort = (): void => {
              wake = undefined
              resolve()
            }
            signal.addEventListener("abort", onAbort, { once: true })
            wake = () => {
              signal.removeEventListener("abort", onAbort)
              resolve()
            }
          })
        }
        if (signal.aborted) return { done: true, value: undefined }
        const next = queue.shift()
        return next === undefined ? { done: true, value: undefined } : { done: false, value: next }
      },
    }),
  })
  return { push, subscribe }
}

const flushEventLoop = async (): Promise<void> => {
  await Bun.sleep(10)
}

describe("startup credential event buffering (CS-DBG-01 / server.ts)", () => {
  test("ignores non-Steward integrations, maps blank integrationID to '*', and preserves preferOpenCodeActive across collapse", async () => {
    const stream = makeEventStream()
    const replayed: DeferredCredentialReplayEvent[] = []
    const pump = createStartupEventPump<TestHostEvent>({
      subscribe: stream.subscribe,
      stewardProviders: new Set(["devin", "antigravity", "cursor"]),
      deferredLimit: 2,
      replayCredentialEvent: async (event) => {
        replayed.push(event)
      },
    })
    cleanups.push(() => pump.stop())

    // Unrelated host providers must be ignored and must never trigger buffer overflow.
    stream.push({ type: "credential.switched", data: { integrationID: "openai" } })
    stream.push({ type: "credential.updated", data: { integrationID: "anthropic" } })
    stream.push({ type: "credential.removed", data: { integrationID: "google" } })
    // Steward-owned event + whitespace integrationID mapped to "*".
    stream.push({ type: "credential.updated", data: { integrationID: "devin" } })
    stream.push({ type: "credential.switched", data: { integrationID: "   " } })
    stream.push({ type: "credential.updated", data: { integrationID: "" } })
    await flushEventLoop()

    await pump.mountAndDrain(async () => undefined)
    expect(replayed).toEqual([
      { type: "credential.updated", data: { integrationID: "devin" } },
      { type: "credential.switched" },
    ])

    // Overflow collapse preserves preferOpenCodeActive: true when any collapsed entry was credential.switched.
    const overflowStream = makeEventStream()
    const overflowReplayed: DeferredCredentialReplayEvent[] = []
    const overflowPump = createStartupEventPump<TestHostEvent>({
      subscribe: overflowStream.subscribe,
      stewardProviders: new Set(["devin", "antigravity", "cursor"]),
      deferredLimit: 2,
      replayCredentialEvent: async (event) => {
        overflowReplayed.push(event)
      },
    })
    cleanups.push(() => overflowPump.stop())

    overflowStream.push({ type: "credential.switched", data: { integrationID: "devin" } })
    overflowStream.push({ type: "credential.updated", data: { integrationID: "antigravity" } })
    overflowStream.push({ type: "credential.updated", data: { integrationID: "cursor" } })
    await flushEventLoop()

    await overflowPump.mountAndDrain(async () => undefined)
    expect(overflowReplayed).toEqual([{ type: "credential.switched" }])
  })

  test("drains buffered credential events in a while loop BEFORE flipping setupMounted so live events never overtake buffered ones", async () => {
    const stream = makeEventStream()
    const order: string[] = []
    let releaseDevin: (() => void) | undefined
    let devinReplayStarted: () => void = () => undefined
    const devinStarted = new Promise<void>((resolve) => { devinReplayStarted = resolve })

    const pump = createStartupEventPump<TestHostEvent>({
      subscribe: stream.subscribe,
      stewardProviders: new Set(["devin", "cursor"]),
      replayCredentialEvent: async (event) => {
        const id = event.data?.integrationID ?? "*"
        order.push(`replay:start:${id}:${event.type}`)
        if (id === "devin") {
          devinReplayStarted()
          await new Promise<void>((resolve) => { releaseDevin = resolve })
        }
        order.push(`replay:end:${id}:${event.type}`)
      },
    })
    cleanups.push(() => pump.stop())

    stream.push({ type: "credential.updated", data: { integrationID: "devin" } })
    await flushEventLoop()

    const mounting = pump.mountAndDrain(async (event) => {
      order.push(`live:${event.type}`)
    })
    await devinStarted

    // While buffered "devin" replay is still in flight, a newly arriving Steward credential event
    // must enter the deferred queue (drained by the while loop), never overtaking via live handler.
    stream.push({ type: "credential.switched", data: { integrationID: "cursor" } })
    await flushEventLoop()
    expect(order).toEqual(["replay:start:devin:credential.updated"])

    releaseDevin?.()
    await mounting

    // Post-mount live events run only after all buffered startup credentials have finished draining.
    stream.push({ type: "session.deleted", data: { sessionID: "ses_after_mount" } })
    await flushEventLoop()

    expect(order).toEqual([
      "replay:start:devin:credential.updated",
      "replay:end:devin:credential.updated",
      "replay:start:cursor:credential.switched",
      "replay:end:cursor:credential.switched",
      "live:session.deleted",
    ])
  })

  test("setupDelegation buffers startup credential.switched for Steward providers, ignores non-Steward providers, and drains before returning", async () => {
    const dir = scratchDir("wave3b-server-buf-")
    const storage = hostStorage()
    const integrationGetCalls: string[] = []

    type IntegrationDomain = Plugin.Context["integration"]
    type IntegrationInfo = Awaited<ReturnType<IntegrationDomain["get"]>>["data"]
    type IntegrationID = IntegrationInfo["id"]
    type CredentialConnection = Extract<IntegrationInfo["connections"][number], { type: "credential" }>
    type CredentialID = CredentialConnection["id"]
    type LocationDir = Awaited<ReturnType<IntegrationDomain["get"]>>["location"]["directory"]

    const isIntegrationID = (value: string): value is IntegrationID => value.length > 0
    const isCredentialID = (value: string): value is CredentialID => value.length > 0
    const isLocationDir = (value: string): value is LocationDir => value.length > 0
    const makeIntegrationID = (value: string): IntegrationID => {
      if (!isIntegrationID(value)) throw new Error("empty integration id")
      return value
    }
    const makeCredentialID = (value: string): CredentialID => {
      if (!isCredentialID(value)) throw new Error("empty credential id")
      return value
    }
    const makeLocationDir = (value: string): LocationDir => {
      if (!isLocationDir(value)) throw new Error("empty dir")
      return value
    }

    const credA = makeCredentialID("cred_devin_a")
    const credB = makeCredentialID("cred_devin_b")
    let activeDevinCred: CredentialID = credA

    // Pre-seed devin with credA active; mid-setup OpenCode switches active credential to credB.
    const connectionsByProvider = new Map<string, CredentialConnection[]>([
      ["devin", [
        { type: "credential", id: credA, label: "Devin A", method: "key" },
        { type: "credential", id: credB, label: "Devin B", method: "key" },
      ]],
    ])
    const resolvedByCredId = new Map<string, { readonly type: "key"; readonly key: string }>([
      [credA, { type: "key", key: "key-a" }],
      [credB, { type: "key", key: "key-b" }],
    ])

    const integration: NonNullable<NativeIntegrationBridgeDeps["integration"]> = {
      transform: async () => ({ dispose: async () => undefined }),
      get: async ({ integrationID }) => {
        const id = String(integrationID)
        integrationGetCalls.push(id)
        return {
          data: {
            id: makeIntegrationID(id),
            name: id,
            methods: [],
            connections: [...(connectionsByProvider.get(id) ?? [])],
          },
          location: { directory: makeLocationDir(dir) },
        }
      },
      connection: {
        active: async (integrationID) => {
          const conns = connectionsByProvider.get(integrationID) ?? []
          return conns.find((conn) => conn.id === activeDevinCred) ?? conns[0]
        },
        resolve: async (conn) => (conn.type === "credential" ? resolvedByCredId.get(conn.id) : undefined),
        status: async () => undefined,
      },
    }

    const host = pluginHostDouble({
      storage,
      directory: dir,
      options: { devin_bin: FAKE_BIN, antigravity_bin: FAKE_BIN },
    })
    Reflect.set(host.context, "integration", integration)

    // Inject startup credential events mid-setup (after reconcileAll, before mount completes).
    let injectedDuringSetup = false
    const origProviderGet = host.context.provider.get
    Reflect.set(host.context.provider, "get", async (input: { readonly providerID: string }) => {
      if (!injectedDuringSetup && input.providerID === "devin") {
        injectedDuringSetup = true
        activeDevinCred = credB
        host.emitEvent({ type: "credential.switched", data: { integrationID: "openai", credentialID: "cred_openai" } })
        host.emitEvent({ type: "credential.switched", data: { integrationID: "devin", credentialID: credB } })
        await flushEventLoop()
      }
      return origProviderGet(input)
    })

    await withEnvOverrides({ HMOC_STEWARD_STARTUP_DISCOVERY: "0" }, async () => {
      const dispose = await setupDelegation(host.context)
      cleanups.push(dispose)

      // Unrelated "openai" integration was filtered out at capture time.
      expect(integrationGetCalls).not.toContain("openai")
      // Buffered "devin" credential.switched drained before setupDelegation resolved with preferOpenCodeActive: true.
      const authDoc = await readAuthState(storage, "devin")
      const activeAccount = authDoc?.accounts?.find((entry) => entry.accountId === authDoc.activeAccountId)
      expect(activeAccount?.label).toBe("Devin B")
      expect(activeAccount?.ownership).toEqual({ kind: "opencode-connect", credentialId: credB })
    })
  })
})

const writeJsonFile = (filePath: string, value: unknown): void => {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8")
}

const writeJsonlFile = (filePath: string, rows: readonly unknown[]): void => {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8")
}

const plantAntigravityChild = (input: {
  readonly dataRoot: string
  readonly rootSessionId: string
  readonly childId: string
  readonly toolCallId: string
  readonly role: string
  readonly content: string
}): void => {
  writeJsonFile(
    join(input.dataRoot, "brain", input.rootSessionId, ".system_generated", "subagents", `${input.childId}.json`),
    {
      conversationId: input.childId,
      subagentDescriptor: { typeName: "research", role: input.role },
      state: "SUBAGENT_STATE_COMPLETED",
    },
  )
  writeJsonFile(
    join(input.dataRoot, "brain", input.childId, ".system_generated", "messages", "launch.json"),
    {
      id: `msg-${input.toolCallId}`,
      sender: input.rootSessionId,
      recipient: input.childId,
      content: "probe",
      sourceMetadata: {
        tool: {
          conversationId: input.rootSessionId,
          toolCall: { id: input.toolCallId, name: "invoke_subagent" },
        },
      },
    },
  )
  writeJsonlFile(
    join(input.dataRoot, "brain", input.childId, ".system_generated", "logs", "transcript.jsonl"),
    [{ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: input.content }],
  )
}

describe("detachedChildWatcher default-CLI isolation (ADR-15D / server.ts)", () => {
  test("a default-CLI session (accountId: undefined) correlates detached children from default GEMINI_HOME even while a /connect account is active", async () => {
    const dir = scratchDir("wave3b-detached-iso-")
    const defaultGeminiHome = join(dir, "default-gemini")
    const xdgData = join(dir, "xdg-data")
    const missingBin = join(dir, "missing-bin")
    const defaultRootId = "11111111-1111-4111-8111-111111111111"
    const connectRootId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    const toolCallId = "call_default_watcher_iso"

    const fakeAgyBin = join(dir, "agy")
    writeFileSync(
      fakeAgyBin,
      `#!${process.execPath}
const readline = require("node:readline");
const hasGeminiDirFlag = process.argv.includes("--gemini-dir");
const sid = hasGeminiDirFlag ? ${JSON.stringify(connectRootId)} : ${JSON.stringify(defaultRootId)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
        configOptions: [{
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-argon",
          options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }],
        }],
      },
    });
  } else if (msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
        configOptions: [{
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-argon",
          options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }],
        }],
      },
    });
  } else if (msg.method === "session/prompt") {
    const text = JSON.stringify(msg.params?.prompt ?? []);
    if (text.includes("spawn-child")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: ${JSON.stringify(toolCallId)},
            name: "invoke_subagent",
            title: "invoke_subagent",
            kind: "other",
            status: "in_progress",
            rawInput: { Prompt: "probe" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: ${JSON.stringify(toolCallId)},
            name: "invoke_subagent",
            title: "invoke_subagent",
            kind: "other",
            status: "completed",
            rawOutput: "",
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "primed" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`,
      "utf8",
    )
    chmodSync(fakeAgyBin, 0o755)

    await withEnvOverrides(
      {
        HOME: dir,
        XDG_DATA_HOME: xdgData,
        GEMINI_HOME: defaultGeminiHome,
        HMOC_STEWARD_STARTUP_DISCOVERY: "0",
        AGY_ACP_BIN: undefined,
      },
      async () => {
        const dataDir = resolveOsDirs(resolveCrossOsEnv({ env: process.env })).data
        const connectAccountDir = join(dataDir, PLUGIN_ID, "accounts", "antigravity", "acct_connect_agy")

        // Default CLI brain tree for defaultRootId.
        plantAntigravityChild({
          dataRoot: join(defaultGeminiHome, "antigravity-cli"),
          rootSessionId: defaultRootId,
          childId: "22222222-2222-4222-8222-222222222222",
          toolCallId,
          role: "Default CLI Child",
          content: "DEFAULT_CLI_BRAIN_PROOF",
        })
        // Decoy under active /connect account dir for the SAME defaultRootId (must never be read by default CLI!).
        plantAntigravityChild({
          dataRoot: join(connectAccountDir, "antigravity-acp"),
          rootSessionId: defaultRootId,
          childId: "33333333-3333-4333-8333-333333333333",
          toolCallId,
          role: "Connect Account Leak",
          content: "CONNECT_ACCOUNT_BRAIN_LEAK",
        })
        // Positive control under active /connect account dir for connectRootId.
        plantAntigravityChild({
          dataRoot: join(connectAccountDir, "antigravity-acp"),
          rootSessionId: connectRootId,
          childId: "44444444-4444-4444-8444-444444444444",
          toolCallId,
          role: "Connect Account Child",
          content: "CONNECT_ACCOUNT_BRAIN_PROOF",
        })

        const storage = hostStorage()
        // Pre-seed a default-CLI session binding (no active account yet during Turn 1), then activate /connect account.
        type IntegrationDomain = Plugin.Context["integration"]
        type IntegrationInfo = Awaited<ReturnType<IntegrationDomain["get"]>>["data"]
        type IntegrationID = IntegrationInfo["id"]
        type CredentialConnection = Extract<IntegrationInfo["connections"][number], { type: "credential" }>
        type CredentialID = CredentialConnection["id"]
        type LocationDir = Awaited<ReturnType<IntegrationDomain["get"]>>["location"]["directory"]
        type ResolvedCredential = NonNullable<Awaited<ReturnType<IntegrationDomain["connection"]["resolve"]>>>
        type OAuthMethodID = Extract<ResolvedCredential, { readonly type: "oauth" }>["methodID"]
        const isIntegrationID = (v: string): v is IntegrationID => v.length > 0
        const isCredentialID = (v: string): v is CredentialID => v.length > 0
        const isLocationDir = (v: string): v is LocationDir => v.length > 0
        const isOAuthMethodID = (v: string): v is OAuthMethodID => v.length > 0
        const makeIntegrationID = (v: string): IntegrationID => {
          if (!isIntegrationID(v)) throw new Error("empty id")
          return v
        }
        const makeCredentialID = (v: string): CredentialID => {
          if (!isCredentialID(v)) throw new Error("empty cred")
          return v
        }
        const makeLocationDir = (v: string): LocationDir => {
          if (!isLocationDir(v)) throw new Error("empty dir")
          return v
        }
        const makeOAuthMethodID = (v: string): OAuthMethodID => {
          if (!isOAuthMethodID(v)) throw new Error("empty method id")
          return v
        }

        const agyCredId = makeCredentialID("cred_agy_connect")
        let connectActive = false
        const integration: NonNullable<NativeIntegrationBridgeDeps["integration"]> = {
          transform: async () => ({ dispose: async () => undefined }),
          get: async ({ integrationID }) => {
            const id = String(integrationID)
            const connections: CredentialConnection[] =
              id === "antigravity" && connectActive
                ? [{ type: "credential", id: agyCredId, label: "Connect Agy", method: "oauth" }]
                : []
            return {
              data: { id: makeIntegrationID(id), name: id, methods: [], connections },
              location: { directory: makeLocationDir(dir) },
            }
          },
          connection: {
            active: async (integrationID) =>
              integrationID === "antigravity" && connectActive
                ? { type: "credential", id: agyCredId, label: "Connect Agy", method: "oauth" }
                : undefined,
            resolve: async (conn) =>
              conn.type === "credential" && conn.id === agyCredId
                ? {
                    type: "oauth",
                    methodID: makeOAuthMethodID("oauth-personal"),
                    access: "acct_connect_agy",
                    refresh: "steward-managed",
                    expires: 4_102_444_800_000,
                    metadata: {
                      stewardAccountId: "acct_connect_agy",
                      stewardLabel: "Connect Agy",
                      accountDir: "acct_connect_agy",
                      oauthBinaryKind: "agy-cli",
                    },
                  }
                : undefined,
            status: async () => undefined,
          },
        }

        const host = pluginHostDouble({
          storage,
          directory: dir,
          agentGet: async () => ({
            data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          }),
          options: {
            harnesses: {
              antigravity: { bin: fakeAgyBin },
              devin: { bin: missingBin },
              "claude-acp": { bin: missingBin },
              cursor: { bin: missingBin },
              "github-copilot": { bin: missingBin },
            },
          },
        })
        Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
          if (sessionID === "ses_default_root" || sessionID === "ses_connect_root") {
            return {
              id: sessionID,
              agent: "build",
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
              location: { directory: dir },
              model: { providerID: "antigravity", id: "gemini-4-argon" },
            }
          }
          const created = host.sessionCreates.find((row) => row["id"] === sessionID)
          if (created !== undefined) return created
          throw new Error(`Session not found: ${sessionID}`)
        })
        Reflect.set(host.context, "integration", integration)

        const dispose = await setupDelegation(host.context)
        cleanups.push(dispose)

        const stamp = simulatedNativeIds("antigravity")
        const runAgyTurn = async (sessionID: string, text: string): Promise<readonly LanguageModelV3StreamPart[]> => {
          const driver = host.languages.get("antigravity")
          expect(driver).toBeDefined()
          const userMessage: LanguageModelV3Message = {
            role: "user",
            content: [{ type: "text", text }],
          }
          const res = await driver!.doStream(
            stamp.call(
              {
                prompt: [userMessage],
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-argon",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
          return await collect(res.stream)
        }

        // Turn 1: bind ses_default_root BEFORE /connect account exists (durable accountId: undefined)
        // and verify detachedChildWatcher correlates from default GEMINI_HOME (never connectAccountDir).
        const defaultTurnParts = await runAgyTurn("ses_default_root", "spawn-child default")
        expect(defaultTurnParts.filter((part) => part.type === "error")).toEqual([])

        // Activate /connect Antigravity account with isolated accountDir.
        connectActive = true
        host.emitEvent({ type: "credential.switched", data: { integrationID: "antigravity", credentialID: agyCredId } })
        for (let i = 0; i < 40; i += 1) {
          const doc = await readAuthState(storage, "antigravity")
          if (doc?.activeAccountId === "acct_oc_cred_agy_connect") break
          await Bun.sleep(25)
        }
        expect((await readAuthState(storage, "antigravity"))?.activeAccountId).toBe("acct_oc_cred_agy_connect")

        const readForeignChildRows = (parentID: string) =>
          host.sessionCreates
            .filter((row) => row["parentID"] === parentID)
            .map((row) => {
              const id = String(row["id"] ?? "")
              const parsedBinding = readSessionBindingDocument(storage.map.get(`bindings/${id}`))
              const foreignSub =
                parsedBinding.kind === "ok" && parsedBinding.binding.kind === "foreign-observed-child"
                  ? parsedBinding.binding.foreignSubagent
                  : undefined
              return {
                id,
                title: String(row["title"] ?? ""),
                agentId: foreignSub?.agentId ?? "",
                replayPromptId: foreignSub?.replayPromptId ?? "",
              }
            })

        const readChildReplayText = async (childSessionID: string, replayPromptId: string): Promise<string> => {
          const driver = host.languages.get("antigravity")
          expect(driver).toBeDefined()
          const childStamp = simulatedNativeIds("antigravity")
          const res = await driver!.doStream(
            childStamp.call(
              {
                prompt: [{ role: "user", content: [{ type: "text", text: "probe" }] }],
                headers: {
                  "x-opencode-session-id": childSessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                },
              },
              { ids: [replayPromptId], role: { agent: "antigravity-delegate", system: "" } },
            ),
          )
          const parts = await collect(res.stream)
          return parts
            .flatMap((part) => (part.type === "text-delta" ? [part.delta] : []))
            .join("")
        }

        const defaultChildren = readForeignChildRows("ses_default_root")
        expect(defaultChildren).toHaveLength(1)
        expect(defaultChildren[0]?.title).toContain("Default CLI Child")
        expect(defaultChildren[0]?.agentId).toBe("22222222-2222-4222-8222-222222222222")
        expect(defaultChildren.some((c) => c.title.includes("Connect Account Leak"))).toBe(false)
        const defaultReplay = await readChildReplayText(defaultChildren[0]!.id, defaultChildren[0]!.replayPromptId)
        expect(defaultReplay).toContain("DEFAULT_CLI_BRAIN_PROOF")
        expect(defaultReplay).not.toContain("CONNECT_ACCOUNT_BRAIN_LEAK")

        // Positive control: a new session bound to the active /connect account correlates from connectAccountDir.
        const connectTurnParts = await runAgyTurn("ses_connect_root", "spawn-child connect")
        expect(connectTurnParts.filter((part) => part.type === "error")).toEqual([])
        const connectChildren = readForeignChildRows("ses_connect_root")
        expect(connectChildren).toHaveLength(1)
        expect(connectChildren[0]?.title).toContain("Connect Account Child")
        expect(connectChildren[0]?.agentId).toBe("44444444-4444-4444-8444-444444444444")
        const connectReplay = await readChildReplayText(connectChildren[0]!.id, connectChildren[0]!.replayPromptId)
        expect(connectReplay).toContain("CONNECT_ACCOUNT_BRAIN_PROOF")
      },
    )
  })
})
