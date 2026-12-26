import { afterEach, describe, expect, test } from "bun:test"
import { testToken } from "./support/test-tokens"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin"
import { testRender, useRenderer } from "@opentui/solid"
import { AcpError, devinDialect, scrubSpawnEnv } from "../src/acp"
import { catalogEvidenceKey, parseCatalogEvidence } from "../src/acp-session-core"
import { planTrajectoryTransition } from "../src/core/trajectory-transition-planner"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { createAccountLaunchCache } from "../src/delegation/account-launch-cache"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile } from "../src/harness-profile"
import { createGranularDenyKvStore } from "../src/opencode/granular-deny-kv"
import {
  addOrActivateAccount,
  connectCredentialIdOf,
  parseAuthState,
  readAuthState,
  removeAccountAndRecordSignOut,
  resolveIsolatedAccountMount,
  switchActiveAccount,
} from "../src/opencode/harness-auth-state"
import {
  createNativeIntegrationBridge,
  type NativeIntegrationBridgeDeps,
} from "../src/opencode/native-integration-bridge"
import { canonicalApiKeyVar, createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { resolveManualSignInCommand } from "../src/opencode/oauth-login-probe"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { isPlainRecord } from "../src/protocol/plain-record"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  ROOT_BINDING_PREFIX,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  runSyncedCompaction,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { attachForeignSession } from "../src/opencode/runtime/binding-attach"
import { detectForeignCompactionCapability } from "../src/opencode/runtime/compaction-sync"
import { markAccountAuthVerified } from "../src/opencode/runtime/engine-auth"
import { openRuntimeSessionMcpBridge } from "../src/opencode/runtime/mcp-bridge-session"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { createCatalogPublisher } from "../src/delegation/catalog-publish"
import { createSessionBridge } from "../src/core/session-bridge"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { STEWARD_PROVIDER_RPC, type ProviderPermissionDenyView, type ProviderSummaryView } from "../src/protocol/provider-rpc"
import { createProvidersTuiState } from "../src/tui/providers-state"
import type { HarnessEngine } from "../src/engine-port"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { createTestContext } from "./support/context"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"

type IntegrationDomain = Plugin.Context["integration"]
type IntegrationEditor = Parameters<Parameters<IntegrationDomain["transform"]>[0]>[0]
type MethodRegistration = Parameters<IntegrationEditor["method"]["update"]>[0]
type IntegrationInfo = Awaited<ReturnType<IntegrationDomain["get"]>>["data"]
type ConnectionInfo = IntegrationInfo["connections"][number]
type CredentialConnection = Extract<ConnectionInfo, { type: "credential" }>
type CredentialID = CredentialConnection["id"]
type IntegrationID = IntegrationInfo["id"]
type ResolvedCredential = NonNullable<Awaited<ReturnType<IntegrationDomain["connection"]["resolve"]>>>
type ExternalMethodID = Extract<ResolvedCredential, { readonly type: "external" }>["methodID"]
type IntegrationLocationDir = Awaited<ReturnType<IntegrationDomain["get"]>>["location"]["directory"]

const isCredentialID = (v: string): v is CredentialID => v.length > 0
const isIntegrationID = (v: string): v is IntegrationID => v.length > 0
const isExternalMethodID = (v: string): v is ExternalMethodID => v.length > 0
const isAbsDir = (v: string): v is IntegrationLocationDir => v.length > 0
const makeCredentialID = (v: string): CredentialID => { if (!isCredentialID(v)) throw new Error("empty"); return v }
const makeIntegrationID = (v: string): IntegrationID => { if (!isIntegrationID(v)) throw new Error("empty"); return v }
const makeExternalMethodID = (v: string): ExternalMethodID => { if (!isExternalMethodID(v)) throw new Error("empty"); return v }
const makeAbsDir = (v: string): IntegrationLocationDir => { if (!isAbsDir(v)) throw new Error("empty"); return v }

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
    set: async (key, value) => { map.set(key, value) },
    remove: async (key) => { map.delete(key) },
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

const makeDeferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const createMockIntegration = () => {
  const methods: MethodRegistration[] = []
  const connectionsByProvider = new Map<string, CredentialConnection[]>()
  const activeByProvider = new Map<string, string>()
  const resolvedByCredId = new Map<string, ResolvedCredential>()
  const statusCalls: Array<{
    readonly integrationID: string
    readonly credentialId: string
    readonly status: { readonly status: "needs_auth"; readonly message: string; readonly url?: string } | undefined
  }> = []

  const buildInfo = (provider: string): IntegrationInfo => ({
    id: makeIntegrationID(provider),
    name: provider,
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
        },
        remove: (id) => { refs.delete(id) },
        method: {
          list: (integrationID) => methods.filter((m) => m.integrationID === integrationID).map((m) => m.method),
          update: (reg) => { methods.push(reg) },
          remove: () => {},
        },
      }
      fn(editor)
      return { dispose: async () => {} }
    },
    get: async (input) => ({
      data: buildInfo(String(input.integrationID)),
      location: { directory: makeAbsDir("/") },
    }),
    list: async () => ({
      data: [...connectionsByProvider.keys()].map((id) => buildInfo(id)),
      location: { directory: makeAbsDir("/") },
    }),
    connection: {
      resolve: async (conn) => (conn.type === "credential" ? resolvedByCredId.get(conn.id) : undefined),
      active: async (integrationID) => {
        const activeId = activeByProvider.get(String(integrationID))
        if (activeId === undefined) return undefined
        return (connectionsByProvider.get(String(integrationID)) ?? []).find((c) => c.id === activeId)
      },
      status: async (input) => {
        statusCalls.push({
          integrationID: String(input.integrationID),
          credentialId: input.connection.type === "credential" ? input.connection.id : input.connection.type,
          status: input.status,
        })
      },
    },
  }

  return { methods, connectionsByProvider, activeByProvider, resolvedByCredId, statusCalls, integration }
}

describe("ACP-V2-29 A-1: Live account-switch rotation & per-(cwd, accountId) engine pool", () => {
  test("planTrajectoryTransition returns rotate-fresh(account-switch) when bound.accountId !== requested.accountId while preserving child non-broadening ceiling", () => {
    const baseInput = {
      parentage: "root" as const,
      attachment: "warm" as const,
      bound: {
        harness: "devin",
        foreignSessionID: "for_1",
        creationTransportRef: "swe-2",
        currentTransportRef: "swe-2",
        currentModeAgent: "build",
        currentWireModel: "swe-2",
        accountId: "acct_1",
      },
      requested: {
        harness: "devin",
        targetTransportRef: "swe-2",
        targetWireModel: "swe-2",
        targetModeAgent: "build",
        selectionOrigin: "inherited" as const,
        roleTransition: "same" as const,
        hasForeignRoleCoverage: true,
        accountId: "acct_2",
      },
    }

    expect(planTrajectoryTransition(baseInput)).toEqual({
      kind: "rotate-fresh",
      cause: "account-switch",
      archivePrevious: true,
    })

    // default -> explicit account rotates fresh
    expect(
      planTrajectoryTransition({
        ...baseInput,
        bound: { ...baseInput.bound, accountId: undefined },
        requested: { ...baseInput.requested, accountId: "acct_1" },
      }),
    ).toEqual({
      kind: "rotate-fresh",
      cause: "account-switch",
      archivePrevious: true,
    })

    // explicit account -> deleted/default rotates fresh
    expect(
      planTrajectoryTransition({
        ...baseInput,
        bound: { ...baseInput.bound, accountId: "acct_1" },
        requested: { ...baseInput.requested, accountId: undefined },
      }),
    ).toEqual({
      kind: "rotate-fresh",
      cause: "account-switch",
      archivePrevious: true,
    })

    // same account stays warm
    expect(
      planTrajectoryTransition({
        ...baseInput,
        requested: { ...baseInput.requested, accountId: "acct_1" },
      }),
    ).toEqual({ kind: "stay-warm" })

    // child role broadening still refuses fail-closed even when account changes
    const broadened = planTrajectoryTransition({
      ...baseInput,
      parentage: "child",
      requested: { ...baseInput.requested, roleTransition: "broadened" },
    })
    expect(broadened.kind).toBe("refuse")
    if (broadened.kind === "refuse") expect(broadened.reason).toBe("role-broadened")
  })

  test("live driver rotates a bound root trajectory on account switch and deleted account, archiving replaced bindings and resetting root governingIntent", async () => {
    const dir = scratchDir("acp29-a1-rotate-")
    const storage = memoryStore()
    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_1",
      label: "Work",
      recordedAt: "2026-12-08T00:00:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })
    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_2",
      label: "Personal",
      recordedAt: "2026-12-08T00:01:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })
    await switchActiveAccount(storage, "devin", "acct_1")

    let nextForeign = 0
    let currentRole: "explore" | "build" = "explore"
    const spawnedAccounts: Array<string | undefined> = []
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (ask) => ({ kind: "decided", id: ask.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: {
        channels: [
          {
            id: "pre-action-interceptor",
            actions: ["*", "edit", "write", "bash", "shell", "subagent"],
            askMediation: "host-owned",
            denyInterception: true,
            evidence: "evidenced pre-action deny and ask interception",
          },
        ],
      },
      roleScope: async () =>
        currentRole === "explore"
          ? {
              kind: "resolved",
              agent: "explore",
              rules: [
                { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
                { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
                { action: "write", resource: "*", effect: "deny", provenance: "role-or-operator" },
                { action: "bash", resource: "*", effect: "deny", provenance: "role-or-operator" },
              ],
              complete: true,
            }
          : {
              kind: "resolved",
              agent: "build",
              rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
              complete: true,
            },
      spawnEngine: async (input) => {
        spawnedAccounts.push(input.accountId)
        const engineAccount = input.accountId ?? "default"
        let alive = true
        const engine: HarnessEngine = {
          get alive() { return alive },
          newSession: async () => ({
            sessionId: `for_${engineAccount}_${++nextForeign}`,
            modes: {
              currentModeId: "normal",
              availableModes: [
                { id: "normal", name: "Normal" },
                { id: "accept-edits", name: "Accept Edits" },
              ],
            },
          }),
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sessionId) => {
            input.events.onUpdate?.(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `reply:${engineAccount}:${sessionId}` },
            }, {})
            return { stopReason: "end_turn", text: `reply:${engineAccount}:${sessionId}`, thoughts: "" }
          },
          cancel: async () => {},
          close: async () => { alive = false },
        }
        return engine
      },
    })
    cleanups.push(() => driver.close())

    const nativeIds = simulatedNativeIds(devinProfile.provider)
    const promptHistory: LanguageModelV3Message[] = []
    const transcriptHistory: Array<{ readonly id: string; readonly kind: "user" | "assistant"; readonly text: string }> = []
    let turnIdx = 0
    const runTurn = async (prompt: string) => {
      turnIdx += 1
      promptHistory.push(userMsg(prompt))
      const stampOpts = nativeIds.providerOptions(promptHistory, { evidence: "verified" })
      const provOpts = stampOpts?.[devinProfile.provider]
      const rawStamp = isPlainRecord(provOpts) ? provOpts[NATIVE_CONSUMED_KEY] : undefined
      if (isPlainRecord(rawStamp)) {
        const rows = rawStamp["rows"]
        const latestRow = Array.isArray(rows) ? rows.at(-1) : undefined
        const latestId = isPlainRecord(latestRow) && typeof latestRow["id"] === "string" ? latestRow["id"] : `msg_${turnIdx}`
        transcriptHistory.push({ id: latestId, kind: "user", text: prompt })
        Reflect.set(rawStamp, "history", transcriptHistory.map((h) => ({ ...h })))
      }
      const res = await driver.doStream({
        prompt: [...promptHistory],
        headers: {
          "x-opencode-session-id": "ses_root_acct",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: devinProfile.sentinelModel,
        },
        providerOptions: stampOpts,
      })
      return collect(res.stream)
    }

    // Turn 1 binds on acct_1 under restricted explore role
    const parts1 = await runTurn("turn-1")
    expect(parts1.filter((p) => p.type === "error")).toEqual([])
    const after1 = readSessionBindingDocument(await storage.get(`${ROOT_BINDING_PREFIX}ses_root_acct`))
    expect(after1.kind).toBe("ok")
    const foreign1 = after1.kind === "ok" ? after1.binding.foreignSessionID : ""
    expect(after1.kind === "ok" && after1.binding.kind === "owned-trajectory" ? after1.binding.accountId : undefined).toBe("acct_1")
    const scope1 = after1.kind === "ok" && after1.binding.kind === "owned-trajectory" ? after1.binding.scopePolicy : undefined
    expect(scope1?.posture).toBe("resolved")
    if (scope1?.posture === "resolved") {
      expect(scope1.agent).toBe("explore")
      expect(scope1.rules.some((rule) => rule.action === "edit" && rule.effect === "deny")).toBe(true)
    }

    // Switch active account to acct_2 AND switch to unrestricted build role ->
    // Turn 2 MUST rotate fresh to acct_2, archive foreign1 under switched-out/, and reset root governingIntent!
    currentRole = "build"
    const switched = await switchActiveAccount(storage, "devin", "acct_2")
    await driver.observeAuthEpoch?.(switched.authEpoch)
    const parts2 = await runTurn("turn-2")
    expect(parts2.filter((p) => p.type === "error")).toEqual([])

    const after2 = readSessionBindingDocument(await storage.get(`${ROOT_BINDING_PREFIX}ses_root_acct`))
    expect(after2.kind).toBe("ok")
    const foreign2 = after2.kind === "ok" ? after2.binding.foreignSessionID : ""
    expect(foreign2).not.toBe(foreign1)
    expect(after2.kind === "ok" && after2.binding.kind === "owned-trajectory" ? after2.binding.accountId : undefined).toBe("acct_2")
    const scope2 = after2.kind === "ok" && after2.binding.kind === "owned-trajectory" ? after2.binding.scopePolicy : undefined
    expect(scope2?.posture).toBe("resolved")
    if (scope2?.posture === "resolved") {
      expect(scope2.agent).toBe("build")
      expect(scope2.rules.some((rule) => rule.action === "edit" && rule.effect === "deny")).toBe(false)
    }
    const archivedKeysAfter2 = [...storage.map.keys()].filter((k) => k.startsWith("switched-out/"))
    expect(archivedKeysAfter2.some((k) => k.includes(foreign1))).toBe(true)

    // Delete acct_2 and acct_1 -> active falls back to default (undefined) -> Turn 3 MUST rotate fresh to default
    await removeAccountAndRecordSignOut(storage, "devin", "acct_2")
    const signedOut = await removeAccountAndRecordSignOut(storage, "devin", "acct_1")
    await driver.observeAuthEpoch?.(signedOut.authEpoch)
    await runTurn("turn-3")

    const after3 = readSessionBindingDocument(await storage.get(`${ROOT_BINDING_PREFIX}ses_root_acct`))
    expect(after3.kind).toBe("ok")
    const foreign3 = after3.kind === "ok" ? after3.binding.foreignSessionID : ""
    expect(foreign3).not.toBe(foreign2)
    expect(after3.kind === "ok" && after3.binding.kind === "owned-trajectory" ? after3.binding.accountId : "unexpected").toBeUndefined()
    expect(spawnedAccounts).toContain("acct_1")
    expect(spawnedAccounts).toContain("acct_2")
    expect(spawnedAccounts).toContain(undefined)
  })

  test("per-(cwd, accountId) engine pool serves concurrent turns on distinct accounts without throwing busy-account-engine", async () => {
    const dir = scratchDir("acp29-a1-pool-")
    const storage = memoryStore()
    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_a",
      label: "Account A",
      recordedAt: "2026-12-08T00:00:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })
    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_b",
      label: "Account B",
      recordedAt: "2026-12-08T00:01:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })
    await switchActiveAccount(storage, "devin", "acct_a")

    const turnAGate = makeDeferred<void>()
    const turnAStarted = makeDeferred<void>()
    const spawnedKeys: string[] = []
    const publications = new Set<string>()
    let closedCount = 0
    let seq = 0

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      onCatalogObservation: (doc) => {
        for (const row of doc.updates) {
          if (row.source === "usage_update" && row.accountId !== undefined) publications.add(row.accountId)
        }
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
        complete: true,
      }),
      spawnEngine: async (input) => {
        const tag = input.accountId ?? "default"
        spawnedKeys.push(tag)
        let alive = true
        const engine: HarnessEngine = {
          get alive() { return alive },
          newSession: async () => ({
            sessionId: `for_${tag}_${++seq}`,
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] },
            configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2", options: [{ value: "swe-2", name: "SWE-2" }] }],
          }),
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sessionId) => {
            if (tag === "acct_a") {
              turnAStarted.resolve()
              await turnAGate.promise
            }
            input.events.onUpdate?.(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `ok:${tag}` },
            }, {})
            input.events.onUpdate?.(sessionId, { sessionUpdate: "usage_update", used: tag === "acct_a" ? 500 : 700, size: 30_000 }, {})
            return { stopReason: "end_turn", text: `ok:${tag}`, thoughts: "" }
          },
          cancel: async () => {},
          close: async () => { alive = false; closedCount += 1 },
        }
        return engine
      },
    })
    cleanups.push(() => driver.close())

    const idsA = simulatedNativeIds(devinProfile.provider)
    const promptA = [userMsg("hold-a")]
    // Start Turn A on acct_a and hold it in flight
    const streamA = await driver.doStream({
      prompt: promptA,
      headers: {
        "x-opencode-session-id": "ses_pool_a",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: devinProfile.sentinelModel,
      },
      providerOptions: idsA.providerOptions(promptA),
    })
    const collectA = collect(streamA.stream)
    await turnAStarted.promise

    // While Turn A is busy on acct_a, switch active account to acct_b and run Turn B concurrently
    const switched = await switchActiveAccount(storage, "devin", "acct_b")
    await driver.observeAuthEpoch?.(switched.authEpoch)

    const idsB = simulatedNativeIds(devinProfile.provider)
    const promptB = [userMsg("run-b")]
    const streamB = await driver.doStream({
      prompt: promptB,
      headers: {
        "x-opencode-session-id": "ses_pool_b",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: devinProfile.sentinelModel,
      },
      providerOptions: idsB.providerOptions(promptB),
    })
    const partsB = await collect(streamB.stream)
    // Release Turn A before assertions so cleanup never hangs if an assertion fails
    turnAGate.resolve()
    const partsA = await collectA
    expect(partsB.some((p) => p.type === "error")).toBe(false)
    expect(partsB.some((p) => p.type === "text-delta" && p.delta.includes("ok:acct_b"))).toBe(true)
    expect(partsA.some((p) => p.type === "error")).toBe(false)
    expect(partsA.some((p) => p.type === "text-delta" && p.delta.includes("ok:acct_a"))).toBe(true)

    await runtimeForDriver(driver)?.evidenceQueue
    const evidence = parseCatalogEvidence(await storage.get(catalogEvidenceKey("devin")))
    expect(evidence?.updates.filter((row) => row.source === "usage_update")).toEqual([
      expect.objectContaining({ childSessionID: "ses_pool_b", accountId: "acct_b", authEpoch: switched.authEpoch, contextLimit: { model: "swe-2", tokens: 30_000 } }),
      expect.objectContaining({ childSessionID: "ses_pool_a", accountId: "acct_a", authEpoch: switched.authEpoch - 1, contextLimit: { model: "swe-2", tokens: 30_000 } }),
    ])
    expect(publications).toEqual(new Set(["acct_b", "acct_a"]))
    expect(partsA.find((part) => part.type === "finish")?.usage.inputTokens).toEqual({
      total: 500, noCache: 500, cacheRead: undefined, cacheWrite: undefined,
    })
    expect(partsB.find((part) => part.type === "finish")?.usage.inputTokens).toEqual({
      total: 700, noCache: 700, cacheRead: undefined, cacheWrite: undefined,
    })

    expect(spawnedKeys).toEqual(["acct_a", "acct_b"])
    await driver.close()
    expect(closedCount).toBe(2)
  })
})

describe("ACP-V2-34 interrupted-binding account transition", () => {
  test("pending creation admission pauses under same account but rotates fresh after active-account switch", async () => {
    const dir = scratchDir("acp34-pending-rotate-")
    const storage = memoryStore()
    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_1",
      label: "Work",
      recordedAt: "2026-12-09T00:00:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })
    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_2",
      label: "Personal",
      recordedAt: "2026-12-09T00:01:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })
    await switchActiveAccount(storage, "devin", "acct_1")

    let nextForeign = 0
    let spawnCount = 0
    const promptCalls = new Map<string, number>()
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (ask) => ({ kind: "decided", id: ask.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: {
        channels: [{
          id: "pre-action-interceptor",
          actions: ["*", "edit", "write", "bash", "shell", "subagent"],
          askMediation: "host-owned",
          denyInterception: true,
          evidence: "evidenced pre-action deny and ask interception",
        }],
      },
      spawnEngine: async (input) => {
        spawnCount += 1
        const engineAccount = input.accountId ?? "default"
        let alive = true
        const engine: HarnessEngine = {
          get alive() { return alive },
          newSession: async () => ({
            sessionId: `for_${engineAccount}_${++nextForeign}`,
            modes: {
              currentModeId: "normal",
              availableModes: [
                { id: "normal", name: "Normal" },
                { id: "accept-edits", name: "Accept Edits" },
              ],
            },
          }),
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sessionId) => {
            promptCalls.set(sessionId, (promptCalls.get(sessionId) ?? 0) + 1)
            input.events.onUpdate?.(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `reply:${engineAccount}:${sessionId}` },
            }, {})
            return { stopReason: "end_turn", text: `reply:${engineAccount}:${sessionId}`, thoughts: "" }
          },
          cancel: async () => {},
          close: async () => { alive = false },
        }
        return engine
      },
    })
    cleanups.push(() => driver.close())

    const nativeIds = simulatedNativeIds(devinProfile.provider)
    const promptHistory: LanguageModelV3Message[] = []
    const transcriptHistory: Array<{ readonly id: string; readonly kind: "user" | "assistant"; readonly text: string }> = []
    let turnIdx = 0
    const runTurn = async (prompt: string) => {
      turnIdx += 1
      promptHistory.push(userMsg(prompt))
      const stampOpts = nativeIds.providerOptions(promptHistory, { evidence: "verified" })
      const provOpts = stampOpts?.[devinProfile.provider]
      const rawStamp = isPlainRecord(provOpts) ? provOpts[NATIVE_CONSUMED_KEY] : undefined
      if (isPlainRecord(rawStamp)) {
        const rows = rawStamp["rows"]
        const latestRow = Array.isArray(rows) ? rows.at(-1) : undefined
        const latestId = isPlainRecord(latestRow) && typeof latestRow["id"] === "string" ? latestRow["id"] : `msg_${turnIdx}`
        transcriptHistory.push({ id: latestId, kind: "user", text: prompt })
        Reflect.set(rawStamp, "history", transcriptHistory.map((h) => ({ ...h })))
      }
      const res = await driver.doStream({
        prompt: [...promptHistory],
        headers: {
          "x-opencode-session-id": "ses_root_pend",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: devinProfile.sentinelModel,
        },
        providerOptions: stampOpts,
      })
      return collect(res.stream)
    }
    const bindingKey = `${ROOT_BINDING_PREFIX}ses_root_pend`

    const parts1 = await runTurn("turn-1")
    expect(parts1.filter((p) => p.type === "error")).toEqual([])
    const after1 = readSessionBindingDocument(await storage.get(bindingKey))
    expect(after1.kind).toBe("ok")
    const foreign1 = after1.kind === "ok" ? after1.binding.foreignSessionID : ""

    // Simulate an interrupted creation admission: marker persisted, terminal outcome never landed.
    expect(after1.kind).toBe("ok")
    if (after1.kind !== "ok") throw new Error("expected bound trajectory after turn 1")
    Reflect.set(after1.binding, "creationAdmission", "pending")
    await storage.set(bindingKey, after1.binding)

    // Same account: the interrupted binding still pauses with no foreign effects.
    const partsSame = await runTurn("turn-2-same-account")
    const sameErrors = partsSame.filter((p) => p.type === "error")
    expect(sameErrors.length).toBeGreaterThan(0)
    const sameMessages = sameErrors.map((p) => (p.type === "error" ? String(p.error instanceof Error ? p.error.message : p.error) : "")).join("\n")
    expect(sameMessages).toContain("creation admission never completed")

    // Corrupt/missing auth evidence resolves to no account and must NOT count
    // as a switch: the pause holds, with zero prompt/load on the old session
    // and no fresh engine spawn.
    const promptCallsBefore = promptCalls.get(foreign1) ?? 0
    const spawnsBefore = spawnCount
    const savedAuth = await storage.get("auth-state/devin")
    storage.map.set("auth-state/devin", { bogus: true })
    const partsCorrupt = await runTurn("turn-corrupt-auth")
    const corruptMessages = partsCorrupt
      .filter((p) => p.type === "error")
      .map((p) => (p.type === "error" ? String(p.error instanceof Error ? p.error.message : p.error) : ""))
      .join("\n")
    expect(corruptMessages).toContain("creation admission never completed")
    expect(promptCalls.get(foreign1) ?? 0).toBe(promptCallsBefore)
    expect(spawnCount).toBe(spawnsBefore)
    const restoredAuth = parseAuthState(savedAuth)
    if (restoredAuth !== undefined) await storage.set("auth-state/devin", restoredAuth)

    // Active-account switch: rotate to a fresh acct_2 trajectory instead of pausing forever.
    const switched = await switchActiveAccount(storage, "devin", "acct_2")
    await driver.observeAuthEpoch?.(switched.authEpoch)
    const parts2 = await runTurn("turn-3-switched")
    expect(parts2.filter((p) => p.type === "error")).toEqual([])

    const after2 = readSessionBindingDocument(await storage.get(bindingKey))
    expect(after2.kind).toBe("ok")
    const foreign2 = after2.kind === "ok" ? after2.binding.foreignSessionID : ""
    expect(foreign2).not.toBe(foreign1)
    expect(after2.kind === "ok" && after2.binding.kind === "owned-trajectory" ? after2.binding.accountId : undefined).toBe("acct_2")
  })
})

describe("ACP-V2-29 A-2 & A-3: Per-account authStatus, non-blocking external /connect, sync cache, and scoped engine-auth", () => {
  test("parseAuthState supports additive authStatus; new /connect external account starts pending-login without stamping global signed-in or blocking reconcileAll", async () => {
    const legacy = parseAuthState({
      v: 1,
      harness: "devin",
      state: "signed-in",
      recordedAt: "2026-12-08T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct_old",
      accounts: [{ accountId: "acct_old", label: "Legacy", recordedAt: "2026-12-08T00:00:00.000Z", ownership: { kind: "steward-local" } }],
    })
    expect(legacy).toBeDefined()
    const pendingParsed = parseAuthState({
      v: 1,
      harness: "devin",
      state: "signed-out",
      recordedAt: "2026-12-08T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct_ext",
      accounts: [{
        accountId: "acct_ext",
        label: "Ext",
        recordedAt: "2026-12-08T00:00:00.000Z",
        oauthBinaryKind: "external",
        authStatus: "pending-login",
        ownership: { kind: "steward-local" },
      }],
    })
    expect(pendingParsed?.accounts?.[0]?.authStatus).toBe("pending-login")

    const dir = scratchDir("acp29-a2-external-")
    const storage = memoryStore()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", homedir: dir, env: { HOME: dir } })
    const settingsStore = createProviderSettingsStore({
      storage,
      osEnv,
      activeProjectDirectory: dir,
      knownHarnessIds: ["devin"],
      secretStore: createMemorySecretStore(),
    })
    const accountsRoot = join(dir, "accounts")
    let probeCalls = 0
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile],
      storage,
      settingsStore,
      cwd: dir,
      resolveBinary: () => "/opt/bin/devin",
      onAuthChanged: async () => {},
      accountsRoot,
      osEnv,
      probeManualAuth: async () => { probeCalls += 1 },
    })
    cleanups.push(() => oauth.dispose())

    const mock = createMockIntegration()
    const credId = makeCredentialID("cred_ext_global")
    mock.connectionsByProvider.set("devin", [
      { type: "credential", id: credId, label: "Global CLI", method: "external" },
    ])
    mock.activeByProvider.set("devin", credId)
    const extGlobalCred: ResolvedCredential = {
      type: "external",
      methodID: makeExternalMethodID("cli-session"),
      metadata: { isolatedProfile: "global" },
    }
    mock.resolvedByCredId.set(credId, extGlobalCred)

    const bridge = await createNativeIntegrationBridge({
      profiles: [devinProfile],
      integration: mock.integration,
      storage,
      settingsStore,
      oauth,
      resolveBinary: () => "/opt/bin/devin",
      onReconciled: async () => {},
      osEnv,
    })
    cleanups.push(() => bridge.dispose())

    await bridge.reconcileAll()
    // Non-blocking startup: zero CLI probes executed during reconcileAll
    expect(probeCalls).toBe(0)
    const doc = await readAuthState(storage, "devin")
    expect(doc?.state).toBe("signed-out")
    expect(doc?.accounts?.length).toBe(1)
    expect(doc?.accounts?.[0]?.authStatus).toBe("pending-login")
    expect(doc?.accounts?.[0]?.accountDir).toBeUndefined()
    expect(existsSync(join(accountsRoot, "devin"))).toBe(false)
  })

  test("accountLaunchCache refreshes synchronously inside the serialized auth lock and reconcileAll aligns deterministically with connection.active", async () => {
    const dir = scratchDir("acp29-a3-synccache-")
    const storage = memoryStore()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", homedir: dir, env: { HOME: dir } })
    const settingsStore = createProviderSettingsStore({
      storage,
      osEnv,
      activeProjectDirectory: dir,
      knownHarnessIds: ["devin"],
      secretStore: createMemorySecretStore(),
    })
    const accountsRoot = join(dir, "accounts")
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile],
      storage,
      settingsStore,
      cwd: dir,
      resolveBinary: () => "/opt/bin/devin",
      onAuthChanged: async () => {},
      accountsRoot,
      osEnv,
    })
    cleanups.push(() => oauth.dispose())

    const mock = createMockIntegration()
    const credA = makeCredentialID("cred_dev_a")
    const credB = makeCredentialID("cred_dev_b")
    mock.connectionsByProvider.set("devin", [
      { type: "credential", id: credA, label: "Devin A", method: "key" },
      { type: "credential", id: credB, label: "Devin B", method: "key" },
    ])
    mock.activeByProvider.set("devin", credB)
    mock.resolvedByCredId.set(credA, { type: "key", key: "ws-key-a" })
    mock.resolvedByCredId.set(credB, { type: "key", key: "ws-key-b" })

    // Seed Steward with a conflicting active local account before reconcileAll
    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_local_stale",
      label: "Local",
      recordedAt: "2026-12-08T00:00:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })

    let bridgeRef: Awaited<ReturnType<typeof createNativeIntegrationBridge>> | undefined
    const cache = createAccountLaunchCache({
      profiles: [devinProfile],
      osEnv,
      settingsStore,
      accountsRootFor: (h) => oauth.accountsRootFor(h),
      baseLaunchFor: () => ({ optionBin: "/opt/bin/devin" }),
      effectiveBinaryFor: () => "agy",
      resolvedConnectEnv: (h, id) => bridgeRef?.resolvedAccountEnv(h, id),
    })

    // Hold Stage 4 onReconciled to prove cache was already synced BEFORE Stage 4 runs!
    const observedDuringStage4: { activeId?: string; key?: string } = {}
    const bridge = await createNativeIntegrationBridge({
      profiles: [devinProfile],
      integration: mock.integration,
      storage,
      settingsStore,
      oauth,
      resolveBinary: () => "/opt/bin/devin",
      syncLaunchCache: (harnessId, doc) => cache.syncFromAuthState(harnessId, doc),
      onReconciled: async (harnessId) => {
        const activeId = cache.activeAccountId(harnessId)
        observedDuringStage4.activeId = activeId
        observedDuringStage4.key = activeId === undefined ? undefined : cache.extraEnvFor(harnessId, activeId).WINDSURF_API_KEY
      },
      osEnv,
    })
    bridgeRef = bridge
    cleanups.push(() => bridge.dispose())

    await bridge.reconcileAll()
    const doc = await readAuthState(storage, "devin")
    const acctB = doc?.accounts?.find((a) => connectCredentialIdOf(a) === credB)
    expect(acctB).toBeDefined()
    // Deterministic alignment with ctx.integration.connection.active (credB), no split-brain!
    expect(doc?.activeAccountId).toBe(acctB!.accountId)
    // Cache was ALREADY synchronously populated inside the lock before Stage 4 ran!
    expect(observedDuringStage4.activeId).toBe(acctB!.accountId)
    expect(observedDuringStage4.key).toBe("ws-key-b")
  })

  test("engine-auth scopes auth failures strictly to failing accountId, preserves sibling verified account, reports/clears connection.status, and never falls back to ambient CLI", async () => {
    const dir = scratchDir("acp29-a3-scoped-auth-")
    const storage = memoryStore()
    await addOrActivateAccount(storage, "antigravity", {
      accountId: "acct_bad",
      label: "Broken Acct",
      recordedAt: "2026-12-08T00:00:00.000Z",
      accountDir: "acct_bad",
      oauthBinaryKind: "agy-cli",
      ownership: { kind: "opencode-connect", credentialId: "cred_bad" },
    })
    await addOrActivateAccount(storage, "antigravity", {
      accountId: "acct_good",
      label: "Healthy Acct",
      recordedAt: "2026-12-08T00:01:00.000Z",
      accountDir: "acct_good",
      oauthBinaryKind: "agy-cli",
      ownership: { kind: "opencode-connect", credentialId: "cred_good" },
    })
    await switchActiveAccount(storage, "antigravity", "acct_bad")

    const reportedStatuses: Array<{
      readonly harnessId: string
      readonly accountId: string
      readonly status: { readonly status: "needs_auth"; readonly message: string } | undefined
    }> = []
    const seenSpawnAccountIds: Array<string | undefined> = []
    let failAcctBad = true

    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
        complete: true,
      }),
      onAccountAuthStatus: async (harnessId, accountId, status) => {
        reportedStatuses.push({ harnessId, accountId, status })
      },
      spawnEngine: async (input) => {
        seenSpawnAccountIds.push(input.accountId)
        const acct = input.accountId
        let alive = true
        const engine: HarnessEngine = {
          get alive() { return alive },
          newSession: async () => {
            if (acct === "acct_bad" && failAcctBad) {
              throw new AcpError(-32000, "Authentication required", undefined, "session/new", antigravityProfile.dialect, {
                failureClass: "auth",
                retryable: false,
              })
            }
            return {
              sessionId: `for_${acct ?? "default"}`,
              modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
            }
          },
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sessionId) => {
            input.events.onUpdate?.(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `ok:${acct ?? "default"}` },
            }, {})
            return { stopReason: "end_turn", text: `ok:${acct ?? "default"}`, thoughts: "" }
          },
          cancel: async () => {},
          close: async () => { alive = false },
        }
        return engine
      },
    })
    cleanups.push(() => driver.close())

    const runTurn = async (sesId: string, prompt: string) => {
      const ids = simulatedNativeIds(antigravityProfile.provider)
      const msgs = [userMsg(prompt)]
      const res = await driver.doStream({
        prompt: msgs,
        headers: {
          "x-opencode-session-id": sesId,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: antigravityProfile.sentinelModel,
        },
        providerOptions: ids.providerOptions(msgs),
      })
      return collect(res.stream)
    }

    // 1. Auth error on acct_bad marks ONLY acct_bad auth-failed, keeps acct_good verified + doc.state signed-in
    const errParts = await runTurn("ses_bad_1", "hello")
    expect(errParts.some((p) => p.type === "error")).toBe(true)
    const docAfterErr = await readAuthState(storage, "antigravity")
    expect(docAfterErr?.state).toBe("signed-in")
    expect(docAfterErr?.accounts?.find((a) => a.accountId === "acct_bad")?.authStatus).toBe("auth-failed")
    expect(docAfterErr?.accounts?.find((a) => a.accountId === "acct_good")?.authStatus ?? "verified").toBe("verified")
    expect(reportedStatuses.some((r) => r.accountId === "acct_bad" && r.status?.status === "needs_auth")).toBe(true)

    // 2. Retrying while acct_bad is still active MUST STILL target acct_bad (NEVER silently fall back to ambient CLI undefined!)
    failAcctBad = false
    const okParts = await runTurn("ses_bad_2", "retry-after-relogin")
    expect(okParts.some((p) => p.type === "error")).toBe(false)
    expect(seenSpawnAccountIds).toEqual(["acct_bad", "acct_bad"])
    // Confirmed turn flips acct_bad back to verified and clears connection.status!
    const docAfterRecover = await readAuthState(storage, "antigravity")
    expect(docAfterRecover?.accounts?.find((a) => a.accountId === "acct_bad")?.authStatus).toBe("verified")
    expect(reportedStatuses.at(-1)).toEqual({ harnessId: "antigravity", accountId: "acct_bad", status: undefined })
  })
})

describe("ACP-V2-29 A-4, A-5, A-6 & A-7: Copy-Command env+args, per-harness auth/isolation fixes, TUI/GUI controls & >2.4.6 compat", () => {
  test("A-4: Copy-Command includes full isolation env vars AND extraArgs across harnesses", async () => {
    const dir = scratchDir("acp29-a4-copycmd-")
    const storage = memoryStore()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", homedir: dir, env: { HOME: dir } })
    const settingsStore = createProviderSettingsStore({
      storage,
      osEnv,
      activeProjectDirectory: dir,
      knownHarnessIds: ["cursor", "claude-acp", "github-copilot", "antigravity", "devin"],
      secretStore: createMemorySecretStore(),
    })
    const accountsRoot = join(dir, "accounts")
    const oauth = createOAuthIntegrationController({
      profiles: [cursorProfile, claudeAcpProfile, githubCopilotProfile, antigravityProfile, devinProfile],
      storage,
      settingsStore,
      cwd: dir,
      resolveBinary: (id) =>
        id === "antigravity" ? "/usr/local/bin/agy"
        : id === "github-copilot" ? "/usr/local/bin/copilot"
        : id === "cursor" ? "/usr/local/bin/cursor-agent"
        : id === "devin" ? "/usr/local/bin/devin"
        : "/usr/local/bin/claude-agent-acp",
      onAuthChanged: async () => {},
      accountsRoot,
      osEnv,
    })
    cleanups.push(() => oauth.dispose())

    const cursorStart = await oauth.start({ harnessId: "cursor", methodId: "command", isolatedProfile: true })
    expect(cursorStart.copyCommand).toContain("GROK_HOME=")
    expect(cursorStart.copyCommand).toContain("XDG_CONFIG_HOME=")
    expect(cursorStart.copyCommand).toContain("XDG_DATA_HOME=")
    expect(cursorStart.copyCommand).toContain("login")

    const claudeStart = await oauth.start({ harnessId: "claude-acp", methodId: "command", isolatedProfile: true })
    expect(claudeStart.copyCommand).toContain("CLAUDE_CONFIG_DIR=")
    expect(claudeStart.copyCommand).toContain("claude auth login")

    const copilotStart = await oauth.start({ harnessId: "github-copilot", methodId: "command", isolatedProfile: true })
    expect(copilotStart.copyCommand).toContain("COPILOT_HOME=")
    expect(copilotStart.copyCommand).toContain("XDG_CONFIG_HOME=")
    expect(copilotStart.copyCommand).toContain("XDG_DATA_HOME=")
    expect(copilotStart.copyCommand).toContain("copilot login")
    expect(copilotStart.copyCommand).not.toContain("auth login")
    expect(copilotStart.instructions).toMatch(/Keychain/i)

    const agyStart = await oauth.start({ harnessId: "antigravity", methodId: "command", isolatedProfile: true })
    expect(agyStart.copyCommand).toContain("--gemini-dir")
    expect(agyStart.copyCommand).toContain("acp")
    expect(agyStart.copyCommand).toContain("--login")
    expect(agyStart.copyCommand).not.toContain("auth login")
    expect(agyStart.instructions).toMatch(/Keychain/i)

    const devinStart = await oauth.start({ harnessId: "devin", methodId: "command", isolatedProfile: true })
    expect(devinStart.copyCommand).toContain("XDG_CONFIG_HOME=")
    expect(devinStart.copyCommand).toContain("XDG_DATA_HOME=")
    expect(devinStart.copyCommand).toContain("auth login")
    expect(devinStart.copyCommand).not.toContain("--process-model")
  })

  test("A-5 & A-6: Devin WINDSURF_API_KEY + --process-model in-process, Antigravity isolated settings.json + agy acp --login, Copilot login/logout, Cursor binary-aware single key, Claude label", async () => {
    // Devin
    expect(devinProfile.accountIsolation?.canonicalEnvVar).toBe("WINDSURF_API_KEY")
    expect(devinProfile.accountIsolation?.envVars).toEqual(["WINDSURF_API_KEY", "DEVIN_API_KEY"])
    expect(canonicalApiKeyVar(devinProfile)).toBe("WINDSURF_API_KEY")
    const scrubbedDevin = scrubSpawnEnv({
      PATH: "/usr/bin",
      DEVIN_MODEL: "swe-2",
      WINDSURF_API_KEY: testToken("ws", "-secret"),
      DEVIN_API_KEY: testToken("dv", "-secret"),
      OPENAI_API_KEY: testToken("should", "-strip"),
    }, devinDialect)
    expect(scrubbedDevin.DEVIN_MODEL).toBe("swe-2")
    expect(scrubbedDevin.WINDSURF_API_KEY).toBeUndefined()
    expect(scrubbedDevin.DEVIN_API_KEY).toBeUndefined()
    expect(scrubbedDevin.OPENAI_API_KEY).toBeUndefined()
    const devinMount = resolveIsolatedAccountMount({ harnessId: "devin", accountDir: "/tmp/devin-acct-1", platform: "darwin" })
    expect(devinMount.ok).toBe(true)
    if (devinMount.ok) {
      expect(devinMount.extraArgs).toEqual(["--process-model", "in-process"])
    }

    // Antigravity manual sign-in command & isolated API-key settings.json
    expect(await resolveManualSignInCommand(antigravityProfile, "/usr/local/bin/agy", "darwin")).toEqual([
      "/usr/local/bin/agy",
      "acp",
      "--login",
    ])
    expect(await resolveManualSignInCommand(antigravityProfile, null, "darwin")).toEqual(["agy", "acp", "--login"])

    const dir = scratchDir("acp29-a5-harnesses-")
    const fakeHome = join(dir, "home")
    const storage = memoryStore()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", homedir: fakeHome, env: { HOME: fakeHome } })
    const settingsStore = createProviderSettingsStore({
      storage,
      osEnv,
      activeProjectDirectory: dir,
      knownHarnessIds: ["antigravity", "cursor", "claude-acp", "github-copilot"],
      secretStore: createMemorySecretStore(),
    })
    const accountsRoot = join(dir, "accounts")
    const oauth = createOAuthIntegrationController({
      profiles: [antigravityProfile, cursorProfile, claudeAcpProfile, githubCopilotProfile],
      storage,
      settingsStore,
      cwd: dir,
      resolveBinary: () => "/usr/local/bin/agy",
      probeManualAuth: async () => {},
      onAuthChanged: async () => {},
      accountsRoot,
      osEnv,
    })
    cleanups.push(() => oauth.dispose())

    // Antigravity API-key ALWAYS isolates --gemini-dir and writes <accountDir>/antigravity-acp/settings.json without touching ~/.gemini
    const agyKeyStart = await oauth.start({
      harnessId: "antigravity",
      methodId: "api-key",
      apiKey: testToken("gem-secret", "-1"),
      isolatedProfile: false,
    })
    expect(agyKeyStart.status).toBe("signed-in")
    const agyDoc = await readAuthState(storage, "antigravity")
    const agyAcctDir = agyDoc?.accounts?.[0]?.accountDir
    expect(agyAcctDir).toBeDefined()
    const settingsJsonPath = join(accountsRoot, "antigravity", agyAcctDir!, "antigravity-acp", "settings.json")
    expect(existsSync(settingsJsonPath)).toBe(true)
    expect(JSON.parse(readFileSync(settingsJsonPath, "utf8"))).toEqual({ modelProvider: "gemini" })
    expect(existsSync(join(fakeHome, ".gemini"))).toBe(false)

    // Copilot login/logout
    expect(await resolveManualSignInCommand(githubCopilotProfile, "/usr/local/bin/copilot", "darwin")).toEqual([
      "/usr/local/bin/copilot",
      "login",
    ])
    expect(githubCopilotProfile.copy.signOut).toBe("copilot logout")

    // Cursor API-key resolves binary-aware single key (grok -> XAI_API_KEY, cursor-agent -> CURSOR_API_KEY)
    const cursorKeyStart = await oauth.start({
      harnessId: "cursor",
      methodId: "api-key",
      apiKey: testToken("cur-xai", "-secret"),
      label: "Cursor Key",
    })
    const cursorAcctId = cursorKeyStart.account!.accountId
    let activeCursorBin = "/usr/local/bin/grok"
    const cache = createAccountLaunchCache({
      profiles: [cursorProfile],
      osEnv,
      settingsStore,
      accountsRootFor: (h) => oauth.accountsRootFor(h),
      baseLaunchFor: () => ({ optionBin: activeCursorBin }),
      effectiveBinaryFor: () => activeCursorBin,
      resolvedConnectEnv: () => undefined,
    })
    await cache.syncFromAuthState("cursor", await readAuthState(storage, "cursor"))
    const grokEnv = cache.extraEnvFor("cursor", cursorAcctId)
    expect(grokEnv.CURSOR_API_KEY).toBeUndefined()
    expect(grokEnv.XAI_API_KEY).toBe("cur-xai-secret")

    activeCursorBin = "/usr/local/bin/cursor-agent"
    const cursorAgentEnv = cache.extraEnvFor("cursor", cursorAcctId)
    expect(cursorAgentEnv.CURSOR_API_KEY).toBe("cur-xai-secret")
    expect(cursorAgentEnv.XAI_API_KEY).toBeUndefined()

    // Claude-ACP external method label names `claude auth login`, not `claude-agent-acp`
    const mock = createMockIntegration()
    const bridge = await createNativeIntegrationBridge({
      profiles: [claudeAcpProfile, antigravityProfile, devinProfile],
      integration: mock.integration,
      storage,
      settingsStore,
      oauth,
      resolveBinary: () => "/usr/local/bin/agy",
      onReconciled: async () => {},
      osEnv,
    })
    cleanups.push(() => bridge.dispose())

    const claudeExternal = mock.methods.find(
      (m) => m.integrationID === claudeAcpProfile.provider && m.method.type === "external",
    )
    expect(claudeExternal?.method.type).toBe("external")
    if (claudeExternal?.method.type === "external") {
      expect(claudeExternal.method.label).toContain("claude auth login")
      expect(claudeExternal.method.label).not.toContain("claude-agent-acp")
    }
  })

  test("A-7: isolatedProfileForm uses type:'string' with global/isolated options (accepting legacy booleans) and OAuth registration has zero revoke hook while credential.removed runs Antigravity acpLogout", async () => {
    const dir = scratchDir("acp29-a7-compat-")
    const storage = memoryStore()
    const osEnv = resolveCrossOsEnv({ platform: "linux", homedir: dir, env: { HOME: dir } })
    const settingsStore = createProviderSettingsStore({
      storage,
      osEnv,
      activeProjectDirectory: dir,
      knownHarnessIds: ["antigravity", "devin"],
      secretStore: createMemorySecretStore(),
    })
    const accountsRoot = join(dir, "accounts")
    const logoutArgvs: Array<readonly string[]> = []
    const oauth = createOAuthIntegrationController({
      profiles: [antigravityProfile, devinProfile],
      storage,
      settingsStore,
      cwd: dir,
      resolveBinary: (id) => (id === "antigravity" ? "/usr/local/bin/agy" : "/usr/local/bin/devin"),
      onAuthChanged: async () => {},
      accountsRoot,
      osEnv,
      runAcpLogout: async ({ argv }) => { logoutArgvs.push(argv) },
    })
    cleanups.push(() => oauth.dispose())

    const mock = createMockIntegration()
    const bridge = await createNativeIntegrationBridge({
      profiles: [antigravityProfile, devinProfile],
      integration: mock.integration,
      storage,
      settingsStore,
      oauth,
      resolveBinary: (id) => (id === "antigravity" ? "/usr/local/bin/agy" : "/usr/local/bin/devin"),
      onReconciled: async () => {},
      osEnv,
    })
    cleanups.push(() => bridge.dispose())

    // 1. OAuth method has NO revoke hook (OpenCode >2.4.6 removed revoke)
    const agyOAuth = mock.methods.find(
      (m) => m.integrationID === antigravityProfile.provider && m.method.type === "oauth",
    )
    expect(agyOAuth).toBeDefined()
    expect(agyOAuth !== undefined && "revoke" in agyOAuth).toBe(false)

    // 2. isolatedProfile form field is type: "string" with isolated/global options
    const devinKey = mock.methods.find(
      (m) => m.integrationID === devinProfile.provider && m.method.type === "key",
    )
    expect(devinKey?.method.type).toBe("key")
    if (devinKey?.method.type === "key") {
      const field = devinKey.method.form?.[0]
      expect(field?.key).toBe("isolatedProfile")
      expect(field?.type).toBe("string")
      if (field?.type === "string") {
        expect(field.options?.map((o) => o.value)).toEqual(["isolated", "global"])
      }
    }

    // 3. Legacy boolean AND new string answers both parse cleanly
    const credStrIso = makeCredentialID("cred_str_iso")
    const credBoolIso = makeCredentialID("cred_bool_iso")
    const credStrGlobal = makeCredentialID("cred_str_global")
    mock.connectionsByProvider.set("devin", [
      { type: "credential", id: credStrIso, label: "Str Iso", method: "key" },
      { type: "credential", id: credBoolIso, label: "Bool Iso", method: "key" },
      { type: "credential", id: credStrGlobal, label: "Str Global", method: "key" },
    ])
    const strIsoCred: ResolvedCredential = Object.assign({ type: "key" as const, key: "k1" }, { configuration: { isolatedProfile: "isolated" } })
    const strGlobalCred: ResolvedCredential = Object.assign({ type: "key" as const, key: "k3" }, { configuration: { isolatedProfile: "global" } })
    mock.resolvedByCredId.set(credStrIso, strIsoCred)
    mock.resolvedByCredId.set(credBoolIso, { type: "key", key: "k2", metadata: { isolatedProfile: true } })
    mock.resolvedByCredId.set(credStrGlobal, strGlobalCred)
    await bridge.reconcileHarness("devin")
    const devinDoc = await readAuthState(storage, "devin")
    expect(devinDoc?.accounts?.find((a) => connectCredentialIdOf(a) === credStrIso)?.accountDir).toBeDefined()
    expect(devinDoc?.accounts?.find((a) => connectCredentialIdOf(a) === credBoolIso)?.accountDir).toBeDefined()
    expect(devinDoc?.accounts?.find((a) => connectCredentialIdOf(a) === credStrGlobal)?.accountDir).toBeUndefined()

    // 4. Antigravity credential.removed triggers acpLogout + removes accountDir cleanly without revoke hook
    const agyCred = makeCredentialID("cred_agy_oauth")
    mock.connectionsByProvider.set("antigravity", [
      { type: "credential", id: agyCred, label: "Agy OAuth", method: "oauth" },
    ])
    mock.resolvedByCredId.set(agyCred, {
      type: "oauth",
      methodID: makeExternalMethodID("oauth-personal"),
      refresh: "steward-managed",
      access: "acct_agy_1",
      expires: 4_102_444_800_000,
      metadata: { stewardAccountId: "acct_agy_1", isolatedProfile: "isolated", oauthBinaryKind: "agy-cli" },
    })
    await bridge.reconcileHarness("antigravity")
    const agyBeforeRemove = await readAuthState(storage, "antigravity")
    const agyRemovedDir = agyBeforeRemove?.accounts?.[0]?.accountDir
    expect(agyRemovedDir).toBeDefined()
    expect(existsSync(join(accountsRoot, "antigravity", agyRemovedDir!))).toBe(true)

    mock.connectionsByProvider.set("antigravity", [])
    mock.resolvedByCredId.delete(agyCred)
    await bridge.handleEvent({
      type: "credential.removed",
      data: { integrationID: "antigravity", credentialID: agyCred },
    })
    expect(logoutArgvs.length).toBe(1)
    expect(logoutArgvs[0]).toContain("--gemini-dir")
    expect(existsSync(join(accountsRoot, "antigravity", agyRemovedDir!))).toBe(false)
  })

  test("A-4 TUI state: passes label + isolatedProfile on auth.start and manages granular permission denies via STEWARD_PROVIDER_RPC", async () => {
    const dir = scratchDir("acp29-a4-tui-")
    const storage = memoryStore()
    const denyStore = createGranularDenyKvStore(storage)
    const savedDeny = await denyStore.record({
      harnessId: "devin",
      projectRoot: dir,
      accountId: "acct_1",
      action: "bash",
      resource: "rm -rf /tmp/x",
    })
    expect(savedDeny).toBeDefined()
    const savedDenyId = savedDeny!.id
    const authStartCalls: Array<Record<string, unknown>> = []
    const clearedIds: string[] = []
    let clearedAllCount = 0

    const devinSummary: ProviderSummaryView = {
      harnessId: "devin",
      providerId: "devin",
      displayName: "Devin",
      version: "3000.16.16",
      enabled: true,
      binaryPath: null,
      detectedBinaryPath: "/usr/local/bin/devin",
      bridgeMode: true,
      authKind: "command",
      authStatus: "signed-in",
      accounts: [
        { accountId: "acct_1", label: "Work", active: true, recordedAt: "2026-12-08T00:00:00.000Z", ownership: "steward-local" },
        { accountId: "acct_2", label: "Alt", active: false, recordedAt: "2026-12-08T00:01:00.000Z", ownership: "steward-local" },
      ],
      env: [],
    }

    const promptAnswers: Array<string | undefined> = ["My Key Label", "sk-new-key"]
    const selectAnswers: unknown[] = ["start-key", true, { kind: "clear-one", id: savedDenyId }, { kind: "clear-all" }]

    const mockRpc = {
      "providers.list": async () => ({ hostLabel: "local", lastCheckedAt: null, providers: [devinSummary] }),
      "providers.auth.start": async (input: Record<string, unknown>) => {
        authStartCalls.push(input)
        return { attemptId: "a1", harnessId: "devin", mode: "key" as const, status: "signed-in" as const }
      },
      "providers.permissions.listDenies": async (): Promise<{ readonly denies: readonly ProviderPermissionDenyView[] }> => ({
        denies: await denyStore.list({ harnessId: "devin" }),
      }),
      "providers.permissions.clearDeny": async (input: { readonly id: string }) => {
        clearedIds.push(input.id)
        return { removed: await denyStore.clear(input.id) }
      },
      "providers.permissions.clearAllDenies": async (input: { readonly harnessId?: string }) => {
        const count = await denyStore.clearAll(input)
        clearedAllCount += count
        return { removedCount: count }
      },
      events: { on: () => () => {} },
    }

    let tcRef: ReturnType<typeof createTestContext> | undefined
    const setup = await testRender(() => {
      tcRef = createTestContext(useRenderer(), dir, {
        client: {
          rpc: (def: unknown) => {
            if (def !== STEWARD_PROVIDER_RPC) throw new Error("unexpected rpc")
            return mockRpc
          },
        },
        promptAnswer: () => promptAnswers.shift(),
        confirmAnswer: true,
      })
      return null
    }, { width: 100, height: 30 })
    cleanups.push(async () => { setup.renderer.destroy() })
    const tc = tcRef!
    const origSelect = tc.context.ui.dialog.select
    Reflect.set(tc.context.ui.dialog, "select", async () => selectAnswers.shift())
    cleanups.push(async () => { Reflect.set(tc.context.ui.dialog, "select", origSelect) })

    const state = createProvidersTuiState(tc.context, () => {})
    cleanups.push(async () => state.dispose())

    await state.refresh()
    await state.manageAuth()
    expect(authStartCalls.length).toBe(1)
    expect(authStartCalls[0]?.label).toBe("My Key Label")
    expect(authStartCalls[0]?.isolatedProfile).toBe(true)

    // Verify managePermissionDenies exists and clears entries via RPC
    const manageDenies = Reflect.get(state, "managePermissionDenies")
    expect(typeof manageDenies).toBe("function")
    if (typeof manageDenies === "function") {
      await Reflect.apply(manageDenies, state, [])
      expect(clearedIds).toEqual([savedDenyId])
      await denyStore.record({
        harnessId: "devin",
        projectRoot: dir,
        accountId: "acct_1",
        action: "bash",
        resource: "rm -rf /tmp/y",
      })
      await Reflect.apply(manageDenies, state, [])
      expect(clearedAllCount).toBe(1)
    }
  })
})

describe("Review remediation [B-5, B-6]: Engine startup close leak & settled-turn auth attribution", () => {
  test("[B-5] in-flight spawnEngine resolving after driver.close() closes the spawned session instead of leaking", async () => {
    const dir = scratchDir("acp29-b5-spawn-leak-")
    const storage = memoryStore()
    const spawnStarted = makeDeferred<void>()
    const spawnGate = makeDeferred<HarnessEngine>()
    let closeCalls = 0
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
        complete: true,
      }),
      spawnEngine: async () => {
        spawnStarted.resolve()
        return spawnGate.promise
      },
    })
    cleanups.push(() => driver.close())

    const ids = simulatedNativeIds(devinProfile.provider)
    const prompt = [userMsg("hello")]
    const streamRes = await driver.doStream({
      prompt,
      headers: {
        "x-opencode-session-id": "ses_b5_leak",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: devinProfile.sentinelModel,
      },
      providerOptions: ids.providerOptions(prompt),
    })
    const collected = collect(streamRes.stream)
    await spawnStarted.promise

    await driver.close()
    let alive = true
    spawnGate.resolve({
      get alive() { return alive },
      newSession: async () => ({ sessionId: "leaked-1", modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
      loadSession: async () => ({}),
      setMode: async () => {},
      setConfigOption: async () => [],
      prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
      cancel: async () => {},
      close: async () => { alive = false; closeCalls += 1 },
    })
    await collected
    await Bun.sleep(20)
    expect(closeCalls).toBe(1)
    expect(alive).toBe(false)
  })

  test("[B-6] settled-turn prompt auth error scopes auth-failed and connection.status to turn.sent.accountId", async () => {
    const dir = scratchDir("acp29-b6-settled-auth-")
    const storage = memoryStore()
    await addOrActivateAccount(storage, "antigravity", {
      accountId: "acct_bad_turn",
      label: "Bad Turn",
      recordedAt: "2026-12-08T00:00:00.000Z",
      accountDir: "acct_bad_turn",
      oauthBinaryKind: "agy-cli",
      ownership: { kind: "opencode-connect", credentialId: "cred_bad_turn" },
    })
    await addOrActivateAccount(storage, "antigravity", {
      accountId: "acct_good_turn",
      label: "Good Turn",
      recordedAt: "2026-12-08T00:01:00.000Z",
      accountDir: "acct_good_turn",
      oauthBinaryKind: "agy-cli",
      ownership: { kind: "opencode-connect", credentialId: "cred_good_turn" },
    })
    await switchActiveAccount(storage, "antigravity", "acct_bad_turn")

    const statuses: Array<{ readonly harnessId: string; readonly accountId: string; readonly status?: { readonly status: string } }> = []
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
        complete: true,
      }),
      onAccountAuthStatus: async (harnessId, accountId, status) => {
        statuses.push({ harnessId, accountId, ...(status === undefined ? {} : { status }) })
      },
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "for_b6_1",
          modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
        }),
        loadSession: async () => ({}),
        setMode: async () => {},
        setConfigOption: async () => [],
        prompt: async () => {
          throw new AcpError(-32000, "Token expired mid-turn", undefined, "session/prompt", antigravityProfile.dialect, {
            failureClass: "auth",
            retryable: false,
          })
        },
        cancel: async () => {},
        close: async () => {},
      }),
    })
    cleanups.push(() => driver.close())

    const ids = simulatedNativeIds(antigravityProfile.provider)
    const prompt = [userMsg("trigger mid-turn auth failure")]
    const res = await driver.doStream({
      prompt,
      headers: {
        "x-opencode-session-id": "ses_b6_auth",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: antigravityProfile.sentinelModel,
      },
      providerOptions: ids.providerOptions(prompt),
    })
    const parts = await collect(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(true)

    const doc = await readAuthState(storage, "antigravity")
    expect(doc?.state).toBe("signed-in")
    expect(doc?.accounts?.find((a) => a.accountId === "acct_bad_turn")?.authStatus).toBe("auth-failed")
    expect(doc?.accounts?.find((a) => a.accountId === "acct_good_turn")?.authStatus ?? "verified").toBe("verified")
    expect(statuses.some((s) => s.accountId === "acct_bad_turn" && s.status?.status === "needs_auth")).toBe(true)
  })
})

describe("Review remediation [M-2, M-6, M-7, m-1]: Account-switch unblocking, rollback/agy-par mount, slot isolation, and signed-out state", () => {
  test("[M-2] account-switch rotates fresh even when prior account session is drift-refused or new model is absent from prior catalog", async () => {
    const dir = scratchDir("acp29-m2-acct-unwedge-")
    const storage = memoryStore()
    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_old",
      label: "Old",
      recordedAt: "2026-12-08T00:00:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })
    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_new",
      label: "New",
      recordedAt: "2026-12-08T00:01:00.000Z",
      oauthBinaryKind: "api-key",
      ownership: { kind: "steward-local" },
    })
    await switchActiveAccount(storage, "devin", "acct_old")

    let seq = 0
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
        complete: true,
      }),
      spawnEngine: async (input) => {
        const acct = input.accountId ?? "default"
        let alive = true
        return {
          get alive() { return alive },
          newSession: async () => ({
            sessionId: `for_${acct}_${++seq}`,
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: acct === "acct_old" ? "swe-old-only" : "swe-new-only",
                options: acct === "acct_old"
                  ? [{ value: "swe-old-only", name: "Old Only" }]
                  : [{ value: "swe-new-only", name: "New Only" }],
              },
            ],
          }),
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sessionId) => {
            input.events.onUpdate?.(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `ok:${acct}:${sessionId}` },
            }, {})
            return { stopReason: "end_turn", text: `ok:${acct}:${sessionId}`, thoughts: "" }
          },
          cancel: async () => {},
          close: async () => { alive = false },
        }
      },
    })
    cleanups.push(() => driver.close())

    const ids = simulatedNativeIds(devinProfile.provider)
    const promptHistory: LanguageModelV3Message[] = []
    const transcriptHistory: Array<{ readonly id: string; readonly kind: "user" | "assistant"; readonly text: string }> = []
    const runTurn = async (text: string, model: string) => {
      promptHistory.push(userMsg(text))
      const stampOpts = ids.providerOptions(promptHistory, { evidence: "verified" })
      const provOpts = stampOpts?.[devinProfile.provider]
      const rawStamp = isPlainRecord(provOpts) ? provOpts[NATIVE_CONSUMED_KEY] : undefined
      if (isPlainRecord(rawStamp)) {
        const rows = rawStamp["rows"]
        const latestRow = Array.isArray(rows) ? rows.at(-1) : undefined
        const latestId = isPlainRecord(latestRow) && typeof latestRow["id"] === "string" ? latestRow["id"] : `msg_${promptHistory.length}`
        transcriptHistory.push({ id: latestId, kind: "user", text })
        Reflect.set(rawStamp, "history", transcriptHistory.map((h) => ({ ...h })))
      }
      const res = await driver.doStream({
        prompt: [...promptHistory],
        headers: {
          "x-opencode-session-id": "ses_m2_unwedge",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: model,
        },
        providerOptions: stampOpts,
      })
      return collect(res.stream)
    }

    // Turn 1 binds on acct_old with swe-old-only
    const p1 = await runTurn("turn-1", "swe-old-only")
    expect(p1.filter((p) => p.type === "error")).toEqual([])
    const b1 = readSessionBindingDocument(await storage.get(`${ROOT_BINDING_PREFIX}ses_m2_unwedge`))
    expect(b1.kind).toBe("ok")
    const foreign1 = b1.kind === "ok" ? b1.binding.foreignSessionID : ""

    // Mark foreign1 refused on acct_old (without wiping refusedForeign) AND switch active account to acct_new with a model absent from acct_old's catalog
    const runtime = runtimeForDriver(driver)!
    await switchActiveAccount(storage, "devin", "acct_new")
    runtime.refusedForeign.set(foreign1, {
      kind: "refused",
      drifts: [{ facet: "model", frozen: "swe-old-only", reported: "drifted" }],
      unverified: [],
    })

    const p2 = await runTurn("turn-2", "swe-new-only")
    expect(p2.filter((p) => p.type === "error")).toEqual([])
    const b2 = readSessionBindingDocument(await storage.get(`${ROOT_BINDING_PREFIX}ses_m2_unwedge`))
    expect(b2.kind).toBe("ok")
    expect(b2.kind === "ok" && b2.binding.kind === "owned-trajectory" ? b2.binding.accountId : undefined).toBe("acct_new")
    expect(b2.kind === "ok" ? b2.binding.foreignSessionID : "").not.toBe(foreign1)

    // Also prove switch to acct_old with an unadvertised model on acct_new's live catalog (non-refused) does NOT pause with unverifiable-switch-target
    await switchActiveAccount(storage, "devin", "acct_old")
    const p3 = await runTurn("turn-3", "swe-old-only")
    expect(p3.filter((p) => p.type === "error")).toEqual([])
    const b3 = readSessionBindingDocument(await storage.get(`${ROOT_BINDING_PREFIX}ses_m2_unwedge`))
    expect(b3.kind).toBe("ok")
    expect(b3.kind === "ok" && b3.binding.kind === "owned-trajectory" ? b3.binding.accountId : undefined).toBe("acct_old")
  })

  test("[M-6] api-key rollback removes secret and dir on failure, bridge dispose cleans allocatedDirs, and agy_acp_server.par Copy-Command carries GEMINI_HOME + AGY_ACP_FORCE_FILE_STORAGE", async () => {
    const dir = scratchDir("acp29-m6-rollback-")
    const osEnv = resolveCrossOsEnv({ platform: "darwin", homedir: dir, env: { HOME: dir } })
    const secretMap = new Map<string, string>()
    const secretStore = {
      get: async (key: string) => secretMap.get(key),
      set: async (key: string, value: string) => { secretMap.set(key, value) },
      remove: async (key: string) => { secretMap.delete(key) },
    }
    const accountsRoot = join(dir, "accounts")

    // 1. api-key start failure rolls back written secret AND allocated accountDir
    const baseStorage = memoryStore()
    let failSet = false
    const failingStorage: NativeDelegationStore = {
      get: (k) => baseStorage.get(k),
      set: async (k, v) => {
        if (failSet && k.startsWith("auth-state/")) throw new Error("kv write failed")
        return baseStorage.set(k, v)
      },
      remove: (k) => baseStorage.remove(k),
    }
    const settingsStore = createProviderSettingsStore({
      storage: baseStorage,
      osEnv,
      activeProjectDirectory: dir,
      knownHarnessIds: ["antigravity", "devin"],
      secretStore,
    })
    const oauth = createOAuthIntegrationController({
      profiles: [antigravityProfile, devinProfile],
      storage: failingStorage,
      settingsStore,
      cwd: dir,
      resolveBinary: (id) => (id === "antigravity" ? "/opt/managed/agy_acp_server.par" : "/usr/local/bin/devin"),
      probeManualAuth: async () => {},
      onAuthChanged: async () => {},
      accountsRoot,
      osEnv,
    })
    cleanups.push(() => oauth.dispose())

    failSet = true
    await expect(
      oauth.start({
        harnessId: "antigravity",
        methodId: "api-key",
        apiKey: testToken("gem-rollback", "-secret"),
        isolatedProfile: true,
      }),
    ).rejects.toThrow("kv write failed")
    expect(secretMap.size).toBe(0)
    const agyAccountsDir = join(accountsRoot, "antigravity")
    const leftoverDirs = existsSync(agyAccountsDir) ? (await import("node:fs/promises")).readdir(agyAccountsDir) : Promise.resolve([])
    expect(await leftoverDirs).toEqual([])
    failSet = false

    // 2. agy_acp_server.par Copy-Command passes runningAgyBinaryKind="agy-par" so GEMINI_HOME + AGY_ACP_FORCE_FILE_STORAGE=1 appear
    const parStart = await oauth.start({ harnessId: "antigravity", methodId: "command", isolatedProfile: true })
    expect(parStart.copyCommand).toContain("GEMINI_HOME=")
    expect(parStart.copyCommand).toContain("AGY_ACP_FORCE_FILE_STORAGE=1")
    await oauth.cancel({ harnessId: "antigravity", attemptId: parStart.attemptId })

    // 3. native-integration-bridge dispose during Stage 1 cleans allocatedDirs before returning
    const mock = createMockIntegration()
    const cred1 = makeCredentialID("cred_m6_1")
    const cred2 = makeCredentialID("cred_m6_2")
    mock.connectionsByProvider.set("devin", [
      { type: "credential", id: cred1, label: "D1", method: "key" },
      { type: "credential", id: cred2, label: "D2", method: "key" },
    ])
    mock.resolvedByCredId.set(cred1, { type: "key", key: testToken("k1", "-m6"), metadata: { isolatedProfile: "isolated" } })
    const secondResolveEntered = makeDeferred<void>()
    const releaseSecondResolve = makeDeferred<void>()
    const origResolve = mock.integration.connection!.resolve!
    const delayedIntegration: NonNullable<NativeIntegrationBridgeDeps["integration"]> = {
      ...mock.integration,
      connection: {
        ...mock.integration.connection!,
        resolve: async (conn: ConnectionInfo) => {
          if (conn.type === "credential" && conn.id === cred2) {
            secondResolveEntered.resolve()
            await releaseSecondResolve.promise
          }
          return origResolve(conn)
        },
      },
    }

    const bridge = await createNativeIntegrationBridge({
      profiles: [devinProfile],
      integration: delayedIntegration,
      storage: baseStorage,
      settingsStore,
      oauth,
      resolveBinary: () => "/usr/local/bin/devin",
      onReconciled: async () => {},
      osEnv,
    })
    const reconcilePromise = bridge.reconcileHarness("devin")
    await secondResolveEntered.promise
    await bridge.dispose()
    releaseSecondResolve.resolve()
    await reconcilePromise
    const devinAccountsDir = join(accountsRoot, "devin")
    const remainingDevinDirs = existsSync(devinAccountsDir)
      ? await (await import("node:fs/promises")).readdir(devinAccountsDir)
      : []
    expect(remainingDevinDirs).toEqual([])
  })

  test("[M-7] attachForeignSession and compaction-sync refuse cross-account engine-slot fallback", async () => {
    const dir = scratchDir("acp29-m7-slot-iso-")
    const storage = memoryStore()
    let bLoadCalls = 0
    let bCompactCalls = 0
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    const engineB: HarnessEngine = {
      alive: true,
      newSession: async () => ({ sessionId: "for_b_1" }),
      loadSession: async () => { bLoadCalls += 1; return {} },
      prompt: async () => { bCompactCalls += 1; return { stopReason: "end_turn", text: "", thoughts: "" } },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }
    const clientB = createV1CanonicalClient(engineB, "devin")
    const sessionB = {
      client: clientB,
      alive: true,
      provenance: { source: "options" as const, path: "/fake/devin", version: "1.0.0" },
      capabilities: {
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, compaction: true } },
      },
      close: clientB.close,
    }
    const slotB = runtime.enginePool.slotFor("acct_b")
    runtime.enginePool.registerSession({
      slot: slotB,
      session: sessionB,
      bridge: createSessionBridge({ client: clientB, authorize: async () => ({ kind: "allowed" }) }),
      pinnedArtifact: undefined,
      boundAuthEpoch: 1,
      pendingAuthRecycle: false,
    })

    const bindingA = {
      kind: "owned-trajectory" as const,
      version: 1 as const,
      harness: "devin",
      childSessionID: "ses_m7_a",
      foreignSessionID: "for_a_1",
      accountId: "acct_a",
      turn: 1,
      phase: "acknowledged" as const,
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      supportsCompact: true,
      compactKind: "slash-command" as const,
    }
    await storage.set(`${ROOT_BINDING_PREFIX}ses_m7_a`, bindingA)

    // 1. attachForeignSession for acct_a MUST NOT fall back to acct_b's focused slot
    const attached = await attachForeignSession({
      runtime,
      binding: bindingA,
      sessionID: "ses_m7_a",
    })
    expect(attached.kind).toBe("error")
    expect(bLoadCalls).toBe(0)

    // 2. compaction-sync for acct_a MUST NOT fall back to acct_b's focused slot (even if attached set contains for_a_1)
    runtime.attached.add("for_a_1")
    runtime.foreignToChild.set("for_a_1", "ses_m7_a")
    expect(detectForeignCompactionCapability(runtime, "for_a_1", true, "acp-native", "acct_a")).toEqual({ kind: "none" })
    const compacted = await runSyncedCompaction(driver, { sessionID: "ses_m7_a", pendingInputs: [] })
    expect(compacted).toEqual({ kind: "fallback", reason: "unattached" })
    expect(bCompactCalls).toBe(0)
  })

  test("[m-1] switchActiveAccount keeps state signed-out when zero accounts are verified", async () => {
    const storage = memoryStore()
    await storage.set("auth-state/devin", {
      v: 1,
      harness: "devin",
      state: "signed-out",
      recordedAt: "2026-12-08T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct_p1",
      accounts: [
        {
          accountId: "acct_p1",
          label: "Pending 1",
          recordedAt: "2026-12-08T00:00:00.000Z",
          oauthBinaryKind: "external",
          authStatus: "pending-login",
          ownership: { kind: "steward-local" },
        },
        {
          accountId: "acct_p2",
          label: "Failed 2",
          recordedAt: "2026-12-08T00:01:00.000Z",
          oauthBinaryKind: "external",
          authStatus: "auth-failed",
          ownership: { kind: "steward-local" },
        },
      ],
    })

    const switched = await switchActiveAccount(storage, "devin", "acct_p2")
    expect(switched.activeAccountId).toBe("acct_p2")
    expect(switched.state).toBe("signed-out")
  })

  test("[ACP-V2-46] refreshEnvironment recycles idle slots, preserves busy recycle across markAccountAuthVerified, clears context limits, tolerates storage.remove failure, and invalidate('environment') drops cached catalog", async () => {
    const dir = scratchDir("acp46-env-refresh-")
    const baseStorage = memoryStore()
    let failRemove = false
    const storage: NativeDelegationStore = {
      get: (key) => baseStorage.get(key),
      set: (key, value) => baseStorage.set(key, value),
      remove: async (key) => {
        if (failRemove) throw new Error("disk remove EIO")
        return baseStorage.remove(key)
      },
    }
    const journalRows: Record<string, unknown>[] = []
    let idleClosed = 0
    let busyClosed = 0

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      bridgeJournal: (entry) => { journalRows.push(entry) },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)!

    const makeStubSession = (onClose: () => void) => {
      const engine: HarnessEngine = {
        alive: true,
        newSession: async () => ({ sessionId: "f-env" }),
        loadSession: async () => ({}),
        prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { onClose() },
      }
      const client = createV1CanonicalClient(engine, "devin")
      return {
        client,
        session: {
          client,
          alive: true,
          provenance: { path: "/fake/devin", version: "1.0.0" },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } },
          close: () => client.close(),
        },
      }
    }

    // Slot 1: idle account
    const idleStub = makeStubSession(() => { idleClosed += 1 })
    const idleSlot = runtime.enginePool.slotFor("acct_idle")
    runtime.enginePool.registerSession({
      slot: idleSlot,
      session: idleStub.session,
      bridge: createSessionBridge({ client: idleStub.client, authorize: async () => ({ kind: "allowed" }) }),
      pinnedArtifact: undefined,
      boundAuthEpoch: 0,
      boundEnvironmentEpoch: 0,
      pendingAuthRecycle: false,
    })

    // Slot 2: busy account (with active turn)
    const busyStub = makeStubSession(() => { busyClosed += 1 })
    const busySlot = runtime.enginePool.slotFor("acct_busy")
    runtime.enginePool.registerSession({
      slot: busySlot,
      session: busyStub.session,
      bridge: createSessionBridge({ client: busyStub.client, authorize: async () => ({ kind: "allowed" }) }),
      pinnedArtifact: undefined,
      boundAuthEpoch: 0,
      boundEnvironmentEpoch: 0,
      pendingAuthRecycle: false,
    })
    runtime.enginePool.attachForeign(busySlot, "for_busy_1")
    const busyAbort = new AbortController()
    runtime.inFlight.set("ses_busy_1", { phase: "executing", digest: "d_busy", signal: busyAbort.signal })
    runtime.admissionAccountIds.set("ses_busy_1", "acct_busy")
    runtime.activeForeignTurns.setFor("acct_busy", "for_busy_1", {
      nativeSessionID: "ses_busy_1",
      agent: "build",
      cwd: dir,
      turnId: "t_busy_1",
      signal: busyAbort.signal,
      source: { type: "tool", messageID: "m1", id: "t_busy_1" },
      settled: Promise.resolve(),
      cancelTurn: async () => {},
    })

    // Seed stored evidence, publishedContextLimits, and pending-login auth record for acct_busy
    await storage.set(runtime.evidenceKey, { v: 1, harness: "devin", models: ["swe-2"], updates: [] })
    runtime.publishedContextLimits.setFor("acct_idle", "swe-2", 128_000)
    await storage.set("auth-state/devin", {
      v: 1,
      harness: "devin",
      state: "signed-out",
      recordedAt: "2026-12-08T00:00:00.000Z",
      authEpoch: 0,
      activeAccountId: "acct_busy",
      accounts: [
        {
          accountId: "acct_busy",
          label: "Busy",
          recordedAt: "2026-12-08T00:00:00.000Z",
          oauthBinaryKind: "external",
          authStatus: "pending-login",
          ownership: { kind: "steward-local" },
        },
      ],
    })

    await driver.refreshEnvironment!()

    // Idle slot recycled; busy slot still alive and marked for recycle; evidence + published limits cleared
    expect(idleClosed).toBe(1)
    expect(idleSlot.session).toBeUndefined()
    expect(busyClosed).toBe(0)
    expect(busySlot.session).toBeDefined()
    expect(busySlot.pendingAuthRecycle).toBe(true)
    expect(busySlot.boundEnvironmentEpoch).toBeLessThan(runtime.environmentEpoch)
    expect(runtime.publishedContextLimits.getFor("acct_idle", "swe-2")).toBeUndefined()
    expect(await baseStorage.get(runtime.evidenceKey)).toBeUndefined()

    // Mid-turn markAccountAuthVerified MUST NOT clear busySlot.pendingAuthRecycle while boundEnvironmentEpoch < environmentEpoch
    await markAccountAuthVerified(runtime, "acct_busy")
    expect(busySlot.pendingAuthRecycle).toBe(true)
    expect(busySlot.boundEnvironmentEpoch).toBeLessThan(runtime.environmentEpoch)

    // Tolerates storage.remove failure without rejecting and journals remove-failed
    failRemove = true
    await expect(driver.refreshEnvironment!()).resolves.toBeUndefined()
    expect(journalRows).toContainEqual(
      expect.objectContaining({ event: "catalog-evidence", outcome: "remove-failed", key: runtime.evidenceKey }),
    )

    // Catalog publisher invalidate("environment") drops cached observed evidence and reloads provider
    let reloads = 0
    const publisher = createCatalogPublisher({
      profile: devinProfile,
      provider: () => ({ reload: async () => { reloads += 1 } }),
      journalDrift: () => {},
    })
    await publisher.observe({
      v: 1,
      harness: "devin",
      models: ["swe-2-env-test"],
      currentModel: "swe-2-env-test",
      updates: [{
        source: "session/new",
        observedAt: "2026-12-08T00:00:00.000Z",
        foreignSessionID: "f1",
        harness: "devin",
        acpBinary: { path: "/fake/devin", version: "1.0.0" },
        authEpoch: 1,
        cwd: dir,
        model: { choices: ["swe-2-env-test"], current: "swe-2-env-test" },
      }],
    })
    expect(publisher.inventory().some((m) => m.id === "swe-2-env-test")).toBe(true)
    await publisher.invalidate("environment")
    expect(reloads).toBe(2)
    expect(publisher.inventory().some((m) => m.id === "swe-2-env-test")).toBe(false)
  })

  test("[ACP-V2-46] openRuntimeSessionMcpBridge uses owning sibling-account mode coverage instead of focused slot", async () => {
    const dir = scratchDir("acp46-mcp-sibling-")
    const storage = memoryStore()
    const idA = { path: "/fake/claude-a", realpath: "/fake/claude-a", sha256: "a".repeat(64), dependencies: [] as const }
    const idB = { path: "/fake/claude-b", realpath: "/fake/claude-b", sha256: "b".repeat(64), dependencies: [] as const }
    const stampA = { path: idA.path, version: "1.0.0", identity: idA }
    const stampB = { path: idB.path, version: "1.0.0", identity: idB }
    let executedSubagents = 0

    const driver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      bridge: true,
      permissionBridge: { ask: async (input) => ({ kind: "asked", id: input.id }) },
      bridgeContinuation: async () => ({
        kind: "identified",
        identity: {
          parentID: "ses_parent_a",
          agent: "broad-agent",
          model: { providerID: "claude-acp", id: "claude-opus-4-6" },
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
          ],
        },
      }),
      subagentPort: {
        listAgents: async () => [
          {
            id: "broad-agent",
            mode: "subagent",
            hidden: false,
            providerID: "claude-acp",
            modelID: "claude-opus-4-6",
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
            ],
          },
          {
            id: "edit-asking-agent",
            mode: "subagent",
            hidden: false,
            providerID: "claude-acp",
            modelID: "claude-opus-4-6",
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "edit", resource: "*", effect: "ask" },
            ],
          },
        ],
        executeSubagent: async () => {
          executedSubagents += 1
          return { sessionID: "ses_child_cont", status: "completed", output: "continued" }
        },
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)!

    const makeSession = (stamp: typeof stampA) => {
      const engine: HarnessEngine = {
        alive: true,
        newSession: async () => ({ sessionId: "f" }),
        loadSession: async () => ({}),
        prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }),
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }
      const client = createV1CanonicalClient(engine, "claude-acp")
      return {
        client,
        session: {
          client,
          alive: true,
          provenance: stamp,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            launchedArgv: [stamp.path],
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          },
          close: client.close,
        },
      }
    }

    // Register Account A first (asking mode "default"), then Account B (bypass mode "auto") so Account B is the focused slot.
    const stubA = makeSession(stampA)
    const slotA = runtime.enginePool.slotFor("acct_a")
    runtime.enginePool.registerSession({
      slot: slotA,
      session: stubA.session,
      bridge: createSessionBridge({ client: stubA.client, authorize: async () => ({ kind: "allowed" }) }),
      pinnedArtifact: undefined,
      boundAuthEpoch: 1,
      boundEnvironmentEpoch: 0,
      pendingAuthRecycle: false,
    })
    const stubB = makeSession(stampB)
    const slotB = runtime.enginePool.slotFor("acct_b")
    runtime.enginePool.registerSession({
      slot: slotB,
      session: stubB.session,
      bridge: createSessionBridge({ client: stubB.client, authorize: async () => ({ kind: "allowed" }) }),
      pinnedArtifact: undefined,
      boundAuthEpoch: 1,
      boundEnvironmentEpoch: 0,
      pendingAuthRecycle: false,
    })
    expect(runtime.session).toBe(stubB.session)

    runtime.foreignToChild.setFor("acct_a", "f_a", "ses_parent_a")
    runtime.sessionCatalogs.setFor("acct_a", "f_a", {
      mode: { source: "modes", currentModeId: "default", availableModeIds: ["default", "auto"] },
      rawConfigOptions: [],
      otherOptions: new Map(),
    })
    runtime.foreignToChild.setFor("acct_b", "f_b", "ses_parent_a")
    runtime.sessionCatalogs.setFor("acct_b", "f_b", {
      mode: { source: "modes", currentModeId: "auto", availableModeIds: ["default", "auto"] },
      rawConfigOptions: [],
      otherOptions: new Map(),
    })

    // Open MCP bridge for non-focused Account A using Account A's owning slot mode ("default")
    const openedA = await openRuntimeSessionMcpBridge(runtime, stubA.session, {
      bridgeKey: "ses_parent_a",
      parentSessionID: "ses_parent_a",
      accountId: "acct_a",
    })
    expect(openedA.bridge).toBeDefined()
    const callA = await fetch(openedA.bridge!.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${openedA.bridge!.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "opencode_subagent",
          arguments: { agent: "edit-asking-agent", prompt: "continue", sessionID: "ses_child_cont" },
        },
      }),
    })
    const bodyA = await callA.json()
    expect(bodyA.result?.isError).not.toBe(true)
    expect(executedSubagents).toBe(1)

    // Session omitting explicit accountId resolves Account A via owning session slot (not focused Account B)
    const openedInferred = await openRuntimeSessionMcpBridge(runtime, stubA.session, {
      bridgeKey: "ses_parent_a_inferred",
      parentSessionID: "ses_parent_a",
    })
    expect(openedInferred.bridge).toBeDefined()
    const callInferred = await fetch(openedInferred.bridge!.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${openedInferred.bridge!.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "opencode_subagent",
          arguments: { agent: "edit-asking-agent", prompt: "continue again", sessionID: "ses_child_cont" },
        },
      }),
    })
    const bodyInferred = await callInferred.json()
    expect(bodyInferred.result?.isError).not.toBe(true)
    expect(executedSubagents).toBe(2)

    // Control: Account B (auto mode) refuses edit:ask fail-closed
    const openedB = await openRuntimeSessionMcpBridge(runtime, stubB.session, {
      bridgeKey: "ses_parent_b",
      parentSessionID: "ses_parent_a",
      accountId: "acct_b",
    })
    expect(openedB.bridge).toBeDefined()
    const callB = await fetch(openedB.bridge!.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${openedB.bridge!.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "opencode_subagent",
          arguments: { agent: "edit-asking-agent", prompt: "should refuse", sessionID: "ses_child_cont" },
        },
      }),
    })
    const bodyB = await callB.json()
    expect(bodyB.result?.isError).toBe(true)
    expect(executedSubagents).toBe(2)
  })
})
