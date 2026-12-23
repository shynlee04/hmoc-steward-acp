import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { Acp } from "../src/acp"
import {
  claudeAcpDialect,
  cursorDialect,
  decodeAuthStatusNotification,
  decodeModelContextLimits,
  devinDialect,
  type WireDialect,
} from "../src/wire-dialect"

const FAKE = join(import.meta.dir, "fake-acp.ts")
const clients: Acp[] = []

async function spawnFake(dialect: WireDialect, env: Record<string, string> = {}): Promise<Acp> {
  const acp = await Acp.spawn({
    argv: [process.execPath, FAKE, "acp"],
    cwd: process.cwd(),
    autoApprove: false,
    requestTimeoutMs: 5_000,
    dialect,
    env,
  })
  clients.push(acp)
  return acp
}

afterEach(async () => {
  for (const acp of clients.splice(0)) await acp.close().catch(() => {})
})

describe("ACP-V2-68 dialect-owned extension recognition", () => {
  test("standard auth/status_update stays generic while vendor alias recognition requires dialect opt-in", () => {
    expect(decodeAuthStatusNotification("auth/status_update", { state: "authenticated" })).toEqual({ state: "authenticated", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("auth/status_update", { state: "unauthenticated" })).toEqual({ state: "unauthenticated", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("auth/status_update", { state: "not_required" })).toEqual({ state: "not_required", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("auth/status_update", { state: "unknown" })).toEqual({ state: "unknown", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("auth/status_update", { state: "other" })).toEqual({ state: "unknown", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("auth/status_update", { status: "other" })).toBeUndefined()
    expect(decodeAuthStatusNotification("auth/status_update", { state: "authenticated" }, devinDialect)).toEqual({ state: "authenticated", source: "auth/status_update" })
    expect(decodeAuthStatusNotification("_auth/status_update", { state: "authenticated" })).toBeUndefined()
    expect(decodeAuthStatusNotification("_auth/status_update", { state: "authenticated" }, devinDialect)).toBeUndefined()
    expect(decodeAuthStatusNotification("_auth/status_update", { state: "authenticated" }, claudeAcpDialect)).toEqual({ state: "authenticated", source: "_auth/status_update" })
  })

  test("standard devin dialect ignores the Claude _auth/status_update notification alias", async () => {
    const acp = await spawnFake(devinDialect, {
      FAKE_ACP_AUTH_NOTIFY: "1",
      FAKE_ACP_AUTH_METHOD: "_auth/status_update",
      FAKE_ACP_AUTH_STATE: "unauthenticated",
    })
    const session = await acp.newSession(process.cwd())
    expect(acp.latestAuthStatus).toBeUndefined()
    expect(session.latestAuthStatus).toBeUndefined()
  }, 15_000)

  test("connection-level latestAuthStatus captures standard and dialect-aliased updates before session/new completes", async () => {
    const standard = await spawnFake(devinDialect, {
      FAKE_ACP_DIALECT: "claude-acp",
      FAKE_ACP_AUTH_NOTIFY: "1",
      FAKE_ACP_AUTH_STATE: "unauthenticated",
    })
    const standardSession = await standard.newSession(process.cwd())
    expect(standard.latestAuthStatus).toEqual({ state: "unauthenticated", source: "auth/status_update" })
    expect(standardSession.latestAuthStatus).toEqual({ state: "unauthenticated", source: "auth/status_update" })
    const standardLoaded = await standard.loadSession(standardSession.sessionId, process.cwd())
    expect(standardLoaded.latestAuthStatus).toEqual({ state: "unauthenticated", source: "auth/status_update" })

    const aliased = await spawnFake(claudeAcpDialect, {
      FAKE_ACP_DIALECT: "claude-acp",
      FAKE_ACP_AUTH_NOTIFY: "1",
      FAKE_ACP_AUTH_METHOD: "_auth/status_update",
      FAKE_ACP_AUTH_STATE: "not_required",
    })
    const aliasedSession = await aliased.newSession(process.cwd())
    expect(aliased.latestAuthStatus).toEqual({ state: "not_required", source: "_auth/status_update" })
    expect(aliasedSession.latestAuthStatus).toEqual({ state: "not_required", source: "_auth/status_update" })
  }, 15_000)

  test("Grok models._meta.totalContextTokens maps only listed models and preserves per-model priority", () => {
    const live = {
      models: {
        currentModelId: "grok-4.7",
        availableModels: [{ modelId: "grok-4.7", name: "Grok 4.7", _meta: { agentType: "grok-build-plan", totalContextTokens: 256000 } }],
        _meta: { acceptsUnlistedModelIds: true },
      },
    }
    expect(decodeModelContextLimits(live)).toEqual([{ modelId: "grok-4.7", tokens: 256000 }])
    expect(decodeModelContextLimits({
      models: {
        _meta: { totalContextTokens: 999999 },
        availableModels: [{ modelId: "grok-4.7" }, { modelId: "listed-other" }],
      },
    })).toEqual([
      { modelId: "grok-4.7", tokens: 999999 },
      { modelId: "listed-other", tokens: 999999 },
    ])
    expect(decodeModelContextLimits({
      models: {
        availableModels: [
          { modelId: "grok-4.7", _meta: { totalContextTokens: 0 } },
          { modelId: "grok-4.7", _meta: { totalContextTokens: 256000 } },
          { modelId: "", _meta: { totalContextTokens: 100 } },
        ],
      },
    })).toEqual([{ modelId: "grok-4.7", tokens: 256000 }])
    expect(decodeModelContextLimits({ models: { availableModels: [{ modelId: "unlisted" }] } })).toBeUndefined()
    expect(decodeModelContextLimits({})).toBeUndefined()
  })

  test("standard devin dialect ignores Grok models._meta.totalContextTokens", async () => {
    const acp = await spawnFake(devinDialect, {
      FAKE_ACP_VENDOR_MODELS: JSON.stringify({
        _meta: { totalContextTokens: 999999 },
        availableModels: [{ modelId: "grok-4.7", _meta: { totalContextTokens: 256000 } }],
      }),
    })
    const session = await acp.newSession(process.cwd())
    expect(session.modelContextLimits).toBeUndefined()
  }, 15_000)

  test("Cursor exposes model context limits on both new and loaded sessions", async () => {
    const acp = await spawnFake(cursorDialect, {
      FAKE_ACP_DIALECT: "cursor",
      FAKE_ACP_VENDOR_MODELS: JSON.stringify({
        currentModelId: "grok-4.7",
        availableModels: [{ modelId: "grok-4.7", name: "Grok 4.7", _meta: { agentType: "grok-build-plan", totalContextTokens: 256000 } }],
        _meta: { acceptsUnlistedModelIds: true },
      }),
    })
    const session = await acp.newSession(process.cwd())
    expect(session.modelContextLimits).toEqual([{ modelId: "grok-4.7", tokens: 256000 }])
    const loaded = await acp.loadSession(session.sessionId, process.cwd())
    expect(loaded.modelContextLimits).toEqual([{ modelId: "grok-4.7", tokens: 256000 }])
  }, 15_000)
})
