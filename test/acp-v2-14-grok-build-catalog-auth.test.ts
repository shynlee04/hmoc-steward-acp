// ACP-V2-14 (ADR-17A): Grok Build unified host alignment, mode-URI & permissions
// facet support, zero-model & -32000 quota auth-catalog recovery, isolated login
// probe, and cross-cutting input/tool-role/UI parity.
import { afterEach, describe, expect, test } from "bun:test"
import { testToken } from "./support/test-tokens"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, AcpError, scrubSpawnEnv } from "../src/acp"
import {
  decodeConfigOptionsResponse,
  findCatalogFacet,
  learnSessionCatalog,
  parseCatalogEvidence,
} from "../src/acp-session-catalog"
import { projectCatalogToProviderModels } from "../src/acp-session-projection"
import {
  catalogDiscoveryKey,
  extractSessionCatalog,
  runCatalogDiscovery,
  type CatalogDiscoveryStorage,
} from "../src/core/discovery"
import {
  ACP_SESSION_MODE_URI_PREFIX,
  evaluateVendorPlanModeStage,
  isModeMatching,
  modesMatch,
  resolveAdvertisedMode,
  withVendorPlanModeCoverage,
} from "../src/core/mode-policy"
import { isHostPlatformFs, isStrictPathDescendant, isWindowsPlatform, normalizePlatformRoot, resolveCrossOsEnv } from "../src/cross-os-platform"
import { INTERACTIVE_ASK_CLASSES, isRejectedAskingMode } from "../src/core/harness-permission-config"
import { createAccountLaunchCache } from "../src/delegation/account-launch-cache"
import { createCatalogPublisher } from "../src/delegation/catalog-publish"
import { createPostAuthDiscoveryScheduler, type PostAuthDiscoveryRegistrations } from "../src/delegation/post-auth-discovery"
import { registerStewardProviderRpc } from "../src/delegation/provider-rpc"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  assertDelegatedMode,
  canonicalHarnessOptionId,
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  resolveProfileMode,
} from "../src/harness-profile"
import { harnessUiDescriptor } from "../src/harness-ui-descriptors"
import { DECLARED_ACP_VERSIONS, HARNESS_ACP_RESOLUTION } from "../src/host-detect-fold.mjs"
import {
  addOrActivateAccount,
  readAuthState,
  resolveIsolatedAccountMount,
} from "../src/opencode/harness-auth-state"
import { createNativeIntegrationBridge, type NativeIntegrationBridgeDeps } from "../src/opencode/native-integration-bridge"
import { collectFoldablePendingInputs, planDelivery, planSeed } from "../src/opencode/native-inputs"
import { nativeDelivery } from "../src/opencode/inputs/pairing"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { probeManualAccountAuth } from "../src/opencode/oauth-login-probe"
import { createFileSecretStore, createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { recordCatalogObservation } from "../src/opencode/runtime/catalog-evidence"
import { admitInitSettings } from "../src/opencode/runtime/creation-settings"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import { antigravityDialect, claudeAcpDialect, copilotDialect, cursorDialect, devinDialect } from "../src/wire-dialect"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const tempDirs: string[] = []
const activeCleanups: Array<() => Promise<void>> = []

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

afterEach(async () => {
  for (const fn of activeCleanups.splice(0).reverse()) await fn().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP-V2-14 Pillar 1: Cursor -> Grok Build unified host alignment & pins", () => {
  test("cursorProfile preserves cursor/cursor/cursor-delegate while adding Grok Build aliases, binaries, env, and 2026.12.10 pin", () => {
    expect(cursorProfile.id).toBe("cursor")
    expect(cursorProfile.provider).toBe("cursor")
    expect(cursorProfile.internalAgent).toBe("cursor-delegate")

    expect(cursorProfile.configAliases).toEqual(["grok-build", "grok"])
    expect(canonicalHarnessOptionId("grok-build")).toBe("cursor")
    expect(canonicalHarnessOptionId("grok")).toBe("cursor")

    expect(cursorProfile.launch.acpVersion).toBe("2026.12.10")
    expect(cursorProfile.launch.defaultCommand).toBe("cursor-agent")
    expect(cursorProfile.launch.commands).toEqual(["cursor-agent", "agent", "grok"])
    expect(cursorProfile.launch.envOverride).toBe("CURSOR_AGENT_BIN")
    expect(cursorProfile.launch.envOverrideAliases).toEqual(["GROK_AGENT_BIN"])
    expect(cursorProfile.launch.homeFallback?.map((entry) => entry.relPath)).toContain(".grok/bin/agent-host")

    expect(cursorProfile.accountIsolation).toMatchObject({
      canonicalEnvVar: "XAI_API_KEY",
      envVars: ["CURSOR_API_KEY", "XAI_API_KEY"],
    })
    expect(cursorProfile.accountIsolation?.populateEnvVars).toBeUndefined()
    expect(cursorProfile.effortOptionIds).toContain("reasoning_effort")
    expect(cursorProfile.copy.providerName).toContain("Cursor / Grok Build")
    expect(cursorProfile.askingMode).not.toBe("ask")
  })

  test("upstream ACP pins advance in lockstep across profiles and host-detect-fold", () => {
    expect(claudeAcpProfile.launch.acpVersion).toBe("0.118.1")
    expect(cursorProfile.launch.acpVersion).toBe("2026.12.10")
    expect(githubCopilotProfile.launch.acpVersion).toBe("1.0.129")
    expect(githubCopilotProfile.launch.variantArgv?.("npx", "language-server", "npx")).toEqual([
      "npx",
      "-y",
      "@github/copilot-language-server@1.582.0",
      "--acp",
    ])
    expect(claudeAcpProfile.supplyChain?.pinnedArchives?.["darwin-aarch64"]?.archive).toContain("/v0.118.1/")
    expect(claudeAcpProfile.supplyChain?.pinnedArchives?.["darwin-aarch64"]?.sha256).toBe(
      "70b58429c886114e06c808ae7f3fa5367999920d2859eceaff6321aa431cabf0",
    )

    expect(DECLARED_ACP_VERSIONS["claude-acp"]).toBe("0.118.1")
    expect(DECLARED_ACP_VERSIONS.cursor).toBe("2026.12.10")
    expect(DECLARED_ACP_VERSIONS["github-copilot"]).toBe("1.0.129")
    expect(HARNESS_ACP_RESOLUTION.cursor?.envOverrideAliases).toEqual(["GROK_AGENT_BIN"])
    expect(HARNESS_ACP_RESOLUTION.cursor?.commands).toEqual(["cursor-agent", "agent", "grok"])
    expect(HARNESS_ACP_RESOLUTION.cursor?.configAliases).toEqual(["grok-build", "grok"])
    expect(HARNESS_ACP_RESOLUTION.cursor?.homeFallback.map((entry) => entry.relPath)).toContain(".grok/bin/agent-host")
  })

  test("cursorDialect recognizes Grok Build env, auth errors, x.ai/* extensions, and skill tool role", () => {
    expect(cursorDialect.displayName).toBe("Cursor / Grok Build")
    const scrubbedCursor = scrubSpawnEnv(
      {
        PATH: "/usr/bin",
        GROK_HOME: "/home/dev/.grok",
        AGENT_CLI_DEBUG: "1",
        XAI_API_KEY: testToken("amb-", "xai"),
        CURSOR_API_KEY: testToken("amb-", "cursor"),
      },
      cursorDialect,
    )
    expect(scrubbedCursor.GROK_HOME).toBe("/home/dev/.grok")
    expect(scrubbedCursor.AGENT_CLI_DEBUG).toBe("1")
    expect(scrubbedCursor.XAI_API_KEY).toBeUndefined()
    expect(scrubbedCursor.CURSOR_API_KEY).toBeUndefined()
    expect("envPreserve" in cursorDialect).toBe(false)
    expect(cursorDialect.defaultSpawnEnv).toEqual({ GROK_DISABLE_AUTOUPDATER: "1" })
    expect(cursorDialect.toolRole?.("skill")).toBe("skill")

    for (const msg of [
      'Auth required: grok.com',
      'Missing xai.api_key credential',
      'Invalid cached_token',
      'no auth method id provided',
      'cursor_login required',
    ]) {
      const refined = cursorDialect.refineError?.({ code: -32000, message: msg })
      expect(refined?.failureClass, msg).toBe("auth")
    }

    const xaiMeta = cursorDialect.updateMeta?.({
      sessionUpdate: "subagent_spawned",
      subagentSessionId: "sub_grok_1",
      title: "Grok helper",
      _meta: {
        "x.ai": {
          agentId: "grok_agent_1",
          toolCallId: "tc_grok_1",
          model: "grok-4",
        },
      },
    })
    expect(xaiMeta?.subagentId).toBe("grok_agent_1")
    expect(xaiMeta?.subagentToolCallId).toBe("tc_grok_1")
    expect(xaiMeta?.subagentStarted?.model).toBe("grok-4")

    const xaiUsage = cursorDialect.updateMeta?.({
      sessionUpdate: "usage_update",
      _meta: {
        "x.ai": {
          inputTokens: 120,
          outputTokens: 45,
          cachedReadTokens: 30,
          cwd: "/workspace/grok",
        },
      },
    })
    expect(xaiUsage?.inputTokens).toBe(120)
    expect(xaiUsage?.outputTokens).toBe(45)
    expect(xaiUsage?.cachedReadTokens).toBe(30)
    expect(xaiUsage?.cwd).toBe("/workspace/grok")
    expect(cursorDialect.updateMeta?.({
      sessionUpdate: "usage_update",
      _meta: { cursor: { usage: { inputTokens: 80, outputTokens: 30, cachedReadTokens: 15, cachedWriteTokens: 8, reasoningTokens: 12 } } },
    })).toMatchObject({ inputTokens: 80, outputTokens: 30, cachedReadTokens: 15, cachedWriteTokens: 8, reasoningTokens: 12 })
  })

  test("harnessUiDescriptor updates cursor labels to Cursor / Grok Build and carries Copilot runtimeVariantLabels", () => {
    const cursorUi = harnessUiDescriptor("cursor")
    expect(cursorUi.authMethodOptions.some((opt) => opt.label.includes("Cursor / Grok Build"))).toBe(true)
    expect(cursorUi.authMethodOptions.some((opt) => opt.label.includes("xAI"))).toBe(true)

    const copilotUi = harnessUiDescriptor("github-copilot")
    expect(copilotUi.runtimeVariantLabels?.options.map((opt) => opt.value)).toEqual(["cli", "language-server"])
    expect(copilotUi.runtimeVariantLabels?.description.length).toBeGreaterThan(0)
    expect(devinProfile.askingMode).toBeUndefined()
    expect(devinProfile.askingModes).toBeUndefined()
  })
})

describe("ACP-V2-14 Pillar 2: Universal ACP mode-URI matching, permissions facet & truthful askingModes", () => {
  const COPILOT_AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
  const COPILOT_PLAN_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"
  const COPILOT_AUTOPILOT_URI = "https://agentclientprotocol.com/protocol/session-modes#autopilot"

  test("mode-policy matches official ACP mode URIs and bare slugs while rejecting foreign URI prefixes", () => {
    expect(ACP_SESSION_MODE_URI_PREFIX).toBe("https://agentclientprotocol.com/protocol/session-modes#")
    expect(modesMatch(COPILOT_PLAN_URI, "plan")).toBe(true)
    expect(modesMatch("agent", COPILOT_AGENT_URI)).toBe(true)
    expect(modesMatch("https://evil.example/modes#plan", "plan")).toBe(false)
    expect(modesMatch("https://evil.example/modes#plan", COPILOT_PLAN_URI)).toBe(false)

    const advertised = [COPILOT_AGENT_URI, COPILOT_PLAN_URI, COPILOT_AUTOPILOT_URI]
    expect(resolveAdvertisedMode(advertised, ["plan"])).toBe(COPILOT_PLAN_URI)
    expect(resolveAdvertisedMode(advertised, githubCopilotProfile.delegatedModes)).toBe(COPILOT_AGENT_URI)
    expect(resolveAdvertisedMode(["https://evil.example/modes#plan"], ["plan"])).toBeUndefined()
    expect(isModeMatching(COPILOT_AGENT_URI, githubCopilotProfile.delegatedModes)).toBe(true)

    const planVerdict = evaluateVendorPlanModeStage({
      harness: "github-copilot",
      planMode: githubCopilotProfile.planMode,
      planModes: githubCopilotProfile.planModes,
      permissionMediationAvailable: true,
      availableModeIds: advertised,
    })
    expect(planVerdict).toEqual({
      kind: "admitted",
      planMode: COPILOT_PLAN_URI,
      stage: "stage-2-verified",
    })

    const evilPlanVerdict = evaluateVendorPlanModeStage({
      harness: "github-copilot",
      planMode: githubCopilotProfile.planMode,
      planModes: githubCopilotProfile.planModes,
      permissionMediationAvailable: true,
      availableModeIds: ["https://evil.example/modes#plan"],
    })
    expect(evilPlanVerdict.kind).toBe("refused")

    const coverage = withVendorPlanModeCoverage(undefined, {
      harness: "github-copilot",
      planMode: githubCopilotProfile.planMode,
      planModes: githubCopilotProfile.planModes,
      permissionMediationAvailable: true,
      availableModeIds: advertised,
    })
    expect(coverage?.channels.some((c) => c.id === "vendor-plan-mode" && c.evidence.includes(COPILOT_PLAN_URI))).toBe(true)

    expect(() => assertDelegatedMode(githubCopilotProfile, advertised, "agent")).not.toThrow()
    expect(resolveProfileMode(advertised, githubCopilotProfile.delegatedMode, githubCopilotProfile.delegatedModes)).toBe(
      COPILOT_AGENT_URI,
    )
  })

  test("profiles declare truthful candidate mode lists and non-Q&A askingModes", () => {
    expect(githubCopilotProfile.delegatedModes).toEqual([COPILOT_AGENT_URI, "agent", "default"])
    expect(githubCopilotProfile.planModes).toEqual([COPILOT_PLAN_URI, "plan"])
    expect(githubCopilotProfile.permissionsFacet).toEqual({ id: "allow_all", askingValue: "off" })
    expect(claudeAcpProfile.delegatedModes).toEqual(["default", "auto"])
    expect(claudeAcpProfile.askingModes).toEqual(["default"])
    expect(claudeAcpProfile.planModes).toEqual(["plan"])
    expect(devinProfile.askingModes).toBeUndefined()
    expect(devinProfile.permissionMetadata?.readOnlyQaModes).toEqual([])
    expect(devinProfile.permissionMetadata?.askingPosture).toEqual({
      kind: "none",
      reason: "devin-acp-lacks-edit-asking-mode",
      readOnlyQa: {
        modes: ["ask"],
        coveredDenyClasses: ["edit", "shell"],
        requiresLiveModeVerification: true,
      },
    })
    // Cursor asking posture is metadata-sourced (default-interactive);
    // the profile carries no askingModes shadow.
    expect(cursorProfile.askingModes).toBeUndefined()
    expect(cursorProfile.permissionMetadata?.readOnlyQaModes).toEqual(["ask"])
    expect(githubCopilotProfile.askingModes).toBeUndefined()
    expect(githubCopilotProfile.permissionMetadata?.askingPosture).toEqual({
      kind: "permissions-facet",
      facet: { id: "allow_all", askingValue: "off" },
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
    })

    // Slice 2: reversed advertised order, candidate precedence, bare/official URI equivalence,
    // unrelated #agent rejection, and rejection of BOTH Q&A sets.
    expect(resolveAdvertisedMode([COPILOT_PLAN_URI, "default", "agent", COPILOT_AGENT_URI], githubCopilotProfile.delegatedModes)).toBe(COPILOT_AGENT_URI)
    expect(resolveAdvertisedMode(["default", "agent"], githubCopilotProfile.delegatedModes)).toBe("agent")
    expect(resolveAdvertisedMode(["agent", COPILOT_AGENT_URI], githubCopilotProfile.delegatedModes)).toBe(COPILOT_AGENT_URI)
    expect(resolveAdvertisedMode(["https://evil.example/modes#agent"], githubCopilotProfile.delegatedModes)).toBeUndefined()
    expect(resolveAdvertisedMode(["plan", COPILOT_PLAN_URI], githubCopilotProfile.planModes)).toBe(COPILOT_PLAN_URI)
    expect(resolveAdvertisedMode(["https://evil.example/modes#agent", "default"], githubCopilotProfile.delegatedModes)).toBe("default")
    expect(isRejectedAskingMode("ask", cursorProfile.permissionMetadata)).toBe(true)
    expect(isRejectedAskingMode("ask", devinProfile.permissionMetadata)).toBe(true)
    expect(
      isRejectedAskingMode("qa-only", {
        ...devinProfile.permissionMetadata!,
        askingPosture: {
          kind: "none",
          reason: "devin-acp-lacks-edit-asking-mode",
          readOnlyQa: { modes: ["qa-only"], coveredDenyClasses: ["edit", "shell"], requiresLiveModeVerification: true },
        },
      }),
    ).toBe(true)
    expect(
      isRejectedAskingMode("cursor-qa", {
        ...cursorProfile.permissionMetadata!,
        readOnlyQaModes: ["cursor-qa"],
      }),
    ).toBe(true)
  })

  test("decodes category:'permissions' (allow_all) in acp-session-catalog and persists it in CatalogEvidenceObservation", () => {
    const decoded = decodeConfigOptionsResponse({
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: COPILOT_AGENT_URI,
          options: [
            { value: COPILOT_AGENT_URI, name: "Agent" },
            { value: COPILOT_PLAN_URI, name: "Plan" },
          ],
        },
        {
          id: "allow_all",
          name: "Permissions",
          category: "permissions",
          type: "select",
          currentValue: "off",
          options: [
            { value: "off", name: "Manual" },
            { value: "auto", name: "Assisted" },
            { value: "on", name: "Allow All" },
          ],
        },
      ],
    })
    expect(decoded.kind).toBe("options")
    if (decoded.kind === "options") {
      const permOption = findCatalogFacet(decoded.configOptions, "permissions", githubCopilotProfile)
      expect(permOption?.id).toBe("allow_all")
      expect(permOption?.currentValue).toBe("off")

      const catalog = learnSessionCatalog({ configOptions: decoded.configOptions }, githubCopilotProfile)
      expect(catalog.permissions?.optionId).toBe("allow_all")
      expect(catalog.permissions?.currentValue).toBe("off")
      expect(catalog.permissions?.values).toEqual(["off", "auto", "on"])
      expect(catalog.otherOptions.has("allow_all")).toBe(false)
    }

    const parsedDoc = parseCatalogEvidence({
      v: 1,
      harness: "github-copilot",
      acpBinary: { path: "/usr/bin/copilot", version: "1.0.121" },
      authEpoch: 0,
      cwd: "/workspace",
      observedAt: "2026-12-07T10:00:00.000Z",
      permissions: ["off", "auto", "on"],
      currentPermissions: "off",
      sessionAuthVerified: true,
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-07T10:00:00.000Z",
          foreignSessionID: "cop-free-1",
          harness: "github-copilot",
          acpBinary: { path: "/usr/bin/copilot", version: "1.0.121" },
          authEpoch: 0,
          cwd: "/workspace",
          permissions: { current: "off", choices: ["off", "auto", "on"] },
          sessionAuthVerified: true,
        },
      ],
    })
    expect(parsedDoc?.updates[0]?.permissions).toEqual({ current: "off", choices: ["off", "auto", "on"] })
    expect(parsedDoc?.updates[0]?.sessionAuthVerified).toBe(true)
  })
})

describe("ACP-V2-14 Pillar 3A: Zero-model, currentValue-only, generic result.models, -32000 quota, discovery & RPC receipts", () => {
  const COPILOT_AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
  const COPILOT_PLAN_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"
  const COPILOT_AUTOPILOT_URI = "https://agentclientprotocol.com/protocol/session-modes#autopilot"

  test("options:[] with currentValue decodes cleanly without dropping sibling configOptions", () => {
    const decoded = decodeConfigOptionsResponse({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-sonnet-4",
          options: [],
        },
        {
          id: "allow_all",
          name: "Permissions",
          category: "permissions",
          type: "select",
          currentValue: "off",
          options: [
            { value: "off", name: "Manual" },
            { value: "on", name: "Allow All" },
          ],
        },
      ],
    })
    expect(decoded.kind).toBe("options")
    if (decoded.kind === "options") {
      expect(decoded.configOptions).toHaveLength(2)
      expect(decoded.configOptions[0]?.currentValue).toBe("claude-sonnet-4")
      expect(decoded.configOptions[0]?.options).toEqual([])
      expect(decoded.configOptions[1]?.id).toBe("allow_all")
    }
  })

  test("generic ACP v1 result.models decodes into fallback model ConfigOption on non-Antigravity dialects while vendorCatalog stays Antigravity-only", async () => {
    const dir = scratchDir("acp-v2-14-models-fallback-")
    const script = join(dir, "models-peer.mjs")
    writeFileSync(
      script,
      `import { createInterface } from "node:readline";
const models = {
  currentModelId: "swe-2-high",
  availableModels: [
    { modelId: "swe-2-high", name: "SWE-2 High" },
    { modelId: "swe-2-flash", name: "SWE-2 Flash" },
  ],
};
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "m-new", models } }) + "\\n");
  } else if (msg.method === "session/load") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { models } }) + "\\n");
  }
});
`,
    )
    const client = await Acp.spawn({ dialect: devinDialect, argv: [process.execPath, script], cwd: dir, autoApprove: false })
    activeCleanups.push(() => client.close())
    const created = await client.newSession(dir)
    expect(created.vendorCatalog).toBeUndefined()
    expect(created.configOptions).toEqual([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "swe-2-high",
        options: [
          { value: "swe-2-high", name: "SWE-2 High" },
          { value: "swe-2-flash", name: "SWE-2 Flash" },
        ],
      },
    ])
    const loaded = await client.loadSession("m-new", dir)
    expect(loaded.vendorCatalog).toBeUndefined()
    expect(loaded.configOptions?.[0]?.currentValue).toBe("swe-2-high")
  })

  test("Free Copilot 1.0.121 0-model session/new stamps sessionAuthVerified, projects honest Auto / Account default, and passes discovery", async () => {
    const map = new Map<string, unknown>()
    const storage: CatalogDiscoveryStorage = {
      get: async (key) => map.get(key),
      set: async (key, value) => {
        map.set(key, value)
      },
    }
    const T0 = new Date("2026-12-07T10:00:00.000Z")
    const binary = { path: "/usr/bin/copilot", version: "1.0.121" }
    const results = await runCatalogDiscovery({
      candidates: [
        {
          harness: "github-copilot",
          profile: githubCopilotProfile,
          acpBinary: binary,
          authEpoch: 0,
          cwd: "/workspace",
          prepare: () => ({
            spawn: async () => ({
              newSession: async () => ({
                sessionId: "cop-free-1",
                modes: {
                  currentModeId: COPILOT_AGENT_URI,
                  availableModes: [
                    { id: COPILOT_AGENT_URI, name: "Agent" },
                    { id: COPILOT_PLAN_URI, name: "Plan" },
                    { id: COPILOT_AUTOPILOT_URI, name: "Autopilot" },
                  ],
                },
                configOptions: [
                  {
                    id: "mode",
                    name: "Mode",
                    category: "mode",
                    type: "select",
                    currentValue: COPILOT_AGENT_URI,
                    options: [
                      { value: COPILOT_AGENT_URI, name: "Agent" },
                      { value: COPILOT_PLAN_URI, name: "Plan" },
                      { value: COPILOT_AUTOPILOT_URI, name: "Autopilot" },
                    ],
                  },
                  {
                    id: "allow_all",
                    name: "Permissions",
                    category: "permissions",
                    type: "select",
                    currentValue: "off",
                    options: [
                      { value: "off", name: "Manual" },
                      { value: "auto", name: "Assisted" },
                      { value: "on", name: "Allow All" },
                    ],
                  },
                ],
              }),
              closeSessionIfAdvertised: async () => true,
              close: async () => {},
            }),
          }),
        },
      ],
      storage,
      now: () => T0,
    })
    expect(results[0]?.receipt?.outcome).toBe("observed")
    const evidence = results[0]?.evidence
    expect(evidence?.sessionAuthVerified).toBe(true)
    expect(evidence?.permissions).toEqual(["off", "auto", "on"])
    expect(evidence?.currentPermissions).toBe("off")
    expect(evidence?.updates[0]?.sessionAuthVerified).toBe(true)

    // Negative invariant: sessionAuthVerified is false when sessionId is blank, and rejected on non-session rows.
    const blankSnap = extractSessionCatalog({ sessionId: "   " }, T0.toISOString(), githubCopilotProfile)
    expect(blankSnap.sessionAuthVerified).toBe(false)
    expect(
      parseCatalogEvidence({
        v: 1,
        harness: "github-copilot",
        updates: [
          {
            source: "context-overflow",
            observedAt: T0.toISOString(),
            foreignSessionID: "x",
            sessionAuthVerified: true,
          },
        ],
      }),
    ).toBeUndefined()

    // Projection on verified 0-model session exposes honest Auto / Account default on nd-delegate with zero fabricated SKUs.
    const projected = projectCatalogToProviderModels(githubCopilotProfile, "provider-catalog", evidence)
    expect(projected.catalogSustainable).toBe(true)
    expect(Object.keys(projected.models)).toEqual([githubCopilotProfile.sentinelModel])
    expect(projected.models[githubCopilotProfile.sentinelModel]?.name).toContain("Auto / Account default")

    // Projection on options:[] currentValue-only session projects currentModel as active immutable default.
    const currentOnlyDoc = parseCatalogEvidence({
      v: 1,
      harness: "cursor",
      acpBinary: { path: "/usr/bin/grok", version: "2.0.13" },
      authEpoch: 0,
      cwd: "/workspace",
      observedAt: T0.toISOString(),
      currentModel: "grok-4",
      sessionAuthVerified: true,
      updates: [
        {
          source: "session/new",
          observedAt: T0.toISOString(),
          foreignSessionID: "grok-1",
          harness: "cursor",
          acpBinary: { path: "/usr/bin/grok", version: "2.0.13" },
          authEpoch: 0,
          cwd: "/workspace",
          model: { current: "grok-4", choices: [] },
          sessionAuthVerified: true,
        },
      ],
    })
    const currentProjected = projectCatalogToProviderModels(cursorProfile, "provider-catalog", currentOnlyDoc)
    expect(currentProjected.catalogSustainable).toBe(true)
    expect(Object.keys(currentProjected.models).sort()).toEqual(["grok-4", cursorProfile.sentinelModel].sort())
    expect(currentProjected.models["grok-4"]?.status).toBe("active")
  })

  test("B-1 & B-3: live recordCatalogObservation(session/new) preserves permissions & sessionAuthVerified, keeps projection sustainable, hasLiveCatalogAuth true, and createCatalogPublisher preserves Auto / Account default", async () => {
    const dir = scratchDir("acp-v2-14-b1-b3-")
    const bin = join(dir, "copilot")
    writeFileSync(bin, "#!/bin/sh\necho 1.0.121\n")
    chmodSync(bin, 0o755)
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ env: process.env, homedir: dir })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const prov = { path: bin, version: "1.0.121", source: "options" as const }
    const binaryStamp = { path: bin, version: "1.0.121" }
    const T0 = new Date("2026-12-07T10:00:00.000Z")

    // Step 1: initial discovery observes 0-model Free Copilot session with permissions facet + sessionAuthVerified.
    const discResults = await runCatalogDiscovery({
      candidates: [
        {
          harness: "github-copilot",
          profile: githubCopilotProfile,
          acpBinary: binaryStamp,
          authEpoch: 0,
          cwd: dir,
          prepare: () => ({
            spawn: async () => ({
              newSession: async () => ({
                sessionId: "cop-disc-1",
                configOptions: [
                  {
                    id: "allow_all",
                    name: "Permissions",
                    category: "permissions",
                    type: "select",
                    currentValue: "off",
                    options: [
                      { value: "off", name: "Manual" },
                      { value: "auto", name: "Assisted" },
                      { value: "on", name: "Allow All" },
                    ],
                  },
                ],
              }),
              closeSessionIfAdvertised: async () => true,
              close: async () => {},
            }),
          }),
        },
      ],
      storage,
      now: () => T0,
    })
    expect(discResults[0]?.receipt?.outcome).toBe("observed")

    // Step 2: live session/new via recordCatalogObservation updates permissions and retains sessionAuthVerified.
    const runtime = new ProviderRuntime({
      profile: githubCopilotProfile,
      cwd: dir,
      storage,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    recordCatalogObservation(
      runtime,
      "session/new",
      { provenance: binaryStamp },
      "cop-live-2",
      "child-live-2",
      {
        configOptions: [
          {
            id: "allow_all",
            name: "Permissions",
            category: "permissions",
            type: "select",
            currentValue: "auto",
            options: [
              { value: "off", name: "Manual" },
              { value: "auto", name: "Assisted" },
              { value: "on", name: "Allow All" },
            ],
          },
        ],
      },
      "2026-12-07T10:05:00.000Z",
    )
    await runtime.evidenceQueue
    const afterLive = parseCatalogEvidence(storage.map.get("catalog-evidence/github-copilot"))
    expect(afterLive?.sessionAuthVerified).toBe(true)
    expect(afterLive?.permissions).toEqual(["off", "auto", "on"])
    expect(afterLive?.currentPermissions).toBe("auto")
    expect(afterLive?.updates.at(-1)?.permissions).toEqual({ current: "auto", choices: ["off", "auto", "on"] })
    expect(afterLive?.updates.at(-1)?.sessionAuthVerified).toBe(true)

    // Step 3: live session/new with configOptions === undefined still records sessionAuthVerified:true.
    recordCatalogObservation(
      runtime,
      "session/new",
      { provenance: binaryStamp },
      "cop-live-3",
      "child-live-3",
      { configOptions: undefined },
      "2026-12-07T10:06:00.000Z",
    )
    await runtime.evidenceQueue
    const afterBareSession = parseCatalogEvidence(storage.map.get("catalog-evidence/github-copilot"))
    expect(afterBareSession?.updates.at(-1)?.foreignSessionID).toBe("cop-live-3")
    expect(afterBareSession?.updates.at(-1)?.sessionAuthVerified).toBe(true)
    expect(afterBareSession?.sessionAuthVerified).toBe(true)

    // Negative: non-session update never stamps sessionAuthVerified; blank sessionId with undefined configOptions is ignored.
    const updatesBeforeBlank = afterBareSession?.updates.length ?? 0
    recordCatalogObservation(
      runtime,
      "session/new",
      { provenance: binaryStamp },
      "   ",
      undefined,
      { configOptions: undefined },
      "2026-12-07T10:06:30.000Z",
    )
    await runtime.evidenceQueue
    expect(parseCatalogEvidence(storage.map.get("catalog-evidence/github-copilot"))?.updates.length).toBe(updatesBeforeBlank)

    // Out-of-scope row preserves top-level prev.permissions / prev.currentPermissions / prev.sessionAuthVerified.
    const otherRuntime = new ProviderRuntime({
      profile: githubCopilotProfile,
      cwd: join(dir, "other-workspace"),
      storage,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    recordCatalogObservation(
      otherRuntime,
      "session/new",
      { provenance: binaryStamp },
      "cop-other-cwd",
      undefined,
      { configOptions: undefined },
      "2026-12-07T10:07:00.000Z",
    )
    await otherRuntime.evidenceQueue
    const afterForeignCwd = parseCatalogEvidence(storage.map.get("catalog-evidence/github-copilot"))
    expect(afterForeignCwd?.sessionAuthVerified).toBe(true)

    // Projection stays sustainable and createCatalogPublisher.inventory() preserves "Auto / Account default" for verified 0-model sessions.
    const projected = projectCatalogToProviderModels(githubCopilotProfile, "provider-catalog", afterBareSession)
    expect(projected.catalogSustainable).toBe(true)
    expect(projected.models[githubCopilotProfile.sentinelModel]?.name).toBe("Auto / Account default")

    const scope = { harness: "github-copilot", acpBinary: binaryStamp, authEpoch: 0, cwd: dir }
    const verifiedZeroModelPub = createCatalogPublisher({
      profile: githubCopilotProfile,
      catalog: { seed: afterBareSession, scope: () => scope },
      provider: () => undefined,
      journalDrift: () => {},
    })
    const zeroModelRows = verifiedZeroModelPub.inventory()
    expect(zeroModelRows).toHaveLength(1)
    expect(String(zeroModelRows[0]?.id)).toBe(githubCopilotProfile.sentinelModel)
    expect(zeroModelRows[0]?.name).toBe("Auto / Account default")

    // Unverified / absent evidence keeps "Foreign-default route".
    const unverifiedPub = createCatalogPublisher({
      profile: githubCopilotProfile,
      catalog: { seed: undefined, scope: () => scope },
      provider: () => undefined,
      journalDrift: () => {},
    })
    expect(unverifiedPub.inventory()[0]?.name).toBe("Foreign-default route")

    // Verified concrete models keep sentinel named "Foreign-default route" alongside concrete model rows.
    const concreteDoc = parseCatalogEvidence({
      v: 1,
      harness: "github-copilot",
      acpBinary: binaryStamp,
      authEpoch: 0,
      cwd: dir,
      observedAt: "2026-12-07T10:08:00.000Z",
      models: ["gpt-5"],
      currentModel: "gpt-5",
      sessionAuthVerified: true,
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-07T10:08:00.000Z",
          foreignSessionID: "cop-concrete",
          harness: "github-copilot",
          acpBinary: binaryStamp,
          authEpoch: 0,
          cwd: dir,
          model: { current: "gpt-5", choices: ["gpt-5"] },
          sessionAuthVerified: true,
        },
      ],
    })
    const concretePub = createCatalogPublisher({
      profile: githubCopilotProfile,
      catalog: { seed: concreteDoc, scope: () => scope },
      provider: () => undefined,
      journalDrift: () => {},
    })
    const concreteRows = concretePub.inventory()
    expect(concreteRows.find((r) => r.id === githubCopilotProfile.sentinelModel)?.name).toBe("Foreign-default route")
    expect(concreteRows.find((r) => r.id === "gpt-5")?.name).toBe("gpt-5")

    // hasLiveCatalogAuth remains true after live session/new observation.
    const oauth = createOAuthIntegrationController({
      profiles: [githubCopilotProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => bin,
      onAuthChanged: async () => {},
    })
    activeCleanups.push(() => oauth.dispose())
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "test-b1-rpc",
      cwd: dir,
      profiles: [githubCopilotProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary: { "github-copilot": prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => bin,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })
    activeCleanups.push(() => reg.dispose())
    const handler = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)?.handlers["providers.list"]
    const rawOut = await handler?.(
      { scope: { kind: "global" } },
      {
        signal: new AbortController().signal,
        error: (code: string, message: string) => {
          throw new Error(`${code}: ${message}`)
        },
      },
    )
    const providers = isRecord(rawOut) && Array.isArray(rawOut.providers) ? rawOut.providers.filter(isRecord) : []
    expect(providers.find((p) => p.harnessId === "github-copilot")?.authStatus).toBe("external")
  })

  test("admitInitSettings admits bare sentinel & matching immutable currentModel with zero writes, and refuses explicit non-matching model or unadvertised #variant closed", async () => {
    const dir = scratchDir("acp-v2-14-creation-")
    const configWrites: Array<{ readonly configId: string; readonly value: string }> = []
    const runtime = new ProviderRuntime({
      profile: githubCopilotProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    const session = {
      provenance: undefined,
      setConfigOption: async (
        _hostSid: string,
        request: { readonly configId: string; readonly value: string | boolean },
        options?: { readonly observe?: (response: unknown) => void },
      ) => {
        configWrites.push({ configId: request.configId, value: String(request.value) })
        if (request.configId === "reasoning_effort") {
          options?.observe?.({
            configOptions: [
              { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5-mini", options: [] },
              {
                id: "reasoning_effort",
                name: "Reasoning Effort",
                category: "thought_level",
                type: "select",
                currentValue: String(request.value),
                options: [
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          })
        }
        return []
      },
    }

    // 1. 0-model session: bare sentinel succeeds with 0 writes; explicit model refuses closed.
    runtime.sessionCatalogs.set("cop-0", learnSessionCatalog({
      configOptions: [
        { id: "allow_all", name: "Permissions", category: "permissions", type: "select", currentValue: "off", options: [{ value: "off", name: "Manual" }] },
      ],
    }, githubCopilotProfile))

    await expect(
      admitInitSettings(runtime, session, "ses-1", "cop-0", "child-1", undefined, undefined, undefined),
    ).resolves.toBeUndefined()
    expect(configWrites).toEqual([])

    await expect(
      admitInitSettings(runtime, session, "ses-1", "cop-0", "child-1", undefined, "gpt-5", undefined),
    ).rejects.toThrow(/no-advertised-catalog|model/i)

    // 2. options:[] currentValue-only session: exact currentModel succeeds with 0 writes; non-matching model or unadvertised #variant refuses closed.
    runtime.sessionCatalogs.set("cop-cur", learnSessionCatalog({
      configOptions: [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5-mini", options: [] },
      ],
    }, githubCopilotProfile))

    const admittedCurrent = await admitInitSettings(runtime, session, "ses-2", "cop-cur", "child-2", undefined, "gpt-5-mini", undefined)
    expect(admittedCurrent?.model).toBe("gpt-5-mini")
    expect(configWrites).toEqual([])

    await expect(
      admitInitSettings(runtime, session, "ses-2", "cop-cur", "child-2", undefined, "gpt-5-other", undefined),
    ).rejects.toThrow(/unadvertised|not-advertised|model/i)

    await expect(
      admitInitSettings(runtime, session, "ses-2", "cop-cur", "child-2", undefined, "gpt-5-mini#high", undefined),
    ).rejects.toThrow(/thinking 'high'.*no-advertised-catalog/i)

    // 3. M-2: options:[] currentValue-only session WITH advertised thinking facet admits #variant and refuses unadvertised #variant under thinking.
    runtime.sessionCatalogs.set("cop-cur-think", learnSessionCatalog({
      configOptions: [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5-mini", options: [] },
        {
          id: "reasoning_effort",
          name: "Reasoning Effort",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
    }, githubCopilotProfile))

    const admittedVariant = await admitInitSettings(
      runtime,
      session,
      "ses-3",
      "cop-cur-think",
      "child-3",
      undefined,
      "gpt-5-mini#high",
      undefined,
    )
    expect(admittedVariant?.model).toBe("gpt-5-mini")
    expect(admittedVariant?.thinking).toBe("high")
    expect(configWrites).toEqual([{ configId: "reasoning_effort", value: "high" }])

    await expect(
      admitInitSettings(runtime, session, "ses-3", "cop-cur-think", "child-3", undefined, "gpt-5-mini#max", undefined),
    ).rejects.toThrow(/thinking 'max'.*not-advertised/i)
  })

  test("-32000 quota precedence computes refine before permanentFailure, overrides codeClass strictly on -32000, and leaves permanentFailure undefined", () => {
    for (const dialect of [claudeAcpDialect, cursorDialect, copilotDialect]) {
      const quotaErr = new AcpError(-32000, "Rate limit / quota exceeded", undefined, "session/prompt", dialect)
      expect(quotaErr.failureClass, dialect.id).toBe("quota")
      expect(quotaErr.permanentFailure, dialect.id).toBeUndefined()
      expect(quotaErr.terminal, dialect.id).toBe(true)

      const authErr = new AcpError(-32000, "Authentication required", undefined, "session/new", dialect)
      expect(authErr.failureClass, dialect.id).toBe("auth")
      expect(authErr.permanentFailure, dialect.id).toBe("authentication required")

      // Non-(-32000) JSON-RPC protocol errors (-32602) stay "invalid" even when message mentions quota.
      const invalidErr = new AcpError(-32602, "quota exceeded invalid param", undefined, "session/prompt", dialect)
      expect(invalidErr.failureClass, dialect.id).toBe("invalid")
      expect(invalidErr.permanentFailure, dialect.id).toBe("invalid request")
    }
  })

  test("post-auth discovery schedules on packageRunnerFallback:true while startup discovery still skips unsolicited npx downloads", async () => {
    const dir = scratchDir("acp-v2-14-post-auth-")
    const storage = hostStorage()
    let discoverySpawns = 0
    const liveAuthEpoch: Record<string, number> = { "github-copilot": 0 }
    const signIn: Record<string, "signed-in" | "signed-out"> = {}
    const startupCatalog: Record<string, ReturnType<typeof parseCatalogEvidence> & object> = {}
    const acpBinary = {
      "github-copilot": {
        path: "/usr/bin/npx",
        version: null,
        source: "path" as const,
        packageRunnerFallback: true,
      },
    }
    let observedCount = 0
    const providerRegistrations: PostAuthDiscoveryRegistrations = {
      byHarness: (id) =>
        id === "github-copilot"
          ? {
              cell: {
                observeAuthEpoch: async () => {},
              },
              registration: {
                observeCatalog: async () => {
                  observedCount += 1
                },
                invalidateCatalog: async () => {},
              },
            }
          : undefined,
    }
    const scheduler = createPostAuthDiscoveryScheduler({
      pluginId: "test-plugin",
      cwd: dir,
      launchEnv: {},
      profiles: [githubCopilotProfile],
      storage,
      providerRegistrations,
      liveAuthEpoch,
      signIn,
      startupCatalog,
      acpBinary,
      readActiveAccountId: () => undefined,
      syncAccountLaunchCache: async () => {},
      refreshAcpBinary: () => acpBinary["github-copilot"],
      resolveLiveEnabled: () => true,
      preparedEngineFor: () => () => ({
        spawn: async () => {
          discoverySpawns += 1
          return {
            newSession: async () => ({
              sessionId: "cop-post-auth-1",
              modes: { currentModeId: COPILOT_AGENT_URI, availableModes: [{ id: COPILOT_AGENT_URI }] },
            }),
            closeSessionIfAdvertised: async () => true,
            close: async () => {},
          }
        },
      }),
    })
    activeCleanups.push(() => scheduler.dispose())

    // Startup discovery skips packageRunnerFallback:true (0 spawns).
    await scheduler.runStartupDiscovery()
    expect(discoverySpawns).toBe(0)

    // Explicit post-auth sign-in schedules discovery even with packageRunnerFallback:true!
    await addOrActivateAccount(storage, "github-copilot", {
      accountId: "acct_cop_1",
      label: "GitHub Free",
      recordedAt: "2026-12-07T10:00:00.000Z",
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    await scheduler.advanceAuthEpoch("github-copilot", 1)
    await Bun.sleep(40)
    expect(discoverySpawns).toBe(1)
    expect(observedCount).toBe(1)
  })

  test("providers.list promotes sessionAuthVerified / currentModel in hasLiveCatalogAuth and surfaces catalog-discovery receipts", async () => {
    const dir = scratchDir("acp-v2-14-rpc-discovery-")
    const bin = join(dir, "copilot")
    writeFileSync(bin, "#!/bin/sh\necho 1.0.121\n")
    chmodSync(bin, 0o755)
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ env: process.env, homedir: dir })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const prov = { path: bin, version: "1.0.121", source: "options" as const }

    storage.map.set("catalog-evidence/github-copilot", {
      v: 1,
      harness: "github-copilot",
      acpBinary: { path: bin, version: "1.0.121" },
      authEpoch: 0,
      accountId: "default",
      cwd: dir,
      observedAt: "2026-12-07T10:00:00.000Z",
      sessionAuthVerified: true,
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-07T10:00:00.000Z",
          foreignSessionID: "cop-free-rpc",
          harness: "github-copilot",
          acpBinary: { path: bin, version: "1.0.121" },
          authEpoch: 0,
          accountId: "default",
          cwd: dir,
          sessionAuthVerified: true,
        },
      ],
    })
    storage.map.set(catalogDiscoveryKey("github-copilot"), {
      v: 1,
      harness: "github-copilot",
      attemptedAt: "2026-12-07T10:00:00.000Z",
      observedAt: "2026-12-07T10:00:00.000Z",
      outcome: "observed",
      source: "session/new",
      timeoutMs: 15000,
      teardown: "session-closed+process-closed",
      acpBinary: { path: bin, version: "1.0.121" },
      authEpoch: 0,
      cwd: dir,
      disclosure: ["startup discovery sends zero session/prompt frames"],
    })

    const oauth = createOAuthIntegrationController({
      profiles: [githubCopilotProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => bin,
      onAuthChanged: async () => {},
    })
    activeCleanups.push(() => oauth.dispose())
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "test-rpc",
      cwd: dir,
      profiles: [githubCopilotProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary: { "github-copilot": prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => bin,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })
    activeCleanups.push(() => reg.dispose())

    const handler = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)?.handlers["providers.list"]
    expect(handler).toBeDefined()
    const rawOut = await handler?.(
      { scope: { kind: "global" } },
      {
        signal: new AbortController().signal,
        error: (code: string, message: string) => {
          throw new Error(`${code}: ${message}`)
        },
      },
    )
    const validated = await STEWARD_PROVIDER_RPC.methods["providers.list"].output["~standard"].validate(rawOut)
    expect("issues" in validated && (validated.issues?.length ?? 0) > 0).toBe(false)
    const out = "value" in validated ? validated.value : rawOut
    const providers = isRecord(out) && Array.isArray(out.providers) ? out.providers.filter(isRecord) : []
    const copilot = providers.find((p) => p.harnessId === "github-copilot")
    expect(copilot?.authStatus).toBe("external")
    expect(copilot?.discovery).toEqual({
      outcome: "observed",
      attemptedAt: "2026-12-07T10:00:00.000Z",
      observedAt: "2026-12-07T10:00:00.000Z",
    })
  })

  test("M-3: discovery scrubs credentialed proxy URLs & sensitive query params before receipt persistence and RPC exposure", async () => {
    const dir = scratchDir("acp-v2-14-m3-url-scrub-")
    const bin = join(dir, "copilot")
    writeFileSync(bin, "#!/bin/sh\necho 1.0.121\n")
    chmodSync(bin, 0o755)
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ env: process.env, homedir: dir })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const prov = { path: bin, version: "1.0.121", source: "options" as const }
    const T0 = new Date("2026-12-07T10:00:00.000Z")

    // 1. Discovery failure carrying credentialed proxy URL + sensitive query/fragment params is scrubbed BEFORE persisting.
    const results = await runCatalogDiscovery({
      candidates: [
        {
          harness: "github-copilot",
          profile: githubCopilotProfile,
          acpBinary: { path: bin, version: "1.0.121" },
          authEpoch: 0,
          cwd: dir,
          prepare: () => ({
            spawn: async () => ({
              newSession: async () => {
                throw new Error(
                  "proxy connect failed via https://alice:s3cr3t@proxy.corp.invalid:8443/v1?api_key=sk-live-999&region=us#access_token=tok123",
                )
              },
              close: async () => {},
            }),
          }),
        },
      ],
      storage,
      now: () => T0,
    })
    const persistedRaw = storage.map.get(catalogDiscoveryKey("github-copilot"))
    const persistedDetail = isRecord(persistedRaw) && typeof persistedRaw.detail === "string" ? persistedRaw.detail : ""
    const returnedDetail = results[0]?.receipt?.detail ?? ""
    for (const detail of [persistedDetail, returnedDetail]) {
      expect(detail).not.toContain("alice")
      expect(detail).not.toContain("s3cr3t")
      expect(detail).not.toContain("sk-live-999")
      expect(detail).not.toContain("tok123")
      expect(detail).toContain("https://proxy.corp.invalid:8443/v1?api_key=REDACTED&region=us#access_token=REDACTED")
    }

    // 2. Pre-existing unscrubbed receipt in storage is ALSO scrubbed at the provider-rpc boundary.
    storage.map.set(catalogDiscoveryKey("github-copilot"), {
      v: 1,
      harness: "github-copilot",
      attemptedAt: T0.toISOString(),
      outcome: "failed",
      source: "session/new",
      timeoutMs: 15000,
      teardown: "process-closed",
      acpBinary: { path: bin, version: "1.0.121" },
      authEpoch: 0,
      cwd: dir,
      detail: "failed talking to https://bob:pw123@proxy.corp.invalid/api?token=secret-tok&ok=1",
      disclosure: ["startup discovery sends zero session/prompt frames"],
    })
    const oauth = createOAuthIntegrationController({
      profiles: [githubCopilotProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => bin,
      onAuthChanged: async () => {},
    })
    activeCleanups.push(() => oauth.dispose())
    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "test-m3-rpc",
      cwd: dir,
      profiles: [githubCopilotProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary: { "github-copilot": prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => bin,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })
    activeCleanups.push(() => reg.dispose())
    const handler = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)?.handlers["providers.list"]
    const rawOut = await handler?.(
      { scope: { kind: "global" } },
      {
        signal: new AbortController().signal,
        error: (code: string, message: string) => {
          throw new Error(`${code}: ${message}`)
        },
      },
    )
    const providers = isRecord(rawOut) && Array.isArray(rawOut.providers) ? rawOut.providers.filter(isRecord) : []
    const copilot = providers.find((p) => p.harnessId === "github-copilot")
    const rpcDetail = isRecord(copilot?.discovery) && typeof copilot.discovery.detail === "string" ? copilot.discovery.detail : ""
    expect(rpcDetail).not.toContain("bob")
    expect(rpcDetail).not.toContain("pw123")
    expect(rpcDetail).not.toContain("secret-tok")
    expect(rpcDetail).toContain("https://proxy.corp.invalid/api?token=REDACTED&ok=1")
  })
})

describe("ACP-V2-14 Pillar 3B: Strict account isolation, Windows APPDATA/PowerShell, real zero-prompt login probe & Antigravity /connect", () => {
  test("accountIsolatesEnv isolates strictly when accountDir or secretEnv is present and leaves external/unisolated accounts unisolated", async () => {
    const dir = scratchDir("acp-v2-14-isolation-")
    const osEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: dir, env: { PATH: process.env.PATH ?? "" } })
    const cache = createAccountLaunchCache({
      profiles: [cursorProfile],
      osEnv,
      settingsStore: {
        cachedHarnessEnv: () => ({
          XAI_API_KEY: testToken("ambient", "-xai"),
          CURSOR_API_KEY: testToken("ambient", "-cursor"),
          HTTP_PROXY: "http://proxy",
        }),
        getAccountSecret: async (_h, acctId) => (acctId === "acct_key" ? "acct-only-key" : undefined),
      },
      accountsRootFor: () => join(dir, "accounts", "cursor"),
      baseLaunchFor: () => ({}),
      effectiveBinaryFor: () => "/usr/local/bin/grok",
      resolvedConnectEnv: () => undefined,
    })

    await cache.syncFromAuthState("cursor", {
      v: 1,
      harness: "cursor",
      state: "signed-in",
      recordedAt: "2026-12-07T10:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct_iso",
      accounts: [
        {
          accountId: "acct_iso",
          label: "Isolated CLI",
          recordedAt: "2026-12-07T10:00:00.000Z",
          accountDir: "acct_iso",
          oauthBinaryKind: "vendor-cli",
          ownership: { kind: "steward-local" },
        },
        {
          accountId: "acct_key",
          label: "API Key",
          recordedAt: "2026-12-07T10:00:00.000Z",
          oauthBinaryKind: "api-key",
          ownership: { kind: "steward-local" },
        },
        {
          accountId: "acct_key_missing",
          label: "API Key (unhydrated)",
          recordedAt: "2026-12-07T10:00:00.000Z",
          oauthBinaryKind: "api-key",
          ownership: { kind: "steward-local" },
        },
        {
          accountId: "acct_uniso_cli",
          label: "Ambient CLI",
          recordedAt: "2026-12-07T10:00:00.000Z",
          oauthBinaryKind: "vendor-cli",
          ownership: { kind: "steward-local" },
        },
        {
          accountId: "acct_ext",
          label: "External",
          recordedAt: "2026-12-07T10:00:00.000Z",
          oauthBinaryKind: "external",
          ownership: { kind: "steward-local" },
        },
      ],
    })

    expect(cache.accountIsolatesEnv("cursor", "acct_iso")).toBe(true)
    const isoEnv = cache.extraEnvFor("cursor", "acct_iso")
    expect(isoEnv.XAI_API_KEY).toBeUndefined()
    expect(isoEnv.CURSOR_API_KEY).toBeUndefined()
    expect(isoEnv.GROK_HOME).toBe(join(dir, "accounts", "cursor", "acct_iso"))
    expect(isoEnv.CURSOR_CONFIG_DIR).toBe(join(dir, "accounts", "cursor", "acct_iso"))

    expect(cache.accountIsolatesEnv("cursor", "acct_key")).toBe(true)
    const keyEnv = cache.extraEnvFor("cursor", "acct_key")
    expect(keyEnv.XAI_API_KEY).toBe("acct-only-key")
    expect(keyEnv.CURSOR_API_KEY).toBeUndefined()

    // M-1: api-key account stays isolated fail-closed even when secret hydration fails (secretEnv undefined).
    expect(cache.accountIsolatesEnv("cursor", "acct_key_missing")).toBe(true)
    const missingKeyEnv = cache.extraEnvFor("cursor", "acct_key_missing")
    expect(missingKeyEnv.XAI_API_KEY).toBeUndefined()
    expect(missingKeyEnv.CURSOR_API_KEY).toBeUndefined()
    expect(missingKeyEnv.HTTP_PROXY).toBe("http://proxy")

    expect(cache.accountIsolatesEnv("cursor", "acct_uniso_cli")).toBe(false)
    expect(cache.accountIsolatesEnv("cursor", "acct_ext")).toBe(false)
    const extEnv = cache.extraEnvFor("cursor", "acct_ext")
    expect(extEnv.XAI_API_KEY).toBe("ambient-xai")
  })

  test("resolveIsolatedAccountMount sets GROK_HOME on cursor and Windows APPDATA/LOCALAPPDATA across harnesses", () => {
    const posixCursor = resolveIsolatedAccountMount({
      harnessId: "cursor",
      accountDir: "/tmp/accts/cursor/acct_1",
      platform: "darwin",
    })
    expect(posixCursor).toEqual({
      ok: true,
      env: {
        CURSOR_CONFIG_DIR: "/tmp/accts/cursor/acct_1",
        GROK_HOME: "/tmp/accts/cursor/acct_1",
        XDG_CONFIG_HOME: "/tmp/accts/cursor/acct_1/config",
        XDG_DATA_HOME: "/tmp/accts/cursor/acct_1/data",
      },
    })

    const winCursor = resolveIsolatedAccountMount({
      harnessId: "cursor",
      accountDir: "C:\\Accounts\\cursor\\acct_1",
      platform: "win32",
    })
    expect(winCursor).toEqual({
      ok: true,
      env: {
        CURSOR_CONFIG_DIR: "C:\\Accounts\\cursor\\acct_1",
        GROK_HOME: "C:\\Accounts\\cursor\\acct_1",
        XDG_CONFIG_HOME: "C:\\Accounts\\cursor\\acct_1\\config",
        XDG_DATA_HOME: "C:\\Accounts\\cursor\\acct_1\\data",
        APPDATA: "C:\\Accounts\\cursor\\acct_1\\appdata",
        LOCALAPPDATA: "C:\\Accounts\\cursor\\acct_1\\localappdata",
      },
    })
  })

  test("dynamic grok login vs cursor-agent login and Windows PowerShell + cmd.exe instructions via public oauth.start", async () => {
    const dir = scratchDir("acp-v2-14-grok-login-")
    const grokDir = join(dir, ".grok", "bin")
    const localBin = join(dir, ".local", "bin")
    mkdirSync(grokDir, { recursive: true })
    mkdirSync(localBin, { recursive: true })
    const agentHost = join(grokDir, "agent-host")
    const symlinkedCursor = join(localBin, "cursor-agent")
    const legacyCursor = join(dir, "legacy-cursor-agent")
    writeFileSync(agentHost, "#!/bin/sh\necho ok\n")
    writeFileSync(legacyCursor, "#!/bin/sh\necho ok\n")
    chmodSync(agentHost, 0o755)
    chmodSync(legacyCursor, 0o755)
    symlinkSync(agentHost, symlinkedCursor)

    const storage = hostStorage()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: dir, env: { PATH: process.env.PATH ?? "" } })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })

    let activeBin: string = symlinkedCursor
    const darwinCrossOs = !isHostPlatformFs("darwin")
    const oauth = createOAuthIntegrationController({
      profiles: [cursorProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      ...(darwinCrossOs ? { fs: { mkdir: async () => {}, rm: async () => {} } } : {}),
      resolveBinary: () => activeBin,
      onAuthChanged: async () => {},
    })
    activeCleanups.push(() => oauth.dispose())

    // Unified Grok Build (cursor-agent symlinked -> ~/.grok/bin/agent-host) emits `grok login`.
    const grokStart = await oauth.start({ harnessId: "cursor", methodId: "oauth" })
    expect(grokStart.command).toEqual(["grok", "login"])
    expect(grokStart.instructions).toContain("grok login")
    expect(grokStart.instructions).toContain("GROK_HOME=")
    await oauth.cancel({ harnessId: "cursor", attemptId: grokStart.attemptId })

    // Legacy Cursor CLI emits `<legacy> login`.
    activeBin = legacyCursor
    const legacyStart = await oauth.start({ harnessId: "cursor", methodId: "oauth" })
    expect(legacyStart.command).toEqual([legacyCursor, "login"])
    await oauth.cancel({ harnessId: "cursor", attemptId: legacyStart.attemptId })

    // Windows PowerShell + cmd.exe formatting through public oauth.start(...) with platform:"win32".
    const cwdBefore = new Set(readdirSync(process.cwd()))
    const winMkdirs: string[] = []
    const winRms: string[] = []
    const winOsEnv = resolveCrossOsEnv({
      platform: "win32",
      arch: "x64",
      homedir: "C:\\Users\\dev",
      env: { PATH: process.env.PATH ?? "", APPDATA: "C:\\Users\\dev\\AppData", LOCALAPPDATA: "C:\\Users\\dev\\LocalAppData" },
    })
    const winStorage = hostStorage()
    const winSettingsStore = createProviderSettingsStore({
      storage: winStorage,
      secretStore: createMemorySecretStore(),
      osEnv: winOsEnv,
    })
    const winOauth = createOAuthIntegrationController({
      profiles: [cursorProfile],
      storage: winStorage,
      settingsStore: winSettingsStore,
      cwd: "C:\\Repo",
      accountsRoot: "C:\\Users\\dev\\acct's",
      osEnv: winOsEnv,
      fs: { mkdir: async (d) => { winMkdirs.push(d) }, rm: async (d) => { winRms.push(d) } },
      resolveBinary: () => "C:\\Program Files\\Grok\\grok.exe",
      onAuthChanged: async () => {},
    })
    activeCleanups.push(() => winOauth.dispose())
    const winStart = await winOauth.start({ harnessId: "cursor", methodId: "oauth" })
    expect(winStart.command).toEqual(["C:\\Program Files\\Grok\\grok.exe", "login"])
    expect(winStart.instructions).toContain('Run in PowerShell: "')
    expect(winStart.instructions).toContain("$env:GROK_HOME='")
    expect(winStart.instructions).toContain("acct''s")
    expect(winStart.instructions).toContain("& 'C:\\Program Files\\Grok\\grok.exe' 'login'")
    expect(winStart.instructions).toContain('(or in cmd.exe: "')
    expect(winStart.instructions).toContain('set "GROK_HOME=')
    expect(winStart.instructions).toContain('&& "C:\\Program Files\\Grok\\grok.exe" login")')
    expect(winMkdirs[0]).toMatch(/^C:\\Users\\dev\\acct's\\cursor\\acct_/)
    expect(winMkdirs.slice(1)).toEqual([
      `${winMkdirs[0]}\\config`,
      `${winMkdirs[0]}\\data`,
      `${winMkdirs[0]}\\appdata`,
      `${winMkdirs[0]}\\localappdata`,
    ])
    await winOauth.cancel({ harnessId: "cursor", attemptId: winStart.attemptId })
    expect(winRms).toEqual(winMkdirs.slice(0, 1))
    expect(readdirSync(process.cwd()).filter((entry) => !cwdBefore.has(entry) && entry.includes("\\"))).toEqual([])
  })

  test("simulated cross-OS oauth, bridge, and file secret store refuse host fs writes without an explicit fs port, and path helpers enforce strict descendants across UNC/drive/case roots", async () => {
    const cwdBefore = new Set(readdirSync(process.cwd()))
    const foreignPlatform = isWindowsPlatform(process.platform) ? "linux" : "win32"
    const foreignOsEnv = resolveCrossOsEnv({
      platform: foreignPlatform,
      arch: "x64",
      homedir: foreignPlatform === "win32" ? "C:\\Users\\dev" : "/home/dev",
      env: foreignPlatform === "win32"
        ? { PATH: "", APPDATA: "C:\\Users\\dev\\AppData", LOCALAPPDATA: "C:\\Users\\dev\\LocalAppData" }
        : { PATH: "", HOME: "/home/dev" },
    })
    const storage = hostStorage()
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv: foreignOsEnv,
    })

    // 1. Omitting `fs` on a simulated cross-OS platform fails closed before creating any host cwd entry.
    const unguarded = createOAuthIntegrationController({
      profiles: [cursorProfile],
      storage,
      settingsStore,
      cwd: foreignPlatform === "win32" ? "C:\\Repo" : "/repo",
      accountsRoot: foreignPlatform === "win32" ? "C:\\Accounts" : "/accounts",
      osEnv: foreignOsEnv,
      resolveBinary: () => (foreignPlatform === "win32" ? "C:\\bin\\grok.exe" : "/usr/bin/grok"),
      onAuthChanged: async () => {},
    })
    await expect(unguarded.start({ harnessId: "cursor", methodId: "oauth" })).rejects.toThrow(
      /simulated cross-OS platform .* requires an explicit fs port/,
    )

    // 2. File secret store refuses simulated cross-OS set fail-closed and no-ops get/remove cleanly.
    const crossSecretStore = createFileSecretStore(undefined, foreignOsEnv)
    await expect(crossSecretStore.set("cursor/apiKey", "secret")).rejects.toThrow(
      /simulated cross-OS platform .* requires an explicit fs port/,
    )
    expect(await crossSecretStore.get("cursor/apiKey")).toBeUndefined()
    await expect(crossSecretStore.remove("cursor/apiKey")).resolves.toBeUndefined()

    // 3. Sibling native-integration-bridge refuses simulated cross-OS isolated dir creation without fs port, and succeeds with one.
    const bridgeStorage = hostStorage()
    const bridgeSettings = createProviderSettingsStore({
      storage: bridgeStorage,
      secretStore: createMemorySecretStore(),
      osEnv: foreignOsEnv,
    })
    type BridgeIntegration = NonNullable<NativeIntegrationBridgeDeps["integration"]>
    type BridgeInfo = Awaited<ReturnType<NonNullable<BridgeIntegration["get"]>>>["data"]
    type BridgeConn = BridgeInfo["connections"][number]
    type BridgeCredConn = Extract<BridgeConn, { readonly type: "credential" }>
    type BridgeCredId = BridgeCredConn["id"]
    type BridgeIntId = BridgeInfo["id"]
    type BridgeLocDir = Awaited<ReturnType<NonNullable<BridgeIntegration["get"]>>>["location"]["directory"]
    const isBridgeCredId = (v: string): v is BridgeCredId => v.length > 0
    const isBridgeIntId = (v: string): v is BridgeIntId => v.length > 0
    const isBridgeLocDir = (v: string): v is BridgeLocDir => v.length > 0
    const rawCredId = "cred_cross_os_1"
    const rawIntId = "devin"
    const rawLoc = "/tmp/cross-os-mock"
    if (!isBridgeCredId(rawCredId) || !isBridgeIntId(rawIntId) || !isBridgeLocDir(rawLoc)) {
      throw new Error("invalid bridge fixture ids")
    }
    const crossConn: BridgeCredConn = { type: "credential", id: rawCredId, label: "Cross Key", method: "key" }
    const crossIntegration: BridgeIntegration = {
      transform: async () => ({ dispose: async () => {} }),
      get: async () => ({
        data: { id: rawIntId, name: "Devin", methods: [], connections: [crossConn] },
        location: { directory: rawLoc },
      }),
      connection: {
        active: async () => crossConn,
        resolve: async () => ({ type: "key", key: "cross-os-key", metadata: { isolatedProfile: true } }),
        status: async () => {},
      },
    }
    const bridgeOauth = createOAuthIntegrationController({
      profiles: [devinProfile],
      storage: bridgeStorage,
      settingsStore: bridgeSettings,
      cwd: foreignPlatform === "win32" ? "C:\\Repo" : "/repo",
      accountsRoot: foreignPlatform === "win32" ? "C:\\Accounts" : "/accounts",
      osEnv: foreignOsEnv,
      fs: { mkdir: async () => {}, rm: async () => {} },
      resolveBinary: () => null,
      onAuthChanged: async () => {},
    })
    const unguardedBridge = await createNativeIntegrationBridge({
      profiles: [devinProfile],
      integration: crossIntegration,
      storage: bridgeStorage,
      settingsStore: bridgeSettings,
      oauth: bridgeOauth,
      resolveBinary: () => null,
      onReconciled: async () => {},
      osEnv: foreignOsEnv,
    })
    activeCleanups.push(() => unguardedBridge.dispose())
    await expect(unguardedBridge.reconcileHarness("devin", true)).rejects.toThrow(
      /simulated cross-OS platform .* requires an explicit fs port/,
    )
    const bridgeMkdirs: string[] = []
    const guardedBridge = await createNativeIntegrationBridge({
      profiles: [devinProfile],
      integration: crossIntegration,
      storage: bridgeStorage,
      settingsStore: bridgeSettings,
      oauth: bridgeOauth,
      resolveBinary: () => null,
      onReconciled: async () => {},
      osEnv: foreignOsEnv,
      fs: { mkdir: async (d) => { bridgeMkdirs.push(d) }, rm: async () => {} },
    })
    activeCleanups.push(() => guardedBridge.dispose())
    await guardedBridge.reconcileHarness("devin", true)
    expect(bridgeMkdirs.length).toBeGreaterThanOrEqual(3)

    // 4. normalizePlatformRoot and isStrictPathDescendant preserve UNC, extended-drive, and drive roots while blocking self-delete and traversal.
    expect(normalizePlatformRoot("/", "linux")).toBe("/")
    expect(normalizePlatformRoot("///", "linux")).toBe("/")
    expect(normalizePlatformRoot("/accounts/", "linux")).toBe("/accounts")
    expect(normalizePlatformRoot("C:\\", "win32")).toBe("C:\\")
    expect(normalizePlatformRoot("C:/", "win32")).toBe("C:\\")
    expect(normalizePlatformRoot("C:/Accounts/", "win32")).toBe("C:\\Accounts")
    expect(normalizePlatformRoot("\\\\server\\share\\", "win32")).toBe("\\\\server\\share\\")
    expect(normalizePlatformRoot("//server/share///", "win32")).toBe("\\\\server\\share\\")
    expect(normalizePlatformRoot("\\\\?\\C:\\", "win32")).toBe("\\\\?\\C:\\")
    expect(isStrictPathDescendant("c:\\ACCOUNTS\\cursor\\acct_1", "C:/Accounts/", "win32")).toBe(true)
    expect(isStrictPathDescendant("C:\\Accounts", "C:\\Accounts", "win32")).toBe(false)
    expect(isStrictPathDescendant("C:\\Accounts\\devin\\..", "C:\\Accounts", "win32")).toBe(false)
    expect(isStrictPathDescendant("C:\\Accounts2\\devin\\acct_1", "C:\\Accounts", "win32")).toBe(false)
    expect(isStrictPathDescendant("\\\\server\\share\\acct_1", "\\\\server\\share\\", "win32")).toBe(true)
    expect(isStrictPathDescendant("\\\\server\\share\\", "\\\\server\\share\\", "win32")).toBe(false)

    // 5. Windows accountsRoot with forward slashes and trailing separator normalizes cleanly for removeDirSafe.
    const slashMkdirs: string[] = []
    const slashRms: string[] = []
    const slashWinEnv = resolveCrossOsEnv({
      platform: "win32",
      arch: "x64",
      homedir: "C:\\Users\\dev",
      env: { PATH: "", APPDATA: "C:\\Users\\dev\\AppData", LOCALAPPDATA: "C:\\Users\\dev\\LocalAppData" },
    })
    const slashOauth = createOAuthIntegrationController({
      profiles: [cursorProfile],
      storage: hostStorage(),
      settingsStore: createProviderSettingsStore({
        storage: hostStorage(),
        secretStore: createMemorySecretStore(),
        osEnv: slashWinEnv,
      }),
      cwd: "C:\\Repo",
      accountsRoot: "C:/Accounts/",
      osEnv: slashWinEnv,
      fs: { mkdir: async (d) => { slashMkdirs.push(d) }, rm: async (d) => { slashRms.push(d) } },
      resolveBinary: () => "C:\\bin\\grok.exe",
      onAuthChanged: async () => {},
    })
    const started = await slashOauth.start({ harnessId: "cursor", methodId: "oauth" })
    await slashOauth.cancel({ harnessId: "cursor", attemptId: started.attemptId })
    expect(slashMkdirs[0]).toMatch(/^C:\\Accounts\\cursor\\acct_/)
    expect(slashRms).toEqual(slashMkdirs.slice(0, 1))
    expect(readdirSync(process.cwd()).filter((entry) => !cwdBefore.has(entry))).toEqual([])
  })

  test("completeLocked verifies manual sign-in via real zero-prompt ACP initialize + session/new probe under isolated env before committing signed-in", async () => {
    const dir = scratchDir("acp-v2-14-login-probe-")
    const methodsFile = join(dir, "probe-methods.json")
    const envFile = join(dir, "probe-env.json")
    const modeFlagFile = join(dir, "probe-mode.txt")
    const peerBin = join(dir, "grok")
    writeFileSync(
      peerBin,
      `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const methods = [];
writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({
  GROK_HOME: process.env.GROK_HOME ?? null,
  XAI_API_KEY: process.env.XAI_API_KEY ?? null,
  GROK_DISABLE_AUTOUPDATER: process.env.GROK_DISABLE_AUTOUPDATER ?? null,
}));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  methods.push(msg.method);
  writeFileSync(${JSON.stringify(methodsFile)}, JSON.stringify(methods));
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } }) + "\\n");
  } else if (msg.method === "session/new") {
    const mode = readFileSync(${JSON.stringify(modeFlagFile)}, "utf8").trim();
    if (mode === "unauth") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "no auth method id provided" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "grok-probe-ok-1" } }) + "\\n");
    }
  } else if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
    )
    chmodSync(peerBin, 0o755)

    const storage = hostStorage()
    const accountsRoot = join(dir, "accounts")
    const osEnv = resolveCrossOsEnv({
      platform: process.platform,
      arch: process.arch,
      homedir: dir,
      env: { PATH: process.env.PATH ?? "", XAI_API_KEY: testToken("ambient-leaked", "-secret") },
    })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    let authChangedCount = 0
    const oauth = createOAuthIntegrationController({
      profiles: [cursorProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot,
      osEnv,
      baseEnv: { PATH: process.env.PATH ?? "", XAI_API_KEY: testToken("ambient-leaked", "-secret") },
      resolveBinary: () => peerBin,
      onAuthChanged: async () => {
        authChangedCount += 1
      },
    })
    activeCleanups.push(() => oauth.dispose())

    // 1. Unauthenticated isolated dir: completeLocked fails closed, cleans orphan dir, never commits signed-in.
    writeFileSync(modeFlagFile, "unauth")
    const unauthStart = await oauth.start({ harnessId: "cursor", methodId: "oauth", label: "Unverified Grok" })
    await expect(
      oauth.complete({ harnessId: "cursor", attemptId: unauthStart.attemptId }),
    ).rejects.toThrow(/verification failed|no auth method/i)
    expect(await readAuthState(storage, "cursor")).toBeUndefined()
    expect(authChangedCount).toBe(0)
    const capturedUnauthEnv: unknown = JSON.parse(readFileSync(envFile, "utf8"))
    expect(isRecord(capturedUnauthEnv) ? capturedUnauthEnv.XAI_API_KEY : "bad").toBeNull()
    expect(isRecord(capturedUnauthEnv) ? capturedUnauthEnv.GROK_DISABLE_AUTOUPDATER : "bad").toBe("1")

    // 2. Authenticated isolated dir: zero-prompt initialize + session/new + session/close succeeds & commits signed-in.
    writeFileSync(modeFlagFile, "ok")
    const okStart = await oauth.start({ harnessId: "cursor", methodId: "oauth", label: "Verified Grok" })
    const acct = await oauth.complete({ harnessId: "cursor", attemptId: okStart.attemptId })
    expect(acct.label).toBe("Verified Grok")
    expect((await readAuthState(storage, "cursor"))?.state).toBe("signed-in")
    expect(authChangedCount).toBe(1)
    const capturedMethods: unknown = JSON.parse(readFileSync(methodsFile, "utf8"))
    expect(capturedMethods).toEqual(["initialize", "session/new", "session/close"])
    const capturedOkEnv: unknown = JSON.parse(readFileSync(envFile, "utf8"))
    expect(isRecord(capturedOkEnv) ? capturedOkEnv.XAI_API_KEY : "bad").toBeNull()
    expect(isRecord(capturedOkEnv) ? String(capturedOkEnv.GROK_HOME ?? "") : "").toContain(acct.accountId)

    // Direct exported probe helper sanity check.
    expect(typeof probeManualAccountAuth).toBe("function")
    expect(existsSync(join(accountsRoot, "cursor", acct.accountId))).toBe(true)
  })

  test("H2: manual login probe and api-key auth reject explicit unauthenticated auth/status_update while preserving blank-ID failure, unknown/absent fallback, cleanup, and secret-free errors", async () => {
    const dir = scratchDir("acp-v2-14-h2-probe-auth-")
    const configFile = join(dir, "probe-config.json")
    const eventsFile = join(dir, "probe-events.json")
    const peerBin = join(dir, "grok")
    writeFileSync(
      peerBin,
      `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const config = JSON.parse(readFileSync(${JSON.stringify(configFile)}, "utf8"));
const events = {
  methods: [],
  closed: false,
  xaiApiKey: process.env.XAI_API_KEY ?? null,
  cursorApiKey: process.env.CURSOR_API_KEY ?? null,
};
const flush = () => writeFileSync(${JSON.stringify(eventsFile)}, JSON.stringify(events));
flush();
const finish = () => {
  if (events.closed) return;
  events.closed = true;
  flush();
  process.exit(0);
};
process.on("SIGTERM", finish);
const rl = createInterface({ input: process.stdin });
rl.on("close", finish);
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  events.methods.push(msg.method);
  flush();
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } }) + "\\n");
    if (config.authState !== null) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "auth/status_update", params: { state: config.authState } }) + "\\n");
    }
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: config.sessionId } }) + "\\n");
  } else if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
    )
    chmodSync(peerBin, 0o755)
    const ambientSecret = testToken("ambient-h2-", "-secret")
    const osEnv = resolveCrossOsEnv({
      platform: process.platform,
      arch: process.arch,
      homedir: dir,
      env: { PATH: process.env.PATH ?? "", XAI_API_KEY: ambientSecret },
    })
    const setConfig = (authState: string | null, sessionId: string): void => {
      writeFileSync(configFile, JSON.stringify({ authState, sessionId }))
    }
    const readEvents = (): { readonly methods: readonly string[]; readonly closed: boolean; readonly xaiApiKey: string | null; readonly cursorApiKey: string | null } => {
      const parsed: unknown = JSON.parse(readFileSync(eventsFile, "utf8"))
      return {
        methods: isRecord(parsed) && Array.isArray(parsed.methods) ? parsed.methods.filter((entry): entry is string => typeof entry === "string") : [],
        closed: isRecord(parsed) && parsed.closed === true,
        xaiApiKey: isRecord(parsed) && typeof parsed.xaiApiKey === "string" ? parsed.xaiApiKey : null,
        cursorApiKey: isRecord(parsed) && typeof parsed.cursorApiKey === "string" ? parsed.cursorApiKey : null,
      }
    }
    const rejectionOf = async (promise: Promise<unknown>): Promise<Error> => {
      try {
        await promise
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error))
      }
      throw new Error("expected rejection")
    }
    const probe = (authState: string | null, sessionId: string): Promise<void> => {
      setConfig(authState, sessionId)
      return probeManualAccountAuth({
        profile: cursorProfile,
        resolvedBin: peerBin,
        cwd: dir,
        osEnv,
        baseEnv: { PATH: process.env.PATH ?? "", XAI_API_KEY: ambientSecret },
        settingsEnv: {},
        oauthBinaryKind: "vendor-cli",
        timeoutMs: 5_000,
      })
    }

    const unauthenticatedError = await rejectionOf(probe("unauthenticated", "grok-h2-unauth"))
    expect(unauthenticatedError.message).toContain("sign-in verification failed")
    expect(unauthenticatedError.message).toContain("unauthenticated")
    expect(unauthenticatedError.message).not.toContain(ambientSecret)
    const unauthenticatedEvents = readEvents()
    expect(unauthenticatedEvents.methods).toEqual(["initialize", "session/new", "session/close"])
    expect(unauthenticatedEvents.closed).toBe(true)

    await probe("authenticated", "grok-h2-auth")
    expect(readEvents().methods).toEqual(["initialize", "session/new", "session/close"])
    await probe("unknown", "grok-h2-unknown")
    await probe(null, "grok-h2-absent")

    const blankError = await rejectionOf(probe("authenticated", "   "))
    expect(blankError.message).toContain("sign-in verification failed")
    expect(blankError.message).toContain("sessionId")
    expect(blankError.message).not.toContain(ambientSecret)
    const blankEvents = readEvents()
    expect(blankEvents.methods).not.toContain("session/close")
    expect(blankEvents.closed).toBe(true)

    const storage = hostStorage()
    const secretWrites: Array<{ readonly key: string; readonly value: string }> = []
    const settingsStore = createProviderSettingsStore({
      storage,
      osEnv,
      secretStore: {
        get: async () => undefined,
        set: async (key, value) => {
          secretWrites.push({ key, value })
        },
        remove: async () => {},
      },
    })
    const oauth = createOAuthIntegrationController({
      profiles: [cursorProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      baseEnv: { PATH: process.env.PATH ?? "", XAI_API_KEY: ambientSecret },
      resolveBinary: () => peerBin,
      onAuthChanged: async () => {},
    })
    activeCleanups.push(() => oauth.dispose())

    const apiKey = testToken("sk-h2-api-key-", "secret")
    setConfig("unauthenticated", "grok-h2-api-key-unauth")
    const apiKeyError = await rejectionOf(oauth.start({ harnessId: "cursor", methodId: "api-key", apiKey, label: "H2 Unverified" }))
    expect(apiKeyError.message).toContain("sign-in verification failed")
    expect(apiKeyError.message).toContain("unauthenticated")
    expect(apiKeyError.message).not.toContain(apiKey)
    expect(apiKeyError.message).not.toContain(ambientSecret)
    expect(await readAuthState(storage, "cursor")).toBeUndefined()
    expect(secretWrites).toEqual([])
    const apiKeyEvents = readEvents()
    expect(apiKeyEvents.methods).toEqual(["initialize", "session/new", "session/close"])
    expect(apiKeyEvents.closed).toBe(true)
    expect(apiKeyEvents.xaiApiKey).toBe(apiKey)
    expect(apiKeyEvents.cursorApiKey).toBeNull()

    setConfig("authenticated", "grok-h2-api-key-auth")
    const started = await oauth.start({ harnessId: "cursor", methodId: "api-key", apiKey, label: "H2 Verified" })
    expect(started.status).toBe("signed-in")
    expect(started.mode).toBe("key")
    expect(secretWrites.some((entry) => entry.value === apiKey)).toBe(true)
    expect((await readAuthState(storage, "cursor"))?.state).toBe("signed-in")
  }, 30_000)

  test("B-2: probeManualAccountAuth resolves symlinked npx -> npx-cli.js (with fallbackCommands & runtimeVariant) and symlinked agy -> custom-launcher via resolveLaunch", async () => {
    const dir = scratchDir("acp-v2-14-b2-symlink-probe-")
    const binDir = join(dir, "bin")
    const agyAccountDir = join(dir, "accounts", "antigravity", "acct_agy_1")
    mkdirSync(binDir, { recursive: true })
    mkdirSync(agyAccountDir, { recursive: true })

    const makePeerScript = (argvOutPath: string): string => `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(argvOutPath)}, JSON.stringify(process.argv.slice(2)));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "probe-symlink-ok" } }) + "\\n");
  } else if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`
    const npxArgvFile = join(dir, "npx-argv.json")
    const npxCli = join(binDir, "npx-cli.js")
    writeFileSync(npxCli, makePeerScript(npxArgvFile))
    chmodSync(npxCli, 0o755)
    const npxLink = join(binDir, "npx")
    symlinkSync(npxCli, npxLink)

    const agyArgvFile = join(dir, "agy-argv.json")
    const customLauncher = join(binDir, "custom-launcher")
    writeFileSync(customLauncher, makePeerScript(agyArgvFile))
    chmodSync(customLauncher, 0o755)
    const agyLink = join(binDir, "agy")
    symlinkSync(customLauncher, agyLink)

    const osEnv = resolveCrossOsEnv({
      platform: process.platform,
      arch: process.arch,
      homedir: dir,
      env: { PATH: binDir, HOME: dir },
    })

    // 1. claude-acp with resolvedBin:null discovers fallbackCommands:["npx"] symlinked -> npx-cli.js and preserves ["-y", "@agentclientprotocol/claude-agent-acp@0.118.1"].
    await probeManualAccountAuth({
      profile: claudeAcpProfile,
      resolvedBin: null,
      cwd: dir,
      osEnv,
      baseEnv: { PATH: binDir, HOME: dir },
      settingsEnv: {},
      oauthBinaryKind: "vendor-cli",
    })
    expect(JSON.parse(readFileSync(npxArgvFile, "utf8"))).toEqual([
      "-y",
      "@agentclientprotocol/claude-agent-acp@0.118.1",
    ])

    // 2. github-copilot with symlinked npxLink and runtimeVariant:"language-server" preserves variantArgv.
    await probeManualAccountAuth({
      profile: githubCopilotProfile,
      resolvedBin: npxLink,
      cwd: dir,
      osEnv,
      baseEnv: { PATH: binDir },
      settingsEnv: {},
      oauthBinaryKind: "vendor-cli",
      runtimeVariant: "language-server",
    })
    expect(JSON.parse(readFileSync(npxArgvFile, "utf8"))).toEqual([
      "-y",
      "@github/copilot-language-server@1.582.0",
      "--acp",
    ])

    // 3. antigravity with symlinked agy -> custom-launcher preserves ["acp", "--gemini-dir", ...].
    await probeManualAccountAuth({
      profile: antigravityProfile,
      resolvedBin: agyLink,
      cwd: dir,
      osEnv,
      baseEnv: { PATH: binDir },
      settingsEnv: {},
      accountDir: agyAccountDir,
      oauthBinaryKind: "agy-cli",
    })
    expect(JSON.parse(readFileSync(agyArgvFile, "utf8"))).toEqual([
      "acp",
      "--gemini-dir",
      agyAccountDir,
      "--app-data-dir",
      "antigravity-acp",
    ])
  })

  test("Antigravity /connect registers oauth, key, and external without ambient env", async () => {
    const dir = scratchDir("acp-v2-14-agy-connect-")
    const storage = hostStorage()
    const osEnv = resolveCrossOsEnv({ platform: "linux", arch: "x64", homedir: dir, env: { PATH: process.env.PATH ?? "" } })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const registeredMethods: Array<{ readonly integrationID: string; readonly type: string; readonly names?: readonly string[] }> = []

    const oauth = createOAuthIntegrationController({
      profiles: [antigravityProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => "/opt/bin/agy",
      onAuthChanged: async () => {},
    })
    activeCleanups.push(() => oauth.dispose())

    const bridge = await createNativeIntegrationBridge({
      profiles: [antigravityProfile],
      integration: {
        transform: async (fn) => {
          const refs = new Map<string, { id: string; name: string }>()
          fn({
            list: () => [...refs.values()],
            get: (id) => refs.get(id),
            update: (id, mutate) => {
              const ref = refs.get(id) ?? { id, name: id }
              mutate(ref)
              refs.set(id, ref)
            },
            remove: (id) => { refs.delete(id) },
            method: {
              list: () => [],
              update: (reg) => {
                registeredMethods.push({
                  integrationID: reg.integrationID,
                  type: reg.method.type,
                  ...(reg.method.type === "env" ? { names: reg.method.names } : {}),
                })
              },
              remove: () => {},
            },
          })
          return { dispose: async () => {} }
        },
        get: async () => ({ data: { id: "antigravity", name: "Antigravity", methods: [], connections: [] }, location: { directory: dir } }),
        list: async () => ({ data: [], location: { directory: dir } }),
        connection: { active: async () => undefined, resolve: async () => undefined, status: async () => {} },
      },
      storage,
      settingsStore,
      oauth,
      resolveBinary: () => "/opt/bin/agy",
      onReconciled: async () => {},
      osEnv,
    })
    activeCleanups.push(() => bridge.dispose())

    const agyMethods = registeredMethods.filter((m) => m.integrationID === "antigravity")
    expect(agyMethods.map((m) => m.type).sort()).toEqual(["external", "key", "oauth"])
    expect(agyMethods.find((m) => m.type === "env")).toBeUndefined()
  })
})

describe("ACP-V2-14 Pillar 4: Skill tool-role, foldable skill refusal & dialect-scoped slash escaping", () => {
  test("Antigravity and Cursor dialects map skill tool role; only Antigravity sets escapeSlashCommands:true", () => {
    expect(antigravityDialect.toolRole?.("skill")).toBe("skill")
    expect(antigravityDialect.toolFacts?.({ name: "skill" }).toolRole).toBe("skill")
    expect(cursorDialect.toolRole?.("skill")).toBe("skill")
    expect(antigravityDialect.escapeSlashCommands).toBe(true)
    for (const d of [devinDialect, claudeAcpDialect, cursorDialect, copilotDialect]) {
      expect(d.escapeSlashCommands, d.id).not.toBe(true)
    }
  })

  test("collectFoldablePendingInputs returns 'unsupported' on pending skill rows so planDelivery never drops them", () => {
    const folded = collectFoldablePendingInputs(
      [
        { id: "msg_user1", type: "user", text: "use the skill" },
        { id: "msg_skill1", type: "skill", name: "tdd", text: "red green refactor" },
      ],
      new Set(),
    )
    expect(folded).toBe("unsupported")

    // Already-delivered skill row is skipped cleanly and does not block folding newer user rows.
    const alreadyDelivered = collectFoldablePendingInputs(
      [
        { id: "msg_skill1", type: "skill", name: "tdd", text: "red green refactor" },
        { id: "msg_user2", type: "user", text: "follow up" },
      ],
      new Set(["msg_skill1"]),
    )
    expect(alreadyDelivered).toEqual([{ id: "msg_user2", text: "follow up" }])
  })

  test("nativeDelivery, planDelivery, and planSeed scope leading-slash escaping to escapeSlashCommands (default true; false preserves POSIX paths)", () => {
    const row = { id: "msg_1", kind: "user" as const, text: "Inspect /src/core/discovery.ts and /etc/hosts" }
    const defaultOut = nativeDelivery({ pending: [row], latest: "msg_1" })
    expect(defaultOut).toContain("\\/src/core/discovery.ts")
    expect(defaultOut).toContain("\\/etc/hosts")

    const agyOut = nativeDelivery({ pending: [row], latest: "msg_1", escapeSlashCommands: true })
    expect(agyOut).toContain("\\/src/core/discovery.ts")

    const unescapedOut = nativeDelivery({ pending: [row], latest: "msg_1", escapeSlashCommands: false })
    expect(unescapedOut).toContain("/src/core/discovery.ts")
    expect(unescapedOut).not.toContain("\\/src/core/discovery.ts")
    expect(unescapedOut).not.toContain("\\/etc/hosts")

    const stamp = {
      v: 1 as const,
      rows: [{ id: "msg_1", kind: "user" as const, text: row.text }],
      system: [],
      role: { agent: "build", system: "", updates: [] },
      evidence: "verified" as const,
      history: [{ id: "msg_1", kind: "user" as const, text: row.text }],
    }
    const prompt = [{ role: "user" as const, text: row.text }]

    const seededUnescaped = planSeed({ stamp, prompt, priorCursor: [], escapeSlashCommands: false })
    expect(seededUnescaped.kind).toBe("deliver")
    if (seededUnescaped.kind === "deliver") {
      expect(seededUnescaped.text).toContain("/src/core/discovery.ts")
      expect(seededUnescaped.text).not.toContain("\\/src/core/discovery.ts")
    }

    const seededAgy = planSeed({ stamp, prompt, priorCursor: [], escapeSlashCommands: true })
    expect(seededAgy.kind).toBe("deliver")
    if (seededAgy.kind === "deliver") {
      expect(seededAgy.text).toContain("\\/src/core/discovery.ts")
    }

    const deliveredUnescaped = planDelivery({ stamp, prompt, delivered: [], escapeSlashCommands: false })
    expect(deliveredUnescaped.kind).toBe("deliver")
    if (deliveredUnescaped.kind === "deliver") {
      expect(deliveredUnescaped.text).toContain("/src/core/discovery.ts")
      expect(deliveredUnescaped.text).not.toContain("\\/src/core/discovery.ts")
    }
  })
})
