import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, type NewSessionResult } from "../src/acp"
import { lkgProviderCatalogEvidence, projectCatalogToProviderModels } from "../src/acp-session-projection"
import {
  catalogMembershipExpectation,
  classifyRowScope,
  parseCatalogEvidence,
  type CatalogBinaryStamp,
  type CatalogEvidence,
} from "../src/core/catalog-evidence"
import { buildScopedCatalogEvidence, extractSessionCatalog } from "../src/core/discovery"
import { sessionAuthVerifiedFor } from "../src/core/discovery-helpers"
import type { ArtifactIdentity } from "../src/cross-os-platform"
import { createCatalogPublisher, type CatalogPublishScope } from "../src/delegation/catalog-publish"
import { createPostAuthDiscoveryScheduler, type PostAuthDiscoveryRegistrations } from "../src/delegation/post-auth-discovery"
import { claudeAcpProfile, githubCopilotProfile } from "../src/harness-profile"
import { addOrActivateAccount, readAuthState, setAccountAuthStatus } from "../src/opencode/harness-auth-state"
import { recordCatalogObservation } from "../src/opencode/runtime/catalog-evidence"
import { rejectSessionAuth } from "../src/opencode/runtime/engine-auth"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { claudeAcpDialect } from "../src/wire-dialect"
import { hostStorage } from "./support/plugin-host"

const T0 = "2026-12-21T00:00:00.000Z"
const CLAUDE_BIN: CatalogBinaryStamp = { path: "/opt/bin/claude-acp", version: "0.118.1" }
const IDENTITY_A: ArtifactIdentity = {
  path: "/opt/bin/claude-acp",
  realpath: "/opt/bin/claude-acp",
  sha256: "a".repeat(64),
  dependencies: [],
}
const IDENTITY_B: ArtifactIdentity = { ...IDENTITY_A, sha256: "b".repeat(64) }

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

const waitUntil = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 2_500): Promise<void> => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("waitUntil timed out")
}

const claudeEvidence = (
  epoch: number,
  models: readonly string[],
  opts: { readonly accountId?: string; readonly binary?: CatalogBinaryStamp; readonly auth?: boolean } = {},
): CatalogEvidence => {
  const binary = opts.binary ?? CLAUDE_BIN
  const accountId = opts.accountId ?? "default"
  const parsed = parseCatalogEvidence({
    v: 1,
    harness: "claude-acp",
    acpBinary: binary,
    authEpoch: epoch,
    accountId,
    cwd: "/workspace/sample",
    observedAt: T0,
    ...(models.length === 0 ? {} : { models: [...models], currentModel: models[0] }),
    ...(opts.auth === undefined ? {} : { sessionAuthVerified: opts.auth }),
    updates: [{
      source: "session/new",
      observedAt: T0,
      foreignSessionID: "sess_claude_01",
      harness: "claude-acp",
      acpBinary: binary,
      authEpoch: epoch,
      accountId,
      cwd: "/workspace/sample",
      ...(models.length === 0 ? {} : { model: { choices: [...models], current: models[0] } }),
      ...(opts.auth === undefined ? {} : { sessionAuthVerified: opts.auth }),
    }],
  })
  if (parsed === undefined) throw new Error("fixture evidence failed decode")
  return parsed
}

const makePublisher = (seed: CatalogEvidence, initialScope: CatalogPublishScope) => {
  let scope = initialScope
  const pub = createCatalogPublisher({
    profile: claudeAcpProfile,
    catalog: { seed, scope: () => scope },
    provider: () => undefined,
    journalDrift: () => {},
  })
  return {
    pub,
    setScope: (next: CatalogPublishScope) => { scope = next },
    ids: () => pub.inventory().map((row) => String(row.id)),
  }
}

describe("ACP-V2-68 auth regressions: negative auth is explicit, fail-closed, and never lost", () => {
  test("normalized auth states fall back to sessionId only for unknown or absent observations", () => {
    expect(sessionAuthVerifiedFor({ state: "authenticated" }, "")).toBe(true)
    expect(sessionAuthVerifiedFor({ state: "not_required" }, "")).toBe(true)
    expect(sessionAuthVerifiedFor({ state: "unauthenticated" }, "sess_claude_01")).toBe(false)
    expect(sessionAuthVerifiedFor({ state: "unknown" }, "sess_claude_01")).toBe(true)
    expect(sessionAuthVerifiedFor({ state: "unknown" }, "   ")).toBe(false)
    expect(sessionAuthVerifiedFor(undefined, "sess_claude_01")).toBe(true)
    expect(sessionAuthVerifiedFor(undefined, "   ")).toBe(false)
  })

  test("buildScopedCatalogEvidence records explicit negative auth and projection fails closed with advertised models", () => {
    const snapshot = extractSessionCatalog({
      sessionId: "sess_claude_neg",
      configOptions: [{
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "default",
        options: [{ value: "default", name: "Default" }, { value: "haiku", name: "Haiku" }],
      }],
      latestAuthStatus: { state: "unauthenticated", source: "auth/status_update" },
    }, T0, claudeAcpProfile)
    expect(snapshot.sessionAuthVerified).toBe(false)
    const evidence = buildScopedCatalogEvidence({
      harness: "claude-acp",
      acpBinary: CLAUDE_BIN,
      authEpoch: 0,
      accountId: "default",
      cwd: "/workspace/sample",
      catalog: snapshot,
    })
    const parsed = parseCatalogEvidence(evidence)
    expect(parsed?.sessionAuthVerified).toBe(false)
    expect(parsed?.updates.at(-1)?.sessionAuthVerified).toBe(false)
    const projected = projectCatalogToProviderModels(claudeAcpProfile, "provider-catalog", parsed)
    expect(projected.catalogSustainable).toBe(false)
    expect(projected.models["haiku"]).toBeUndefined()
    expect(projected.models["default"]).toBeUndefined()
    expect(Object.keys(projected.models)).toEqual([claudeAcpProfile.sentinelModel])
    expect(projected.models[claudeAcpProfile.sentinelModel]?.name).toBe(claudeAcpProfile.copy.modelName)
  })

  test("a later complete config observation never drops explicit negative auth or verified zero-model auth", () => {
    const negative = claudeEvidence(0, ["default", "haiku"], { auth: false })
    const negativeWithConfig = parseCatalogEvidence({
      ...negative,
      updates: [
        ...negative.updates,
        {
          source: "session/set_config_option",
          observedAt: "2026-12-21T00:05:00.000Z",
          foreignSessionID: "sess_claude_01",
          harness: "claude-acp",
          acpBinary: CLAUDE_BIN,
          authEpoch: 0,
          accountId: "default",
          cwd: "/workspace/sample",
          model: { choices: ["default", "haiku"], current: "default" },
        },
      ],
    })
    const negativeProjected = projectCatalogToProviderModels(claudeAcpProfile, "provider-catalog", negativeWithConfig)
    expect(negativeProjected.catalogSustainable).toBe(false)
    expect(negativeProjected.models["haiku"]).toBeUndefined()

    const verifiedZeroModel = parseCatalogEvidence({
      v: 1,
      harness: "github-copilot",
      acpBinary: CLAUDE_BIN,
      authEpoch: 0,
      accountId: "default",
      cwd: "/workspace/sample",
      observedAt: T0,
      sessionAuthVerified: true,
      updates: [{
        source: "session/new",
        observedAt: T0,
        foreignSessionID: "sess_copilot_01",
        harness: "github-copilot",
        acpBinary: CLAUDE_BIN,
        authEpoch: 0,
        accountId: "default",
        cwd: "/workspace/sample",
        sessionAuthVerified: true,
      }],
    })
    expect(verifiedZeroModel).toBeDefined()
    const withConfigUpdate = parseCatalogEvidence({
      ...verifiedZeroModel,
      updates: [
        ...(verifiedZeroModel?.updates ?? []),
        {
          source: "session/set_config_option",
          observedAt: "2026-12-21T00:05:00.000Z",
          foreignSessionID: "sess_copilot_01",
          harness: "github-copilot",
          acpBinary: CLAUDE_BIN,
          authEpoch: 0,
          accountId: "default",
          cwd: "/workspace/sample",
          permissions: { choices: ["off", "auto", "on"], current: "off" },
        },
      ],
    })
    const projected = projectCatalogToProviderModels(githubCopilotProfile, "provider-catalog", withConfigUpdate)
    expect(projected.catalogSustainable).toBe(true)
    expect(projected.models[githubCopilotProfile.sentinelModel]?.name).toBe("Auto / Account default")
  })

  test("recordCatalogObservation persists negative auth even with a missing carrier while preserving legacy absent fallback", async () => {
    const dir = scratchDir("acp68-writer-auth-")
    const storage = hostStorage()
    const runtime = new ProviderRuntime({
      profile: claudeAcpProfile,
      cwd: dir,
      storage,
      spawnEngine: async () => { throw new Error("unused") },
    })
    const provenance = { path: CLAUDE_BIN.path, version: CLAUDE_BIN.version }
    recordCatalogObservation(
      runtime,
      "session/new",
      { provenance },
      "sess_claude_neg",
      "child_neg",
      { latestAuthStatus: { state: "unauthenticated", source: "auth/status_update" } },
      T0,
      "default",
      true,
    )
    await runtime.evidenceQueue
    const negativeDoc = parseCatalogEvidence(storage.map.get("catalog-evidence/claude-acp"))
    expect(negativeDoc?.updates.at(-1)?.sessionAuthVerified).toBe(false)
    expect(negativeDoc?.sessionAuthVerified).toBe(false)

    recordCatalogObservation(
      runtime,
      "session/new",
      { provenance },
      "sess_claude_legacy",
      "child_legacy",
      {},
      "2026-12-21T00:01:00.000Z",
      "default",
      true,
    )
    await runtime.evidenceQueue
    const legacyDoc = parseCatalogEvidence(storage.map.get("catalog-evidence/claude-acp"))
    expect(legacyDoc?.updates.at(-1)?.foreignSessionID).toBe("sess_claude_legacy")
    expect(legacyDoc?.updates.at(-1)?.sessionAuthVerified).toBe(true)

    const beforeBlank = legacyDoc?.updates.length ?? 0
    recordCatalogObservation(
      runtime,
      "session/new",
      { provenance },
      "   ",
      undefined,
      {},
      "2026-12-21T00:02:00.000Z",
      "default",
      true,
    )
    await runtime.evidenceQueue
    expect(parseCatalogEvidence(storage.map.get("catalog-evidence/claude-acp"))?.updates.length).toBe(beforeBlank)

    recordCatalogObservation(
      runtime,
      "session/set_config_option",
      { provenance },
      "sess_claude_legacy",
      "child_legacy",
      { configOptions: [] },
      "2026-12-21T00:03:00.000Z",
      "default",
      true,
    )
    await runtime.evidenceQueue
    const afterConfig = parseCatalogEvidence(storage.map.get("catalog-evidence/claude-acp"))
    expect(afterConfig?.updates.at(-1)?.source).toBe("session/set_config_option")
    expect(afterConfig?.updates.at(-1)?.sessionAuthVerified).toBeUndefined()
  })

  test("Acp keeps connection-level latestAuthStatus across a later session/load without resetting it", async () => {
    const dir = scratchDir("acp68-conn-auth-")
    const acp = await Acp.spawn({
      argv: [process.execPath, join(import.meta.dir, "fake-acp.ts"), "acp"],
      cwd: dir,
      autoApprove: false,
      requestTimeoutMs: 5_000,
      dialect: claudeAcpDialect,
      env: {
        FAKE_ACP_DIALECT: "claude-acp",
        FAKE_ACP_AUTH_NOTIFY: "1",
        FAKE_ACP_AUTH_STATE: "unauthenticated",
      },
    })
    try {
      const created = await acp.newSession(dir)
      expect(acp.latestAuthStatus).toEqual({ state: "unauthenticated", source: "auth/status_update" })
      expect(created.latestAuthStatus).toEqual({ state: "unauthenticated", source: "auth/status_update" })
      const loaded = await acp.loadSession(created.sessionId, dir)
      expect(acp.latestAuthStatus).toEqual({ state: "unauthenticated", source: "auth/status_update" })
      expect(loaded.latestAuthStatus).toEqual({ state: "unauthenticated", source: "auth/status_update" })
    } finally {
      await acp.close()
    }
  }, 15_000)
})

describe("ACP-V2-68 auth regressions: publication-layer LKG retention lifecycle", () => {
  test("transient retention arms synchronously, survives unsustainable evidence, and stays until a sustainable verified replacement", async () => {
    const scope: CatalogPublishScope = {
      harness: "claude-acp",
      acpBinary: CLAUDE_BIN,
      authEpoch: 1,
      accountId: "default",
      cwd: "/workspace/sample",
    }
    const { pub, setScope, ids } = makePublisher(claudeEvidence(1, ["default", "haiku"], { auth: true }), scope)
    expect(ids()).toContain("haiku")

    setScope({ ...scope, authEpoch: 2 })
    const pending = pub.invalidate("transient-auth-refresh")
    expect(ids()).toContain("haiku")
    await pending
    expect(ids()).toContain("haiku")

    await pub.observe(claudeEvidence(2, []))
    expect(ids()).toContain("haiku")

    await pub.observe(claudeEvidence(2, ["default", "sonnet"], { auth: true }))
    expect(ids()).toContain("sonnet")
    expect(ids()).not.toContain("haiku")

    setScope({ ...scope, authEpoch: 3 })
    await pub.invalidate("transient-auth-refresh")
    expect(ids()).toContain("sonnet")
    expect(ids()).not.toContain("haiku")
  })

  test("an explicit unauthenticated result fails closed, clears LKG, and cannot be re-seeded", async () => {
    const scope: CatalogPublishScope = {
      harness: "claude-acp",
      acpBinary: CLAUDE_BIN,
      authEpoch: 1,
      accountId: "default",
      cwd: "/workspace/sample",
    }
    const { pub, setScope, ids } = makePublisher(claudeEvidence(1, ["default", "haiku"], { auth: true }), scope)
    expect(ids()).toContain("haiku")

    setScope({ ...scope, authEpoch: 2 })
    await pub.invalidate("transient-auth-refresh")
    expect(ids()).toContain("haiku")

    await pub.observe(claudeEvidence(2, ["default", "haiku"], { auth: false }))
    expect(ids()).not.toContain("haiku")
    expect(ids()).toEqual([claudeAcpProfile.sentinelModel])
    expect(pub.inventory()[0]?.name).toBe("Foreign-default route")

    setScope({ ...scope, authEpoch: 3 })
    await pub.invalidate("transient-auth-refresh")
    expect(ids()).not.toContain("haiku")
    expect(ids()).toEqual([claudeAcpProfile.sentinelModel])
  })

  test("same proven identity enriches null->version one-way for LKG and rejects unproven or distinct artifacts", async () => {
    const binaryNull = { path: CLAUDE_BIN.path, version: null, identity: IDENTITY_A }
    const binaryVersion = { path: CLAUDE_BIN.path, version: "0.118.1", identity: IDENTITY_A }
    const scopeNull: CatalogPublishScope = {
      harness: "claude-acp",
      acpBinary: binaryNull,
      authEpoch: 1,
      accountId: "default",
      cwd: "/workspace/sample",
    }
    const { pub, setScope, ids } = makePublisher(claudeEvidence(1, ["default", "haiku"], { binary: binaryNull, auth: true }), scopeNull)
    expect(ids()).toContain("haiku")

    setScope({ ...scopeNull, acpBinary: binaryVersion, authEpoch: 2 })
    await pub.invalidate("transient-auth-refresh")
    expect(ids()).toContain("haiku")

    const nullDoc = claudeEvidence(1, ["default", "haiku"], { binary: binaryNull, auth: true })
    const enrichedScope = {
      harness: "claude-acp",
      acpBinary: binaryVersion,
      authEpoch: 2,
      accountId: "default",
      cwd: "/workspace/sample",
    }
    expect(lkgProviderCatalogEvidence({ evidence: nullDoc, acpBinary: binaryNull, accountId: "default" }, enrichedScope)?.models)
      .toEqual(["default", "haiku"])
    expect(lkgProviderCatalogEvidence({ evidence: nullDoc, acpBinary: binaryNull }, enrichedScope)?.models)
      .toEqual(["default", "haiku"])

    const unprovenNull = { path: CLAUDE_BIN.path, version: null }
    const unprovenDoc = claudeEvidence(1, ["default", "haiku"], { binary: unprovenNull, auth: true })
    expect(lkgProviderCatalogEvidence({ evidence: unprovenDoc, acpBinary: unprovenNull }, enrichedScope)).toBeUndefined()
    const otherIdentity = { path: CLAUDE_BIN.path, version: null, identity: IDENTITY_B }
    expect(lkgProviderCatalogEvidence({
      evidence: claudeEvidence(1, ["default", "haiku"], { binary: otherIdentity, auth: true }),
      acpBinary: otherIdentity,
    }, enrichedScope)).toBeUndefined()
    const olderVersion = { path: CLAUDE_BIN.path, version: "0.118.0", identity: IDENTITY_A }
    expect(lkgProviderCatalogEvidence({
      evidence: claudeEvidence(1, ["default", "haiku"], { binary: olderVersion, auth: true }),
      acpBinary: olderVersion,
    }, enrichedScope)).toBeUndefined()
    expect(lkgProviderCatalogEvidence({ evidence: nullDoc, acpBinary: binaryVersion }, { ...enrichedScope, acpBinary: binaryNull }))
      .toBeUndefined()

    const unprovenScope: CatalogPublishScope = {
      harness: "claude-acp",
      acpBinary: unprovenNull,
      authEpoch: 1,
      accountId: "default",
      cwd: "/workspace/sample",
    }
    const unprovenPub = makePublisher(unprovenDoc, unprovenScope)
    expect(unprovenPub.ids()).toContain("haiku")
    unprovenPub.setScope({ ...unprovenScope, acpBinary: { path: CLAUDE_BIN.path, version: "0.118.1" }, authEpoch: 2 })
    await unprovenPub.pub.invalidate("transient-auth-refresh")
    expect(unprovenPub.ids()).not.toContain("haiku")
  })

  test("Decision 147 membership stays unchanged while the seeded one-way version enrichment remains identity-proven", () => {
    const providerMembership = catalogMembershipExpectation({
      kind: "provider-catalog",
      harness: "claude-acp",
      acpBinary: CLAUDE_BIN,
      authEpoch: 2,
      accountId: "acct",
    })
    expect(providerMembership).toEqual({
      harness: "claude-acp",
      acpBinary: CLAUDE_BIN,
      authEpoch: 2,
      accountId: "acct",
    })
    expect("cwd" in providerMembership).toBe(false)
    const workspaceMembership = catalogMembershipExpectation({
      kind: "workspace-observation",
      harness: "claude-acp",
      acpBinary: CLAUDE_BIN,
      authEpoch: 2,
      accountId: "acct",
      cwd: "/workspace/sample",
    })
    expect(workspaceMembership.cwd).toBe("/workspace/sample")
    expect(classifyRowScope(
      {
        harness: "claude-acp",
        acpBinary: { path: CLAUDE_BIN.path, version: null, identity: IDENTITY_A },
        authEpoch: 0,
        accountId: "default",
        cwd: "/workspace/sample",
      },
      {
        harness: "claude-acp",
        acpBinary: { path: CLAUDE_BIN.path, version: "0.118.1", identity: IDENTITY_A },
        authEpoch: 0,
        accountId: "default",
        cwd: "/workspace/sample",
      },
    ).kind).toBe("in-scope")
  })

  for (const mode of ["reload throws", "reload no-op"] as const) {
    test(`observe with scoped negative synchronously clears LKG and retention across the next transient epoch when ${mode}`, async () => {
      let scope: CatalogPublishScope = {
        harness: "claude-acp",
        acpBinary: CLAUDE_BIN,
        authEpoch: 1,
        accountId: "acct_a",
        cwd: "/workspace/sample",
      }
      const pub = createCatalogPublisher({
        profile: claudeAcpProfile,
        catalog: { seed: claudeEvidence(1, ["default", "haiku"], { accountId: "acct_a", auth: true }), scope: () => scope },
        provider: () => ({
          reload: async () => {
            if (mode === "reload throws") throw new Error("reload failed")
          },
        }),
        journalDrift: () => {},
      })
      expect(pub.inventory().map((row) => String(row.id))).toContain("haiku")

      scope = { ...scope, authEpoch: 2 }
      await pub.invalidate("transient-auth-refresh")
      await pub.observe(claudeEvidence(2, ["default", "haiku"], { accountId: "acct_a", auth: false }))

      scope = { ...scope, authEpoch: 3 }
      await pub.invalidate("transient-auth-refresh")
      const ids = pub.inventory().map((row) => String(row.id))
      expect(ids).toEqual([claudeAcpProfile.sentinelModel])
      expect(pub.inventory()[0]?.name).toBe("Foreign-default route")
    })
  }

  test("observe with a cross-account negative leaves the active account LKG and retention intact", async () => {
    let scope: CatalogPublishScope = {
      harness: "claude-acp",
      acpBinary: CLAUDE_BIN,
      authEpoch: 1,
      accountId: "acct_a",
      cwd: "/workspace/sample",
    }
    const pub = createCatalogPublisher({
      profile: claudeAcpProfile,
      catalog: { seed: claudeEvidence(1, ["default", "haiku"], { accountId: "acct_a", auth: true }), scope: () => scope },
      provider: () => ({ reload: async () => { throw new Error("reload failed") } }),
      journalDrift: () => {},
    })
    expect(pub.inventory().map((row) => String(row.id))).toContain("haiku")

    scope = { ...scope, authEpoch: 2 }
    await pub.invalidate("transient-auth-refresh")
    await pub.observe(claudeEvidence(2, ["default", "haiku"], { accountId: "acct_b", auth: false }))

    scope = { ...scope, authEpoch: 3 }
    await pub.invalidate("transient-auth-refresh")
    expect(pub.inventory().map((row) => String(row.id))).toContain("haiku")
  })
})

describe("ACP-V2-68 auth regressions: scheduler fail-closed, retention arming, and auth-failure precedence", () => {
  const makeScheduler = (input: {
    readonly storage: ReturnType<typeof hostStorage>
    readonly dir: string
    readonly bin: string
    readonly providerRegistrations: PostAuthDiscoveryRegistrations
    readonly readActiveAccountId: () => string | undefined
    readonly newSession: () => Promise<NewSessionResult>
    readonly onAccountAuthStatus?: (harnessId: string, accountId: string, status: { readonly status: "needs_auth"; readonly message: string } | undefined) => void
  }) => {
    const liveAuthEpoch: Record<string, number> = { "claude-acp": 0 }
    const signIn: Record<string, "signed-in" | "signed-out"> = {}
    const startupCatalog: Record<string, CatalogEvidence> = {}
    const acpBinary = {
      "claude-acp": { path: input.bin, version: "0.118.1", source: "options" as const },
    }
    const scheduler = createPostAuthDiscoveryScheduler({
      pluginId: "test-plugin",
      cwd: input.dir,
      launchEnv: {},
      profiles: [claudeAcpProfile],
      storage: input.storage,
      authStorage: input.storage,
      providerRegistrations: input.providerRegistrations,
      liveAuthEpoch,
      signIn,
      startupCatalog,
      acpBinary,
      readActiveAccountId: input.readActiveAccountId,
      syncAccountLaunchCache: async () => {},
      refreshAcpBinary: () => acpBinary["claude-acp"],
      resolveLiveEnabled: () => true,
      preparedEngineFor: () => () => ({
        spawn: async () => ({
          newSession: input.newSession,
          closeSessionIfAdvertised: async () => true,
          close: async () => {},
        }),
      }),
      ...(input.onAccountAuthStatus === undefined ? {} : { onAccountAuthStatus: input.onAccountAuthStatus }),
    })
    cleanups.push(() => scheduler.dispose())
    return { scheduler, liveAuthEpoch, signIn, startupCatalog, acpBinary }
  }

  test("transient epoch changes arm retention before observeAuthEpoch, and unauthenticated pending-login fails closed clearing LKG even with bumpEpoch false", async () => {
    const dir = scratchDir("acp68-sched-pending-")
    const storage = hostStorage()
    await addOrActivateAccount(storage, "claude-acp", {
      accountId: "acct_good",
      label: "Good",
      recordedAt: T0,
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    await addOrActivateAccount(storage, "claude-acp", {
      accountId: "acct_pending",
      label: "Pending",
      recordedAt: T0,
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    const pendingState = await setAccountAuthStatus(storage, "claude-acp", "acct_pending", "pending-login")
    expect(pendingState?.state).toBe("signed-in")
    const targetEpoch = pendingState?.authEpoch ?? 0

    const events: string[] = []
    const observed: CatalogEvidence[] = []
    const invalidations: Array<string | undefined> = []
    const statusCallbacks: Array<{ readonly accountId: string; readonly status: string | undefined }> = []
    const providerRegistrations: PostAuthDiscoveryRegistrations = {
      byHarness: (harnessId) => harnessId === "claude-acp"
        ? {
            cell: { observeAuthEpoch: async () => { events.push("observe-auth") } },
            registration: {
              observeCatalog: async (doc) => {
                observed.push(doc)
                events.push("observe-catalog")
              },
              invalidateCatalog: async (reason) => {
                invalidations.push(reason)
                events.push(`invalidate:${reason ?? "none"}`)
              },
            },
          }
        : undefined,
    }
    const { scheduler } = makeScheduler({
      storage,
      dir,
      bin: "/opt/bin/claude-acp",
      providerRegistrations,
      readActiveAccountId: () => "acct_pending",
      newSession: async () => ({
        sessionId: "sess_claude_unauth",
        configOptions: [{
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }, { value: "haiku", name: "Haiku" }],
        }],
        latestAuthStatus: { state: "unauthenticated", source: "auth/status_update" },
      }),
      onAccountAuthStatus: (_harnessId, accountId, status) => {
        statusCallbacks.push({ accountId, status: status?.status })
      },
    })

    await scheduler.advanceAuthEpoch("claude-acp", targetEpoch)
    expect(events.slice(0, 2)).toEqual(["invalidate:transient-auth-refresh", "observe-auth"])
    await waitUntil(async () => {
      const auth = await readAuthState(storage, "claude-acp")
      return auth?.accounts?.find((entry) => entry.accountId === "acct_pending")?.authStatus === "auth-failed"
    })
    const finalAuth = await readAuthState(storage, "claude-acp")
    expect(finalAuth?.accounts?.find((entry) => entry.accountId === "acct_pending")?.authStatus).toBe("auth-failed")
    expect(finalAuth?.authEpoch).toBe(targetEpoch)
    expect(invalidations).toContain("auth-failure")
    expect(observed).toEqual([])
    expect(statusCallbacks).toContainEqual({ accountId: "acct_pending", status: "needs_auth" })
  })

  test("a no-carrier unauthenticated probe fails closed instead of promoting pending-login to verified", async () => {
    const dir = scratchDir("acp68-sched-nocarrier-")
    const storage = hostStorage()
    await addOrActivateAccount(storage, "claude-acp", {
      accountId: "acct_pending",
      label: "Pending",
      recordedAt: T0,
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    const pendingState = await setAccountAuthStatus(storage, "claude-acp", "acct_pending", "pending-login")
    const targetEpoch = pendingState?.authEpoch ?? 0
    const invalidations: Array<string | undefined> = []
    const observed: CatalogEvidence[] = []
    const statusCallbacks: Array<{ readonly accountId: string; readonly status: string | undefined }> = []
    const providerRegistrations: PostAuthDiscoveryRegistrations = {
      byHarness: (harnessId) => harnessId === "claude-acp"
        ? {
            cell: { observeAuthEpoch: async () => {} },
            registration: {
              observeCatalog: async (doc) => { observed.push(doc) },
              invalidateCatalog: async (reason) => { invalidations.push(reason) },
            },
          }
        : undefined,
    }
    const { scheduler } = makeScheduler({
      storage,
      dir,
      bin: "/opt/bin/claude-acp",
      providerRegistrations,
      readActiveAccountId: () => "acct_pending",
      newSession: async () => ({
        sessionId: "sess_zero_carrier",
        latestAuthStatus: { state: "unauthenticated", source: "auth/status_update" },
      }),
      onAccountAuthStatus: (_harnessId, accountId, status) => {
        statusCallbacks.push({ accountId, status: status?.status })
      },
    })

    await scheduler.advanceAuthEpoch("claude-acp", targetEpoch)
    await waitUntil(async () => {
      const auth = await readAuthState(storage, "claude-acp")
      return auth?.accounts?.find((entry) => entry.accountId === "acct_pending")?.authStatus === "auth-failed"
    })
    const finalAuth = await readAuthState(storage, "claude-acp")
    expect(finalAuth?.accounts?.find((entry) => entry.accountId === "acct_pending")?.authStatus).toBe("auth-failed")
    expect(invalidations).toContain("auth-failure")
    expect(observed).toEqual([])
    expect(statusCallbacks).toContainEqual({ accountId: "acct_pending", status: "needs_auth" })
  })

  test("a fresh catalog shortcut never masks an active-account auth-failure and auth-failure invalidation precedes observeAuthEpoch", async () => {
    const dir = scratchDir("acp68-sched-fresh-")
    const storage = hostStorage()
    await addOrActivateAccount(storage, "claude-acp", {
      accountId: "acct_good",
      label: "Good",
      recordedAt: T0,
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    await addOrActivateAccount(storage, "claude-acp", {
      accountId: "acct_bad",
      label: "Bad",
      recordedAt: T0,
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    const failedState = await setAccountAuthStatus(storage, "claude-acp", "acct_bad", "auth-failed")
    expect(failedState?.state).toBe("signed-in")
    const targetEpoch = failedState?.authEpoch ?? 0
    const binary = { path: "/opt/bin/claude-acp", version: "0.118.1" }
    const fresh = claudeEvidence(targetEpoch, ["default", "haiku"], { accountId: "acct_bad", binary, auth: true })
    await storage.set("catalog-evidence/claude-acp", fresh)

    const events: string[] = []
    const observed: CatalogEvidence[] = []
    const invalidations: Array<string | undefined> = []
    const providerRegistrations: PostAuthDiscoveryRegistrations = {
      byHarness: (harnessId) => harnessId === "claude-acp"
        ? {
            cell: { observeAuthEpoch: async () => { events.push("observe-auth") } },
            registration: {
              observeCatalog: async (doc) => {
                observed.push(doc)
                events.push("observe-catalog")
              },
              invalidateCatalog: async (reason) => {
                invalidations.push(reason)
                events.push(`invalidate:${reason ?? "none"}`)
              },
            },
          }
        : undefined,
    }
    const { scheduler } = makeScheduler({
      storage,
      dir,
      bin: binary.path,
      providerRegistrations,
      readActiveAccountId: () => "acct_bad",
      newSession: async () => ({ sessionId: "unused" }),
    })

    await scheduler.advanceAuthEpoch("claude-acp", targetEpoch)
    expect(events.slice(0, 2)).toEqual(["invalidate:auth-failure", "observe-auth"])
    expect(invalidations).toContain("auth-failure")
    expect(observed).toEqual([])
  })

  test("mixed-tail B true after A false never promotes pending A, and B false after A true never falsely rejects pending A", async () => {
    const dir = scratchDir("acp68-sched-mixed-")
    const setupPending = async () => {
      const storage = hostStorage()
      await addOrActivateAccount(storage, "claude-acp", {
        accountId: "acct_good", label: "Good", recordedAt: T0, oauthBinaryKind: "vendor-cli", ownership: { kind: "steward-local" },
      })
      await addOrActivateAccount(storage, "claude-acp", {
        accountId: "acct_a", label: "A", recordedAt: T0, oauthBinaryKind: "vendor-cli", ownership: { kind: "steward-local" },
      })
      const pending = await setAccountAuthStatus(storage, "claude-acp", "acct_a", "pending-login")
      expect(pending?.state).toBe("signed-in")
      return { storage, targetEpoch: pending?.authEpoch ?? 0 }
    }
    const row = (accountId: string, epoch: number, auth: boolean, at: string, model: string) => ({
      source: "session/new", observedAt: at, foreignSessionID: `sess_${accountId}_${auth}`,
      harness: "claude-acp", acpBinary: CLAUDE_BIN, authEpoch: epoch, accountId, cwd: dir,
      model: { choices: ["default", model], current: "default" }, sessionAuthVerified: auth,
    })
    const regs = (obs: CatalogEvidence[], inv: Array<string | undefined>): PostAuthDiscoveryRegistrations => ({
      byHarness: (id) => id === "claude-acp"
        ? {
            cell: { observeAuthEpoch: async () => {} },
            registration: { observeCatalog: async (doc) => { obs.push(doc) }, invalidateCatalog: async (reason) => { inv.push(reason) } },
          }
        : undefined,
    })
    const bypassFirstRead = (base: ReturnType<typeof hostStorage>, doc: CatalogEvidence) => {
      let reads = 0
      return {
        ...base,
        get: async (key: string) => {
          if (key === "catalog-evidence/claude-acp") {
            reads += 1
            return reads === 1 ? undefined : doc
          }
          return base.get(key)
        },
      }
    }

    const negFirst = await setupPending()
    const docAFalseThenBTrue = parseCatalogEvidence({
      v: 1, harness: "claude-acp", acpBinary: CLAUDE_BIN, authEpoch: negFirst.targetEpoch,
      accountId: "acct_a", cwd: dir, observedAt: T0, models: ["default", "haiku"],
      currentModel: "default", sessionAuthVerified: true,
      updates: [row("acct_a", negFirst.targetEpoch, false, T0, "haiku"), row("acct_b", negFirst.targetEpoch, true, "2026-12-21T00:01:00.000Z", "sonnet")],
    })!
    await negFirst.storage.set("catalog-evidence/claude-acp", docAFalseThenBTrue)
    await negFirst.storage.set("catalog-discovery/claude-acp", {
      v: 1, harness: "claude-acp", attemptedAt: new Date().toISOString(), outcome: "auth-required",
      source: "session/new", timeoutMs: 1_000, teardown: "process-closed", acpBinary: CLAUDE_BIN,
      authEpoch: negFirst.targetEpoch, accountId: "acct_a", cwd: dir, disclosure: ["diagnostic"],
    })
    const negObs: CatalogEvidence[] = []
    const negInv: Array<string | undefined> = []
    const negSched = makeScheduler({
      storage: bypassFirstRead(negFirst.storage, docAFalseThenBTrue), dir, bin: CLAUDE_BIN.path,
      providerRegistrations: regs(negObs, negInv), readActiveAccountId: () => "acct_a",
      newSession: async () => { throw new Error("unexpected probe") },
    })
    await negSched.scheduler.advanceAuthEpoch("claude-acp", negFirst.targetEpoch)
    await waitUntil(async () => (await readAuthState(negFirst.storage, "claude-acp"))?.accounts?.find((e) => e.accountId === "acct_a")?.authStatus === "auth-failed")
    expect(negInv).toContain("auth-failure")
    expect(negObs).toEqual([])

    const posFirst = await setupPending()
    const docATrueThenBFalse = parseCatalogEvidence({
      v: 1, harness: "claude-acp", acpBinary: CLAUDE_BIN, authEpoch: posFirst.targetEpoch,
      accountId: "acct_a", cwd: dir, observedAt: T0, models: ["default", "haiku"],
      currentModel: "default", sessionAuthVerified: false,
      updates: [row("acct_a", posFirst.targetEpoch, true, T0, "haiku"), row("acct_b", posFirst.targetEpoch, false, "2026-12-21T00:01:00.000Z", "sonnet")],
    })!
    const posObs: CatalogEvidence[] = []
    const posInv: Array<string | undefined> = []
    const posSched = makeScheduler({
      storage: bypassFirstRead(posFirst.storage, docATrueThenBFalse), dir, bin: CLAUDE_BIN.path,
      providerRegistrations: regs(posObs, posInv), readActiveAccountId: () => "acct_a",
      newSession: async () => { throw new Error("unexpected probe") },
    })
    await posSched.scheduler.advanceAuthEpoch("claude-acp", posFirst.targetEpoch)
    await waitUntil(async () => (await readAuthState(posFirst.storage, "claude-acp"))?.accounts?.find((e) => e.accountId === "acct_a")?.authStatus === "verified")
    expect(posInv).not.toContain("auth-failure")
    expect(posObs).toHaveLength(1)
  })

  test("unscoped doc-level auth false never overrides an in-scope complete row, and foreign-account docs never promote pending A", async () => {
    const dir = scratchDir("acp68-sched-unscoped-")
    const setup = async () => {
      const storage = hostStorage()
      await addOrActivateAccount(storage, "claude-acp", {
        accountId: "acct_good", label: "Good", recordedAt: T0, oauthBinaryKind: "vendor-cli", ownership: { kind: "steward-local" },
      })
      await addOrActivateAccount(storage, "claude-acp", {
        accountId: "acct_a", label: "A", recordedAt: T0, oauthBinaryKind: "vendor-cli", ownership: { kind: "steward-local" },
      })
      const pending = await setAccountAuthStatus(storage, "claude-acp", "acct_a", "pending-login")
      expect(pending?.state).toBe("signed-in")
      return { storage, targetEpoch: pending?.authEpoch ?? 0 }
    }
    const regs = (obs: CatalogEvidence[], inv: Array<string | undefined>): PostAuthDiscoveryRegistrations => ({
      byHarness: (id) => id === "claude-acp"
        ? {
            cell: { observeAuthEpoch: async () => {} },
            registration: { observeCatalog: async (doc) => { obs.push(doc) }, invalidateCatalog: async (reason) => { inv.push(reason) } },
          }
        : undefined,
    })

    const unscoped = await setup()
    await unscoped.storage.set("catalog-evidence/claude-acp", parseCatalogEvidence({
      v: 1, harness: "claude-acp", acpBinary: CLAUDE_BIN, authEpoch: unscoped.targetEpoch,
      accountId: "acct_a", cwd: dir, observedAt: T0, models: ["default", "haiku"],
      currentModel: "default", sessionAuthVerified: false,
      updates: [{
        source: "session/new", observedAt: T0, foreignSessionID: "sess_a_unknown",
        harness: "claude-acp", acpBinary: CLAUDE_BIN, authEpoch: unscoped.targetEpoch, accountId: "acct_a", cwd: dir,
        model: { choices: ["default", "haiku"], current: "default" },
      }],
    })!)
    const unscopedObs: CatalogEvidence[] = []
    const unscopedInv: Array<string | undefined> = []
    const s1 = makeScheduler({
      storage: unscoped.storage, dir, bin: CLAUDE_BIN.path,
      providerRegistrations: regs(unscopedObs, unscopedInv), readActiveAccountId: () => "acct_a",
      newSession: async () => { throw new Error("unexpected probe") },
    })
    await s1.scheduler.advanceAuthEpoch("claude-acp", unscoped.targetEpoch)
    expect((await readAuthState(unscoped.storage, "claude-acp"))?.accounts?.find((e) => e.accountId === "acct_a")?.authStatus).toBe("pending-login")
    expect(unscopedInv).not.toContain("auth-failure")
    expect(unscopedObs).toHaveLength(1)

    const foreign = await setup()
    await foreign.storage.set("catalog-evidence/claude-acp", claudeEvidence(foreign.targetEpoch, ["default", "sonnet"], { accountId: "acct_b", auth: true }))
    await foreign.storage.set("catalog-discovery/claude-acp", {
      v: 1, harness: "claude-acp", attemptedAt: new Date().toISOString(), outcome: "failed",
      source: "session/new", timeoutMs: 1_000, teardown: "process-closed", acpBinary: CLAUDE_BIN,
      authEpoch: foreign.targetEpoch, accountId: "acct_a", cwd: dir, disclosure: ["diagnostic"],
    })
    const foreignObs: CatalogEvidence[] = []
    const foreignInv: Array<string | undefined> = []
    const s2 = makeScheduler({
      storage: foreign.storage, dir, bin: CLAUDE_BIN.path,
      providerRegistrations: regs(foreignObs, foreignInv), readActiveAccountId: () => "acct_a",
      newSession: async () => { throw new Error("unexpected probe") },
    })
    await s2.scheduler.advanceAuthEpoch("claude-acp", foreign.targetEpoch)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect((await readAuthState(foreign.storage, "claude-acp"))?.accounts?.find((e) => e.accountId === "acct_a")?.authStatus).toBe("pending-login")
    expect(foreignInv).not.toContain("auth-failure")
    expect(foreignObs).toEqual([])
  })
})

describe("ACP-V2-68 auth regressions: negative session authentication", () => {
  test("negative session auth marks pending-login auth-failed with an epoch bump and never promotes verified", async () => {
    const dir = scratchDir("acp68-engine-auth-")
    const storage = hostStorage()
    await addOrActivateAccount(storage, "claude-acp", {
      accountId: "acct_pending",
      label: "Pending",
      recordedAt: T0,
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    const pending = await setAccountAuthStatus(storage, "claude-acp", "acct_pending", "pending-login")
    const statusCallbacks: Array<{ readonly accountId: string; readonly status: string | undefined }> = []
    const runtime = new ProviderRuntime({
      profile: claudeAcpProfile,
      cwd: dir,
      storage,
      spawnEngine: async () => { throw new Error("unused") },
      onAccountAuthStatus: (_harnessId, accountId, status) => {
        statusCallbacks.push({ accountId, status: status?.status })
      },
    })
    runtime.knownAuthEpoch = pending?.authEpoch ?? 0

    const error = await rejectSessionAuth(runtime, "acct_pending")
    expect(error.message).toContain("unauthenticated")
    expect(runtime.knownAuthEpoch).toBeGreaterThan(pending?.authEpoch ?? 0)
    const doc = await readAuthState(storage, "claude-acp")
    expect(doc?.accounts?.find((entry) => entry.accountId === "acct_pending")?.authStatus).toBe("auth-failed")
    expect(statusCallbacks).toContainEqual({ accountId: "acct_pending", status: "needs_auth" })
  })

  test("negative ambient session auth records signed-out with a bumped epoch instead of leaving signed-in", async () => {
    const dir = scratchDir("acp68-engine-auth-ambient-")
    const storage = hostStorage()
    const runtime = new ProviderRuntime({
      profile: claudeAcpProfile,
      cwd: dir,
      storage,
      spawnEngine: async () => { throw new Error("unused") },
    })
    await rejectSessionAuth(runtime, undefined)
    expect(runtime.knownAuthEpoch).toBeGreaterThan(0)
    const doc = await readAuthState(storage, "claude-acp")
    expect(doc?.state).toBe("signed-out")
    expect(doc?.authEpoch).toBe(runtime.knownAuthEpoch)
  })
})
