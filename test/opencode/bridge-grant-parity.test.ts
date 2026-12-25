import { describe, expect, test } from "bun:test"
import { withAskingModeCoverage } from "../../src/core/permission-policy"
import { antigravityProfile } from "../../src/harness-antigravity"
import { claudeAcpProfile } from "../../src/harnesses/claude-acp"
import { devinProfile } from "../../src/harness-profile"
import { BRIDGE_FENCE } from "../../src/opencode/bridge/directive"
import {
  BRIDGE_FOREIGN_TOOL,
  admit,
  translateDelegate,
  type BridgeCatalog,
  type BridgeContinuationRead,
} from "../../src/opencode/bridge/request"
import {
  buildOpenCodeSubagentToolDefinition,
  createOpenCodeSubagentHandler,
} from "../../src/opencode/mcp-bridge/subagent-tool"
import type { NativeDelegationStore, OpenCodeSubagentCallInput } from "../../src/opencode/provider-types"
import {
  bridgeCatalogNow,
  bridgeSeedText,
  mintBridgeGrant,
  reconcileBridgeGrant,
} from "../../src/opencode/runtime/bridge-grants"
import { openRuntimeSessionMcpBridge } from "../../src/opencode/runtime/mcp-bridge-session"
import { ProviderRuntime } from "../../src/opencode/runtime/state"
import { authorizeBridgeContinuation } from "../../src/opencode/subagent-policy"
import { buildSyntheticTrustedQualification } from "../support/acp-v2-70-peers"

const memoryStorage = (): NativeDelegationStore => {
  const map = new Map<string, unknown>()
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const makeRuntime = (bridge: boolean | "same-provider" | "same-provider-auto") =>
  new ProviderRuntime({
    profile: antigravityProfile,
    cwd: "/tmp/repo",
    storage: memoryStorage(),
    spawnEngine: async () => {
      throw new Error("unused")
    },
    bridge,
  })

const fence = (body: Record<string, unknown>): string =>
  `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify(body)}\n\`\`\``

const makeCatalog = (overrides: Partial<BridgeCatalog> = {}): BridgeCatalog => ({
  profiles: [antigravityProfile, devinProfile],
  agents: [
    {
      id: "general",
      mode: "subagent",
      model: { providerID: "openai", id: "gpt-6.2-sol" },
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
      ],
    },
    {
      id: "explore",
      mode: "subagent",
      model: { providerID: "openai", id: "gpt-6.2-sol" },
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
    },
    {
      id: "build",
      mode: "primary",
      model: { providerID: "antigravity", id: "gemini-4-neon" },
    },
    {
      id: "compaction",
      mode: "subagent",
      hidden: true,
      model: { providerID: "openai", id: "gpt-6.2-sol" },
    },
    {
      id: "antigravity-delegate",
      mode: "subagent",
      model: { providerID: "antigravity", id: "gemini-4-neon" },
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
      ],
    },
    {
      id: "antigravity-edit-restricted",
      mode: "subagent",
      model: { providerID: "antigravity", id: "gemini-4-neon" },
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "ask" },
      ],
    },
    {
      id: "antigravity-shell-restricted",
      mode: "subagent",
      model: { providerID: "antigravity", id: "gemini-4-neon" },
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "ask" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
    },
    {
      id: "devin-delegate",
      mode: "subagent",
      model: { providerID: "devin", id: "swe-2-high" },
    },
  ],
  models: [
    { providerID: "antigravity", id: "gemini-4-neon", enabled: true },
    { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
    { providerID: "devin", id: "swe-2-high", enabled: true },
  ],
  tools: [{ name: BRIDGE_FOREIGN_TOOL, input: {} }],
  ...overrides,
})

describe("M4 R4.3: bridge-grants refresh, suppressInstructions & continuation parity (BUG-16, BUG-17)", () => {
  test("reconcileBridgeGrant refreshes allowedTargets across non-same-provider and same-provider transitions instead of freezing Turn-1 targets (BUG-16)", async () => {
    let bridgeMode: boolean | "same-provider" | "same-provider-auto" = "same-provider"
    const runtime = new ProviderRuntime({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage: memoryStorage(),
      spawnEngine: async () => {
        throw new Error("unused")
      },
      get bridge() {
        return bridgeMode
      },
      bridgeCatalog: async () => ({
        profiles: [antigravityProfile],
        agents: [{ id: "reviewer-2", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon" } }],
        models: [{ providerID: "antigravity", id: "gemini-4-neon", enabled: true }],
        tools: [{ name: BRIDGE_FOREIGN_TOOL, input: {} }],
      }),
    })

    const turn1Grant = await mintBridgeGrant(runtime, "ses_refresh_1", "antigravity/gemini-4-neon#xhigh")
    expect(turn1Grant).toBeDefined()
    expect(turn1Grant?.scope).toBe("same-provider")
    expect(turn1Grant?.allowedTargets).toEqual([
      "self",
      "antigravity",
      "agent:reviewer-2",
      "antigravity/gemini-4-neon",
    ])

    // Transition to bridge=true (non-same-provider) with newly added agents/models/profiles.
    bridgeMode = true
    const expandedCatalog = makeCatalog({
      agents: [
        ...(makeCatalog().agents ?? []),
        { id: "judge", mode: "subagent", model: { providerID: "anthropic", id: "claude-opus-4-6" } },
      ],
      models: [
        ...(makeCatalog().models ?? []),
        { providerID: "anthropic", id: "claude-opus-4-6", enabled: true },
      ],
    })
    const refreshedAll = reconcileBridgeGrant(runtime, turn1Grant!, expandedCatalog)
    expect(refreshedAll).toBeDefined()
    expect(refreshedAll?.scope).toBe("all")
    expect(refreshedAll?.allowedTargets).toContain("devin")
    expect(refreshedAll?.allowedTargets).toContain("agent:judge")
    expect(refreshedAll?.allowedTargets).toContain("agent:devin-delegate")
    expect(refreshedAll?.allowedTargets).toContain("anthropic/claude-opus-4-6")
    expect(refreshedAll?.allowedTargets).not.toContain("agent:reviewer-2")
    expect(refreshedAll?.allowedTargets).not.toContain("agent:build")
    expect(refreshedAll?.allowedTargets).not.toContain("agent:compaction")

    // Subsequent transition back to same-provider prunes cross-harness targets while keeping newly added native agents.
    bridgeMode = "same-provider"
    const refreshedSame = reconcileBridgeGrant(runtime, refreshedAll!, expandedCatalog)
    expect(refreshedSame?.scope).toBe("same-provider")
    expect(refreshedSame?.allowedTargets).toContain("agent:judge")
    expect(refreshedSame?.allowedTargets).toContain("openai/gpt-6.2-sol")
    expect(refreshedSame?.allowedTargets).not.toContain("devin")
    expect(refreshedSame?.allowedTargets).not.toContain("agent:devin-delegate")
    expect(refreshedSame?.allowedTargets).not.toContain("devin/swe-2-high")
  })

  test("bridgeSeedText suppresses Turn-1 text instructions when suppressInstructions=true while rotating dead nonce and keeping seeded=false (BUG-17)", () => {
    const runtime = makeRuntime(true)
    const initialGrant = {
      enabled: true as const,
      nonce: "stale-nonce-from-prior-process",
      allowedTargets: ["self", "antigravity", "agent:general"],
      scope: "all" as const,
      capabilities: ["delegate"] as const,
      seeded: false,
    }

    const suppressed = bridgeSeedText(
      runtime,
      initialGrant,
      "ses_mcp_suppressed",
      "Solve the task.",
      "antigravity/gemini-4-neon#xhigh",
      { suppressInstructions: true },
    )

    expect(suppressed.text).toBe("Solve the task.")
    expect(suppressed.text).not.toContain(BRIDGE_FENCE)
    expect(suppressed.text).not.toContain("Correlation nonce")
    expect(suppressed.bridge?.seeded).toBe(false)
    expect(suppressed.bridge?.nonce).not.toBe("stale-nonce-from-prior-process")
    expect(suppressed.bridge?.selection).toBe("antigravity/gemini-4-neon#xhigh")
    expect(runtime.bridgeNonceOwner.get(suppressed.bridge!.nonce)).toBe("ses_mcp_suppressed")

    // In-process MCP drop on Turn 2 emits S2 instructions while keeping the live rotated nonce.
    const inProcessFallback = bridgeSeedText(
      runtime,
      suppressed.bridge,
      "ses_mcp_suppressed",
      "Turn 2 without MCP in-process.",
      "antigravity/gemini-4-neon#xhigh",
    )
    expect(inProcessFallback.text).toContain("Turn 2 without MCP in-process.")
    expect(inProcessFallback.text).toContain(`\`\`\`${BRIDGE_FENCE}`)
    expect(inProcessFallback.text).toContain(`Correlation nonce (send verbatim): ${suppressed.bridge?.nonce}`)
    expect(inProcessFallback.bridge?.nonce).toBe(suppressed.bridge?.nonce)
    expect(inProcessFallback.bridge?.seeded).toBe(true)

    // After a restart where MCP is unavailable, dead nonce rotates and re-seeds text.
    runtime.bridgeNonceOwner.delete(suppressed.bridge!.nonce)
    const restartFallbackSeeded = bridgeSeedText(
      runtime,
      { ...suppressed.bridge!, seeded: false },
      "ses_mcp_suppressed",
      "Turn 2 without MCP after restart.",
      "antigravity/gemini-4-neon#xhigh",
    )
    expect(restartFallbackSeeded.text).toContain("Turn 2 without MCP after restart.")
    expect(restartFallbackSeeded.text).toContain(`\`\`\`${BRIDGE_FENCE}`)
    expect(restartFallbackSeeded.text).toContain(`Correlation nonce (send verbatim): ${restartFallbackSeeded.bridge?.nonce}`)
    expect(restartFallbackSeeded.bridge?.nonce).not.toBe(suppressed.bridge?.nonce)
    expect(restartFallbackSeeded.bridge?.seeded).toBe(true)
  })

  test("hivemind-bridge and opencode_subagent both permit model-less same-agent continuations and refuse primary/hidden agent targets (BUG-16)", async () => {
    const catalog = makeCatalog()
    const nonce = "N_PARITY_1"
    const index = {
      owner: (n: string) => (n === nonce ? "ses_parent_p" : undefined),
      consumed: () => false,
      consume: () => {},
    }
    const grantRecord = {
      enabled: true,
      nonce,
      scope: "same-provider" as const,
      allowedTargets: [
        "self",
        "antigravity",
        "agent:general",
        "agent:explore",
        "agent:build",
        "agent:compaction",
        "openai/gpt-6.2-sol",
      ],
      capabilities: ["delegate"] as const,
    }
    const modelLessGeneral: BridgeContinuationRead = {
      kind: "identified",
      identity: { agent: "general", parentID: "ses_parent_p" },
    }

    // 1. Model-less same-agent continuation with model override works on hivemind-bridge.
    const bridgeAdmission = admit({
      text: fence({
        capability: "delegate",
        nonce,
        target: { agent: "general", model: "openai/gpt-6.2-sol#xhigh" },
        sessionID: "ses_child_ml",
        prompt: "Continue check",
      }),
      surface: "assistant-current",
      id: "ses_parent_p",
      foreignSessionID: "agy_1",
      harness: "antigravity",
      record: grantRecord,
      index,
      catalog,
      now: 1_000,
      continuation: modelLessGeneral,
    })
    expect(bridgeAdmission.kind).toBe("admitted")

    // Matching call on opencode_subagent also succeeds.
    const mcpCalls: OpenCodeSubagentCallInput[] = []
    const mcpHandler = createOpenCodeSubagentHandler({
      parentSessionID: "ses_parent_p",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      resolveBridge: () => "same-provider",
      readContinuation: async () => modelLessGeneral,
      subagentPort: {
        listAgents: async () =>
          (catalog.agents ?? []).map((a) => ({
            id: a.id,
            ...(a.mode === undefined ? {} : { mode: a.mode }),
            ...(a.hidden === undefined ? {} : { hidden: a.hidden }),
            ...(a.model?.providerID === undefined ? {} : { providerID: a.model.providerID }),
          })),
        executeSubagent: async (input) => {
          mcpCalls.push(input)
          return { sessionID: input.sessionID ?? "ses_new", status: "running", output: "ok" }
        },
      },
    })
    const mcpRes = await mcpHandler(
      { agent: "general", model: "openai/gpt-6.2-sol#xhigh", sessionID: "ses_child_ml", prompt: "Continue check" },
      new AbortController().signal,
    )
    expect(mcpRes.isError).not.toBe(true)
    expect(mcpCalls).toHaveLength(1)

    // 2. Primary/hidden targets are refused under bridge="all" on both surfaces.
    const allRecord = { ...grantRecord, scope: "all" as const }
    for (const ineligible of ["build", "compaction"]) {
      const bridgeRefused = admit({
        text: fence({ capability: "delegate", nonce, target: { agent: ineligible }, prompt: "Nope" }),
        surface: "assistant-current",
        id: "ses_parent_p",
        foreignSessionID: "agy_1",
        harness: "antigravity",
        record: allRecord,
        index,
        catalog,
        now: 1_000,
      })
      expect(bridgeRefused).toEqual({ kind: "refused", reason: "target-outside-grant" })
    }
  })

  test("ADR-016C continuation role alignment: refuses broadening and uncovered narrowing, permits covered tightening", async () => {
    const catalog = makeCatalog()
    const nonce = "N_ADR016C"
    const index = {
      owner: (n: string) => (n === nonce ? "ses_parent_role" : undefined),
      consumed: () => false,
      consume: () => {},
    }
    const grant = {
      foreignSessionID: "agy_role_1",
      harness: "antigravity",
      allowedTargets: [
        "self",
        "antigravity",
        "agent:general",
        "agent:explore",
        "agent:antigravity-delegate",
        "agent:antigravity-edit-restricted",
        "agent:antigravity-shell-restricted",
      ],
      scope: "all" as const,
      capabilities: ["delegate"] as const,
      nonce,
    }

    const exploreChild: BridgeContinuationRead = {
      kind: "identified",
      identity: { agent: "explore", parentID: "ses_parent_role", model: { providerID: "openai", id: "gpt-6.2-sol" } },
    }
    const generalChild: BridgeContinuationRead = {
      kind: "identified",
      identity: { agent: "general", parentID: "ses_parent_role", model: { providerID: "openai", id: "gpt-6.2-sol" } },
    }
    const agyChild: BridgeContinuationRead = {
      kind: "identified",
      identity: {
        agent: "antigravity-delegate",
        parentID: "ses_parent_role",
        model: { providerID: "antigravity", id: "gemini-4-neon" },
      },
    }

    // 1. Broadening (explore -> general) refuses fail-closed on both hivemind-bridge and subagent-policy.
    const broadenedBridge = translateDelegate({
      grant,
      catalog,
      fields: {
        capability: "delegate",
        target: { kind: "agent", agent: "general" },
        sessionID: "ses_explore_1",
        prompt: "Edit files",
      },
      parentSessionID: "ses_parent_role",
      continuation: exploreChild,
    })
    expect(broadenedBridge.kind).toBe("refused")
    if (broadenedBridge.kind === "refused") {
      expect(broadenedBridge.reason).toBe("continuation-agent-mismatch")
      expect(broadenedBridge.detail).toContain("role-broadened")
    }

    const broadenedPolicy = authorizeBridgeContinuation({
      parentSessionID: "ses_parent_role",
      targetAgentID: "general",
      targetAgent: catalog.agents?.find((a) => a.id === "general"),
      continuation: exploreChild,
      agents: catalog.agents,
      bridgeMode: true,
    })
    expect(broadenedPolicy).toMatchObject({ allowed: false, reason: "continuation-agent-mismatch" })

    // 2. Covered tightening on OpenCode native agent (general -> explore) is permitted.
    const tightenedNative = admit({
      text: fence({
        capability: "delegate",
        nonce,
        target: { agent: "explore" },
        sessionID: "ses_general_1",
        prompt: "Read only",
      }),
      surface: "assistant-current",
      id: "ses_parent_role",
      foreignSessionID: "agy_role_1",
      harness: "antigravity",
      record: { enabled: true, ...grant },
      index,
      catalog,
      now: 1_000,
      continuation: generalChild,
    })
    expect(tightenedNative.kind).toBe("admitted")

    // 3. Covered vs uncovered tightening on foreign harness child (ADR-016C):
    // asking-mode covers `edit`, so antigravity-delegate -> antigravity-edit-restricted is permitted;
    // asking-mode does NOT cover `shell: deny`, so antigravity-delegate -> antigravity-shell-restricted refuses.
    const askingCoverage = withAskingModeCoverage({ channels: [] }, { harness: "antigravity", metadata: antigravityProfile.permissionMetadata, mode: "default" })
    const coveredForeign = translateDelegate({
      grant,
      catalog,
      fields: {
        capability: "delegate",
        target: { kind: "agent", agent: "antigravity-edit-restricted" },
        sessionID: "ses_agy_child_1",
        prompt: "Ask before editing",
      },
      parentSessionID: "ses_parent_role",
      continuation: agyChild,
      foreignCoverage: askingCoverage,
    })
    expect(coveredForeign.kind).toBe("call")

    const uncoveredForeign = translateDelegate({
      grant,
      catalog,
      fields: {
        capability: "delegate",
        target: { kind: "agent", agent: "antigravity-shell-restricted" },
        sessionID: "ses_agy_child_1",
        prompt: "Deny shell",
      },
      parentSessionID: "ses_parent_role",
      continuation: agyChild,
      foreignCoverage: askingCoverage,
    })
    expect(uncoveredForeign.kind).toBe("refused")
    if (uncoveredForeign.kind === "refused") {
      expect(uncoveredForeign.reason).toBe("continuation-agent-mismatch")
      expect(uncoveredForeign.detail).toContain("role-tightened-uncovered")
    }

    // 4. Absent foreignCoverage fails closed for foreign tightening (never fails open),
    //    while model override targetProvider determines native vs foreign enforcement.
    const absentCoverageForeign = translateDelegate({
      grant,
      catalog,
      fields: {
        capability: "delegate",
        target: { kind: "agent", agent: "antigravity-edit-restricted" },
        sessionID: "ses_agy_child_1",
        prompt: "No coverage supplied",
      },
      parentSessionID: "ses_parent_role",
      continuation: agyChild,
    })
    expect(absentCoverageForeign.kind).toBe("refused")
    if (absentCoverageForeign.kind === "refused") {
      expect(absentCoverageForeign.reason).toBe("continuation-agent-mismatch")
      expect(absentCoverageForeign.detail).toContain("role-tightened-uncovered")
    }

    // Overriding target model onto native openai/* shifts targetProvider to native even on foreign-configured role.
    const modelOverrideNativeCatalog = makeCatalog({
      models: [...(catalog.models ?? []), { providerID: "openai", id: "gpt-6.2-sol", enabled: true }],
    })
    const nativeOverrideTighten = translateDelegate({
      grant: {
        ...grant,
        allowedTargets: [...grant.allowedTargets, "agent:antigravity-edit-restricted/openai/gpt-6.2-sol"],
      },
      catalog: modelOverrideNativeCatalog,
      fields: {
        capability: "delegate",
        target: { kind: "agent", agent: "antigravity-edit-restricted", model: "openai/gpt-6.2-sol" },
        sessionID: "ses_agy_child_1",
        prompt: "Run tightened role on native provider",
      },
      parentSessionID: "ses_parent_role",
      continuation: agyChild,
    })
    expect(nativeOverrideTighten.kind).toBe("call")
  })

  test("opencode_subagent preserves agent.permissions through parseAgentInfo and enforces ADR-016C broadening and uncovered foreign narrowing end-to-end", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { createOpenCodeSubagentPort } = await import("../../src/delegation/subagent-port")
    const { hostStorage, pluginHostDouble } = await import("../support/plugin-host")

    const dir = mkdtempSync(join(tmpdir(), "m4-port-perms-"))
    try {
      const host = pluginHostDouble({ storage: hostStorage(), directory: dir })
      const executed: Array<Record<string, unknown>> = []
      const catalogAgents = makeCatalog().agents ?? []
      Reflect.set(host.context.agent, "list", async () => ({
        data: catalogAgents.map((a) => ({
          id: a.id,
          ...(a.mode === undefined ? {} : { mode: a.mode }),
          ...(a.hidden === undefined ? {} : { hidden: a.hidden }),
          ...(a.model === undefined ? {} : { model: a.model }),
          ...(a.permissions === undefined ? {} : { permissions: a.permissions }),
        })),
      }))
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        location: { directory: dir },
      }))
      Reflect.set(host.context.tool, "list", async () => [
        {
          id: "subagent",
          execute: async (input: Record<string, unknown>) => {
            executed.push(input)
            return { output: { status: "running", sessionID: "ses_ok_child", output: "running" } }
          },
        },
      ])

      const port = createOpenCodeSubagentPort(host.context)
      const listed = await port.listAgents("ses_parent_p2")
      const exploreInfo = listed.find((a) => a.id === "explore")
      expect(exploreInfo?.permissions).toEqual([
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
      ])

      const continuations = new Map<string, BridgeContinuationRead>([
        [
          "ses_explore_c",
          {
            kind: "identified",
            identity: { agent: "explore", parentID: "ses_parent_p2", model: { providerID: "openai", id: "gpt-6.2-sol" } },
          },
        ],
        [
          "ses_agy_c",
          {
            kind: "identified",
            identity: { agent: "antigravity-delegate", parentID: "ses_parent_p2", model: { providerID: "antigravity", id: "gemini-4-neon" } },
          },
        ],
      ])

      const handlerNoCoverage = createOpenCodeSubagentHandler({
        parentSessionID: "ses_parent_p2",
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => true,
        readContinuation: async (sessionID) => continuations.get(sessionID) ?? { kind: "unreadable", reason: "missing" },
        subagentPort: port,
      })

      // Broadening (explore -> general) must fail closed on live opencode_subagent.
      const broadened = await handlerNoCoverage(
        { agent: "general", sessionID: "ses_explore_c", prompt: "Broaden role" },
        new AbortController().signal,
      )
      expect(broadened.isError).toBe(true)
      expect(broadened.content[0]?.text).toContain("role-broadened")

      // Foreign narrowing without coverage must fail closed.
      const uncovered = await handlerNoCoverage(
        { agent: "antigravity-edit-restricted", sessionID: "ses_agy_c", prompt: "Edit restricted" },
        new AbortController().signal,
      )
      expect(uncovered.isError).toBe(true)
      expect(uncovered.content[0]?.text).toContain("role-tightened-uncovered")
      expect(executed).toHaveLength(0)

      // With asking-mode coverage wired, covered foreign narrowing succeeds, while uncovered shell restriction still refuses.
      const askingCoverage = withAskingModeCoverage({ channels: [] }, { harness: "antigravity", metadata: antigravityProfile.permissionMetadata, mode: "default" })
      const handlerWithCoverage = createOpenCodeSubagentHandler({
        parentSessionID: "ses_parent_p2",
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => true,
        readContinuation: async (sessionID) => continuations.get(sessionID) ?? { kind: "unreadable", reason: "missing" },
        subagentPort: port,
        foreignCoverage: askingCoverage,
      })
      const covered = await handlerWithCoverage(
        { agent: "antigravity-edit-restricted", sessionID: "ses_agy_c", prompt: "Covered edit" },
        new AbortController().signal,
      )
      expect(covered.isError).not.toBe(true)
      expect(executed).toHaveLength(1)

      const stillUncovered = await handlerWithCoverage(
        { agent: "antigravity-shell-restricted", sessionID: "ses_agy_c", prompt: "Uncovered shell" },
        new AbortController().signal,
      )
      expect(stillUncovered.isError).toBe(true)
      expect(stillUncovered.content[0]?.text).toContain("role-tightened-uncovered")
      expect(executed).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("bridgeSeedText revokes grant cleanly using cached bridgeCatalogNow catalog when bridge disables or same-provider-auto loses custom agents", async () => {
    const baseAgents = makeCatalog().agents ?? []
    const customOnlyCatalog = makeCatalog()
    let currentAgents = [...baseAgents]
    const runtime = new ProviderRuntime({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage: memoryStorage(),
      spawnEngine: async () => {
        throw new Error("unused")
      },
      bridge: "same-provider-auto",
      bridgeCatalog: async () => ({
        profiles: customOnlyCatalog.profiles,
        agents: currentAgents,
        tools: [],
      }),
    })

    const observed = await bridgeCatalogNow(runtime, "ses_revoke_cache")
    expect(observed.agents?.some((a) => a.id === "antigravity-delegate")).toBe(true)
    const minted = await mintBridgeGrant(runtime, "ses_revoke_cache", "antigravity/gemini-4-neon")
    expect(minted?.enabled).toBe(true)

    // Bridge-eligible custom agents disappear before Turn 2 (only primary, hidden, internal, and foreign-harness agents remain);
    // bridgeCatalogNow caches the update, and bridgeSeedText revokes cleanly.
    currentAgents = baseAgents.filter(
      (a) => a.mode === "primary" || a.hidden === true || a.id === "antigravity-delegate" || a.id === "devin-delegate",
    )
    await bridgeCatalogNow(runtime, "ses_revoke_cache")
    const seededAfterDrop = bridgeSeedText(
      runtime,
      minted,
      "ses_revoke_cache",
      "Follow up without custom agents.",
      "antigravity/gemini-4-neon",
    )
    expect(seededAfterDrop.bridge).toBeUndefined()
    expect(seededAfterDrop.text).toBe("Follow up without custom agents.")
    expect(runtime.bridgeNonceOwner.has(minted!.nonce)).toBe(false)
  })

  test("Lane A3 fail-closed subagent tool definition, cross-harness model/coverage rejection, and session permission enforcement", async () => {
    const catalog = makeCatalog()

    // 1. buildOpenCodeSubagentToolDefinition omits tool when disabled or same-provider-auto lacks custom bridge-eligible agents
    expect(
      buildOpenCodeSubagentToolDefinition(catalog.agents ?? [], {
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => false,
      }),
    ).toBeUndefined()

    expect(
      buildOpenCodeSubagentToolDefinition(
        (catalog.agents ?? []).filter(
          (a) => a.mode === "primary" || a.hidden === true || a.id === "antigravity-delegate" || a.id === "devin-delegate",
        ),
        {
          harnessProviderID: "antigravity",
          internalAgent: "antigravity-delegate",
          resolveBridge: () => "same-provider-auto",
        },
      ),
    ).toBeUndefined()

    // 2. createOpenCodeSubagentHandler refuses when isEnabled returns false and blocks cross-harness foreignCoverage reuse
    const handlerDisabled = createOpenCodeSubagentHandler({
      parentSessionID: "ses_parent",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      resolveBridge: () => true,
      isEnabled: () => false,
      readContinuation: async () => ({ kind: "unreadable", reason: "missing" }),
      subagentPort: { listAgents: async () => [], executeSubagent: async () => ({ status: "completed", output: "" }) },
    })
    const disabledResp = await handlerDisabled({ agent: "general", prompt: "Should refuse" }, new AbortController().signal)
    expect(disabledResp.isError).toBe(true)
    expect(disabledResp.content[0]?.text).toContain("disabled")

    const askingCoverage = withAskingModeCoverage({ channels: [] }, { harness: "antigravity", metadata: antigravityProfile.permissionMetadata, mode: "default" })
    const handlerCrossHarness = createOpenCodeSubagentHandler({
      parentSessionID: "ses_parent",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      resolveBridge: () => true,
      foreignCoverage: askingCoverage,
      readContinuation: async () => ({
        kind: "identified",
        identity: {
          agent: "devin-delegate",
          parentID: "ses_parent",
          model: { providerID: "devin", id: "swe-2-high" },
        },
      }),
      subagentPort: {
        listAgents: async () => [
          ...(catalog.agents ?? []).map((a) =>
            a.id === "devin-delegate" ? { ...a, permissions: [{ action: "*", resource: "*", effect: "allow" as const }] } : a,
          ),
          {
            id: "devin-edit-restricted",
            mode: "subagent",
            providerID: "devin",
            modelID: "swe-2-high",
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "edit", resource: "*", effect: "ask" },
            ],
          },
        ],
        executeSubagent: async () => ({ status: "completed", output: "should not run" }),
      },
    })
    const crossCoverageResp = await handlerCrossHarness(
      { agent: "devin-edit-restricted", sessionID: "ses_devin_child", prompt: "Tighten across harness" },
      new AbortController().signal,
    )
    expect(crossCoverageResp.isError).toBe(true)
    expect(crossCoverageResp.content[0]?.text).toContain("role-tightened-uncovered")

    // 3. translateDelegate rejects empty/malformed models, cross-harness targets, and hidden/primary general
    const grant = {
      enabled: true as const,
      nonce: "nonce-req-checks",
      foreignSessionID: "agy_1",
      harness: "antigravity",
      allowedTargets: ["self", "antigravity", "devin", "agent:general", "openai/gpt-6.2-sol"],
      scope: "all" as const,
      capabilities: ["delegate"] as const,
      seeded: true,
    }
    const emptyModel = translateDelegate({
      grant,
      catalog,
      fields: {
        capability: "delegate",
        target: { kind: "harness", harness: "devin", model: "devin/" },
        prompt: "bad model",
      },
    })
    expect(emptyModel.kind).toBe("refused")

    const crossModel = translateDelegate({
      grant,
      catalog,
      fields: {
        capability: "delegate",
        target: { kind: "harness", harness: "antigravity", model: "devin/swe-2-high" },
        prompt: "mismatch",
      },
    })
    expect(crossModel).toMatchObject({ kind: "refused", reason: "target-outside-grant" })

    const primaryGeneralCatalog: BridgeCatalog = {
      ...catalog,
      agents: [{ id: "general", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] }],
    }
    const primaryGeneral = translateDelegate({
      grant,
      catalog: primaryGeneralCatalog,
      fields: {
        capability: "delegate",
        target: { kind: "model", model: "openai/gpt-6.2-sol" },
        prompt: "run",
      },
    })
    expect(primaryGeneral.kind).toBe("refused")

    // 4. authorizeBridgeContinuation enforces childSessionPermissions and requireRolePermissions fail-closed
    const generalAgent = catalog.agents?.find((a) => a.id === "general")
    const exploreAgent = catalog.agents?.find((a) => a.id === "explore")
    const buildAgent = catalog.agents?.find((a) => a.id === "build")
    const deniedBySession = authorizeBridgeContinuation({
      parentSessionID: "ses_p",
      targetAgentID: "general",
      ...(generalAgent === undefined ? {} : { targetAgent: generalAgent }),
      continuation: {
        kind: "identified",
        identity: {
          agent: "general",
          parentID: "ses_p",
          model: { providerID: "openai", id: "gpt-6.2-sol" },
        },
      },
      childSessionPermissions: [{ action: "edit", resource: "*", effect: "deny" }],
      agents: catalog.agents ?? [],
      activeHarnessProviderID: "antigravity",
      activeInternalAgent: "antigravity-delegate",
      bridgeMode: true,
      requireRolePermissions: true,
    })
    expect(deniedBySession).toMatchObject({ allowed: false, reason: "continuation-agent-mismatch" })
    if (!deniedBySession.allowed) {
      expect(deniedBySession.detail).toContain("role-broadened")
    }

    const missingPermissions = authorizeBridgeContinuation({
      parentSessionID: "ses_p",
      targetAgentID: "explore",
      ...(exploreAgent === undefined ? {} : { targetAgent: exploreAgent }),
      continuation: {
        kind: "identified",
        identity: {
          agent: "build",
          parentID: "ses_p",
          model: { providerID: "antigravity", id: "gemini-4-neon" },
        },
      },
      agents: [
        ...(buildAgent === undefined ? [] : [buildAgent]),
        ...(exploreAgent === undefined ? [] : [exploreAgent]),
      ],
      activeHarnessProviderID: "antigravity",
      activeInternalAgent: "antigravity-delegate",
      bridgeMode: true,
      requireRolePermissions: true,
    })
    expect(missingPermissions).toMatchObject({ allowed: false, reason: "continuation-agent-mismatch" })
  })

  test("B3 dynamic resolveBridgeForeignCoverage reflects post-session/new foreignSessionID enforcedScopes, live mode, and asking-mode/hivemind-bridge channels on every continuation check", async () => {
    const dir = "/tmp/repo-b3-live-cov"
    const parentSessionID = "ses_b3_parent"
    const foreignSessionID = "fs_b3_post_new"
    const accountId = "acct_b3"
    const binIdentity = { path: "/fake/claude-acp-b3", realpath: "/fake/claude-acp-b3", sha256: "b".repeat(64), dependencies: [] as const }
    const binStamp = { path: binIdentity.path, version: "1.0.0", identity: binIdentity }
    const tightenedRules = [
      { action: "*", resource: "*", effect: "allow" as const },
      { action: "read", resource: "*", effect: "deny" as const },
    ]
    const trusted = buildSyntheticTrustedQualification({
      harnessId: "claude-acp",
      dialectId: claudeAcpProfile.dialect.id,
      version: "1.0.0",
      executableSha256: binIdentity.sha256,
      resolvedBin: binIdentity.realpath,
      argv: [binIdentity.realpath],
      cwd: dir,
      accountScope: accountId,
      effectiveMode: "default",
      rules: tightenedRules,
      independentChannels: ["hivemind-bridge", "asking-mode"],
      actions: [["read", "deny"]],
    })

    let executed = 0
    const runtime = new ProviderRuntime({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: memoryStorage(),
      bridge: true,
      sessionParentage: async () => ({ kind: "root" }),
      permissionBridge: { ask: async (input) => ({ kind: "asked", id: input.id }) },
      qualificationVerifier: trusted.verifier,
      qualificationEnv: { ...trusted.qualificationEnv, accountScope: (acct) => acct ?? "default" },
      spawnEngine: async () => { throw new Error("unused") },
      bridgeContinuation: async () => ({
        kind: "identified",
        identity: {
          parentID: parentSessionID,
          agent: "claude-acp-delegate",
          model: { providerID: "claude-acp", id: "claude-opus-4-6" },
        },
      }),
      subagentPort: {
        listAgents: async () => [
          {
            id: "claude-acp-delegate",
            mode: "subagent",
            providerID: "claude-acp",
            modelID: "claude-opus-4-6",
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          },
          {
            id: "claude-edit-ask",
            mode: "subagent",
            providerID: "claude-acp",
            modelID: "claude-opus-4-6",
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "edit", resource: "*", effect: "ask" },
            ],
          },
          {
            id: "claude-subagent-ask",
            mode: "subagent",
            providerID: "claude-acp",
            modelID: "claude-opus-4-6",
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "subagent", resource: "*", effect: "ask" },
            ],
          },
          {
            id: "claude-read-deny",
            mode: "subagent",
            providerID: "claude-acp",
            modelID: "claude-opus-4-6",
            permissions: tightenedRules,
          },
        ],
        executeSubagent: async () => {
          executed += 1
          return { sessionID: "ses_b3_child", status: "running", output: "ok" }
        },
      },
    })

    const fakeSession = {
      provenance: binStamp,
      capabilities: {
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        launchedArgv: [binIdentity.realpath],
        initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
      },
    }

    // Open MCP bridge BEFORE session/new under auto-approving mode "auto" (foreignToChild, enforcedScopes, and sessionCatalogs are all empty!).
    const opened = await openRuntimeSessionMcpBridge(runtime, fakeSession, {
      bridgeKey: parentSessionID,
      parentSessionID,
      accountId,
      permissionSelection: { kind: "delegated", mode: "auto", modeCandidates: ["auto"], regime: "delegated" },
    })
    expect(opened.bridge).toBeDefined()

    const callBridge = async (agent: string, id: number): Promise<{ readonly isError?: boolean; readonly text: string }> => {
      const resp = await fetch(opened.bridge!.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opened.bridge!.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "opencode_subagent",
            arguments: { agent, prompt: "continue", sessionID: "ses_b3_child" },
          },
        }),
      })
      const json: unknown = await resp.json()
      const res = typeof json === "object" && json !== null ? Reflect.get(json, "result") : undefined
      const isError = typeof res === "object" && res !== null && Reflect.get(res, "isError") === true
      const content = typeof res === "object" && res !== null ? Reflect.get(res, "content") : undefined
      const first = Array.isArray(content) ? content[0] : undefined
      const text = typeof first === "object" && first !== null && typeof Reflect.get(first, "text") === "string"
        ? String(Reflect.get(first, "text"))
        : ""
      return { isError, text }
    }

    try {
      // Pre-session/new (mode = auto, no enforcedScopes): edit:ask and read:deny MUST refuse fail-closed.
      const preEdit = await callBridge("claude-edit-ask", 1)
      expect(preEdit.isError).toBe(true)
      expect(preEdit.text).toContain("role-tightened-uncovered")

      const preRead = await callBridge("claude-read-deny", 2)
      expect(preRead.isError).toBe(true)
      expect(preRead.text).toContain("role-tightened-uncovered")

      // Subagent ask IS covered dynamically by hivemind-bridge channel while bridge is active.
      const subagentAsk = await callBridge("claude-subagent-ask", 3)
      expect(subagentAsk.isError).toBe(false)
      expect(executed).toBe(1)

      // Simulate post-session/new binding, live mode "default" (asking posture), and foreignSessionID-keyed enforcedScopes (NOT parentSessionID!).
      runtime.foreignToChild.setFor(accountId, foreignSessionID, parentSessionID)
      runtime.sessionCatalogs.setFor(accountId, foreignSessionID, {
        mode: { source: "modes", currentModeId: "default", availableModeIds: ["default", "auto", "plan"] },
        rawConfigOptions: [],
        otherOptions: new Map(),
      })
      runtime.enforcedScopes.setFor(accountId, foreignSessionID, tightenedRules)

      // Without reopening the bridge, live mode "default" activates asking-mode coverage (allowing edit:ask)
      // AND foreignSessionID-keyed enforcedScopes + live mode + independentChannels match trusted client-fs qualification (allowing read:deny)!
      const postEdit = await callBridge("claude-edit-ask", 4)
      expect(postEdit.isError).toBe(false)
      expect(executed).toBe(2)

      const postRead = await callBridge("claude-read-deny", 5)
      expect(postRead.isError).toBe(false)
      expect(executed).toBe(3)

      // Subsequent mutation of enforcedScopes back to unqualified rules and mode back to "auto" are immediately reflected (never frozen!).
      runtime.enforcedScopes.setFor(accountId, foreignSessionID, [{ action: "*", resource: "*", effect: "allow" }])
      const postUnqualifiedRead = await callBridge("claude-read-deny", 6)
      expect(postUnqualifiedRead.isError).toBe(true)
      expect(postUnqualifiedRead.text).toContain("role-tightened-uncovered")

      runtime.sessionCatalogs.setFor(accountId, foreignSessionID, {
        mode: { source: "modes", currentModeId: "auto", availableModeIds: ["default", "auto", "plan"] },
        rawConfigOptions: [],
        otherOptions: new Map(),
      })
      const postAutoEdit = await callBridge("claude-edit-ask", 7)
      expect(postAutoEdit.isError).toBe(true)
      expect(postAutoEdit.text).toContain("role-tightened-uncovered")
      expect(executed).toBe(3)
    } finally {
      await opened.bridge!.close()
    }
  })
})
