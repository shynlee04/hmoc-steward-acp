import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { testRender, useRenderer } from "@opentui/solid"
import { createProductionUpdatePort, registerStewardProviderRpc, type StewardProviderRpcDeps } from "../src/delegation/provider-rpc"
import { setupDelegation } from "../src/delegation/server"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile, devinProfile, githubCopilotProfile, type HarnessProfile } from "../src/harness-profile"
import { createGranularDenyKvStore } from "../src/opencode/granular-deny-kv"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import {
  STEWARD_PROVIDER_RPC,
  type ProviderPermissionDenyView,
  type ProviderScope,
  type ProviderSummaryView,
} from "../src/protocol/provider-rpc"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import tuiPlugin from "../tui"
import { createTestContext } from "./support/context"
import { frame, tick, untilFrame } from "./support/drive"
import { FAKE_BIN } from "./support/engine"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"
import { findNode, mountPsychoscriptGui, nodeText } from "./support/psychoscript-gui"

const ROOT = join(import.meta.dir, "..")

type AcpBinaryProvenance = StewardProviderRpcDeps["acpBinary"][string]
type StewardRpcMethod = keyof typeof STEWARD_PROVIDER_RPC.methods

const tempDirs: string[] = []
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const makeBinaryProvenance = (binPath: string): AcpBinaryProvenance => {
  const resolved = realPathOf(binPath)
  return { path: resolved, version: "1.0.0", source: "options", identity: readArtifactIdentity(resolved) }
}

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
    throw new Error(`${label} schema validation failed: ${result.issues.map((i) => i.message).join("; ")}`)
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
    error: (code: string, message: string, data?: unknown) => {
      const detailCode = isRecord(data) && typeof data["code"] === "string" ? ` [${data["code"]}]` : ""
      throw new Error(`${code}${detailCode}: ${message}`)
    },
  })
  return await validateStandard(spec.output, rawOutput, `${method}.output`)
}

const makeProvidersFixture = (): ProviderSummaryView[] => [
  {
    harnessId: "antigravity",
    providerId: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    version: "1.5.26",
    binaryPath: "/usr/local/bin/agy",
    detectedBinaryPath: "/usr/local/bin/agy",
    bridgeMode: "same-provider",
    authKind: "oauth-personal",
    authStatus: "signed-in",
    accounts: [
      { accountId: "acc_connect", label: "alice@connect.example", active: true, recordedAt: "2026-12-10T00:00:00Z", ownership: "opencode-connect" },
      { accountId: "acc_local", label: "bob@local.example", active: false, recordedAt: "2026-12-10T00:00:00Z", ownership: "steward-local" },
    ],
    env: [],
    updateState: { status: "available", availableVersion: "1.5.27" },
  },
  {
    harnessId: "devin",
    providerId: "devin",
    displayName: "Devin",
    enabled: true,
    version: "3000.16.16",
    binaryPath: null,
    detectedBinaryPath: "/usr/local/bin/devin",
    bridgeMode: "same-provider",
    authKind: "oauth-browser",
    authStatus: "signed-out",
    accounts: [],
    env: [],
    updateState: { status: "available", availableVersion: "3000.16.17" },
  },
  {
    harnessId: "claude-acp",
    providerId: "claude-acp",
    displayName: "Claude Agent ACP",
    enabled: true,
    version: "0.115.0",
    binaryPath: null,
    detectedBinaryPath: "/usr/local/bin/claude-agent-acp",
    bridgeMode: true,
    authKind: "oauth-browser",
    authStatus: "signed-out",
    accounts: [],
    env: [],
    updateState: { status: "available", availableVersion: "0.116.0" },
  },
  {
    harnessId: "github-copilot",
    providerId: "github-copilot-acp",
    displayName: "GitHub Copilot",
    enabled: true,
    version: "1.0.122",
    runtimeVariant: "cli",
    binaryPath: null,
    detectedBinaryPath: "/usr/local/bin/copilot",
    bridgeMode: "same-provider",
    authKind: "oauth-browser",
    authStatus: "signed-out",
    accounts: [],
    env: [],
    updateState: { status: "idle" },
  },
]

describe("ACP-V2-47: Production TUI & Desktop GUI parity, unwired-action gating & scoped denies", () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test("1. Unwired capability flags (B-05): default server.ts reports all unwired; wired registry/manifest reports truthful per-harness flags", async () => {
    const dir = makeTempDir("acp47-cap-default-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const dispose = await setupDelegation(host.context)
    try {
      const listed = await invokeRpc(host, "providers.list", { scope: { kind: "global" } })
      expect(isRecord(listed)).toBe(true)
      const caps = isRecord(listed) && isRecord(listed["capabilities"]) ? listed["capabilities"] : undefined
      expect(caps).toEqual({
        canAddHarness: false,
        canApplyUpdate: false,
        canUpdateFromSource: false,
      })
      const providers = isRecord(listed) && Array.isArray(listed["providers"]) ? listed["providers"].filter(isRecord) : []
      expect(providers.length).toBeGreaterThan(0)
      for (const p of providers) {
        expect(p["canApplyUpdate"]).toBe(false)
        expect(p["canUpdateFromSource"]).toBe(false)
      }
    } finally {
      await dispose()
    }

    // Wired registryPort + resolveExpectedSha256 exposes truthful capabilities (fromSource only for open-source adapters).
    const wiredDir = makeTempDir("acp47-cap-wired-")
    const wiredStorage = hostStorage()
    const wiredHost = pluginHostDouble({ storage: wiredStorage, directory: wiredDir })
    const osEnv = { platform: process.platform, arch: process.arch, env: process.env, homedir: wiredDir }
    const settingsStore = createProviderSettingsStore({ storage: wiredStorage, secretStore: createMemorySecretStore(), osEnv })
    const profiles: readonly HarnessProfile[] = [antigravityProfile, devinProfile, claudeAcpProfile, githubCopilotProfile]
    const oauth = createOAuthIntegrationController({
      profiles, storage: wiredStorage, settingsStore, cwd: wiredDir, accountsRoot: join(wiredDir, "accounts"),
      osEnv, resolveBinary: () => FAKE_BIN, onAuthChanged: async () => {},
    })
    const prov = makeBinaryProvenance(FAKE_BIN)
    const acpBinary: Record<string, AcpBinaryProvenance> = {
      antigravity: prov, devin: prov, "claude-acp": prov, "github-copilot": prov,
    }
    const reg = await registerStewardProviderRpc({
      rpc: wiredHost.context.rpc,
      hostLabel: "wired-host",
      cwd: wiredDir,
      profiles,
      settingsStore,
      oauth,
      storage: wiredStorage,
      acpBinary,
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      registryPort: { verifyRegistryEntry: async () => ({ binaryPath: FAKE_BIN }) },
      updatePort: createProductionUpdatePort({
        acpBinary, profiles, settingsStore, osEnv,
        resolveExpectedSha256: async () => "a".repeat(64),
      }),
    })
    try {
      const listed = await invokeRpc(wiredHost, "providers.list", { scope: { kind: "global" } })
      const caps = isRecord(listed) && isRecord(listed["capabilities"]) ? listed["capabilities"] : undefined
      expect(caps).toEqual({
        canAddHarness: true,
        canApplyUpdate: true,
        canUpdateFromSource: true,
      })
      const list = isRecord(listed) && Array.isArray(listed["providers"]) ? listed["providers"].filter(isRecord) : []
      expect(list.find((p) => p["harnessId"] === "claude-acp")?.["canUpdateFromSource"]).toBe(true)
      expect(list.find((p) => p["harnessId"] === "devin")?.["canUpdateFromSource"]).toBe(false)
      expect(list.find((p) => p["harnessId"] === "antigravity")?.["canUpdateFromSource"]).toBe(false)
      expect(list.find((p) => p["harnessId"] === "github-copilot")?.["canUpdateFromSource"]).toBe(false)
      for (const p of list) expect(p["canApplyUpdate"]).toBe(true)
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }
  })

  test("1c. providers.update enforces UpdatePort capability flags (canApplyUpdate: false -> update-unverified; canUpdateFromSource: false -> from-source-refused)", async () => {
    const dir = makeTempDir("acp47-update-cap-guard-")
    const osEnv = { platform: process.platform, arch: process.arch, env: process.env, homedir: dir }
    const profiles: readonly HarnessProfile[] = [claudeAcpProfile]
    const prov = makeBinaryProvenance(FAKE_BIN)

    // Case 1: UpdatePort declares canApplyUpdate: false even when applyUpdate function is present.
    let disabledApplyCalls = 0
    const storageA = hostStorage()
    const hostA = pluginHostDouble({ storage: storageA, directory: dir })
    const settingsA = createProviderSettingsStore({ storage: storageA, secretStore: createMemorySecretStore(), osEnv })
    const oauthA = createOAuthIntegrationController({
      profiles, storage: storageA, settingsStore: settingsA, cwd: dir, accountsRoot: join(dir, "accounts-a"),
      osEnv, resolveBinary: () => FAKE_BIN, onAuthChanged: async () => {},
    })
    const regA = await registerStewardProviderRpc({
      rpc: hostA.context.rpc,
      hostLabel: "cap-guard-a",
      cwd: dir,
      profiles,
      settingsStore: settingsA,
      oauth: oauthA,
      storage: storageA,
      acpBinary: { "claude-acp": prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      updatePort: {
        canApplyUpdate: false,
        canUpdateFromSource: false,
        applyUpdate: async () => {
          disabledApplyCalls += 1
          return { version: "9.9.9", state: { status: "idle" } }
        },
      },
    })
    try {
      await expect(invokeRpc(hostA, "providers.update", { harnessId: "claude-acp" })).rejects.toThrow(/update-unverified/)
      await expect(invokeRpc(hostA, "providers.update", { harnessId: "claude-acp", fromSource: true })).rejects.toThrow(/update-unverified/)
      expect(disabledApplyCalls).toBe(0)
    } finally {
      await regA.dispose()
      await oauthA.dispose()
    }

    // Case 2: UpdatePort declares canApplyUpdate: true, canUpdateFromSource: false.
    let binaryOnlyApplyCalls = 0
    const storageB = hostStorage()
    const hostB = pluginHostDouble({ storage: storageB, directory: dir })
    const settingsB = createProviderSettingsStore({ storage: storageB, secretStore: createMemorySecretStore(), osEnv })
    const oauthB = createOAuthIntegrationController({
      profiles, storage: storageB, settingsStore: settingsB, cwd: dir, accountsRoot: join(dir, "accounts-b"),
      osEnv, resolveBinary: () => FAKE_BIN, onAuthChanged: async () => {},
    })
    const regB = await registerStewardProviderRpc({
      rpc: hostB.context.rpc,
      hostLabel: "cap-guard-b",
      cwd: dir,
      profiles,
      settingsStore: settingsB,
      oauth: oauthB,
      storage: storageB,
      acpBinary: { "claude-acp": prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      updatePort: {
        canApplyUpdate: true,
        canUpdateFromSource: false,
        applyUpdate: async () => {
          binaryOnlyApplyCalls += 1
          return { version: "1.2.3", state: { status: "idle", message: "Updated binary" } }
        },
      },
    })
    try {
      await expect(invokeRpc(hostB, "providers.update", { harnessId: "claude-acp", fromSource: true })).rejects.toThrow(/from-source-refused/)
      expect(binaryOnlyApplyCalls).toBe(0)
      const ok = await invokeRpc(hostB, "providers.update", { harnessId: "claude-acp", fromSource: false })
      expect(isRecord(ok) ? ok["version"] : undefined).toBe("1.2.3")
      expect(binaryOnlyApplyCalls).toBe(1)
    } finally {
      await regB.dispose()
      await oauthB.dispose()
    }
  })

  test("1b. Unwired TUI and GUI hide Add harness / Update / From source and block unwired RPC invocations while keeping Check updates live", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers = makeProvidersFixture().map((p) => ({
      ...p,
      canApplyUpdate: false,
      canUpdateFromSource: false,
    }))
    const unwiredRpc = {
      "providers.list": async (input: unknown) => {
        rpcCalls.push({ method: "providers.list", input })
        return {
          hostLabel: "prod-host",
          lastCheckedAt: null,
          providers,
          capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
        }
      },
      "providers.checkUpdates": async (input: unknown) => {
        rpcCalls.push({ method: "providers.checkUpdates", input })
        return { checkedAt: "2026-12-13T12:00:00Z", updates: {} }
      },
      "providers.update": async (input: unknown) => {
        rpcCalls.push({ method: "providers.update", input })
        throw new Error("CS-SEC-03: must never be invoked when unwired")
      },
      "providers.add": async (input: unknown) => {
        rpcCalls.push({ method: "providers.add", input })
        throw new Error("CS-SEC-03: must never be invoked when unwired")
      },
      "providers.permissions.listDenies": async (input: unknown) => {
        rpcCalls.push({ method: "providers.permissions.listDenies", input })
        return { denies: [] }
      },
      events: { on: () => () => {} },
    }

    // TUI check
    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-unwired", {
          client: { rpc: () => unwiredRpc },
          promptAnswer: () => "should-not-prompt",
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => { if (!rendered.renderer.isDestroyed) rendered.renderer.destroy() })

    try {
      await tick(rendered)
      await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")
      const f0 = await untilFrame(rendered, (f) => f.includes("Antigravity") && f.includes("Claude Agent ACP"))
      expect(f0).not.toContain("+ Add harness [n]")
      expect(f0).not.toContain("U update")
      expect(f0).not.toContain("f src")
      expect(f0).not.toContain("n add")
      expect(f0).toContain("u check")

      // Navigate to Claude Agent ACP and press n, shift+u, f -> zero add/update calls!
      rendered.mockInput.pressArrow("down")
      rendered.mockInput.pressArrow("down")
      await tick(rendered, 30)
      rendered.mockInput.pressKey("n")
      rendered.mockInput.pressKey("u", { shift: true })
      rendered.mockInput.pressKey("f")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.add")).toBe(false)
      expect(rpcCalls.some((c) => c.method === "providers.update")).toBe(false)

      // Check updates ('u') still works.
      rendered.mockInput.pressKey("u")
      await tick(rendered, 40)
      expect(rpcCalls.some((c) => c.method === "providers.checkUpdates")).toBe(true)
    } finally {
      rendered.renderer.destroy()
    }

    // Psychoscript GUI check: unwired capabilities hide Add harness / Update / From source and fail closed.
    const guiCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const gui = mountPsychoscriptGui({
      rpc: {
        ...unwiredRpc,
        "providers.checkUpdates": async (input: unknown) => {
          guiCalls.push({ method: "providers.checkUpdates", input })
          return { checkedAt: "2026-12-13T12:00:00Z", updates: {} }
        },
        "providers.update": async (input: unknown) => {
          guiCalls.push({ method: "providers.update", input })
          throw new Error("CS-SEC-03: must never be called")
        },
        "providers.add": async (input: unknown) => {
          guiCalls.push({ method: "providers.add", input })
          throw new Error("CS-SEC-03: must never be called")
        },
      },
    })
    gui.render("claude-acp")
    await gui.flush()
    const guiRoot = gui.render("claude-acp")
    expect(findNode(guiRoot, (node) => node.type === "button" && node.props["text"] === "Add harness")).toBeUndefined()
    expect(findNode(guiRoot, (node) => node.type === "button" && node.props["text"] === "Update")).toBeUndefined()
    expect(findNode(guiRoot, (node) => node.type === "button" && node.props["text"] === "From source")).toBeUndefined()
    expect(findNode(guiRoot, (node) => node.type === "button" && node.props["text"] === "Check updates")).toBeDefined()
    await gui.press(guiRoot, "Check updates")
    await gui.flush()
    expect(guiCalls.some((c) => c.method === "providers.checkUpdates")).toBe(true)
    expect(guiCalls.some((c) => c.method === "providers.update")).toBe(false)
    expect(guiCalls.some((c) => c.method === "providers.add")).toBe(false)
  })

  test("2. TUI Antigravity auth UX prompts for label + isolation, offers external CLI option, and renders PendingTuiAuth.copyCommand explicitly", async () => {
    const authStartCalls: Array<Record<string, unknown>> = []
    const providers = [makeProvidersFixture()[0]!]
    const mockRpc = {
      "providers.list": async () => ({
        hostLabel: "local",
        lastCheckedAt: null,
        providers,
        capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
      }),
      "providers.auth.start": async (input: Record<string, unknown>) => {
        authStartCalls.push(input)
        if (input["methodId"] === "external") {
          return {
            attemptId: "att_ext_1",
            harnessId: "antigravity",
            mode: "external" as const,
            status: "pending" as const,
            instructions: "Complete external CLI login in your terminal, then press Complete.",
            copyCommand: "GEMINI_HOME=/tmp/iso-agy agy acp --login",
          }
        }
        return {
          attemptId: "att_oauth_1",
          harnessId: "antigravity",
          mode: "code" as const,
          status: "pending" as const,
          url: "https://accounts.google.com/o/oauth2/v2/auth?example=1",
          instructions: "Paste authorization code",
        }
      },
      "providers.auth.cancel": async () => ({ harnessId: "antigravity", cancelled: true }),
      "providers.permissions.listDenies": async () => ({ denies: [] }),
      events: { on: () => () => {} },
    }

    const promptQueue: string[] = ["Work Google", "External CLI Slot"]
    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/tui-agy-auth", {
          client: { rpc: () => mockRpc },
          promptAnswer: () => promptQueue.shift() ?? "",
          confirmAnswer: true,
        })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => { if (!rendered.renderer.isDestroyed) rendered.renderer.destroy() })

    const answered = new Set<object>()
    const pickSelect = async (needle: string) => {
      for (let i = 0; i < 40; i += 1) {
        const latest = ctxHost!.selects[ctxHost!.selects.length - 1]
        if (latest && !answered.has(latest)) {
          const idx = latest.options.findIndex((o) => o.title.includes(needle))
          if (idx >= 0) {
            answered.add(latest)
            ctxHost!.respondSelect(idx)
            await tick(rendered, 30)
            return latest
          }
        }
        await tick(rendered, 20)
      }
      const last = ctxHost!.selects[ctxHost!.selects.length - 1]
      throw new Error(`Missing select option "${needle}" in ${JSON.stringify(last?.options.map((o) => o.title) ?? [])}`)
    }

    try {
      await tick(rendered)
      await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")
      await untilFrame(rendered, (f) => f.includes("Runtime · Antigravity"))

      // 1. OAuth sign-in on Antigravity shows consolidated Google account label + prompts for label & isolation mode.
      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      const authMenu = await pickSelect("Google account (Personal or Enterprise)")
      expect(authMenu.options.some((o) => o.title.includes("Manual / External CLI"))).toBe(true)
      expect(authMenu.options.some((o) => o.title.includes("Gemini API key (pay-per-token)"))).toBe(true)
      await pickSelect("Isolated per-account directory")
      await tick(rendered, 40)

      expect(authStartCalls[0]).toMatchObject({
        harnessId: "antigravity",
        methodId: "oauth-personal",
        label: "Work Google",
        isolatedProfile: true,
      })

      // 2. External CLI sign-in on Antigravity prompts for label & isolation mode, and renders copyCommand explicitly even when instructions omit it!
      rendered.mockInput.pressKey("a")
      await tick(rendered, 20)
      await pickSelect("Manual / External CLI")
      await pickSelect("Shared global CLI profile")
      await tick(rendered, 40)

      expect(authStartCalls[1]).toMatchObject({
        harnessId: "antigravity",
        methodId: "external",
        label: "External CLI Slot",
        isolatedProfile: false,
      })
      const renderedFrame = frame(rendered)
      expect(renderedFrame).toContain("GEMINI_HOME=/tmp/iso-agy agy acp --login")
    } finally {
      rendered.renderer.destroy()
    }
  })

  test("3. Desktop Psychoscript GUI parity: props.target deep-linking, /connect guards, and renaming non-active local accounts", async () => {
    const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = []
    const providers = makeProvidersFixture()
    const mockRpc = {
      "providers.list": async (input: unknown) => {
        rpcCalls.push({ method: "providers.list", input })
        return {
          hostLabel: "local-gui",
          lastCheckedAt: null,
          providers: providers.map((p) => ({ ...p, accounts: p.accounts.map((a) => ({ ...a })), env: p.env.map((e) => ({ ...e })) })),
          capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
        }
      },
      "providers.auth.renameAccount": async (input: unknown) => {
        rpcCalls.push({ method: "providers.auth.renameAccount", input })
        return { harnessId: "antigravity", account: { accountId: "acc_local", label: "Bob Secondary Local", active: false, recordedAt: "2026-12-10T00:00:00Z", ownership: "steward-local" } }
      },
      "providers.auth.logout": async (input: unknown) => {
        rpcCalls.push({ method: "providers.auth.logout", input })
        return { harnessId: "antigravity", signedOut: true }
      },
      "providers.permissions.listDenies": async () => ({ denies: [] }),
    }
    const gui = mountPsychoscriptGui({ rpc: mockRpc })
    gui.render("github-copilot-acp")
    await gui.flush()

    // 3a. Deep-link by providerId ("github-copilot-acp" -> selects GitHub Copilot).
    const copilotRoot = gui.render("github-copilot-acp")
    expect(nodeText(copilotRoot)).toContain("GitHub Copilot")
    expect(findNode(copilotRoot, (node) => node.type === "select" && node.props["label"] === "Runtime variant")).toBeDefined()

    // 3b. Deep-link by harnessId ("devin"), manual switch, and re-navigation after target clears.
    const devinRoot = gui.render("devin")
    expect(nodeText(devinRoot)).toContain("Devin")
    expect(nodeText(devinRoot)).not.toContain("Accounts (2)")
    await gui.press(devinRoot, "Antigravity")
    await gui.flush()
    const antigravityRoot = gui.render(undefined)
    expect(nodeText(antigravityRoot)).toContain("Accounts (2)")
    expect(nodeText(antigravityRoot)).toContain("Managed via OpenCode /connect")
    expect(findNode(antigravityRoot, (node) => node.type === "button" && node.props["text"] === "Rename alice@connect.example")).toBeUndefined()
    expect(findNode(antigravityRoot, (node) => node.type === "button" && node.props["text"] === "Sign out")).toBeUndefined()
    expect(nodeText(gui.render("devin"))).not.toContain("Accounts (2)")

    // 3c. Rename non-active Steward-local account and sign out its exact accountId.
    await gui.press(antigravityRoot, "Antigravity")
    await gui.flush()
    await gui.press(gui.render(undefined), "Rename bob@local.example")
    const renameRoot = gui.render(undefined)
    gui.setField(renameRoot, "Account label", "Bob Secondary Local")
    await gui.press(renameRoot, "Save name")
    await gui.flush()
    expect(rpcCalls).toContainEqual({
      method: "providers.auth.renameAccount",
      input: { harnessId: "antigravity", accountId: "acc_local", label: "Bob Secondary Local" },
    })
    const signOutRoot = gui.render(undefined)
    await gui.press(signOutRoot, "Sign out bob@local.example")
    await gui.flush()
    expect(rpcCalls.some((call) => call.method === "providers.auth.logout")).toBe(false)
    const confirmSignOutRoot = gui.render(undefined)
    expect(findNode(confirmSignOutRoot, (node) => node.type === "button" && node.props["text"] === "Confirm sign out")).toBeDefined()
    expect(findNode(confirmSignOutRoot, (node) => node.type === "button" && node.props["text"] === "Cancel")).toBeDefined()
    await gui.press(confirmSignOutRoot, "Cancel")
    await gui.flush()
    expect(rpcCalls.some((call) => call.method === "providers.auth.logout")).toBe(false)
    await gui.press(gui.render(undefined), "Sign out bob@local.example")
    await gui.flush()
    await gui.press(gui.render(undefined), "Confirm sign out")
    await gui.flush()
    expect(rpcCalls).toContainEqual({
      method: "providers.auth.logout",
      input: { harnessId: "antigravity", accountId: "acc_local" },
    })
  })

  test("4. Scoped granular deny listing: RPC, TUI, and GUI filter listDenies and clearAllDenies by selected Global vs Project scope", async () => {
    const dir = makeTempDir("acp47-denies-")
    const projA = join(dir, "proj-a")
    const projB = join(dir, "proj-b")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: projA })
    const osEnv = { platform: process.platform, arch: process.arch, env: process.env, homedir: dir }
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const denyStore = createGranularDenyKvStore(storage, { platform: osEnv.platform })
    const profiles: readonly HarnessProfile[] = [devinProfile]
    const oauth = createOAuthIntegrationController({
      profiles, storage, settingsStore, cwd: projA, accountsRoot: join(dir, "accounts"),
      osEnv, resolveBinary: () => FAKE_BIN, onAuthChanged: async () => {},
    })
    const prov = makeBinaryProvenance(FAKE_BIN)
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "deny-host",
      cwd: projA,
      profiles,
      settingsStore,
      oauth,
      storage,
      acpBinary: { devin: prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => FAKE_BIN,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
      granularDenyStore: denyStore,
    })

    try {
      await denyStore.record({ harnessId: "devin", projectRoot: projA, accountId: "default", action: "bash", resource: "rm -rf /tmp/a" })
      await denyStore.record({ harnessId: "devin", projectRoot: projB, accountId: "default", action: "bash", resource: "rm -rf /tmp/b" })

      // Backward-compatible empty filter & global scope return both projects.
      const allEmpty = await invokeRpc(host, "providers.permissions.listDenies", {})
      expect(isRecord(allEmpty) && Array.isArray(allEmpty["denies"]) ? allEmpty["denies"].length : -1).toBe(2)

      const allGlobal = await invokeRpc(host, "providers.permissions.listDenies", { scope: { kind: "global" } })
      expect(isRecord(allGlobal) && Array.isArray(allGlobal["denies"]) ? allGlobal["denies"].length : -1).toBe(2)

      // Project scope returns ONLY that project's deny (even when blank projectRoot is passed).
      const onlyA = await invokeRpc(host, "providers.permissions.listDenies", {
        scope: { kind: "project", directory: projA },
        projectRoot: "   ",
      })
      const onlyADenies = isRecord(onlyA) && Array.isArray(onlyA["denies"]) ? onlyA["denies"].filter(isRecord) : []
      expect(onlyADenies).toHaveLength(1)
      expect(onlyADenies[0]?.["resource"]).toBe("rm -rf /tmp/a")

      // clearAllDenies with project scope removes ONLY projA, keeping projB intact.
      const cleared = await invokeRpc(host, "providers.permissions.clearAllDenies", {
        harnessId: "devin",
        scope: { kind: "project", directory: projA },
      })
      expect(cleared).toEqual({ removedCount: 1 })
      const remaining = await invokeRpc(host, "providers.permissions.listDenies", {})
      const remainingList = isRecord(remaining) && Array.isArray(remaining["denies"]) ? remaining["denies"].filter(isRecord) : []
      expect(remainingList).toHaveLength(1)
      expect(remainingList[0]?.["resource"]).toBe("rm -rf /tmp/b")
    } finally {
      await reg.dispose()
      await oauth.dispose()
    }

    // TUI & GUI pass active scope to providers.permissions.listDenies
    const allDenies: ProviderPermissionDenyView[] = [
      { id: "d_a", harnessId: "devin", projectRoot: "/tmp/scope-a", accountId: "default", action: "bash", resource: "cmd-in-a", createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
      { id: "d_b", harnessId: "devin", projectRoot: "/tmp/scope-b", accountId: "default", action: "bash", resource: "cmd-in-b", createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
    ]
    const listDenyInputs: Array<Record<string, unknown>> = []
    const clearAllDenyInputs: Array<Record<string, unknown>> = []
    const scopedMockRpc = {
      "providers.list": async () => ({
        hostLabel: "local",
        lastCheckedAt: null,
        providers: [makeProvidersFixture()[1]!],
        capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
      }),
      "providers.permissions.listDenies": async (input: { readonly scope?: ProviderScope; readonly projectRoot?: string }) => {
        listDenyInputs.push(input)
        const trimmedRoot = input.projectRoot?.trim()
        const root = trimmedRoot !== undefined && trimmedRoot !== ""
          ? trimmedRoot
          : (input.scope?.kind === "project" ? input.scope.directory : undefined)
        return { denies: root === undefined ? allDenies : allDenies.filter((d) => d.projectRoot === root) }
      },
      "providers.permissions.clearAllDenies": async (input: Record<string, unknown>) => {
        clearAllDenyInputs.push(input)
        return { removedCount: 1 }
      },
      events: { on: () => () => {} },
    }

    // TUI scope toggle filters denies
    let ctxHost: ReturnType<typeof createTestContext> | undefined
    const rendered = await testRender(
      () => {
        ctxHost = createTestContext(useRenderer(), "/tmp/scope-a", { client: { rpc: () => scopedMockRpc } })
        return ctxHost.dialogPortal()
      },
      { width: 120, height: 36 },
    )
    cleanups.push(() => { if (!rendered.renderer.isDestroyed) rendered.renderer.destroy() })
    try {
      await tick(rendered)
      await tuiPlugin.setup(ctxHost!.context)
      ctxHost!.dispatch("steward.acp.harnesses")
      const globalFrame = await untilFrame(rendered, (f) => f.includes("cmd-in-a") && f.includes("cmd-in-b"))
      expect(globalFrame).toContain("cmd-in-a")
      expect(globalFrame).toContain("cmd-in-b")

      rendered.mockInput.pressKey("s")
      await tick(rendered, 45)
      const projFrame = frame(rendered)
      expect(projFrame).toContain("cmd-in-a")
      expect(projFrame).not.toContain("cmd-in-b")
      expect(listDenyInputs.some((inp) => isRecord(inp["scope"]) && inp["scope"]["kind"] === "project" && inp["scope"]["directory"] === "/tmp/scope-a")).toBe(true)
    } finally {
      rendered.renderer.destroy()
    }

    // Psychoscript GUI scope change filters denies and scopes Clear all denies RPC.
    listDenyInputs.length = 0
    clearAllDenyInputs.length = 0
    const gui = mountPsychoscriptGui({
      rpc: scopedMockRpc,
      routed: { directory: "/tmp/scope-a" },
      sessions: [{ directory: "/tmp/scope-a" }],
    })
    gui.render()
    await gui.flush()
    let guiRoot = gui.render()
    expect(listDenyInputs.some((inp) => isRecord(inp["scope"]) && inp["scope"]["kind"] === "global")).toBe(true)
    expect(findNode(guiRoot, (node) => node.type === "button" && node.props["text"] === "Clear all denies")).toBeDefined()
    await gui.changeSelect(guiRoot, "Project scope", "/tmp/scope-a")
    await gui.flush()
    guiRoot = gui.render()
    expect(listDenyInputs.some((inp) => isRecord(inp["scope"]) && inp["scope"]["kind"] === "project" && inp["scope"]["directory"] === "/tmp/scope-a")).toBe(true)
    await gui.press(guiRoot, "Clear all denies")
    await gui.flush()
    expect(clearAllDenyInputs).toContainEqual({
      scope: { kind: "project", directory: "/tmp/scope-a" },
      projectRoot: "/tmp/scope-a",
      harnessId: "devin",
    })
  })
})
