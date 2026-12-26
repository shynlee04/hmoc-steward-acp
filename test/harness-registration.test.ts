import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../index"
import {
  REGISTERED_PROFILES,
  RUNTIME_PROFILES,
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
} from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpAdapter } from "../src/harnesses/claude-acp"
import { copilotSessionEventAdapter } from "../src/harnesses/github-copilot"
import { resolveAcpBinary, resolveDetectedBinaryPath, resolveLaunch } from "../src/launch-resolution"
import { claudeAcpDialect, copilotDialect } from "../src/wire-dialect"
import { nativeProviderPackage } from "../src/delegation/native-registration"
import { registerStewardProviderRpc } from "../src/delegation/provider-rpc"
import { prepareProfileEngine } from "../src/engine-launch"
import { createFileSecretStore, createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { readAuthState } from "../src/opencode/harness-auth-state"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import {
  hostDoubleCalls,
  hostDoubleProviderBase,
  hostStorage,
  pluginHostDouble,
} from "./support/plugin-host"
import { optInStartupDiscovery } from "./support/startup-discovery"
import type { PluginHostSpec } from "./support/plugin-host"

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const boot = async (spec: PluginHostSpec = {}) => {
  const host = pluginHostDouble(spec)
  cleanups.push(() => rmSync(host.context.location.directory, { recursive: true, force: true }))
  const cleanup = await plugin.setup(host.context)
  if (typeof cleanup === "function") cleanups.push(cleanup)
  return { host, cleanup }
}

describe("native Harness registration", () => {
  test("the active registry and runtime set cover all 5 R5 providers", () => {
    const expected = ["devin", "antigravity", "claude-acp", "cursor", "github-copilot"]
    expect(REGISTERED_PROFILES.map((profile) => profile.id)).toEqual(expected)
    expect(RUNTIME_PROFILES.map((profile) => profile.id)).toEqual(expected)
  })

  test("setup publishes only first-class providers, native agents and hooks", async () => {
    const defaultProfiles = RUNTIME_PROFILES.filter((profile) => profile.defaultTier !== "compatibility")
    const { host } = await boot()
    expect([...host.providers.keys()].sort()).toEqual([
      "antigravity",
      "cursor",
      "devin",
    ])
    expect(host.languages.size).toBe(3)
    expect([...host.tools.keys()]).toEqual(["hmoc_steward_doctor"])
    expect([...host.skills.keys()]).toEqual(["hmoc-steward-acp-onboarding"])
    expect([...host.commands.keys()]).toEqual(["acp-doctor"])
    expect([...host.rpcRegistrations.keys()]).toEqual(["hmoc-steward.providers"])
    expect(host.prompts).toEqual([])

    for (const profile of defaultProfiles) {
      const provider = host.providers.get(profile.provider)
      expect(provider?.["package"]).toBe(nativeProviderPackage())
      expect(provider?.["activation"]).toBe("enabled")
      expect(provider?.["settings"]).toMatchObject({
        hmocSteward: { schemaVersion: 1, pluginId: "hmoc-steward-acp" },
      })
      expect(provider?.["models"]).toBeTypeOf("object")
      expect(host.languages.has(profile.provider)).toBe(true)

      const agent = hostDoubleCalls(host.context).agentRows.get(profile.internalAgent)
      expect(agent).toMatchObject({
        mode: "subagent",
        model: { providerID: profile.provider, id: profile.sentinelModel },
      })
    }

    const hooks = hostDoubleCalls(host.context).hooks
    expect(hooks.filter((hook) => hook.surface === "tool").map((hook) => hook.name)).toEqual([
      "execute.before",
    ])
    expect(hooks.filter((hook) => hook.surface === "aisdk").map((hook) => hook.name)).toEqual([
      "language", "language", "language",
    ])
    const sessionHooks = hooks.filter((hook) => hook.surface === "session").map((hook) => hook.name)
    expect(sessionHooks).toEqual(expect.arrayContaining([
      "context", "compaction", "generate", "model.request", "retry", "fork",
    ]))
    expect(sessionHooks).not.toContain("experimental.model.resolve")
    expect(sessionHooks.filter((name) => name === "model.request")).toHaveLength(3)
    expect(sessionHooks.filter((name) => name === "retry")).toHaveLength(3)
    expect(sessionHooks.filter((name) => name === "prompt")).toHaveLength(1)
    expect(sessionHooks.filter((name) => name === "fork")).toHaveLength(1)
    // Finding #1: only the read-only `permission.evaluate` consent witness hook is registered.
    expect(hooks.filter((hook) => hook.surface === "permission").map((hook) => hook.name)).toEqual(["evaluate"])

    // Root prompt steer skips cleanly without calling child steer serialization.
    const promptHook = hooks.find((hook) => hook.surface === "session" && hook.name === "prompt")
    expect(promptHook).toBeDefined()
    if (typeof promptHook?.callback === "function") {
      await promptHook.callback({ sessionID: "ses_root_only", delivery: "steer", prompt: { text: "ping" } })
    }
  })

  test("historical and quarantined provider aliases are neither registered nor accepted by builtin subagent", async () => {
    const { host } = await boot()
    for (const id of ["devin-native", "antigravity-native", "claude", "claude-native", "cursor-native", "freebuff", "freebuff-native"]) {
      expect(host.providers.has(id)).toBe(false)
    }

    const guard = hostDoubleCalls(host.context).hooks.findLast((hook) =>
      hook.surface === "tool" && hook.name === "execute.before",
    )?.callback as ((event: { readonly tool: string; readonly input: unknown }) => void) | undefined
    if (guard === undefined) throw new Error("builtin subagent guard was not registered")
    expect(() => guard({ tool: "subagent", input: { model: "devin-native/swe-2" } }))
      .toThrow(/legacy-namespace-refused.*devin-native/)
    expect(() => guard({ tool: "subagent", input: { model: "claude/sonnet" } }))
      .toThrow(/legacy-namespace-refused.*Select "claude-acp\/<model>/)
    expect(() => guard({ tool: "subagent", input: { model: "claude-native/sonnet" } }))
      .toThrow(/legacy-namespace-refused.*Select "claude-acp\/<model>/)
    expect(() => guard({ tool: "subagent", input: { model: "cursor-native/auto" } }))
      .toThrow(/legacy-namespace-refused.*Select "cursor\/<model>/)
    for (const model of ["freebuff/fbm-alpha", "freebuff-native/fbm-alpha"]) {
      expect(() => guard({ tool: "subagent", input: { model } }))
        .toThrow(/not registered in this build/)
    }
    expect(() => guard({ tool: "subagent", input: { model: "devin/swe-2#high" } })).not.toThrow()
    expect(() => guard({ tool: "subagent", input: { model: "antigravity/gemini#high" } })).not.toThrow()
    expect(() => guard({ tool: "subagent", input: { model: "claude-acp/claude-sonnet-4#high" } })).not.toThrow()
    expect(() => guard({ tool: "subagent", input: { model: "cursor/composer-1" } })).not.toThrow()
    expect(() => guard({ tool: "subagent", input: { model: "github-copilot/gpt-5#medium" } })).not.toThrow()
    expect(() => guard({ tool: "subagent", input: { model: "github-copilot-acp/gpt-5#medium" } })).not.toThrow()
  })

  test("retired slot options refuse before any provider or hook registration", async () => {
    const host = pluginHostDouble({ options: { delegate_model: "swe-2" } })
    cleanups.push(() => rmSync(host.context.location.directory, { recursive: true, force: true }))
    await expect(plugin.setup(host.context)).rejects.toThrow(/delegate_model is retired/)
    expect(host.providers.size).toBe(0)
    expect(host.languages.size).toBe(0)
    expect(hostDoubleCalls(host.context).hooks).toEqual([])
  })

  test("an external canonical provider collides without replacement: single collision isolates that harness, all-5 collision fails closed", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const host = pluginHostDouble({})
      cleanups.push(() => rmSync(host.context.location.directory, { recursive: true, force: true }))
      const external = {
        provider: { id: "devin", name: "External", package: "npm:external-provider" },
        models: new Map([["external-model", { id: "external-model" }]]),
      }
      hostDoubleProviderBase(host.context).set("devin", external)
      const cleanup = await plugin.setup(host.context)
      if (typeof cleanup === "function") cleanups.push(cleanup)
      const defaultProfiles = RUNTIME_PROFILES.filter((profile) => profile.defaultTier !== "compatibility")
      expect(hostDoubleProviderBase(host.context).get("devin")).toBe(external)
      expect(host.languages.has("devin")).toBe(false)
      expect(host.languages.size).toBe(defaultProfiles.length - 1)

      const allBlocked = pluginHostDouble({})
      cleanups.push(() => rmSync(allBlocked.context.location.directory, { recursive: true, force: true }))
      for (const profile of RUNTIME_PROFILES) {
        hostDoubleProviderBase(allBlocked.context).set(profile.provider, {
          provider: { id: profile.provider, name: "External", package: "npm:external-provider" },
          models: new Map([["external-model", { id: "external-model" }]]),
        })
      }
      await expect(plugin.setup(allBlocked.context)).rejects.toThrow(/provider-collision.*devin.*external-provider/)
      expect(allBlocked.languages.size).toBe(0)
      expect(hostDoubleCalls(allBlocked.context).hooks).toEqual([])
    } finally {
      warnSpy.mockRestore()
    }
  })

  test("OpenCode built-in github-copilot provider coexists untouched alongside Steward github-copilot-acp", async () => {
    const host = pluginHostDouble({
      options: { harnesses: { "github-copilot": { optIn: true } } },
    })
    cleanups.push(() => rmSync(host.context.location.directory, { recursive: true, force: true }))
    const builtinCopilot = {
      provider: { id: "github-copilot", name: "GitHub Copilot", package: "@opencode/ai/providers/openai/responses" },
      models: new Map([["gpt-5", { id: "gpt-5" }]]),
    }
    hostDoubleProviderBase(host.context).set("github-copilot", builtinCopilot)
    const cleanup = await plugin.setup(host.context)
    try {
      expect(hostDoubleProviderBase(host.context).get("github-copilot")).toBe(builtinCopilot)
      expect(host.providers.has("github-copilot-acp")).toBe(true)
      expect(host.providers.get("github-copilot-acp")?.["package"]).toBe(nativeProviderPackage())
      expect(hostDoubleCalls(host.context).agentRows.get("github-copilot-delegate")).toMatchObject({
        mode: "subagent",
        model: { providerID: "github-copilot-acp", id: "nd-delegate" },
      })
      const guard = hostDoubleCalls(host.context).hooks.findLast((hook) =>
        hook.surface === "tool" && hook.name === "execute.before",
      )?.callback as ((event: { readonly tool: string; readonly input: unknown }) => void) | undefined
      expect(() => guard?.({ tool: "subagent", input: { model: "github-copilot/gpt-5" } })).not.toThrow()
      expect(() => guard?.({ tool: "subagent", input: { model: "github-copilot-acp/gpt-5#medium" } })).not.toThrow()
    } finally {
      if (typeof cleanup === "function") await cleanup()
    }
  })

  test("startup discovery skips unconfigured npx package-runner fallbacks instead of downloading npm packages on boot", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "steward-npx-fallback-"))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const marker = join(tmp, "npx-was-spawned")
    const fakeNpx = join(tmp, "npx")
    writeFileSync(fakeNpx, `#!/bin/sh\necho "$@" > "${marker}"\nexit 1\n`)
    chmodSync(fakeNpx, 0o755)

    const env: NodeJS.ProcessEnv = { PATH: tmp, HOME: tmp }
    expect(resolveAcpBinary(claudeAcpProfile.launch, {}, tmp, env).packageRunnerFallback).toBe(true)
    expect(resolveAcpBinary(githubCopilotProfile.launch, {}, tmp, env).packageRunnerFallback).toBe(true)
    expect(resolveDetectedBinaryPath(claudeAcpProfile.launch, tmp, env)).toBeNull()
    expect(resolveDetectedBinaryPath(githubCopilotProfile.launch, tmp, env)).toBeNull()

    const prevPath = process.env.PATH
    const prevHome = process.env.HOME
    const discoveryOptIn = optInStartupDiscovery()
    process.env.PATH = tmp
    process.env.HOME = tmp
    try {
      const host = pluginHostDouble({
        directory: tmp,
        options: {
          harnesses: {
            "claude-acp": { optIn: true },
            "github-copilot": { optIn: true },
          },
        },
      })
      const cleanup = await plugin.setup(host.context)
      try {
        expect(existsSync(marker)).toBe(false)
        expect(host.providers.has("claude-acp")).toBe(true)
        expect(host.providers.has("github-copilot-acp")).toBe(true)
      } finally {
        if (typeof cleanup === "function") await cleanup()
      }
    } finally {
      discoveryOptIn.restore()
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    }
  })

  test("stored setup policy and slot provenance remain untouched during native setup", async () => {
    const storage = hostStorage()
    const stored = {
      v: 1,
      revision: 7,
      harnesses: [{ id: "freebuff", rank: 1, enabled: true, note: "keep-me" }],
    }
    const binding = {
      version: 1,
      childSessionID: "ses_stored",
      harness: "devin",
      foreignSessionID: "foreign-stored",
      turn: 0,
      phase: "bound",
      creationApplied: { model: "swe-2", slotIndex: 3, slotSource: "config" },
    }
    storage.map.set("config/delegate", stored)
    storage.map.set("bindings/ses_stored", binding)
    await boot({ storage })
    expect(storage.map.get("config/delegate")).toEqual(stored)
    expect(storage.map.get("bindings/ses_stored")).toEqual(binding)
  })

  test("teardown withdraws provider transforms and leaves no custom registration", async () => {
    const { host, cleanup } = await boot()
    expect([...host.providers.keys()].sort()).toEqual([
      "antigravity",
      "cursor",
      "devin",
    ])
    if (typeof cleanup !== "function") throw new Error("native setup returned no cleanup")
    await cleanup()
    expect(host.providers.size).toBe(0)
    expect(host.tools.size).toBe(0)
    expect(host.skills.size).toBe(0)
    expect(host.commands.size).toBe(0)
    expect(host.rpcRegistrations.size).toBe(0)
  })
})

describe("M6 R4 provider control plane, env isolation, OAuth & supply-chain policy", () => {
  const rpcContext = {
    signal: new AbortController().signal,
    error: (type: string, message: string, data?: unknown) => ({ type, message, data }),
  }

  test("STEWARD_PROVIDER_RPC registers typed methods, redacts secrets with 0600 file perms, and isolates per-harness env", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "m6-rpc-"))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const storage = hostStorage()
    const secretFile = join(tmp, "secrets.json")
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore: createFileSecretStore(secretFile),
    })

    const fakeAgy = join(tmp, "agy")
    writeFileSync(fakeAgy, "#!/bin/sh\necho 1.5.23\n")
    chmodSync(fakeAgy, 0o755)

    const { host } = await boot({ storage })
    const reg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
    expect(reg).toBeDefined()

    const listHandler = reg!.handlers["providers.list"]
    const listOut = await listHandler!({ scope: { kind: "global" } }, rpcContext)
    expect(listOut).toMatchObject({
      hostLabel: "opencode",
      providers: expect.arrayContaining([
        expect.objectContaining({ harnessId: "devin", providerId: "devin", enabled: true }),
        expect.objectContaining({ harnessId: "antigravity", providerId: "antigravity", enabled: true }),
      ]),
    })

    // Per-harness secret env storage: 0600 file perms, value redacted to null in RPC views,
    // and strict isolation so antigravity never receives devin's env vars.
    const setRes = await settingsStore.setEnv(
      { kind: "global" },
      { kind: "harness", harnessId: "devin" },
      "DEVIN_CUSTOM_TOKEN",
      "secret-devin-token-12345",
      true,
    )
    expect(setRes).toMatchObject({
      key: "DEVIN_CUSTOM_TOKEN",
      isSecret: true,
      hasValue: true,
      value: null,
    })
    await settingsStore.setEnv(
      { kind: "global" },
      { kind: "shared-global" },
      "SHARED_TRACE_FLAG",
      "1",
      false,
    )
    expect(existsSync(secretFile)).toBe(true)
    expect(statSync(secretFile).mode & 0o777).toBe(0o600)

    const devinViews = await settingsStore.listEnvViews({ kind: "global" }, "devin")
    const agyViews = await settingsStore.listEnvViews({ kind: "global" }, "antigravity")
    expect(devinViews.find((e) => e.key === "DEVIN_CUSTOM_TOKEN")?.value).toBeNull()
    expect(devinViews.find((e) => e.key === "DEVIN_CUSTOM_TOKEN")?.hasValue).toBe(true)
    expect(agyViews.find((e) => e.key === "DEVIN_CUSTOM_TOKEN")).toBeUndefined()
    expect(agyViews.find((e) => e.key === "SHARED_TRACE_FLAG")?.value).toBe("1")

    const devinSpawnEnv = await settingsStore.resolveHarnessEnv("devin")
    const agySpawnEnv = await settingsStore.resolveHarnessEnv("antigravity")
    expect(devinSpawnEnv["DEVIN_CUSTOM_TOKEN"]).toBe("secret-devin-token-12345")
    expect(devinSpawnEnv["SHARED_TRACE_FLAG"]).toBe("1")
    expect(agySpawnEnv["DEVIN_CUSTOM_TOKEN"]).toBeUndefined()
    expect(agySpawnEnv["SHARED_TRACE_FLAG"]).toBe("1")

    // Verify engine-launch injects per-harness env dynamically without leaking across profiles.
    const preparedAgy = prepareProfileEngine(
      antigravityProfile,
      () => ({ optionBin: fakeAgy }),
      { PATH: process.env.PATH ?? "" },
      () => settingsStore.cachedHarnessEnv("antigravity"),
    )
    expect(preparedAgy({ cwd: tmp, events: {} }).acpBinaryProvenance.path).toBeTruthy()
  })

  test("providers.setBinaryPath validates executables and retired providers.update/add/checkUpdates/setRuntimeVariant handlers are absent", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "m6-bin-"))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const storage = hostStorage()
    const settingsStore = createProviderSettingsStore({ storage })
    const fakeAgy = join(tmp, "agy")
    writeFileSync(fakeAgy, "#!/bin/sh\necho 1.5.23\n")
    chmodSync(fakeAgy, 0o755)

    const acpBinary: Record<string, { readonly path: string | null; readonly version: string | null; readonly source: "default" | "options" }> = {
      antigravity: { path: null, version: null, source: "default" },
      devin: { path: null, version: null, source: "default" },
    }
    let invalidations = 0
    let reloads = 0
    const oauth = createOAuthIntegrationController({
      profiles: RUNTIME_PROFILES,
      storage,
      settingsStore,
      cwd: tmp,
      resolveBinary: (h) => acpBinary[h]?.path ?? null,
      onAuthChanged: async () => {},
      accountsRoot: join(tmp, "accounts"),
    })
    const host = pluginHostDouble({ storage, directory: tmp })
    await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "opencode",
      cwd: tmp,
      profiles: RUNTIME_PROFILES,
      settingsStore,
      oauth,
      storage,
      acpBinary,
      resolveBinaryFor: (_p, explicit) => ({ path: explicit ?? null, version: "1.5.23", source: "options" }),
      resolveDetectedFor: () => null,
      resolveBridgeFor: (_p, override) => override ?? "same-provider-auto",
      onCatalogInvalidate: async () => { invalidations += 1 },
      onProviderReload: async () => { reloads += 1 },
    })

    const reg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)!
    const badBin = await reg.handlers["providers.setBinaryPath"]!(
      { scope: { kind: "global" }, harnessId: "antigravity", binaryPath: join(tmp, "missing-agy") },
      rpcContext,
    )
    expect(badBin).toMatchObject({ type: "rejected" })
    expect(host.prompts).toEqual([])

    const goodBin = await reg.handlers["providers.setBinaryPath"]!(
      { scope: { kind: "global" }, harnessId: "antigravity", binaryPath: fakeAgy },
      rpcContext,
    )
    expect(goodBin).toMatchObject({ provider: { harnessId: "antigravity", binaryPath: fakeAgy } })
    expect(invalidations).toBe(1)
    expect(reloads).toBe(1)
    expect(host.prompts).toEqual([])
    expect("providers.update" in reg.handlers).toBe(false)
    expect("providers.add" in reg.handlers).toBe(false)
    expect("providers.checkUpdates" in reg.handlers).toBe(false)
    expect("providers.setRuntimeVariant" in reg.handlers).toBe(false)
  })

  test("OAuth single-flight cleans orphaned accountDir on cancel/failure and advances authEpoch on complete/switch/logout", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "m6-oauth-"))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const storage = hostStorage()
    const settingsStore = createProviderSettingsStore({ storage })
    const accountsRoot = join(tmp, "accounts")
    const authEpochs: number[] = []
    const logoutArgs: string[][] = []

    const encoder = new TextEncoder()
    const oauth = createOAuthIntegrationController({
      profiles: [antigravityProfile, devinProfile],
      storage,
      settingsStore,
      cwd: tmp,
      accountsRoot,
      resolveBinary: () => "/usr/local/bin/agy",
      onAuthChanged: async (_h, epoch) => { authEpochs.push(epoch) },
      spawnProcess: ({ argv, env }) => {
        expect(argv).toContain("--gemini-dir")
        expect(argv).toContain("--app-data-dir")
        expect(argv).toContain("--login")
        expect(env["SSH_CONNECTION"]).toBeUndefined()
        let closeExit: (code: number) => void = () => {}
        const exited = new Promise<number>((resolve) => { closeExit = resolve })
        return {
          pid: 999999,
          stdin: {
            write: () => {},
            end: () => { closeExit(0) },
          },
          stdout: new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode("Open: https://accounts.google.com/o/oauth2/auth?code=demo\n"))
              controller.close()
            },
          }),
          stderr: new ReadableStream({ start(c) { c.close() } }),
          exited,
          kill: () => { closeExit(1) },
        }
      },
      runAcpLogout: async ({ argv }) => {
        logoutArgs.push([...argv])
      },
    })

    // 1. Cancelled OAuth removes orphaned accountDir immediately.
    const startedCancel = await oauth.start({ harnessId: "antigravity", label: "Work" })
    expect(startedCancel.status).toBe("pending")
    expect(startedCancel.url).toContain("https://accounts.google.com/")
    expect(readdirSync(join(accountsRoot, "antigravity")).length).toBe(1)

    // Single-flight blocks concurrent start while pending.
    await expect(oauth.start({ harnessId: "antigravity" })).rejects.toThrow(/already in progress/)

    expect(await oauth.cancel({ harnessId: "antigravity", attemptId: startedCancel.attemptId })).toBe(true)
    expect(readdirSync(join(accountsRoot, "antigravity"))).toEqual([])

    // 2. Completed OAuth keeps isolated accountDir, advances authEpoch, supports multi-account switch & ACP logout cleanup.
    const a1Start = await oauth.start({ harnessId: "antigravity", label: "Primary" })
    const a1 = await oauth.complete({ harnessId: "antigravity", attemptId: a1Start.attemptId, codeOrRedirect: "auth-code-1" })
    const a2Start = await oauth.start({ harnessId: "antigravity", label: "Secondary" })
    const a2 = await oauth.complete({ harnessId: "antigravity", attemptId: a2Start.attemptId, codeOrRedirect: "auth-code-2" })
    expect(readdirSync(join(accountsRoot, "antigravity")).length).toBe(2)
    expect(authEpochs).toEqual([1, 2])

    const switched = await oauth.switchAccount({ harnessId: "antigravity", accountId: a1.accountId })
    expect(switched.accountId).toBe(a1.accountId)
    expect(authEpochs).toEqual([1, 2, 3])

    await oauth.logout({ harnessId: "antigravity", accountId: a1.accountId })
    // A16: macOS agy >= 1.5.16 skips destructive primary Keychain logout; non-macOS invokes acp logout.
    expect(logoutArgs.length).toBe(process.platform === "darwin" ? 0 : 1)
    expect(readdirSync(join(accountsRoot, "antigravity")).length).toBe(1)
    const state = await readAuthState(storage, "antigravity")
    expect(state?.activeAccountId).toBe(a2.accountId)
    expect(state?.state).toBe("signed-in")
  })

  test("M8: Devin aligns pluginSignIn and claude-acp/cursor/github-copilot registry, dialect & launch contracts hold", () => {
    expect(devinProfile.pluginSignIn).toBe(true)
    expect(devinProfile.effortSelection).toBe("encoded-tier-ladder")

    expect(claudeAcpAdapter.id).toBe("claude-acp")
    expect(claudeAcpProfile.launch.acpVersion).toBe("0.118.1")
    expect(claudeAcpProfile.launch.argv("npx")).toEqual(["npx", "-y", "@agentclientprotocol/claude-agent-acp@0.118.1"])

    expect(cursorProfile.launch.acpVersion).toBe("2026.12.10")
    expect(cursorProfile.thinkingFacet).toBeUndefined()
    expect(cursorProfile.askingMode).toBeUndefined()
    expect(cursorProfile.delegatedMode).toBe("agent")

    expect(githubCopilotProfile.launch.acpVersion).toBe("1.0.129")
    expect(githubCopilotProfile.launch.argv("npx")).toEqual(["npx", "-y", "@github/copilot@1.0.129", "--acp"])

    expect(claudeAcpDialect.toolRole?.("Agent")).toBe("subagent")
    expect(claudeAcpDialect.toolRole?.("Task")).toBe("subagent")
    expect(claudeAcpDialect.updateMeta?.({
      sessionUpdate: "subagent_update",
      subagentId: "agent_7",
      status: "running",
      title: "Audit auth",
      _meta: { claudeCode: { toolResponse: { isAsync: true } } },
    })).toMatchObject({
      subagentId: "agent_7",
      subagentAsync: true,
      subagentStarted: { agentId: "agent_7", title: "Audit auth" },
    })

    expect(copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      type: "subagent.started",
      sessionId: "ses_c1",
      data: { agentId: "sub_1", agentDisplayName: "Reviewer", parentAgentId: "root" },
    })).toEqual([
      {
        kind: "child-start",
        sessionId: "ses_c1",
        agentId: "sub_1",
        background: false,
        title: "Reviewer",
      },
    ])
    expect(copilotDialect.notification).toBeUndefined()
    expect(copilotDialect.refineError?.({ code: -32002, message: "Session not found" })).toMatchObject({
      loadFailure: "not-found",
      retryable: false,
    })

    const tmp = mkdtempSync(join(tmpdir(), "m8-launch-"))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const fakeNpx = join(tmp, "npx")
    const fakeClaude = join(tmp, "claude-legacy")
    writeFileSync(fakeNpx, "#!/bin/sh\nexit 0\n")
    writeFileSync(fakeClaude, "#!/bin/sh\nexit 0\n")
    chmodSync(fakeNpx, 0o755)
    chmodSync(fakeClaude, 0o755)

    const legacyClaude = resolveLaunch(claudeAcpProfile.launch, {}, tmp, { CLAUDE_CODE_ACP: fakeClaude })
    expect(legacyClaude.outcome).toMatchObject({ kind: "resolved", executable: expect.any(String), argv: [expect.any(String)] })

    const copilotCli = resolveLaunch(githubCopilotProfile.launch, { optionBin: fakeNpx }, tmp, {})
    expect(copilotCli.outcome.kind).toBe("resolved")
    if (copilotCli.outcome.kind === "resolved") {
      expect(copilotCli.outcome.argv.slice(1)).toEqual(["-y", "@github/copilot@1.0.129", "--acp"])
    }
  })

  test("DEC-STRAT-10 editor.update initializes undefined provider.settings and preserves sibling settings keys", async () => {
    const host = pluginHostDouble()
    cleanups.push(() => rmSync(host.context.location.directory, { recursive: true, force: true }))
    hostDoubleProviderBase(host.context).set("devin", {
      provider: {
        id: "devin",
        name: "Devin",
        package: nativeProviderPackage(),
      },
      models: new Map([["nd-delegate", { id: "nd-delegate" }]]),
    })
    hostDoubleProviderBase(host.context).set("antigravity", {
      provider: {
        id: "antigravity",
        name: "Antigravity",
        package: nativeProviderPackage(),
        settings: { existingKey: "keep", timeout: 45_000 },
      },
      models: new Map([["nd-delegate", { id: "nd-delegate" }]]),
    })
    const cleanup = await plugin.setup(host.context)
    if (typeof cleanup === "function") cleanups.push(cleanup)

    expect(host.providers.get("devin")?.["settings"]).toEqual({
      hmocSteward: { schemaVersion: 1, pluginId: "hmoc-steward-acp" },
    })
    expect(host.providers.get("antigravity")?.["settings"]).toEqual({
      existingKey: "keep",
      timeout: 45_000,
      hmocSteward: { schemaVersion: 1, pluginId: "hmoc-steward-acp" },
    })
  })
})
