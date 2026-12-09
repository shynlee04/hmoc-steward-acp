import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  catalogDiscoveryKey,
  parseCatalogDiscoveryReceipt,
  runCatalogDiscovery,
} from "../src/core/discovery"
import {
  catalogEvidenceKey,
  catalogEvidenceRowInScope,
  catalogMembershipExpectation,
  classifyRowScope,
  evaluateCatalogEvidenceScope,
  parseCatalogEvidence,
} from "../src/core/catalog-evidence"
import { providerCatalogPublicationInput } from "../src/acp-session-projection"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import type { HarnessEngine } from "../src/engine-port"
import {
  QUARANTINED_HARNESS_METADATA,
  REGISTERED_PROFILES,
  cursorProfile,
  reservedHarnessIdsFromProfiles,
} from "../src/harness-profile"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { modelCapabilityInScope, type ModelCapabilityRecord } from "../src/model-capabilities"
import { createAccountDirOps } from "../src/opencode/account-dir-ops"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { createNativeDelegationDriver, type NativeDelegationEvents, type NativeDelegationStore } from "../src/opencode/provider-adapter"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { buildEngineEvents } from "../src/opencode/runtime/engine-events"
import { createWorkspaceEnginePool } from "../src/opencode/runtime/engine-pool"
import { evictSessionMaps, forgetSession } from "../src/opencode/runtime/lifecycle"
import { handleHostPermissionReply } from "../src/opencode/runtime/permission-router"
import { NATIVE_DELEGATION_KIND_HEADER } from "../src/opencode/runtime/request-markers"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { simulatedNativeIds } from "./support/native-inputs"

const BINARY = { path: "/fake/acp", version: "1.0.0" }
const T0 = "2026-12-09T10:00:00.000Z"

const dirs: string[] = []
const closers: Array<() => Promise<void>> = []

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close().catch(() => {})))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const memoryStore = (): NativeDelegationStore & { readonly rows: Map<string, unknown> } => {
  const rows = new Map<string, unknown>()
  return {
    rows,
    get: async (key) => rows.get(key),
    set: async (key, value) => {
      rows.set(key, value)
    },
    remove: async (key) => {
      rows.delete(key)
    },
  }
}

const makeMultiAccountSession = (input: {
  readonly sessionId: string
  readonly modelId: string
  readonly responseText: string
  readonly events: NativeDelegationEvents
  readonly onPrompt?: () => void
}) => {
  const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }
  const configOptions = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: input.modelId,
      options: [{ value: input.modelId, name: input.modelId }],
    },
  ]
  const engine: HarnessEngine = {
    get alive() {
      return true
    },
    newSession: async () => ({ sessionId: input.sessionId, modes, configOptions }),
    loadSession: async (sessionId) => ({ sessionId, modes, configOptions }),
    listSessions: async () => ({ sessions: [] }),
    setConfigOption: async () => ({ configOptions }),
    setMode: async () => ({}),
    prompt: async (sessionId) => {
      input.onPrompt?.()
      input.events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: input.responseText } }, {})
      return { text: input.responseText, thoughts: "", stopReason: "end_turn" }
    },
    cancel: async () => {},
    close: async () => {},
  }
  return wrapV1HarnessEngine("antigravity", engine)
}

const readAllText = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<string> => {
  const reader = stream.getReader()
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value.type === "error") throw value.error instanceof Error ? value.error : new Error(String(value.error))
    if (value.type === "text-delta") text += value.delta
  }
  return text
}

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

describe("ACP-V2-38 composite pool, runtime isolation, catalog accountId partitioning & reserved IDs", () => {
  test("WorkspaceEnginePool isolates concurrent slots sharing identical foreignSessionID and keeps detach/replaceSharedAttached account-scoped", () => {
    const sharedAttached = new Set<string>()
    const pool = createWorkspaceEnginePool("/repo", sharedAttached)
    const slotA = pool.slotFor("acct_a")
    const slotB = pool.slotFor("acct_b")
    const slotDefault = pool.slotFor(undefined)

    pool.attachForeign(slotA, "ses_1")
    pool.attachForeign(slotB, "ses_1")

    expect(slotA.attached.has("ses_1")).toBe(true)
    expect(slotB.attached.has("ses_1")).toBe(true)
    expect(slotDefault.attached.has("ses_1")).toBe(false)
    expect(pool.slotForForeign("ses_1", "acct_a")).toBe(slotA)
    expect(pool.slotForForeign("ses_1", "acct_b")).toBe(slotB)
    expect(pool.slotForForeign("ses_1", "default")).toBeUndefined()

    // replaceSharedAttached retains per-slot ownership rather than collapsing onto currentSlot()
    pool.focusSlot(slotDefault)
    const nextShared = new Set(["ses_1", "ses_unclaimed"])
    pool.replaceSharedAttached(nextShared)
    expect(slotA.attached.has("ses_1")).toBe(true)
    expect(slotB.attached.has("ses_1")).toBe(true)
    expect(slotDefault.attached.has("ses_1")).toBe(false)
    expect(slotDefault.attached.has("ses_unclaimed")).toBe(true)

    // Detaching acct_a drops only acct_a and keeps acct_b + shared ref alive
    pool.detachForeign("ses_1", "acct_a")
    expect(slotA.attached.has("ses_1")).toBe(false)
    expect(pool.slotForForeign("ses_1", "acct_a")).toBeUndefined()
    expect(slotB.attached.has("ses_1")).toBe(true)
    expect(pool.slotForForeign("ses_1", "acct_b")).toBe(slotB)
    expect(nextShared.has("ses_1")).toBe(true)

    // Detaching acct_b drops the last holder so shared ref is also removed
    pool.detachForeign("ses_1", "acct_b")
    expect(slotB.attached.has("ses_1")).toBe(false)
    expect(nextShared.has("ses_1")).toBe(false)
  })

  test("same-workspace concurrent accounts minting identical foreignSessionID keep runtime maps, slot events, bridges, and evict clean", async () => {
    const dir = scratchDir("acp-v2-38-runtime-")
    const store = memoryStore()
    const profile = REGISTERED_PROFILES.find((entry) => entry.id === "antigravity")!
    const capturedEvents = new Map<string, NativeDelegationEvents>()

    await store.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      recordedAt: T0,
      authEpoch: 1,
      activeAccountId: "acct_a",
    })

    const driver = createNativeDelegationDriver({
      cwd: dir,
      profile,
      storage: store,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        complete: true,
        rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
      }),
      sessionParentage: async () => ({ kind: "root" }),
      openSession: async (launchInput) => {
        const key = launchInput.accountId ?? "default"
        capturedEvents.set(key, launchInput.events)
        return makeMultiAccountSession({
          sessionId: "ses_1",
          modelId: key === "acct_a" ? "model-alpha" : "model-beta",
          responseText: `ok:${key}`,
          events: launchInput.events,
        })
      },
      spawnEngine: async () => {
        throw new Error("unused when openSession is wired")
      },
    })
    closers.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    expect(runtime).toBeDefined()

    const idsA = simulatedNativeIds(profile.provider)
    const resA = await driver.doStream(
      idsA.call({
        prompt: [userMsg("hello A")],
        headers: { "x-opencode-session-id": "child_a", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      }, { role: { agent: "build", system: "" }, evidence: "verified" }),
    )
    expect(await readAllText(resA.stream)).toContain("ok:acct_a")

    // Switch active auth to acct_b; same workspace produces identical foreign session ID `ses_1`.
    await store.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      recordedAt: T0,
      authEpoch: 1,
      activeAccountId: "acct_b",
    })

    const idsB = simulatedNativeIds(profile.provider)
    const resB = await driver.doStream(
      idsB.call({
        prompt: [userMsg("hello B")],
        headers: { "x-opencode-session-id": "child_b", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      }, { role: { agent: "build", system: "" }, evidence: "verified" }),
    )
    expect(await readAllText(resB.stream)).toContain("ok:acct_b")

    expect(runtime.foreignToChild.getFor("acct_a", "ses_1")).toBe("child_a")
    expect(runtime.foreignToChild.getFor("acct_b", "ses_1")).toBe("child_b")
    expect(runtime.sessionCatalogs.getFor("acct_a", "ses_1")?.model?.currentValue).toBe("model-alpha")
    expect(runtime.sessionCatalogs.getFor("acct_b", "ses_1")?.model?.currentValue).toBe("model-beta")

    // Slot events bound per account update ONLY their own toolBridges & sinks & activeForeignTurns
    const eventsA = capturedEvents.get("acct_a")!
    const eventsB = capturedEvents.get("acct_b")!
    expect(eventsA).toBeDefined()
    expect(eventsB).toBeDefined()

    const seenA: string[] = []
    const seenB: string[] = []
    runtime.sinks.setFor("acct_a", "ses_1", (update) => {
      if (update.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
        seenA.push(update.content.text)
      }
    })
    runtime.sinks.setFor("acct_b", "ses_1", (update) => {
      if (update.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
        seenB.push(update.content.text)
      }
    })
    runtime.activeForeignTurns.setFor("acct_a", "ses_1", {
      nativeSessionID: "child_a",
      agent: "build",
      cwd: dir,
      turnId: "turn_a",
      settled: Promise.resolve(),
    })

    eventsA.onUpdate?.("ses_1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from-A" } }, {})
    eventsB.onUpdate?.("ses_1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from-B" } }, {})

    expect(seenA).toEqual(["from-A"])
    expect(seenB).toEqual(["from-B"])
    expect(runtime.toolBridges.getFor("acct_a", "ses_1")).toBeDefined()
    expect(runtime.toolBridges.getFor("acct_b", "ses_1")).toBeDefined()
    expect(runtime.toolBridges.getFor("acct_a", "ses_1")).not.toBe(runtime.toolBridges.getFor("acct_b", "ses_1"))
    expect(runtime.activeForeignTurns.hasFor("acct_a", "ses_1")).toBe(true)
    expect(runtime.activeForeignTurns.hasFor("acct_b", "ses_1")).toBe(false)

    // Bridges stay isolated per slot: slotA refuses child_b on ses_1
    const slotA = runtime.enginePool.peekSlot("acct_a")!
    const slotB = runtime.enginePool.peekSlot("acct_b")!
    const crossCheck = await slotA.sessionBridge!.prompt({
      hostSessionId: "child_b",
      cwd: dir,
      request: { sessionId: "ses_1", prompt: [{ type: "text", text: "hijack" }] },
    })
    expect(crossCheck.kind).toBe("refused")
    expect(slotB.attached.has("ses_1")).toBe(true)

    // Forget child_a: evicts acct_a cleanly while preserving acct_b's attachment and catalog
    await forgetSession(runtime, "child_a")
    evictSessionMaps(runtime, "child_a")
    expect(runtime.foreignToChild.getFor("acct_a", "ses_1")).toBeUndefined()
    expect(runtime.sessionCatalogs.getFor("acct_a", "ses_1")).toBeUndefined()
    expect(runtime.enginePool.slotForForeign("ses_1", "acct_a")).toBeUndefined()

    expect(runtime.foreignToChild.getFor("acct_b", "ses_1")).toBe("child_b")
    expect(runtime.sessionCatalogs.getFor("acct_b", "ses_1")?.model?.currentValue).toBe("model-beta")
    expect(runtime.enginePool.slotForForeign("ses_1", "acct_b")).toBe(slotB)
  })

  test("catalog evidence accountId partitions across accounts and rejects legacy unstamped rows as unknown-scope", async () => {
    const acctAScope = {
      kind: "provider-catalog" as const,
      harness: "devin",
      acpBinary: BINARY,
      authEpoch: 1,
      accountId: "acct_a",
    }
    const acctBScope = {
      ...acctAScope,
      accountId: "acct_b",
    }
    const stampedRowA = {
      source: "session/new" as const,
      observedAt: T0,
      foreignSessionID: "ses_1",
      harness: "devin",
      acpBinary: BINARY,
      authEpoch: 1,
      accountId: "acct_a",
      cwd: "/workspace",
      model: { current: "model-a", choices: ["model-a"] },
    }
    const legacyUnstampedRow = {
      source: "session/new" as const,
      observedAt: T0,
      foreignSessionID: "ses_1",
      harness: "devin",
      acpBinary: BINARY,
      authEpoch: 1,
      cwd: "/workspace",
      model: { current: "model-legacy", choices: ["model-legacy"] },
    }

    expect(classifyRowScope(stampedRowA, catalogMembershipExpectation(acctAScope))).toEqual({ kind: "in-scope" })
    expect(classifyRowScope(stampedRowA, catalogMembershipExpectation(acctBScope))).toEqual({
      kind: "foreign-scope",
      mismatchedFields: ["accountId"],
    })
    // Legacy unstamped rows are unknown-scope (unprovable), never in-scope
    expect(classifyRowScope(legacyUnstampedRow, catalogMembershipExpectation(acctAScope))).toEqual({
      kind: "unknown-scope",
    })
    expect(catalogEvidenceRowInScope(legacyUnstampedRow, catalogMembershipExpectation(acctAScope))).toBe(false)

    // Corrupt empty accountId is rejected while legacy absent accountId parses
    expect(parseCatalogEvidence({ v: 1, harness: "devin", accountId: "", updates: [] })).toBeUndefined()
    expect(
      parseCatalogEvidence({
        v: 1,
        harness: "devin",
        updates: [{ ...legacyUnstampedRow, accountId: "" }],
      }),
    ).toBeUndefined()
    expect(parseCatalogEvidence({ v: 1, harness: "devin", updates: [legacyUnstampedRow] })?.updates).toHaveLength(1)

    const docA = {
      v: 1 as const,
      harness: "devin",
      acpBinary: BINARY,
      authEpoch: 1,
      accountId: "acct_a",
      cwd: "/workspace",
      observedAt: T0,
      models: ["model-a"],
      updates: [stampedRowA],
    }
    const legacyDoc = {
      v: 1 as const,
      harness: "devin",
      acpBinary: BINARY,
      authEpoch: 1,
      cwd: "/workspace",
      observedAt: T0,
      models: ["model-legacy"],
      updates: [legacyUnstampedRow],
    }
    expect(evaluateCatalogEvidenceScope(docA, acctAScope).status).toBe("fresh")
    expect(evaluateCatalogEvidenceScope(docA, acctBScope)).toMatchObject({
      status: "stale",
      mismatchedFields: ["accountId"],
    })
    expect(evaluateCatalogEvidenceScope(legacyDoc, acctAScope).status).toBe("stale")

    // Provider catalog publication & capabilities stay partitioned by accountId
    const pubB = providerCatalogPublicationInput(docA, {
      harness: "devin",
      acpBinary: BINARY,
      authEpoch: 1,
      accountId: "acct_b",
      cwd: "/workspace",
    })
    expect(pubB).toBeDefined()
    expect(pubB!.evidence?.updates.filter((r) => catalogEvidenceRowInScope(r, catalogMembershipExpectation(pubB!.expected)))).toEqual([])

    const capA: ModelCapabilityRecord = {
      v: 1,
      harness: "devin",
      acpBinary: BINARY,
      authEpoch: 1,
      accountId: "acct_a",
      cwd: "/workspace",
      promptCapabilities: { image: true },
    }
    expect(modelCapabilityInScope(capA, acctAScope)).toBe(true)
    expect(modelCapabilityInScope(capA, acctBScope)).toBe(false)

    // Discovery stamps accountId on receipt + evidence and isolates single-flight keys
    const map = new Map<string, unknown>()
    const storage = {
      get: async (k: string) => map.get(k),
      set: async (k: string, v: unknown) => void map.set(k, v),
    }
    const discoveryResults = await runCatalogDiscovery({
      candidates: [
        {
          harness: "devin",
          profile: { effortOptionIds: ["thought_level"] },
          acpBinary: BINARY,
          authEpoch: 1,
          accountId: "acct_a",
          cwd: "/workspace",
          prepare: () => ({
            spawn: async () => ({
              newSession: async () => ({
                sessionId: "ses_1",
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "model-disc-a",
                    options: [{ value: "model-disc-a", name: "Model A" }],
                  },
                ],
              }),
              close: async () => {},
            }),
          }),
        },
      ],
      storage,
      scopeKind: "provider-catalog",
      now: () => new Date(T0),
    })
    expect(discoveryResults[0]?.evidence?.accountId).toBe("acct_a")
    expect(parseCatalogDiscoveryReceipt(map.get(catalogDiscoveryKey("devin")))?.accountId).toBe("acct_a")
    expect(parseCatalogEvidence(map.get(catalogEvidenceKey("devin")))?.updates[0]?.accountId).toBe("acct_a")
  })

  test("reservedHarnessIdsFromProfiles drives DEFAULT_RESERVED_HARNESS_IDS parity and detects dropped aliases", async () => {
    const generated = reservedHarnessIdsFromProfiles()
    const expectedIds = [
      "antigravity",
      "antigravity-native",
      "devin",
      "devin-native",
      "claude-acp",
      "claude-native",
      "claude",
      "cursor",
      "cursor-native",
      "grok",
      "grok-build",
      "github-copilot",
      "github-copilot-acp",
      "freebuff",
      "freebuff-native",
    ]
    expect([...generated].sort()).toEqual([...expectedIds].sort())

    const store = createProviderSettingsStore({
      storage: memoryStore(),
      secretStore: createMemorySecretStore(),
    })
    for (const id of generated) {
      await expect(
        store.addCustomProvider({ kind: "global" }, { source: "registry", agentIdOrCommand: id }),
      ).rejects.toThrow(/collides with built-in or reserved/)
    }

    // Removing an alias from a synthetic profile breaks parity immediately
    const withoutGrokAlias = REGISTERED_PROFILES.map((profile) =>
      profile.id === cursorProfile.id
        ? {
            id: profile.id,
            provider: profile.provider,
            ...(profile.historicalProviders === undefined ? {} : { historicalProviders: profile.historicalProviders }),
            configAliases: (profile.configAliases ?? []).filter((alias) => alias !== "grok"),
          }
        : profile,
    )
    const dropped = reservedHarnessIdsFromProfiles(withoutGrokAlias, QUARANTINED_HARNESS_METADATA)
    expect(dropped.has("grok")).toBe(false)
    expect([...dropped].sort()).not.toEqual([...generated].sort())

    // Confirm account-dir-ops reads mountLayout.requiredSubdirs directly from profile metadata
    const createdDirs: string[] = []
    const dirOps = createAccountDirOps({
      caller: "acp-v2-38-test",
      osEnv: resolveCrossOsEnv(),
      accountsRoot: scratchDir("acp-v2-38-dirs-"),
      fs: {
        mkdir: async (d) => {
          createdDirs.push(d)
        },
        rm: async () => {},
      },
    })
    await dirOps.ensureIsolatedAccountDir("github-copilot", "acct_1")
    expect(createdDirs.some((d) => d.endsWith("config"))).toBe(true)
    expect(createdDirs.some((d) => d.endsWith("data"))).toBe(true)
    createdDirs.length = 0
    await dirOps.ensureIsolatedAccountDir("devin", "acct_1")
    expect(createdDirs.some((d) => d.endsWith("config"))).toBe(true)
    expect(createdDirs.some((d) => d.endsWith("data"))).toBe(true)
  })

  test("cancelPendingForSubagent isolates accounts sharing identical child foreignSessionID", async () => {
    const dir = scratchDir("acp-v2-38-subagent-cancel-")
    const store = memoryStore()
    const profile = REGISTERED_PROFILES.find((entry) => entry.id === "antigravity")!
    const askedBySession = new Map<string, string>()
    const askedWaiters = new Map<string, () => void>()
    const waitAsked = (sessionID: string): Promise<void> =>
      askedBySession.has(sessionID)
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            askedWaiters.set(sessionID, resolve)
          })

    const driver = createNativeDelegationDriver({
      cwd: dir,
      profile,
      storage: store,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        complete: true,
        rules: [{ action: "*", resource: "*", effect: "ask", provenance: "role-or-operator" }],
      }),
      sessionParentage: async () => ({ kind: "root" }),
      permissionBridge: {
        ask: async (input) => {
          askedBySession.set(input.sessionID, input.id)
          askedWaiters.get(input.sessionID)?.()
          askedWaiters.delete(input.sessionID)
          return { kind: "asked", id: input.id }
        },
      },
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    closers.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    expect(runtime).toBeDefined()

    runtime.actingAgents.set("child_a", "build")
    runtime.actingAgents.set("child_b", "build")
    runtime.childAccountIds.set("ses_fsub_a", "acct_a")
    runtime.childAccountIds.set("ses_fsub_b", "acct_b")

    const abortA = new AbortController()
    const abortB = new AbortController()
    runtime.permissionRouter.registerChildSession(
      "fsub_shared",
      {
        parentForeignSessionId: "ses_parent",
        parentNativeSessionId: "child_a",
        childSessionID: "ses_fsub_a",
        agentId: "build",
        bootstrapReady: Promise.resolve(true),
        abortController: abortA,
      },
      "acct_a",
      true,
    )
    runtime.permissionRouter.registerChildSession(
      "fsub_shared",
      {
        parentForeignSessionId: "ses_parent",
        parentNativeSessionId: "child_b",
        childSessionID: "ses_fsub_b",
        agentId: "build",
        bootstrapReady: Promise.resolve(true),
        abortController: abortB,
      },
      "acct_b",
      true,
    )

    const eventsA = buildEngineEvents(runtime, "acct_a")
    const eventsB = buildEngineEvents(runtime, "acct_b")

    let settledA = false
    let settledB = false
    const reqA = eventsA.onPermission?.({
      sessionId: "fsub_shared",
      requestId: "req_a",
      toolCall: { toolCallId: "tc_1", kind: "execute", title: "echo A", rawInput: { command: "echo A" } },
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
    })!.then((res) => {
      settledA = true
      return res
    })
    const reqB = eventsB.onPermission?.({
      sessionId: "fsub_shared",
      requestId: "req_b",
      toolCall: { toolCallId: "tc_1", kind: "execute", title: "echo B", rawInput: { command: "echo B" } },
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
    })!.then((res) => {
      settledB = true
      return res
    })

    await Promise.all([waitAsked("ses_fsub_a"), waitAsked("ses_fsub_b")])
    expect(runtime.pendingByRequest.size).toBe(2)

    // Unregistering acct_a's fsub_shared must cancel ONLY acct_a's pending ask.
    runtime.permissionRouter.unregisterChildSession("fsub_shared", "ses_parent", "acct_a", true)
    expect(await reqA).toEqual({ outcome: "cancelled" })
    expect(settledA).toBe(true)
    expect(settledB).toBe(false)
    expect(runtime.pendingByRequest.size).toBe(1)
    const remainingPending = [...runtime.pendingByRequest.values()][0]
    expect(remainingPending?.accountId).toBe("acct_b")
    expect(remainingPending?.childSessionID).toBe("ses_fsub_b")

    // acct_b's ask remains live and completes normally via host reply.
    const gateB = askedBySession.get("ses_fsub_b")!
    expect(gateB).toBeDefined()
    handleHostPermissionReply(runtime, { requestID: gateB, sessionID: "ses_fsub_b", reply: "once" })
    expect(await reqB).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(settledB).toBe(true)
    expect(runtime.pendingByRequest.size).toBe(0)
  })
})
