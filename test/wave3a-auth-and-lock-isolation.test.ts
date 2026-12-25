import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { catalogEvidenceLocks, createScopedLockPool } from "../src/core/scoped-lock"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { devinProfile } from "../src/harness-profile"
import {
  addOrActivateAccount,
  boundedJournalMessage,
  connectCredentialIdOf,
  ownershipOfCredential,
  readAuthState,
  reconcileAuthState,
  recordAuthState,
  withAuthHarnessLock,
  type AuthStateStorage,
} from "../src/opencode/harness-auth-state"
import {
  createNativeIntegrationBridge,
  type NativeIntegrationBridgeDeps,
} from "../src/opencode/native-integration-bridge"
import { makeCredentialAccountId } from "../src/opencode/native-integration-reconcile"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import {
  createProviderSettingsStore,
  type ProviderSettingsStore,
  type SecretStore,
} from "../src/opencode/provider-settings-store"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"

type IntegrationDomain = NonNullable<NativeIntegrationBridgeDeps["integration"]>
type IntegrationGetOutput = Awaited<ReturnType<NonNullable<IntegrationDomain["get"]>>>
type IntegrationInfo = IntegrationGetOutput["data"]
type ConnectionInfo = IntegrationInfo["connections"][number]
type CredentialConnection = Extract<ConnectionInfo, { type: "credential" }>
type CredentialID = CredentialConnection["id"]
type IntegrationID = IntegrationInfo["id"]
type IntegrationLocationDir = IntegrationGetOutput["location"]["directory"]
type ResolvedCredential = NonNullable<
  Awaited<ReturnType<NonNullable<NonNullable<IntegrationDomain["connection"]>["resolve"]>>>
>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isCredentialID = (value: string): value is CredentialID => value.length > 0
const isIntegrationID = (value: string): value is IntegrationID => value.length > 0
const isLocationDir = (value: string): value is IntegrationLocationDir => value.length > 0

const credentialID = (value: string): CredentialID => {
  if (!isCredentialID(value)) throw new Error("empty credential id")
  return value
}
const integrationID = (value: string): IntegrationID => {
  if (!isIntegrationID(value)) throw new Error("empty integration id")
  return value
}
const locationDir = (value: string): IntegrationLocationDir => {
  if (!isLocationDir(value)) throw new Error("empty location")
  return value
}

interface MockResolveControl {
  readonly failIds: Set<string>
  beforeResolve?: (conn: CredentialConnection) => Promise<void>
}

interface MockHost {
  readonly integration: NonNullable<NativeIntegrationBridgeDeps["integration"]>
  readonly connections: Map<string, CredentialConnection[]>
  readonly resolved: Map<string, ResolvedCredential>
  readonly active: Map<string, string>
  readonly resolveControl: MockResolveControl
}

const createMockHost = (directory: string): MockHost => {
  const connections = new Map<string, CredentialConnection[]>()
  const resolved = new Map<string, ResolvedCredential>()
  const active = new Map<string, string>()
  const resolveControl: MockResolveControl = { failIds: new Set<string>() }
  const info = (provider: string): IntegrationInfo => ({
    id: integrationID(provider),
    name: provider,
    methods: [],
    connections: [...(connections.get(provider) ?? [])],
  })
  const integration: NonNullable<NativeIntegrationBridgeDeps["integration"]> = {
    get: async (input) => ({ data: info(String(input.integrationID)), location: { directory: locationDir(directory) } }),
    list: async () => ({ data: [...connections.keys()].map(info), location: { directory: locationDir(directory) } }),
    connection: {
      active: async (provider) => {
        const list = connections.get(provider) ?? []
        return list.find((entry) => entry.id === active.get(provider)) ?? list[0]
      },
      resolve: async (conn) => {
        if (conn.type !== "credential") return undefined
        await resolveControl.beforeResolve?.(conn)
        if (resolveControl.failIds.has(conn.id)) throw new Error("transient resolve failure")
        return resolved.get(conn.id)
      },
      status: async () => {},
    },
  }
  return { integration, connections, resolved, active, resolveControl }
}

interface MemoryStorageView {
  readonly lockScope?: string
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

interface MemoryStorage {
  readonly map: Map<string, unknown>
  readonly storage: MemoryStorageView
}

const memoryStorage = (lockScope?: string): MemoryStorage => {
  const map = new Map<string, unknown>()
  const storage = {
    ...(lockScope === undefined ? {} : { lockScope }),
    get: async (key: string): Promise<unknown> => map.get(key),
    set: async (key: string, value: unknown): Promise<void> => { map.set(key, value) },
    remove: async (key: string): Promise<void> => { map.delete(key) },
  }
  return { map, storage }
}

const throwingStorage = (lockScope?: string): AuthStateStorage & object => ({
  ...(lockScope === undefined ? {} : { lockScope }),
  get: async () => { throw new Error("kv down") },
  set: async () => {},
})

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Fixture {
  readonly root: string
  readonly storage: MemoryStorage
  readonly mock: MockHost
  readonly settingsStore: ProviderSettingsStore
  readonly oauth: ReturnType<typeof createOAuthIntegrationController>
  readonly bridge: Awaited<ReturnType<typeof createNativeIntegrationBridge>>
  readonly journal: Record<string, unknown>[]
}

const failingSecretStore = (): SecretStore => ({
  ...createMemorySecretStore(),
  remove: async () => { throw new Error(`secret store offline ${"x".repeat(400)}`) },
})

const createFixture = async (options?: { readonly failSecretCleanup?: boolean; readonly lockScope?: string }): Promise<Fixture> => {
  const root = scratchDir("wave3a-auth-")
  const storage = memoryStorage(options?.lockScope)
  const osEnv = resolveCrossOsEnv({
    homedir: root,
    env: { PATH: process.env.PATH ?? "" },
  })
  const settingsStore = createProviderSettingsStore({
    storage: storage.storage,
    secretStore: options?.failSecretCleanup === true ? failingSecretStore() : createMemorySecretStore(),
    osEnv,
    knownHarnessIds: ["devin"],
  })
  const mock = createMockHost(root)
  const journal: Record<string, unknown>[] = []
  const oauth = createOAuthIntegrationController({
    profiles: [devinProfile],
    storage: storage.storage,
    settingsStore,
    cwd: root,
    accountsRoot: join(root, "accounts"),
    osEnv,
    resolveBinary: () => null,
    onAuthChanged: async () => {},
    bridgeJournal: (row) => journal.push(row),
  })
  const bridge = await createNativeIntegrationBridge({
    profiles: [devinProfile],
    integration: mock.integration,
    storage: storage.storage,
    settingsStore,
    oauth,
    resolveBinary: () => null,
    onReconciled: async () => {},
    osEnv,
    bridgeJournal: (row) => journal.push(row),
  })
  cleanups.push(() => bridge.dispose())
  cleanups.push(() => oauth.dispose())
  return { root, storage, mock, settingsStore, oauth, bridge, journal }
}

const seedLocalAccount = async (storage: AuthStateStorage, accountId: string): Promise<void> => {
  await addOrActivateAccount(storage, "devin", {
    accountId,
    label: `Local ${accountId}`,
    recordedAt: "2026-12-06T00:00:00.000Z",
    oauthBinaryKind: "api-key",
    ownership: { kind: "steward-local" },
  })
}

const connectHostKey = (mock: MockHost, id: string, label: string, key: string, metadata?: Record<string, unknown>): CredentialID => {
  const credId = credentialID(id)
  const existing = mock.connections.get("devin") ?? []
  mock.connections.set("devin", [...existing, { type: "credential", id: credId, label, method: "key" }])
  mock.resolved.set(credId, { type: "key", key, ...(metadata === undefined ? {} : { metadata }) })
  return credId
}

describe("Wave 3A scoped locks", () => {
  test("serializes one key, runs distinct keys concurrently, and shares scope across objects", async () => {
    const pool = createScopedLockPool()
    const scope = `wave3a-lock-${randomUUID()}`
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const first = pool.run({ lockScope: scope }, "k", async () => {
      order.push("a-start")
      await gate
      order.push("a-end")
    })
    const second = pool.run({ lockScope: scope }, "k", async () => { order.push("b") })
    const other = pool.run({ lockScope: scope }, "other", async () => { order.push("c") })
    await other
    expect(order).toEqual(["a-start", "c"])
    release()
    await Promise.all([first, second])
    expect(order).toEqual(["a-start", "c", "a-end", "b"])
  })

  test("unscoped test doubles serialize per object identity and release after rejection", async () => {
    const pool = createScopedLockPool()
    const target = {}
    const gate = Promise.withResolvers<void>()
    const first = pool.run(target, "k", async () => {
      await gate.promise
      return 1
    })
    const blocked = pool.run(target, "k", async () => 2)
    const independent = pool.run({}, "k", async () => 3)
    expect(await independent).toBe(3)
    gate.resolve()
    expect(await first).toBe(1)
    expect(await blocked).toBe(2)

    await expect(pool.run(target, "k", async () => { throw new Error("boom") })).rejects.toThrow("boom")
    expect(await pool.run(target, "k", async () => 4)).toBe(4)
  })
})

describe("Wave 3A auth lock hierarchy and epochs", () => {
  test("Tier 1 workflow lock composes with Tier 2 auth reads and writes without deadlock", async () => {
    const storage = memoryStorage().storage
    const work = withAuthHarnessLock(storage, "devin", async () => {
      const first = await recordAuthState(storage, "devin", "signed-in")
      const second = await reconcileAuthState(storage, "devin", (prev) => (prev === undefined ? undefined : { ...prev, authEpoch: prev.authEpoch }))
      const third = await recordAuthState(storage, "devin", "signed-in")
      return [first?.authEpoch, second?.authEpoch, third?.authEpoch]
    })
    const raced = await Promise.race([work, Bun.sleep(500).then(() => "timeout" as const)])
    expect(raced).not.toBe("timeout")
    expect(raced).toEqual([1, 1, 2])
  })

  test("fallback epochs are scoped by storage.lockScope and isolated otherwise", async () => {
    const scope = `wave3a-epoch-${randomUUID()}`
    const first = throwingStorage(scope)
    const second = throwingStorage(scope)
    expect((await recordAuthState(first, "devin", "signed-in"))?.authEpoch).toBe(1)
    expect((await recordAuthState(second, "devin", "signed-in"))?.authEpoch).toBe(2)
    const otherScope = throwingStorage(`wave3a-epoch-${randomUUID()}`)
    expect((await recordAuthState(otherScope, "devin", "signed-in"))?.authEpoch).toBe(1)
    const unscopedA = throwingStorage()
    const unscopedB = throwingStorage()
    expect((await recordAuthState(unscopedA, "devin", "signed-in"))?.authEpoch).toBe(1)
    expect((await recordAuthState(unscopedB, "devin", "signed-in"))?.authEpoch).toBe(1)
  })

  test("a readable document stays authoritative over a higher shared-scope tracker", async () => {
    const scope = `wave3a-authoritative-${randomUUID()}`
    const tracker = memoryStorage(scope)
    expect((await recordAuthState(tracker.storage, "devin", "signed-in", 10))?.authEpoch).toBe(10)
    const reader = memoryStorage(scope)
    reader.map.set("auth-state/devin", {
      v: 1,
      harness: "devin",
      state: "signed-in",
      recordedAt: "2026-12-06T00:00:00.000Z",
      authEpoch: 2,
    })
    expect((await recordAuthState(reader.storage, "devin", "signed-in"))?.authEpoch).toBe(3)
  })
})

describe("Wave 3A ownership union", () => {
  test("legacy rows decode into the ownership union and malformed shapes fail closed", async () => {
    const storage = memoryStorage()
    const write = (accounts: unknown[]): void => {
      storage.map.set("auth-state/devin", {
        v: 1, harness: "devin", state: "signed-in", recordedAt: "2026-12-06T00:00:00.000Z", authEpoch: 1, accounts,
      })
    }
    const account = (extra: Record<string, unknown>): Record<string, unknown> => ({
      accountId: "acct_1", label: "One", recordedAt: "2026-12-06T00:00:00.000Z", ...extra,
    })

    write([account({ credentialId: "cred-legacy" })])
    const legacy = await readAuthState(storage.storage, "devin")
    expect(legacy?.accounts?.[0]?.ownership).toEqual({ kind: "opencode-connect", credentialId: "cred-legacy" })
    expect(connectCredentialIdOf(legacy!.accounts![0]!)).toBe("cred-legacy")

    write([account({})])
    expect((await readAuthState(storage.storage, "devin"))?.accounts?.[0]?.ownership).toEqual({ kind: "steward-local" })

    write([account({ ownership: { kind: "steward-local" } })])
    expect((await readAuthState(storage.storage, "devin"))?.accounts?.[0]?.ownership).toEqual({ kind: "steward-local" })

    write([account({ ownership: { kind: "opencode-connect", credentialId: "cred-new" } })])
    expect((await readAuthState(storage.storage, "devin"))?.accounts?.[0]?.ownership).toEqual({ kind: "opencode-connect", credentialId: "cred-new" })

    for (const malformed of [
      account({ ownership: { kind: "steward-local" }, credentialId: "cred-legacy" }),
      account({ ownership: { kind: "opencode-connect", credentialId: "" } }),
      account({ ownership: { kind: "opencode-connect" } }),
      account({ ownership: { kind: "vendor" } }),
      account({ ownership: "steward-local" }),
      account({ ownership: null }),
      account({ credentialId: "" }),
      account({ credentialId: 7 }),
    ]) {
      write([malformed])
      expect(await readAuthState(storage.storage, "devin")).toBeUndefined()
    }
  })

  test("new KV writes persist ownership and omit the legacy credentialId field", async () => {
    const storage = memoryStorage()
    await addOrActivateAccount(storage.storage, "devin", {
      accountId: "acct_new",
      label: "New",
      recordedAt: "2026-12-06T00:00:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "opencode-connect", credentialId: "cred-new" },
    })
    const raw = storage.map.get("auth-state/devin")
    expect(isRecord(raw)).toBe(true)
    const accounts = isRecord(raw) ? raw["accounts"] : undefined
    const first = Array.isArray(accounts) ? accounts[0] : undefined
    expect(isRecord(first) ? first["ownership"] : undefined).toEqual({ kind: "opencode-connect", credentialId: "cred-new" })
    expect(isRecord(first) ? Object.hasOwn(first, "credentialId") : false).toBe(false)
  })

  test("ownershipOfCredential trims credential ids and never persists a blank host id", () => {
    expect(ownershipOfCredential("  cred-trimmed  ")).toEqual({ kind: "opencode-connect", credentialId: "cred-trimmed" })
    expect(ownershipOfCredential("   ")).toEqual({ kind: "steward-local" })
    expect(ownershipOfCredential(undefined)).toEqual({ kind: "steward-local" })
  })
})

describe("Wave 3A bounded journal messages", () => {
  test("redacts URL userinfo and query secrets before bounding", () => {
    const message = boundedJournalMessage(
      new Error(`cleanup failed for https://user:hunter2@example.com/x?token=abc123 ${"y".repeat(400)}`),
    )
    expect(message.includes("hunter2")).toBe(false)
    expect(message.includes("abc123")).toBe(false)
    expect(message.length).toBeLessThanOrEqual(300)
  })
})

describe("Wave 3A logout authority and commit-before-cleanup", () => {
  test("user-surface targets a Steward-local account without being blocked by a sibling /connect account", async () => {
    const fixture = await createFixture()
    await seedLocalAccount(fixture.storage.storage, "acct_local")
    connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host")
    await fixture.bridge.reconcileHarness("devin")

    expect(await fixture.oauth.logout({ harnessId: "devin", accountId: "acct_local" })).toBe(true)
    const doc = await readAuthState(fixture.storage.storage, "devin")
    expect(doc?.accounts?.some((entry) => entry.accountId === "acct_local")).toBe(false)
    expect(doc?.accounts?.some((entry) => connectCredentialIdOf(entry) === "cred_host")).toBe(true)
  })

  test("user-surface refuses /connect accounts (targeted and harness-wide) while integration revoke removes them", async () => {
    const fixture = await createFixture()
    await seedLocalAccount(fixture.storage.storage, "acct_local")
    const credId = connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host")
    await fixture.bridge.reconcileHarness("devin")
    const doc = await readAuthState(fixture.storage.storage, "devin")
    const hostAccountId = doc!.accounts!.find((entry) => connectCredentialIdOf(entry) === credId)!.accountId

    await expect(fixture.oauth.logout({ harnessId: "devin", accountId: hostAccountId })).rejects.toThrow("/connect")
    await expect(fixture.oauth.logout({ harnessId: "devin" })).rejects.toThrow("/connect")
    expect((await readAuthState(fixture.storage.storage, "devin"))?.accounts?.length).toBe(2)

    await expect(fixture.oauth.logout({ harnessId: "devin", authority: { kind: "integration-revoke" } })).rejects.toThrow("requires an account")
    expect(await fixture.oauth.logout({ harnessId: "devin", accountId: hostAccountId, authority: { kind: "integration-revoke" } })).toBe(true)
    const after = await readAuthState(fixture.storage.storage, "devin")
    expect(after?.accounts?.map((entry) => entry.accountId)).toEqual(["acct_local"])
  })

  test("commits the removal before cleanup and journals bounded, secret-free cleanup failures", async () => {
    const fixture = await createFixture({ failSecretCleanup: true })
    const credId = connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host-secret")
    await fixture.bridge.reconcileHarness("devin")
    const doc = await readAuthState(fixture.storage.storage, "devin")
    const hostAccountId = doc!.accounts!.find((entry) => connectCredentialIdOf(entry) === credId)!.accountId

    expect(await fixture.oauth.logout({
      harnessId: "devin", accountId: hostAccountId, authority: { kind: "integration-revoke" },
    })).toBe(true)
    expect((await readAuthState(fixture.storage.storage, "devin"))?.accounts).toBeUndefined()
    const failure = fixture.journal.find((row) => row["event"] === "auth-cleanup-failed" && row["step"] === "remove-account-secret")
    expect(failure).toBeDefined()
    expect(String(failure?.["message"]).includes("sk-host-secret")).toBe(false)
    expect(String(failure?.["message"]).length).toBeLessThanOrEqual(300)
  })
})

describe("Wave 3A reconcile rollback and concurrent writers", () => {
  test("failed KV commit rolls back only newly allocated dirs and preserves live accounts, dirs, and secrets", async () => {
    const fixture = await createFixture()
    await seedLocalAccount(fixture.storage.storage, "acct_local")
    await fixture.settingsStore.setAccountSecret("devin", "acct_local", "DEVIN_API_KEY", "local-key")
    connectHostKey(fixture.mock, "cred_first", "First", "sk-first", { isolatedProfile: true })
    await fixture.bridge.reconcileHarness("devin")
    const before = await readAuthState(fixture.storage.storage, "devin")
    const firstAccount = before!.accounts!.find((entry) => connectCredentialIdOf(entry) === "cred_first")!
    const firstDir = join(fixture.root, "accounts", "devin", firstAccount.accountDir!)
    expect(existsSync(firstDir)).toBe(true)
    const beforeIds = before!.accounts!.map((entry) => entry.accountId)

    connectHostKey(fixture.mock, "cred_second", "Second", "sk-second", { isolatedProfile: true })
    const originalSet = fixture.storage.storage.set
    fixture.storage.storage.set = async (key, value) => {
      if (key === "auth-state/devin") throw new Error("kv commit down")
      await originalSet(key, value)
    }
    try {
      await expect(fixture.bridge.reconcileHarness("devin")).rejects.toThrow("kv commit down")
    } finally {
      fixture.storage.storage.set = originalSet
    }

    const after = await readAuthState(fixture.storage.storage, "devin")
    expect(after?.authEpoch).toBe(before!.authEpoch)
    expect(after?.accounts?.map((entry) => entry.accountId)).toEqual(beforeIds)
    expect(existsSync(firstDir)).toBe(true)
    expect(existsSync(join(fixture.root, "accounts", "devin", makeCredentialAccountId("cred_second")))).toBe(false)
    expect(await fixture.settingsStore.getAccountSecret("devin", "acct_local", "DEVIN_API_KEY")).toBe("local-key")
    expect(fixture.journal.some((row) => row["step"] === "rollback-allocation")).toBe(false)
  })

  test("a Steward-local account committed after the Stage 1 snapshot survives the Stage 2 merge", async () => {
    const fixture = await createFixture()
    connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host")
    const originalGet = fixture.storage.storage.get
    let authReads = 0
    fixture.storage.storage.get = async (key) => {
      const value = await originalGet(key)
      if (key === "auth-state/devin") {
        authReads += 1
        if (authReads === 1) {
          await addOrActivateAccount(fixture.storage.storage, "devin", {
            accountId: "acct_concurrent",
            label: "Concurrent",
            recordedAt: "2026-12-06T00:00:00.000Z",
            oauthBinaryKind: "api-key",
            ownership: { kind: "steward-local" },
          })
        }
      }
      return value
    }
    try {
      await fixture.bridge.reconcileHarness("devin")
    } finally {
      fixture.storage.storage.get = originalGet
    }

    const doc = await readAuthState(fixture.storage.storage, "devin")
    expect(doc?.accounts?.some((entry) => entry.accountId === "acct_concurrent")).toBe(true)
    expect(doc?.accounts?.some((entry) => connectCredentialIdOf(entry) === "cred_host")).toBe(true)
  })
})

describe("Wave 3A /connect keys are memory-only", () => {
  test("hydration keeps keys in memory, scrubs a legacy disk copy, and keeps a cold-start epoch stable", async () => {
    const fixture = await createFixture()
    const credId = connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host")
    await fixture.bridge.reconcileHarness("devin")
    const doc = await readAuthState(fixture.storage.storage, "devin")
    const accountId = doc!.accounts!.find((entry) => connectCredentialIdOf(entry) === credId)!.accountId
    expect(fixture.bridge.resolvedAccountEnv("devin", accountId)).toEqual({ WINDSURF_API_KEY: "sk-host" })
    expect(await fixture.settingsStore.getAccountSecret("devin", accountId, "WINDSURF_API_KEY")).toBeUndefined()
    expect(await fixture.settingsStore.getAccountSecret("devin", accountId, "DEVIN_API_KEY")).toBeUndefined()

    // Simulate legacy disk copies left under both canonical WINDSURF_API_KEY and alias DEVIN_API_KEY.
    await fixture.settingsStore.setAccountSecret("devin", accountId, "WINDSURF_API_KEY", "sk-host")
    await fixture.settingsStore.setAccountSecret("devin", accountId, "DEVIN_API_KEY", "sk-legacy")
    const coldBridge = await createNativeIntegrationBridge({
      profiles: [devinProfile],
      integration: fixture.mock.integration,
      storage: fixture.storage.storage,
      settingsStore: fixture.settingsStore,
      oauth: fixture.oauth,
      resolveBinary: () => null,
      onReconciled: async () => {},
      osEnv: resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: fixture.root, env: { PATH: process.env.PATH ?? "" } }),
      bridgeJournal: (row) => fixture.journal.push(row),
    })
    cleanups.push(() => coldBridge.dispose())
    await coldBridge.reconcileHarness("devin")
    expect((await readAuthState(fixture.storage.storage, "devin"))?.authEpoch).toBe(doc!.authEpoch)
    expect(await fixture.settingsStore.getAccountSecret("devin", accountId, "WINDSURF_API_KEY")).toBeUndefined()
    expect(await fixture.settingsStore.getAccountSecret("devin", accountId, "DEVIN_API_KEY")).toBeUndefined()
    expect(coldBridge.resolvedAccountEnv("devin", accountId)).toEqual({ WINDSURF_API_KEY: "sk-host" })
  })

  test("rotation advances the epoch while unchanged hydration does not", async () => {
    const fixture = await createFixture()
    const credId = connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host-v1")
    await fixture.bridge.reconcileHarness("devin")
    const first = await readAuthState(fixture.storage.storage, "devin")
    await fixture.bridge.reconcileHarness("devin")
    expect((await readAuthState(fixture.storage.storage, "devin"))?.authEpoch).toBe(first!.authEpoch)

    fixture.mock.resolved.set(credId, { type: "key", key: "sk-host-v2" })
    await fixture.bridge.reconcileHarness("devin")
    const rotated = await readAuthState(fixture.storage.storage, "devin")
    const accountId = rotated!.accounts!.find((entry) => connectCredentialIdOf(entry) === credId)!.accountId
    expect(rotated!.authEpoch).toBeGreaterThan(first!.authEpoch)
    expect(fixture.bridge.resolvedAccountEnv("devin", accountId)).toEqual({ WINDSURF_API_KEY: "sk-host-v2" })
  })

  test("removing a host connection drops the key, deletes the isolated dir, and journals failures", async () => {
    const fixture = await createFixture({ failSecretCleanup: true })
    connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host", { isolatedProfile: true })
    await fixture.bridge.reconcileHarness("devin")
    const doc = await readAuthState(fixture.storage.storage, "devin")
    const account = doc!.accounts![0]!
    expect(account.accountDir).toBeDefined()
    const accountDir = join(fixture.root, "accounts", "devin", account.accountDir!)
    expect(existsSync(accountDir)).toBe(true)

    fixture.mock.connections.set("devin", [])
    await fixture.bridge.reconcileHarness("devin")
    expect((await readAuthState(fixture.storage.storage, "devin"))?.accounts).toBeUndefined()
    expect(fixture.bridge.resolvedAccountEnv("devin", account.accountId)).toBeUndefined()
    expect(existsSync(accountDir)).toBe(false)
    const failure = fixture.journal.find((row) => row["event"] === "auth-cleanup-failed" && row["step"] === "remove-account-secret")
    expect(failure).toBeDefined()
    expect(String(failure?.["message"]).length).toBeLessThanOrEqual(300)
  })

  test("dispose clears hydrated /connect keys without touching the committed auth document", async () => {
    const fixture = await createFixture()
    const credId = connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host")
    await fixture.bridge.reconcileHarness("devin")
    const doc = await readAuthState(fixture.storage.storage, "devin")
    const accountId = doc!.accounts!.find((entry) => connectCredentialIdOf(entry) === credId)!.accountId
    expect(fixture.bridge.resolvedAccountEnv("devin", accountId)).toEqual({ WINDSURF_API_KEY: "sk-host" })

    await fixture.bridge.dispose()
    expect(fixture.bridge.resolvedAccountEnv("devin", accountId)).toBeUndefined()
    expect((await readAuthState(fixture.storage.storage, "devin"))?.accounts?.length).toBe(1)
  })

  test("an in-flight reconcile started before dispose settles without repopulating /connect keys", async () => {
    const fixture = await createFixture()
    const credId = connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host")
    await fixture.bridge.reconcileHarness("devin")
    const doc = await readAuthState(fixture.storage.storage, "devin")
    const accountId = doc!.accounts!.find((entry) => connectCredentialIdOf(entry) === credId)!.accountId

    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    fixture.mock.resolveControl.beforeResolve = async () => {
      started.resolve()
      await release.promise
    }
    const running = fixture.bridge.reconcileHarness("devin")
    await started.promise
    await fixture.bridge.dispose()
    release.resolve()
    await running
    expect(fixture.bridge.resolvedAccountEnv("devin", accountId)).toBeUndefined()
  })

  test("cold-start hydration signals onReconciled without an epoch bump and stays silent afterwards", async () => {
    const fixture = await createFixture()
    const credId = connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host")
    await fixture.bridge.reconcileHarness("devin")
    const committed = await readAuthState(fixture.storage.storage, "devin")
    const accountId = committed!.accounts!.find((entry) => connectCredentialIdOf(entry) === credId)!.accountId
    const reconciled: Array<{ harnessId: string; authEpoch: number; authChanged: boolean }> = []
    const coldBridge = await createNativeIntegrationBridge({
      profiles: [devinProfile],
      integration: fixture.mock.integration,
      storage: fixture.storage.storage,
      settingsStore: fixture.settingsStore,
      oauth: fixture.oauth,
      resolveBinary: () => null,
      onReconciled: async (harnessId, authEpoch, authChanged) => { reconciled.push({ harnessId, authEpoch, authChanged }) },
      osEnv: resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: fixture.root, env: { PATH: process.env.PATH ?? "" } }),
      bridgeJournal: (row) => fixture.journal.push(row),
    })
    cleanups.push(() => coldBridge.dispose())

    await coldBridge.reconcileHarness("devin")
    expect(coldBridge.resolvedAccountEnv("devin", accountId)).toEqual({ WINDSURF_API_KEY: "sk-host" })
    expect(reconciled).toEqual([{ harnessId: "devin", authEpoch: committed!.authEpoch, authChanged: false }])
    expect((await readAuthState(fixture.storage.storage, "devin"))?.authEpoch).toBe(committed!.authEpoch)

    await coldBridge.reconcileHarness("devin")
    expect(reconciled.length).toBe(1)
  })

  test("transient resolve failure preserves the cached key and a later rotation still advances the epoch", async () => {
    const fixture = await createFixture()
    const credId = connectHostKey(fixture.mock, "cred_host", "Host Key", "sk-host-v1")
    await fixture.bridge.reconcileHarness("devin")
    const first = await readAuthState(fixture.storage.storage, "devin")
    const accountId = first!.accounts!.find((entry) => connectCredentialIdOf(entry) === credId)!.accountId

    fixture.mock.resolveControl.failIds.add(credId)
    await fixture.bridge.reconcileHarness("devin")
    expect(fixture.bridge.resolvedAccountEnv("devin", accountId)).toEqual({ WINDSURF_API_KEY: "sk-host-v1" })
    expect((await readAuthState(fixture.storage.storage, "devin"))?.authEpoch).toBe(first!.authEpoch)
    expect(fixture.journal.some((row) => row["event"] === "integration-resolve-failed")).toBe(true)

    fixture.mock.resolveControl.failIds.delete(credId)
    fixture.mock.resolved.set(credId, { type: "key", key: "sk-host-v2" })
    await fixture.bridge.reconcileHarness("devin")
    expect((await readAuthState(fixture.storage.storage, "devin"))?.authEpoch).toBeGreaterThan(first!.authEpoch)
    expect(fixture.bridge.resolvedAccountEnv("devin", accountId)).toEqual({ WINDSURF_API_KEY: "sk-host-v2" })
  })
})

describe("Wave 3A provider account decode", () => {
  const decodeAccountOwnership = async (ownership: unknown): Promise<string | undefined> => {
    const spec = STEWARD_PROVIDER_RPC.methods["providers.auth.complete"]
    const result = await spec.output["~standard"].validate({
      harnessId: "devin",
      status: "signed-in",
      account: {
        accountId: "acct_1",
        label: "One",
        active: true,
        recordedAt: "2026-12-06T00:00:00.000Z",
        ...(ownership === undefined ? {} : { ownership }),
      },
    })
    if ("issues" in result) return undefined
    const value = "value" in result ? result.value : undefined
    if (!isRecord(value)) return undefined
    const account = value["account"]
    if (!isRecord(account)) return undefined
    const kind = account["ownership"]
    return typeof kind === "string" ? kind : undefined
  }

  test("parses both ownership kinds, defaults an omitted kind to steward-local, and rejects unknown values", async () => {
    expect(await decodeAccountOwnership("opencode-connect")).toBe("opencode-connect")
    expect(await decodeAccountOwnership("steward-local")).toBe("steward-local")
    expect(await decodeAccountOwnership(undefined)).toBe("steward-local")
    expect(await decodeAccountOwnership("vendor")).toBeUndefined()
    expect(await decodeAccountOwnership(7)).toBeUndefined()
  })
})

describe("Wave 3A shared catalog evidence pool", () => {
  test("the shared pool serializes the same scoped key across module callers", async () => {
    const scope = `wave3a-catalog-${randomUUID()}`
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const first = catalogEvidenceLocks.run({ lockScope: scope }, "devin", async () => {
      order.push("discovery-start")
      await gate
      order.push("discovery-end")
    })
    const second = catalogEvidenceLocks.run({ lockScope: scope }, "devin", async () => { order.push("runtime") })
    await Bun.sleep(5)
    expect(order).toEqual(["discovery-start"])
    release()
    await Promise.all([first, second])
    expect(order).toEqual(["discovery-start", "discovery-end", "runtime"])
  })
})
