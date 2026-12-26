import { afterEach, describe, expect, test } from "bun:test"
import { testToken } from "./support/test-tokens"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin"
import { Acp, devinDialect, markPreparedSpawnEnv } from "../src/acp"
import { catalogEvidenceKey, parseCatalogEvidence } from "../src/acp-session-core"
import { evaluateGovernedArtifactUpgrade } from "../src/core/artifact-upgrade"
import {
  catalogDiscoveryKey,
  parseCatalogDiscoveryReceipt,
  runCatalogDiscovery,
  type CatalogDiscoveryEngine,
} from "../src/core/discovery"
import { isDarwinPlatform, readArtifactIdentity, resolveCrossOsEnv } from "../src/cross-os-platform"
import { registerStewardProviderRpc, type StewardProviderRpcDeps } from "../src/delegation/provider-rpc"
import { setupDelegation } from "../src/delegation/server"
import { prepareProfileEngine } from "../src/engine-launch"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityManagedRoot, antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  RUNTIME_PROFILES,
  type HarnessProfile,
} from "../src/harness-profile"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { resolveAcpBinary, resolveLaunch, verifyManagedLaunchTarget } from "../src/launch-resolution"
import { createAccountDirOps } from "../src/opencode/account-dir-ops"
import {
  addOrActivateAccount,
  connectCredentialIdOf,
  readAuthState,
  renameAccount,
  resolveIsolatedAccountMount,
  setAccountAuthStatus,
} from "../src/opencode/harness-auth-state"
import {
  createNativeIntegrationBridge,
  type NativeIntegrationBridgeDeps,
} from "../src/opencode/native-integration-bridge"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  ROOT_BINDING_PREFIX,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  type CanonicalHarnessSession,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { closeDriver } from "../src/opencode/runtime/lifecycle"
import { ensureSession } from "../src/opencode/runtime/engine-session"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostDoubleProviderRows, hostStorage, pluginHostDouble, type HostStorage } from "./support/plugin-host"

type PluginContext = Plugin.Context
type IntegrationDomain = PluginContext["integration"]
type IntegrationEditor = Parameters<Parameters<IntegrationDomain["transform"]>[0]>[0]
type MethodRegistration = Parameters<IntegrationEditor["method"]["update"]>[0]
type IntegrationInfo = Awaited<ReturnType<IntegrationDomain["get"]>>["data"]
type IntegrationGetOutput = Awaited<ReturnType<IntegrationDomain["get"]>>
type IntegrationLocationDir = IntegrationGetOutput["location"]["directory"]
type ConnectionInfo = IntegrationInfo["connections"][number]
type CredentialConnection = Extract<ConnectionInfo, { type: "credential" }>
type CredentialID = CredentialConnection["id"]
type IntegrationID = IntegrationInfo["id"]
type ResolvedCredential = NonNullable<Awaited<ReturnType<IntegrationDomain["connection"]["resolve"]>>>
type ExternalMethodID = Extract<ResolvedCredential, { readonly type: "external" }>["methodID"]
type AcpBinaryProvenance = StewardProviderRpcDeps["acpBinary"][string]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isCredentialID = (value: string): value is CredentialID => value.length > 0
const isIntegrationID = (value: string): value is IntegrationID => value.length > 0
const isExternalMethodID = (value: string): value is ExternalMethodID => value.length > 0
const isAbsolutePath = (value: string): value is IntegrationLocationDir => value.length > 0

const makeCredentialID = (value: string): CredentialID => {
  if (!isCredentialID(value)) throw new Error("empty credential id")
  return value
}

const makeExternalMethodID = (value: string): ExternalMethodID => {
  if (!isExternalMethodID(value)) throw new Error("empty method id")
  return value
}

const makeIntegrationID = (value: string): IntegrationID => {
  if (!isIntegrationID(value)) throw new Error("empty integration id")
  return value
}

const makeAbsolutePath = (value: string): IntegrationLocationDir => {
  if (!isAbsolutePath(value)) throw new Error("empty absolute path")
  return value
}

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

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

const partErrors = (parts: readonly LanguageModelV3StreamPart[]): unknown[] =>
  parts.flatMap((part) => (part.type === "error" ? [part.error] : []))

const partErrorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  partErrors(parts)
    .map((err) => (err instanceof Error ? err.message : String(err)))
    .join("\n")

const makeDeferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const writeJsonRpcPeerScript = (dir: string, name: string, scriptBody: string): string => {
  const scriptPath = join(dir, name)
  writeFileSync(
    scriptPath,
    [
      "const lines = process.stdin;",
      "let buf = '';",
      "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
      scriptBody,
      "lines.setEncoding('utf8');",
      "lines.on('data', async (chunk) => {",
      "  buf += chunk;",
      "  for (;;) {",
      "    const nl = buf.indexOf('\\n');",
      "    if (nl < 0) break;",
      "    const raw = buf.slice(0, nl).trim();",
      "    buf = buf.slice(nl + 1);",
      "    if (!raw) continue;",
      "    await onFrame(JSON.parse(raw), send);",
      "  }",
      "});",
      "",
    ].join("\n"),
    "utf8",
  )
  return scriptPath
}

interface MockIntegrationState {
  readonly names: Map<string, string>
  readonly methods: MethodRegistration[]
  readonly connectionsByProvider: Map<string, CredentialConnection[]>
  readonly activeByProvider: Map<string, string>
  readonly resolvedByCredId: Map<string, ResolvedCredential>
  readonly activateCalls: string[]
  readonly getTransformDisposeCount: () => number
  readonly integration: NonNullable<NativeIntegrationBridgeDeps["integration"]>
  readonly credential: NonNullable<NativeIntegrationBridgeDeps["credential"]>
}

const createMockIntegrationHarness = (options?: {
  readonly onActivate?: (credentialID: string) => Promise<void>
}): MockIntegrationState => {
  const names = new Map<string, string>()
  const methods: MethodRegistration[] = []
  const connectionsByProvider = new Map<string, CredentialConnection[]>()
  const activeByProvider = new Map<string, string>()
  const resolvedByCredId = new Map<string, ResolvedCredential>()
  const activateCalls: string[] = []
  let transformDisposeCount = 0

  const buildInfo = (provider: string): IntegrationInfo => ({
    id: makeIntegrationID(provider),
    name: names.get(provider) ?? provider,
    methods: [],
    connections: [...(connectionsByProvider.get(provider) ?? [])],
  })

  const integration: NonNullable<NativeIntegrationBridgeDeps["integration"]> = {
    transform: async (fn) => {
      const refs = new Map<string, { id: string; name: string }>()
      const editor: IntegrationEditor = {
        list: () => [...refs.values()],
        get: (id) => refs.get(id),
        update: (id, mutate) => {
          const ref = refs.get(id) ?? { id, name: id }
          mutate(ref)
          refs.set(id, ref)
          names.set(id, ref.name)
        },
        remove: (id) => {
          refs.delete(id)
          names.delete(id)
        },
        method: {
          list: (integrationID) => methods.filter((m) => m.integrationID === integrationID).map((m) => m.method),
          update: (reg) => {
            methods.push(reg)
          },
          remove: () => {},
        },
      }
      fn(editor)
      return {
        dispose: async () => {
          transformDisposeCount += 1
        },
      }
    },
    get: async (input) => ({
      data: buildInfo(String(input.integrationID)),
      location: { directory: makeAbsolutePath("/tmp/mock-location") },
    }),
    list: async () => ({
      data: [...names.keys()].map((id) => buildInfo(id)),
      location: { directory: makeAbsolutePath("/tmp/mock-location") },
    }),
    connection: {
      active: async (integrationID) => {
        const conns = connectionsByProvider.get(integrationID) ?? []
        const activeId = activeByProvider.get(integrationID)
        return conns.find((c) => c.id === activeId) ?? conns[0]
      },
      resolve: async (conn) => (conn.type === "credential" ? resolvedByCredId.get(conn.id) : undefined),
      status: async () => {},
    },
  }

  const credential: NonNullable<NativeIntegrationBridgeDeps["credential"]> = {
    activate: async (input) => {
      const credId = String(input.credentialID)
      activateCalls.push(credId)
      for (const [provider, conns] of connectionsByProvider.entries()) {
        if (conns.some((c) => c.id === credId)) {
          activeByProvider.set(provider, credId)
          break
        }
      }
      await options?.onActivate?.(credId)
    },
  }

  return {
    names,
    methods,
    connectionsByProvider,
    activeByProvider,
    resolvedByCredId,
    activateCalls,
    getTransformDisposeCount: () => transformDisposeCount,
    integration,
    credential,
  }
}

const makeStubHarnessSession = (input: {
  readonly harnessId: string
  readonly sessionId: string
  readonly provenance?: CanonicalHarnessSession["provenance"]
  readonly onPrompt?: (sessionId: string) => Promise<string>
  readonly onLoad?: (sessionId: string) => Promise<void>
  readonly onClose?: () => void
}): CanonicalHarnessSession => {
  let alive = true
  const engine: HarnessEngine = {
    get alive() {
      return alive
    },
    newSession: async () => ({
      sessionId: input.sessionId,
      modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "swe-2-high",
          options: [{ value: "swe-2-high", name: "SWE-2" }],
        },
      ],
    }),
    loadSession: async (sessionId) => {
      await input.onLoad?.(sessionId)
      return {
        modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "swe-2-high",
            options: [{ value: "swe-2-high", name: "SWE-2" }],
          },
        ],
      }
    },
    prompt: async (sessionId) => {
      const text = input.onPrompt === undefined ? "ok" : await input.onPrompt(sessionId)
      return { stopReason: "end_turn", text, thoughts: "" }
    },
    cancel: async () => {},
    setMode: async () => ({}),
    setConfigOption: async () => ({}),
    close: async () => {
      alive = false
      input.onClose?.()
    },
  }
  const wrapped = wrapV1HarnessEngine(input.harnessId, engine)
  return input.provenance === undefined ? wrapped : { ...wrapped, provenance: input.provenance }
}

describe("ADR-015: Native /connect multi-account integration, rename, binary-matched storage, isolation leaks & artifact upgrades", () => {
  describe("1. ADR-15D Native /connect Integration Bridge (src/opencode/native-integration-bridge.ts)", () => {
    test("registers all 5 active harnesses with exact method shapes, ZERO type:'command' methods, and functional Antigravity OAuth authorize/revoke", async () => {
      const dir = scratchDir("adr15-bridge-reg-")
      const storage = hostStorage()
      const osEnv = resolveCrossOsEnv({
        platform: isDarwinPlatform(process.platform) ? "linux" : process.platform,
        arch: process.arch,
        homedir: dir,
        env: { PATH: process.env.PATH ?? "" },
      })
      const settingsStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
        knownHarnessIds: RUNTIME_PROFILES.map((p) => p.id),
      })
      const accountsRoot = join(dir, "accounts")
      const mock = createMockIntegrationHarness()
      const logoutCalls: Array<readonly string[]> = []
      const oauth = createOAuthIntegrationController({
        profiles: RUNTIME_PROFILES,
        storage,
        settingsStore,
        cwd: dir,
        accountsRoot,
        osEnv,
        resolveBinary: (id) => (id === "antigravity" ? "/opt/bin/agy" : `/opt/bin/${id}`),
        onAuthChanged: async () => {},
        spawnProcess: () => ({
          stdout: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("Visit: https://auth.example.invalid/agy/code\n"))
              controller.close()
            },
          }),
          stderr: new ReadableStream({ start(c) { c.close() } }),
          stdin: { write: () => {}, end: () => {} },
          exited: Promise.resolve(0),
          kill: () => {},
        }),
        runAcpLogout: async ({ argv }) => {
          logoutCalls.push(argv)
        },
      })
      cleanups.push(() => oauth.dispose())

      const bridge = await createNativeIntegrationBridge({
        profiles: RUNTIME_PROFILES,
        integration: mock.integration,
        credential: mock.credential,
        storage,
        settingsStore,
        oauth,
        resolveBinary: (id) => (id === "antigravity" ? "/opt/bin/agy" : `/opt/bin/${id}`),
        onReconciled: async () => {},
        osEnv,
      })
      cleanups.push(() => bridge.dispose())

      expect(bridge.registered).toBe(true)
      expect([...mock.names.keys()].sort()).toEqual([
        "antigravity",
        "claude-acp",
        "cursor",
        "devin",
        "github-copilot-acp",
      ])
      expect(mock.methods.filter((entry) => entry.method.type === "command")).toEqual([])

      const agyMethods = mock.methods.filter((entry) => entry.integrationID === "antigravity")
      expect(agyMethods.map((entry) => entry.method.type).sort()).toEqual(["external", "key", "oauth"])
      const agyOAuth = agyMethods.find((entry) => entry.method.type === "oauth")
      expect(agyOAuth).toBeDefined()
      if (agyOAuth !== undefined && "authorize" in agyOAuth) {
        const auth = await agyOAuth.authorize({})
        expect(auth.mode).toBe("code")
        expect(auth.url).toBe("https://auth.example.invalid/agy/code")
        if (auth.mode === "code") {
          const cred = await auth.callback("oauth-code-xyz")
          expect(cred.type).toBe("oauth")
          expect(String(cred.methodID)).toBe("oauth-personal")
          expect(cred.access.startsWith("acct_")).toBe(true)
          expect(agyOAuth.label?.(cred)).toBeDefined()

          expect("revoke" in agyOAuth).toBe(false)
          const docBeforeRemove = await readAuthState(storage, "antigravity")
          expect(docBeforeRemove?.state).toBe("signed-in")
          expect(docBeforeRemove?.accounts).toHaveLength(1)
          const agyDir = docBeforeRemove?.accounts?.[0]?.accountDir
          expect(agyDir).toBeDefined()
          expect(existsSync(join(accountsRoot, "antigravity", agyDir!))).toBe(true)

          const agyCredId = makeCredentialID("cred_agy_oauth_1")
          mock.connectionsByProvider.set("antigravity", [
            { type: "credential", id: agyCredId, label: "Google Personal", method: "oauth" },
          ])
          mock.activeByProvider.set("antigravity", agyCredId)
          mock.resolvedByCredId.set(agyCredId, cred)
          await bridge.reconcileHarness("antigravity", true)

          mock.connectionsByProvider.set("antigravity", [])
          mock.resolvedByCredId.delete(agyCredId)
          await bridge.handleEvent({
            type: "credential.removed",
            data: { integrationID: "antigravity", credentialID: agyCredId },
          })
          const docAfterRemove = await readAuthState(storage, "antigravity")
          expect(docAfterRemove?.state).toBe("signed-out")
          expect(docAfterRemove?.accounts ?? []).toHaveLength(0)
          expect(existsSync(join(accountsRoot, "antigravity", agyDir!))).toBe(false)
          expect(logoutCalls).toHaveLength(1)
        }
      }

      for (const profile of [devinProfile, claudeAcpProfile, cursorProfile, githubCopilotProfile]) {
        const registered = mock.methods.filter((entry) => entry.integrationID === profile.provider)
        expect(registered.map((entry) => entry.method.type).sort()).toEqual(["external", "key"])
        expect(registered.find((entry) => entry.method.type === "env")).toBeUndefined()
      }
    })

    test("Provider.Info keeps integrationID, activation:'enabled'|'disabled', and sourceConnection:undefined with 0 stored credentials", async () => {
      const dir = scratchDir("adr15-provider-info-")
      const storage = hostStorage()
      const mock = createMockIntegrationHarness()
      const host = pluginHostDouble({
        storage,
        directory: dir,
        options: {
          devin_bin: FAKE_BIN,
          antigravity_bin: FAKE_BIN,
          harnesses: {
            "claude-acp": { optIn: true },
            "github-copilot": { optIn: true },
          },
        },
      })
      Reflect.set(host.context, "integration", mock.integration)
      Reflect.set(host.context, "credential", mock.credential)

      const prevDiscovery = process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = "0"
      let dispose: (() => Promise<void>) | undefined
      try {
        dispose = await setupDelegation(host.context)
        for (const profile of RUNTIME_PROFILES) {
          const row = host.providers.get(profile.provider)
          expect(row).toBeDefined()
          expect(row?.["integrationID"]).toBe(profile.provider)
          expect(row?.["activation"]).toBe("enabled")
          expect(row?.["sourceConnection"]).toBeUndefined()
        }

        const reg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
        const setEnabled = reg?.handlers["providers.setEnabled"]
        expect(setEnabled).toBeDefined()
        await setEnabled?.(
          { scope: { kind: "project", directory: dir }, harnessId: "devin", enabled: false },
          { signal: new AbortController().signal, error: undefined },
        )
        const disabledDevin = host.providers.get("devin")
        expect(disabledDevin?.["integrationID"]).toBe("devin")
        expect(disabledDevin?.["activation"]).toBe("disabled")
        expect(disabledDevin?.["sourceConnection"]).toBeUndefined()

        await setEnabled?.(
          { scope: { kind: "project", directory: dir }, harnessId: "devin", enabled: true },
          { signal: new AbortController().signal, error: undefined },
        )
        const reenabledDevin = host.providers.get("devin")
        expect(reenabledDevin?.["integrationID"]).toBe("devin")
        expect(reenabledDevin?.["activation"]).toBe("enabled")
        expect(reenabledDevin?.["sourceConnection"]).toBeUndefined()
      } finally {
        if (prevDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
        else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = prevDiscovery
        if (dispose !== undefined) await dispose()
      }
    })

    test("reconcileAll and credential.{updated,switched,removed} (targeted and {}) sync per-account secrets, preserve Steward-local accounts, and clean deleted credentials", async () => {
      const dir = scratchDir("adr15-reconcile-")
      const storage = hostStorage()
      const osEnv = resolveCrossOsEnv({ homedir: dir, env: { PATH: process.env.PATH ?? "" } })
      const settingsStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
        knownHarnessIds: RUNTIME_PROFILES.map((p) => p.id),
      })
      const accountsRoot = join(dir, "accounts")
      const mock = createMockIntegrationHarness()
      const reconciledEvents: Array<{ readonly harnessId: string; readonly epoch: number; readonly changed: boolean }> = []

      await addOrActivateAccount(storage, "devin", {
        accountId: "acct_local_keep",
        label: "Steward Local",
        recordedAt: "2026-12-06T00:00:00.000Z",
        oauthBinaryKind: "vendor-cli",
        ownership: { kind: "steward-local" },
      })

      const credWorkId = makeCredentialID("cred_work_1")
      const credPersonalId = makeCredentialID("cred_personal_2")
      mock.connectionsByProvider.set("devin", [
        { type: "credential", id: credWorkId, label: "Work Key", method: "key" },
        { type: "credential", id: credPersonalId, label: "Personal Key", method: "key" },
      ])
      mock.activeByProvider.set("devin", credWorkId)
      mock.resolvedByCredId.set(credWorkId, {
        type: "key",
        key: "devin-work-secret-v1",
        metadata: { isolatedProfile: true },
      })
      mock.resolvedByCredId.set(credPersonalId, {
        type: "key",
        key: "devin-personal-secret-v1",
      })

      const oauth = createOAuthIntegrationController({
        profiles: [devinProfile],
        storage,
        settingsStore,
        cwd: dir,
        accountsRoot,
        osEnv,
        resolveBinary: () => "/opt/bin/devin",
        onAuthChanged: async () => {},
      })
      cleanups.push(() => oauth.dispose())

      const bridge = await createNativeIntegrationBridge({
        profiles: [devinProfile],
        integration: mock.integration,
        credential: mock.credential,
        storage,
        settingsStore,
        oauth,
        resolveBinary: () => "/opt/bin/devin",
        onReconciled: async (harnessId, epoch, changed) => {
          reconciledEvents.push({ harnessId, epoch, changed })
        },
        osEnv,
      })
      cleanups.push(() => bridge.dispose())

      // Startup reconcileAll imports both OpenCode credentials while preserving Steward-local account.
      await bridge.reconcileAll()
      const doc1 = await readAuthState(storage, "devin")
      expect(doc1?.state).toBe("signed-in")
      expect(doc1?.accounts?.map((a) => a.accountId)).toContain("acct_local_keep")
      const workAcct = doc1?.accounts?.find((a) => connectCredentialIdOf(a) === credWorkId)
      const personalAcct = doc1?.accounts?.find((a) => connectCredentialIdOf(a) === credPersonalId)
      expect(workAcct).toBeDefined()
      expect(personalAcct).toBeDefined()
      expect(workAcct?.accountDir).toBeDefined()
      expect(existsSync(join(accountsRoot, "devin", workAcct!.accountDir!))).toBe(true)
      expect(doc1?.activeAccountId).toBe(workAcct?.accountId)
      expect(await settingsStore.getAccountSecret("devin", workAcct!.accountId, "WINDSURF_API_KEY")).toBeUndefined()
      expect(await settingsStore.getAccountSecret("devin", personalAcct!.accountId, "WINDSURF_API_KEY")).toBeUndefined()
      const workEnv = bridge.resolvedAccountEnv("devin", workAcct!.accountId)
      expect(Object.keys(workEnv ?? {})).toEqual(["WINDSURF_API_KEY"])
      expect(workEnv?.WINDSURF_API_KEY).toBe("devin-work-secret-v1")
      const personalEnvV1 = bridge.resolvedAccountEnv("devin", personalAcct!.accountId)
      expect(Object.keys(personalEnvV1 ?? {})).toEqual(["WINDSURF_API_KEY"])
      expect(personalEnvV1?.WINDSURF_API_KEY).toBe("devin-personal-secret-v1")
      expect((await settingsStore.resolveHarnessEnv("devin"))["WINDSURF_API_KEY"]).toBeUndefined()

      // Live targeted credential.switched event activates Personal Key and advances authEpoch.
      mock.activeByProvider.set("devin", credPersonalId)
      const handledSwitch = await bridge.handleEvent({
        type: "credential.switched",
        data: { integrationID: "devin", credentialID: credPersonalId },
      })
      expect(handledSwitch).toBe(true)
      const docAfterSwitch = await readAuthState(storage, "devin")
      expect(docAfterSwitch?.activeAccountId).toBe(personalAcct!.accountId)
      expect(docAfterSwitch!.authEpoch).toBeGreaterThan(doc1!.authEpoch)

      // Live targeted credential.updated rotates Personal Key secret and advances authEpoch.
      mock.resolvedByCredId.set(credPersonalId, {
        type: "key",
        key: "devin-personal-secret-v2",
      })
      const handledUpdate = await bridge.handleEvent({
        type: "credential.updated",
        data: { integrationID: "devin", credentialID: credPersonalId },
      })
      expect(handledUpdate).toBe(true)
      expect(await settingsStore.getAccountSecret("devin", personalAcct!.accountId, "WINDSURF_API_KEY")).toBeUndefined()
      const personalEnvV2 = bridge.resolvedAccountEnv("devin", personalAcct!.accountId)
      expect(Object.keys(personalEnvV2 ?? {})).toEqual(["WINDSURF_API_KEY"])
      expect(personalEnvV2?.WINDSURF_API_KEY).toBe("devin-personal-secret-v2")
      const docAfterRotate = await readAuthState(storage, "devin")
      expect(docAfterRotate!.authEpoch).toBeGreaterThan(docAfterSwitch!.authEpoch)

      // Empty {} payload on credential.removed reconciles all harnesses, deletes Work Key secret & dir,
      // and preserves Personal Key + Steward-local account.
      mock.connectionsByProvider.set("devin", [
        { type: "credential", id: credPersonalId, label: "Personal Key", method: "key" },
      ])
      mock.resolvedByCredId.delete(credWorkId)
      const handledEmptyRemove = await bridge.handleEvent({
        type: "credential.removed",
        data: {},
      })
      expect(handledEmptyRemove).toBe(true)
      const docAfterEmptyRemove = await readAuthState(storage, "devin")
      expect(docAfterEmptyRemove?.accounts?.some((a) => connectCredentialIdOf(a) === credWorkId)).toBe(false)
      expect(docAfterEmptyRemove?.accounts?.some((a) => connectCredentialIdOf(a) === credPersonalId)).toBe(true)
      expect(docAfterEmptyRemove?.accounts?.some((a) => a.accountId === "acct_local_keep")).toBe(true)
      expect(await settingsStore.getAccountSecret("devin", workAcct!.accountId, "WINDSURF_API_KEY")).toBeUndefined()
      expect(bridge.resolvedAccountEnv("devin", workAcct!.accountId)).toBeUndefined()
      expect(existsSync(join(accountsRoot, "devin", workAcct!.accountDir!))).toBe(false)

      // Targeted credential.removed deletes Personal Key while still preserving Steward-local account.
      mock.connectionsByProvider.set("devin", [])
      mock.resolvedByCredId.delete(credPersonalId)
      const handledTargetedRemove = await bridge.handleEvent({
        type: "credential.removed",
        data: { integrationID: "devin", credentialID: credPersonalId },
      })
      expect(handledTargetedRemove).toBe(true)
      const docAfterTargetedRemove = await readAuthState(storage, "devin")
      expect(docAfterTargetedRemove?.state).toBe("signed-in")
      expect(docAfterTargetedRemove?.accounts?.map((a) => a.accountId)).toEqual(["acct_local_keep"])
      expect(docAfterTargetedRemove?.activeAccountId).toBe("acct_local_keep")
      expect(await settingsStore.getAccountSecret("devin", personalAcct!.accountId, "WINDSURF_API_KEY")).toBeUndefined()
      expect(bridge.resolvedAccountEnv("devin", personalAcct!.accountId)).toBeUndefined()

      // Non-credential or unknown-integration events return false cleanly.
      expect(await bridge.handleEvent({ type: "session.idle", data: {} })).toBe(false)
      expect(await bridge.handleEvent({ type: "credential.updated", data: { integrationID: "openai", credentialID: "cred_x" } })).toBe(false)
      expect(reconciledEvents.some((ev) => ev.changed)).toBe(true)
    })

    test("bidirectional switchAccount mirrors to ctx.credential.activate without infinite event-echo loops", async () => {
      const dir = scratchDir("adr15-echo-guard-")
      const storage = hostStorage()
      const osEnv = resolveCrossOsEnv({ homedir: dir, env: { PATH: process.env.PATH ?? "" } })
      const settingsStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
        knownHarnessIds: ["devin"],
      })
      let bridgeRef: Awaited<ReturnType<typeof createNativeIntegrationBridge>> | undefined
      let reconciledCalls = 0
      const mock = createMockIntegrationHarness({
        onActivate: async (credentialID) => {
          // Simulate host synchronously echoing credential.switched during activate().
          await bridgeRef?.handleEvent({
            type: "credential.switched",
            data: { integrationID: "devin", credentialID },
          })
        },
      })

      const credA = makeCredentialID("cred_alpha")
      const credB = makeCredentialID("cred_beta")
      mock.connectionsByProvider.set("devin", [
        { type: "credential", id: credA, label: "Alpha", method: "key" },
        { type: "credential", id: credB, label: "Beta", method: "key" },
      ])
      mock.activeByProvider.set("devin", credA)
      mock.resolvedByCredId.set(credA, { type: "key", key: "alpha-secret" })
      mock.resolvedByCredId.set(credB, { type: "key", key: "beta-secret" })

      const oauth = createOAuthIntegrationController({
        profiles: [devinProfile],
        storage,
        settingsStore,
        cwd: dir,
        accountsRoot: join(dir, "accounts"),
        osEnv,
        resolveBinary: () => "/opt/bin/devin",
        probeManualAuth: async () => {},
        onAuthChanged: async () => {},
        onAccountSwitched: async (harnessId, accountId) => {
          await bridgeRef?.mirrorSwitchAccount(harnessId, accountId)
        },
      })
      cleanups.push(() => oauth.dispose())

      const bridge = await createNativeIntegrationBridge({
        profiles: [devinProfile],
        integration: mock.integration,
        credential: mock.credential,
        storage,
        settingsStore,
        oauth,
        resolveBinary: () => "/opt/bin/devin",
        onReconciled: async () => {
          reconciledCalls += 1
        },
        osEnv,
      })
      bridgeRef = bridge
      cleanups.push(() => bridge.dispose())

      await bridge.reconcileAll()
      const synced = await readAuthState(storage, "devin")
      const betaAccount = synced?.accounts?.find((a) => connectCredentialIdOf(a) === credB)
      expect(betaAccount).toBeDefined()

      const reconciledBeforeSwitch = reconciledCalls
      await oauth.switchAccount({ harnessId: "devin", accountId: betaAccount!.accountId })
      expect(mock.activateCalls).toEqual([credB])
      expect(reconciledCalls).toBe(reconciledBeforeSwitch)

      // Post-activate trailing echo within TTL is also suppressed cleanly.
      const echoed = await bridge.handleEvent({
        type: "credential.switched",
        data: { integrationID: "devin", credentialID: credB },
      })
      expect(echoed).toBe(true)
      expect(mock.activateCalls).toEqual([credB])
      expect(reconciledCalls).toBe(reconciledBeforeSwitch)

      // Switching to a Steward-local account (no credentialId) does not call credential.activate.
      const localRes = await oauth.start({ harnessId: "devin", methodId: "api-key", apiKey: testToken("local", "-only"), label: "Local" })
      await oauth.switchAccount({ harnessId: "devin", accountId: localRes.account!.accountId })
      expect(mock.activateCalls).toEqual([credB])
    })

    test("setupDelegation fail-closed unwind disposes ctx.integration.transform when mid-setup throws after integration mounts", async () => {
      const dir = scratchDir("adr15-setup-unwind-")
      const storage = hostStorage()
      const mock = createMockIntegrationHarness()
      const host = pluginHostDouble({
        storage,
        directory: dir,
        options: { devin_bin: FAKE_BIN, antigravity_bin: FAKE_BIN },
      })
      Reflect.set(host.context, "integration", mock.integration)
      Reflect.set(host.context, "credential", mock.credential)
      // Fail mid-setup on the core session.context hook after ctx.integration.transform has already mounted.
      const origSessionHook = host.context.session.hook.bind(host.context.session)
      Reflect.set(host.context.session, "hook", async (name: string, fn: unknown) => {
        if (name === "context") throw new Error("ECONNREFUSED: mid-setup context hook failed")
        return Reflect.apply(origSessionHook, host.context.session, [name, fn])
      })

      const prevDiscovery = process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = "0"
      try {
        await expect(setupDelegation(host.context)).rejects.toThrow(/mid-setup context hook failed/i)
        expect(mock.getTransformDisposeCount()).toBe(1)
      } finally {
        if (prevDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
        else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = prevDiscovery
      }
    })

    test("/acp-harnesses renameAccount and logout refuse /connect-backed accounts with actionable guidance while oauth.revoke and Steward-local accounts succeed", async () => {
      const dir = scratchDir("adr15-connect-guard-")
      const storage = hostStorage()
      const osEnv = resolveCrossOsEnv({
        platform: isDarwinPlatform(process.platform) ? "linux" : process.platform,
        arch: process.arch,
        homedir: dir,
        env: { PATH: process.env.PATH ?? "" },
      })
      const settingsStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
        knownHarnessIds: ["devin", "antigravity"],
      })
      const accountsRoot = join(dir, "accounts")
      const mock = createMockIntegrationHarness()

      const credDevin = makeCredentialID("cred_devin_connect_1")
      mock.connectionsByProvider.set("devin", [
        { type: "credential", id: credDevin, label: "Connect Devin", method: "key" },
      ])
      mock.activeByProvider.set("devin", credDevin)
      mock.resolvedByCredId.set(credDevin, {
        type: "key",
        key: "devin-connect-secret",
        metadata: { isolatedProfile: true },
      })

      const oauth = createOAuthIntegrationController({
        profiles: [devinProfile, antigravityProfile],
        storage,
        settingsStore,
        cwd: dir,
        accountsRoot,
        osEnv,
        resolveBinary: (id) => (id === "antigravity" ? "/opt/bin/agy" : "/opt/bin/devin"),
        probeManualAuth: async () => {},
        onAuthChanged: async () => {},
        spawnProcess: () => ({
          stdout: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("Visit: https://auth.example.invalid/agy/guard\n"))
              controller.close()
            },
          }),
          stderr: new ReadableStream({ start(c) { c.close() } }),
          stdin: { write: () => {}, end: () => {} },
          exited: Promise.resolve(0),
          kill: () => {},
        }),
        runAcpLogout: async () => {},
      })
      cleanups.push(() => oauth.dispose())

      const bridge = await createNativeIntegrationBridge({
        profiles: [devinProfile, antigravityProfile],
        integration: mock.integration,
        credential: mock.credential,
        storage,
        settingsStore,
        oauth,
        resolveBinary: (id) => (id === "antigravity" ? "/opt/bin/agy" : "/opt/bin/devin"),
        onReconciled: async () => {},
        osEnv,
      })
      cleanups.push(() => bridge.dispose())

      await bridge.reconcileAll()
      const syncedDevin = await readAuthState(storage, "devin")
      const connectAcct = syncedDevin?.accounts?.find((a) => connectCredentialIdOf(a) === credDevin)
      expect(connectAcct).toBeDefined()
      expect(connectAcct?.accountDir).toBeDefined()
      const connectDirPath = join(accountsRoot, "devin", connectAcct!.accountDir!)
      expect(existsSync(connectDirPath)).toBe(true)

      // 1. /acp-harnesses renameAccount refuses /connect-backed account without mutating label.
      await expect(
        oauth.renameAccount({ harnessId: "devin", accountId: connectAcct!.accountId, label: "Drifted Name" }),
      ).rejects.toThrow(/\/connect.*AccountMenu/i)
      const afterRefusedRename = await readAuthState(storage, "devin")
      expect(afterRefusedRename?.accounts?.find((a) => a.accountId === connectAcct!.accountId)?.label).toBe("Connect Devin")

      // 2. /acp-harnesses logout refuses /connect-backed account (both targeted and harness-wide) without deleting dir/secret.
      await expect(
        oauth.logout({ harnessId: "devin", accountId: connectAcct!.accountId }),
      ).rejects.toThrow(/\/connect.*AccountMenu/i)
      await expect(oauth.logout({ harnessId: "devin" })).rejects.toThrow(/\/connect.*AccountMenu/i)
      expect(existsSync(connectDirPath)).toBe(true)
      expect(await settingsStore.getAccountSecret("devin", connectAcct!.accountId, "WINDSURF_API_KEY")).toBeUndefined()
      const connectEnv = bridge.resolvedAccountEnv("devin", connectAcct!.accountId)
      expect(Object.keys(connectEnv ?? {})).toEqual(["WINDSURF_API_KEY"])
      expect(connectEnv?.WINDSURF_API_KEY).toBe("devin-connect-secret")

      // 3. Steward-local account on the same harness still renames and logs out cleanly.
      const localCreated = await oauth.start({
        harnessId: "devin",
        methodId: "api-key",
        apiKey: testToken("local", "-test"),
        label: "Local Only",
      })
      const localId = localCreated.account!.accountId
      const renamedLocal = await oauth.renameAccount({ harnessId: "devin", accountId: localId, label: "Local Renamed" })
      expect(renamedLocal.label).toBe("Local Renamed")
      expect(await oauth.logout({ harnessId: "devin", accountId: localId })).toBe(true)
      const afterLocalLogout = await readAuthState(storage, "devin")
      expect(afterLocalLogout?.accounts?.map((a) => a.accountId)).toEqual([connectAcct!.accountId])

      // 4. Host-driven Antigravity oauth.revoke (authority kind "integration-revoke") removes a reconciled /connect-backed account cleanly.
      const agyOAuth = mock.methods.find((entry) => entry.integrationID === "antigravity" && entry.method.type === "oauth")
      expect(agyOAuth).toBeDefined()
      if (agyOAuth !== undefined && "authorize" in agyOAuth) {
        const auth = await agyOAuth.authorize({})
        if (auth.mode === "code") {
          const cred = await auth.callback("oauth-code-guard")
          const agyCredId = makeCredentialID("cred_agy_connect_1")
          mock.connectionsByProvider.set("antigravity", [
            { type: "credential", id: agyCredId, label: "Google Work", method: "oauth" },
          ])
          mock.activeByProvider.set("antigravity", agyCredId)
          mock.resolvedByCredId.set(agyCredId, cred)
          await bridge.reconcileHarness("antigravity", true)

          const agyDoc = await readAuthState(storage, "antigravity")
          const agyAcct = agyDoc?.accounts?.[0]
          expect(connectCredentialIdOf(agyAcct!)).toBe(agyCredId)
          const agyDirPath = join(accountsRoot, "antigravity", agyAcct!.accountDir!)
          expect(existsSync(agyDirPath)).toBe(true)

          // Direct /acp-harnesses logout refuses, while host credential.removed reconciliation succeeds.
          await expect(oauth.logout({ harnessId: "antigravity", accountId: agyAcct!.accountId })).rejects.toThrow(/\/connect/i)
          mock.connectionsByProvider.set("antigravity", [])
          mock.resolvedByCredId.delete(agyCredId)
          await bridge.handleEvent({
            type: "credential.removed",
            data: { integrationID: "antigravity", credentialID: agyCredId },
          })
          const agyAfterRemove = await readAuthState(storage, "antigravity")
          expect(agyAfterRemove?.state).toBe("signed-out")
          expect(agyAfterRemove?.accounts ?? []).toHaveLength(0)
          expect(existsSync(agyDirPath)).toBe(false)
        }
      }
    })

    test("win32 /connect isolated account allocation creates appdata and localappdata matching resolveIsolatedAccountMount", async () => {
      const storage = hostStorage()
      const winEnv = resolveCrossOsEnv({
        platform: "win32",
        arch: "x64",
        homedir: "C:\\Users\\dev",
        env: { PATH: "", APPDATA: "C:\\Users\\dev\\AppData", LOCALAPPDATA: "C:\\Users\\dev\\LocalAppData" },
      })
      const settingsStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv: winEnv,
        knownHarnessIds: ["devin", "claude-acp"],
      })
      const mock = createMockIntegrationHarness()
      const credDevin = makeCredentialID("cred_win_devin_1")
      const credClaude = makeCredentialID("cred_win_claude_1")
      mock.connectionsByProvider.set("devin", [
        { type: "credential", id: credDevin, label: "Win Devin", method: "key" },
      ])
      mock.activeByProvider.set("devin", credDevin)
      mock.resolvedByCredId.set(credDevin, {
        type: "key",
        key: "devin-win-secret",
        metadata: { isolatedProfile: true },
      })
      mock.connectionsByProvider.set("claude-acp", [
        { type: "credential", id: credClaude, label: "Win Claude", method: "key" },
      ])
      mock.activeByProvider.set("claude-acp", credClaude)
      mock.resolvedByCredId.set(credClaude, {
        type: "key",
        key: "claude-win-secret",
        metadata: { isolatedProfile: true },
      })

      const mkdirs: string[] = []
      const rms: string[] = []
      const fsDouble = {
        mkdir: async (dir: string) => { mkdirs.push(dir) },
        rm: async (dir: string) => { rms.push(dir) },
      }
      const oauth = createOAuthIntegrationController({
        profiles: [devinProfile, claudeAcpProfile],
        storage,
        settingsStore,
        cwd: "C:\\Repo",
        accountsRoot: "C:\\Accounts",
        osEnv: winEnv,
        fs: fsDouble,
        resolveBinary: () => "C:\\bin\\tool.exe",
        onAuthChanged: async () => {},
      })
      cleanups.push(() => oauth.dispose())

      const bridge = await createNativeIntegrationBridge({
        profiles: [devinProfile, claudeAcpProfile],
        integration: mock.integration,
        credential: mock.credential,
        storage,
        settingsStore,
        oauth,
        resolveBinary: () => "C:\\bin\\tool.exe",
        onReconciled: async () => {},
        osEnv: winEnv,
        fs: fsDouble,
      })
      cleanups.push(() => bridge.dispose())

      await bridge.reconcileAll()

      const devinDoc = await readAuthState(storage, "devin")
      const devinDir = `C:\\Accounts\\devin\\${devinDoc?.accounts?.[0]?.accountDir}`
      const devinMount = resolveIsolatedAccountMount({ harnessId: "devin", accountDir: devinDir, platform: "win32" })
      expect(devinMount.ok).toBe(true)
      if (devinMount.ok) {
        expect(devinMount.env.XDG_CONFIG_HOME).toBe(`${devinDir}\\config`)
        expect(devinMount.env.XDG_DATA_HOME).toBe(`${devinDir}\\data`)
        expect(devinMount.env.APPDATA).toBe(`${devinDir}\\appdata`)
        expect(devinMount.env.LOCALAPPDATA).toBe(`${devinDir}\\localappdata`)
        expect(mkdirs).toContain(devinDir)
        expect(mkdirs).toContain(`${devinDir}\\config`)
        expect(mkdirs).toContain(`${devinDir}\\data`)
        expect(mkdirs).toContain(`${devinDir}\\appdata`)
        expect(mkdirs).toContain(`${devinDir}\\localappdata`)
      }

      const claudeDoc = await readAuthState(storage, "claude-acp")
      const claudeDir = `C:\\Accounts\\claude-acp\\${claudeDoc?.accounts?.[0]?.accountDir}`
      const claudeMount = resolveIsolatedAccountMount({ harnessId: "claude-acp", accountDir: claudeDir, platform: "win32" })
      expect(claudeMount.ok).toBe(true)
      if (claudeMount.ok) {
        expect(claudeMount.env.APPDATA).toBe(`${claudeDir}\\appdata`)
        expect(claudeMount.env.LOCALAPPDATA).toBe(`${claudeDir}\\localappdata`)
        expect(mkdirs).toContain(claudeDir)
        expect(mkdirs).toContain(`${claudeDir}\\appdata`)
        expect(mkdirs).toContain(`${claudeDir}\\localappdata`)
        expect(mkdirs).not.toContain(`${claudeDir}\\config`)
        expect(mkdirs).not.toContain(`${claudeDir}\\data`)
      }

      // Removing Devin credential cleans up only Devin's isolated directory.
      mock.connectionsByProvider.set("devin", [])
      mock.resolvedByCredId.delete(credDevin)
      await bridge.handleEvent({ type: "credential.removed", data: { integrationID: "devin", credentialID: credDevin } })
      expect(rms).toEqual([devinDir])
    })

    test("createAccountDirOps removeIsolatedAccountDirSafe refuses cross-harness, parent-root, traversal, and UNC paths", async () => {
      const winEnv = resolveCrossOsEnv({
        platform: "win32",
        arch: "x64",
        homedir: "C:\\Users\\dev",
        env: { PATH: "" },
      })
      const winRms: string[] = []
      const winOps = createAccountDirOps({
        osEnv: winEnv,
        accountsRoot: "C:\\Accounts",
        caller: "test-account-dir-ops",
        fs: { mkdir: async () => {}, rm: async (dir) => { winRms.push(dir) } },
      })

      // Cross-harness directory under shared accountsRoot must be refused.
      expect(await winOps.removeIsolatedAccountDirSafe("cursor", "C:\\Accounts\\devin\\acct_victim")).toBe(false)
      expect(await winOps.removeIsolatedAccountDirSafe("cursor", "C:\\Accounts\\cursor\\..\\devin\\acct_victim")).toBe(false)
      expect(await winOps.removeIsolatedAccountDirSafe("cursor", "C:\\Accounts\\cursor")).toBe(false)
      expect(await winOps.removeIsolatedAccountDirSafe("cursor", "C:\\Accounts\\cursor2\\acct_1")).toBe(false)
      expect(await winOps.removeIsolatedAccountDirSafe("cursor", "\\\\server\\share\\cursor\\acct_1")).toBe(false)
      expect(await winOps.removeIsolatedAccountSegmentSafe("cursor", "../devin/acct_victim")).toBe(false)
      expect(winRms).toEqual([])

      // Genuine same-harness descendant removes cleanly.
      expect(await winOps.removeIsolatedAccountDirSafe("cursor", "C:\\Accounts\\cursor\\acct_ok\\")).toBe(true)
      expect(winRms).toEqual(["C:\\Accounts\\cursor\\acct_ok"])

      const linuxEnv = resolveCrossOsEnv({
        platform: "linux",
        arch: "x64",
        homedir: "/home/dev",
        env: { PATH: "" },
      })
      const linuxRms: string[] = []
      const linuxOps = createAccountDirOps({
        osEnv: linuxEnv,
        accountsRoot: "/var/lib/steward/accounts",
        caller: "test-account-dir-ops",
        fs: { mkdir: async () => {}, rm: async (dir) => { linuxRms.push(dir) } },
      })
      expect(await linuxOps.removeIsolatedAccountDirSafe("cursor", "/var/lib/steward/accounts/devin/acct_victim")).toBe(false)
      expect(await linuxOps.removeIsolatedAccountDirSafe("cursor", "/var/lib/steward/accounts/cursor")).toBe(false)
      expect(linuxRms).toEqual([])
      expect(await linuxOps.removeIsolatedAccountDirSafe("cursor", "/var/lib/steward/accounts/cursor/acct_ok")).toBe(true)
      expect(linuxRms).toEqual(["/var/lib/steward/accounts/cursor/acct_ok"])
    })
  })

  describe("2. Account Rename (harness-auth-state & STEWARD_PROVIDER_RPC providers.auth.renameAccount)", () => {
    test("persists trimmed label without advancing authEpoch, rejects blank/control chars, and works end-to-end via STEWARD_PROVIDER_RPC", async () => {
      const dir = scratchDir("adr15-rename-")
      const storage = hostStorage()
      const host = pluginHostDouble({ storage, directory: dir })
      const osEnv = resolveCrossOsEnv({ homedir: dir, env: { PATH: process.env.PATH ?? "" } })
      const settingsStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
        knownHarnessIds: ["devin"],
      })
      const authChangedEpochs: number[] = []
      const oauth = createOAuthIntegrationController({
        profiles: [devinProfile],
        storage,
        settingsStore,
        cwd: dir,
        accountsRoot: join(dir, "accounts"),
        osEnv,
        resolveBinary: () => FAKE_BIN,
        onAuthChanged: async (_h, epoch) => {
          authChangedEpochs.push(epoch)
        },
      })
      cleanups.push(() => oauth.dispose())

      const fakeProv: AcpBinaryProvenance = {
        path: realpathSync(FAKE_BIN),
        version: "3000.16.16",
        source: "options",
        identity: readArtifactIdentity(realpathSync(FAKE_BIN)),
      }
      const rpcReg = await registerStewardProviderRpc({
        rpc: host.context.rpc,
        hostLabel: "rename-host",
        cwd: dir,
        profiles: [devinProfile],
        settingsStore,
        oauth,
        storage,
        acpBinary: { devin: fakeProv },
        resolveBinaryFor: () => fakeProv,
        resolveDetectedFor: () => FAKE_BIN,
        resolveBridgeFor: () => true,
        onCatalogInvalidate: async () => {},
        onProviderReload: async () => {},
        osEnv,
      })
      cleanups.push(() => rpcReg.dispose())

      const created = await oauth.start({ harnessId: "devin", methodId: "api-key", apiKey: testToken("rename", "-val"), label: "Initial" })
      const accountId = created.account!.accountId
      const beforeDoc = await readAuthState(storage, "devin")
      const epochBefore = beforeDoc!.authEpoch
      const epochEventsBefore = authChangedEpochs.length

      // Direct harness-auth-state renameAccount trims label and keeps authEpoch unchanged.
      const renamedDirect = await renameAccount(storage, "devin", accountId, "  Work Laptop  ")
      expect(renamedDirect.label).toBe("Work Laptop")
      const afterDirectDoc = await readAuthState(storage, "devin")
      expect(afterDirectDoc?.authEpoch).toBe(epochBefore)
      expect(afterDirectDoc?.accounts?.find((a) => a.accountId === accountId)?.label).toBe("Work Laptop")

      // Blank, empty, control-character, and unknown accountId inputs are rejected.
      await expect(renameAccount(storage, "devin", accountId, "   ")).rejects.toThrow(/non-empty/)
      await expect(renameAccount(storage, "devin", accountId, "")).rejects.toThrow(/non-empty/)
      await expect(renameAccount(storage, "devin", accountId, "Bad\nLabel")).rejects.toThrow(/control/)
      await expect(renameAccount(storage, "devin", accountId, "Bad\0Label")).rejects.toThrow(/control/)
      await expect(renameAccount(storage, "devin", "acct_missing", "Valid")).rejects.toThrow(/unknown account/)

      // End-to-end through STEWARD_PROVIDER_RPC providers.auth.renameAccount with schema validation.
      const spec = STEWARD_PROVIDER_RPC.methods["providers.auth.renameAccount"]
      const reg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
      const handler = reg?.handlers["providers.auth.renameAccount"]
      expect(handler).toBeDefined()

      const badBlank = await spec.input["~standard"].validate({ harnessId: "devin", accountId, label: "   " })
      expect("issues" in badBlank && (badBlank.issues?.length ?? 0) > 0).toBe(true)

      const validIn = await spec.input["~standard"].validate({
        harnessId: "devin",
        accountId,
        label: "  Production Key  ",
      })
      expect("value" in validIn).toBe(true)
      const rpcRaw = await handler?.("value" in validIn ? validIn.value : undefined, {
        signal: new AbortController().signal,
        error: (code: string, message: string) => {
          throw new Error(`${code}: ${message}`)
        },
      })
      const validOut = await spec.output["~standard"].validate(rpcRaw)
      expect("issues" in validOut).toBe(false)
      const rpcOut = "value" in validOut ? validOut.value : rpcRaw
      expect(isRecord(rpcOut) && isRecord(rpcOut["account"]) ? rpcOut["account"]["label"] : undefined).toBe("Production Key")

      // Control characters rejected by RPC handler without mutating state or advancing authEpoch.
      await expect(
        handler?.(
          { harnessId: "devin", accountId, label: "Ctrl\u0007Char" },
          {
            signal: new AbortController().signal,
            error: (code: string, message: string) => {
              throw new Error(`${code}: ${message}`)
            },
          },
        ),
      ).rejects.toThrow(/control/)

      const finalDoc = await readAuthState(storage, "devin")
      expect(finalDoc?.authEpoch).toBe(epochBefore)
      expect(authChangedEpochs.length).toBe(epochEventsBefore)
      expect(finalDoc?.accounts?.find((a) => a.accountId === accountId)?.label).toBe("Production Key")
      expect(host.emittedEvents.some((ev) => ev.name === "providers.changed")).toBe(true)
    })
  })

  describe("3. Binary-Matched Per-Account Storage Isolation (resolveIsolatedAccountMount)", () => {
    test("maps all 5 harnesses cleanly, supports compatible binary/account mounts, and refuses agy-cli <-> agy-par conflicts", () => {
      const acctDir = "/tmp/steward-accounts/acct_1"

      expect(resolveIsolatedAccountMount({ harnessId: "claude-acp", accountDir: acctDir, platform: "darwin" })).toEqual({
        ok: true,
        env: { CLAUDE_CONFIG_DIR: acctDir },
      })

      expect(resolveIsolatedAccountMount({ harnessId: "github-copilot", accountDir: acctDir, platform: "linux" })).toEqual({
        ok: true,
        env: {
          COPILOT_HOME: acctDir,
          XDG_CONFIG_HOME: "/tmp/steward-accounts/acct_1/config",
          XDG_DATA_HOME: "/tmp/steward-accounts/acct_1/data",
        },
      })

      expect(resolveIsolatedAccountMount({ harnessId: "cursor", accountDir: acctDir, platform: "darwin" })).toEqual({
        ok: true,
        env: {
          CURSOR_CONFIG_DIR: acctDir,
          GROK_HOME: acctDir,
          XDG_CONFIG_HOME: "/tmp/steward-accounts/acct_1/config",
          XDG_DATA_HOME: "/tmp/steward-accounts/acct_1/data",
        },
      })

      expect(resolveIsolatedAccountMount({ harnessId: "devin", accountDir: acctDir, platform: "darwin" })).toEqual({
        ok: true,
        env: {
          XDG_CONFIG_HOME: "/tmp/steward-accounts/acct_1/config",
          XDG_DATA_HOME: "/tmp/steward-accounts/acct_1/data",
        },
        extraArgs: ["--process-model", "in-process"],
      })

      // Compatible Antigravity agy-cli mounts receive --gemini-dir + --app-data-dir.
      for (const kind of ["agy-cli", "api-key", "external", undefined] as const) {
        const res = resolveIsolatedAccountMount({
          harnessId: "antigravity",
          accountDir: acctDir,
          oauthBinaryKind: kind,
          runningBinaryVariant: "agy-cli",
          platform: "darwin",
        })
        expect(res).toEqual({
          ok: true,
          env: {},
          extraArgs: ["--gemini-dir", acctDir, "--app-data-dir", "antigravity-acp"],
        })
      }

      // Compatible Antigravity agy-par mounts receive GEMINI_HOME + AGY_ACP_FORCE_FILE_STORAGE=1.
      for (const kind of ["agy-par", "api-key", "external", undefined] as const) {
        const res = resolveIsolatedAccountMount({
          harnessId: "antigravity",
          accountDir: acctDir,
          oauthBinaryKind: kind,
          runningBinaryVariant: "agy-par",
          platform: "darwin",
        })
        expect(res).toEqual({
          ok: true,
          env: { GEMINI_HOME: acctDir, AGY_ACP_FORCE_FILE_STORAGE: "1" },
        })
      }

      // True agy-cli <-> agy-par conflicts return an actionable error naming both sides.
      const cliVsPar = resolveIsolatedAccountMount({
        harnessId: "antigravity",
        accountDir: acctDir,
        oauthBinaryKind: "agy-cli",
        runningBinaryVariant: "agy-par",
        runningBinaryLabel: "/opt/agy_acp_server.par",
        accountLabel: "Work Google",
        platform: "darwin",
      })
      expect(cliVsPar.ok).toBe(false)
      if (!cliVsPar.ok) {
        expect(cliVsPar.reason).toContain("Work Google")
        expect(cliVsPar.reason).toContain("agy-cli")
        expect(cliVsPar.reason).toContain("agy-par")
        expect(cliVsPar.reason).toContain("/opt/agy_acp_server.par")
        expect(cliVsPar.reason).toMatch(/\/connect|\/acp-harnesses/)
      }

      const parVsCli = resolveIsolatedAccountMount({
        harnessId: "antigravity",
        accountDir: acctDir,
        oauthBinaryKind: "agy-par",
        runningBinaryVariant: "agy-cli",
        runningBinaryLabel: "/usr/local/bin/agy",
        accountLabel: "Legacy Par",
        platform: "darwin",
      })
      expect(parVsCli.ok).toBe(false)
      if (!parVsCli.ok) {
        expect(parVsCli.reason).toContain("Legacy Par")
        expect(parVsCli.reason).toContain("agy-par")
        expect(parVsCli.reason).toContain("agy-cli")
      }

      // Undefined accountDir produces an empty clean mount.
      expect(resolveIsolatedAccountMount({ harnessId: "antigravity", accountDir: undefined })).toEqual({
        ok: true,
        env: {},
      })
    })
  })

  describe("4. Act On #6 Account-Isolation Leaks (Acp.spawn, engine-session, engine-policy, admission-mint)", () => {
    test("markPreparedSpawnEnv prevents Acp.spawn from re-merging ambient process.env over stripped vendor secrets while keeping default merge for unmarked envs", async () => {
      const dir = scratchDir("adr15-spawn-env-")
      const peer = writeJsonRpcPeerScript(
        dir,
        "env-echo-peer.mjs",
        `const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
            return;
          }
          if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'env-ses-1' } });
            return;
          }
          if (msg.method === 'session/prompt') {
            const val = process.env.DEVIN_API_KEY ?? 'ABSENT';
            const model = process.env.DEVIN_MODEL ?? 'ABSENT';
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DEVIN_API_KEY=' + val + ';DEVIN_MODEL=' + model } },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        };`,
      )
      const fakeDevinBin = join(dir, "devin")
      writeFileSync(fakeDevinBin, `#!/usr/bin/env bun\nawait import(${JSON.stringify(peer)})\n`, { mode: 0o755 })

      const prevDevinKey = process.env["DEVIN_API_KEY"]
      const prevDevinModel = process.env["DEVIN_MODEL"]
      process.env["DEVIN_API_KEY"] = "ambient-val"
      process.env["DEVIN_MODEL"] = "ambient-model"
      try {
        // 1. Marked prepared env does NOT resurrect ambient process.env (even non-secret runtime vars).
        const preparedEnv = markPreparedSpawnEnv({ PATH: process.env.PATH ?? "", HOME: dir })
        const acpMarked = await Acp.spawn({
          argv: [process.execPath, peer],
          cwd: dir,
          dialect: devinDialect,
          autoApprove: false,
          env: preparedEnv,
        })
        cleanups.push(() => acpMarked.close())
        const sesMarked = await acpMarked.newSession(dir)
        const outMarked = await acpMarked.prompt(sesMarked.sessionId, "check env")
        expect(outMarked.text).toBe("DEVIN_API_KEY=ABSENT;DEVIN_MODEL=ABSENT")

        // 2. Unmarked env merges non-secret ambient process.env while still scrubbing ambient DEVIN_API_KEY.
        const acpUnmarked = await Acp.spawn({
          argv: [process.execPath, peer],
          cwd: dir,
          dialect: devinDialect,
          autoApprove: false,
          env: { PATH: process.env.PATH ?? "", HOME: dir },
        })
        cleanups.push(() => acpUnmarked.close())
        const sesUnmarked = await acpUnmarked.newSession(dir)
        const outUnmarked = await acpUnmarked.prompt(sesUnmarked.sessionId, "check env")
        expect(outUnmarked.text).toBe("DEVIN_API_KEY=ABSENT;DEVIN_MODEL=ambient-model")

        // 3. prepareProfileEngine strips ambient accountIsolation.envVars for an account without a key,
        //    and injects only the target account's key without leaking ambient process.env.
        const prepare = prepareProfileEngine(
          devinProfile,
          () => ({ optionBin: fakeDevinBin }),
          { PATH: process.env.PATH ?? "", HOME: dir, DEVIN_API_KEY: testToken("ambient", "-val") },
          (accountId): Readonly<Record<string, string>> =>
            accountId === "acct_with_key" ? { DEVIN_API_KEY: testToken("acct-1", "-val") } : {},
        )
        const acpNoKeyAcct = await prepare({ cwd: dir, events: {}, accountId: "acct_without_key" }).spawn()
        cleanups.push(() => acpNoKeyAcct.close())
        const sesNoKey = await acpNoKeyAcct.newSession(dir)
        expect((await acpNoKeyAcct.prompt(sesNoKey.sessionId, "check")).text).toBe("DEVIN_API_KEY=ABSENT;DEVIN_MODEL=ABSENT")

        const acpKeyAcct = await prepare({ cwd: dir, events: {}, accountId: "acct_with_key" }).spawn()
        cleanups.push(() => acpKeyAcct.close())
        const sesKey = await acpKeyAcct.newSession(dir)
        expect((await acpKeyAcct.prompt(sesKey.sessionId, "check")).text).toBe("DEVIN_API_KEY=acct-1-val;DEVIN_MODEL=ABSENT")
      } finally {
        if (prevDevinKey === undefined) delete process.env["DEVIN_API_KEY"]
        else process.env["DEVIN_API_KEY"] = prevDevinKey
        if (prevDevinModel === undefined) delete process.env["DEVIN_MODEL"]
        else process.env["DEVIN_MODEL"] = prevDevinModel
      }
    })

    test("per-(cwd, accountId) engine pool serves concurrent turns across default and acct_1 without busy-account-engine refusal (ADR-18C A-1)", async () => {
      const dir = scratchDir("adr15-bidir-mismatch-")
      const store = memoryStore()
      const journalEntries: Array<Record<string, unknown>> = []
      const spawnedAccounts: Array<string | undefined> = []
      const promptedTags: string[] = []
      let closedCount = 0
      let holdDefaultTurn: ReturnType<typeof makeDeferred<string>> | undefined
      const enteredDefaultTurn = makeDeferred<void>()
      let holdAcct1Turn: ReturnType<typeof makeDeferred<string>> | undefined
      const enteredAcct1Turn = makeDeferred<void>()
      let seq = 0

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: dir,
        storage: store,
        bridgeJournal: (entry) => journalEntries.push(entry),
        spawnEngine: async () => {
          throw new Error("openSession should be used")
        },
        openSession: async (input) => {
          seq += 1
          spawnedAccounts.push(input.accountId)
          const tag = input.accountId ?? "default"
          return makeStubHarnessSession({
            harnessId: "devin",
            sessionId: `devin-${tag}-${seq}`,
            onPrompt: async () => {
              promptedTags.push(tag)
              if (tag === "default" && holdDefaultTurn !== undefined) {
                enteredDefaultTurn.resolve()
                return holdDefaultTurn.promise
              }
              if (tag === "acct_1" && holdAcct1Turn !== undefined) {
                enteredAcct1Turn.resolve()
                return holdAcct1Turn.promise
              }
              return `served:${tag}`
            },
            onClose: () => {
              closedCount += 1
            },
          })
        },
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver.close())

      const stamp = simulatedNativeIds(devinProfile.provider)

      // Direction 1: default (undefined) holds a busy turn while acct_1 arrives and runs concurrently on its own engine slot.
      holdDefaultTurn = makeDeferred<string>()
      const defaultTurnPromise = driver
        .doStream(
          stamp.call(
            {
              prompt: [userMsg("default long turn")],
              headers: {
                "x-opencode-session-id": "ses_default_owner",
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
              },
            },
            { ids: ["msg_def_1"], role: { agent: "build", system: "" } },
          ),
        )
        .then((res) => collect(res.stream))
      await enteredDefaultTurn.promise

      await addOrActivateAccount(store, "devin", {
        accountId: "acct_1",
        label: "Account One",
        recordedAt: "2026-12-06T00:00:00.000Z",
        oauthBinaryKind: "api-key",
        ownership: { kind: "steward-local" },
      })
      const servedDir1 = await collect(
        (
          await driver.doStream(
            stamp.call(
              {
                prompt: [userMsg("acct_1 while default busy")],
                headers: {
                  "x-opencode-session-id": "ses_acct1_owner",
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(servedDir1)).toBe("")
      expect(promptedTags).toContain("acct_1")
      expect(journalEntries.some((e) => e["reason"] === "busy-account-engine")).toBe(false)
      expect(spawnedAccounts).toEqual([undefined, "acct_1"])

      holdDefaultTurn.resolve("default-done")
      holdDefaultTurn = undefined
      await defaultTurnPromise

      // Direction 2: acct_1 holds a busy turn while ses_default_owner rotates cleanly onto newly active acct_2 concurrently.
      holdAcct1Turn = makeDeferred<string>()
      const acct1TurnPromise = driver
        .doStream(
          stamp.call(
            {
              prompt: [userMsg("acct_1 long turn")],
              headers: {
                "x-opencode-session-id": "ses_acct1_owner",
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
              },
            },
            { role: { agent: "build", system: "" } },
          ),
        )
        .then((res) => collect(res.stream))
      await enteredAcct1Turn.promise

      await addOrActivateAccount(store, "devin", {
        accountId: "acct_2",
        label: "Account Two",
        recordedAt: "2026-12-06T00:00:01.000Z",
        oauthBinaryKind: "api-key",
        ownership: { kind: "steward-local" },
      })
      const rotatedCall = stamp.call(
        {
          prompt: [
            userMsg("default long turn"),
            { role: "assistant", content: [{ type: "text", text: "default-done" }] },
            userMsg("follow-up rotated onto acct_2 while acct_1 busy"),
          ],
          headers: {
            "x-opencode-session-id": "ses_default_owner",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
          },
        },
        { ids: ["msg_def_1", "msg_def_1_a", "msg_def_2"], evidence: "verified", role: { agent: "build", system: "" } },
      )
      const provOpts = rotatedCall.providerOptions?.[devinProfile.provider]
      const rawStamp = isRecord(provOpts) ? provOpts[NATIVE_CONSUMED_KEY] : undefined
      if (isRecord(rawStamp)) {
        Reflect.set(rawStamp, "history", [
          { id: "msg_def_1", kind: "user", text: "default long turn" },
          { id: "msg_def_1_a", kind: "assistant", text: "default-done" },
          { id: "msg_def_2", kind: "user", text: "follow-up rotated onto acct_2 while acct_1 busy" },
        ])
      }
      const rotatedWhileAcct1Busy = await collect((await driver.doStream(rotatedCall)).stream)
      expect(partErrorText(rotatedWhileAcct1Busy)).toBe("")
      expect(promptedTags).toContain("acct_2")

      holdAcct1Turn.resolve("acct1-done")
      holdAcct1Turn = undefined
      await acct1TurnPromise

      await driver.close()
      expect(closedCount).toBe(3)
      expect(spawnedAccounts).toEqual([undefined, "acct_1", "acct_2"])
    })

    test("concurrent ensureSession calls coalesce per account and never coalesce across different accounts (per-account engine pool)", async () => {
      const dir = scratchDir("adr15-coalesce-")
      const spawnGates: Array<{ readonly accountId: string | undefined; readonly gate: ReturnType<typeof makeDeferred<CanonicalHarnessSession>> }> = []
      const closedSessions: string[] = []
      let seq = 0

      const firstSpawnEntered = makeDeferred<void>()
      const secondSpawnEntered = makeDeferred<void>()
      const runtime = new ProviderRuntime({
        profile: devinProfile,
        cwd: dir,
        storage: memoryStore(),
        spawnEngine: async () => {
          throw new Error("openSession should be used")
        },
        openSession: async (input) => {
          const gate = makeDeferred<CanonicalHarnessSession>()
          spawnGates.push({ accountId: input.accountId, gate })
          if (spawnGates.length === 1) firstSpawnEntered.resolve()
          if (spawnGates.length === 2) secondSpawnEntered.resolve()
          return gate.promise
        },
      })

      const p1 = ensureSession(runtime, undefined, undefined, undefined, "acct_1")
      await firstSpawnEntered.promise
      const p1Same = ensureSession(runtime, undefined, undefined, undefined, "acct_1")
      const p2Diff = ensureSession(runtime, undefined, undefined, undefined, "acct_2")
      await secondSpawnEntered.promise

      // Same-account call coalesces onto p1's in-flight slot; different-account call opens its own independent pooled slot.
      expect(spawnGates).toHaveLength(2)
      expect(spawnGates[0]?.accountId).toBe("acct_1")
      expect(spawnGates[1]?.accountId).toBe("acct_2")

      seq += 1
      const s1Id = `ses-a1-${seq}`
      const s1 = makeStubHarnessSession({
        harnessId: "devin",
        sessionId: s1Id,
        onClose: () => closedSessions.push(s1Id),
      })
      spawnGates[0]!.gate.resolve(s1)

      const [r1, r1Same] = await Promise.all([p1, p1Same])
      expect(r1).toBe(s1)
      expect(r1Same).toBe(s1)

      seq += 1
      const s2Id = `ses-a2-${seq}`
      const s2 = makeStubHarnessSession({
        harnessId: "devin",
        sessionId: s2Id,
        onClose: () => closedSessions.push(s2Id),
      })
      spawnGates[1]!.gate.resolve(s2)
      const r2 = await p2Diff
      expect(r2).toBe(s2)
      expect(r2).not.toBe(s1)
      expect(closedSessions).toEqual([])
      expect(runtime.boundAccountId).toBe("acct_2")

      await closeDriver(runtime)
      expect(closedSessions.sort()).toEqual(["ses-a1-1", "ses-a2-2"])
    })

    test("admission-mint stamps effectiveAccountId and HarnessPolicyPin.version onto ChildBinding and reconcileAmbiguous threads bound.accountId", async () => {
      const dir = scratchDir("adr15-mint-stamp-")
      const store = memoryStore()
      await addOrActivateAccount(store, "devin", {
        accountId: "acct_mint_alpha",
        label: "Alpha",
        recordedAt: "2026-12-06T00:00:00.000Z",
        oauthBinaryKind: "api-key",
        ownership: { kind: "steward-local" },
      })
      const fakeIdentity = readArtifactIdentity(realpathSync(FAKE_BIN))

      const driver1 = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: dir,
        storage: store,
        spawnEngine: async () => {
          throw new Error("openSession should be used")
        },
        openSession: async () =>
          makeStubHarnessSession({
            harnessId: "devin",
            sessionId: "devin-mint-ses-1",
            provenance: {
              path: fakeIdentity.realpath,
              version: "3000.16.16",
              identity: fakeIdentity,
            },
          }),
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver1.close())

      const stamp = simulatedNativeIds(devinProfile.provider)
      const sessionID = "ses_mint_stamp"
      const parts = await collect(
        (
          await driver1.doStream(
            stamp.call(
              {
                prompt: [userMsg("stamp account and pin version")],
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(parts)).toBe("")
      const decoded = readSessionBindingDocument(store.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
      expect(decoded.kind).toBe("ok")
      if (decoded.kind === "ok" && decoded.binding.kind === "owned-trajectory") {
        expect(decoded.binding.accountId).toBe("acct_mint_alpha")
        expect(decoded.binding.harnessPolicy?.version).toBe("3000.16.16")
        expect(decoded.binding.harnessPolicy?.acpBinary.sha256).toBe(fakeIdentity.sha256)
      }
      await driver1.close()

      // Ambiguous binding recovery after switching activeAccountId still threads bound.accountId ("acct_mint_alpha").
      await addOrActivateAccount(store, "devin", {
        accountId: "acct_mint_beta",
        label: "Beta",
        recordedAt: "2026-12-06T00:01:00.000Z",
        oauthBinaryKind: "api-key",
        ownership: { kind: "steward-local" },
      })
      if (decoded.kind === "ok") {
        store.map.set(`${ROOT_BINDING_PREFIX}${sessionID}`, {
          ...decoded.binding,
          phase: "sent",
          foreignAck: null,
        })
      }
      const reconcileAccounts: Array<string | undefined> = []
      const driver2 = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: dir,
        storage: store,
        spawnEngine: async () => {
          throw new Error("openSession should be used")
        },
        openSession: async (input) => {
          reconcileAccounts.push(input.accountId)
          return makeStubHarnessSession({
            harnessId: "devin",
            sessionId: "devin-mint-ses-1",
            provenance: {
              path: fakeIdentity.realpath,
              version: "3000.16.16",
              identity: fakeIdentity,
            },
          })
        },
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver2.close())
      await collect(
        (
          await driver2.doStream(
            stamp.call(
              {
                prompt: [userMsg("stamp account and pin version")],
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(reconcileAccounts).toEqual(["acct_mint_alpha"])
    })
  })

  describe("5. Artifact Upgrade & Downgrade (src/core/artifact-upgrade.ts, src/harness-antigravity.ts)", () => {
    test("evaluateGovernedArtifactUpgrade runs sameDepsDigest unconditionally, refuses version-downgrade, and returns previousVersion on same-path-upgrade", () => {
      const binPath = "/opt/bin/agy"
      const depA = { path: "/opt/bin/helper", realpath: "/opt/bin/helper", sha256: "d".repeat(64) }
      const depB = { path: "/opt/bin/helper", realpath: "/opt/bin/helper", sha256: "e".repeat(64) }

      // Unconditional sameDepsDigest check fires even when main binary sha256 is unchanged.
      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { realpath: binPath, sha256: "a".repeat(64), version: "1.5.22", dependencies: [depA] },
          serving: { realpath: binPath, sha256: "a".repeat(64), version: "1.5.22", dependencies: [depB] },
        }),
      ).toEqual({ kind: "dependency-changed" })

      // Added or removed companion dependency also triggers dependency-changed.
      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { realpath: binPath, sha256: "a".repeat(64), dependencies: [] },
          serving: { realpath: binPath, sha256: "a".repeat(64), dependencies: [depA] },
        }),
      ).toEqual({ kind: "dependency-changed" })

      // Semver downgrade is refused across major/minor/patch regardless of sha256 match.
      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { realpath: binPath, sha256: "a".repeat(64), version: "1.5.24" },
          serving: { realpath: binPath, sha256: "b".repeat(64), version: "1.5.22" },
        }),
      ).toEqual({
        kind: "version-downgrade",
        pinnedVersion: "1.5.24",
        servingVersion: "1.5.22",
      })
      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { realpath: binPath, sha256: "a".repeat(64), version: "2.0.0" },
          serving: { realpath: binPath, sha256: "a".repeat(64), version: "1.9.9" },
        }),
      ).toEqual({
        kind: "version-downgrade",
        pinnedVersion: "2.0.0",
        servingVersion: "1.9.9",
      })

      // Same-path upgrade returns previousSha256 + previousVersion when pinned.version is recorded.
      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { realpath: binPath, sha256: "a".repeat(64), version: "1.5.22", dependencies: [depA] },
          serving: { realpath: binPath, sha256: "b".repeat(64), version: "1.5.24", dependencies: [depA] },
        }),
      ).toEqual({
        kind: "same-path-upgrade",
        previousSha256: "a".repeat(64),
        previousVersion: "1.5.22",
      })

      // Unchanged binary + matching deps + non-downgrade version returns unchanged.
      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { realpath: binPath, sha256: "a".repeat(64), version: "1.5.24", dependencies: [depA] },
          serving: { realpath: binPath, sha256: "a".repeat(64), version: "1.5.24", dependencies: [depA] },
        }),
      ).toEqual({ kind: "unchanged" })

      // Symlink / realpath swap is refused before digest or version checks.
      expect(
        evaluateGovernedArtifactUpgrade({
          pinned: { realpath: binPath, sha256: "a".repeat(64), version: "1.5.22" },
          resolvedPathRealpath: "/tmp/evil/agy",
          serving: { realpath: binPath, sha256: "b".repeat(64), version: "1.5.24" },
        }),
      ).toEqual({
        kind: "path-swap",
        expectedRealpath: binPath,
        actualRealpath: "/tmp/evil/agy",
      })
    })

    test("ADR-025: Linux managedInstallFor stays held while unsealed managed-root binaries fail closed and external AGY_ACP_BIN resolves cleanly", () => {
      const dir = scratchDir("adr15-linux-152-")
      const xdgData = join(dir, "xdg-data")
      const linuxEnv: NodeJS.ProcessEnv = {
        HOME: dir,
        XDG_DATA_HOME: xdgData,
        PATH: dir,
      }

      for (const arch of ["x64", "arm64"] as const) {
        const managedForLinux = antigravityProfile.launch.managedInstallFor?.(
          linuxEnv,
          antigravityProfile.launch.managedInstall,
          { platform: "linux", arch, homedir: dir },
        )
        expect(managedForLinux).toBeUndefined()
      }

      // Under ADR-025 managedRootFor containment, an unsealed binary inside antigravityManagedRoot fails closed on Linux too.
      const linuxManagedDir = antigravityManagedRoot(linuxEnv, "linux", dir, "x64")
      mkdirSync(linuxManagedDir, { recursive: true })
      const unsealedManagedLinuxPar = join(linuxManagedDir, "agy_acp_server.par")
      writeFileSync(unsealedManagedLinuxPar, "#!/bin/sh\necho linux-unsealed\n")
      chmodSync(unsealedManagedLinuxPar, 0o755)

      const linuxTarget = { platform: "linux", arch: "x64", homedir: dir } as const
      expect(
        verifyManagedLaunchTarget(
          antigravityProfile.launch,
          unsealedManagedLinuxPar,
          { ...linuxEnv, AGY_ACP_BIN: unsealedManagedLinuxPar },
          linuxTarget,
        ),
      ).toMatchObject({
        kind: "failed",
        member: ".hmoc-extract-seal.v1.json",
        detail: expect.stringMatching(/extract-and-seal receipt/i),
      })

      // Operator-supplied binary outside Steward's managed root resolves cleanly via AGY_ACP_BIN.
      const externalDir = join(dir, "operator-bin")
      mkdirSync(externalDir, { recursive: true })
      const externalLinuxPar = join(externalDir, "agy_acp_server.par")
      writeFileSync(externalLinuxPar, "#!/bin/sh\necho linux-1.5.2\n")
      chmodSync(externalLinuxPar, 0o755)

      const envWithOverride: NodeJS.ProcessEnv = { ...linuxEnv, AGY_ACP_BIN: externalLinuxPar }
      expect(verifyManagedLaunchTarget(antigravityProfile.launch, externalLinuxPar, envWithOverride, linuxTarget)).toEqual({
        kind: "not-managed",
      })

      const resolvedLinux = resolveLaunch(antigravityProfile.launch, {}, dir, envWithOverride, linuxTarget)
      expect(resolvedLinux.outcome.kind).toBe("resolved")
      if (resolvedLinux.outcome.kind === "resolved") {
        expect(resolvedLinux.outcome.executable).toBe(realpathSync(externalLinuxPar))
        expect(resolvedLinux.outcome.acpBinarySource).toBe("env")
      }

      // Positive control: Darwin 1.4.3 carries measured member pins, so tampered bytes in Darwin's managed root STILL refuse.
      const darwinManagedDir = antigravityManagedRoot(linuxEnv, "darwin", dir, "arm64")
      mkdirSync(darwinManagedDir, { recursive: true })
      const darwinPar = join(darwinManagedDir, "agy_acp_server.par")
      writeFileSync(darwinPar, "#!/bin/sh\necho tampered\n")
      chmodSync(darwinPar, 0o755)
      const darwinTarget = { platform: "darwin", arch: "arm64", homedir: dir } as const
      const darwinCheck = verifyManagedLaunchTarget(
        antigravityProfile.launch,
        darwinPar,
        { ...linuxEnv, AGY_ACP_BIN: darwinPar },
        darwinTarget,
      )
      expect(darwinCheck.kind).toBe("failed")
    })
  })

  describe("6. Live Missing-Models Regression (Bugs #1-#5)", () => {
    const withEnvOverrides = async <T>(
      overrides: Readonly<Record<string, string | undefined>>,
      fn: () => Promise<T>,
    ): Promise<T> => {
      const saved = new Map<string, string | undefined>()
      for (const [k, v] of Object.entries(overrides)) {
        saved.set(k, process.env[k])
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      try {
        return await fn()
      } finally {
        for (const [k, v] of saved.entries()) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      }
    }

    const waitUntil = async (check: () => boolean, timeoutMs = 4_000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (check()) return true
        await Bun.sleep(20)
      }
      return check()
    }

    const proxyStorageOver = (backing: Map<string, unknown>): HostStorage => ({
      map: backing,
      get: async (key) => backing.get(key),
      set: async (key, value) => {
        backing.set(key, value)
      },
      remove: async (key) => {
        backing.delete(key)
      },
      scan: async (options) => {
        const keys = [...backing.keys()].filter((key) => key.startsWith(options.prefix)).sort()
        const start = options.after === undefined ? 0 : keys.indexOf(options.after) + 1
        const window = keys.slice(start, options.limit === undefined ? undefined : start + options.limit)
        const entries = window.map((key) => ({ key, value: backing.get(key) }))
        const more = start + window.length < keys.length
        return more ? { entries, next: window.at(-1) } : { entries }
      },
    })

    const writeFakeAgyDiscoveryBin = (
      dir: string,
      opts: { readonly spawnLog?: string; readonly delayMs?: number; readonly models?: readonly string[] } = {},
    ): string => {
      const models = opts.models ?? ["gemini-4-argon", "gemini-4-carbon"]
      const delayMs = opts.delayMs ?? 0
      const logLine = opts.spawnLog === undefined
        ? ""
        : `fs.appendFileSync(${JSON.stringify(opts.spawnLog)}, 'spawn\\n');`
      const peer = writeJsonRpcPeerScript(
        dir,
        "fake-agy-discovery-peer.mjs",
        `const fs = await import('node:fs');
        const models = ${JSON.stringify(models)};
        const delayMs = ${String(delayMs)};
        const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
            return;
          }
          if (msg.method === 'session/new') {
            ${logLine}
            if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'agy-disc-ses-1',
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    type: 'select',
                    currentValue: models[0],
                    options: models.map((value) => ({ value, name: value })),
                  },
                ],
              },
            });
            return;
          }
          if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        };`,
      )
      const binPath = join(dir, "agy")
      writeFileSync(binPath, `#!${process.execPath}\nawait import(${JSON.stringify(peer)})\n`, { mode: 0o755 })
      return binPath
    }

    test("Bug #1: account-less signed-in auth-state + 6 cached models + 0 /connect credentials preserves state, authEpoch, and all 6 models", async () => {
      const dir = scratchDir("adr15-bug1-preserve-")
      const storage = hostStorage()
      const agyBin = writeFakeAgyDiscoveryBin(dir)
      const resolvedProv = resolveAcpBinary(antigravityProfile.launch, { optionBin: agyBin }, dir, { PATH: "" })
      const realBin = resolvedProv.path ?? realpathSync(agyBin)
      const acpBinaryStamp = {
        path: realBin,
        version: resolvedProv.version,
        ...(resolvedProv.identity === undefined ? {} : { identity: resolvedProv.identity }),
      }
      const cachedModels = [
        "gemini-4-argon",
        "gemini-4-carbon",
        "gemini-4-neon",
        "gemini-3.8-flash",
        "claude-sonnet-5.5",
        "claude-opus-5.5",
      ] as const
      const observedAt = "2026-12-06T00:00:00.000Z"

      storage.map.set("auth-state/antigravity", {
        v: 1,
        harness: "antigravity",
        state: "signed-in",
        recordedAt: observedAt,
        authEpoch: 7,
      })
      storage.map.set(catalogEvidenceKey("antigravity"), {
        v: 1,
        harness: "antigravity",
        acpBinary: acpBinaryStamp,
        authEpoch: 7,
        accountId: "default",
        cwd: dir,
        observedAt,
        models: [...cachedModels],
        currentModel: cachedModels[0],
        modes: [],
        thinking: [],
        updates: [
          {
            source: "session/new",
            observedAt,
            foreignSessionID: "agy-cached-1",
            harness: "antigravity",
            acpBinary: acpBinaryStamp,
            authEpoch: 7,
            accountId: "default",
            cwd: dir,
            model: { choices: [...cachedModels], current: cachedModels[0] },
          },
        ],
      })

      const osEnv = resolveCrossOsEnv({ homedir: dir, env: { PATH: process.env.PATH ?? "" } })
      const settingsStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
        knownHarnessIds: ["antigravity"],
      })
      const oauth = createOAuthIntegrationController({
        profiles: [antigravityProfile],
        storage,
        settingsStore,
        cwd: dir,
        accountsRoot: join(dir, "accounts"),
        osEnv,
        resolveBinary: () => realBin,
        onAuthChanged: async () => {},
      })
      cleanups.push(() => oauth.dispose())

      const mock = createMockIntegrationHarness()
      const reconciledCalls: Array<{ readonly harnessId: string; readonly epoch: number; readonly changed: boolean }> = []
      const bridge = await createNativeIntegrationBridge({
        profiles: [antigravityProfile],
        integration: mock.integration,
        credential: mock.credential,
        storage,
        settingsStore,
        oauth,
        resolveBinary: () => realBin,
        onReconciled: async (harnessId, epoch, changed) => {
          reconciledCalls.push({ harnessId, epoch, changed })
        },
        osEnv,
      })
      cleanups.push(() => bridge.dispose())

      await bridge.reconcileAll()
      expect(reconciledCalls.filter((entry) => entry.changed)).toEqual([])
      const docAfterBridge = await readAuthState(storage, "antigravity")
      expect(docAfterBridge?.state).toBe("signed-in")
      expect(docAfterBridge?.authEpoch).toBe(7)

      const missingBin = join(dir, "missing-bin")
      const host = pluginHostDouble({
        storage,
        directory: dir,
        options: {
          harnesses: {
            antigravity: { bin: agyBin },
            devin: { bin: missingBin },
            "claude-acp": { bin: missingBin },
            cursor: { bin: missingBin },
            "github-copilot": { bin: missingBin },
          },
        },
      })
      Reflect.set(host.context, "integration", mock.integration)
      Reflect.set(host.context, "credential", mock.credential)

      await withEnvOverrides(
        {
          HMOC_STEWARD_STARTUP_DISCOVERY: "0",
          AGY_ACP_BIN: undefined,
          DEVIN_BIN: undefined,
          CLAUDE_ACP_BIN: undefined,
          CURSOR_AGENT_BIN: undefined,
          COPILOT_ACP_BIN: undefined,
        },
        async () => {
          const dispose = await setupDelegation(host.context)
          cleanups.push(dispose)

          const docAfterSetup = await readAuthState(storage, "antigravity")
          expect(docAfterSetup?.state).toBe("signed-in")
          expect(docAfterSetup?.authEpoch).toBe(7)

          const publishedIds = [...(hostDoubleProviderRows(host.context).get("antigravity")?.models.keys() ?? [])]
          for (const modelId of cachedModels) {
            expect(publishedIds).toContain(modelId)
          }
        },
      )
    })

    test("Bug #2 + #3: credential.updated from signed-out with auto-updated acpBinary refreshes acpBinary, runs discovery, and publishes models", async () => {
      const dir = scratchDir("adr15-bug2-bug3-")
      const storage = hostStorage()
      const agyBin = writeFakeAgyDiscoveryBin(dir, { models: ["gemini-4-argon", "gemini-4-carbon"] })
      const missingBin = join(dir, "missing-bin")

      storage.map.set("auth-state/antigravity", {
        v: 1,
        harness: "antigravity",
        state: "signed-out",
        recordedAt: "2026-12-06T00:00:00.000Z",
        authEpoch: 3,
      })

      const mock = createMockIntegrationHarness()
      const host = pluginHostDouble({
        storage,
        directory: dir,
        options: {
          harnesses: {
            antigravity: { bin: agyBin },
            devin: { bin: missingBin },
            "claude-acp": { bin: missingBin },
            cursor: { bin: missingBin },
            "github-copilot": { bin: missingBin },
          },
        },
      })
      Reflect.set(host.context, "integration", mock.integration)
      Reflect.set(host.context, "credential", mock.credential)

      await withEnvOverrides(
        {
          HMOC_STEWARD_STARTUP_DISCOVERY: undefined,
          AGY_ACP_BIN: undefined,
          DEVIN_BIN: undefined,
          CLAUDE_ACP_BIN: undefined,
          CURSOR_AGENT_BIN: undefined,
          COPILOT_ACP_BIN: undefined,
        },
        async () => {
          const dispose = await setupDelegation(host.context)
          cleanups.push(dispose)

          // Initially signed-out -> only sentinel [nd-delegate] is published.
          expect([...(hostDoubleProviderRows(host.context).get("antigravity")?.models.keys() ?? [])]).toEqual([
            "nd-delegate",
          ])

          // Simulate vendor CLI auto-updating on disk (sha256 changes while server stays resident).
          const beforeSha = readArtifactIdentity(realpathSync(agyBin)).sha256
          writeFileSync(agyBin, `${readFileSync(agyBin, "utf8")}// upgraded-v2\n`, { mode: 0o755 })
          const afterSha = readArtifactIdentity(realpathSync(agyBin)).sha256
          expect(afterSha).not.toBe(beforeSha)

          // Connect an external credential via OpenCode /connect and emit credential.updated.
          const credId = makeCredentialID("cred_agy_live_1")
          mock.connectionsByProvider.set("antigravity", [
            { type: "credential", id: credId, label: "Agy CLI", method: "external" },
          ])
          mock.activeByProvider.set("antigravity", credId)
          mock.resolvedByCredId.set(credId, { type: "external", methodID: makeExternalMethodID("cli-session") })
          host.emitEvent({
            type: "credential.updated",
            data: { integrationID: "antigravity", credentialID: credId },
          })

          const published = await waitUntil(() => {
            const models = hostDoubleProviderRows(host.context).get("antigravity")?.models
            return models !== undefined && models.has("gemini-4-argon") && models.has("gemini-4-carbon")
          })
          expect(published).toBe(true)

          const doc = await readAuthState(storage, "antigravity")
          expect(doc?.state).toBe("signed-in")
          expect(doc?.authEpoch).toBe(4)

          const evidence = parseCatalogEvidence(storage.map.get(catalogEvidenceKey("antigravity")))
          expect(evidence?.authEpoch).toBe(4)
          expect(evidence?.acpBinary?.identity?.sha256).toBe(afterSha)
        },
      )
    })

    test("Bug #4: two concurrent workspaces sharing global KV receiving credential.updated bump authEpoch once, spawn at most once, and both publish models", async () => {
      const dir = scratchDir("adr15-bug4-multiws-")
      const wsDir1 = join(dir, "ws-1")
      const wsDir2 = join(dir, "ws-2")
      mkdirSync(wsDir1, { recursive: true })
      mkdirSync(wsDir2, { recursive: true })

      const spawnLog = join(dir, "spawns.log")
      const agyBin = writeFakeAgyDiscoveryBin(dir, {
        spawnLog,
        delayMs: 80,
        models: ["gemini-4-argon", "gemini-4-carbon"],
      })
      const missingBin = join(dir, "missing-bin")

      const sharedMap = new Map<string, unknown>()
      sharedMap.set("auth-state/antigravity", {
        v: 1,
        harness: "antigravity",
        state: "signed-out",
        recordedAt: "2026-12-06T00:00:00.000Z",
        authEpoch: 5,
      })
      const storage1 = proxyStorageOver(sharedMap)
      const storage2 = proxyStorageOver(sharedMap)

      const mock = createMockIntegrationHarness()
      const sharedOptions = {
        harnesses: {
          antigravity: { bin: agyBin },
          devin: { bin: missingBin },
          "claude-acp": { bin: missingBin },
          cursor: { bin: missingBin },
          "github-copilot": { bin: missingBin },
        },
      }
      const host1 = pluginHostDouble({ storage: storage1, directory: wsDir1, options: sharedOptions })
      const host2 = pluginHostDouble({ storage: storage2, directory: wsDir2, options: sharedOptions })
      Reflect.set(host1.context, "integration", mock.integration)
      Reflect.set(host1.context, "credential", mock.credential)
      Reflect.set(host2.context, "integration", mock.integration)
      Reflect.set(host2.context, "credential", mock.credential)

      await withEnvOverrides(
        {
          HMOC_STEWARD_STARTUP_DISCOVERY: undefined,
          AGY_ACP_BIN: undefined,
          DEVIN_BIN: undefined,
          CLAUDE_ACP_BIN: undefined,
          CURSOR_AGENT_BIN: undefined,
          COPILOT_ACP_BIN: undefined,
        },
        async () => {
          const dispose1 = await setupDelegation(host1.context)
          cleanups.push(dispose1)
          const dispose2 = await setupDelegation(host2.context)
          cleanups.push(dispose2)

          const credId = makeCredentialID("cred_agy_shared_1")
          mock.connectionsByProvider.set("antigravity", [
            { type: "credential", id: credId, label: "Shared Agy", method: "external" },
          ])
          mock.activeByProvider.set("antigravity", credId)
          mock.resolvedByCredId.set(credId, { type: "external", methodID: makeExternalMethodID("cli-session") })

          // Emit the exact same credential.updated event to both workspaces concurrently.
          host1.emitEvent({ type: "credential.updated", data: { integrationID: "antigravity", credentialID: credId } })
          host2.emitEvent({ type: "credential.updated", data: { integrationID: "antigravity", credentialID: credId } })

          const bothPublished = await waitUntil(() => {
            const m1 = hostDoubleProviderRows(host1.context).get("antigravity")?.models
            const m2 = hostDoubleProviderRows(host2.context).get("antigravity")?.models
            return (
              m1 !== undefined &&
              m1.has("gemini-4-argon") &&
              m1.has("gemini-4-carbon") &&
              m2 !== undefined &&
              m2.has("gemini-4-argon") &&
              m2.has("gemini-4-carbon")
            )
          })
          expect(bothPublished).toBe(true)

          // Wait briefly to ensure no trailing duplicate write or second spawn lands.
          await Bun.sleep(100)

          const doc = await readAuthState(storage1, "antigravity")
          expect(doc?.state).toBe("signed-in")
          expect(doc?.authEpoch).toBe(6)

          const spawns = existsSync(spawnLog)
            ? readFileSync(spawnLog, "utf8").trim().split("\n").filter((line) => line.length > 0)
            : []
          expect(spawns).toHaveLength(1)
        },
      )
    })

    test("Bug #5 / WF-NPT-08: unisolated and isolated /connect external accounts scrub ambient API keys while api-key accounts inject canonical WINDSURF_API_KEY", async () => {
      const dir = scratchDir("adr15-bug5-ext-env-")
      const peer = writeJsonRpcPeerScript(
        dir,
        "bug5-env-echo-peer.mjs",
        `const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
            return;
          }
          if (msg.method === 'session/new') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'bug5-ses-' + Math.random().toString(36).slice(2, 8),
                modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits' }] },
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    type: 'select',
                    currentValue: 'swe-2-high',
                    options: [{ value: 'swe-2-high', name: 'SWE-2' }],
                  },
                ],
              },
            });
            return;
          }
          if (msg.method === 'session/prompt') {
            const val = process.env.WINDSURF_API_KEY ?? 'ABSENT';
            const legacy = process.env.DEVIN_API_KEY ?? 'ABSENT';
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WINDSURF_API_KEY=' + val + ';DEVIN_API_KEY=' + legacy } },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        };`,
      )
      const fakeDevinBin = join(dir, "devin")
      writeFileSync(fakeDevinBin, `#!${process.execPath}\nawait import(${JSON.stringify(peer)})\n`, { mode: 0o755 })
      const missingBin = join(dir, "missing-bin")

      const storage = hostStorage()
      const mock = createMockIntegrationHarness()
      const credExtUnisolated = makeCredentialID("cred_devin_ext_uniso")
      const credExtIsolated = makeCredentialID("cred_devin_ext_iso")
      const credApiKey = makeCredentialID("cred_devin_key_1")
      mock.connectionsByProvider.set("devin", [
        { type: "credential", id: credExtUnisolated, label: "CLI Ambient", method: "external" },
        { type: "credential", id: credExtIsolated, label: "CLI Isolated", method: "external" },
        { type: "credential", id: credApiKey, label: "API Key", method: "key" },
      ])
      mock.activeByProvider.set("devin", credExtUnisolated)
      mock.resolvedByCredId.set(credExtUnisolated, { type: "external", methodID: makeExternalMethodID("cli-session") })
      mock.resolvedByCredId.set(credExtIsolated, {
        type: "external",
        methodID: makeExternalMethodID("cli-session"),
        metadata: { isolatedProfile: true },
      })
      mock.resolvedByCredId.set(credApiKey, { type: "key", key: "acct-key-1" })

      const host = pluginHostDouble({
        storage,
        directory: dir,
        agentGet: async () => ({
          data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] },
        }),
        options: {
          harnesses: {
            devin: { bin: fakeDevinBin },
            antigravity: { bin: missingBin },
            "claude-acp": { bin: missingBin },
            cursor: { bin: missingBin },
            "github-copilot": { bin: missingBin },
          },
        },
      })
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        location: { directory: dir },
        model: { providerID: "devin", id: "swe-2-high" },
      }))
      Reflect.set(host.context, "integration", mock.integration)
      Reflect.set(host.context, "credential", mock.credential)

      const runDevinTurn = async (sessionID: string): Promise<string> => {
        const driver = host.languages.get("devin")
        expect(driver).toBeDefined()
        const stamp = simulatedNativeIds("devin")
        const res = await driver!.doStream(
          stamp.call(
            {
              prompt: [userMsg("echo env")],
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
              },
            },
            { role: { agent: "build", system: "" } },
          ),
        )
        const parts = await collect(res.stream)
        expect(partErrorText(parts)).toBe("")
        return parts
          .flatMap((part) => (part.type === "text-delta" ? [part.delta] : []))
          .join("")
      }

      await withEnvOverrides(
        {
          HMOC_STEWARD_STARTUP_DISCOVERY: "0",
          WINDSURF_API_KEY: testToken("ambient", "-val"),
          DEVIN_API_KEY: testToken("ambient", "-legacy"),
          DEVIN_BIN: undefined,
          AGY_ACP_BIN: undefined,
          CLAUDE_ACP_BIN: undefined,
          CURSOR_AGENT_BIN: undefined,
          COPILOT_ACP_BIN: undefined,
        },
        async () => {
          const dispose = await setupDelegation(host.context)
          cleanups.push(dispose)

          // 1. Active unisolated external (cli-session) account scrubs ambient WINDSURF_API_KEY and DEVIN_API_KEY (subscription-first).
          expect(await runDevinTurn("ses_bug5_ext_uniso")).toContain("WINDSURF_API_KEY=ABSENT;DEVIN_API_KEY=ABSENT")

          // 2. Switching to isolated external account (isolatedProfile: true) MUST strip both ambient keys.
          mock.activeByProvider.set("devin", credExtIsolated)
          host.emitEvent({
            type: "credential.switched",
            data: { integrationID: "devin", credentialID: credExtIsolated },
          })
          const switchedToIso = await waitUntil(() => {
            const raw = storage.map.get("auth-state/devin")
            return isRecord(raw) && raw["activeAccountId"] === `acct_oc_${credExtIsolated}`
          })
          expect(switchedToIso).toBe(true)
          await Bun.sleep(30)
          expect(await runDevinTurn("ses_bug5_ext_iso")).toContain("WINDSURF_API_KEY=ABSENT;DEVIN_API_KEY=ABSENT")

          // 3. Switching to API-key account MUST strip ambient keys and inject canonical WINDSURF_API_KEY=acct-key-1.
          mock.activeByProvider.set("devin", credApiKey)
          host.emitEvent({
            type: "credential.switched",
            data: { integrationID: "devin", credentialID: credApiKey },
          })
          const switchedToKey = await waitUntil(() => {
            const raw = storage.map.get("auth-state/devin")
            return isRecord(raw) && raw["activeAccountId"] === `acct_oc_${credApiKey}`
          })
          expect(switchedToKey).toBe(true)
          await Bun.sleep(30)
          expect(await runDevinTurn("ses_bug5_api_key")).toContain("WINDSURF_API_KEY=acct-key-1;DEVIN_API_KEY=ABSENT")
        },
      )
    })

    test("Removing last external credential preserves signed-in (account-less) while removing last key transitions to signed-out; metadata change keeps externalEpochAdvanced", async () => {
      const dir = scratchDir("adr15-remove-last-cred-")
      const storage = hostStorage()
      const osEnv = resolveCrossOsEnv({ homedir: dir, env: { PATH: process.env.PATH ?? "" } })
      const settingsStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
        knownHarnessIds: ["antigravity", "devin"],
      })
      const accountsRoot = join(dir, "accounts")
      const mock = createMockIntegrationHarness()
      const knownEpochs: Record<string, number> = { antigravity: 0, devin: 0 }
      const reconciledEvents: Array<{ readonly harnessId: string; readonly epoch: number; readonly changed: boolean }> = []

      const oauth = createOAuthIntegrationController({
        profiles: [antigravityProfile, devinProfile],
        storage,
        settingsStore,
        cwd: dir,
        accountsRoot,
        osEnv,
        resolveBinary: (id) => (id === "antigravity" ? "/opt/bin/agy" : "/opt/bin/devin"),
        onAuthChanged: async () => {},
      })
      cleanups.push(() => oauth.dispose())

      const bridge = await createNativeIntegrationBridge({
        profiles: [antigravityProfile, devinProfile],
        integration: mock.integration,
        credential: mock.credential,
        storage,
        settingsStore,
        oauth,
        resolveBinary: (id) => (id === "antigravity" ? "/opt/bin/agy" : "/opt/bin/devin"),
        knownAuthEpoch: (id) => knownEpochs[id] ?? 0,
        onReconciled: async (harnessId, epoch, changed) => {
          reconciledEvents.push({ harnessId, epoch, changed })
          if (changed) knownEpochs[harnessId] = epoch
        },
        osEnv,
      })
      cleanups.push(() => bridge.dispose())

      // Part A: New external (cli-session) starts pending-login (ADR-18C A-2); once verified, removing the last external credential preserves signed-in (account-less).
      const extCredId = makeCredentialID("cred_agy_ext_only")
      mock.connectionsByProvider.set("antigravity", [
        { type: "credential", id: extCredId, label: "Agy CLI", method: "external" },
      ])
      mock.activeByProvider.set("antigravity", extCredId)
      mock.resolvedByCredId.set(extCredId, { type: "external", methodID: makeExternalMethodID("cli-session") })
      await bridge.reconcileHarness("antigravity")
      const agyPending = await readAuthState(storage, "antigravity")
      expect(agyPending?.state).toBe("signed-out")
      expect(agyPending?.accounts).toHaveLength(1)
      expect(agyPending?.accounts?.[0]?.oauthBinaryKind).toBe("external")
      expect(agyPending?.accounts?.[0]?.authStatus).toBe("pending-login")

      await setAccountAuthStatus(storage, "antigravity", agyPending!.accounts![0]!.accountId, "verified", { bumpEpoch: false })
      const agyConnected = await readAuthState(storage, "antigravity")
      expect(agyConnected?.state).toBe("signed-in")

      mock.connectionsByProvider.set("antigravity", [])
      mock.resolvedByCredId.delete(extCredId)
      await bridge.handleEvent({
        type: "credential.removed",
        data: { integrationID: "antigravity", credentialID: extCredId },
      })
      const agyAfterRemove = await readAuthState(storage, "antigravity")
      expect(agyAfterRemove?.state).toBe("signed-in")
      expect(agyAfterRemove?.accounts ?? []).toHaveLength(0)
      expect(agyAfterRemove?.activeAccountId).toBeUndefined()
      expect(agyAfterRemove!.authEpoch).toBeGreaterThan(agyConnected!.authEpoch)

      // Part B: Removing the last key credential transitions to signed-out and clears stored key.
      const keyCredId = makeCredentialID("cred_devin_key_only")
      mock.connectionsByProvider.set("devin", [
        { type: "credential", id: keyCredId, label: "Devin Key", method: "key" },
      ])
      mock.activeByProvider.set("devin", keyCredId)
      mock.resolvedByCredId.set(keyCredId, { type: "key", key: "dev-k1" })
      await bridge.reconcileHarness("devin")
      const devinConnected = await readAuthState(storage, "devin")
      expect(devinConnected?.state).toBe("signed-in")
      expect(devinConnected?.accounts).toHaveLength(1)
      const devinAcctId = devinConnected!.accounts![0]!.accountId
      expect(await settingsStore.getAccountSecret("devin", devinAcctId, "WINDSURF_API_KEY")).toBeUndefined()
      expect(bridge.resolvedAccountEnv("devin", devinAcctId)).toEqual({ WINDSURF_API_KEY: "dev-k1" })

      // Part C: Metadata-only label change while external authEpoch advanced still signals authChanged=true.
      knownEpochs["devin"] = devinConnected!.authEpoch - 1
      mock.connectionsByProvider.set("devin", [
        { type: "credential", id: keyCredId, label: "Devin Key Renamed", method: "key" },
      ])
      const beforeMetaEvents = reconciledEvents.length
      await bridge.reconcileHarness("devin")
      const metaEvent = reconciledEvents.slice(beforeMetaEvents).find((entry) => entry.harnessId === "devin")
      expect(metaEvent).toEqual({ harnessId: "devin", epoch: devinConnected!.authEpoch, changed: true })

      mock.connectionsByProvider.set("devin", [])
      mock.resolvedByCredId.delete(keyCredId)
      await bridge.handleEvent({
        type: "credential.removed",
        data: { integrationID: "devin", credentialID: keyCredId },
      })
      const devinAfterRemove = await readAuthState(storage, "devin")
      expect(devinAfterRemove?.state).toBe("signed-out")
      expect(devinAfterRemove?.accounts ?? []).toHaveLength(0)
      expect(devinAfterRemove?.activeAccountId).toBeUndefined()
      expect(devinAfterRemove!.authEpoch).toBeGreaterThan(devinConnected!.authEpoch)
      expect(await settingsStore.getAccountSecret("devin", devinAcctId, "WINDSURF_API_KEY")).toBeUndefined()
    })

    test("Shared provider-catalog discovery: WS1 dispose does not abort WS2 or persist failed receipt, and WS2 dispose detaches immediately without hanging", async () => {
      const dir = scratchDir("adr15-shared-dispose-")
      const wsDir1 = join(dir, "ws-1")
      const wsDir2 = join(dir, "ws-2")
      const wsDir3 = join(dir, "ws-3")
      const wsDir4 = join(dir, "ws-4")
      mkdirSync(wsDir1, { recursive: true })
      mkdirSync(wsDir2, { recursive: true })
      mkdirSync(wsDir3, { recursive: true })
      mkdirSync(wsDir4, { recursive: true })
      const missingBin = join(dir, "missing-bin")

      // Part A: WS1 disposes while shared probe is in flight -> WS2 still publishes models & zero failed receipt persisted.
      const binDirA = join(dir, "bin-a")
      mkdirSync(binDirA, { recursive: true })
      const spawnLogA = join(dir, "spawns-a.log")
      const agyBinA = writeFakeAgyDiscoveryBin(binDirA, {
        spawnLog: spawnLogA,
        delayMs: 300,
        models: ["gemini-4-argon", "gemini-4-carbon"],
      })
      const sharedMapA = new Map<string, unknown>()
      sharedMapA.set("auth-state/antigravity", {
        v: 1,
        harness: "antigravity",
        state: "signed-out",
        recordedAt: "2026-12-06T00:00:00.000Z",
        authEpoch: 2,
      })
      const mockA = createMockIntegrationHarness()
      const optsA = {
        harnesses: {
          antigravity: { bin: agyBinA },
          devin: { bin: missingBin },
          "claude-acp": { bin: missingBin },
          cursor: { bin: missingBin },
          "github-copilot": { bin: missingBin },
        },
      }
      const host1 = pluginHostDouble({ storage: proxyStorageOver(sharedMapA), directory: wsDir1, options: optsA })
      const host2 = pluginHostDouble({ storage: proxyStorageOver(sharedMapA), directory: wsDir2, options: optsA })
      Reflect.set(host1.context, "integration", mockA.integration)
      Reflect.set(host1.context, "credential", mockA.credential)
      Reflect.set(host2.context, "integration", mockA.integration)
      Reflect.set(host2.context, "credential", mockA.credential)

      // Part B: WS4 (joiner) disposes while WS3's slow probe is still running -> WS4 detaches immediately;
      // then WS3 (sole remaining caller) also disposes -> zero failed 5-min suppression receipt written to KV.
      const binDirB = join(dir, "bin-b")
      mkdirSync(binDirB, { recursive: true })
      const spawnLogB = join(dir, "spawns-b.log")
      const agyBinB = writeFakeAgyDiscoveryBin(binDirB, {
        spawnLog: spawnLogB,
        delayMs: 1_800,
        models: ["gemini-4-neon"],
      })
      const sharedMapB = new Map<string, unknown>()
      sharedMapB.set("auth-state/antigravity", {
        v: 1,
        harness: "antigravity",
        state: "signed-out",
        recordedAt: "2026-12-06T00:00:00.000Z",
        authEpoch: 10,
      })
      const mockB = createMockIntegrationHarness()
      const optsB = {
        harnesses: {
          antigravity: { bin: agyBinB },
          devin: { bin: missingBin },
          "claude-acp": { bin: missingBin },
          cursor: { bin: missingBin },
          "github-copilot": { bin: missingBin },
        },
      }
      const host3 = pluginHostDouble({ storage: proxyStorageOver(sharedMapB), directory: wsDir3, options: optsB })
      const host4 = pluginHostDouble({ storage: proxyStorageOver(sharedMapB), directory: wsDir4, options: optsB })
      Reflect.set(host3.context, "integration", mockB.integration)
      Reflect.set(host3.context, "credential", mockB.credential)
      Reflect.set(host4.context, "integration", mockB.integration)
      Reflect.set(host4.context, "credential", mockB.credential)

      await withEnvOverrides(
        {
          HMOC_STEWARD_STARTUP_DISCOVERY: undefined,
          AGY_ACP_BIN: undefined,
          DEVIN_BIN: undefined,
          CLAUDE_ACP_BIN: undefined,
          CURSOR_AGENT_BIN: undefined,
          COPILOT_ACP_BIN: undefined,
        },
        async () => {
          const dispose1 = await setupDelegation(host1.context)
          let disposed1 = false
          cleanups.push(async () => { if (!disposed1) await dispose1() })
          const dispose2 = await setupDelegation(host2.context)
          cleanups.push(dispose2)

          const credA = makeCredentialID("cred_shared_disp_a")
          mockA.connectionsByProvider.set("antigravity", [
            { type: "credential", id: credA, label: "Agy Shared A", method: "external" },
          ])
          mockA.activeByProvider.set("antigravity", credA)
          mockA.resolvedByCredId.set(credA, { type: "external", methodID: makeExternalMethodID("cli-session") })

          host1.emitEvent({ type: "credential.updated", data: { integrationID: "antigravity", credentialID: credA } })
          host2.emitEvent({ type: "credential.updated", data: { integrationID: "antigravity", credentialID: credA } })

          expect(await waitUntil(() => existsSync(spawnLogA))).toBe(true)
          await Bun.sleep(40)

          const t1 = Date.now()
          await dispose1()
          disposed1 = true
          expect(Date.now() - t1).toBeLessThan(220)

          const midReceiptA = parseCatalogDiscoveryReceipt(sharedMapA.get(catalogDiscoveryKey("antigravity")))
          expect(midReceiptA?.outcome === "failed" && midReceiptA.authEpoch === 3).toBe(false)

          const ws2Published = await waitUntil(() => {
            const models = hostDoubleProviderRows(host2.context).get("antigravity")?.models
            return models !== undefined && models.has("gemini-4-argon") && models.has("gemini-4-carbon")
          })
          expect(ws2Published).toBe(true)
          expect(parseCatalogDiscoveryReceipt(sharedMapA.get(catalogDiscoveryKey("antigravity")))?.outcome).toBe("observed")
          expect(parseCatalogEvidence(sharedMapA.get(catalogEvidenceKey("antigravity")))?.authEpoch).toBe(3)
          const spawnsA = readFileSync(spawnLogA, "utf8").trim().split("\n").filter((line) => line.length > 0)
          expect(spawnsA).toHaveLength(1)

          // Part B: WS4 detaches immediately while WS3's 1.8s probe is still running; then WS3 aborts cleanly with no failed receipt in KV.
          const dispose3 = await setupDelegation(host3.context)
          let disposed3 = false
          cleanups.push(async () => { if (!disposed3) await dispose3() })
          const dispose4 = await setupDelegation(host4.context)
          let disposed4 = false
          cleanups.push(async () => { if (!disposed4) await dispose4() })

          const credB = makeCredentialID("cred_shared_disp_b")
          mockB.connectionsByProvider.set("antigravity", [
            { type: "credential", id: credB, label: "Agy Shared B", method: "external" },
          ])
          mockB.activeByProvider.set("antigravity", credB)
          mockB.resolvedByCredId.set(credB, { type: "external", methodID: makeExternalMethodID("cli-session") })

          host3.emitEvent({ type: "credential.updated", data: { integrationID: "antigravity", credentialID: credB } })
          host4.emitEvent({ type: "credential.updated", data: { integrationID: "antigravity", credentialID: credB } })

          expect(await waitUntil(() => existsSync(spawnLogB))).toBe(true)
          await Bun.sleep(60)

          const t4 = Date.now()
          await dispose4()
          disposed4 = true
          expect(Date.now() - t4).toBeLessThan(500)

          await dispose3()
          disposed3 = true
          const receiptAfterAllAborted = parseCatalogDiscoveryReceipt(sharedMapB.get(catalogDiscoveryKey("antigravity")))
          expect(receiptAfterAllAborted?.outcome === "failed" && receiptAfterAllAborted.authEpoch === 11).toBe(false)
        },
      )
    })

    test("Slow older-epoch discovery (authEpoch 4) settling after faster newer-epoch discovery (authEpoch 5) does not overwrite epoch-5 KV evidence or receipt", async () => {
      const storage = hostStorage()
      const stamp = { path: "/opt/bin/agy", version: "1.5.24" }
      const epoch4Started = makeDeferred<void>()
      const epoch4Release = makeDeferred<void>()
      const epoch4FailStarted = makeDeferred<void>()
      const epoch4FailRelease = makeDeferred<void>()

      const makeEngine = (sessionId: string, models: readonly string[], gate?: { readonly started: ReturnType<typeof makeDeferred<void>>; readonly release: ReturnType<typeof makeDeferred<void>>; readonly fail?: boolean }): CatalogDiscoveryEngine => ({
        newSession: async () => {
          gate?.started.resolve()
          if (gate !== undefined) await gate.release.promise
          if (gate?.fail === true) throw new Error("slow stale probe failed")
          return {
            sessionId,
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: models[0] ?? "none",
                options: models.map((value) => ({ value, name: value })),
              },
            ],
          }
        },
        closeSessionIfAdvertised: async () => true,
        close: async () => {},
      })

      const slowEpoch4 = runCatalogDiscovery({
        candidates: [{
          harness: "antigravity",
          profile: antigravityProfile,
          acpBinary: stamp,
          authEpoch: 4,
          cwd: "/ws/monotonic",
          prepare: () => ({
            spawn: async () => makeEngine("ses-e4", ["stale-model-e4"], { started: epoch4Started, release: epoch4Release }),
          }),
        }],
        storage,
        scopeKind: "provider-catalog",
      })
      const slowEpoch4Fail = runCatalogDiscovery({
        candidates: [{
          harness: "antigravity",
          profile: antigravityProfile,
          acpBinary: stamp,
          authEpoch: 3,
          cwd: "/ws/monotonic",
          prepare: () => ({
            spawn: async () => makeEngine("ses-e3", [], { started: epoch4FailStarted, release: epoch4FailRelease, fail: true }),
          }),
        }],
        storage,
        scopeKind: "provider-catalog",
      })

      await epoch4Started.promise
      await epoch4FailStarted.promise

      const fastEpoch5 = await runCatalogDiscovery({
        candidates: [{
          harness: "antigravity",
          profile: antigravityProfile,
          acpBinary: stamp,
          authEpoch: 5,
          cwd: "/ws/monotonic",
          prepare: () => ({
            spawn: async () => makeEngine("ses-e5", ["fresh-model-e5"]),
          }),
        }],
        storage,
        scopeKind: "provider-catalog",
      })
      expect(fastEpoch5[0]?.receipt?.outcome).toBe("observed")
      expect(parseCatalogEvidence(storage.map.get(catalogEvidenceKey("antigravity")))?.authEpoch).toBe(5)
      expect(parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey("antigravity")))?.authEpoch).toBe(5)

      // Release both slower older-epoch probes after epoch 5 has persisted.
      epoch4Release.resolve()
      epoch4FailRelease.resolve()
      await Promise.all([slowEpoch4, slowEpoch4Fail])

      const finalEvidence = parseCatalogEvidence(storage.map.get(catalogEvidenceKey("antigravity")))
      expect(finalEvidence?.authEpoch).toBe(5)
      expect(finalEvidence?.models).toEqual(["fresh-model-e5"])

      const finalReceipt = parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey("antigravity")))
      expect(finalReceipt?.authEpoch).toBe(5)
      expect(finalReceipt?.outcome).toBe("observed")
      expect(finalReceipt?.foreignSessionID).toBe("ses-e5")
    })
  })
})
