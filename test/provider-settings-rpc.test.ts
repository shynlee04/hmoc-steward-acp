import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isHostPlatformFs, isWindowsPlatform, pathFor, readArtifactIdentity, realPathOf, resolveCrossOsEnv } from "../src/cross-os-platform"
import { setupDelegation } from "../src/delegation/server"
import * as providerRpcModule from "../src/delegation/provider-rpc"
import { registerStewardProviderRpc, type StewardProviderRpcDeps } from "../src/delegation/provider-rpc"
import * as providerRpcSummaryModule from "../src/delegation/provider-rpc-summary"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile, devinProfile, githubCopilotProfile } from "../src/harness-profile"
import type { HarnessProfile } from "../src/harness-profile"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { validateEnvKey } from "../src/opencode/provider-secret-keys"
import { createFileSecretStore, createProviderSettingsStore, ProviderSettingsUnreadableError } from "../src/opencode/provider-settings-store"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { STEWARD_PROVIDER_RPC, type ProviderBridgeMode } from "../src/protocol/provider-rpc"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostDoubleCalls, hostStorage, pluginHostDouble } from "./support/plugin-host"
import { testToken } from "./support/test-tokens"

type AcpBinaryProvenance = StewardProviderRpcDeps["acpBinary"][string]

const tempDirs: string[] = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const makeBinaryProvenance = (binPath: string): AcpBinaryProvenance => {
  const resolved = realPathOf(binPath)
  return {
    path: resolved,
    version: "1.0.0",
    source: "options",
    identity: readArtifactIdentity(resolved),
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

type StewardRpcMethod = keyof typeof STEWARD_PROVIDER_RPC.methods

const validateStandard = async (
  schema: {
    readonly "~standard": {
      readonly validate: (value: unknown) =>
        | { readonly value?: unknown; readonly issues?: ReadonlyArray<{ readonly message: string }> }
        | Promise<{ readonly value?: unknown; readonly issues?: ReadonlyArray<{ readonly message: string }> }>
    }
  },
  value: unknown,
  label: string,
): Promise<unknown> => {
  const result = await schema["~standard"].validate(value)
  if ("issues" in result && result.issues !== undefined && result.issues.length > 0) {
    throw new Error(`${label} schema validation failed: ${result.issues.map((issue) => issue.message).join("; ")}`)
  }
  return "value" in result ? result.value : value
}

const invokeRpc = async (
  host: ReturnType<typeof pluginHostDouble>,
  method: StewardRpcMethod,
  input: unknown,
): Promise<unknown> => {
  const spec = STEWARD_PROVIDER_RPC.methods[method]
  const validatedInput = await validateStandard(spec.input, input, `${method}.input`)
  const reg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
  if (reg === undefined) throw new Error("STEWARD_PROVIDER_RPC not registered")
  const handler = reg.handlers[method]
  if (handler === undefined) throw new Error(`Missing RPC handler: ${method}`)
  const controller = new AbortController()
  const rawOutput = await handler(validatedInput, {
    signal: controller.signal,
    error: (code: string, message: string) => {
      throw new Error(`${code}: ${message}`)
    },
  })
  return await validateStandard(spec.output, rawOutput, `${method}.output`)
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("STEWARD_PROVIDER_RPC & provider settings/auth integration (R4)", () => {
  test("publishing-key env names are rejected at settings time via the shared reserved-env predicate", async () => {
    for (const key of ["NPM_FIXTURE_PUBLISH_KEY", "npm_fixture_publish_key", "DEVIN_DEPLOY_KEY", "some_deploy_key"]) {
      expect(() => validateEnvKey(key)).toThrow(/reserved/)
    }
    expect(validateEnvKey("FIXTURE_VISIBLE_SETTING")).toBe("FIXTURE_VISIBLE_SETTING")

    const dir = makeTempDir("steward-publishing-env-")
    const storage = hostStorage()
    const store = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv: { platform: process.platform, arch: process.arch, env: process.env, homedir: dir },
    })
    await expect(
      store.setEnv({ kind: "global" }, { kind: "shared-global" }, "NPM_FIXTURE_PUBLISH_KEY", "fixture-publish", true),
    ).rejects.toThrow(/reserved/)
    await expect(
      store.setEnv({ kind: "global" }, { kind: "harness", harnessId: "devin" }, "devin_deploy_key", "fixture-deploy", false),
    ).rejects.toThrow(/reserved/)
  })

  test("retired update/add/variant RPC methods and production update port exports are absent while list, overrides, read-only customProviders, and redacted env stay live", async () => {
    expect("createProductionUpdatePort" in providerRpcModule).toBe(false)
    expect("probeBinaryVersionOnce" in providerRpcSummaryModule).toBe(false)
    for (const retiredMethod of [
      "providers.add",
      "providers.update",
      "providers.checkUpdates",
      "providers.setRuntimeVariant",
    ] as const) {
      expect(retiredMethod in STEWARD_PROVIDER_RPC.methods).toBe(false)
    }

    const dir = makeTempDir("steward-rpc-")
    const storage = hostStorage()
    storage.map.set("provider-settings/global", {
      v: 1,
      overrides: {},
      customProviders: [
        {
          harnessId: "verified-acp",
          providerId: "verified-acp",
          displayName: "Verified ACP",
          source: "registry",
          agentIdOrCommand: FAKE_BIN,
        },
      ],
      env: [],
    })
    const host = pluginHostDouble({ storage, directory: dir })
    const secretStore = createMemorySecretStore()
    const osEnv = {
      platform: process.platform,
      arch: process.arch,
      env: process.env,
      homedir: dir,
    }
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore,
      osEnv,
    })

    const profiles: readonly HarnessProfile[] = [antigravityProfile, devinProfile, claudeAcpProfile]
    const oauth = createOAuthIntegrationController({
      profiles,
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => FAKE_BIN,
      onAuthChanged: async () => {},
    })

    const fakeProvenance = makeBinaryProvenance(FAKE_BIN)
    const acpBinary: Record<string, AcpBinaryProvenance> = {
      antigravity: fakeProvenance,
      devin: fakeProvenance,
      "claude-acp": fakeProvenance,
    }
    const invalidated: string[] = []
    let reloads = 0

    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "test-host",
      cwd: dir,
      profiles,
      settingsStore,
      oauth,
      storage,
      acpBinary,
      resolveBinaryFor: (_profile, explicitBin) =>
        explicitBin ? makeBinaryProvenance(explicitBin) : fakeProvenance,
      resolveDetectedFor: (profile) => (profile.id === "devin" ? FAKE_BIN : null),
      resolveBridgeFor: (_profile, override): ProviderBridgeMode => override ?? true,
      onCatalogInvalidate: async (harnessId) => {
        invalidated.push(harnessId)
      },
      onProviderReload: async () => {
        reloads += 1
      },
      osEnv,
      launchEnv: process.env,
    })

    expect(host.rpcRegistrations.has(STEWARD_PROVIDER_RPC.id)).toBe(true)
    const registeredHandlers = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)?.handlers ?? {}
    for (const retiredMethod of [
      "providers.add",
      "providers.update",
      "providers.checkUpdates",
      "providers.setRuntimeVariant",
    ] as const) {
      expect(retiredMethod in registeredHandlers).toBe(false)
    }

    const initialRaw = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
    expect(isRecord(initialRaw)).toBe(true)
    const initial = isRecord(initialRaw) ? initialRaw : {}
    expect(initial["hostLabel"]).toBe("test-host")
    expect("capabilities" in initial).toBe(false)
    const initialProviders = Array.isArray(initial["providers"]) ? initial["providers"].filter(isRecord) : []
    expect(initialProviders.map((p) => p["harnessId"])).toEqual(["antigravity", "devin", "claude-acp", "verified-acp"])
    expect(initialProviders.find((p) => p["harnessId"] === "devin")?.["detectedBinaryPath"]).toBe(FAKE_BIN)
    expect(initialProviders.find((p) => p["harnessId"] === "verified-acp")?.["authStatus"]).toBe("unknown")
    for (const p of initialProviders) {
      expect("updateState" in p).toBe(false)
      expect("canApplyUpdate" in p).toBe(false)
      expect("canUpdateFromSource" in p).toBe(false)
      expect("runtimeVariant" in p).toBe(false)
    }

    // setEnabled / setBinaryPath / setBridgeMode across global + project scopes + providers.changed event
    const enabledRes = await invokeRpc(host, "providers.setEnabled", {
      scope: { kind: "project", directory: dir },
      harnessId: "devin",
      enabled: false,
    })
    expect(isRecord(enabledRes) && isRecord(enabledRes["provider"]) ? enabledRes["provider"]["enabled"] : undefined).toBe(false)

    const binRes = await invokeRpc(host, "providers.setBinaryPath", {
      scope: { kind: "global" },
      harnessId: "antigravity",
      binaryPath: FAKE_BIN,
    })
    expect(isRecord(binRes) && isRecord(binRes["provider"]) ? binRes["provider"]["binaryPath"] : undefined).toBe(FAKE_BIN)

    const bridgeRes = await invokeRpc(host, "providers.setBridgeMode", {
      scope: { kind: "project", directory: dir },
      harnessId: "antigravity",
      bridge: "same-provider",
    })
    expect(isRecord(bridgeRes) && isRecord(bridgeRes["provider"]) ? bridgeRes["provider"]["bridgeMode"] : undefined).toBe("same-provider")
    expect(invalidated).toContain("devin")
    expect(invalidated).toContain("antigravity")
    expect(reloads).toBeGreaterThanOrEqual(2)
    expect(host.emittedEvents.some((ev) => ev.name === "providers.changed")).toBe(true)

    const afterOverridesRaw = await invokeRpc(host, "providers.list", {
      scope: { kind: "project", directory: dir },
    })
    const afterOverridesProviders =
      isRecord(afterOverridesRaw) && Array.isArray(afterOverridesRaw["providers"])
        ? afterOverridesRaw["providers"].filter(isRecord)
        : []
    const devinSummary = afterOverridesProviders.find((p) => p["harnessId"] === "devin")
    const agySummary = afterOverridesProviders.find((p) => p["harnessId"] === "antigravity")
    expect(devinSummary?.["enabled"]).toBe(false)
    expect(agySummary?.["binaryPath"]).toBe(FAKE_BIN)
    expect(agySummary?.["bridgeMode"]).toBe("same-provider")

    const beforeEnv = invalidated.length
    const beforeEnvReloads = reloads
    // env.set / env.remove: secret redaction (value: null) + strict per-harness non-leakage
    const sharedPlainRaw = await invokeRpc(host, "providers.env.set", {
      scope: { kind: "global" },
      envScope: { kind: "shared-global" },
      key: "HTTP_PROXY",
      value: "http://127.0.0.1:8888",
      isSecret: false,
    })
    expect(
      isRecord(sharedPlainRaw) && isRecord(sharedPlainRaw["entry"]) ? sharedPlainRaw["entry"]["value"] : undefined,
    ).toBe("http://127.0.0.1:8888")

    const devinSecretRaw = await invokeRpc(host, "providers.env.set", {
      scope: { kind: "global" },
      envScope: { kind: "harness", harnessId: "devin" },
      key: "DEVIN_API_KEY",
      value: "top-secret-devin-token",
      isSecret: true,
    })
    const devinEntry = isRecord(devinSecretRaw) && isRecord(devinSecretRaw["entry"]) ? devinSecretRaw["entry"] : {}
    expect(devinEntry["value"]).toBeNull()
    expect(devinEntry["isSecret"]).toBe(true)
    expect(devinEntry["hasValue"]).toBe(true)

    await invokeRpc(host, "providers.env.set", {
      scope: { kind: "global" },
      envScope: { kind: "harness", harnessId: "antigravity" },
      key: "AGY_SECRET_KEY",
      value: "top-secret-agy-token",
      isSecret: true,
    })

    const listedAfterEnv = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
    const listedProviders =
      isRecord(listedAfterEnv) && Array.isArray(listedAfterEnv["providers"])
        ? listedAfterEnv["providers"].filter(isRecord)
        : []
    const devinListed = listedProviders.find((p) => p["harnessId"] === "devin")
    const devinEnvRows = Array.isArray(devinListed?.["env"]) ? devinListed["env"].filter(isRecord) : []
    expect(devinEnvRows.find((e) => e["key"] === "DEVIN_API_KEY")).toMatchObject({
      key: "DEVIN_API_KEY",
      isSecret: true,
      hasValue: true,
      value: null,
    })
    expect(JSON.stringify(listedAfterEnv)).not.toContain("top-secret-devin-token")
    expect(JSON.stringify(listedAfterEnv)).not.toContain("top-secret-agy-token")

    const resolvedDevinEnv = await settingsStore.resolveHarnessEnv("devin", dir)
    const resolvedAgyEnv = await settingsStore.resolveHarnessEnv("antigravity", dir)
    const expectedDevinVal = "top-secret-devin-token"
    const expectedAgyVal = "top-secret-agy-token"
    expect(resolvedDevinEnv).toEqual({
      HTTP_PROXY: "http://127.0.0.1:8888",
      DEVIN_API_KEY: expectedDevinVal,
    })
    expect(resolvedAgyEnv).toEqual({
      HTTP_PROXY: "http://127.0.0.1:8888",
      AGY_SECRET_KEY: expectedAgyVal,
    })

    const removedRaw = await invokeRpc(host, "providers.env.remove", {
      scope: { kind: "global" },
      envScope: { kind: "harness", harnessId: "devin" },
      key: "DEVIN_API_KEY",
    })
    expect(removedRaw).toEqual({ removed: true })
    expect(await settingsStore.resolveHarnessEnv("devin", dir)).toEqual({
      HTTP_PROXY: "http://127.0.0.1:8888",
    })
    expect(invalidated.slice(beforeEnv)).toEqual(["antigravity", "devin", "claude-acp", "devin", "antigravity", "devin"])
    expect(reloads - beforeEnvReloads).toBe(4)

    await reg.dispose()
  })

  test("auth start/complete/cancel/switchAccount/logout enforce single-flight, clean orphan accountDir, and advance authEpoch", async () => {
    const dir = makeTempDir("steward-auth-")
    const accountsRoot = join(dir, "accounts")
    mkdirSync(accountsRoot, { recursive: true })
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const secretStore = createMemorySecretStore()
    const osEnv = {
      platform: process.platform,
      arch: process.arch,
      env: process.env,
      homedir: dir,
    }
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore,
      osEnv,
    })

    const profiles: readonly HarnessProfile[] = [antigravityProfile, devinProfile]
    const authChangedEpochs: number[] = []
    let releaseFirstSpawn: (() => void) | undefined
    let firstSpawnStarted: (() => void) | undefined
    const enteredFirstSpawn = new Promise<void>((resolve) => {
      firstSpawnStarted = resolve
    })
    let spawnCount = 0
    const authUrls = [
      "https://auth.example.invalid/oauth/attempt-1",
      "https://auth.example.invalid/oauth/attempt-2",
      "https://auth.example.invalid/oauth/attempt-3",
    ]
    const logoutCalls: string[] = []
    const fakeProvenance = makeBinaryProvenance(FAKE_BIN)

    const oauth = createOAuthIntegrationController({
      profiles,
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot,
      osEnv,
      resolveBinary: () => FAKE_BIN,
      onAuthChanged: async (_harnessId, authEpoch) => {
        authChangedEpochs.push(authEpoch)
      },
      spawnProcess: () => {
        spawnCount += 1
        const idx = spawnCount
        const url = authUrls[idx - 1] ?? `https://auth.example.invalid/oauth/attempt-${idx}`
        if (idx === 1) {
          let resolveExit!: (code: number) => void
          const exited = new Promise<number>((resolve) => {
            resolveExit = resolve
          })
          return {
            stdout: new ReadableStream({
              async start(controller) {
                firstSpawnStarted?.()
                await new Promise<void>((resolve) => {
                  releaseFirstSpawn = resolve
                })
                controller.enqueue(new TextEncoder().encode(`Visit: ${url}\n`))
                controller.close()
                resolveExit(0)
              },
            }),
            stderr: new ReadableStream({ start(c) { c.close() } }),
            writeStdin: () => {},
            exited,
            kill: () => {},
          }
        }
        return {
          stdout: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`Visit: ${url}\nSigned in account-${idx}@example.com\n`))
              controller.close()
            },
          }),
          stderr: new ReadableStream({ start(c) { c.close() } }),
          writeStdin: () => {},
          exited: Promise.resolve(0),
          kill: () => {},
        }
      },
      runAcpLogout: async (input) => {
        logoutCalls.push(input.argv.join(" "))
      },
    })

    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "test-auth-host",
      cwd: dir,
      profiles,
      settingsStore,
      oauth,
      storage,
      acpBinary: { antigravity: fakeProvenance, devin: fakeProvenance },
      resolveBinaryFor: () => fakeProvenance,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })

    // Single-flight serialization on concurrent auth.start calls for the same harness.
    const start1Promise = invokeRpc(host, "providers.auth.start", {
      harnessId: "antigravity",
      methodId: "oauth-personal",
    })
    await enteredFirstSpawn

    let secondResolved = false
    const start2Promise = invokeRpc(host, "providers.auth.start", {
      harnessId: "antigravity",
      methodId: "oauth-personal",
    }).then((res) => {
      secondResolved = true
      return res
    })

    await Bun.sleep(20)
    expect(secondResolved).toBe(false)
    releaseFirstSpawn?.()
    const [start1Raw, start2Outcome] = await Promise.all([
      start1Promise,
      start2Promise.catch((err: unknown) => err),
    ])
    expect(secondResolved).toBe(false)
    expect(start2Outcome).toBeInstanceOf(Error)
    expect(start2Outcome instanceof Error ? start2Outcome.message : "").toMatch(/sign-in is already in progress/)

    const start1 = isRecord(start1Raw) ? start1Raw : {}
    expect(start1["status"]).toBe("pending")

    const agyAccountsDir = join(accountsRoot, "antigravity")
    expect(existsSync(agyAccountsDir)).toBe(true)

    // Cancelling the pending attempt cleans up any orphan <accountDir>.
    expect(typeof start1["attemptId"]).toBe("string")
    const cancelRes = await invokeRpc(host, "providers.auth.cancel", {
      harnessId: "antigravity",
      attemptId: start1["attemptId"],
    })
    expect(cancelRes).toEqual({ harnessId: "antigravity", cancelled: true })
    if (existsSync(agyAccountsDir)) {
      const remaining = readdirSync(agyAccountsDir)
      expect(remaining).toHaveLength(0)
    }

    // Complete first account -> advances authEpoch; then sign in second account and switchAccount -> advances authEpoch again.
    const startARaw = await invokeRpc(host, "providers.auth.start", {
      harnessId: "antigravity",
      methodId: "oauth-personal",
    })
    const startA = isRecord(startARaw) ? startARaw : {}
    expect(typeof startA["attemptId"]).toBe("string")
    const completedARaw = await invokeRpc(host, "providers.auth.complete", {
      harnessId: "antigravity",
      attemptId: startA["attemptId"],
      codeOrRedirect: "code-alpha",
    })
    const completedA = isRecord(completedARaw) && isRecord(completedARaw["account"]) ? completedARaw["account"] : {}
    expect(typeof completedA["accountId"]).toBe("string")
    expect(authChangedEpochs.length).toBeGreaterThanOrEqual(1)
    const epoch1 = authChangedEpochs.at(-1)!

    const startBRaw = await invokeRpc(host, "providers.auth.start", {
      harnessId: "antigravity",
      methodId: "oauth-personal",
    })
    const startB = isRecord(startBRaw) ? startBRaw : {}
    await invokeRpc(host, "providers.auth.complete", {
      harnessId: "antigravity",
      attemptId: startB["attemptId"],
      codeOrRedirect: "code-beta",
    })
    const epoch2 = authChangedEpochs.at(-1)!
    expect(epoch2).toBeGreaterThan(epoch1)

    const switchedRaw = await invokeRpc(host, "providers.auth.switchAccount", {
      harnessId: "antigravity",
      accountId: completedA["accountId"],
    })
    const switchedAccount =
      isRecord(switchedRaw) && isRecord(switchedRaw["activeAccount"]) ? switchedRaw["activeAccount"] : {}
    expect(switchedAccount["accountId"]).toBe(completedA["accountId"])
    const epoch3 = authChangedEpochs.at(-1)!
    expect(epoch3).toBeGreaterThan(epoch2)

    const logoutRaw = await invokeRpc(host, "providers.auth.logout", { harnessId: "antigravity" })
    expect(logoutRaw).toEqual({ harnessId: "antigravity", signedOut: true })
    if (osEnv.platform === "darwin") {
      expect(logoutCalls).toHaveLength(0)
    } else {
      expect(logoutCalls.length).toBeGreaterThanOrEqual(1)
    }
    expect(authChangedEpochs.at(-1)!).toBeGreaterThan(epoch3)

    await reg.dispose()
  })

  test("Act On #12: macOS (darwin) uniformly skips acpLogout regardless of Antigravity binary path while non-Darwin (linux/win32) invokes it", async () => {
    const dir = makeTempDir("steward-logout-platform-")
    const runLogoutCheck = async (input: {
      readonly platform: "darwin" | "linux" | "win32"
      readonly arch: "arm64" | "x64"
      readonly binaryPath: string
      readonly accountsRoot: string
      readonly homedir: string
    }) => {
      const storage = hostStorage()
      storage.map.set("auth-state/antigravity", {
        v: 1,
        harness: "antigravity",
        state: "signed-in",
        recordedAt: "2026-12-06T00:00:00Z",
        authEpoch: 1,
        activeAccountId: "acct_keychain",
        accounts: [
          {
            accountId: "acct_keychain",
            label: "Primary",
            recordedAt: "2026-12-06T00:00:00Z",
            accountDir: "acct_keychain",
            oauthBinaryKind: "agy-cli",
          },
        ],
      })
      const useMemFs = input.platform === "win32" || !isHostPlatformFs(input.platform)
      if (!useMemFs) {
        mkdirSync(join(input.accountsRoot, "antigravity", "acct_keychain"), { recursive: true })
      }
      const osEnv = resolveCrossOsEnv({
        platform: input.platform,
        arch: input.arch,
        homedir: input.homedir,
        env: { PATH: process.env.PATH ?? "" },
      })
      const settingsStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
      })
      const logoutArgvs: Array<readonly string[]> = []
      const removedDirs: string[] = []
      const epochs: number[] = []
      const oauth = createOAuthIntegrationController({
        profiles: [antigravityProfile],
        storage,
        settingsStore,
        cwd: dir,
        accountsRoot: input.accountsRoot,
        osEnv,
        ...(useMemFs ? { fs: { mkdir: async () => {}, rm: async (d) => { removedDirs.push(d) } } } : {}),
        resolveBinary: () => input.binaryPath,
        onAuthChanged: async (_h, epoch) => {
          epochs.push(epoch)
        },
        runAcpLogout: async ({ argv }) => {
          logoutArgvs.push(argv)
        },
      })
      try {
        const signedOut = await oauth.logout({ harnessId: "antigravity" })
        expect(signedOut).toBe(true)
        expect(epochs.length).toBe(1)
        expect(epochs[0]).toBeGreaterThan(1)
        return { logoutArgvs, removedDirs, useMemFs }
      } finally {
        await oauth.dispose()
      }
    }

    const darwinAgyRoot = isHostPlatformFs("darwin") ? join(dir, "darwin-agy") : "/tmp/darwin-agy"
    const darwinAgy = await runLogoutCheck({
      platform: "darwin",
      arch: "arm64",
      binaryPath: "/opt/bin/agy",
      accountsRoot: darwinAgyRoot,
      homedir: isHostPlatformFs("darwin") ? dir : "/tmp/home",
    })
    expect(darwinAgy.logoutArgvs).toEqual([])
    if (darwinAgy.useMemFs) expect(darwinAgy.removedDirs).toEqual([pathFor("darwin").join(darwinAgyRoot, "antigravity", "acct_keychain")])
    else expect(existsSync(join(darwinAgyRoot, "antigravity", "acct_keychain"))).toBe(false)

    const darwinCustomRoot = isHostPlatformFs("darwin") ? join(dir, "darwin-custom") : "/tmp/darwin-custom"
    const darwinCustom = await runLogoutCheck({
      platform: "darwin",
      arch: "arm64",
      binaryPath: FAKE_BIN,
      accountsRoot: darwinCustomRoot,
      homedir: isHostPlatformFs("darwin") ? dir : "/tmp/home",
    })
    expect(darwinCustom.logoutArgvs).toEqual([])
    if (darwinCustom.useMemFs) expect(darwinCustom.removedDirs).toEqual([pathFor("darwin").join(darwinCustomRoot, "antigravity", "acct_keychain")])
    else expect(existsSync(join(darwinCustomRoot, "antigravity", "acct_keychain"))).toBe(false)

    const linuxRoot = isHostPlatformFs("linux") ? join(dir, "linux-agy") : "/tmp/linux-agy"
    const linux = await runLogoutCheck({
      platform: "linux",
      arch: "x64",
      binaryPath: "/usr/local/bin/agy",
      accountsRoot: linuxRoot,
      homedir: isHostPlatformFs("linux") ? dir : "/tmp/home",
    })
    expect(linux.logoutArgvs).toHaveLength(1)
    expect(linux.logoutArgvs[0]).toContain("--gemini-dir")
    if (linux.useMemFs) expect(linux.removedDirs).toEqual([pathFor("linux").join(linuxRoot, "antigravity", "acct_keychain")])
    else expect(existsSync(join(linuxRoot, "antigravity", "acct_keychain"))).toBe(false)

    const win32Result = await runLogoutCheck({
      platform: "win32",
      arch: "x64",
      binaryPath: "C:\\bin\\agy.exe",
      accountsRoot: "C:\\Users\\tester\\accounts",
      homedir: "C:\\Users\\tester",
    })
    expect(win32Result.logoutArgvs).toHaveLength(1)
    expect(win32Result.logoutArgvs[0]).toContain("--gemini-dir")
    expect(win32Result.logoutArgvs[0]).toContain("C:\\Users\\tester\\accounts\\antigravity\\acct_keychain")
    expect(win32Result.removedDirs).toEqual(["C:\\Users\\tester\\accounts\\antigravity\\acct_keychain"])
  })

  test("progressive fallback when ctx.rpc, ctx.integration, and ctx.credential are absent", async () => {
    const dir = makeTempDir("steward-fallback-")
    const storage = hostStorage()
    const hostWithoutRpc = pluginHostDouble({ storage, directory: dir, rpcAbsent: true })
    const secretStore = createMemorySecretStore()
    const osEnv = {
      platform: process.platform,
      arch: process.arch,
      env: process.env,
      homedir: dir,
    }
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore,
      osEnv,
    })
    const profiles: readonly HarnessProfile[] = [antigravityProfile, devinProfile]
    const fakeProvenance = makeBinaryProvenance(FAKE_BIN)

    const oauth = createOAuthIntegrationController({
      profiles,
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => FAKE_BIN,
      onAuthChanged: async () => {},
    })

    // registerStewardProviderRpc degrades gracefully when ctx.rpc is absent.
    const rpcReg = await registerStewardProviderRpc({
      rpc: hostWithoutRpc.context.rpc,
      hostLabel: "no-rpc-host",
      cwd: dir,
      profiles,
      settingsStore,
      oauth,
      storage,
      acpBinary: { antigravity: fakeProvenance, devin: fakeProvenance },
      resolveBinaryFor: () => fakeProvenance,
      resolveDetectedFor: () => null,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })
    expect(hostWithoutRpc.rpcRegistrations.size).toBe(0)
    await rpcReg.dispose()

    // setupDelegation completes cleanly without ctx.rpc, ctx.integration, or ctx.credential.
    const disposeSetup = await setupDelegation(hostWithoutRpc.context)
    await disposeSetup()
  })

  test("multi-scope store keeps activeProjectDirectory cache isolated from global and other-project mutations", async () => {
    const root = makeTempDir("steward-multiscope-")
    const projA = join(root, "proj-a")
    const projB = join(root, "proj-b")
    mkdirSync(projA, { recursive: true })
    mkdirSync(projB, { recursive: true })
    const storage = hostStorage()
    const secretStore = createMemorySecretStore()
    const binGlobal = join(root, "bin-global")
    const binA = join(root, "bin-a")
    const binB = join(root, "bin-b")
    for (const bin of [binGlobal, binA, binB]) {
      writeFileSync(bin, "#!/bin/sh\necho 1.0.0\n")
      chmodSync(bin, 0o755)
    }

    const store = createProviderSettingsStore({
      storage,
      secretStore,
      activeProjectDirectory: projA,
      knownHarnessIds: ["devin"],
    })
    await store.setBinaryPath({ kind: "project", directory: projA }, "devin", binA)
    await store.setEnv({ kind: "project", directory: projA }, { kind: "harness", harnessId: "devin" }, "DEVIN_A_TOKEN", "val-a", true)

    // Mutate global and another project /proj-b -> projA active cache must not lose binA or leak binB/val-b.
    await store.setBinaryPath({ kind: "global" }, "devin", binGlobal)
    await store.setBinaryPath({ kind: "project", directory: projB }, "devin", binB)
    await store.setEnv({ kind: "global" }, { kind: "shared-global" }, "HTTP_PROXY", "http://global:8080", false)
    await store.setEnv({ kind: "project", directory: projB }, { kind: "harness", harnessId: "devin" }, "DEVIN_B_TOKEN", "val-b", true)

    expect(store.cachedBinaryPath("devin")).toBe(binA)
    expect(store.cachedHarnessEnv("devin")).toEqual({
      HTTP_PROXY: "http://global:8080",
      DEVIN_A_TOKEN: "val-a",
    })
  })

  test("setupDelegation enforces setEnabled, keeps persisted local customProviders unmounted, and omits retired update/add/variant RPC handlers", async () => {
    const dir = makeTempDir("steward-live-server-")
    const localBin = join(dir, "my-custom-acp")
    writeFileSync(localBin, readFileSync(FAKE_BIN))
    chmodSync(localBin, 0o755)

    const storage = hostStorage()
    storage.map.set("provider-settings/global", {
      v: 1,
      overrides: {},
      customProviders: [
        {
          harnessId: "legacy-local-acp",
          providerId: "legacy-local-acp",
          displayName: "Legacy Local ACP",
          source: "local",
          agentIdOrCommand: localBin,
        },
      ],
      env: [],
    })
    const host = pluginHostDouble({
      storage,
      directory: dir,
      options: { devin_bin: FAKE_BIN, antigravity_bin: FAKE_BIN },
    })
    const prevDiscovery = process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
    process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = "0"
    let dispose: (() => Promise<void>) | undefined
    try {
      dispose = await setupDelegation(host.context)

      // 1. providers.setEnabled(false) disables published models, blocks language doStream & subagent execute.before; true restores.
      await invokeRpc(host, "providers.setEnabled", {
        scope: { kind: "project", directory: dir },
        harnessId: "devin",
        enabled: false,
      })
      const modelsOff = await host.context.model.list()
      const devinModelsOff = (modelsOff?.data ?? []).filter((m) => m.providerID === "devin")
      expect(devinModelsOff.length).toBeGreaterThanOrEqual(1)
      expect(devinModelsOff.every((m) => m.enabled === false)).toBe(true)

      const devinLang = host.languages.get("devin")
      expect(devinLang).toBeDefined()
      const res = await devinLang!.doStream(
        simulatedNativeIds("devin").call({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        }),
      )
      const reader = res.stream.getReader()
      const first = await reader.read()
      expect(first.value?.type).toBe("stream-start")
      const second = await reader.read()
      expect(second.value?.type).toBe("error")

      const calls = hostDoubleCalls(host.context)
      const beforeHooks = calls.hooks.filter((h) => h.surface === "tool" && h.name === "execute.before")
      await expect((async () => {
        for (const h of beforeHooks) {
          if (typeof h.callback === "function") {
            await h.callback({ tool: "subagent", input: { agent: "devin-delegate", prompt: "test" } })
          }
        }
      })()).rejects.toThrow(/disabled/)

      await invokeRpc(host, "providers.setEnabled", {
        scope: { kind: "project", directory: dir },
        harnessId: "devin",
        enabled: true,
      })
      const modelsOn = await host.context.model.list()
      const devinModelsOn = (modelsOn?.data ?? []).filter((m) => m.providerID === "devin")
      expect(devinModelsOn.every((m) => m.enabled === true)).toBe(true)

      // 2. Persisted source: "local" records never mount, and retired add/update/checkUpdates/setRuntimeVariant handlers are absent.
      expect(host.providers.has("legacy-local-acp")).toBe(false)
      expect(hostDoubleCalls(host.context).agentRows.has("legacy-local-acp-delegate")).toBe(false)

      const handlers = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)?.handlers ?? {}
      expect("providers.add" in handlers).toBe(false)
      expect("providers.update" in handlers).toBe(false)
      expect("providers.checkUpdates" in handlers).toBe(false)
      expect("providers.setRuntimeVariant" in handlers).toBe(false)

      const listRaw = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const listedProviders = isRecord(listRaw) && Array.isArray(listRaw["providers"]) ? listRaw["providers"].filter(isRecord) : []
      const copilot = listedProviders.find((p) => p["harnessId"] === githubCopilotProfile.id)
      expect(copilot).toBeDefined()
      expect("runtimeVariant" in (copilot ?? {})).toBe(false)
      expect("updateState" in (copilot ?? {})).toBe(false)
    } finally {
      if (prevDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = prevDiscovery
      if (dispose !== undefined) await dispose()
    }
  })

  test("server.ts branches legacy agy_acp_server.par to GEMINI_HOME + AGY_ACP_FORCE_FILE_STORAGE without --gemini-dir", async () => {
    const dir = makeTempDir("steward-legacy-agy-")
    const agyLegacyPar = join(dir, "agy_acp_server.par")
    const capturedLegacyArgsFile = join(dir, "legacy-argv.json")
    const capturedLegacyEnvFile = join(dir, "legacy-env.json")
    writeFileSync(
      agyLegacyPar,
      `#!/usr/bin/env bun
const fs = require("fs");
const readline = require("readline");
fs.writeFileSync(${JSON.stringify(capturedLegacyArgsFile)}, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(${JSON.stringify(capturedLegacyEnvFile)}, JSON.stringify(process.env));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
    else if (msg.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "leg_1" } }) + "\\n");
  } catch {}
});
process.stdin.on("end", () => process.exit(0));
`,
    )
    chmodSync(agyLegacyPar, 0o755)
    const legacyStorage = hostStorage()
    legacyStorage.map.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      recordedAt: "2026-12-04T00:00:00Z",
      authEpoch: 2,
      activeAccountId: "acct_legacy",
      accounts: [
        {
          accountId: "acct_legacy",
          label: "LegacyAcct",
          recordedAt: "2026-12-04T00:00:00Z",
          accountDir: "acct_legacy",
        },
      ],
    })
    const missing = join(dir, "nonexistent-bin")
    const legacyHost = pluginHostDouble({
      storage: legacyStorage,
      directory: dir,
      options: {
        antigravity_bin: agyLegacyPar,
        devin_bin: missing,
        harnesses: {
          "claude-acp": { bin: missing },
          cursor: { bin: missing },
          "github-copilot": { bin: missing },
        },
      },
    })
    const prevDiscovery = process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
    delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
    try {
      const disposeLegacy = await setupDelegation(legacyHost.context)
      await disposeLegacy()
      const legacyArgv: unknown = existsSync(capturedLegacyArgsFile) ? JSON.parse(readFileSync(capturedLegacyArgsFile, "utf8")) : []
      const legacyEnv: unknown = existsSync(capturedLegacyEnvFile) ? JSON.parse(readFileSync(capturedLegacyEnvFile, "utf8")) : {}
      expect(Array.isArray(legacyArgv) ? legacyArgv : []).not.toContain("--gemini-dir")
      expect(isRecord(legacyEnv) ? legacyEnv["AGY_ACP_FORCE_FILE_STORAGE"] : undefined).toBe("1")
      expect(isRecord(legacyEnv) ? String(legacyEnv["GEMINI_HOME"] ?? "") : "").toMatch(/antigravity[/\\]acct_legacy$/)
      expect(isRecord(legacyEnv) ? legacyEnv["SSH_CONNECTION"] : undefined).toBeUndefined()
    } finally {
      if (prevDiscovery !== undefined) process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = prevDiscovery
    }
  })

  test("OAuth post-submitCode failure cleans orphan accountDir and dispose() aborts pending spawns", async () => {
    const dir = makeTempDir("steward-oauth-cleanup-")
    const accountsRoot = join(dir, "accounts")
    mkdirSync(accountsRoot, { recursive: true })
    const storage = hostStorage()
    const osEnv = { platform: process.platform, arch: process.arch, env: process.env, homedir: dir }
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })

    let shouldFailAuthChanged = true
    let killedCount = 0
    let spawnSeq = 0
    const pendingExits: Array<(code: number) => void> = []
    const oauth = createOAuthIntegrationController({
      profiles: [antigravityProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot,
      osEnv,
      resolveBinary: () => FAKE_BIN,
      onAuthChanged: async () => {
        if (shouldFailAuthChanged) throw new Error("simulated post-submitCode persistence error")
      },
      spawnProcess: () => {
        spawnSeq += 1
        const idx = spawnSeq
        if (idx === 1) {
          return {
            stdout: new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode("Visit: https://auth.example.invalid/oauth/code-test\n"))
                c.close()
              },
            }),
            stderr: new ReadableStream({ start(c) { c.close() } }),
            stdin: { write: () => {}, end: () => {} },
            exited: Promise.resolve(0),
            kill: () => {},
          }
        }
        let resolveExit!: (code: number) => void
        const exited = new Promise<number>((resolve) => {
          resolveExit = resolve
        })
        pendingExits.push(resolveExit)
        return {
          stdout: new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("Visit: https://auth.example.invalid/oauth/dispose-test\n"))
              c.close()
            },
          }),
          stderr: new ReadableStream({ start(c) { c.close() } }),
          stdin: { write: () => {}, end: () => {} },
          exited,
          kill: () => {
            killedCount += 1
            resolveExit(1)
          },
        }
      },
    })

    const started = await oauth.start({ harnessId: "antigravity", methodId: "oauth-personal" })
    const agyDir = join(accountsRoot, "antigravity")
    expect(readdirSync(agyDir).length).toBe(1)

    await expect(
      oauth.complete({ harnessId: "antigravity", attemptId: started.attemptId, codeOrRedirect: "valid-code" }),
    ).rejects.toThrow(/post-submitCode/)
    expect(readdirSync(agyDir)).toHaveLength(0)

    shouldFailAuthChanged = false
    await oauth.start({ harnessId: "antigravity", methodId: "oauth-personal" })
    expect(readdirSync(agyDir).length).toBe(1)
    await oauth.dispose()
    expect(readdirSync(agyDir)).toHaveLength(0)
    expect(killedCount).toBe(1)
  })

  test("ADR-15D: setupDelegation registers all 5 active harnesses into ctx.integration while preserving zero-setup Provider.Info activation and probing real CLI version", async () => {
    const dir = makeTempDir("steward-acp-lane-isolation-")
    const versionBin = join(dir, "mock-devin-cli")
    writeFileSync(versionBin, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'devin 3000.99.7 (test)'; exit 0; fi\n")
    chmodSync(versionBin, 0o755)

    let integrationTransformCalls = 0
    const updatedIntegrations = new Map<string, { id: string; name: string }>()
    const registeredMethods: Array<{ readonly integrationID: string; readonly methodType: string }> = []
    const storage = hostStorage()
    const host = pluginHostDouble({
      storage,
      directory: dir,
      options: {
        devin_bin: versionBin,
        antigravity_bin: FAKE_BIN,
        harnesses: {
          "claude-acp": { optIn: true },
          "github-copilot": { optIn: true },
        },
      },
    })
    Reflect.set(host.context, "integration", {
      transform: async (fn: (editor: {
        update(id: string, mutate: (entry: { id: string; name: string }) => void): void
        method: { update(reg: { readonly integrationID: string; readonly method: { readonly type: string } }): void }
      }) => void) => {
        integrationTransformCalls += 1
        fn({
          update: (id, mutate) => {
            const entry = updatedIntegrations.get(id) ?? { id, name: id }
            mutate(entry)
            updatedIntegrations.set(id, entry)
          },
          method: {
            update: (reg) => {
              registeredMethods.push({ integrationID: reg.integrationID, methodType: reg.method.type })
            },
          },
        })
        return { dispose: async () => {} }
      },
    })

    const dispose = await setupDelegation(host.context)
    try {
      const expectedProviders = ["devin", "antigravity", "claude-acp", "cursor", "github-copilot-acp"] as const
      expect(integrationTransformCalls).toBe(1)
      expect([...updatedIntegrations.keys()].sort()).toEqual([...expectedProviders].sort())
      expect(registeredMethods.filter((m) => m.methodType === "command")).toEqual([])

      // Zero stored OpenCode credentials: every Provider.Info keeps activation: "enabled",
      // integrationID === profile.provider, and sourceConnection === undefined (REQ-HM-05).
      for (const providerID of expectedProviders) {
        const providerRow = host.providers.get(providerID)
        expect(providerRow).toBeDefined()
        expect(providerRow?.["integrationID"]).toBe(providerID)
        expect(providerRow?.["activation"]).toBe("enabled")
        expect(providerRow?.["sourceConnection"]).toBeUndefined()
      }

      const rawList = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      expect(isRecord(rawList)).toBe(true)
      const hostLabel = isRecord(rawList) ? rawList["hostLabel"] : undefined
      expect(typeof hostLabel === "string" && hostLabel.length > 0).toBe(true)
      const providersList = isRecord(rawList) && Array.isArray(rawList["providers"]) ? rawList["providers"] : []
      const devin = providersList.find((p): p is Record<string, unknown> => isRecord(p) && p["harnessId"] === "devin")
      expect(devin?.["displayName"]).toBe("Devin")
      expect(devin?.["binaryPath"]).toBeNull()
      expect(devin?.["version"]).toBe("3000.99.7")
    } finally {
      await dispose()
    }
  })

  test("R1.3: probeBinaryVersionOnce strips secret and loader-injection env vars in resolveEffectiveVersion", async () => {
    const dir = makeTempDir("steward-env-probe-")
    const envKeysFile = join(dir, "probe-env-keys.txt")
    const envMarkerFile = join(dir, "probe-env-marker.txt")
    const probeBin = join(dir, "mock-devin-probe")
    writeFileSync(
      probeBin,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  env | cut -d= -f1 > ${JSON.stringify(envKeysFile)}
  printf '%s' "$SAFE_PROBE_MARKER" > ${JSON.stringify(envMarkerFile)}
  echo "devin 3000.16.16"
fi
`,
    )
    chmodSync(probeBin, 0o755)

    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const launchEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      NPM_TOKEN: testToken("secret-npm", "-token"),
      DEVIN_CLOUD: "secret-devin-cloud",
      ANTHROPIC_API_KEY: testToken("secret-foreign", "-anthropic"),
      NODE_OPTIONS: "--require=/tmp/evil.js",
      LD_PRELOAD: "/tmp/evil.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      SAFE_PROBE_MARKER: "kept-ok",
    }
    const osEnv = resolveCrossOsEnv({ env: launchEnv, homedir: dir })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => probeBin,
      onAuthChanged: async () => {},
    })
    const acpBinary: Record<string, AcpBinaryProvenance> = {
      devin: { path: probeBin, version: null, source: "options" },
    }

    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "probe-host",
      cwd: dir,
      profiles: [devinProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary,
      resolveBinaryFor: () => ({ path: probeBin, version: null, source: "options" }),
      resolveDetectedFor: () => probeBin,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      launchEnv,
    })

    try {
      const listRaw = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      const providers = isRecord(listRaw) && Array.isArray(listRaw["providers"]) ? listRaw["providers"].filter(isRecord) : []
      expect(providers.find((p) => p["harnessId"] === "devin")?.["version"]).toBe("3000.16.16")
      expect(existsSync(envKeysFile)).toBe(true)
      const keys = new Set(
        readFileSync(envKeysFile, "utf8")
          .split(/\r?\n/)
          .map((k) => k.trim())
          .filter((k) => k.length > 0),
      )
      expect(readFileSync(envMarkerFile, "utf8")).toBe("kept-ok")
      expect(keys.has("NPM_TOKEN")).toBe(false)
      expect(keys.has("DEVIN_CLOUD")).toBe(false)
      expect(keys.has("ANTHROPIC_API_KEY")).toBe(false)
      expect(keys.has("NODE_OPTIONS")).toBe(false)
      expect(keys.has("LD_PRELOAD")).toBe(false)
      expect(keys.has("DYLD_INSERT_LIBRARIES")).toBe(false)
    } finally {
      await reg.dispose()
    }
  })

  test("R1.5: setupDelegation resolves base acpBinary before computing --gemini-dir so symlinked/fallback agy_acp_server.par gets GEMINI_HOME", async () => {
    const dir = makeTempDir("steward-par-race-")
    const homeDir = join(dir, "home")
    const localBinDir = join(homeDir, ".local", "bin")
    mkdirSync(localBinDir, { recursive: true })
    const parServer = join(dir, "agy_acp_server.par")
    const capturedArgsFile = join(dir, "par-argv.json")
    const capturedEnvFile = join(dir, "par-env.json")
    writeFileSync(
      parServer,
      `#!${process.execPath}
import { writeFileSync } from "node:fs";
import readline from "node:readline";
writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(process.argv.slice(2)));
writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify(process.env));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
    else if (msg.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "par_1" } }) + "\\n");
  } catch {}
});
process.stdin.on("end", () => process.exit(0));
`,
    )
    chmodSync(parServer, 0o755)
    symlinkSync(parServer, join(localBinDir, "agy"))

    const storage = hostStorage()
    storage.map.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      recordedAt: "2026-12-04T00:00:00Z",
      authEpoch: 1,
      activeAccountId: "acct_par",
      accounts: [
        { accountId: "acct_par", label: "ParAcct", recordedAt: "2026-12-04T00:00:00Z", accountDir: "acct_par" },
      ],
    })
    const missing = join(dir, "missing-bin")
    const host = pluginHostDouble({
      storage,
      directory: dir,
      options: {
        devin_bin: missing,
        harnesses: {
          "claude-acp": { bin: missing },
          cursor: { bin: missing },
          "github-copilot": { bin: missing },
        },
      },
    })

    const prevHome = process.env["HOME"]
    const prevPath = process.env["PATH"]
    const prevAgy = process.env["AGY_ACP_BIN"]
    const prevDiscovery = process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
    process.env["HOME"] = homeDir
    process.env["PATH"] = dir
    delete process.env["AGY_ACP_BIN"]
    delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
    try {
      const dispose = await setupDelegation(host.context)
      await dispose()
      expect(existsSync(capturedArgsFile)).toBe(true)
      expect(existsSync(capturedEnvFile)).toBe(true)
      const argv: unknown = JSON.parse(readFileSync(capturedArgsFile, "utf8"))
      const env: unknown = JSON.parse(readFileSync(capturedEnvFile, "utf8"))
      expect(Array.isArray(argv) ? argv : []).not.toContain("--gemini-dir")
      expect(isRecord(env) ? env["AGY_ACP_FORCE_FILE_STORAGE"] : undefined).toBe("1")
      expect(isRecord(env) ? String(env["GEMINI_HOME"] ?? "") : "").toMatch(/antigravity[/\\]acct_par$/)
      expect(isRecord(env) ? env["SSH_CONNECTION"] : undefined).toBeUndefined()
    } finally {
      if (prevHome === undefined) delete process.env["HOME"]
      else process.env["HOME"] = prevHome
      if (prevPath === undefined) delete process.env["PATH"]
      else process.env["PATH"] = prevPath
      if (prevAgy === undefined) delete process.env["AGY_ACP_BIN"]
      else process.env["AGY_ACP_BIN"] = prevAgy
      if (prevDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = prevDiscovery
    }
  })

  test("R1.8 & R2.1: hasLiveCatalogAuth requires matching scoped live rows and pluginSignIn:false defaults unknown", async () => {
    const dir = makeTempDir("steward-auth-truth-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ env: process.env, homedir: dir })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })

    const cliBin = join(dir, "copilot")
    writeFileSync(cliBin, "#!/bin/sh\necho 1.0.0\n")
    chmodSync(cliBin, 0o755)
    const cliProv = makeBinaryProvenance(cliBin)
    const externalProfile: HarnessProfile = { ...devinProfile, id: "ext-test", provider: "ext-test", pluginSignIn: false }
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile, externalProfile, githubCopilotProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => cliBin,
      onAuthChanged: async () => {},
    })

    const acpBinary: Record<string, AcpBinaryProvenance> = {
      devin: cliProv,
      "ext-test": cliProv,
      "github-copilot": cliProv,
    }

    // Plant bare static models + mismatched/non-catalog rows: must return "unknown", never "external"!
    storage.map.set("catalog-evidence/devin", {
      v: 1,
      harness: "devin",
      models: ["swe-2"],
      updates: [
        {
          source: "context-overflow",
          observedAt: "2026-12-04T00:00:00.000Z",
          foreignSessionID: "f_1",
          harness: "devin",
          acpBinary: cliProv,
          authEpoch: 0,
          accountId: "default",
          cwd: dir,
          model: { choices: ["swe-2"] },
        },
        {
          source: "session/new",
          observedAt: "2026-12-04T00:00:00.000Z",
          foreignSessionID: "f_2",
          harness: "devin",
          acpBinary: cliProv,
          // Stale epoch: out of scope under the provider-catalog lens
          // (cross-workspace rows count; epoch still partitions).
          authEpoch: 99,
          accountId: "default",
          cwd: join(dir, "other-cwd"),
          model: { choices: ["swe-2"] },
        },
      ],
    })
    storage.map.set("catalog-evidence/ext-test", {
      v: 1,
      harness: "ext-test",
      models: ["ext-model"],
      updates: [],
    })

    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "truth-host",
      cwd: dir,
      profiles: [devinProfile, externalProfile, githubCopilotProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary,
      resolveBinaryFor: () => cliProv,
      resolveDetectedFor: () => cliBin,
      resolveBridgeFor: () => true,
      resolveAuthEpoch: () => 0,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })

    try {
      const listBefore = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      const beforeRows = isRecord(listBefore) && Array.isArray(listBefore["providers"]) ? listBefore["providers"].filter(isRecord) : []
      expect(beforeRows.find((p) => p["harnessId"] === "devin")?.["authStatus"]).toBe("unknown")
      expect(beforeRows.find((p) => p["harnessId"] === "ext-test")?.["authStatus"]).toBe("unknown")

      // Provider-catalog lens: a same-epoch complete row from ANOTHER
      // workspace also promotes (cwd is provenance, not membership).
      storage.map.set("catalog-evidence/devin", {
        v: 1,
        harness: "devin",
        updates: [
          {
            source: "session/new",
            observedAt: "2026-12-04T00:00:00.000Z",
            foreignSessionID: "f_other_ws",
            harness: "devin",
            acpBinary: cliProv,
            authEpoch: 0,
            accountId: "default",
            cwd: join(dir, "other-cwd"),
            model: { choices: ["swe-2"] },
          },
        ],
      })
      const crossWsRaw = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      const crossWsRows = isRecord(crossWsRaw) && Array.isArray(crossWsRaw["providers"]) ? crossWsRaw["providers"].filter(isRecord) : []
      expect(crossWsRows.find((p) => p["harnessId"] === "devin")?.["authStatus"]).toBe("external")

      // Matching scoped live catalog row promotes authStatus to "external".
      storage.map.set("catalog-evidence/devin", {
        v: 1,
        harness: "devin",
        updates: [
          {
            source: "session/new",
            observedAt: "2026-12-04T00:00:00.000Z",
            foreignSessionID: "f_live",
            harness: "devin",
            acpBinary: cliProv,
            authEpoch: 0,
            accountId: "default",
            cwd: dir,
            model: { choices: ["swe-2"] },
          },
        ],
      })
      const listAfter = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      const afterRows = isRecord(listAfter) && Array.isArray(listAfter["providers"]) ? listAfter["providers"].filter(isRecord) : []
      expect(afterRows.find((p) => p["harnessId"] === "devin")?.["authStatus"]).toBe("external")
    } finally {
      await reg.dispose()
    }
  })

  test("newest in-scope catalog row governs hasLiveCatalogAuth and persisted read-only customProviders default authStatus unknown", async () => {
    const dir = makeTempDir("steward-rpc-hardening-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ env: { ...process.env, XDG_DATA_HOME: dir, HOME: dir }, homedir: dir })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })

    const cliBin = join(dir, "copilot")
    const regAgentBin = join(dir, "verified-custom")
    for (const bin of [cliBin, regAgentBin]) {
      writeFileSync(bin, "#!/bin/sh\necho 1.0.0\n")
      chmodSync(bin, 0o755)
    }

    storage.map.set("provider-settings/global", {
      v: 1,
      overrides: {},
      customProviders: [
        {
          harnessId: "verified-custom",
          providerId: "verified-custom",
          displayName: "Verified Custom",
          source: "registry",
          agentIdOrCommand: regAgentBin,
        },
      ],
      env: [],
    })

    const digestlessProv: AcpBinaryProvenance = {
      path: realPathOf(cliBin),
      version: "1.0.0",
      source: "options",
    }
    const acpBinary: Record<string, AcpBinaryProvenance> = {
      devin: digestlessProv,
      "claude-acp": digestlessProv,
      "github-copilot": makeBinaryProvenance(cliBin),
    }

    // Older in-scope row has choices, but NEWER in-scope complete row has empty choices -> newest in-scope row governs ("unknown").
    // Also a digestless row whose version mismatches ("2.0.0" vs "1.0.0") must stay "unknown".
    storage.map.set("catalog-evidence/devin", {
      v: 1,
      harness: "devin",
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-04T00:00:00.000Z",
          foreignSessionID: "f_old",
          harness: "devin",
          acpBinary: digestlessProv,
          authEpoch: 0,
          accountId: "default",
          cwd: dir,
          model: { choices: ["swe-2"] },
        },
        {
          source: "session/new",
          observedAt: "2026-12-05T00:00:00.000Z",
          foreignSessionID: "f_new",
          harness: "devin",
          acpBinary: digestlessProv,
          authEpoch: 0,
          accountId: "default",
          cwd: dir,
          model: { choices: [] },
        },
      ],
    })
    storage.map.set("catalog-evidence/claude-acp", {
      v: 1,
      harness: "claude-acp",
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-05T00:00:00.000Z",
          foreignSessionID: "f_ver_mismatch",
          harness: "claude-acp",
          acpBinary: { ...digestlessProv, version: "2.0.0" },
          authEpoch: 0,
          accountId: "default",
          cwd: dir,
          model: { choices: ["claude-sonnet"] },
        },
      ],
    })

    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile, claudeAcpProfile, githubCopilotProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => cliBin,
      onAuthChanged: async () => {},
    })

    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "hardening-host",
      cwd: dir,
      profiles: [devinProfile, claudeAcpProfile, githubCopilotProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary,
      resolveBinaryFor: (_profile, configuredPath) => makeBinaryProvenance(configuredPath ?? cliBin),
      resolveDetectedFor: () => cliBin,
      resolveBridgeFor: () => true,
      resolveAuthEpoch: () => 0,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })

    try {
      const listed = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      const listedProviders = isRecord(listed) && Array.isArray(listed["providers"]) ? listed["providers"].filter(isRecord) : []
      const devinRow = listedProviders.find((p) => p["harnessId"] === "devin")
      const claudeRow = listedProviders.find((p) => p["harnessId"] === "claude-acp")
      const customRow = listedProviders.find((p) => p["harnessId"] === "verified-custom")
      expect(devinRow?.["authStatus"]).toBe("unknown")
      expect(claudeRow?.["authStatus"]).toBe("unknown")
      expect(customRow?.["authStatus"]).toBe("unknown")
    } finally {
      await reg.dispose()
    }
  })

  test("providers.list projects account ownership ('opencode-connect' vs 'steward-local') across typed and legacy auth rows", async () => {
    const dir = makeTempDir("steward-rpc-ownership-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ env: { ...process.env, HOME: dir }, homedir: dir })
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv,
    })

    // Seed explicit Wave-3 ownership records on devin and legacy credentialId rows on antigravity.
    storage.map.set("auth-state/devin", {
      v: 1,
      harness: "devin",
      state: "signed-in",
      recordedAt: "2026-12-06T00:00:00.000Z",
      authEpoch: 2,
      activeAccountId: "acct_connect_dev",
      accounts: [
        {
          accountId: "acct_connect_dev",
          label: "Connect Devin",
          recordedAt: "2026-12-06T00:00:00.000Z",
          oauthBinaryKind: "api-key",
          ownership: { kind: "opencode-connect", credentialId: "cred_dev_1" },
        },
        {
          accountId: "acct_local_dev",
          label: "Steward Local Devin",
          recordedAt: "2026-12-06T00:01:00.000Z",
          oauthBinaryKind: "api-key",
          ownership: { kind: "steward-local" },
        },
      ],
    })
    storage.map.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      recordedAt: "2026-12-06T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct_legacy_connect",
      accounts: [
        {
          accountId: "acct_legacy_connect",
          label: "Legacy Connect Agy",
          recordedAt: "2026-12-06T00:00:00.000Z",
          accountDir: "acct_legacy_connect",
          oauthBinaryKind: "agy-cli",
          credentialId: "cred_agy_legacy",
        },
        {
          accountId: "acct_legacy_local",
          label: "Legacy Local Agy",
          recordedAt: "2026-12-06T00:01:00.000Z",
          accountDir: "acct_legacy_local",
          oauthBinaryKind: "agy-cli",
        },
      ],
    })

    const profiles: readonly HarnessProfile[] = [devinProfile, antigravityProfile]
    const fakeProvenance = makeBinaryProvenance(FAKE_BIN)
    const oauth = createOAuthIntegrationController({
      profiles,
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => FAKE_BIN,
      onAuthChanged: async () => {},
    })
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "ownership-host",
      cwd: dir,
      profiles,
      settingsStore,
      oauth,
      storage,
      acpBinary: { devin: fakeProvenance, antigravity: fakeProvenance },
      resolveBinaryFor: () => fakeProvenance,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })

    try {
      const listed = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      const providers = isRecord(listed) && Array.isArray(listed["providers"])
        ? listed["providers"].filter(isRecord)
        : []

      const devinRow = providers.find((p) => p["harnessId"] === "devin")
      const devinAccounts = Array.isArray(devinRow?.["accounts"]) ? devinRow["accounts"].filter(isRecord) : []
      expect(devinAccounts).toEqual([
        {
          accountId: "acct_connect_dev",
          label: "Connect Devin",
          active: true,
          recordedAt: "2026-12-06T00:00:00.000Z",
          ownership: "opencode-connect",
        },
        {
          accountId: "acct_local_dev",
          label: "Steward Local Devin",
          active: false,
          recordedAt: "2026-12-06T00:01:00.000Z",
          ownership: "steward-local",
        },
      ])

      const agyRow = providers.find((p) => p["harnessId"] === "antigravity")
      const agyAccounts = Array.isArray(agyRow?.["accounts"]) ? agyRow["accounts"].filter(isRecord) : []
      expect(agyAccounts).toEqual([
        {
          accountId: "acct_legacy_connect",
          label: "Legacy Connect Agy",
          active: true,
          recordedAt: "2026-12-06T00:00:00.000Z",
          ownership: "opencode-connect",
        },
        {
          accountId: "acct_legacy_local",
          label: "Legacy Local Agy",
          active: false,
          recordedAt: "2026-12-06T00:01:00.000Z",
          ownership: "steward-local",
        },
      ])
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })

  test("providers.list probes deps.acpBinary[id].path when resolveDetectedFor returns null and respects packageRunnerFallback only without binaryPath override", async () => {
    const dir = makeTempDir("steward-acp-bin-fallback-")
    const optBin = join(dir, "mock-devin-opt")
    writeFileSync(optBin, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'devin 3000.99.7 (opt)'; exit 0; fi\n")
    chmodSync(optBin, 0o755)
    const fallbackRunner = join(dir, "mock-npx-runner")
    writeFileSync(fallbackRunner, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'devin 3000.88.1 (runner)'; exit 0; fi\n")
    chmodSync(fallbackRunner, 0o755)

    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ env: process.env, homedir: dir })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => optBin,
      onAuthChanged: async () => {},
    })
    const acpBinary: Record<string, AcpBinaryProvenance> = {
      devin: { path: optBin, version: null, source: "options" },
    }
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "fallback-probe-host",
      cwd: dir,
      profiles: [devinProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary,
      resolveBinaryFor: (_profile, explicitBin) => ({
        path: explicitBin ?? optBin,
        version: null,
        source: explicitBin ? "managed" : "options",
      }),
      resolveDetectedFor: () => null,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })

    try {
      const listOpt = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const optProviders = isRecord(listOpt) && Array.isArray(listOpt["providers"]) ? listOpt["providers"].filter(isRecord) : []
      const devinOpt = optProviders.find((p) => p["harnessId"] === "devin")
      expect(devinOpt?.["binaryPath"]).toBeNull()
      expect(devinOpt?.["detectedBinaryPath"]).toBeNull()
      expect(devinOpt?.["version"]).toBe("3000.99.7")

      // packageRunnerFallback skips version probe when override.binaryPath is null
      acpBinary["devin"] = { path: fallbackRunner, version: null, source: "path", packageRunnerFallback: true }
      const listRunner = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const runnerProviders = isRecord(listRunner) && Array.isArray(listRunner["providers"]) ? listRunner["providers"].filter(isRecord) : []
      const devinRunner = runnerProviders.find((p) => p["harnessId"] === "devin")
      expect(devinRunner?.["version"]).toBeNull()

      // Explicit binary override clears packageRunnerFallback skip
      await invokeRpc(host, "providers.setBinaryPath", { scope: { kind: "global" }, harnessId: "devin", binaryPath: optBin })
      const listOverride = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      const overrideProviders = isRecord(listOverride) && Array.isArray(listOverride["providers"]) ? listOverride["providers"].filter(isRecord) : []
      const devinOverride = overrideProviders.find((p) => p["harnessId"] === "devin")
      expect(devinOverride?.["binaryPath"]).toBe(optBin)
      expect(devinOverride?.["detectedBinaryPath"]).toBeNull()
      expect(devinOverride?.["version"]).toBe("3000.99.7")
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })

  test("L2 precedence: a fresh UI edit survives over active declarative options until the corresponding declarative option changes", async () => {
    const dir = makeTempDir("steward-acp-l2-precedence-")
    const declBinV1 = join(dir, "mock-devin-v1")
    const uiBin = join(dir, "mock-devin-ui")
    const declBinV2 = join(dir, "mock-devin-v2")
    for (const [p, label] of [[declBinV1, "v1"], [uiBin, "ui"], [declBinV2, "v2"]] as const) {
      writeFileSync(p, `#!/bin/sh\necho 'devin 3000.17.27 (${label})'\n`)
      chmodSync(p, 0o755)
    }

    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ env: process.env, homedir: dir })
    let activeDeclarative: { readonly binaryPath: string } = { binaryPath: declBinV1 }
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv,
      activeProjectDirectory: dir,
      declarativeFor: (harnessId) => (harnessId === "devin" ? activeDeclarative : {}),
    })
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => declBinV1,
      onAuthChanged: async () => {},
    })
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "precedence-host",
      cwd: dir,
      profiles: [devinProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary: {},
      resolveBinaryFor: (_profile, explicitBin) => ({ path: explicitBin ?? declBinV1, version: null, source: "options" }),
      resolveDetectedFor: () => null,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })

    try {
      const initial = await settingsStore.getEffectiveOverrideDetail({ kind: "project", directory: dir }, "devin")
      expect(initial.override.binaryPath).toBe(declBinV1)
      expect(initial.sources.binaryPath).toBe("declarative")

      await invokeRpc(host, "providers.setBinaryPath", {
        scope: { kind: "project", directory: dir },
        harnessId: "devin",
        binaryPath: uiBin,
      })

      const afterUiEdit = await settingsStore.getEffectiveOverrideDetail({ kind: "project", directory: dir }, "devin")
      expect(afterUiEdit.override.binaryPath).toBe(uiBin)
      expect(afterUiEdit.sources.binaryPath).toBe("project-kv")

      activeDeclarative = { binaryPath: declBinV2 }
      const afterDeclChange = await settingsStore.getEffectiveOverrideDetail({ kind: "project", directory: dir }, "devin")
      expect(afterDeclChange.override.binaryPath).toBe(declBinV2)
      expect(afterDeclChange.sources.binaryPath).toBe("declarative")
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })

  test("L4 + WF-NPT-08: honors env-first vs configured-first precedence, exposes acpBinarySource, billingMode, signInGuidance, authMethodOptions, and aligns broken active account authStatus", async () => {
    const dir = makeTempDir("steward-rpc-l4-billing-")
    const envDevinBin = join(dir, "env-devin")
    const cfgDevinBin = join(dir, "cfg-devin")
    const envClaudeBin = join(dir, "env-claude")
    const cfgClaudeBin = join(dir, "cfg-claude")
    const agyBin = join(dir, "agy")
    const copilotBin = join(dir, "copilot")
    const specs: ReadonlyArray<readonly [string, string]> = [
      [envDevinBin, "3000.1.0"],
      [cfgDevinBin, "3000.9.9"],
      [envClaudeBin, "0.118.1"],
      [cfgClaudeBin, "0.110.0"],
      [agyBin, "1.6.1"],
      [copilotBin, "1.0.129"],
    ]
    for (const [bin, ver] of specs) {
      writeFileSync(bin, `#!/bin/sh\necho ${ver}\n`)
      chmodSync(bin, 0o755)
    }

    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const cleanEnv: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "", HOME: dir }
    const osEnv = resolveCrossOsEnv({ env: cleanEnv, homedir: dir })
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv,
      activeProjectDirectory: dir,
      declarativeFor: (harnessId) =>
        harnessId === "devin"
          ? { binaryPath: cfgDevinBin }
          : harnessId === "claude-acp"
            ? { binaryPath: cfgClaudeBin }
            : {},
    })

    // 1. antigravity: signed-in OAuth account -> subscription-oauth
    storage.map.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      recordedAt: "2026-12-20T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct-oauth",
      accounts: [
        {
          accountId: "acct-oauth",
          label: "Work Google",
          recordedAt: "2026-12-20T00:00:00.000Z",
          oauthBinaryKind: "agy-cli",
          authStatus: "verified",
          ownership: { kind: "steward-local" },
        },
      ],
    })
    // 2. claude-acp: no authDoc, but harness-scoped secret API key env -> api-key
    await settingsStore.setEnv(
      { kind: "project", directory: dir },
      { kind: "harness", harnessId: "claude-acp" },
      "ANTHROPIC_API_KEY",
      testToken("sk-ant-", "test-", "secret"),
      true,
    )
    // 3. devin: live catalog-authenticated CLI with no authDoc -> external + cli-session
    const cfgDevinProv: AcpBinaryProvenance = {
      path: realPathOf(cfgDevinBin),
      version: "3000.9.9",
      source: "env",
      identity: readArtifactIdentity(realPathOf(cfgDevinBin)),
    }
    storage.map.set("catalog-evidence/devin", {
      v: 1,
      harness: "devin",
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-20T00:00:00.000Z",
          foreignSessionID: "f_devin_live",
          harness: "devin",
          acpBinary: cfgDevinProv,
          authEpoch: 0,
          accountId: "default",
          cwd: dir,
          model: { choices: ["swe-2"] },
        },
      ],
    })
    // 4. github-copilot: signed-in sibling verified, BUT active account is auth-failed -> authStatus "signed-out", billingMode "unknown"
    storage.map.set("auth-state/github-copilot", {
      v: 1,
      harness: "github-copilot",
      state: "signed-in",
      recordedAt: "2026-12-20T00:00:00.000Z",
      authEpoch: 2,
      activeAccountId: "acct-broken",
      accounts: [
        {
          accountId: "acct-ok",
          label: "Healthy Sibling",
          recordedAt: "2026-12-19T00:00:00.000Z",
          oauthBinaryKind: "copilot-cli",
          authStatus: "verified",
          ownership: { kind: "steward-local" },
        },
        {
          accountId: "acct-broken",
          label: "Broken Account",
          recordedAt: "2026-12-20T00:00:00.000Z",
          oauthBinaryKind: "copilot-cli",
          authStatus: "auth-failed",
          ownership: { kind: "steward-local" },
        },
      ],
    })

    const acpBinary: Record<string, AcpBinaryProvenance> = {
      // devin is configured-first: even when acpBinary reports source "env" with envDevinBin (3000.1.0),
      // configured cfgDevinBin (3000.9.9) MUST win effectiveBinPath!
      devin: { path: realPathOf(envDevinBin), version: "3000.1.0", source: "env" },
      // claude-acp is env-first: source "env" with envClaudeBin (0.118.1) MUST win over configured cfgClaudeBin (0.110.0)!
      "claude-acp": { path: realPathOf(envClaudeBin), version: "0.118.1", source: "env" },
      antigravity: { path: realPathOf(agyBin), version: "1.6.1", source: "managed" },
      "github-copilot": { path: realPathOf(copilotBin), version: "1.0.129", source: "path" },
    }
    const profiles = [devinProfile, antigravityProfile, claudeAcpProfile, githubCopilotProfile]
    const oauth = createOAuthIntegrationController({
      profiles,
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      baseEnv: cleanEnv,
      resolveBinary: (id) => acpBinary[id]?.path ?? null,
      onAuthChanged: async () => {},
    })
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "l4-host",
      cwd: dir,
      profiles,
      settingsStore,
      oauth,
      storage,
      acpBinary,
      resolveBinaryFor: (profile) => acpBinary[profile.id] ?? { path: null, version: null, source: "default" },
      resolveDetectedFor: () => null,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      launchEnv: cleanEnv,
    })

    try {
      const listed = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const rows = isRecord(listed) && Array.isArray(listed["providers"]) ? listed["providers"].filter(isRecord) : []

      const devinRow = rows.find((p) => p["harnessId"] === "devin")
      expect(devinRow?.["version"]).toBe("3000.9.9")
      expect(devinRow?.["acpBinarySource"]).toBe("configured")
      expect(devinRow?.["signInGuidance"]).toBeTypeOf("string")
      expect(Array.isArray(devinRow?.["authMethodOptions"]) ? devinRow?.["authMethodOptions"].length : 0).toBe(3)

      const claudeRow = rows.find((p) => p["harnessId"] === "claude-acp")
      expect(claudeRow?.["version"]).toBe("0.118.1")
      expect(claudeRow?.["acpBinarySource"]).toBe("env")
      expect(claudeRow?.["billingMode"]).toBe("api-key")
      expect(Array.isArray(claudeRow?.["authMethodOptions"]) ? claudeRow?.["authMethodOptions"].length : 0).toBe(3)

      const agyRow = rows.find((p) => p["harnessId"] === "antigravity")
      expect(agyRow?.["acpBinarySource"]).toBe("managed")
      expect(agyRow?.["authStatus"]).toBe("signed-in")
      expect(agyRow?.["billingMode"]).toBe("subscription-oauth")
      expect(String(agyRow?.["signInGuidance"] ?? "")).toContain("Google account")

      const copilotRow = rows.find((p) => p["harnessId"] === "github-copilot")
      expect(copilotRow?.["acpBinarySource"]).toBe("path")
      expect(copilotRow?.["authStatus"]).toBe("signed-out")
      expect(copilotRow?.["billingMode"]).toBe("unknown")

      // Switch devin provenance to match cfgDevinProv so catalogAuthenticated activates cli-session
      acpBinary["devin"] = cfgDevinProv
      const listed2 = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const rows2 = isRecord(listed2) && Array.isArray(listed2["providers"]) ? listed2["providers"].filter(isRecord) : []
      const devinLive = rows2.find((p) => p["harnessId"] === "devin")
      expect(devinLive?.["authStatus"]).toBe("external")
      expect(devinLive?.["billingMode"]).toBe("cli-session")

      // Active account with oauthBinaryKind "api-key" reports billingMode "api-key"
      storage.map.set("auth-state/devin", {
        v: 1,
        harness: "devin",
        state: "signed-in",
        recordedAt: "2026-12-20T00:00:00.000Z",
        authEpoch: 1,
        activeAccountId: "acct-key",
        accounts: [
          {
            accountId: "acct-key",
            label: "API Key Account",
            recordedAt: "2026-12-20T00:00:00.000Z",
            oauthBinaryKind: "api-key",
            authStatus: "verified",
            ownership: { kind: "steward-local" },
          },
        ],
      })
      const listed3 = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const rows3 = isRecord(listed3) && Array.isArray(listed3["providers"]) ? listed3["providers"].filter(isRecord) : []
      const devinKey = rows3.find((p) => p["harnessId"] === "devin")
      expect(devinKey?.["authStatus"]).toBe("signed-in")
      expect(devinKey?.["billingMode"]).toBe("api-key")
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })

  test("Pass-1 R2: billingMode ignores scrubbed ambient launchEnv keys, returns unknown on pending-login/auth-failed active accounts, unmasks unisolated external Settings keys, reports Copilot plan-token, and scopes acpBinarySource accurately", async () => {
    const dir = makeTempDir("steward-rpc-r2-billing-")
    const otherDir = makeTempDir("steward-rpc-r2-other-")
    const envDevinBin = join(dir, "env-devin")
    const otherDevinBin = join(otherDir, "other-devin")
    const claudeBin = join(dir, "claude-agent-acp")
    const agyBin = join(dir, "agy")
    const copilotBin = join(dir, "copilot")
    const bins: ReadonlyArray<readonly [string, string]> = [
      [envDevinBin, "3000.1.0"],
      [otherDevinBin, "3000.17.27"],
      [claudeBin, "0.118.1"],
      [agyBin, "1.6.1"],
      [copilotBin, "1.0.129"],
    ]
    for (const [bin, ver] of bins) {
      writeFileSync(bin, `#!/bin/sh\necho ${ver}\n`)
      chmodSync(bin, 0o755)
    }

    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    // Ambient shell keys that scrubSpawnEnv strips MUST NEVER trigger billingMode "api-key" or "plan-token"
    const ambientLaunchEnv: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"] ?? "",
      HOME: dir,
      ANTHROPIC_API_KEY: testToken("sk-ant-", "ambient-", "shell"),
      GEMINI_API_KEY: testToken("AIza", "ambient-", "shell"),
      GH_TOKEN: testToken("ghp_", "ambient_", "shell"),
      GITHUB_TOKEN: testToken("ghp_", "ambient2_", "shell"),
    }
    const osEnv = resolveCrossOsEnv({ env: ambientLaunchEnv, homedir: dir })
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv,
      activeProjectDirectory: dir,
      declarativeFor: () => ({}),
    })
    await settingsStore.setBinaryPath({ kind: "project", directory: otherDir }, "devin", otherDevinBin)

    const claudeProv: AcpBinaryProvenance = {
      path: realPathOf(claudeBin),
      version: "0.118.1",
      source: "path",
      identity: readArtifactIdentity(realPathOf(claudeBin)),
    }
    const acpBinary: Record<string, AcpBinaryProvenance> = {
      devin: { path: realPathOf(envDevinBin), version: "3000.1.0", source: "env" },
      "claude-acp": claudeProv,
      antigravity: { path: realPathOf(agyBin), version: "1.6.1", source: "managed" },
      "github-copilot": { path: realPathOf(copilotBin), version: "1.0.129", source: "path" },
    }
    // Live catalog-authenticated claude-acp with NO authDoc and NO Settings key -> MUST be "cli-session" even with ambient ANTHROPIC_API_KEY
    storage.map.set("catalog-evidence/claude-acp", {
      v: 1,
      harness: "claude-acp",
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-25T00:00:00.000Z",
          foreignSessionID: "f_claude_live",
          harness: "claude-acp",
          acpBinary: claudeProv,
          authEpoch: 0,
          accountId: "default",
          cwd: dir,
          model: { choices: ["claude-sonnet"] },
        },
      ],
    })
    // antigravity & github-copilot unauthenticated (no authDoc, no catalog auth, no Settings key) -> MUST be "unknown" even with ambient GEMINI_API_KEY / GH_TOKEN!

    const profiles = [devinProfile, antigravityProfile, claudeAcpProfile, githubCopilotProfile]
    const oauth = createOAuthIntegrationController({
      profiles,
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      baseEnv: ambientLaunchEnv,
      resolveBinary: (id) => acpBinary[id]?.path ?? null,
      onAuthChanged: async () => {},
    })
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "r2-host",
      cwd: dir,
      profiles,
      settingsStore,
      oauth,
      storage,
      acpBinary,
      resolveBinaryFor: (profile) => acpBinary[profile.id] ?? { path: null, version: null, source: "default" },
      resolveDetectedFor: (profile) => (profile.id === "antigravity" ? realPathOf(agyBin) : null),
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      launchEnv: ambientLaunchEnv,
    })

    try {
      // (a) Ambient shell API keys in launchEnv never trigger api-key/plan-token
      const listedAmbient = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const rowsAmbient = isRecord(listedAmbient) && Array.isArray(listedAmbient["providers"]) ? listedAmbient["providers"].filter(isRecord) : []
      expect(rowsAmbient.find((p) => p["harnessId"] === "claude-acp")?.["billingMode"]).toBe("cli-session")
      expect(rowsAmbient.find((p) => p["harnessId"] === "antigravity")?.["billingMode"]).toBe("unknown")
      expect(rowsAmbient.find((p) => p["harnessId"] === "github-copilot")?.["billingMode"]).toBe("unknown")

      // Non-active project scope reports "configured" for its KV override (not active project's "env") and "path" for detected binary (not active project's "managed")
      const listedOther = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: otherDir } })
      const rowsOther = isRecord(listedOther) && Array.isArray(listedOther["providers"]) ? listedOther["providers"].filter(isRecord) : []
      expect(rowsOther.find((p) => p["harnessId"] === "devin")?.["acpBinarySource"]).toBe("configured")
      expect(rowsOther.find((p) => p["harnessId"] === "antigravity")?.["acpBinarySource"]).toBe("path")

      // (b) authDoc state "signed-in" with active account pending-login or auth-failed MUST return "unknown" even when explicit Settings API key IS configured!
      await settingsStore.setEnv(
        { kind: "project", directory: dir },
        { kind: "harness", harnessId: "claude-acp" },
        "ANTHROPIC_API_KEY",
        testToken("sk-ant-", "explicit-", "settings"),
        true,
      )
      for (const brokenStatus of ["pending-login", "auth-failed"] as const) {
        storage.map.set("auth-state/claude-acp", {
          v: 1,
          harness: "claude-acp",
          state: "signed-in",
          recordedAt: "2026-12-25T00:00:00.000Z",
          authEpoch: 3,
          activeAccountId: `acct-${brokenStatus}`,
          accounts: [
            {
              accountId: `acct-${brokenStatus}`,
              label: `Claude ${brokenStatus}`,
              recordedAt: "2026-12-25T00:00:00.000Z",
              oauthBinaryKind: "external",
              authStatus: brokenStatus,
              ownership: { kind: "steward-local" },
            },
          ],
        })
        const listedBroken = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
        const rowsBroken = isRecord(listedBroken) && Array.isArray(listedBroken["providers"]) ? listedBroken["providers"].filter(isRecord) : []
        expect(rowsBroken.find((p) => p["harnessId"] === "claude-acp")?.["billingMode"]).toBe("unknown")
      }

      // (c) Unisolated verified external / vendor-cli account (accountDir === undefined) with explicit Settings API key resolves to "api-key", while isolated external stays "cli-session"
      for (const kind of ["external", "vendor-cli"] as const) {
        storage.map.set("auth-state/claude-acp", {
          v: 1,
          harness: "claude-acp",
          state: "signed-in",
          recordedAt: "2026-12-25T00:00:00.000Z",
          authEpoch: 4,
          activeAccountId: `acct-uniso-${kind}`,
          accounts: [
            {
              accountId: `acct-uniso-${kind}`,
              label: `Unisolated ${kind}`,
              recordedAt: "2026-12-25T00:00:00.000Z",
              oauthBinaryKind: kind,
              authStatus: "verified",
              ownership: { kind: "steward-local" },
            },
          ],
        })
        const listedUniso = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
        const rowsUniso = isRecord(listedUniso) && Array.isArray(listedUniso["providers"]) ? listedUniso["providers"].filter(isRecord) : []
        expect(rowsUniso.find((p) => p["harnessId"] === "claude-acp")?.["billingMode"]).toBe("api-key")
      }

      storage.map.set("auth-state/claude-acp", {
        v: 1,
        harness: "claude-acp",
        state: "signed-in",
        recordedAt: "2026-12-25T00:00:00.000Z",
        authEpoch: 5,
        activeAccountId: "acct-iso-ext",
        accounts: [
          {
            accountId: "acct-iso-ext",
            label: "Isolated External",
            recordedAt: "2026-12-25T00:00:00.000Z",
            accountDir: "acct-iso-ext",
            oauthBinaryKind: "external",
            authStatus: "verified",
            ownership: { kind: "steward-local" },
          },
        ],
      })
      const listedIso = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const rowsIso = isRecord(listedIso) && Array.isArray(listedIso["providers"]) ? listedIso["providers"].filter(isRecord) : []
      expect(rowsIso.find((p) => p["harnessId"] === "claude-acp")?.["billingMode"]).toBe("cli-session")

      // (d) Copilot token account (oauthBinaryKind: "api-key" and explicit Settings GH_TOKEN) resolves to "plan-token"
      storage.map.set("auth-state/github-copilot", {
        v: 1,
        harness: "github-copilot",
        state: "signed-in",
        recordedAt: "2026-12-25T00:00:00.000Z",
        authEpoch: 1,
        activeAccountId: "acct-gh-token",
        accounts: [
          {
            accountId: "acct-gh-token",
            label: "GitHub PAT",
            recordedAt: "2026-12-25T00:00:00.000Z",
            oauthBinaryKind: "api-key",
            authStatus: "verified",
            ownership: { kind: "steward-local" },
          },
        ],
      })
      const listedCopilotToken = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const rowsCopilotToken = isRecord(listedCopilotToken) && Array.isArray(listedCopilotToken["providers"]) ? listedCopilotToken["providers"].filter(isRecord) : []
      expect(rowsCopilotToken.find((p) => p["harnessId"] === "github-copilot")?.["billingMode"]).toBe("plan-token")

      storage.map.delete("auth-state/github-copilot")
      await settingsStore.setEnv(
        { kind: "project", directory: dir },
        { kind: "harness", harnessId: "github-copilot" },
        "GH_TOKEN",
        testToken("ghp_", "explicit_", "settings"),
        true,
      )
      const listedCopilotEnv = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: dir } })
      const rowsCopilotEnv = isRecord(listedCopilotEnv) && Array.isArray(listedCopilotEnv["providers"]) ? listedCopilotEnv["providers"].filter(isRecord) : []
      expect(rowsCopilotEnv.find((p) => p["harnessId"] === "github-copilot")?.["billingMode"]).toBe("plan-token")
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })

  test("Pass-2 Seat A #3: acpBinarySource reports env on global and non-active project scopes when env override wins", async () => {
    const dir = makeTempDir("steward-rpc-global-env-src-")
    const otherDir = makeTempDir("steward-rpc-other-env-src-")
    const envClaude = join(dir, "env-claude-acp")
    const envDevin = join(dir, "env-devin")
    const pathClaude = join(dir, "path-claude-acp")
    for (const p of [envClaude, envDevin, pathClaude]) {
      writeFileSync(p, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 })
    }
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ platform: process.platform, arch: process.arch, env: process.env, homedir: dir })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const profiles = [claudeAcpProfile, devinProfile]
    const acpBinary: Record<string, AcpBinaryProvenance> = {
      "claude-acp": { path: realPathOf(envClaude), version: "1.0.0", source: "env" },
      devin: { path: realPathOf(envDevin), version: "1.0.0", source: "env" },
    }
    const oauth = createOAuthIntegrationController({
      profiles,
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: (id) => acpBinary[id]?.path ?? null,
      onAuthChanged: async () => {},
    })
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "pass2-env-source",
      cwd: dir,
      profiles,
      storage,
      settingsStore,
      oauth,
      osEnv,
      launchEnv: process.env,
      acpBinary,
      resolveBinaryFor: (p) => acpBinary[p.id] ?? { path: null, version: null, source: "default" },
      // Even when envOverridePath matches detectedBinaryPath on devin, "env" must still win over "path".
      resolveDetectedFor: (p) => (p.id === "claude-acp" ? realPathOf(pathClaude) : realPathOf(envDevin)),
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
    })
    try {
      for (const scope of [{ kind: "global" as const }, { kind: "project" as const, directory: otherDir }]) {
        const listed = await invokeRpc(host, "providers.list", { scope })
        const rows = isRecord(listed) && Array.isArray(listed["providers"]) ? listed["providers"].filter(isRecord) : []
        const claudeRow = rows.find((p) => p["harnessId"] === "claude-acp")
        const devinRow = rows.find((p) => p["harnessId"] === "devin")
        expect(claudeRow?.["acpBinarySource"]).toBe("env")
        expect(devinRow?.["acpBinarySource"]).toBe("env")
      }
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })

  test("N-02 / R-08: unreadable or corrupt non-v1 settings KV refuses updateDoc writes without wiping persisted KV or writing secrets", async () => {
    const dir = makeTempDir("steward-unreadable-kv-")
    const projectScope = { kind: "project", directory: dir } as const
    const osEnv = resolveCrossOsEnv({ platform: process.platform, arch: process.arch, env: process.env, homedir: dir })

    // 1. Transient storage.get rejection on a populated global scope must throw and NEVER call storage.set or secretStore.set.
    const setCalls: Array<{ readonly key: string; readonly value: unknown }> = []
    const secretSetCalls: string[] = []
    let failReads = false
    const backing = hostStorage()
    const storage = {
      get: async (key: string) => {
        if (failReads) throw new Error("EIO: transient KV read error")
        return backing.get(key)
      },
      set: async (key: string, value: unknown) => {
        setCalls.push({ key, value })
        await backing.set(key, value)
      },
    }
    const baseSecrets = createMemorySecretStore()
    const secretStore = {
      get: (key: string) => baseSecrets.get(key),
      set: async (key: string, value: string) => {
        secretSetCalls.push(key)
        await baseSecrets.set(key, value)
      },
      remove: (key: string) => baseSecrets.remove(key),
    }
    const store = createProviderSettingsStore({
      storage,
      secretStore,
      osEnv,
      activeProjectDirectory: dir,
    })

    expect(await store.readScopeResult({ kind: "global" })).toEqual({
      kind: "missing",
      doc: { v: 1, overrides: {}, customProviders: [], env: [] },
    })
    await store.setEnabled({ kind: "global" }, "claude-acp", false)
    await store.setBinaryPath({ kind: "global" }, "devin", "/keep/devin")
    expect((await store.readScopeResult({ kind: "global" })).kind).toBe("ok")
    expect((await store.getEffectiveOverrideResult(projectScope, "devin")).kind).toBe("ok")
    const persistedBefore = structuredClone(backing.map.get("provider-settings/global"))
    setCalls.length = 0
    secretSetCalls.length = 0

    failReads = true
    expect((await store.readScopeResult({ kind: "global" })).kind).toBe("unreadable")
    expect(await store.getEffectiveOverrideResult(projectScope, "devin")).toMatchObject({
      kind: "unreadable",
      scope: "global",
    })
    await expect(store.setEnabled({ kind: "global" }, "devin", false)).rejects.toThrow(ProviderSettingsUnreadableError)
    await expect(store.setBinaryPath({ kind: "global" }, "devin", "/wipe/devin")).rejects.toThrow(ProviderSettingsUnreadableError)
    await expect(store.setBridgeMode({ kind: "global" }, "devin", false)).rejects.toThrow(ProviderSettingsUnreadableError)
    await expect(
      store.setEnv({ kind: "global" }, { kind: "harness", harnessId: "devin" }, "KEEP_KEY", "secret-val", true),
    ).rejects.toThrow(ProviderSettingsUnreadableError)
    await expect(
      store.removeEnv({ kind: "global" }, { kind: "harness", harnessId: "devin" }, "KEEP_KEY"),
    ).rejects.toThrow(ProviderSettingsUnreadableError)
    expect(setCalls).toEqual([])
    expect(secretSetCalls).toEqual([])
    expect(backing.map.get("provider-settings/global")).toEqual(persistedBefore)

    // 2. Corrupt non-v1 / non-undefined stored payload in project scope also fails closed without overwriting.
    failReads = false
    const projKey = [...backing.map.keys()].find((k) => k.startsWith("provider-settings/project/"))
    expect(projKey).toBeUndefined()
    await store.setEnabled(projectScope, "claude-acp", false)
    const createdProjKey = [...backing.map.keys()].find((k) => k.startsWith("provider-settings/project/"))!
    expect(createdProjKey).toBeDefined()
    for (const corrupt of [null, "not-an-object", 42, [], { v: 2, overrides: {} }, { overrides: {} }] as const) {
      backing.map.set(createdProjKey, corrupt)
      setCalls.length = 0
      expect((await store.readScopeResult(projectScope)).kind).toBe("unreadable")
      expect(await store.getEffectiveOverrideResult(projectScope, "claude-acp")).toMatchObject({
        kind: "unreadable",
        scope: "project",
      })
      await expect(store.setEnabled(projectScope, "devin", false)).rejects.toThrow(ProviderSettingsUnreadableError)
      expect(setCalls).toEqual([])
      expect(backing.map.get(createdProjKey)).toEqual(corrupt)
    }
  })

  test("H3: setEnv and removeEnv serialize under doc lock and roll back secret store mutations on metadata write failure (surfacing compensation failure)", async () => {
    const dir = makeTempDir("steward-h3-secret-rollback-")
    const scope = { kind: "global" } as const
    const envScope = { kind: "harness", harnessId: "devin" } as const
    const osEnv = resolveCrossOsEnv({ platform: process.platform, arch: process.arch, env: process.env, homedir: dir })

    const backing = hostStorage()
    let failStorageSet = false
    const storage = {
      get: (key: string) => backing.get(key),
      set: async (key: string, value: unknown) => {
        if (failStorageSet) throw new Error("simulated metadata write failure")
        await backing.set(key, value)
      },
    }
    const baseSecrets = createMemorySecretStore()
    let failNextSecretSet = false
    let failNextSecretRemove = false
    const secretStore = {
      get: (key: string) => baseSecrets.get(key),
      set: async (key: string, value: string) => {
        if (failNextSecretSet) {
          failNextSecretSet = false
          throw new Error("simulated secret restore failure")
        }
        await baseSecrets.set(key, value)
      },
      remove: async (key: string) => {
        if (failNextSecretRemove) {
          failNextSecretRemove = false
          throw new Error("simulated secret remove rollback failure")
        }
        await baseSecrets.remove(key)
      },
    }
    const store = createProviderSettingsStore({
      storage,
      secretStore,
      osEnv,
      activeProjectDirectory: dir,
    })

    // 1. New secret added while storage.set fails -> newly written secret MUST be removed on rollback!
    failStorageSet = true
    await expect(
      store.setEnv(scope, envScope, "NEW_SECRET_KEY", "brand-new-secret", true),
    ).rejects.toThrow(/simulated metadata write failure/)
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({})
    // Verify raw secret store has zero lingering entries.
    failStorageSet = false
    await store.setEnv(scope, envScope, "EXISTING_KEY", "prior-secret-v1", true)
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ EXISTING_KEY: "prior-secret-v1" })

    // 2. Updating existing secret while storage.set fails -> prior secret value MUST be restored!
    failStorageSet = true
    await expect(
      store.setEnv(scope, envScope, "EXISTING_KEY", "overwritten-secret-v2", true),
    ).rejects.toThrow(/simulated metadata write failure/)
    failStorageSet = false
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ EXISTING_KEY: "prior-secret-v1" })

    // 3. Switching existing secret to plain while storage.set fails -> prior secret value MUST be restored!
    failStorageSet = true
    await expect(
      store.setEnv(scope, envScope, "EXISTING_KEY", "plain-val", false),
    ).rejects.toThrow(/simulated metadata write failure/)
    failStorageSet = false
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ EXISTING_KEY: "prior-secret-v1" })

    // 4. removeEnv while storage.set fails -> prior secret value MUST be restored!
    failStorageSet = true
    await expect(store.removeEnv(scope, envScope, "EXISTING_KEY")).rejects.toThrow(/simulated metadata write failure/)
    failStorageSet = false
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ EXISTING_KEY: "prior-secret-v1" })

    // 5. Compensation failure surfaces cleanly instead of being swallowed!
    failStorageSet = true
    failNextSecretRemove = true
    await expect(
      store.setEnv(scope, envScope, "ROLLBACK_FAIL_KEY", "val", true),
    ).rejects.toThrow(/simulated metadata write failure.*simulated secret remove rollback failure/)

    failNextSecretSet = false
    failStorageSet = true
    // First secret set (inside setEnv) succeeds, rollback restore fails:
    let setCalls = 0
    const compStore = createProviderSettingsStore({
      storage,
      secretStore: {
        get: (key) => baseSecrets.get(key),
        set: async (key, val) => {
          setCalls += 1
          if (setCalls === 2) throw new Error("simulated secret restore failure")
          await baseSecrets.set(key, val)
        },
        remove: (key) => baseSecrets.remove(key),
      },
      osEnv,
      activeProjectDirectory: dir,
    })
    await expect(
      compStore.setEnv(scope, envScope, "EXISTING_KEY", "v3", true),
    ).rejects.toThrow(/simulated metadata write failure.*simulated secret restore failure/)
  })

  test("H4: storage exception containing Authorization: Bearer SENTINEL never leaks into ProviderSettingsUnreadableError.message, RPC rejection text, or server bridge journal", async () => {
    const dir = makeTempDir("steward-h4-redaction-")
    const journalPath = join(dir, "bridge-journal.jsonl")
    const osEnv = resolveCrossOsEnv({ platform: process.platform, arch: process.arch, env: process.env, homedir: dir })
    const sentinelVal = testToken("SEN", "TINEL")
    const bearerHeader = testToken("Authorization: ", "Bearer ", sentinelVal)
    const rawSecretCause = new Error(`KV backend 401: ${bearerHeader}`)

    // 1. ProviderSettingsUnreadableError public message never interpolates raw cause text, while preserving .cause internally.
    const err = new ProviderSettingsUnreadableError({ kind: "project", directory: dir }, rawSecretCause)
    expect(err.message).not.toContain(sentinelVal)
    expect(err.message).not.toContain(dir)
    expect(err.cause).toBe(rawSecretCause)

    // 2. Direct RPC rejection (including non-wrapped raw error containing a bearer token) redacts the token.
    const backing = hostStorage()
    let throwOnGlobalRead = true
    const storage = {
      ...backing,
      get: async (key: string) => {
        if (throwOnGlobalRead && key === "provider-settings/global") throw rawSecretCause
        return backing.get(key)
      },
    }
    const host = pluginHostDouble({ storage, directory: dir })
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv,
      activeProjectDirectory: dir,
    })
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => FAKE_BIN,
      onAuthChanged: async () => {},
    })
    const fakeProv = makeBinaryProvenance(FAKE_BIN)
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "h4-host",
      cwd: dir,
      profiles: [devinProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary: { devin: fakeProv },
      resolveBinaryFor: () => fakeProv,
      resolveDetectedFor: () => null,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {
        throw new Error(`reload failed: ${bearerHeader}`)
      },
      onProviderReload: async () => {},
      osEnv,
    })
    try {
      let unreadableRpcError = ""
      try {
        await invokeRpc(host, "providers.setEnabled", {
          scope: { kind: "global" },
          harnessId: "devin",
          enabled: false,
        })
      } catch (caught) {
        unreadableRpcError = caught instanceof Error ? caught.message : String(caught)
      }
      expect(unreadableRpcError).toContain("unreadable")
      expect(unreadableRpcError).not.toContain(sentinelVal)

      // Non-wrapped raw Error thrown inside an RPC handler MUST also be redacted before returning to caller.
      throwOnGlobalRead = false
      let rawRpcError = ""
      try {
        await invokeRpc(host, "providers.setEnabled", {
          scope: { kind: "global" },
          harnessId: "devin",
          enabled: false,
        })
      } catch (caught) {
        rawRpcError = caught instanceof Error ? caught.message : String(caught)
      }
      expect(rawRpcError).toContain("reload failed")
      expect(rawRpcError).toContain("<REDACTED>")
      expect(rawRpcError).not.toContain("SENTINEL")
      throwOnGlobalRead = true
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }

    // 3. Server setupDelegation journal redacts SENTINEL from storage exceptions in syncLiveOverrides.
    const prevLog = process.env["ND_BRIDGE_LOG"]
    const prevDiscovery = process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
    process.env["ND_BRIDGE_LOG"] = journalPath
    process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = "off"
    const serverHost = pluginHostDouble({ storage, directory: dir })
    let dispose: (() => Promise<void>) | undefined
    try {
      dispose = await setupDelegation(serverHost.context)
      const journalContent = existsSync(journalPath) ? readFileSync(journalPath, "utf8") : ""
      expect(journalContent).toContain("settings-override-read-failed")
      expect(journalContent).not.toContain("SENTINEL")
      expect(journalContent).toContain("<REDACTED>")
    } finally {
      if (prevLog === undefined) delete process.env["ND_BRIDGE_LOG"]
      else process.env["ND_BRIDGE_LOG"] = prevLog
      if (prevDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = prevDiscovery
      await dispose?.()
    }
  })

  test("Pass-2 High #1 (H1): cross-store write tokens prevent a failed first store rollback from clobbering a second store's newer enable on shared storage + lockScope", async () => {
    const dir = makeTempDir("steward-pass2-h1-cross-store-")
    const scope = { kind: "project", directory: dir } as const
    const osEnv = resolveCrossOsEnv({ platform: process.platform, arch: process.arch, env: process.env, homedir: dir })
    const backing = hostStorage()
    const sharedLockScope = `pass2-h1-${Date.now()}`
    const storage1 = {
      get: (key: string) => backing.get(key),
      set: (key: string, value: unknown) => backing.set(key, value),
      lockScope: sharedLockScope,
    }
    const storage2 = {
      get: (key: string) => backing.get(key),
      set: (key: string, value: unknown) => backing.set(key, value),
      lockScope: sharedLockScope,
    }
    const store1 = createProviderSettingsStore({
      storage: storage1,
      secretStore: createMemorySecretStore(),
      osEnv,
      activeProjectDirectory: dir,
    })
    const store2 = createProviderSettingsStore({
      storage: storage2,
      secretStore: createMemorySecretStore(),
      osEnv,
      activeProjectDirectory: dir,
    })

    // Seed initial disabled state so rollback would write `false` if not blocked by cross-store token.
    await store1.setEnabled(scope, "claude-acp", false)
    expect((await store1.readScope(scope)).overrides["claude-acp"]?.enabled).toBe(false)

    // Overlapping ON/ON across two store instances via RPC where host1's reload fails AFTER host2's ON succeeds.
    let enteredHost1Reload!: () => void
    const host1ReloadEntered = new Promise<void>((resolve) => { enteredHost1Reload = resolve })
    let rejectHost1Reload!: (err: Error) => void
    const host1ReloadGate = new Promise<void>((_resolve, reject) => { rejectHost1Reload = reject })

    const host1 = pluginHostDouble({ storage: backing, directory: dir })
    const host2 = pluginHostDouble({ storage: backing, directory: dir })
    const fakeProv = makeBinaryProvenance(FAKE_BIN)
    const oauth1 = createOAuthIntegrationController({
      profiles: [claudeAcpProfile],
      storage: storage1,
      settingsStore: store1,
      cwd: dir,
      accountsRoot: join(dir, "accounts-1"),
      osEnv,
      resolveBinary: () => FAKE_BIN,
      onAuthChanged: async () => {},
    })
    const oauth2 = createOAuthIntegrationController({
      profiles: [claudeAcpProfile],
      storage: storage2,
      settingsStore: store2,
      cwd: dir,
      accountsRoot: join(dir, "accounts-2"),
      osEnv,
      resolveBinary: () => FAKE_BIN,
      onAuthChanged: async () => {},
    })
    let host1ReloadCalls = 0
    const reg1 = await registerStewardProviderRpc({
      rpc: host1.context.rpc,
      hostLabel: "host-1",
      cwd: dir,
      profiles: [claudeAcpProfile],
      settingsStore: store1,
      oauth: oauth1,
      storage: storage1,
      acpBinary: { "claude-acp": fakeProv },
      resolveBinaryFor: () => fakeProv,
      resolveDetectedFor: () => null,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {
        host1ReloadCalls += 1
        if (host1ReloadCalls === 1) {
          enteredHost1Reload()
          return host1ReloadGate
        }
      },
      osEnv,
    })
    let host2Mounted = false
    const reg2 = await registerStewardProviderRpc({
      rpc: host2.context.rpc,
      hostLabel: "host-2",
      cwd: dir,
      profiles: [claudeAcpProfile],
      settingsStore: store2,
      oauth: oauth2,
      storage: storage2,
      acpBinary: { "claude-acp": fakeProv },
      resolveBinaryFor: () => fakeProv,
      resolveDetectedFor: () => null,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {
        host2Mounted = true
      },
      osEnv,
    })
    try {
      const firstOn = invokeRpc(host1, "providers.setEnabled", {
        scope,
        harnessId: "claude-acp",
        enabled: true,
      })
      await host1ReloadEntered

      // Second store instance writes enabled: true and succeeds while host1 is still in reload.
      const secondOn = await invokeRpc(host2, "providers.setEnabled", {
        scope,
        harnessId: "claude-acp",
        enabled: true,
      })
      expect(isRecord(secondOn) && isRecord(secondOn["provider"]) ? secondOn["provider"]["enabled"] : undefined).toBe(true)
      expect(host2Mounted).toBe(true)

      // Now host1's reload fails -> rollback MUST NOT clobber host2's newer enabled: true write!
      rejectHost1Reload(new Error("simulated host1 reload failure"))
      await expect(firstOn).rejects.toThrow(/simulated host1 reload failure/)

      expect((await store2.readScope(scope)).overrides["claude-acp"]?.enabled).toBe(true)
      expect((await store1.readScope(scope)).overrides["claude-acp"]?.enabled).toBe(true)
    } finally {
      await reg1.dispose()
      await reg2.dispose()
      await oauth1.dispose()
      await oauth2.dispose()
    }
  })

  test("Pass-2 High #4 (H3): secret-store rejection after mutation compensates back to prior secret with zero metadata writes", async () => {
    const dir = makeTempDir("steward-pass2-h3-secret-reject-")
    const scope = { kind: "global" } as const
    const envScope = { kind: "harness", harnessId: "devin" } as const
    const osEnv = resolveCrossOsEnv({ platform: process.platform, arch: process.arch, env: process.env, homedir: dir })

    const backing = hostStorage()
    let metadataWrites = 0
    const storage = {
      get: (key: string) => backing.get(key),
      set: async (key: string, value: unknown) => {
        metadataWrites += 1
        await backing.set(key, value)
      },
    }
    const rollbackTok = testToken("SECRET_", "ROLLBACK_TOK")
    const rollbackAuth = testToken("Authorization: ", "Bearer ", rollbackTok)
    const leakGuardTok = testToken("SECRET_", "LEAK_GUARD")
    const leakGuardAuth = testToken("Authorization: ", "Bearer ", leakGuardTok)
    const apiSecretKey = testToken("API_", "SECRET")
    const freshSecretKey = testToken("FRESH_", "SECRET")
    const secretMap = new Map<string, string>()
    let throwAfterSetOnce = false
    let throwAfterRemoveOnce = false
    let failRollbackOnce = false
    const secretStore = {
      get: async (key: string) => secretMap.get(key),
      set: async (key: string, value: string) => {
        if (failRollbackOnce) {
          failRollbackOnce = false
          throw new Error(`rollback secret restore failed: ${rollbackAuth}`)
        }
        secretMap.set(key, value)
        if (throwAfterSetOnce) {
          throwAfterSetOnce = false
          throw new Error("simulated post-rename chmod failure")
        }
      },
      remove: async (key: string) => {
        if (failRollbackOnce) {
          failRollbackOnce = false
          throw new Error("rollback secret remove failed")
        }
        secretMap.delete(key)
        if (throwAfterRemoveOnce) {
          throwAfterRemoveOnce = false
          throw new Error("simulated post-delete chmod failure")
        }
      },
    }
    const store = createProviderSettingsStore({
      storage,
      secretStore,
      osEnv,
      activeProjectDirectory: dir,
    })

    // Seed initial secret value "old".
    await store.setEnv(scope, envScope, apiSecretKey, "old", true)
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ [apiSecretKey]: "old" })
    const secretKey = [...secretMap.keys()][0]!
    expect(secretMap.get(secretKey)).toBe("old")

    // 1. Update existing secret: secretStore mutates to "new" and then throws -> must restore "old" with metadataWrites === 0!
    metadataWrites = 0
    throwAfterSetOnce = true
    await expect(
      store.setEnv(scope, envScope, apiSecretKey, "new", true),
    ).rejects.toThrow(/simulated post-rename chmod failure/)
    expect(metadataWrites).toBe(0)
    expect(secretMap.get(secretKey)).toBe("old")
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ [apiSecretKey]: "old" })

    // 2. Add brand-new secret: secretStore writes "brand-new" and then throws -> must delete it with metadataWrites === 0!
    metadataWrites = 0
    throwAfterSetOnce = true
    await expect(
      store.setEnv(scope, envScope, freshSecretKey, "brand-new", true),
    ).rejects.toThrow(/simulated post-rename chmod failure/)
    expect(metadataWrites).toBe(0)
    expect(secretMap.size).toBe(1)
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ [apiSecretKey]: "old" })

    // 3. removeEnv: secretStore deletes "old" and then throws -> must restore "old" with metadataWrites === 0!
    metadataWrites = 0
    throwAfterRemoveOnce = true
    await expect(
      store.removeEnv(scope, envScope, apiSecretKey),
    ).rejects.toThrow(/simulated post-delete chmod failure/)
    expect(metadataWrites).toBe(0)
    expect(secretMap.get(secretKey)).toBe("old")
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ [apiSecretKey]: "old" })

    // 4. Compensation failure after secret mutation combines redacted error cleanly!
    metadataWrites = 0
    throwAfterSetOnce = true
    let setStep = 0
    const compStore = createProviderSettingsStore({
      storage,
      secretStore: {
        get: async (key: string) => secretMap.get(key),
        set: async (key: string, value: string) => {
          setStep += 1
          if (setStep === 1) {
            secretMap.set(key, value)
            throw new Error("primary secret chmod failure")
          }
          throw new Error(`compensation failed: ${leakGuardAuth}`)
        },
        remove: async (key: string) => { secretMap.delete(key) },
      },
      osEnv,
      activeProjectDirectory: dir,
    })
    let compErr = ""
    try {
      await compStore.setEnv(scope, envScope, apiSecretKey, "new-2", true)
    } catch (caught) {
      compErr = caught instanceof Error ? caught.message : String(caught)
    }
    expect(compErr).toContain("primary secret chmod failure")
    expect(compErr).toContain("secret rollback failed")
    expect(compErr).not.toContain(leakGuardTok)
    expect(metadataWrites).toBe(0)
  })

  test("SB-H2: createFileSecretStore persists set/get/overwrite/remove atomically without temp leftovers or blocking sync rename", async () => {
    const dir = makeTempDir("steward-file-secrets-")
    const secretsFile = join(dir, "nested", "provider-secrets.json")
    const osEnv = resolveCrossOsEnv()
    const fileSecrets = createFileSecretStore(secretsFile, osEnv)

    const keyA = testToken("KEY_", "ALPHA")
    const keyB = testToken("KEY_", "BETA")
    const valA1 = testToken("sk-ant-", "v1-", "alpha")
    const valA2 = testToken("sk-ant-", "v2-", "alpha")
    const valB1 = testToken("ghp_", "v1_", "beta")

    expect(await fileSecrets.get(keyA)).toBeUndefined()
    await fileSecrets.set(keyA, valA1)
    expect(await fileSecrets.get(keyA)).toBe(valA1)

    await Promise.all([fileSecrets.set(keyA, valA2), fileSecrets.set(keyB, valB1)])
    expect(await fileSecrets.get(keyA)).toBe(valA2)
    expect(await fileSecrets.get(keyB)).toBe(valB1)

    const rawDisk: unknown = JSON.parse(readFileSync(secretsFile, "utf8"))
    expect(rawDisk).toEqual({ v: 1, entries: { [keyA]: valA2, [keyB]: valB1 } })
    expect(readdirSync(join(dir, "nested"))).toEqual(["provider-secrets.json"])
    if (!isWindowsPlatform(osEnv.platform)) {
      expect(statSync(secretsFile).mode & 0o777).toBe(0o600)
    }

    await fileSecrets.remove(keyA)
    expect(await fileSecrets.get(keyA)).toBeUndefined()
    expect(await fileSecrets.get(keyB)).toBe(valB1)
    await fileSecrets.remove(keyA)
    expect(readdirSync(join(dir, "nested"))).toEqual(["provider-secrets.json"])

    const storageMap = new Map<string, unknown>()
    const store = createProviderSettingsStore({
      storage: {
        get: async (k: string) => storageMap.get(k),
        set: async (k: string, v: unknown) => { storageMap.set(k, v) },
      },
      secretStore: fileSecrets,
      osEnv,
      activeProjectDirectory: dir,
    })
    const scope = { kind: "project", directory: dir } as const
    const envScope = { kind: "harness", harnessId: "devin" } as const
    const apiKey = testToken("DEVIN_", "SECRET_TOK")
    const apiVal1 = testToken("wsk_", "first_", "secret")
    const apiVal2 = testToken("wsk_", "second_", "secret")

    const view1 = await store.setEnv(scope, envScope, apiKey, apiVal1, true)
    expect(view1.isSecret).toBe(true)
    expect(view1.value).toBeNull()
    expect(await store.listEnvViews(scope, "devin")).toHaveLength(1)
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ [apiKey]: apiVal1 })

    await store.setEnv(scope, envScope, apiKey, apiVal2, true)
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({ [apiKey]: apiVal2 })

    expect(await store.removeEnv(scope, envScope, apiKey)).toBe(true)
    expect(await store.listEnvViews(scope, "devin")).toEqual([])
    expect(await store.resolveHarnessEnv("devin", dir)).toEqual({})
    expect(readdirSync(join(dir, "nested"))).toEqual(["provider-secrets.json"])

    const src = readFileSync(new URL("../src/opencode/provider-settings-store.ts", import.meta.url), "utf8")
    expect(src).toContain("atomicRenameWithRetryAsync(")
    expect(src).not.toContain("atomicRenameWithRetry(")
    expect(src).not.toMatch(/\bawait\s+rename\s*\(/)
  })
})
