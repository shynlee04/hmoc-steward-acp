import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, type ConfigOption } from "../src/acp"
import { composeSpawnEnv } from "../src/acp-frames"
import { learnSessionCatalog } from "../src/acp-session-catalog"
import {
  catalogEvidenceRowInScope,
  evaluateCatalogEvidenceScope,
} from "../src/core/catalog-evidence"
import type { ConfigWriteContext } from "../src/core/harness-session"
import type { NativeRoleScope } from "../src/core/permission-policy"
import { createPostAuthDiscoveryScheduler, type PostAuthDiscoveryRegistrations } from "../src/delegation/post-auth-discovery"
import { claudeAcpProfile, devinProfile, githubCopilotProfile, type HarnessProfile } from "../src/harness-profile"
import { resolveAcpBinary } from "../src/launch-resolution"
import {
  addOrActivateAccount,
  readAuthState,
  setAccountAuthStatus,
} from "../src/opencode/harness-auth-state"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  createNativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { accountSecretKey, legacyAccountSecretKey } from "../src/opencode/provider-secret-keys"
import { createProviderSettingsStore, type SecretStore } from "../src/opencode/provider-settings-store"
import type { CanonicalHarnessSession, OwnedTrajectoryBinding } from "../src/opencode/provider-types"
import { retryInvocation } from "../src/opencode/runtime/engine-retry"
import { createWorkspaceEnginePool, type EnginePoolSlot } from "../src/opencode/runtime/engine-pool"
import type { RuntimeServingSession } from "../src/opencode/runtime/engine-session"
import { failoverInitOnQuota, failoverPromptOnQuota } from "../src/opencode/runtime/quota-failover"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import type { Turn } from "../src/opencode/runtime/turn-stream"
import type { CanonicalConfigOption, CanonicalSetConfigOptionRequest } from "../src/protocol/canonical"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage } from "./support/plugin-host"

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore & { readonly items: Map<string, unknown> } => {
  const items = new Map<string, unknown>()
  return {
    items,
    get: async (key) => items.get(key),
    set: async (key, value) => {
      items.set(key, value)
    },
    remove: async (key) => {
      items.delete(key)
    },
  }
}

const servingSession = (setConfigOption: RuntimeServingSession["setConfigOption"]): RuntimeServingSession => ({
  alive: true,
  provenance: undefined,
  capabilities: {},
  newSession: async () => {
    throw new Error("unused")
  },
  resumeSession: async () => {
    throw new Error("unused")
  },
  setConfigOption,
  prompt: async () => {
    throw new Error("unused")
  },
  cancelSession: async () => undefined,
  close: async () => undefined,
})

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<{
  readonly text: string
  readonly error?: unknown
}> => {
  const reader = stream.getReader()
  let text = ""
  let error: unknown
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value.type === "text-delta") text += value.delta
    if (value.type === "error") error = value.error
  }
  return { text, error }
}

const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

const waitUntil = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 2_500): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await Bun.sleep(15)
  }
  throw new Error("timed out waiting for expected condition")
}

describe("ACP-V2-42 audit-fix regression locks", () => {
  test("1a. failoverInitOnQuota clears model/thinking from prefetchedCreationPolicy while carrying instructions/contextLimits", async () => {
    const failoverProfile: HarnessProfile = {
      ...claudeAcpProfile,
      subagentQuotaFailover: "claude-failover",
    }
    const prefetched = {
      policy: {
        model: "claude-opus-4-6",
        thinking: "high",
        instructions: { global: "stay concise on failover" },
        contextLimits: { "claude-failover": 32_768 },
      },
    }
    const storage = memoryStore()
    const driver = createNativeDelegationDriver({
      profile: failoverProfile,
      cwd: process.cwd(),
      storage,
      creationPolicy: () => prefetched.policy,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)
    if (runtime === undefined) throw new Error("expected provider runtime")

    const foreign = "claude-foreign-init"
    const configOptions = (model: string, thinking: string): readonly ConfigOption[] => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: [
          { value: "claude-opus-4-6", name: "claude-opus-4-6" },
          { value: "claude-failover", name: "claude-failover" },
        ],
      },
      {
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: thinking,
        options: [
          { value: "low", name: "low" },
          { value: "high", name: "high" },
        ],
      },
    ]
    const canonicalOptions = (model: string, thinking: string): readonly (CanonicalConfigOption & { readonly id: string })[] => [
      {
        id: "model",
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: [
          { value: "claude-opus-4-6", name: "claude-opus-4-6" },
          { value: "claude-failover", name: "claude-failover" },
        ],
      },
      {
        id: "effort",
        configId: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: thinking,
        options: [
          { value: "low", name: "low" },
          { value: "high", name: "high" },
        ],
      },
    ]

    runtime.sessionCatalogs.set(foreign, learnSessionCatalog({ configOptions: configOptions("claude-opus-4-6", "low") }, failoverProfile))
    const state = { model: "claude-opus-4-6", thinking: "low" }
    const writes: string[] = []
    const setConfigOption = async (
      _hostSessionId: string,
      request: CanonicalSetConfigOptionRequest,
      context?: ConfigWriteContext,
    ): Promise<readonly CanonicalConfigOption[]> => {
      const value = typeof request.value === "string" ? request.value : ""
      writes.push(`${request.configId}=${value}`)
      if (request.configId === "model") state.model = value
      else state.thinking = value
      const response = { configOptions: canonicalOptions(state.model, state.thinking) }
      context?.observe?.(response)
      return response.configOptions
    }
    const partials: NonNullable<OwnedTrajectoryBinding["creationApplied"]>[] = []
    const result = await failoverInitOnQuota(runtime, {
      session: servingSession(setConfigOption),
      hostSessionId: "ses_host",
      foreignSessionID: foreign,
      childSessionID: "ses_child",
      targetKey: "bindings/ses_child",
      parentage: "child",
      requestedModel: "claude-opus-4-6",
      explicitModel: undefined,
      error: AcpError.fromQuotaStopReason("quota_exhausted", failoverProfile.dialect),
      prefetchedCreationPolicy: prefetched,
      requestTag: "req-42",
      onPartialApplied: async (partial) => {
        partials.push(partial)
      },
    })

    expect(result.kind).toBe("applied")
    if (result.kind !== "applied") throw new Error("expected applied init failover")
    expect(result.applied?.model).toBe("claude-failover")
    expect(result.applied?.thinking).toBeUndefined()
    expect(writes).toEqual(["model=claude-failover"])
    expect(prefetched.policy.instructions).toEqual({ global: "stay concise on failover" })
    expect(prefetched.policy.contextLimits).toEqual({ "claude-failover": 32_768 })
    const bound = await runtime.switchSupport.seedContextBound("ses_child", "claude-failover", prefetched.policy)
    expect(bound).toEqual({ tokens: 32_768, source: "operator-override" })
  })

  test("1b. failoverPromptOnQuota skips thinking write when effortClaim is id-encoded and session omits thinking facet", async () => {
    const failoverProfile: HarnessProfile = {
      ...devinProfile,
      subagentQuotaFailover: "swe-2#high",
    }
    const storage = memoryStore()
    const driver = createNativeDelegationDriver({
      profile: failoverProfile,
      cwd: process.cwd(),
      storage,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)
    if (runtime === undefined) throw new Error("expected provider runtime")

    const foreign = "devin-foreign-prompt"
    const accountId = "acct_prompt"
    const configOptions = (model: string): readonly ConfigOption[] => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: [
          { value: "claude-prior", name: "claude-prior" },
          { value: "swe-2-high", name: "swe-2-high" },
        ],
      },
    ]
    const canonicalOptions = (model: string): readonly (CanonicalConfigOption & { readonly id: string })[] => [
      {
        id: "model",
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: [
          { value: "claude-prior", name: "claude-prior" },
          { value: "swe-2-high", name: "swe-2-high" },
        ],
      },
    ]

    runtime.sessionCatalogs.setFor(accountId, foreign, learnSessionCatalog({ configOptions: configOptions("claude-prior") }, failoverProfile))
    const state = { model: "claude-prior" }
    const writes: string[] = []
    const setConfigOption = async (
      _hostSessionId: string,
      request: CanonicalSetConfigOptionRequest,
      context?: ConfigWriteContext,
    ): Promise<readonly CanonicalConfigOption[]> => {
      const value = typeof request.value === "string" ? request.value : ""
      writes.push(`${request.configId}=${value}`)
      if (request.configId === "model") state.model = value
      const response = { configOptions: canonicalOptions(state.model) }
      context?.observe?.(response)
      return response.configOptions
    }

    const sent: OwnedTrajectoryBinding = {
      kind: "owned-trajectory",
      version: 1,
      harness: failoverProfile.id,
      childSessionID: "ses_child",
      foreignSessionID: foreign,
      accountId,
      turn: 1,
      phase: "acknowledged",
      digest: "digest-prompt",
      foreignAck: { turn: 0, stopReason: "end_turn" },
      creationApplied: { model: "claude-prior" },
      creationTransportRef: "claude-prior",
      currentTransportRef: "claude-prior",
    }
    const turn: Turn = {
      session: servingSession(setConfigOption),
      hostSessionId: "ses_host",
      key: "bindings/ses_child",
      parentage: "child",
      cursor: { prior: undefined },
      childSessionID: "ses_child",
      roleAgent: "build",
      sourceMessageID: "msg_parent",
      sent,
      prior: { ...sent, turn: 0 },
      text: "retry prompt",
      retry: retryInvocation(runtime, "ses_child", new AbortController().signal),
      claim: "claim-prompt",
    }

    const result = await failoverPromptOnQuota(
      runtime,
      turn,
      AcpError.fromQuotaStopReason("quota_exhausted", failoverProfile.dialect),
      {
        producedText: false,
        thoughtChars: 0,
        toolCalls: 0,
        plans: 0,
        subagentEvents: 0,
        permissionAsks: 0,
        fsReads: 0,
        fsWrites: 0,
      },
      new AbortController().signal,
    )

    expect(result.kind).toBe("applied")
    if (result.kind !== "applied") throw new Error("expected applied prompt failover")
    expect(writes).toEqual(["model=swe-2-high"])
    expect(result.sent.currentApplied?.model).toBe("swe-2-high")
    expect(result.sent.currentApplied?.thinking).toBeUndefined()
    expect(result.sent.currentApplied?.thinkingCleared).toBe(true)
    expect(result.sent.currentTransportRef).toBe("swe-2-high")
  })

  test("2. engine-pool attachForeign detaches prior same-account slot without leaving stale duplicate attachments", () => {
    const sharedAttached = new Set<string>()
    const pool = createWorkspaceEnginePool("/repo", sharedAttached)
    const slotA = pool.slotFor("acct_a")
    const slotB = pool.slotFor("acct_b")

    pool.attachForeign(slotA, "ses_1")
    pool.attachForeign(slotB, "ses_1")
    expect(slotA.attached.has("ses_1")).toBe(true)
    expect(slotB.attached.has("ses_1")).toBe(true)

    // Rebind the same accountKey onto a distinct replacement slot object; the
    // prior same-account slot must be detached while distinct acct_b stays live.
    const replacementSlotA: EnginePoolSlot = {
      ...slotA,
      attached: new Set<string>(),
    }
    pool.attachForeign(replacementSlotA, "ses_1")

    expect(slotA.attached.has("ses_1")).toBe(false)
    expect(replacementSlotA.attached.has("ses_1")).toBe(true)
    expect(pool.slotForForeign("ses_1", "acct_a")).toBe(replacementSlotA)
    expect(slotB.attached.has("ses_1")).toBe(true)
    expect(sharedAttached.has("ses_1")).toBe(true)
  })

  test("3. post-auth-discovery promotes pendingLoginAccountId to verified when runCatalogDiscovery yields no-catalog", async () => {
    const dir = scratchDir("acp-v2-42-no-catalog-")
    const bin = join(dir, "devin")
    writeFileSync(bin, "#!/bin/sh\necho 3000.16.16\n")
    chmodSync(bin, 0o755)
    const storage = hostStorage()

    await addOrActivateAccount(storage, "devin", {
      accountId: "acct_pending",
      label: "Pending Zero-Carrier",
      recordedAt: "2026-12-09T12:00:00.000Z",
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    const pendingState = await setAccountAuthStatus(storage, "devin", "acct_pending", "pending-login")
    expect(pendingState?.authEpoch).toBeGreaterThanOrEqual(2)
    const targetEpoch = pendingState?.authEpoch ?? 2

    const liveAuthEpoch: Record<string, number> = { devin: 0 }
    const signIn: Record<string, "signed-in" | "signed-out"> = { devin: "signed-out" }
    const startupCatalog = {}
    const acpBinary = {
      devin: { path: bin, version: null, source: "options" as const },
    }
    const statusCallbacks: Array<{ readonly accountId: string; readonly status: unknown }> = []
    const cacheSyncStates: Array<string | undefined> = []

    const providerRegistrations: PostAuthDiscoveryRegistrations = {
      byHarness: (harnessId) =>
        harnessId === "devin"
          ? {
              cell: { observeAuthEpoch: async () => {} },
              registration: {
                observeCatalog: async () => {},
                invalidateCatalog: async () => {},
              },
            }
          : undefined,
    }

    const scheduler = createPostAuthDiscoveryScheduler({
      pluginId: "test-plugin",
      cwd: dir,
      launchEnv: {},
      profiles: [devinProfile],
      storage,
      authStorage: storage,
      providerRegistrations,
      liveAuthEpoch,
      signIn,
      startupCatalog,
      acpBinary,
      readActiveAccountId: () => "acct_pending",
      syncAccountLaunchCache: async (_harnessId, recorded) => {
        cacheSyncStates.push(recorded?.state)
      },
      refreshAcpBinary: () => acpBinary.devin,
      resolveLiveEnabled: () => true,
      preparedEngineFor: () => () => ({
        spawn: async () => ({
          newSession: async () => ({ sessionId: "ses_zero_carrier" }),
          closeSessionIfAdvertised: async () => true,
          close: async () => {},
        }),
      }),
      onAccountAuthStatus: (_harnessId, accountId, status) => {
        statusCallbacks.push({ accountId, status })
      },
    })
    cleanups.push(() => scheduler.dispose())

    await scheduler.advanceAuthEpoch("devin", targetEpoch)
    await waitUntil(async () => {
      const auth = await readAuthState(storage, "devin")
      return auth?.accounts?.find((entry) => entry.accountId === "acct_pending")?.authStatus === "verified"
    })

    const finalAuth = await readAuthState(storage, "devin")
    expect(finalAuth?.state).toBe("signed-in")
    expect(finalAuth?.accounts?.find((entry) => entry.accountId === "acct_pending")?.authStatus).toBe("verified")
    expect(signIn.devin).toBe("signed-in")
    expect(cacheSyncStates).toContain("signed-in")
    expect(statusCallbacks).toContainEqual({ accountId: "acct_pending", status: undefined })
  })

  test("4. Copilot warm build -> plan with URI-addressed modes writes the exact URI plan mode in place without rotation", async () => {
    const dir = scratchDir("acp-v2-42-copilot-uri-")
    const AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
    const PLAN_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"
    const storage = memoryStore()
    let currentMode = AGENT_URI
    let allowAll = "on"
    let newSessionCalls = 0
    const modeWrites: string[] = []
    const sessionOps: string[] = []

    const copConfig = () => [
      {
        id: "allow_all",
        name: "Permissions",
        category: "permissions",
        type: "select" as const,
        currentValue: allowAll,
        options: [
          { value: "on", name: "Allow all" },
          { value: "off", name: "Ask" },
        ],
      },
    ]

    let currentRole: NativeRoleScope = {
      kind: "resolved",
      agent: "build",
      complete: true,
      rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
    }

    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: { channels: [] },
      roleScope: async () => currentRole,
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => {
          newSessionCalls += 1
          return {
            sessionId: "cop-warm-uri-1",
            modes: { currentModeId: currentMode, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
            configOptions: copConfig(),
          }
        },
        loadSession: async () => ({
          modes: { currentModeId: currentMode, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
          configOptions: copConfig(),
        }),
        listSessions: async () => ({ sessions: [] }),
        setMode: async (_sid, modeId) => {
          modeWrites.push(modeId)
          sessionOps.push(`set_mode:${modeId}`)
          currentMode = modeId
          return {}
        },
        setConfigOption: async (_sid, configId, value) => {
          sessionOps.push(`set_config_option:${configId}=${value}`)
          if (configId === "allow_all") allowAll = value
          return { configOptions: copConfig() }
        },
        prompt: async (sid) => {
          sessionOps.push(`prompt:${sid}`)
          return { stopReason: "end_turn", text: `mode=${currentMode}`, thoughts: "" }
        },
        cancel: async () => {},
        close: async () => {},
      }),
    })
    cleanups.push(() => driver.close())

    const ids = simulatedNativeIds(githubCopilotProfile.provider)
    const callFor = (prompt: LanguageModelV3Message[], agent: string): LanguageModelV3CallOptions =>
      ids.call(
        {
          prompt,
          headers: {
            "x-opencode-session-id": "ses_cop_warm_root",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          },
        },
        { role: { agent, system: "" }, evidence: "verified" },
      )

    const m1 = userMsg("Build step")
    const t1 = await collectStream((await driver.doStream(callFor([m1], "build"))).stream)
    expect(t1.error).toBeUndefined()
    expect(newSessionCalls).toBe(1)

    sessionOps.length = 0
    modeWrites.length = 0
    currentRole = {
      kind: "resolved",
      agent: "plan",
      complete: true,
      rules: [
        { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
        { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
      ],
    }

    const t2 = await collectStream(
      (
        await driver.doStream(
          callFor(
            [m1, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("Plan step")],
            "plan",
          ),
        )
      ).stream,
    )
    expect(t2.error).toBeUndefined()
    expect(newSessionCalls).toBe(1)
    expect(modeWrites).toEqual([PLAN_URI])
    expect(currentMode).toBe(PLAN_URI)
    expect(sessionOps).toEqual([
      `set_mode:${PLAN_URI}`,
      "prompt:cop-warm-uri-1",
    ])
  })

  test("5. catalog-evidence invalidates legacy non-null acpBinary.version once against version: null provenance, then fresh version: null observation restores fresh", () => {
    const dir = scratchDir("acp-v2-42-version-null-")
    const bin = join(dir, "devin")
    writeFileSync(bin, "#!/bin/sh\necho 3000.16.16\n")
    chmodSync(bin, 0o755)

    const provenance = resolveAcpBinary(devinProfile.launch, { optionBin: bin }, dir, { PATH: "" })
    expect(provenance.path).toBeTruthy()
    expect(provenance.version).toBeNull()

    const expectedScope = {
      kind: "provider-catalog" as const,
      harness: "devin",
      acpBinary: provenance,
      authEpoch: 1,
      accountId: "acct_1",
    }
    const T0 = "2026-12-09T10:00:00.000Z"
    const T1 = "2026-12-09T10:05:00.000Z"
    const legacyBinary = {
      path: provenance.path ?? bin,
      version: "3000.16.16",
      ...(provenance.identity === undefined ? {} : { identity: provenance.identity }),
    }
    const legacyRow = {
      source: "session/new" as const,
      observedAt: T0,
      foreignSessionID: "ses_legacy",
      harness: "devin",
      acpBinary: legacyBinary,
      authEpoch: 1,
      accountId: "acct_1",
      cwd: dir,
      model: { current: "swe-2", choices: ["swe-2"] },
    }
    const legacyDoc = {
      v: 1 as const,
      harness: "devin",
      acpBinary: legacyBinary,
      authEpoch: 1,
      accountId: "acct_1",
      cwd: dir,
      observedAt: T0,
      models: ["swe-2"],
      updates: [legacyRow],
    }

    const legacyVerdict = evaluateCatalogEvidenceScope(legacyDoc, expectedScope)
    expect(legacyVerdict.status).toBe("stale")
    expect(legacyVerdict.mismatchedFields).toEqual(["acpBinary.version"])
    expect(catalogEvidenceRowInScope(legacyRow, expectedScope)).toBe(false)

    const freshBinary = {
      path: provenance.path ?? bin,
      version: null,
      ...(provenance.identity === undefined ? {} : { identity: provenance.identity }),
    }
    const freshRow = {
      source: "session/new" as const,
      observedAt: T1,
      foreignSessionID: "ses_fresh",
      harness: "devin",
      acpBinary: freshBinary,
      authEpoch: 1,
      accountId: "acct_1",
      cwd: dir,
      model: { current: "swe-2", choices: ["swe-2"] },
    }
    const freshDoc = {
      v: 1 as const,
      harness: "devin",
      acpBinary: freshBinary,
      authEpoch: 1,
      accountId: "acct_1",
      cwd: dir,
      observedAt: T1,
      models: ["swe-2"],
      updates: [legacyRow, freshRow],
    }

    const freshVerdict = evaluateCatalogEvidenceScope(freshDoc, expectedScope)
    expect(freshVerdict.status).toBe("fresh")
    expect(freshVerdict.models).toEqual(["swe-2"])
    expect(catalogEvidenceRowInScope(legacyRow, expectedScope)).toBe(false)
    expect(catalogEvidenceRowInScope(freshRow, expectedScope)).toBe(true)
  })

  test("6. provider-settings-store reads legacy ':'-joined secrets, cleans them on rotation, and propagates primary NUL-key remove failures", async () => {
    const secrets = createMemorySecretStore()
    const legacyKey = legacyAccountSecretKey("devin", "acct_1", "DEVIN_API_KEY")
    const primaryKey = accountSecretKey("devin", "acct_1", "DEVIN_API_KEY")
    await secrets.set(legacyKey, "legacy-account-val")

    const store = createProviderSettingsStore({
      storage: memoryStore(),
      secretStore: secrets,
    })

    expect(await store.getAccountSecret("devin", "acct_1", "DEVIN_API_KEY")).toBe("legacy-account-val")

    await store.setAccountSecret("devin", "acct_1", "DEVIN_API_KEY", "rotated-account-val")
    expect(await store.getAccountSecret("devin", "acct_1", "DEVIN_API_KEY")).toBe("rotated-account-val")
    expect(await secrets.get(primaryKey)).toBe("rotated-account-val")
    expect(await secrets.get(legacyKey)).toBeUndefined()

    const failingSecrets: SecretStore = {
      get: (key) => secrets.get(key),
      set: (key, value) => secrets.set(key, value),
      remove: async (key) => {
        if (key === primaryKey) throw new Error("primary-keychain-locked")
        await secrets.remove(key)
      },
    }
    const failingStore = createProviderSettingsStore({
      storage: memoryStore(),
      secretStore: failingSecrets,
    })
    await expect(failingStore.removeAccountSecret("devin", "acct_1", "DEVIN_API_KEY")).rejects.toThrow(
      "primary-keychain-locked",
    )
  })

  test("7. composeSpawnEnv with platform: 'win32' folds case-insensitive explicit overrides on POSIX hosts without duplicate keys", () => {
    const composed = composeSpawnEnv(
      {
        ComSpec: "C:\\Windows\\system32\\cmd.exe",
        PATH: "C:\\Windows\\System32",
      },
      {
        comspec: "C:\\Custom\\cmd.exe",
      },
      devinProfile.dialect,
      "win32",
    )

    expect(composed.comspec).toBe("C:\\Custom\\cmd.exe")
    expect(composed.ComSpec).toBeUndefined()
    expect(Object.keys(composed).filter((key) => key.toLowerCase() === "comspec")).toEqual(["comspec"])

    const posixComposed = composeSpawnEnv(
      {
        ComSpec: "/bin/sh",
        PATH: "/usr/bin",
      },
      {
        comspec: "/usr/local/bin/sh",
      },
      devinProfile.dialect,
      "linux",
    )
    expect(posixComposed.ComSpec).toBe("/bin/sh")
    expect(posixComposed.comspec).toBe("/usr/local/bin/sh")
  })
})
