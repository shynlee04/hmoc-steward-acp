import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Model, Provider } from "@opencode/plugin"
import { testRender, useRenderer } from "@opentui/solid"
import plugin from "../index"
import tuiPlugin from "../tui"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
} from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { parseSetupOptions, RETIRED_HARNESS_OPTION_KEYS } from "../src/project-options"
import { sanitizeContextReplay } from "../src/delegation/context-replay"
import { createCompatLifecycleCoordinator, evaluateCompatActivations } from "../src/delegation/compat-activation"
import { dispatchCellFor } from "../src/delegation/dispatch-cell"
import { classifyBridgeCall, openRuntimeSessionMcpBridge } from "../src/opencode/runtime/mcp-bridge-session"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { isProviderAllowedByBridge } from "../src/opencode/subagent-policy"
import { resolveStoredProviderOverride } from "../src/core/config-precedence"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { readAuthState } from "../src/opencode/harness-auth-state"
import { PLUGIN_ID } from "../src/process-ownership"
import { pathFor, resolveCrossOsEnv, resolveOsDirs } from "../src/cross-os-platform"
import { isPlainRecord } from "../src/protocol/plain-record"
import { STEWARD_PROVIDER_RPC, type ProviderScope, type ProviderSummaryView } from "../src/protocol/provider-rpc"
import { createTestContext } from "./support/context"
import { frame, tick, untilFrame } from "./support/drive"
import { FAKE_BIN } from "./support/engine"
import { createMemorySecretStore } from "./support/memory-secret-store"
import {
  hostDoubleCalls,
  hostDoubleProviderBase,
  hostDoubleProviderRows,
  hostStorage,
  pluginHostDouble,
  type PluginHostSpec,
} from "./support/plugin-host"
import { findNode, mountPsychoscriptGui, nodeText } from "./support/psychoscript-gui"
import { optInStartupDiscovery } from "./support/startup-discovery"
import { testToken } from "./support/test-tokens"

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []
const savedEnv = new Map<string, string | undefined>()

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const setEnv = (key: string, value: string | undefined): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const isolateCleanEnv = (root: string): string => {
  const home = join(root, "home")
  const xdgData = join(root, "xdg-data")
  const xdgConfig = join(root, "xdg-config")
  const projectDir = join(root, "project")
  setEnv("HOME", home)
  setEnv("XDG_DATA_HOME", xdgData)
  setEnv("XDG_CONFIG_HOME", xdgConfig)
  setEnv("HMOC_STEWARD_STARTUP_DISCOVERY", "off")
  for (const key of [
    "DEVIN_BIN",
    "AGY_ACP_BIN",
    "CURSOR_AGENT_BIN",
    "GROK_AGENT_BIN",
    "CLAUDE_ACP_BIN",
    "CLAUDE_CODE_ACP",
    "COPILOT_ACP_BIN",
  ]) {
    setEnv(key, undefined)
  }
  return projectDir
}

interface IntegrationRecorder {
  readonly updatedIds: string[]
  readonly methodIds: string[]
  readonly reloadCount: () => number
  readonly attach: (ctx: object) => void
  readonly setActiveConnection: (providerId: string, conn: Record<string, unknown> | undefined) => void
}

const createIntegrationRecorder = (): IntegrationRecorder => {
  const updatedIds: string[] = []
  const methodIds: string[] = []
  const transforms: Array<(editor: unknown) => void> = []
  const activeConnections = new Map<string, Record<string, unknown>>()
  let reloads = 0

  const runTransforms = (): void => {
    updatedIds.length = 0
    methodIds.length = 0
    const editor = {
      update: (id: string, mutate: (entry: Record<string, unknown>) => void) => {
        updatedIds.push(id)
        const entry: Record<string, unknown> = { id, name: id }
        mutate(entry)
      },
      method: {
        update: (reg: { readonly integrationID: string }) => {
          methodIds.push(reg.integrationID)
        },
      },
    }
    for (const fn of transforms) fn(editor)
  }

  return {
    updatedIds,
    methodIds,
    reloadCount: () => reloads,
    setActiveConnection: (providerId, conn) => {
      if (conn === undefined) activeConnections.delete(providerId)
      else activeConnections.set(providerId, conn)
    },
    attach: (ctx) => {
      Reflect.set(ctx, "integration", {
        transform: async (fn: (editor: unknown) => void) => {
          transforms.push(fn)
          runTransforms()
          return {
            dispose: async () => {
              const idx = transforms.indexOf(fn)
              if (idx >= 0) transforms.splice(idx, 1)
            },
          }
        },
        reload: async () => {
          reloads += 1
          runTransforms()
        },
        get: async ({ integrationID }: { readonly integrationID: string }) => ({
          data: {
            id: integrationID,
            name: integrationID,
            connections: activeConnections.has(integrationID) ? [activeConnections.get(integrationID)!] : [],
          },
        }),
        list: async () => ({
          data: [...activeConnections.entries()].map(([id, conn]) => ({
            id,
            name: id,
            connections: [conn],
          })),
        }),
        connection: {
          active: async (integrationID: string) => activeConnections.get(integrationID),
          resolve: async () => undefined,
          status: async () => {},
        },
      })
    },
  }
}

const bootClean = async (
  spec: PluginHostSpec = {},
  mutate?: (ctx: Parameters<typeof plugin.setup>[0], integration: IntegrationRecorder) => void,
) => {
  const root = makeTempDir("acp-v2-82-")
  const projectDir = spec.directory ?? isolateCleanEnv(root)
  const host = pluginHostDouble({ ...spec, directory: projectDir })
  const integration = createIntegrationRecorder()
  integration.attach(host.context)
  mutate?.(host.context, integration)
  const cleanup = await plugin.setup(host.context)
  if (typeof cleanup === "function") cleanups.push(cleanup)
  return { host, integration, root, projectDir }
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  for (const [key, prev] of savedEnv.entries()) {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP-V2-82 Slice 1: defaultTier, optIn precedence, and 3-Tier-1 default registration", () => {
  test("built-in profiles declare defaultTier: tier-1 on devin/antigravity/cursor and compatibility on claude-acp/github-copilot", () => {
    expect(Reflect.get(devinProfile, "defaultTier")).toBe("tier-1")
    expect(Reflect.get(antigravityProfile, "defaultTier")).toBe("tier-1")
    expect(Reflect.get(cursorProfile, "defaultTier")).toBe("tier-1")
    expect(Reflect.get(claudeAcpProfile, "defaultTier")).toBe("compatibility")
    expect(Reflect.get(githubCopilotProfile, "defaultTier")).toBe("compatibility")
  })

  test("clean setupDelegation registers only {antigravity, cursor, devin} across providers, /connect, and agents while keeping safety hooks intact", async () => {
    const { host, integration } = await bootClean()

    expect([...host.providers.keys()].sort()).toEqual(["antigravity", "cursor", "devin"])
    expect([...host.languages.keys()].sort()).toEqual(["antigravity", "cursor", "devin"])
    expect([...new Set(integration.updatedIds)].sort()).toEqual(["antigravity", "cursor", "devin"])
    expect([...new Set(integration.methodIds)].sort()).toEqual(["antigravity", "cursor", "devin"])

    const agentIds = [...hostDoubleCalls(host.context).agentRows.keys()].sort()
    expect(agentIds).toEqual(["antigravity-delegate", "cursor-delegate", "devin-delegate"])
    expect(agentIds).not.toContain("claude-acp-delegate")
    expect(agentIds).not.toContain("github-copilot-delegate")

    // Safety hooks remain intact for inactive compatibility adapters.
    const replayEvent = {
      model: { providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt-5") },
      messages: [
        {
          role: "assistant" as const,
          content: [
            {
              type: "tool-call" as const,
              id: "tc_compat",
              name: "read",
              input: { path: "README.md" },
              providerExecuted: true,
              providerMetadata: { "claude-acp": { sig: "s1" } },
            },
            {
              type: "tool-result" as const,
              id: "tc_compat",
              name: "read",
              result: { type: "text" as const, value: "ok" },
              providerExecuted: true,
              providerMetadata: { "claude-acp": { sig: "s1" } },
            },
          ],
        },
      ],
    }
    sanitizeContextReplay(replayEvent)
    expect(replayEvent.messages[0]?.content.some((part) => part.type === "tool-result")).toBe(false)

    expect(
      isProviderAllowedByBridge({
        targetProviderID: "claude-acp",
        activeHarnessProviderID: "devin",
        bridgeMode: "same-provider",
      }),
    ).toBe(false)
    expect(
      isProviderAllowedByBridge({
        targetProviderID: "github-copilot-acp",
        activeHarnessProviderID: "devin",
        bridgeMode: "same-provider",
      }),
    ).toBe(false)
  })

  test("harnesses.<id>.enabled stays retired, non-boolean optIn rejects fail-closed, and optIn on Tier-1 warns-and-ignores", () => {
    expect(RETIRED_HARNESS_OPTION_KEYS.has("enabled")).toBe(true)
    expect(() => parseSetupOptions({ harnesses: { "claude-acp": { enabled: true } } })).toThrow(/is retired/)
    expect(() => parseSetupOptions({ harnesses: { "claude-acp": { optIn: "yes" } } })).toThrow(/optIn.*boolean/)
    expect(() => parseSetupOptions({ harnesses: { devin: { optIn: 1 } } })).toThrow(/optIn.*boolean/)

    const tier1OptIn = parseSetupOptions({
      harnesses: {
        devin: { optIn: false },
        antigravity: { optIn: true },
        cursor: { optIn: false },
      },
    })
    expect(tier1OptIn.warnings).toHaveLength(3)
    expect(tier1OptIn.warnings.every((w) => w.includes("optIn") && w.includes("Tier-1"))).toBe(true)
    expect(Object.hasOwn(tier1OptIn.harnesses?.devin ?? {}, "optIn")).toBe(false)
    expect(Object.hasOwn(tier1OptIn.harnesses?.antigravity ?? {}, "optIn")).toBe(false)
    expect(Object.hasOwn(tier1OptIn.harnesses?.cursor ?? {}, "optIn")).toBe(false)

    const compatOptIn = parseSetupOptions({
      harnesses: {
        "claude-acp": { optIn: true },
        "github-copilot": { optIn: false },
      },
    })
    expect(compatOptIn.warnings).toEqual([])
    expect(Reflect.get(compatOptIn.harnesses?.["claude-acp"] ?? {}, "optIn")).toBe(true)
    expect(Reflect.get(compatOptIn.harnesses?.["github-copilot"] ?? {}, "optIn")).toBe(false)
  })

  test("precedence enforces project-kv > global-kv > declarative optIn > legacy signals > default-off, and explicit false overrides signals across restarts", async () => {
    const declOnly = resolveStoredProviderOverride({
      scope: "project",
      harnessId: "claude-acp",
      globalDoc: { overrides: {} },
      projectDoc: { overrides: {} },
      declarative: { optIn: true } satisfies Record<string, unknown>,
    })
    expect(declOnly.override.enabled).toBe(true)
    expect(declOnly.sources.enabled).toBe("declarative")

    // Unstamped older KV yields to explicit declarative optIn (F-12); freshly stamped KV wins
    // with project-kv > global-kv > declarative precedence.
    const unstampedGlobalYields = resolveStoredProviderOverride({
      scope: "project",
      harnessId: "claude-acp",
      globalDoc: { overrides: { "claude-acp": { enabled: false } } },
      projectDoc: { overrides: {} },
      declarative: { optIn: true } satisfies Record<string, unknown>,
    })
    expect(unstampedGlobalYields.override.enabled).toBe(true)
    expect(unstampedGlobalYields.sources.enabled).toBe("declarative")

    const fpRoot = makeTempDir("acp-v2-82-fp-prec-")
    const fpProjectDir = isolateCleanEnv(fpRoot)
    const fpStorage = hostStorage()
    let fpDeclarative: { readonly optIn?: boolean } = { optIn: true }
    const fpStore = createProviderSettingsStore({
      storage: { ...fpStorage, lockScope: PLUGIN_ID },
      secretStore: createMemorySecretStore(),
      osEnv: resolveCrossOsEnv({ env: { ...process.env } }),
      activeProjectDirectory: fpProjectDir,
      declarativeFor: () => fpDeclarative,
    })
    await fpStore.setEnabled({ kind: "global" }, "claude-acp", false)
    const globalBeatsDecl = await fpStore.getEffectiveOverrideDetail(
      { kind: "project", directory: fpProjectDir },
      "claude-acp",
    )
    expect(globalBeatsDecl.override.enabled).toBe(false)
    expect(globalBeatsDecl.sources.enabled).toBe("global-kv")

    await fpStore.setEnabled({ kind: "project", directory: fpProjectDir }, "claude-acp", true)
    const projectBeatsGlobal = await fpStore.getEffectiveOverrideDetail(
      { kind: "project", directory: fpProjectDir },
      "claude-acp",
    )
    expect(projectBeatsGlobal.override.enabled).toBe(true)
    expect(projectBeatsGlobal.sources.enabled).toBe("project-kv")

    fpDeclarative = { optIn: false }
    const editedDeclSupersedes = await fpStore.getEffectiveOverrideDetail(
      { kind: "project", directory: fpProjectDir },
      "claude-acp",
    )
    expect(editedDeclSupersedes.override.enabled).toBe(false)
    expect(editedDeclSupersedes.sources.enabled).toBe("declarative")

    // Declarative optIn: true activates claude-acp across providers, /connect, and agents.
    const optedIn = await bootClean({
      options: { harnesses: { "claude-acp": { optIn: true } } },
    })
    expect([...optedIn.host.providers.keys()].sort()).toEqual(["antigravity", "claude-acp", "cursor", "devin"])
    expect([...new Set(optedIn.integration.updatedIds)].sort()).toEqual(["antigravity", "claude-acp", "cursor", "devin"])
    expect(hostDoubleCalls(optedIn.host.context).agentRows.has("claude-acp-delegate")).toBe(true)

    // Explicit optIn: false strictly overrides Signals 4-7 across restarts.
    const root = makeTempDir("acp-v2-82-optout-")
    const projectDir = isolateCleanEnv(root)
    const storage = hostStorage()
    storage.map.set("auth-state/claude-acp", {
      v: 1,
      harness: "claude-acp",
      state: "signed-in",
      recordedAt: "2026-12-26T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct_1",
      accounts: [
        {
          accountId: "acct_1",
          label: "Work",
          recordedAt: "2026-12-26T00:00:00.000Z",
          ownership: { kind: "steward-local" },
        },
      ],
    })
    const declOptOut = await bootClean(
      {
        directory: projectDir,
        storage,
        options: { harnesses: { "claude-acp": { optIn: false } } },
      },
      (ctx, integration) => {
        integration.setActiveConnection("claude-acp", { type: "credential", id: "cred_1", label: "Saved" })
        Reflect.set(ctx.agent, "list", async () => ({
          data: [{ id: "custom-claude", mode: "subagent", model: { providerID: "claude-acp", id: "sonnet" } }],
        }))
      },
    )
    expect(declOptOut.host.providers.has("claude-acp")).toBe(false)
    expect(declOptOut.integration.updatedIds).not.toContain("claude-acp")
    expect(hostDoubleCalls(declOptOut.host.context).agentRows.has("claude-acp-delegate")).toBe(false)

    // Persisted KV enabled: false also overrides Signals 4-7 across a fresh restart.
    const osEnv = resolveCrossOsEnv({ env: { ...process.env } })
    const preStore = createProviderSettingsStore({
      storage: { ...storage, lockScope: "hmoc-steward-acp" },
      secretStore: createMemorySecretStore(),
      osEnv,
      activeProjectDirectory: projectDir,
    })
    await preStore.setEnabled({ kind: "project", directory: projectDir }, "claude-acp", false)
    const kvOptOut = await bootClean(
      { directory: projectDir, storage },
      (ctx, integration) => {
        integration.setActiveConnection("claude-acp", { type: "credential", id: "cred_1", label: "Saved" })
        Reflect.set(ctx.agent, "list", async () => ({
          data: [{ id: "custom-claude", mode: "subagent", model: { providerID: "claude-acp", id: "sonnet" } }],
        }))
      },
    )
    expect(kvOptOut.host.providers.has("claude-acp")).toBe(false)
    expect(kvOptOut.integration.updatedIds).not.toContain("claude-acp")
    expect(hostDoubleCalls(kvOptOut.host.context).agentRows.has("claude-acp-delegate")).toBe(false)
  })
})

describe("ACP-V2-82 Slice 2: 7 O(1) zero-spawn legacy auto-activation signals and catalog-evidence exclusion", () => {
  const writeZeroSpawnBin = (dir: string, name: string, marker: string): string => {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    writeFileSync(file, `#!/bin/sh\necho "$@" >> "${marker}"\nexit 0\n`, { mode: 0o755 })
    chmodSync(file, 0o755)
    return file
  }

  const withScanGuard = () => {
    const storage = hostStorage()
    let scanCalls = 0
    storage.scan = async () => {
      scanCalls += 1
      throw new Error("ctx.storage.scan is forbidden during compat activation")
    }
    return { storage, getScanCalls: () => scanCalls }
  }

  test("Signal 1: ctx.options overlay or flat bin auto-activates with zero spawns and zero storage.scan", async () => {
    const root = makeTempDir("acp-v2-82-sig1-")
    const projectDir = isolateCleanEnv(root)
    const marker = join(root, "spawned")
    const claudeBin = writeZeroSpawnBin(join(root, "bin"), "claude-agent-acp", marker)
    const copilotBin = writeZeroSpawnBin(join(root, "bin"), "copilot", marker)
    const { storage, getScanCalls } = withScanGuard()

    const { host, integration } = await bootClean({
      directory: projectDir,
      storage,
      options: {
        harnesses: { "claude-acp": { bin: claudeBin } },
        copilot_bin: copilotBin,
      },
    })
    expect([...host.providers.keys()].sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot-acp",
    ])
    expect([...new Set(integration.updatedIds)].sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot-acp",
    ])
    expect(getScanCalls()).toBe(0)
    expect(existsSync(marker)).toBe(false)
  })

  test("Signal 2: profile launch env overrides (CLAUDE_CODE_ACP, COPILOT_ACP_BIN) auto-activate with zero spawns", async () => {
    const root = makeTempDir("acp-v2-82-sig2-")
    const projectDir = isolateCleanEnv(root)
    const marker = join(root, "spawned")
    const claudeBin = writeZeroSpawnBin(join(root, "bin"), "claude-agent-acp", marker)
    const copilotBin = writeZeroSpawnBin(join(root, "bin"), "copilot", marker)
    setEnv("CLAUDE_CODE_ACP", claudeBin)
    setEnv("COPILOT_ACP_BIN", copilotBin)
    const { storage, getScanCalls } = withScanGuard()

    const { host } = await bootClean({ directory: projectDir, storage })
    expect(host.providers.has("claude-acp")).toBe(true)
    expect(host.providers.has("github-copilot-acp")).toBe(true)
    expect(getScanCalls()).toBe(0)
    expect(existsSync(marker)).toBe(false)
  })

  test("Signal 3: positive settings KV intent (binaryPath, bridgeMode, harness env, raw optIn: true) auto-activates; null binaryPath, shared-global env, and explicit OFF do not", async () => {
    const root = makeTempDir("acp-v2-82-sig3-")
    const projectDir = isolateCleanEnv(root)
    const marker = join(root, "spawned")
    const claudeBin = writeZeroSpawnBin(join(root, "bin"), "claude-agent-acp", marker)
    const { storage, getScanCalls } = withScanGuard()
    const osEnv = resolveCrossOsEnv({ env: { ...process.env } })
    const preStore = createProviderSettingsStore({
      storage: { ...storage, lockScope: PLUGIN_ID },
      secretStore: createMemorySecretStore(),
      osEnv,
      activeProjectDirectory: projectDir,
    })

    // Non-positive KV: null binaryPath + shared-global env must NOT activate either compat adapter.
    await preStore.setBinaryPath({ kind: "global" }, "claude-acp", null)
    await preStore.setEnv({ kind: "global" }, { kind: "shared-global" }, "SHARED_FLAG", "1", false)
    const cleanBoot = await bootClean({ directory: projectDir, storage })
    expect(cleanBoot.host.providers.has("claude-acp")).toBe(false)
    expect(cleanBoot.host.providers.has("github-copilot-acp")).toBe(false)

    // Positive KV: non-null binaryPath on claude-acp + harness-scoped env on github-copilot.
    await preStore.setBinaryPath({ kind: "global" }, "claude-acp", claudeBin)
    await preStore.setEnv(
      { kind: "project", directory: projectDir },
      { kind: "harness", harnessId: "github-copilot" },
      "CUSTOM_COPILOT_FLAG",
      "1",
      false,
    )
    const activeBoot = await bootClean({ directory: projectDir, storage })
    expect(activeBoot.host.providers.has("claude-acp")).toBe(true)
    expect(activeBoot.host.providers.has("github-copilot-acp")).toBe(true)

    // Explicit OFF in KV strictly overrides positive binaryPath / harness env.
    await preStore.setEnabled({ kind: "project", directory: projectDir }, "claude-acp", false)
    await preStore.setEnabled({ kind: "global" }, "github-copilot", false)
    const offBoot = await bootClean({ directory: projectDir, storage })
    expect(offBoot.host.providers.has("claude-acp")).toBe(false)
    expect(offBoot.host.providers.has("github-copilot-acp")).toBe(false)
    expect(getScanCalls()).toBe(0)
    expect(existsSync(marker)).toBe(false)
  })

  test("Signal 4: auth-state/<id> with signed-in or accounts auto-activates; signed-out with zero accounts does not", async () => {
    const root = makeTempDir("acp-v2-82-sig4-")
    const projectDir = isolateCleanEnv(root)
    const { storage, getScanCalls } = withScanGuard()

    storage.map.set("auth-state/claude-acp", {
      v: 1,
      harness: "claude-acp",
      state: "signed-out",
      recordedAt: "2026-12-26T00:00:00.000Z",
      authEpoch: 1,
    })
    storage.map.set("auth-state/github-copilot", {
      v: 1,
      harness: "github-copilot",
      state: "signed-in",
      recordedAt: "2026-12-26T00:00:00.000Z",
      authEpoch: 1,
    })

    const { host } = await bootClean({ directory: projectDir, storage })
    expect(host.providers.has("claude-acp")).toBe(false)
    expect(host.providers.has("github-copilot-acp")).toBe(true)

    // Adding an account record to claude-acp (even while pending-login / signed-out) activates Signal 4.
    storage.map.set("auth-state/claude-acp", {
      v: 1,
      harness: "claude-acp",
      state: "signed-out",
      recordedAt: "2026-12-26T00:00:00.000Z",
      authEpoch: 2,
      activeAccountId: "acct_pending",
      accounts: [
        {
          accountId: "acct_pending",
          label: "Pending",
          recordedAt: "2026-12-26T00:00:00.000Z",
          ownership: { kind: "steward-local" },
          authStatus: "pending-login",
        },
      ],
    })
    const second = await bootClean({ directory: projectDir, storage })
    expect(second.host.providers.has("claude-acp")).toBe(true)
    expect(getScanCalls()).toBe(0)
  })

  test("Signal 5: ctx.integration.connection.active(provider) auto-activates with zero spawns", async () => {
    const root = makeTempDir("acp-v2-82-sig5-")
    const projectDir = isolateCleanEnv(root)
    const { storage, getScanCalls } = withScanGuard()

    const { host, integration } = await bootClean(
      { directory: projectDir, storage },
      (_ctx, rec) => {
        rec.setActiveConnection("github-copilot-acp", { type: "credential", id: "cred_gh_1", label: "Work GH" })
      },
    )
    expect(host.providers.has("github-copilot-acp")).toBe(true)
    expect(host.providers.has("claude-acp")).toBe(false)
    expect(integration.updatedIds).toContain("github-copilot-acp")
    expect(integration.updatedIds).not.toContain("claude-acp")
    expect(getScanCalls()).toBe(0)
  })

  test("Signal 6: non-empty accounts/<id>/ dir or provider-secrets.json keys auto-activate; empty dir or shared-global secrets do not", async () => {
    const root = makeTempDir("acp-v2-82-sig6-")
    const projectDir = isolateCleanEnv(root)
    const osEnv = resolveCrossOsEnv({ env: { ...process.env } })
    const dataRoot = pathFor(osEnv.platform).join(resolveOsDirs(osEnv).data, PLUGIN_ID)
    const claudeAcctDir = join(dataRoot, "accounts", "claude-acp")
    const copilotAcctDir = join(dataRoot, "accounts", "github-copilot")
    mkdirSync(claudeAcctDir, { recursive: true })
    mkdirSync(copilotAcctDir, { recursive: true })
    const sharedKey = ["global", "shared-global", testToken("SOME_", "KEY")].join("\0")
    const sharedVal = testToken("val", "")
    const copilotSecretKey = ["account", "github-copilot", "acct_gh", testToken("COPILOT_", "GITHUB_TOKEN")].join("\0")
    const copilotSecretVal = testToken("tok-", "test")
    writeFileSync(
      join(dataRoot, "provider-secrets.json"),
      JSON.stringify({ v: 1, entries: { [sharedKey]: sharedVal } }),
    )
    const { storage, getScanCalls } = withScanGuard()

    // Empty account dirs + shared-global secret only -> neither activates.
    const emptyBoot = await bootClean({ directory: projectDir, storage })
    expect(emptyBoot.host.providers.has("claude-acp")).toBe(false)
    expect(emptyBoot.host.providers.has("github-copilot-acp")).toBe(false)

    // Populate accounts/claude-acp/acct_1 AND a github-copilot key in provider-secrets.json.
    mkdirSync(join(claudeAcctDir, "acct_1"), { recursive: true })
    writeFileSync(
      join(dataRoot, "provider-secrets.json"),
      JSON.stringify({
        v: 1,
        entries: {
          [sharedKey]: sharedVal,
          [copilotSecretKey]: copilotSecretVal,
        },
      }),
    )
    const activeBoot = await bootClean({ directory: projectDir, storage })
    expect(activeBoot.host.providers.has("claude-acp")).toBe(true)
    expect(activeBoot.host.providers.has("github-copilot-acp")).toBe(true)
    expect(getScanCalls()).toBe(0)
  })

  test("Signal 7: ctx.agent.list() referencing a compat provider ID auto-activates with zero spawns", async () => {
    const root = makeTempDir("acp-v2-82-sig7-")
    const projectDir = isolateCleanEnv(root)
    const { storage, getScanCalls } = withScanGuard()

    const { host } = await bootClean({ directory: projectDir, storage }, (ctx) => {
      Reflect.set(ctx.agent, "list", async () => ({
        data: [
          { id: "claude-reviewer", mode: "subagent", model: { providerID: "claude-acp", id: "claude-sonnet-4-6" } },
        ],
      }))
    })
    expect(host.providers.has("claude-acp")).toBe(true)
    expect(host.providers.has("github-copilot-acp")).toBe(false)
    expect(getScanCalls()).toBe(0)
  })

  test("catalog-evidence/* alone NEVER auto-activates a compatibility adapter", async () => {
    const root = makeTempDir("acp-v2-82-cat-excl-")
    const projectDir = isolateCleanEnv(root)
    const { storage, getScanCalls } = withScanGuard()

    storage.map.set("catalog-evidence/claude-acp", {
      v: 1,
      harness: "claude-acp",
      updates: [
        {
          harness: "claude-acp",
          acpBinary: { path: "/usr/local/bin/claude-agent-acp", version: "0.118.1" },
          authEpoch: 0,
          cwd: projectDir,
          observedAt: "2026-12-26T00:00:00.000Z",
          model: { current: "claude-sonnet-4-6", choices: ["claude-sonnet-4-6"] },
        },
      ],
    })
    storage.map.set("catalog-evidence/github-copilot", {
      v: 1,
      harness: "github-copilot",
      updates: [
        {
          harness: "github-copilot",
          acpBinary: { path: "/usr/local/bin/copilot", version: "1.0.129" },
          authEpoch: 0,
          cwd: projectDir,
          observedAt: "2026-12-26T00:00:00.000Z",
          model: { current: "gpt-5.4", choices: ["gpt-5.4"] },
        },
      ],
    })

    const { host, integration } = await bootClean({ directory: projectDir, storage })
    expect([...host.providers.keys()].sort()).toEqual(["antigravity", "cursor", "devin"])
    expect([...new Set(integration.updatedIds)].sort()).toEqual(["antigravity", "cursor", "devin"])
    expect(getScanCalls()).toBe(0)
  })
})

describe("ACP-V2-82 Slice 3: /acp-harnesses [OFF · compat] live lazy mount, TUI badge, and GUI parity", () => {
  const invokeRpc = async (
    host: ReturnType<typeof pluginHostDouble>,
    method: keyof typeof STEWARD_PROVIDER_RPC.methods,
    input: unknown,
  ): Promise<unknown> => {
    const spec = STEWARD_PROVIDER_RPC.methods[method]
    const validatedInput = await spec.input["~standard"].validate(input)
    if ("issues" in validatedInput && validatedInput.issues !== undefined) {
      throw new Error(validatedInput.issues[0]?.message ?? "invalid input")
    }
    const reg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
    const handler = reg?.handlers[method]
    if (handler === undefined) throw new Error(`missing RPC handler: ${method}`)
    const rawOutput = await handler("value" in validatedInput ? validatedInput.value : input, {
      signal: new AbortController().signal,
      error: (code: string, message: string) => {
        throw new Error(`${code}: ${message}`)
      },
    })
    const validatedOutput = await spec.output["~standard"].validate(rawOutput)
    if ("issues" in validatedOutput && validatedOutput.issues !== undefined) {
      throw new Error(validatedOutput.issues[0]?.message ?? "invalid output")
    }
    return "value" in validatedOutput ? validatedOutput.value : rawOutput
  }

  const writeFakeAcpWrapper = (binDir: string, binName: string, dialect: string, configPath: string): string => {
    mkdirSync(binDir, { recursive: true })
    const file = join(binDir, binName)
    writeFileSync(
      file,
      [
        "#!/bin/sh",
        `export FAKE_ACP_DIALECT=${JSON.stringify(dialect)}`,
        `export FAKE_ACP_CONFIG=${JSON.stringify(configPath)}`,
        `exec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(FAKE_BIN)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    )
    chmodSync(file, 0o755)
    return file
  }

  test("providers.list exposes all 5 candidateProfiles with defaultTier; toggling an inactive compat adapter ON live mounts it, arms evaluate witness, updates stewardProviders, reconciles /connect, reloads providers, and runs post-mount discovery catch-up", async () => {
    const root = makeTempDir("acp-v2-82-lazy-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const fakeBinDir = join(root, "path-bin")
    const cfgPath = join(root, "claude-catalog.json")
    writeFileSync(
      cfgPath,
      JSON.stringify([
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-sonnet-4-6",
          options: [
            { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
            { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
          ],
        },
      ]),
    )
    writeFakeAcpWrapper(fakeBinDir, "claude-agent-acp", "claude-acp", cfgPath)
    setEnv("PATH", fakeBinDir)
    const discoveryOptIn = optInStartupDiscovery()
    cleanups.push(() => discoveryOptIn.restore())

    const storage = hostStorage()
    const { host, integration } = await bootClean({ directory: projectDir, storage })

    // 1. Before toggle: claude-acp & github-copilot appear in /acp-harnesses as [OFF · compat]
    //    but are NOT mounted in providers, languages, /connect, or agents.
    const listedBefore = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: projectDir } })
    const rowsBefore = isPlainRecord(listedBefore) && Array.isArray(listedBefore["providers"])
      ? listedBefore["providers"].filter(isPlainRecord)
      : []
    expect(rowsBefore.map((r) => r["harnessId"]).sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot",
    ])
    expect(rowsBefore.find((r) => r["harnessId"] === "devin")).toMatchObject({
      defaultTier: "tier-1",
      enabled: true,
    })
    expect(rowsBefore.find((r) => r["harnessId"] === "claude-acp")).toMatchObject({
      defaultTier: "compatibility",
      enabled: false,
    })
    expect(rowsBefore.find((r) => r["harnessId"] === "github-copilot")).toMatchObject({
      defaultTier: "compatibility",
      enabled: false,
    })
    expect(host.providers.has("claude-acp")).toBe(false)
    expect(host.languages.has("claude-acp")).toBe(false)
    expect(integration.updatedIds).not.toContain("claude-acp")
    expect(hostDoubleCalls(host.context).agentRows.has("claude-acp-delegate")).toBe(false)

    // Pre-grab the dispatch cell for claude-acp to verify armEvaluateWitness fires on live lazy mount,
    // and seed a /connect credential so we prove reconcileHarness runs on live mount.
    const claudeCell = dispatchCellFor("claude-acp", claudeAcpProfile.sentinelModel, host.context.location)
    const armSpy = spyOn(claudeCell, "armEvaluateWitness")
    cleanups.push(() => armSpy.mockRestore())
    integration.setActiveConnection("claude-acp", {
      type: "credential",
      id: "cred_claude_live",
      label: "Claude Connect",
      method: "external",
    })
    const reloadsBefore = host.providerReloads
    const integrationReloadsBefore = integration.reloadCount()

    // 2. Live toggle ON via providers.setEnabled!
    const enabledRes = await invokeRpc(host, "providers.setEnabled", {
      scope: { kind: "project", directory: projectDir },
      harnessId: "claude-acp",
      enabled: true,
    })
    expect(isPlainRecord(enabledRes) && isPlainRecord(enabledRes["provider"]) ? enabledRes["provider"] : undefined)
      .toMatchObject({ harnessId: "claude-acp", defaultTier: "compatibility", enabled: true })

    expect(host.providers.has("claude-acp")).toBe(true)
    expect(host.providers.get("claude-acp")?.["activation"]).toBe("enabled")
    expect(host.languages.has("claude-acp")).toBe(true)
    expect(hostDoubleCalls(host.context).agentRows.has("claude-acp-delegate")).toBe(true)
    expect(armSpy).toHaveBeenCalled()
    expect(integration.reloadCount()).toBeGreaterThan(integrationReloadsBefore)
    expect(integration.updatedIds).toContain("claude-acp")
    expect(host.providerReloads).toBeGreaterThan(reloadsBefore)

    // Verify reconcileHarness reconciled the /connect credential into auth-state/claude-acp.
    const authAfterMount = await readAuthState(storage, "claude-acp")
    expect(authAfterMount?.accounts?.some((a) => a.label === "Claude Connect")).toBe(true)

    // Verify stewardProviders includes claude-acp via public execution + prompt-steer behavior.
    const promptHook = hostDoubleCalls(host.context).hooks.find(
      (hook) => hook.surface === "session" && hook.name === "prompt",
    )
    expect(promptHook).toBeDefined()
    host.emitEvent({
      type: "session.step.started",
      data: {
        sessionID: "ses_lazy_claude",
        model: { providerID: "claude-acp", id: "claude-sonnet-4-6" },
      },
    })
    await Bun.sleep(15)
    const steerEvent = { sessionID: "ses_lazy_claude", delivery: "steer", prompt: { text: "hi" } }
    await promptHook!.callback(steerEvent)
    expect(steerEvent.delivery).toBe("queue")

    // Verify post-mount discovery catch-up populated real models (not just sentinel nd-delegate).
    let discoveredModels: string[] = []
    for (let i = 0; i < 80; i += 1) {
      discoveredModels = [...(hostDoubleProviderRows(host.context).get("claude-acp")?.models.keys() ?? [])]
      if (discoveredModels.includes("claude-sonnet-4-6")) break
      await Bun.sleep(25)
    }
    expect(discoveredModels).toContain("claude-sonnet-4-6")

    // Idempotent second enable call must not fail or double-mount.
    await expect(
      invokeRpc(host, "providers.setEnabled", {
        scope: { kind: "project", directory: projectDir },
        harnessId: "claude-acp",
        enabled: true,
      }),
    ).resolves.toBeDefined()

    // 3. Toggling OFF live omits the compat adapter completely (no disabled provider row or dangling integrationID)
    //    and persists across restart (does not self-reactivate).
    await invokeRpc(host, "providers.setEnabled", {
      scope: { kind: "project", directory: projectDir },
      harnessId: "claude-acp",
      enabled: false,
    })
    expect(host.providers.has("claude-acp")).toBe(false)
    expect(integration.updatedIds).not.toContain("claude-acp")

    const restarted = await bootClean({ directory: projectDir, storage })
    expect(restarted.host.providers.has("claude-acp")).toBe(false)
    expect(restarted.integration.updatedIds).not.toContain("claude-acp")
  })

  test("TUI renders [OFF · compat] badge for inactive compatibility adapters vs [OFF] for disabled Tier-1, and GUI matches parity", async () => {
    const providers: ProviderSummaryView[] = [
      {
        harnessId: "devin",
        providerId: "devin",
        displayName: "Devin",
        defaultTier: "tier-1",
        enabled: true,
        version: "3000.18.13",
        binaryPath: null,
        detectedBinaryPath: "/usr/local/bin/devin",
        bridgeMode: true,
        authKind: "oauth-browser",
        authStatus: "signed-in",
        accounts: [],
        env: [],
      },
      {
        harnessId: "cursor",
        providerId: "cursor",
        displayName: "Cursor / Grok Build",
        defaultTier: "tier-1",
        enabled: false,
        version: "2.0.25",
        binaryPath: null,
        detectedBinaryPath: "/usr/local/bin/grok",
        bridgeMode: true,
        authKind: "oauth-browser",
        authStatus: "unknown",
        accounts: [],
        env: [],
      },
      {
        harnessId: "claude-acp",
        providerId: "claude-acp",
        displayName: "Claude Agent ACP",
        defaultTier: "compatibility",
        enabled: false,
        version: null,
        binaryPath: null,
        detectedBinaryPath: null,
        bridgeMode: true,
        authKind: "oauth-browser",
        authStatus: "unknown",
        accounts: [],
        env: [],
      },
    ]
    const setEnabledCalls: Array<{ readonly harnessId: string; readonly enabled: boolean }> = []
    const mockRpc = {
      "providers.list": async (_input: { readonly scope: ProviderScope }) => ({
        hostLabel: "compat-host",
        lastCheckedAt: null,
        providers: providers.map((p) => ({ ...p })),
      }),
      "providers.setEnabled": async (input: { readonly scope: ProviderScope; readonly harnessId: string; readonly enabled: boolean }) => {
        setEnabledCalls.push({ harnessId: input.harnessId, enabled: input.enabled })
        const idx = providers.findIndex((p) => p.harnessId === input.harnessId)
        if (idx >= 0) providers[idx] = { ...providers[idx]!, enabled: input.enabled }
        return { provider: providers[idx]! }
      },
      "providers.permissions.listDenies": async () => ({ denies: [] }),
      events: { on: () => () => {} },
    }

    // TUI testRender
    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-compat-badge", {
          client: { rpc: () => mockRpc },
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => {
      if (!rendered.renderer.isDestroyed) rendered.renderer.destroy()
    })
    try {
      await tick(rendered)
      const setupCleanup = await tuiPlugin.setup(ctxHost!.context)
      if (typeof setupCleanup === "function") cleanups.push(setupCleanup)
      ctxHost!.dispatch("steward.acp.harnesses")
      const f0 = await untilFrame(rendered, (f) => f.includes("Claude Agent ACP") && f.includes("Cursor / Grok Build"))
      expect(f0).toContain("[ON]")
      expect(f0).toContain("[OFF]")
      expect(f0).toContain("[OFF · compat]")

      // Navigate to Claude Agent ACP (index 2) and toggle ON ('e').
      rendered.mockInput.pressArrow("down")
      rendered.mockInput.pressArrow("down")
      await tick(rendered, 30)
      const detailCompat = frame(rendered)
      expect(detailCompat).toContain("Runtime · Claude Agent ACP")
      expect(detailCompat).toContain("[OFF · compat]")

      rendered.mockInput.pressKey("e")
      await tick(rendered, 40)
      expect(setEnabledCalls).toContainEqual({ harnessId: "claude-acp", enabled: true })
      expect(frame(rendered)).not.toContain("[OFF · compat]")
    } finally {
      rendered.renderer.destroy()
    }

    // Reset claude-acp back to OFF for GUI parity check.
    providers[2] = { ...providers[2]!, enabled: false }
    setEnabledCalls.length = 0
    const gui = mountPsychoscriptGui({ rpc: mockRpc })
    gui.render("claude-acp")
    await gui.flush()
    const guiRoot = gui.render("claude-acp")
    expect(nodeText(guiRoot)).toContain("[OFF · compat]")
    expect(findNode(guiRoot, (node) => node.type === "button" && node.props["text"] === "Claude Agent ACP [OFF · compat]")).toBeDefined()
    expect(findNode(guiRoot, (node) => node.type === "button" && node.props["text"] === "Cursor / Grok Build (disabled)")).toBeDefined()
  })

  test("Seat B #4a: pre-mount provider collision rejects cleanly, preserves prior KV, dynamically hides collided harness from providers.list, and rejects repeat toggle", async () => {
    const root = makeTempDir("acp-v2-82-collision-kv-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const storage = hostStorage()
    const { host } = await bootClean({ directory: projectDir, storage })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    // Inject an external non-Steward provider owning "claude-acp" before lazy mount.
    hostDoubleProviderBase(host.context).set("claude-acp", {
      provider: { id: "claude-acp", name: "External Claude", package: "npm:external-claude" },
      models: new Map([["ext-model", { id: "ext-model" }]]),
    })
    await host.context.provider.reload()

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    try {
      await expect(
        invokeRpc(host, "providers.setEnabled", {
          scope: projectScope,
          harnessId: "claude-acp",
          enabled: true,
        }),
      ).rejects.toThrow(/rejected:/)

      const store = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv: resolveCrossOsEnv(),
        activeProjectDirectory: projectDir,
      })
      const docAfterFirst = await store.readScope(projectScope)
      expect(docAfterFirst.overrides["claude-acp"]).toBeUndefined()

      // providers.list must dynamically filter out the newly collided harness.
      const listed = await invokeRpc(host, "providers.list", { scope: projectScope })
      const rows = isPlainRecord(listed) && Array.isArray(listed["providers"])
        ? listed["providers"].filter(isPlainRecord)
        : []
      expect(rows.map((r) => r["harnessId"])).not.toContain("claude-acp")

      // A second click on the collided harness must also reject and leave KV untouched.
      await expect(
        invokeRpc(host, "providers.setEnabled", {
          scope: projectScope,
          harnessId: "claude-acp",
          enabled: true,
        }),
      ).rejects.toThrow(/rejected:/)
      const docAfterSecond = await store.readScope(projectScope)
      expect(docAfterSecond.overrides["claude-acp"]).toBeUndefined()
    } finally {
      warnSpy.mockRestore()
    }
  })

  test("Seat B #4b: reloadProviders failure after mountProfile rolls back provider, language, agent, /connect, stewardProviders, inactiveCompat, and KV", async () => {
    const root = makeTempDir("acp-v2-82-reload-rollback-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const storage = hostStorage()
    const { host, integration } = await bootClean({ directory: projectDir, storage })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    let failNextReload = true
    const origReload = host.context.provider.reload.bind(host.context.provider)
    const reloadSpy = spyOn(host.context.provider, "reload").mockImplementation(async () => {
      if (failNextReload) {
        failNextReload = false
        throw new Error("simulated provider reload failure")
      }
      return origReload()
    })
    cleanups.push(() => reloadSpy.mockRestore())

    await expect(
      invokeRpc(host, "providers.setEnabled", {
        scope: projectScope,
        harnessId: "claude-acp",
        enabled: true,
      }),
    ).rejects.toThrow(/simulated provider reload failure/)

    const store = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv: resolveCrossOsEnv(),
      activeProjectDirectory: projectDir,
    })
    expect((await store.readScope(projectScope)).overrides["claude-acp"]).toBeUndefined()
    expect(host.providers.has("claude-acp")).toBe(false)
    expect(host.languages.has("claude-acp")).toBe(false)
    expect(hostDoubleCalls(host.context).agentRows.has("claude-acp-delegate")).toBe(false)
    expect(integration.updatedIds).not.toContain("claude-acp")

    // Verify stewardProviders does not retain claude-acp after rollback.
    const promptHook = hostDoubleCalls(host.context).hooks.find(
      (hook) => hook.surface === "session" && hook.name === "prompt",
    )
    host.emitEvent({
      type: "session.step.started",
      data: { sessionID: "ses_rollback_claude", model: { providerID: "claude-acp", id: "nd-delegate" } },
    })
    await Bun.sleep(15)
    const steerEvent = { sessionID: "ses_rollback_claude", delivery: "steer", prompt: { text: "hi" } }
    await promptHook!.callback(steerEvent)
    expect(steerEvent.delivery).toBe("steer")

    // Retrying after reload recovers must cleanly mount the adapter.
    await expect(
      invokeRpc(host, "providers.setEnabled", {
        scope: projectScope,
        harnessId: "claude-acp",
        enabled: true,
      }),
    ).resolves.toBeDefined()
    expect(host.providers.has("claude-acp")).toBe(true)
    expect(host.languages.has("claude-acp")).toBe(true)
  })

  test("Seat B #5: concurrent ON followed by OFF mid-mountProfile serializes cleanly and skips /connect, reconcile, and discovery", async () => {
    const root = makeTempDir("acp-v2-82-on-off-race-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const storage = hostStorage()
    const { host, integration } = await bootClean({ directory: projectDir, storage })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    let enteredMount!: () => void
    const mountEntered = new Promise<void>((resolve) => {
      enteredMount = resolve
    })
    let releaseMount!: () => void
    const mountGate = new Promise<void>((resolve) => {
      releaseMount = resolve
    })
    const origTransform = host.context.provider.transform.bind(host.context.provider)
    let gateArmed = true
    const transformSpy = spyOn(host.context.provider, "transform").mockImplementation(async (fn) => {
      if (gateArmed) {
        gateArmed = false
        enteredMount()
        await mountGate
      }
      return origTransform(fn)
    })
    cleanups.push(() => transformSpy.mockRestore())

    integration.setActiveConnection("claude-acp", {
      type: "credential",
      id: "cred_race_claude",
      label: "Race Cred",
      method: "external",
    })

    const onPromise = invokeRpc(host, "providers.setEnabled", {
      scope: projectScope,
      harnessId: "claude-acp",
      enabled: true,
    })
    await mountEntered

    const offPromise = invokeRpc(host, "providers.setEnabled", {
      scope: projectScope,
      harnessId: "claude-acp",
      enabled: false,
    })
    await Bun.sleep(15)
    releaseMount()

    await Promise.all([onPromise, offPromise])

    expect(host.providers.has("claude-acp")).toBe(false)
    expect(integration.updatedIds).not.toContain("claude-acp")
    expect(await readAuthState(storage, "claude-acp")).toBeUndefined()

    const promptHook = hostDoubleCalls(host.context).hooks.find(
      (hook) => hook.surface === "session" && hook.name === "prompt",
    )
    host.emitEvent({
      type: "session.step.started",
      data: { sessionID: "ses_race_claude", model: { providerID: "claude-acp", id: "nd-delegate" } },
    })
    await Bun.sleep(15)
    const steerEvent = { sessionID: "ses_race_claude", delivery: "steer", prompt: { text: "hi" } }
    await promptHook!.callback(steerEvent)
    expect(steerEvent.delivery).toBe("steer")
  })

  test("Seat B #9 & #15: toggling OFF removes stewardProviders ownership and ON -> OFF -> ON re-runs discovery catch-up", async () => {
    const root = makeTempDir("acp-v2-82-off-on-catchup-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const fakeBinDir = join(root, "path-bin")
    mkdirSync(fakeBinDir, { recursive: true })
    setEnv("PATH", fakeBinDir)
    const discoveryOptIn = optInStartupDiscovery()
    cleanups.push(() => discoveryOptIn.restore())

    const storage = hostStorage()
    const { host } = await bootClean({ directory: projectDir, storage })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    // 1. Toggle ON without binary installed yet -> mounted with sentinel model only.
    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: true })
    expect(host.providers.has("claude-acp")).toBe(true)

    // 2. Toggle OFF -> stewardProviders must drop claude-acp (no steer rewrite).
    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: false })
    const promptHook = hostDoubleCalls(host.context).hooks.find(
      (hook) => hook.surface === "session" && hook.name === "prompt",
    )
    host.emitEvent({
      type: "session.step.started",
      data: { sessionID: "ses_off_claude", model: { providerID: "claude-acp", id: "nd-delegate" } },
    })
    await Bun.sleep(15)
    const steerWhileOff = { sessionID: "ses_off_claude", delivery: "steer", prompt: { text: "hi" } }
    await promptHook!.callback(steerWhileOff)
    expect(steerWhileOff.delivery).toBe("steer")

    // 3. Install fake claude-agent-acp binary into PATH and toggle back ON -> catchUpDiscovery runs!
    const cfgPath = join(root, "claude-reenable-catalog.json")
    writeFileSync(
      cfgPath,
      JSON.stringify([
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-sonnet-4-6",
          options: [{ value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
        },
      ]),
    )
    writeFakeAcpWrapper(fakeBinDir, "claude-agent-acp", "claude-acp", cfgPath)

    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: true })
    let discoveredModels: string[] = []
    for (let i = 0; i < 80; i += 1) {
      discoveredModels = [...(hostDoubleProviderRows(host.context).get("claude-acp")?.models.keys() ?? [])]
      if (discoveredModels.includes("claude-sonnet-4-6")) break
      await Bun.sleep(25)
    }
    expect(discoveredModels).toContain("claude-sonnet-4-6")
  })

  test("Seat A #4: project-kv enabled override preserves global legacy signals in Global scope", async () => {
    const root = makeTempDir("acp-v2-82-project-kv-global-signal-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const storage = hostStorage()
    storage.map.set("auth-state/claude-acp", {
      v: 1,
      harness: "claude-acp",
      state: "signed-in",
      recordedAt: "2026-12-26T00:00:00.000Z",
      authEpoch: 1,
    })
    const store = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv: resolveCrossOsEnv(),
      activeProjectDirectory: projectDir,
    })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }
    await store.setEnabled(projectScope, "claude-acp", false)

    const { host } = await bootClean({ directory: projectDir, storage })
    const projectList = await invokeRpc(host, "providers.list", { scope: projectScope })
    const projectRows = isPlainRecord(projectList) && Array.isArray(projectList["providers"])
      ? projectList["providers"].filter(isPlainRecord)
      : []
    expect(projectRows.find((r) => r["harnessId"] === "claude-acp")?.["enabled"]).toBe(false)

    const globalList = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
    const globalRows = isPlainRecord(globalList) && Array.isArray(globalList["providers"])
      ? globalList["providers"].filter(isPlainRecord)
      : []
    expect(globalRows.find((r) => r["harnessId"] === "claude-acp")?.["enabled"]).toBe(true)
  })

  test("Seat B #10: hmoc_steward_doctor reports enabled: false for inactive compatibility adapters on clean startup", async () => {
    const root = makeTempDir("acp-v2-82-doctor-compat-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const { host } = await bootClean({ directory: projectDir })
    const doctorTool = host.tools.get("hmoc_steward_doctor")
    expect(doctorTool).toBeDefined()
    const res = await doctorTool!.execute({}, { sessionID: "ses_doc", signal: new AbortController().signal, agent: "build" })
    const report = isPlainRecord(res.output) ? res.output : undefined
    const harnesses = Array.isArray(report?.["harnesses"]) ? report["harnesses"].filter(isPlainRecord) : []
    expect(harnesses.find((h) => h["harnessId"] === "devin")?.["enabled"]).toBe(true)
    expect(harnesses.find((h) => h["harnessId"] === "antigravity")?.["enabled"]).toBe(true)
    expect(harnesses.find((h) => h["harnessId"] === "cursor")?.["enabled"]).toBe(true)
    expect(harnesses.find((h) => h["harnessId"] === "claude-acp")).toMatchObject({
      enabled: false,
      nextSafeCommand: "/acp-harnesses",
    })
    expect(harnesses.find((h) => h["harnessId"] === "github-copilot")).toMatchObject({
      enabled: false,
      nextSafeCommand: "/acp-harnesses",
    })
  })

  test("R-08: unreadable global or active-project settings KV fails closed without falling through to legacy signals", async () => {
    const scenarios = [
      { label: "global read throws", mode: "global-throw" as const },
      { label: "project read throws", mode: "project-throw" as const },
      { label: "global corrupt non-v1", mode: "global-corrupt" as const },
      { label: "project corrupt non-v1", mode: "project-corrupt" as const },
    ]
    for (const scenario of scenarios) {
      const root = makeTempDir(`acp-v2-82-r08-${scenario.mode}-`)
      const projectDir = isolateCleanEnv(root)
      mkdirSync(projectDir, { recursive: true })
      const markerBin = join(root, "claude-bin")
      writeFileSync(markerBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      setEnv("CLAUDE_CODE_ACP", markerBin)

      const baseStorage = hostStorage()
      baseStorage.map.set("auth-state/claude-acp", {
        v: 1,
        harness: "claude-acp",
        state: "signed-in",
        recordedAt: "2026-12-26T00:00:00.000Z",
        authEpoch: 1,
      })
      const storage = {
        ...baseStorage,
        get: async (key: string) => {
          if (scenario.mode === "global-throw" && key === "provider-settings/global") {
            throw new Error("transient global KV read error")
          }
          if (scenario.mode === "project-throw" && key.startsWith("provider-settings/project/")) {
            throw new Error("transient project KV read error")
          }
          if (scenario.mode === "global-corrupt" && key === "provider-settings/global") {
            return { v: 99, corrupted: true }
          }
          if (scenario.mode === "project-corrupt" && key.startsWith("provider-settings/project/")) {
            return "corrupted-kv-string"
          }
          return baseStorage.get(key)
        },
      }
      const { host, integration } = await bootClean(
        {
          directory: projectDir,
          storage,
          options: { harnesses: { "claude-acp": { bin: markerBin } } },
        },
        (ctx, rec) => {
          rec.setActiveConnection("claude-acp", { type: "credential", id: "cred_1", label: "Saved" })
          Reflect.set(ctx.agent, "list", async () => ({
            data: [{ id: "custom-claude", mode: "subagent", model: { providerID: "claude-acp", id: "sonnet" } }],
          }))
        },
      )

      expect(host.providers.has("claude-acp"), scenario.label).toBe(false)
      expect(integration.updatedIds, scenario.label).not.toContain("claude-acp")
      expect(hostDoubleCalls(host.context).agentRows.has("claude-acp-delegate"), scenario.label).toBe(false)
      expect(host.providers.has("devin"), scenario.label).toBe(true)

      const evalStore = createProviderSettingsStore({
        storage: { ...storage, lockScope: PLUGIN_ID },
        secretStore: createMemorySecretStore(),
        osEnv: resolveCrossOsEnv({ env: { ...process.env } }),
        activeProjectDirectory: projectDir,
      })
      const decisions = await evaluateCompatActivations({
        profiles: [devinProfile, claudeAcpProfile],
        setupOptions: parseSetupOptions({ harnesses: { "claude-acp": { bin: markerBin } } }),
        settingsStore: evalStore,
        activeScope: { kind: "project", directory: projectDir },
        storage,
        osEnv: resolveCrossOsEnv({ env: { ...process.env } }),
        launchEnv: { ...process.env },
      })
      expect(decisions.get("claude-acp"), scenario.label).toEqual({
        kind: "inactive",
        reason: "unreadable-settings",
      })
    }
  })

  test("N-03: Signal 1 requires positive operational bin or bridge config — empty {}, warn-and-ignored runtimeVariant, and optIn:false never activate", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const emptyOverlay = await bootClean({
        options: {
          harnesses: {
            "claude-acp": {},
            "github-copilot": { runtimeVariant: "language-server" },
          },
        },
      })
      expect(emptyOverlay.host.providers.has("claude-acp")).toBe(false)
      expect(emptyOverlay.host.providers.has("github-copilot-acp")).toBe(false)
      expect(emptyOverlay.integration.updatedIds).not.toContain("claude-acp")
      expect(emptyOverlay.integration.updatedIds).not.toContain("github-copilot-acp")

      const bridgeOverlay = await bootClean({
        options: {
          harnesses: {
            "claude-acp": { bridge: "same-provider" },
            "github-copilot": { optIn: false },
          },
        },
      })
      expect(bridgeOverlay.host.providers.has("claude-acp")).toBe(true)
      expect(bridgeOverlay.host.providers.has("github-copilot-acp")).toBe(false)
    } finally {
      warnSpy.mockRestore()
    }
  })

  test("R-15c: Signal 7 workspace agent references stay workspace-local and never mark compat adapters enabled in Global scope", async () => {
    const root = makeTempDir("acp-v2-82-sig7-local-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const storage = hostStorage()
    const { host } = await bootClean({ directory: projectDir, storage }, (ctx) => {
      Reflect.set(ctx.agent, "list", async () => ({
        data: [
          { id: "workspace-claude", mode: "subagent", model: { providerID: "claude-acp", id: "claude-sonnet-4-6" } },
        ],
      }))
    })
    expect(host.providers.has("claude-acp")).toBe(true)

    const projectList = await invokeRpc(host, "providers.list", { scope: { kind: "project", directory: projectDir } })
    const projectRows = isPlainRecord(projectList) && Array.isArray(projectList["providers"])
      ? projectList["providers"].filter(isPlainRecord)
      : []
    expect(projectRows.find((r) => r["harnessId"] === "claude-acp")?.["enabled"]).toBe(true)

    const globalList = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
    const globalRows = isPlainRecord(globalList) && Array.isArray(globalList["providers"])
      ? globalList["providers"].filter(isPlainRecord)
      : []
    expect(globalRows.find((r) => r["harnessId"] === "claude-acp")?.["enabled"]).toBe(false)
  })

  test("R-15 / N-07 / F-07: non-swallowed integration/agent/provider reload failures trigger symmetric rollback on both OFF and ON toggles", async () => {
    const root = makeTempDir("acp-v2-82-symmetric-rollback-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const storage = hostStorage()
    let failAgentReload = false
    let failIntegrationReload = false
    let failProviderReload = false
    let agentReloadCalls = 0
    const { host, integration } = await bootClean({ directory: projectDir, storage }, (ctx) => {
      Reflect.set(ctx.agent, "reload", async () => {
        agentReloadCalls += 1
        if (failAgentReload) {
          failAgentReload = false
          throw new Error("simulated agent reload failure")
        }
      })
      const integrationSurface = Reflect.get(ctx, "integration")
      const origIntegrationReload = Reflect.get(integrationSurface, "reload")
      Reflect.set(integrationSurface, "reload", async () => {
        if (failIntegrationReload) {
          failIntegrationReload = false
          throw new Error("simulated integration reload failure")
        }
        return origIntegrationReload()
      })
    })
    const origProviderReload = host.context.provider.reload.bind(host.context.provider)
    const providerReloadSpy = spyOn(host.context.provider, "reload").mockImplementation(async () => {
      if (failProviderReload) {
        failProviderReload = false
        throw new Error("simulated provider reload failure")
      }
      return origProviderReload()
    })
    cleanups.push(() => providerReloadSpy.mockRestore())

    const projectScope: ProviderScope = { kind: "project", directory: projectDir }
    const promptHook = hostDoubleCalls(host.context).hooks.find(
      (hook) => hook.surface === "session" && hook.name === "prompt",
    )!
    const assertStewardOwnsClaude = async (expectedOwned: boolean, tag: string): Promise<void> => {
      const sid = `ses_sym_${tag}`
      host.emitEvent({
        type: "session.step.started",
        data: { sessionID: sid, model: { providerID: "claude-acp", id: "nd-delegate" } },
      })
      await Bun.sleep(15)
      const steerEvent = { sessionID: sid, delivery: "steer", prompt: { text: "hi" } }
      await promptHook.callback(steerEvent)
      expect(steerEvent.delivery, tag).toBe(expectedOwned ? "queue" : "steer")
    }

    // 1. Failing agent reload on initial lazy ON rolls back mount, /connect, stewardProviders, and KV.
    failAgentReload = true
    await expect(
      invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: true }),
    ).rejects.toThrow(/simulated agent reload failure/)
    expect(host.providers.has("claude-acp")).toBe(false)
    expect(host.languages.has("claude-acp")).toBe(false)
    expect(integration.updatedIds).not.toContain("claude-acp")
    await assertStewardOwnsClaude(false, "after-failed-on")

    // 2. Clean lazy ON succeeds.
    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: true })
    expect(host.providers.has("claude-acp")).toBe(true)
    expect(integration.updatedIds).toContain("claude-acp")
    expect(agentReloadCalls).toBeGreaterThan(0)
    await assertStewardOwnsClaude(true, "after-clean-on")

    // 3. Failing integration.reload, agent.reload, and provider.reload on toggle OFF each roll back KV AND all runtime state symmetrically!
    const offFailures = [
      { label: "off-integration-fail", arm: () => { failIntegrationReload = true }, pattern: /simulated integration reload failure/ },
      { label: "off-agent-fail", arm: () => { failAgentReload = true }, pattern: /simulated agent reload failure/ },
      { label: "off-provider-fail", arm: () => { failProviderReload = true }, pattern: /simulated provider reload failure/ },
    ]
    const store = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv: resolveCrossOsEnv(),
      activeProjectDirectory: projectDir,
    })
    for (const item of offFailures) {
      item.arm()
      await expect(
        invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: false }),
      ).rejects.toThrow(item.pattern)
      expect((await store.readScope(projectScope)).overrides["claude-acp"]?.enabled, item.label).toBe(true)
      expect(host.providers.has("claude-acp"), item.label).toBe(true)
      expect(host.providers.get("claude-acp")?.["activation"], item.label).toBe("enabled")
      expect(integration.updatedIds, item.label).toContain("claude-acp")
      await assertStewardOwnsClaude(true, item.label)
    }

    // 4. Clean toggle OFF omits claude-acp completely (no disabled row / dangling integrationID) and drops ownership.
    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: false })
    expect(host.providers.has("claude-acp")).toBe(false)
    expect(integration.updatedIds).not.toContain("claude-acp")
    await assertStewardOwnsClaude(false, "after-clean-off")
  })

  test("F-07 / N-07: reconcileCompatState prunes mountedProfiles on OFF, restores on rollback, and propagates reconcileHarness errors", async () => {
    const coordinator = createCompatLifecycleCoordinator({
      decisions: new Map([["claude-acp", { kind: "inactive", reason: "default-off" }]]),
      activeWorkspaceId: "/tmp/ws",
      platform: "darwin",
    })
    let mounted = false
    let liveEnabled = true
    let excluded = true
    let failReconcile = true
    let rolledBackFreshMount = false
    const stewardProviders = new Set<string>()
    const mountedProfiles: string[] = []
    const steps: string[] = []

    coordinator.bindRuntime({
      profileFor: (id) => (id === "claude-acp" ? claudeAcpProfile : undefined),
      isMounted: (id) => id === "claude-acp" && mounted,
      resolveLiveEnabled: () => liveEnabled,
      checkCollision: async () => {},
      addStewardProvider: (providerId) => { stewardProviders.add(providerId) },
      removeStewardProvider: (providerId) => { stewardProviders.delete(providerId) },
      addMountedProfile: (profile) => {
        if (!mountedProfiles.includes(profile.id)) mountedProfiles.push(profile.id)
      },
      removeMountedProfile: (id) => {
        const idx = mountedProfiles.indexOf(id)
        if (idx >= 0) mountedProfiles.splice(idx, 1)
      },
      hydrateProfileBeforeMount: async () => {},
      mountProfile: async (profile) => {
        mounted = true
        if (!mountedProfiles.includes(profile.id)) mountedProfiles.push(profile.id)
        return {
          armEvaluateWitness: () => {},
          rollback: async () => {
            rolledBackFreshMount = true
            mounted = false
            const idx = mountedProfiles.indexOf(profile.id)
            if (idx >= 0) mountedProfiles.splice(idx, 1)
          },
        }
      },
      setIntegrationExcluded: (_id, next) => { excluded = next },
      reloadIntegration: async () => { steps.push("reloadIntegration") },
      reconcileHarness: async () => {
        steps.push("reconcileHarness")
        if (failReconcile) {
          failReconcile = false
          throw new Error("simulated reconcile failure")
        }
      },
      reloadAgents: async () => { steps.push("reloadAgents") },
      reloadProviders: async () => { steps.push("reloadProviders") },
      catchUpDiscovery: async () => { steps.push("catchUpDiscovery") },
    })

    // 1. Failing reconcileHarness on lazy ON throws, rolls back fresh mount, and rollback reconcile restores inactive truth.
    await expect(coordinator.reconcileCompatState("claude-acp")).rejects.toThrow(/simulated reconcile failure/)
    expect(rolledBackFreshMount).toBe(true)
    liveEnabled = false
    await coordinator.reconcileCompatState("claude-acp", { isRollback: true })
    expect(mountedProfiles).toEqual([])
    expect(stewardProviders.size).toBe(0)
    expect(excluded).toBe(true)
    expect(coordinator.isInactive("claude-acp")).toBe(true)

    // 2. Clean ON mounts and adds to mountedProfiles.
    liveEnabled = true
    steps.length = 0
    await coordinator.reconcileCompatState("claude-acp")
    expect(mounted).toBe(true)
    expect(mountedProfiles).toEqual(["claude-acp"])
    expect(stewardProviders.has("claude-acp")).toBe(true)
    expect(excluded).toBe(false)
    expect(steps).toEqual(["reloadIntegration", "reconcileHarness", "reloadAgents", "reloadProviders", "catchUpDiscovery"])

    // 3. Clean OFF prunes mountedProfiles, removes stewardProviders, excludes integration, and reloads all domains.
    liveEnabled = false
    steps.length = 0
    await coordinator.reconcileCompatState("claude-acp")
    expect(mountedProfiles).toEqual([])
    expect(stewardProviders.has("claude-acp")).toBe(false)
    expect(excluded).toBe(true)
    expect(steps).toEqual(["reloadIntegration", "reloadAgents", "reloadProviders"])

    // 4. Rollback back to ON restores mountedProfiles without re-running discovery.
    liveEnabled = true
    steps.length = 0
    await coordinator.reconcileCompatState("claude-acp", { isRollback: true })
    expect(mountedProfiles).toEqual(["claude-acp"])
    expect(stewardProviders.has("claude-acp")).toBe(true)
    expect(excluded).toBe(false)
    expect(steps).toEqual(["reloadIntegration", "reconcileHarness", "reloadAgents", "reloadProviders"])
  })

  test("H1: overlapping ON+ON serializes KV+reconcile+rollback so a failed first reload never rolls back the second enable, and failed compensation surfaces an error", async () => {
    const root = makeTempDir("acp-v2-82-h1-on-on-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const storage = hostStorage()

    let enteredFirstReload!: () => void
    const firstReloadEntered = new Promise<void>((resolve) => {
      enteredFirstReload = resolve
    })
    let rejectFirstReload!: (err: Error) => void
    const firstReloadGate = new Promise<void>((_resolve, reject) => {
      rejectFirstReload = reject
    })
    let reloadAttempt = 0
    let failRollbackReload = false

    const { host, integration } = await bootClean({ directory: projectDir, storage }, (ctx) => {
      const integrationSurface = Reflect.get(ctx, "integration")
      const origReload = Reflect.get(integrationSurface, "reload")
      Reflect.set(integrationSurface, "reload", async () => {
        reloadAttempt += 1
        if (reloadAttempt === 1) {
          enteredFirstReload()
          return firstReloadGate
        }
        if (failRollbackReload) {
          failRollbackReload = false
          throw new Error("simulated rollback integration reload failure")
        }
        return origReload()
      })
    })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    // Part A: overlapping ON + ON where call 1 fails reloadIntegration.
    const firstOn = invokeRpc(host, "providers.setEnabled", {
      scope: projectScope,
      harnessId: "claude-acp",
      enabled: true,
    })
    await firstReloadEntered

    const secondOn = invokeRpc(host, "providers.setEnabled", {
      scope: projectScope,
      harnessId: "claude-acp",
      enabled: true,
    })
    await Bun.sleep(15)
    rejectFirstReload(new Error("simulated first integration reload failure"))

    const [firstResult, secondResult] = await Promise.allSettled([firstOn, secondOn])
    expect(firstResult.status).toBe("rejected")
    if (firstResult.status === "rejected") {
      expect(String(firstResult.reason)).toContain("simulated first integration reload failure")
    }
    expect(secondResult.status).toBe("fulfilled")
    if (secondResult.status === "fulfilled") {
      expect(isPlainRecord(secondResult.value) && isPlainRecord(secondResult.value["provider"]) ? secondResult.value["provider"] : undefined)
        .toMatchObject({ harnessId: "claude-acp", enabled: true })
    }

    const store = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv: resolveCrossOsEnv(),
      activeProjectDirectory: projectDir,
    })
    expect((await store.readScope(projectScope)).overrides["claude-acp"]?.enabled).toBe(true)
    expect(host.providers.has("claude-acp")).toBe(true)
    expect(integration.updatedIds).toContain("claude-acp")

    const listedAfter = await invokeRpc(host, "providers.list", { scope: projectScope })
    const rowsAfter = isPlainRecord(listedAfter) && Array.isArray(listedAfter["providers"])
      ? listedAfter["providers"].filter(isPlainRecord)
      : []
    expect(rowsAfter.find((r) => r["harnessId"] === "claude-acp")?.["enabled"]).toBe(true)

    // Part B: failed rollback reconciliation surfaces compensation error instead of swallowing it.
    let failOffPrimary = true
    const origProviderReload = host.context.provider.reload.bind(host.context.provider)
    const providerReloadSpy = spyOn(host.context.provider, "reload").mockImplementation(async () => {
      if (failOffPrimary) {
        failOffPrimary = false
        failRollbackReload = true
        throw new Error("simulated primary off provider reload failure")
      }
      return origProviderReload()
    })
    cleanups.push(() => providerReloadSpy.mockRestore())

    await expect(
      invokeRpc(host, "providers.setEnabled", {
        scope: projectScope,
        harnessId: "claude-acp",
        enabled: false,
      }),
    ).rejects.toThrow(/simulated primary off provider reload failure.*rollback failed.*simulated rollback integration reload failure/)

    // Part C: failed KV restore during rollback ALSO surfaces an error instead of being swallowed.
    let failKvRestore = false
    const origStorageSet = storage.set.bind(storage)
    const storageSetSpy = spyOn(storage, "set").mockImplementation(async (key, value) => {
      if (failKvRestore && key.startsWith("provider-settings/project/")) {
        failKvRestore = false
        throw new Error("simulated KV restore write failure")
      }
      return origStorageSet(key, value)
    })
    cleanups.push(() => storageSetSpy.mockRestore())

    let failPrimaryForKvRestore = true
    providerReloadSpy.mockImplementation(async () => {
      if (failPrimaryForKvRestore) {
        failPrimaryForKvRestore = false
        failKvRestore = true
        throw new Error("simulated primary reload failure before KV restore")
      }
      return origProviderReload()
    })
    await expect(
      invokeRpc(host, "providers.setEnabled", {
        scope: projectScope,
        harnessId: "claude-acp",
        enabled: false,
      }),
    ).rejects.toThrow(/simulated primary reload failure before KV restore.*rollback failed.*simulated KV restore write failure/)
  })

  test("H2: malformed v1 settings doc fails closed even when CLAUDE_CODE_ACP is set and rejects unrelated Cursor bridge updates without clobbering", async () => {
    const malformedDocs = [
      {
        label: "malformed overrides.claude-acp.enabled string",
        doc: { v: 1, overrides: { "claude-acp": { enabled: "false" } }, customProviders: [], env: [] },
      },
      {
        label: "malformed top-level providers.claude-acp.enabled string",
        doc: { v: 1, providers: { "claude-acp": { enabled: "false" } }, customProviders: [], env: [] },
      },
      {
        label: "non-object providers",
        doc: { v: 1, providers: "not-an-object", customProviders: [], env: [] },
      },
      {
        label: "invalid bridgeMode",
        doc: { v: 1, overrides: { "claude-acp": { bridgeMode: "bogus-mode" } }, customProviders: [], env: [] },
      },
      {
        label: "invalid declarativeFingerprints",
        doc: { v: 1, overrides: {}, declarativeFingerprints: { "claude-acp": { enabled: 42 } }, customProviders: [], env: [] },
      },
    ] as const

    for (const item of malformedDocs) {
      for (const targetScope of ["project", "global"] as const) {
        const root = makeTempDir(`acp-v2-82-h2-${targetScope}-`)
        const projectDir = isolateCleanEnv(root)
        mkdirSync(projectDir, { recursive: true })
        const claudeBin = join(root, "claude-bin")
        writeFileSync(claudeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
        setEnv("CLAUDE_CODE_ACP", claudeBin)

        const storage = hostStorage()
        const osEnv = resolveCrossOsEnv({ env: { ...process.env } })
        const preStore = createProviderSettingsStore({
          storage,
          secretStore: createMemorySecretStore(),
          osEnv,
          activeProjectDirectory: projectDir,
        })
        const projectScope: ProviderScope = { kind: "project", directory: projectDir }
        await preStore.setEnabled(targetScope === "global" ? { kind: "global" } : projectScope, "claude-acp", false)
        const targetKey = targetScope === "global"
          ? "provider-settings/global"
          : [...storage.map.keys()].find((k) => k.startsWith("provider-settings/project/"))!
        storage.map.set(targetKey, structuredClone(item.doc))

        expect((await preStore.readScopeResult(targetScope === "global" ? { kind: "global" } : projectScope)).kind, `${item.label} (${targetScope})`).toBe("unreadable")

        const decisions = await evaluateCompatActivations({
          profiles: [devinProfile, claudeAcpProfile],
          setupOptions: parseSetupOptions(undefined),
          settingsStore: preStore,
          activeScope: projectScope,
          storage,
          osEnv,
          launchEnv: { ...process.env },
        })
        expect(decisions.get("claude-acp"), `${item.label} (${targetScope})`).toEqual({
          kind: "inactive",
          reason: "unreadable-settings",
        })

        // Unrelated Cursor bridge update on the malformed scope rejects without rewriting/clobbering the doc.
        await expect(
          preStore.setBridgeMode(targetScope === "global" ? { kind: "global" } : projectScope, "cursor", "same-provider"),
        ).rejects.toThrow(/unreadable/)
        expect(storage.map.get(targetKey)).toEqual(item.doc)
      }
    }
  })

  test("H5: with global storage unreadable and project storage writable, providers.setEnabled(claude-acp, true) rejects fail-closed and summary never reports enabled: true", async () => {
    const root = makeTempDir("acp-v2-82-h5-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    const leakSentinel = testToken("SEN", "TINEL")
    const authLeak = testToken("Authorization: ", "Bearer ", leakSentinel)
    const baseStorage = hostStorage()
    const storage = {
      ...baseStorage,
      get: async (key: string) => {
        if (key === "provider-settings/global") {
          throw new Error(`corrupt global storage: ${authLeak}`)
        }
        return baseStorage.get(key)
      },
    }
    const { host } = await bootClean({ directory: projectDir, storage })

    expect(host.providers.has("claude-acp")).toBe(false)

    // Trying to enable claude-acp in writable project scope while global is unreadable MUST reject fail-closed
    // without leaking the sentinel or mutating project storage.
    let errText = ""
    try {
      await invokeRpc(host, "providers.setEnabled", {
        scope: projectScope,
        harnessId: "claude-acp",
        enabled: true,
      })
    } catch (error) {
      errText = error instanceof Error ? error.message : String(error)
    }
    expect(errText).toMatch(/unreadable/)
    expect(errText).not.toContain(leakSentinel)
    expect([...baseStorage.map.keys()].some((k) => k.startsWith("provider-settings/project/"))).toBe(false)

    // Even if project KV already had enabled: true written previously, summary MUST report enabled: false while global is unreadable.
    const directStore = createProviderSettingsStore({
      storage: baseStorage,
      secretStore: createMemorySecretStore(),
      osEnv: resolveCrossOsEnv({ env: { ...process.env } }),
      activeProjectDirectory: projectDir,
    })
    await directStore.setEnabled(projectScope, "claude-acp", true)

    const listedProject = await invokeRpc(host, "providers.list", { scope: projectScope })
    const rowsProject = isPlainRecord(listedProject) && Array.isArray(listedProject["providers"])
      ? listedProject["providers"].filter(isPlainRecord)
      : []
    expect(rowsProject.find((r) => r["harnessId"] === "claude-acp")?.["enabled"]).toBe(false)

    const listedGlobal = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
    const rowsGlobal = isPlainRecord(listedGlobal) && Array.isArray(listedGlobal["providers"])
      ? listedGlobal["providers"].filter(isPlainRecord)
      : []
    expect(rowsGlobal.find((r) => r["harnessId"] === "claude-acp")?.["enabled"]).toBe(false)
  })

  test("M1: removing optIn after stamping enabled: true against optIn: false yields inactive / default-off (never resurrected as legacy-signal / settings-kv)", async () => {
    for (const writeScope of ["project", "global"] as const) {
      const root = makeTempDir(`acp-v2-82-m1-${writeScope}-`)
      const projectDir = isolateCleanEnv(root)
      mkdirSync(projectDir, { recursive: true })
      const projectScope: ProviderScope = { kind: "project", directory: projectDir }
      const storage = hostStorage()
      const osEnv = resolveCrossOsEnv({ env: { ...process.env } })

      let optInVal: boolean | undefined = false
      const store = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
        activeProjectDirectory: projectDir,
        declarativeFor: (harnessId) =>
          harnessId === "claude-acp" && optInVal !== undefined ? { optIn: optInVal } : {},
      })

      await store.setEnabled(writeScope === "global" ? { kind: "global" } : projectScope, "claude-acp", true)
      expect((await store.getEffectiveOverrideDetail(projectScope, "claude-acp")).override.enabled, writeScope).toBe(true)

      // Remove optIn from declarative options!
      optInVal = undefined
      expect((await store.getEffectiveOverrideDetail(projectScope, "claude-acp")).override.enabled, writeScope).toBeUndefined()

      const decisions = await evaluateCompatActivations({
        profiles: [devinProfile, claudeAcpProfile],
        setupOptions: parseSetupOptions(undefined),
        settingsStore: store,
        activeScope: projectScope,
        storage,
        osEnv,
        launchEnv: { ...process.env },
      })
      expect(decisions.get("claude-acp"), writeScope).toEqual({
        kind: "inactive",
        reason: "default-off",
      })
    }
  })

  test("Pass-2 High #2 (H1): queued OFF whose storage write rejects while ON is held in mountProfile reconciles back to KV: true, inactive: false, mounted: true", async () => {
    const root = makeTempDir("acp-v2-82-pass2-h2-off-fail-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    const baseStorage = hostStorage()
    let failOffWrite = false
    const storage = {
      ...baseStorage,
      get: (key: string) => baseStorage.get(key),
      set: async (key: string, value: unknown) => {
        if (failOffWrite && key.startsWith("provider-settings/project/")) {
          failOffWrite = false
          throw new Error("write failed")
        }
        return baseStorage.set(key, value)
      },
    }
    const { host, integration } = await bootClean({ directory: projectDir, storage })

    let enteredMount!: () => void
    const mountEntered = new Promise<void>((resolve) => { enteredMount = resolve })
    let releaseMount!: () => void
    const mountGate = new Promise<void>((resolve) => { releaseMount = resolve })
    const origTransform = host.context.provider.transform.bind(host.context.provider)
    let holdFirstTransform = true
    const transformSpy = spyOn(host.context.provider, "transform").mockImplementation(async (fn) => {
      if (holdFirstTransform) {
        holdFirstTransform = false
        enteredMount()
        await mountGate
      }
      return origTransform(fn)
    })
    cleanups.push(() => transformSpy.mockRestore())

    const onPromise = invokeRpc(host, "providers.setEnabled", {
      scope: projectScope,
      harnessId: "claude-acp",
      enabled: true,
    })
    await mountEntered

    // Arm storage write failure for OFF, enqueue OFF while ON is still inside mountProfile, then release ON's mount.
    failOffWrite = true
    const offPromise = invokeRpc(host, "providers.setEnabled", {
      scope: projectScope,
      harnessId: "claude-acp",
      enabled: false,
    })
    await Bun.sleep(15)
    releaseMount()

    const [onOutcome, offOutcome] = await Promise.allSettled([onPromise, offPromise])
    expect(onOutcome.status).toBe("fulfilled")
    if (onOutcome.status === "fulfilled") {
      expect(isPlainRecord(onOutcome.value) && isPlainRecord(onOutcome.value["provider"]) ? onOutcome.value["provider"]["enabled"] : undefined).toBe(true)
    }
    expect(offOutcome.status).toBe("rejected")
    if (offOutcome.status === "rejected") {
      expect(String(offOutcome.reason)).toContain("write failed")
    }

    // Committed KV is true, so runtime MUST be active and mounted (inactive: false, mounted: true).
    const store = createProviderSettingsStore({
      storage: baseStorage,
      secretStore: createMemorySecretStore(),
      osEnv: resolveCrossOsEnv(),
      activeProjectDirectory: projectDir,
    })
    expect((await store.readScope(projectScope)).overrides["claude-acp"]?.enabled).toBe(true)
    expect(host.providers.has("claude-acp")).toBe(true)
    expect(host.providers.get("claude-acp")?.["activation"]).toBe("enabled")
    expect(host.languages.has("claude-acp")).toBe(true)
    expect(integration.updatedIds).toContain("claude-acp")
    expect(hostDoubleCalls(host.context).agentRows.has("claude-acp-delegate")).toBe(true)

    const listed = await invokeRpc(host, "providers.list", { scope: projectScope })
    const rows = isPlainRecord(listed) && Array.isArray(listed["providers"]) ? listed["providers"].filter(isPlainRecord) : []
    expect(rows.find((r) => r["harnessId"] === "claude-acp")?.["enabled"]).toBe(true)
  })

  test("Pass-2 High #3 (H2): invalid fingerprint format and incomplete non-secret env metadata return unreadable and fail closed even with CLAUDE_CODE_ACP", async () => {
    const cases = [
      {
        label: "enabled: false with invalid fingerprint format",
        doc: {
          v: 1,
          overrides: { "claude-acp": { enabled: false } },
          declarativeFingerprints: { "claude-acp": { enabled: "bad" } },
          customProviders: [],
          env: [],
        },
      },
      {
        label: "non-secret env entry with hasValue: true and missing value",
        doc: {
          v: 1,
          overrides: {},
          customProviders: [],
          env: [
            {
              key: "ANTHROPIC_BASE_URL",
              envScope: { kind: "harness", harnessId: "claude-acp" },
              isSecret: false,
              hasValue: true,
              updatedAt: "2026-12-26T00:00:00.000Z",
            },
          ],
        },
      },
      {
        label: "non-secret env entry with hasValue: false and extraneous value",
        doc: {
          v: 1,
          overrides: {},
          customProviders: [],
          env: [
            {
              key: "ANTHROPIC_BASE_URL",
              envScope: { kind: "harness", harnessId: "claude-acp" },
              isSecret: false,
              hasValue: false,
              value: "https://example.invalid",
              updatedAt: "2026-12-26T00:00:00.000Z",
            },
          ],
        },
      },
    ] as const

    for (const item of cases) {
      const root = makeTempDir("acp-v2-82-pass2-h3-")
      const projectDir = isolateCleanEnv(root)
      mkdirSync(projectDir, { recursive: true })
      const claudeBin = join(root, "claude-bin")
      writeFileSync(claudeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      setEnv("CLAUDE_CODE_ACP", claudeBin)

      const storage = hostStorage()
      const osEnv = resolveCrossOsEnv({ env: { ...process.env } })
      const projectScope: ProviderScope = { kind: "project", directory: projectDir }
      const preStore = createProviderSettingsStore({
        storage,
        secretStore: createMemorySecretStore(),
        osEnv,
        activeProjectDirectory: projectDir,
      })
      await preStore.setEnabled(projectScope, "claude-acp", false)
      const projKey = [...storage.map.keys()].find((k) => k.startsWith("provider-settings/project/"))!
      storage.map.set(projKey, structuredClone(item.doc))

      expect((await preStore.readScopeResult(projectScope)).kind, item.label).toBe("unreadable")

      const decisions = await evaluateCompatActivations({
        profiles: [devinProfile, claudeAcpProfile],
        setupOptions: parseSetupOptions(undefined),
        settingsStore: preStore,
        activeScope: projectScope,
        storage,
        osEnv,
        launchEnv: { ...process.env },
      })
      expect(decisions.get("claude-acp"), item.label).toEqual({
        kind: "inactive",
        reason: "unreadable-settings",
      })

      const { host, integration } = await bootClean({ directory: projectDir, storage })
      expect(host.providers.has("claude-acp"), item.label).toBe(false)
      expect(integration.updatedIds, item.label).not.toContain("claude-acp")
    }
  })

  test("Pass-2 High #5 (H5): single transient post-write effective-read failure during syncLiveOverrides rejects RPC, rolls back KV, and keeps runtime + summary consistent", async () => {
    const root = makeTempDir("acp-v2-82-pass2-h5-transient-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    const baseStorage = hostStorage()
    let failOnNextPostWriteSync = false
    let postWriteGlobalReads = 0
    const storage = {
      ...baseStorage,
      get: async (key: string) => {
        // After setEnabled writes project KV:
        // 1st global get = syncCacheFor, 2nd = resolveHarnessEnv, 3rd = mergeOverride, 4th = syncLiveOverrides!
        if (failOnNextPostWriteSync && key === "provider-settings/global") {
          postWriteGlobalReads += 1
          if (postWriteGlobalReads === 4) {
            failOnNextPostWriteSync = false
            throw new Error("simulated transient post-write sync read failure")
          }
        }
        return baseStorage.get(key)
      },
      set: async (key: string, value: unknown) => {
        const res = await baseStorage.set(key, value)
        if (key.startsWith("provider-settings/project/")) {
          const rec = isPlainRecord(value) && isPlainRecord(value["overrides"]) && isPlainRecord(value["overrides"]["claude-acp"])
            ? value["overrides"]["claude-acp"]
            : undefined
          if (rec?.["enabled"] === true && postWriteGlobalReads === 0) {
            failOnNextPostWriteSync = true
          }
        }
        return res
      },
    }
    const { host, integration } = await bootClean({ directory: projectDir, storage })
    expect(host.providers.has("claude-acp")).toBe(false)

    await expect(
      invokeRpc(host, "providers.setEnabled", {
        scope: projectScope,
        harnessId: "claude-acp",
        enabled: true,
      }),
    ).rejects.toThrow(/unreadable/)

    // Storage readability is now restored: KV MUST have rolled back, runtime stays inactive/unmounted, and summary agrees!
    const store = createProviderSettingsStore({
      storage: baseStorage,
      secretStore: createMemorySecretStore(),
      osEnv: resolveCrossOsEnv(),
      activeProjectDirectory: projectDir,
    })
    expect((await store.readScope(projectScope)).overrides["claude-acp"]).toBeUndefined()
    expect(host.providers.has("claude-acp")).toBe(false)
    expect(host.languages.has("claude-acp")).toBe(false)
    expect(integration.updatedIds).not.toContain("claude-acp")
    expect(hostDoubleCalls(host.context).agentRows.has("claude-acp-delegate")).toBe(false)

    const listed = await invokeRpc(host, "providers.list", { scope: projectScope })
    const rows = isPlainRecord(listed) && Array.isArray(listed["providers"]) ? listed["providers"].filter(isPlainRecord) : []
    expect(rows.find((r) => r["harnessId"] === "claude-acp")?.["enabled"]).toBe(false)

    // Clean retry now succeeds cleanly!
    const retryRes = await invokeRpc(host, "providers.setEnabled", {
      scope: projectScope,
      harnessId: "claude-acp",
      enabled: true,
    })
    expect(isPlainRecord(retryRes) && isPlainRecord(retryRes["provider"]) ? retryRes["provider"]["enabled"] : undefined).toBe(true)
    expect(host.providers.has("claude-acp")).toBe(true)
  })

  test("B5: post-mount reload failure immediately restores isInactive, stewardProviders, mountedProfiles, and integrationExcluded alongside freshMount.rollback()", async () => {
    const coordinator = createCompatLifecycleCoordinator({
      decisions: new Map([["claude-acp", { kind: "inactive", reason: "default-off" }]]),
      activeWorkspaceId: "/tmp/ws-b5",
      platform: "darwin",
    })
    let mounted = false
    let excluded = true
    let rolledBack = false
    const stewardProviders = new Set<string>()
    const mountedProfiles: string[] = []

    coordinator.bindRuntime({
      profileFor: (id) => (id === "claude-acp" ? claudeAcpProfile : undefined),
      isMounted: (id) => id === "claude-acp" && mounted,
      resolveLiveEnabled: () => true,
      checkCollision: async () => {},
      addStewardProvider: (providerId) => { stewardProviders.add(providerId) },
      removeStewardProvider: (providerId) => { stewardProviders.delete(providerId) },
      addMountedProfile: (profile) => {
        if (!mountedProfiles.includes(profile.id)) mountedProfiles.push(profile.id)
      },
      removeMountedProfile: (id) => {
        const idx = mountedProfiles.indexOf(id)
        if (idx >= 0) mountedProfiles.splice(idx, 1)
      },
      hydrateProfileBeforeMount: async () => {},
      mountProfile: async (profile) => {
        mounted = true
        if (!mountedProfiles.includes(profile.id)) mountedProfiles.push(profile.id)
        return {
          armEvaluateWitness: () => {},
          rollback: async () => {
            rolledBack = true
            mounted = false
          },
        }
      },
      setIntegrationExcluded: (_id, next) => { excluded = next },
      reloadIntegration: async () => {},
      reconcileHarness: async () => {},
      reloadAgents: async () => {},
      reloadProviders: async () => {
        throw new Error("post-mount provider reload failure")
      },
      catchUpDiscovery: async () => {},
    })

    await expect(coordinator.reconcileCompatState("claude-acp")).rejects.toThrow(/post-mount provider reload failure/)
    expect(rolledBack).toBe(true)
    expect(coordinator.isInactive("claude-acp")).toBe(true)
    expect(stewardProviders.has("claude-acp")).toBe(false)
    expect(mountedProfiles).toEqual([])
    expect(excluded).toBe(true)
  })

  test("VB-1: disabling a mounted compat adapter invokes cancelActiveWork before reload and cancels mounted cell drivers", async () => {
    const coordinator = createCompatLifecycleCoordinator({
      decisions: new Map([["claude-acp", { kind: "inactive", reason: "default-off" }]]),
      activeWorkspaceId: "/tmp/ws-vb1",
      platform: "darwin",
    })
    let mounted = false
    let liveEnabled = true
    const events: string[] = []

    coordinator.bindRuntime({
      profileFor: (id) => (id === "claude-acp" ? claudeAcpProfile : undefined),
      isMounted: (id) => id === "claude-acp" && mounted,
      resolveLiveEnabled: () => liveEnabled,
      checkCollision: async () => {},
      addStewardProvider: () => {},
      removeStewardProvider: () => {},
      addMountedProfile: () => {},
      removeMountedProfile: () => {},
      hydrateProfileBeforeMount: async () => {},
      mountProfile: async () => {
        mounted = true
        return { armEvaluateWitness: () => {} }
      },
      cancelActiveWork: async (harnessId) => {
        events.push(`cancelActiveWork:${harnessId}`)
      },
      setIntegrationExcluded: () => {},
      reloadIntegration: async () => { events.push("reloadIntegration") },
      reconcileHarness: async () => {},
      reloadAgents: async () => { events.push("reloadAgents") },
      reloadProviders: async () => { events.push("reloadProviders") },
      catchUpDiscovery: async () => {},
    })

    await coordinator.reconcileCompatState("claude-acp")
    events.length = 0
    liveEnabled = false
    await coordinator.reconcileCompatState("claude-acp")
    expect(events).toEqual([
      "cancelActiveWork:claude-acp",
      "reloadIntegration",
      "reloadAgents",
      "reloadProviders",
    ])

    // Real setupDelegation wiring (VB-1 + SB-M7): toggling mounted claude-acp OFF calls driver.cancelWork
    // AND flips the mounted driver's live isEnabled bridge predicate to false across advertisement, classification, and invocation.
    const root = makeTempDir("acp-v2-82-vb1-live-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const storage = hostStorage()
    const { host } = await bootClean({ directory: projectDir, storage })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: true })
    const cell = dispatchCellFor("claude-acp", claudeAcpProfile.sentinelModel, host.context.location)
    const owner = cell.owners()[0]
    expect(owner).toBeDefined()
    expect(typeof owner?.cancelWork).toBe("function")
    const ownerRt = runtimeForDriver(owner!)
    expect(ownerRt).toBeDefined()
    expect(typeof ownerRt?.options.isEnabled).toBe("function")
    expect(ownerRt?.options.isEnabled?.()).toBe(true)

    const openedBridge = await openRuntimeSessionMcpBridge(
      ownerRt!,
      { capabilities: { initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } } },
      { bridgeKey: "ses_vb1_bridge", parentSessionID: "ses_vb1_bridge" },
    )
    expect(openedBridge.bridge).toBeDefined()
    cleanups.push(async () => {
      await openedBridge.bridge?.close().catch(() => {})
    })
    const postMcp = async (method: string, params: Record<string, unknown>) => {
      const entry = openedBridge.bridge!.mcpServerEntry
      if (entry.type !== "http") throw new Error("expected http bridge")
      const headers: Record<string, string> = { "content-type": "application/json" }
      for (const h of Array.isArray(entry.headers) ? entry.headers : []) headers[h.name] = h.value
      const res = await fetch(entry.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      })
      return await res.json()
    }
    const listBefore: unknown = await postMcp("tools/list", {})
    const toolsBefore =
      isPlainRecord(listBefore) && isPlainRecord(listBefore["result"]) && Array.isArray(listBefore["result"]["tools"])
        ? listBefore["result"]["tools"].filter(isPlainRecord).map((t) => String(t["name"]))
        : []
    expect(toolsBefore).toContain("opencode_subagent")
    expect(
      classifyBridgeCall({
        runtime: ownerRt!,
        sessionKeys: ["ses_vb1_bridge"],
        call: { name: "mcp__opencode-bridge__opencode_subagent", rawInput: { agent: "executor" } },
      }),
    ).toMatchObject({ kind: "direct-wake-subagent", tool: "opencode_subagent" })

    let cancelCalls = 0
    const cancelSpy = spyOn(owner!, "cancelWork").mockImplementation(async () => {
      cancelCalls += 1
    })
    cleanups.push(() => cancelSpy.mockRestore())

    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: false })
    expect(cancelCalls).toBe(1)
    expect(ownerRt?.options.isEnabled?.()).toBe(false)
    const listAfter: unknown = await postMcp("tools/list", {})
    const toolsAfter =
      isPlainRecord(listAfter) && isPlainRecord(listAfter["result"]) && Array.isArray(listAfter["result"]["tools"])
        ? listAfter["result"]["tools"]
        : []
    expect(toolsAfter).toEqual([])
    const callAfter: unknown = await postMcp("tools/call", {
      name: "opencode_subagent",
      arguments: { agent: "executor", prompt: "hi" },
    })
    expect(
      isPlainRecord(callAfter) && isPlainRecord(callAfter["result"]) ? callAfter["result"]["isError"] : undefined,
    ).toBe(true)
    expect(
      classifyBridgeCall({
        runtime: ownerRt!,
        sessionKeys: ["ses_vb1_bridge"],
        call: { name: "mcp__opencode-bridge__opencode_subagent", rawInput: { agent: "executor" } },
      }),
    ).toEqual({ kind: "fail-closed", reason: "bridge-disabled", targetsBridgeServer: true, forceAsk: false })
  })

  test("B6: disabling a mounted compat adapter releases the provider ID across model.transform, aisdk.hook(language), session hooks, and assertSubagentAllowed without colliding with or hijacking an external provider", async () => {
    const root = makeTempDir("acp-v2-82-b6-release-")
    const projectDir = isolateCleanEnv(root)
    mkdirSync(projectDir, { recursive: true })
    const storage = hostStorage()
    const modelTransforms: Array<(editor: { readonly provider: { readonly get: (id: string) => { readonly provider: Record<string, unknown> } | undefined } }) => void> = []

    const { host } = await bootClean({ directory: projectDir, storage }, (ctx) => {
      Reflect.set(ctx.model, "transform", async (fn: (editor: { readonly provider: { readonly get: (id: string) => { readonly provider: Record<string, unknown> } | undefined } }) => void) => {
        modelTransforms.push(fn)
        return {
          dispose: async () => {
            const idx = modelTransforms.indexOf(fn)
            if (idx >= 0) modelTransforms.splice(idx, 1)
          },
        }
      })
    })
    const projectScope: ProviderScope = { kind: "project", directory: projectDir }

    // Mount claude-acp, then toggle it OFF.
    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: true })
    expect(host.providers.has("claude-acp")).toBe(true)
    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: false })
    expect(host.providers.has("claude-acp")).toBe(false)

    // External provider now claims the "claude-acp" provider ID.
    const externalProvider = { id: "claude-acp", name: "External Claude", package: "npm:external-claude" }
    const modelEditor = {
      provider: {
        get: (id: string) => (id === "claude-acp" ? { provider: externalProvider } : undefined),
      },
    }
    for (const transform of modelTransforms) {
      expect(() => transform(modelEditor)).not.toThrow()
    }

    const calls = hostDoubleCalls(host.context)
    const isClaudeScope = (scope: unknown): boolean => isPlainRecord(scope) && scope["providerID"] === "claude-acp"

    const languageHook = calls.hooks.find((h) => h.surface === "aisdk" && h.name === "language" && isClaudeScope(h.scope))
    expect(languageHook).toBeDefined()
    const langEvent: { language?: unknown } = { language: undefined }
    languageHook!.callback(langEvent)
    expect(langEvent.language).toBeUndefined()

    const retryHook = calls.hooks.find((h) => h.surface === "session" && h.name === "retry" && isClaudeScope(h.scope))
    expect(retryHook).toBeDefined()
    const retryEvent: { decision?: unknown } = {}
    retryHook!.callback(retryEvent)
    expect(retryEvent.decision).toBeUndefined()

    const modelReqHook = calls.hooks.find((h) => h.surface === "session" && h.name === "model.request" && isClaudeScope(h.scope))
    expect(modelReqHook).toBeDefined()
    const headers: Record<string, string> = {}
    await modelReqHook!.callback({ kind: "primary", headers, model: { providerID: "claude-acp", id: "ext-sonnet" } })
    expect(headers).toEqual({})

    const contextHook = calls.hooks.find((h) => h.surface === "session" && h.name === "context" && isClaudeScope(h.scope))
    expect(contextHook).toBeDefined()
    const ctxOptions: Record<string, unknown> = {}
    await contextHook!.callback({
      sessionID: "ses_ext_claude",
      agent: "build",
      model: { providerID: "claude-acp", id: "ext-sonnet" },
      messages: [],
      options: ctxOptions,
    })
    expect(ctxOptions).toEqual({})

    const compactionHook = calls.hooks.find((h) => h.surface === "session" && h.name === "compaction" && isClaudeScope(h.scope))
    expect(compactionHook).toBeDefined()
    const compactEvent: { sessionID: string; messages: unknown[]; result?: unknown } = {
      sessionID: "ses_ext_claude",
      messages: [{ role: "user", content: "hello external" }],
    }
    await compactionHook!.callback(compactEvent)
    expect(compactEvent.result).toBeUndefined()

    const executeBeforeHook = calls.hooks.find((h) => h.surface === "tool" && h.name === "execute.before")
    expect(executeBeforeHook).toBeDefined()
    expect(() =>
      executeBeforeHook!.callback({
        tool: "subagent",
        input: { agent: "claude-acp-delegate", model: "claude-acp/ext-sonnet" },
      }),
    ).not.toThrow()

    // Tier-1 provider disabled in settings still enforces assertSubagentAllowed.
    await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "devin", enabled: false })
    expect(() =>
      executeBeforeHook!.callback({
        tool: "subagent",
        input: { agent: "devin-delegate", model: "devin/swe-2" },
      }),
    ).toThrow(/is disabled in Hivemind Steward settings/)
  })

  test("SA-M6: re-enabling a previously mounted disabled compat provider after an external provider claims its ID checks collision and leaves zero stale delegate agent registered", async () => {
    for (const collisionPath of ["provider-get-preflight", "transform-reload-fallback"] as const) {
      const root = makeTempDir(`acp-v2-82-sam6-${collisionPath}-`)
      const projectDir = isolateCleanEnv(root)
      mkdirSync(projectDir, { recursive: true })
      const storage = hostStorage()
      const activeAgents = new Map<string, Record<string, unknown>>()
      const agentTransforms: Array<(editor: {
        readonly get: (id: string) => Record<string, unknown> | undefined
        readonly update: (id: string, mutate: (agent: Record<string, unknown>) => void) => void
      }) => void> = []
      const replayAgents = (): void => {
        activeAgents.clear()
        const editor = {
          get: (id: string) => activeAgents.get(id),
          update: (id: string, mutate: (agent: Record<string, unknown>) => void) => {
            const row = activeAgents.get(id) ?? { id }
            mutate(row)
            activeAgents.set(id, row)
          },
        }
        for (const fn of agentTransforms) fn(editor)
      }
      const { host, integration } = await bootClean({ directory: projectDir, storage }, (ctx) => {
        Reflect.set(ctx.agent, "transform", async (fn: (editor: {
          readonly get: (id: string) => Record<string, unknown> | undefined
          readonly update: (id: string, mutate: (agent: Record<string, unknown>) => void) => void
        }) => void) => {
          agentTransforms.push(fn)
          replayAgents()
          return {
            dispose: async () => {
              const idx = agentTransforms.indexOf(fn)
              if (idx >= 0) agentTransforms.splice(idx, 1)
              replayAgents()
            },
          }
        })
        Reflect.set(ctx.agent, "reload", async () => {
          replayAgents()
        })
      })
      const projectScope: ProviderScope = { kind: "project", directory: projectDir }

      // Mount claude-acp, then disable it (registration remains mounted while provider ID is released).
      await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: true })
      expect(host.providers.has("claude-acp")).toBe(true)
      expect(activeAgents.has("claude-acp-delegate")).toBe(true)

      await invokeRpc(host, "providers.setEnabled", { scope: projectScope, harnessId: "claude-acp", enabled: false })
      expect(host.providers.has("claude-acp")).toBe(false)
      expect(activeAgents.has("claude-acp-delegate")).toBe(false)

      // External provider now claims the released "claude-acp" provider ID.
      hostDoubleProviderBase(host.context).set("claude-acp", {
        provider: { id: "claude-acp", name: "External Claude", package: "npm:external-claude" },
        models: new Map([["ext-model", { id: "ext-model" }]]),
      })
      await host.context.provider.reload()
      if (collisionPath === "transform-reload-fallback") {
        // Simulate a race where ctx.provider.get misses the external provider and collision fires inside reloadProviders() after reloadAgents().
        Reflect.set(host.context.provider, "get", async () => ({ data: undefined }))
      }

      const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
      try {
        await expect(
          invokeRpc(host, "providers.setEnabled", {
            scope: projectScope,
            harnessId: "claude-acp",
            enabled: true,
          }),
        ).rejects.toThrow(/provider-collision|rejected:/)
      } finally {
        warnSpy.mockRestore()
      }

      // Neither the delegate agent nor the integration may remain registered after collision rollback!
      expect(activeAgents.has("claude-acp-delegate")).toBe(false)
      expect(integration.updatedIds).not.toContain("claude-acp")
      const listed = await invokeRpc(host, "providers.list", { scope: projectScope })
      const rows = isPlainRecord(listed) && Array.isArray(listed["providers"])
        ? listed["providers"].filter(isPlainRecord)
        : []
      expect(rows.map((r) => r["harnessId"])).not.toContain("claude-acp")
    }

    // Pass-2 M6: Collision compensation preserves reload cleanup errors and retries outstanding compensation on rollback.
    {
      const coordinator = createCompatLifecycleCoordinator({
        decisions: new Map([["claude-acp", { kind: "inactive", reason: "default-off" }]]),
        activeWorkspaceId: "/tmp/ws-p2-m6",
        platform: "darwin",
      })
      let mounted = true
      let liveEnabled = true
      let collided = false
      let failAgentReload = true
      let agentReloadCalls = 0
      let integrationReloadCalls = 0
      let agentRegistered = false

      coordinator.bindRuntime({
        profileFor: (id) => (id === "claude-acp" ? claudeAcpProfile : undefined),
        isCollided: (id) => id === "claude-acp" && collided,
        isMounted: (id) => id === "claude-acp" && mounted,
        resolveLiveEnabled: () => liveEnabled,
        checkCollision: async () => {},
        addStewardProvider: () => {},
        removeStewardProvider: () => {},
        addMountedProfile: () => {},
        removeMountedProfile: () => {},
        hydrateProfileBeforeMount: async () => {},
        mountProfile: async () => {
          mounted = true
          return { armEvaluateWitness: () => {} }
        },
        setIntegrationExcluded: () => {},
        reloadIntegration: async () => { integrationReloadCalls += 1 },
        reconcileHarness: async () => {},
        reloadAgents: async () => {
          agentReloadCalls += 1
          if (agentReloadCalls === 1) {
            agentRegistered = true
            return
          }
          if (failAgentReload) throw new Error("agent reload down during collision cleanup")
          agentRegistered = false
        },
        reloadProviders: async () => {
          throw new Error("provider-collision: external provider owns claude-acp")
        },
        onMountError: async () => {
          collided = true
        },
        catchUpDiscovery: async () => {},
      })

      await expect(coordinator.reconcileCompatState("claude-acp")).rejects.toThrow(
        /provider-collision.*agent reload down during collision cleanup/,
      )
      expect(collided).toBe(true)
      expect(coordinator.isInactive("claude-acp")).toBe(true)
      expect(agentRegistered).toBe(true)

      // Rollback must retry outstanding collision compensation and surface persistent failure.
      liveEnabled = false
      const beforeRetryAgents = agentReloadCalls
      const beforeRetryIntegration = integrationReloadCalls
      await expect(coordinator.reconcileCompatState("claude-acp", { isRollback: true })).rejects.toThrow(
        /agent reload down during collision cleanup/,
      )
      expect(agentReloadCalls).toBe(beforeRetryAgents + 1)
      expect(integrationReloadCalls).toBe(beforeRetryIntegration + 1)
      expect(agentRegistered).toBe(true)

      // Once agent reload recovers, rollback clears pending compensation and purges the stale delegate agent.
      failAgentReload = false
      expect(await coordinator.reconcileCompatState("claude-acp", { isRollback: true })).toEqual({ handled: true })
      expect(agentRegistered).toBe(false)

      // Subsequent rollback with no pending compensation is a clean no-op.
      const settledAgents = agentReloadCalls
      expect(await coordinator.reconcileCompatState("claude-acp", { isRollback: true })).toEqual({ handled: true })
      expect(agentReloadCalls).toBe(settledAgents)
    }
  })
})
