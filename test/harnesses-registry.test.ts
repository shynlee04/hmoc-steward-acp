import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpError, devinDialect } from "../src/acp"
import { realPathOf, resolveCrossOsEnv, resolveManagedArtifactDir, resolveOsDirs } from "../src/cross-os-platform"
import { createProductionUpdatePort } from "../src/delegation/provider-rpc"
import type { HarnessEngine } from "../src/engine-port"
import {
  canonicalHarnessOptionId,
  claudeAcpProfile,
  cursorProfile,
  defaultRuntimeVariantFor,
  deriveAskingPosture,
  githubCopilotProfile,
  isProprietaryClosedCli,
  supportsOpenSourceUpdate,
} from "../src/harness-profile"
import {
  CANONICAL_HARNESS_ADAPTERS,
  RUNTIME_PROFILES,
  SESSION_OPENERS,
  canonicalSessionOpenerFor,
} from "../src/harnesses/registry"
import { claudeAcpAdapter } from "../src/harnesses/claude-acp"
import { cursorAdapter } from "../src/harnesses/cursor"
import { githubCopilotAdapter } from "../src/harnesses/github-copilot"
import { resolveLaunch } from "../src/launch-resolution"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { PLUGIN_ID } from "../src/process-ownership"
import {
  parseSetupOptions,
  resolveOptionsRuntimeVariant,
} from "../src/project-options"
import { claudeAcpDialect, copilotDialect, cursorDialect } from "../src/wire-dialect"
import { hostStorage } from "./support/plugin-host"

const tempDirs: string[] = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const makeFakeEngine = (listedCalls: Array<string | undefined>): HarnessEngine => ({
  alive: true,
  newSession: async () => ({ sessionId: "s_1" }),
  loadSession: async () => ({}),
  listSessions: async (cwd?: string) => {
    listedCalls.push(cwd)
    return { sessions: [] }
  },
  prompt: async () => ({ text: "ok", thoughts: "", stopReason: "end_turn" }),
  cancel: async () => {},
  setMode: async () => ({}),
  setConfigOption: async () => ({}),
  close: async () => {},
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("R5 ACP registry adapters, profiles, dialects, and security invariants", () => {
  test("RUNTIME_PROFILES and CANONICAL_HARNESS_ADAPTERS expose all 5 active harnesses and exclude freebuff", () => {
    expect(RUNTIME_PROFILES.map((p) => p.id).sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot",
    ])
    expect(CANONICAL_HARNESS_ADAPTERS.map((a) => a.id).sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot",
    ])
    for (const profile of RUNTIME_PROFILES) {
      expect(SESSION_OPENERS[profile.id]).toBeFunction()
      expect(canonicalSessionOpenerFor(profile.id, () => {
        throw new Error("unused")
      })).toBeFunction()
    }
    expect(RUNTIME_PROFILES.some((p) => p.id.includes("freebuff"))).toBe(false)
    expect(CANONICAL_HARNESS_ADAPTERS.some((a) => a.id.includes("freebuff"))).toBe(false)
    expect(SESSION_OPENERS["freebuff"]).toBeUndefined()
  })

  test("claude-acp: pinned manifest, harnesses.claude & CLAUDE_CODE_ACP migration, Agent/Task correlation, cwd list scope, and compaction_update", async () => {
    const profile = RUNTIME_PROFILES.find((p) => p.id === "claude-acp")!
    expect(profile).toBe(claudeAcpProfile)
    expect(claudeAcpAdapter.id).toBe("claude-acp")
    expect(profile.launch.acpVersion).toBe("0.115.1")
    expect(profile.launch.argv("npx")).toEqual(["npx", "-y", "@agentclientprotocol/claude-agent-acp@0.115.1"])
    expect(profile.launch.argv("bunx")).toEqual(["bunx", "@agentclientprotocol/claude-agent-acp@0.115.1"])
    expect(profile.copy.install).toContain("@agentclientprotocol/claude-agent-acp@0.115.1")

    // Legacy harnesses.claude option migrates to harnesses["claude-acp"] with deprecation warning,
    // and canonical harnesses["claude-acp"] wins regardless of object key order.
    const parsed = parseSetupOptions({
      harnesses: {
        claude: { bin: "/custom/claude-acp", bridge: "same-provider" },
      },
    })
    expect(parsed.harnesses?.["claude-acp"]).toEqual({
      bin: "/custom/claude-acp",
      bridge: "same-provider",
    })
    expect(parsed.warnings.some((w) => w.includes("harnesses.claude is deprecated"))).toBe(true)

    const claudeFirst = parseSetupOptions({
      harnesses: {
        claude: { bin: "/same/claude", bridge: false },
        "claude-acp": { bin: "/same/claude", bridge: "same-provider" },
      },
    })
    expect(claudeFirst.harnesses?.["claude-acp"]).toEqual({
      bin: "/same/claude",
      bridge: "same-provider",
    })
    const canonicalFirst = parseSetupOptions({
      harnesses: {
        "claude-acp": { bin: "/same/claude", bridge: "same-provider" },
        claude: { bin: "/same/claude", bridge: false },
      },
    })
    expect(canonicalFirst.harnesses?.["claude-acp"]).toEqual({
      bin: "/same/claude",
      bridge: "same-provider",
    })

    expect(() =>
      parseSetupOptions({
        harnesses: {
          claude: { bin: "/a/claude" },
          "claude-acp": { bin: "/b/claude" },
        },
      }),
    ).toThrow(/conflicts with harnesses\["claude-acp"\]\.bin/)

    // Legacy CLAUDE_CODE_ACP env alias resolves when CLAUDE_ACP_BIN is unset.
    const dir = makeTempDir("claude-alias-")
    const claudeBin = join(dir, "claude-agent-acp")
    writeFileSync(claudeBin, "#!/bin/sh\nexit 0\n")
    chmodSync(claudeBin, 0o755)
    expect(profile.launch.envOverrideAliases).toContain("CLAUDE_CODE_ACP")
    const launchRes = resolveLaunch(profile.launch, {}, dir, {
      PATH: "",
      CLAUDE_CODE_ACP: claudeBin,
    })
    expect(launchRes.outcome.kind).toBe("resolved")
    if (launchRes.outcome.kind === "resolved") {
      expect(launchRes.outcome.acpBinarySource).toBe("env")
      expect(launchRes.outcome.executable).toBe(realPathOf(claudeBin))
    }

    // Agent / Task subagent operand & provisional correlation + compaction_update handling.
    expect(claudeAcpDialect.toolRole?.("Agent")).toBe("subagent")
    expect(claudeAcpDialect.toolRole?.("Task")).toBe("subagent")
    expect(claudeAcpDialect.subagentCardOperands?.("Agent")).toBe("full")
    expect(claudeAcpDialect.subagentCardOperands?.("Task")).toBe("full")
    const agentFacts = claudeAcpDialect.parseToolCall?.({
      name: "Agent",
      rawInput: {
        subagent_type: "researcher",
        description: "Inspect protocol bindings",
        prompt: "Read src/protocol",
        run_in_background: true,
      },
    })
    expect(agentFacts?.ok).toBe(true)
    if (agentFacts?.ok) {
      expect(agentFacts.facts.options?.subagentType).toBe("researcher")
      expect(agentFacts.facts.options?.background).toBe(true)
    }

    const subagentStartMeta = claudeAcpDialect.updateMeta?.({
      sessionUpdate: "subagent_update",
      status: "running",
      subagentId: "sub_claude_1",
      title: "Researcher",
      prompt: "Trace callers",
      subagentType: "researcher",
    })
    expect(subagentStartMeta?.subagentStarted).toMatchObject({
      agentId: "sub_claude_1",
      title: "Researcher",
      task: "Trace callers",
      profile: "researcher",
    })
    const compactionMeta = claudeAcpDialect.updateMeta?.({
      sessionUpdate: "compaction_update",
      _meta: { cwd: dir },
    })
    expect(compactionMeta?.cwd).toBe(dir)

    // cwd-scoped session/list boundary refuses unscoped listSessions().
    const listed: Array<string | undefined> = []
    const scopedEngine = profile.engineBoundary!(makeFakeEngine(listed), dir)
    await expect(scopedEngine.listSessions()).resolves.toEqual({ sessions: [] })
    expect(listed).toEqual([dir])

    const unscopedEngine = profile.engineBoundary!(makeFakeEngine([]))
    await expect(unscopedEngine.listSessions()).rejects.toThrow(/no active workspace cwd/i)
  })

  test("cursor: CS-SEC-03 download refusal, verified local stamp, delegatedMode agent, askingMode agent, dynamic thinkingFacet, and cwd list scope", async () => {
    const profile = RUNTIME_PROFILES.find((p) => p.id === "cursor")!
    expect(profile).toBe(cursorProfile)
    expect(cursorAdapter.id).toBe("cursor")
    expect(cursorAdapter.displayName).toBe("Cursor / Grok Build")
    expect(profile.launch.acpVersion).toBe("2026.12.04")

    // Unpinned update artifacts refuse fail-closed with CS-SEC-03.
    const updateRoot = makeTempDir("cursor-sec-")
    const updateOsEnv = resolveCrossOsEnv({ env: { XDG_DATA_HOME: updateRoot, HOME: updateRoot } })
    const installDir = resolveManagedArtifactDir(resolveOsDirs(updateOsEnv).data, PLUGIN_ID, "cursor", "managed-update", updateOsEnv.platform)
    mkdirSync(installDir, { recursive: true })
    writeFileSync(join(installDir, "cursor-agent"), "#!/bin/sh\necho 2026.12.04\n")
    chmodSync(join(installDir, "cursor-agent"), 0o755)
    writeFileSync(
      join(installDir, "manifest.json"),
      JSON.stringify({ version: "2026.12.04", entryRelPath: "cursor-agent", sha256: "0".repeat(64) }),
    )
    const settingsStore = createProviderSettingsStore({ storage: hostStorage(), osEnv: updateOsEnv })
    const updatePort = createProductionUpdatePort({ acpBinary: {}, profiles: [profile], settingsStore, osEnv: updateOsEnv })
    await expect(
      updatePort.applyUpdate!({ harnessId: "cursor", fromSource: false, installDir }),
    ).rejects.toThrow(/CS-SEC-03/)

    expect(profile.dialect).toBe(cursorDialect)
    expect(profile.delegatedMode).toBe("agent")
    expect(profile.askingMode).toBeUndefined()
    expect(profile.thinkingFacet).toBeUndefined()
    const postureFor = (edit: "allow" | "ask" | "deny") =>
      deriveAskingPosture({ edit, askClasses: edit === "ask" ? ["edit"] : [], permissionMediationAvailable: true, profile })
    expect(postureFor("allow")).toMatchObject({ kind: "mode", mode: "agent", regime: "delegated" })
    expect(postureFor("deny")).toMatchObject({ kind: "mode", mode: "agent", regime: "delegated" })
    expect(postureFor("ask")).toMatchObject({ kind: "mode", mode: "agent", regime: "asking" })

    // Verified local binary resolves with sha256 artifact identity stamp.
    const dir = makeTempDir("cursor-bin-")
    const cursorBin = join(dir, "cursor-agent")
    writeFileSync(cursorBin, "#!/bin/sh\necho cursor\n")
    chmodSync(cursorBin, 0o755)
    const launchRes = resolveLaunch(profile.launch, {}, dir, {
      PATH: "",
      CURSOR_AGENT_BIN: cursorBin,
    })
    expect(launchRes.outcome.kind).toBe("resolved")
    if (launchRes.outcome.kind === "resolved") {
      expect(launchRes.outcome.acpBinarySource).toBe("env")
      expect(launchRes.outcome.identity?.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(profile.launch.argv(launchRes.outcome.executable)).toEqual([realPathOf(cursorBin), "acp"])
    }

    const unscopedEngine = profile.engineBoundary!(makeFakeEngine([]))
    await expect(unscopedEngine.listSessions()).rejects.toThrow(/cursor engine has no active workspace cwd/i)
    const listed: Array<string | undefined> = []
    await profile.engineBoundary!(makeFakeEngine(listed), dir).listSessions()
    expect(listed).toEqual([dir])
  })

  test("github-copilot: cli vs language-server variants, pinned npm versions, symlinked npx/bunx, sessionEvent decoding, and lost-session classification", () => {
    const profile = RUNTIME_PROFILES.find((p) => p.id === "github-copilot")!
    expect(profile).toBe(githubCopilotProfile)
    expect(githubCopilotAdapter.id).toBe("github-copilot")
    expect(profile.launch.acpVersion).toBe("1.0.122")
    expect(profile.copy.install).toContain("@github/copilot@1.0.122")
    expect(profile.launch.argv("npx")).toEqual(["npx", "-y", "@github/copilot@1.0.122", "--acp"])
    expect(profile.launch.variantCommand?.("cli")).toBe("copilot")
    expect(profile.launch.variantCommand?.("language-server")).toBe("copilot-language-server")
    expect(profile.launch.variantArgv?.("npx", "cli")).toEqual([
      "npx",
      "-y",
      "@github/copilot@1.0.122",
      "--acp",
    ])
    expect(profile.launch.variantArgv?.("npx", "language-server")).toEqual([
      "npx",
      "-y",
      "@github/copilot-language-server@1.578.0",
      "--acp",
    ])
    // Symlinked npx/bunx canonicalization matrix is covered in test/launch-resolution.test.ts.

    const parsedVariant = parseSetupOptions({
      harnesses: { "github-copilot": { runtimeVariant: "language-server" } },
    })
    expect(resolveOptionsRuntimeVariant(parsedVariant, "github-copilot")).toBe("language-server")

    // github.com/copilot/sessionEvent notification decoding.
    const notif = copilotDialect.notification?.("github.com/copilot/sessionEvent", {
      type: "subagent.started",
      sessionId: "copilot-ses-1",
      data: {
        agentId: "ag_cp_1",
        agentDisplayName: "Copilot Researcher",
        parentAgentId: "tc_root_1",
        toolCallId: "tc_cp_1",
        toolName: "task",
      },
    })
    expect(notif).toEqual({
      type: "copilotEvent",
      event: {
        eventType: "subagent.started",
        sessionId: "copilot-ses-1",
        agentId: "ag_cp_1",
        agentName: "Copilot Researcher",
        parentAgentId: "tc_root_1",
        toolCallId: "tc_cp_1",
        toolName: "task",
      },
    })

    const compactionMeta = copilotDialect.updateMeta?.({
      sessionUpdate: "compaction_update",
      _meta: {
        "github.com/copilot": {
          eventType: "session.compaction_complete",
          inputTokens: 320,
          outputTokens: 64,
        },
      },
    })
    expect(compactionMeta?.compactionCompleted).toBe(true)
    expect(compactionMeta?.inputTokens).toBe(320)
    expect(compactionMeta?.outputTokens).toBe(64)

    // Lost-session error classification.
    for (const msg of [
      "Session not found: abc",
      "session lock unavailable",
      "Unknown session id",
      "Session does not exist",
    ]) {
      const err = new AcpError(-32002, msg, undefined, "session/load", copilotDialect)
      expect(err.loadFailure).toBe("not-found")
      expect(err.retryable).toBe(false)
    }
    expect(devinDialect.id).toBe("devin")
  })

  test("supply-chain domain helpers and pinned v0.115.1 archives live in harness-profile", () => {
    expect(canonicalHarnessOptionId("claude")).toBe("claude-acp")
    expect(canonicalHarnessOptionId("devin")).toBe("devin")
    expect(isProprietaryClosedCli("devin")).toBe(true)
    expect(isProprietaryClosedCli("antigravity")).toBe(true)
    expect(isProprietaryClosedCli("cursor")).toBe(true)
    expect(isProprietaryClosedCli("agy")).toBe(true)
    expect(isProprietaryClosedCli("claude-acp")).toBe(false)
    expect(isProprietaryClosedCli("github-copilot")).toBe(true)
    expect(supportsOpenSourceUpdate("claude-acp")).toBe(true)
    expect(supportsOpenSourceUpdate("github-copilot")).toBe(false)
    expect(supportsOpenSourceUpdate("steward")).toBe(true)
    expect(supportsOpenSourceUpdate("devin")).toBe(false)
    expect(supportsOpenSourceUpdate("cursor")).toBe(false)
    expect(defaultRuntimeVariantFor("github-copilot")).toBe("cli")
    expect(defaultRuntimeVariantFor("devin")).toBeUndefined()

    expect(claudeAcpProfile.configAliases).toEqual(["claude"])
    expect(claudeAcpProfile.supplyChain?.autoDownloadAllowed).toBe(true)
    const archives = claudeAcpProfile.supplyChain?.pinnedArchives
    expect(Object.keys(archives ?? {}).sort()).toEqual([
      "darwin-aarch64",
      "darwin-x86_64",
      "linux-aarch64",
      "linux-aarch64-musl",
      "linux-x86_64",
      "linux-x86_64-musl",
    ])
    for (const target of Object.values(archives ?? {})) {
      expect(target.archive).toContain("/v0.115.1/")
      expect(target.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(cursorProfile.supplyChain?.autoDownloadAllowed).toBe(false)
    expect(cursorProfile.supplyChain?.unverifiedDownloadRefusal).toContain("CS-SEC-03")
    expect(cursorDialect.deferNamelessEditObservation).toBe(true)
  })
})
