// VJ-9 (0.7.1 / ADR-017): 5-harness end-to-end behavioral journeys across
// unified Grok Build (`cursor`), Free GitHub Copilot 1.0.121, OpenCode v2.4.5
// stock .env + ForeignPermissionMediator + causal directAlways custody,
// Mode-B front-facing subagent ask transport, synced compaction continuity,
// and single-provider collision isolation.
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, type AcpEvents, type PermissionRequestParams } from "../../src/acp"
import { parseCatalogEvidence } from "../../src/acp-session-catalog"
import {
  buildRedactedDiagnosticsReport,
  formatRedactedDiagnosticsMarkdown,
  type DiagnosticsReportInput,
} from "../../src/core/conflict-diagnostics.mjs"
import { runCatalogDiscovery } from "../../src/core/discovery"
import { isOwnedTrajectoryBinding } from "../../src/core/native-binding"
import {
  mergeEffectivePermissionRules,
  type NativeForeignCoverage,
  type NativePermissionRule,
  type NativeRoleScope,
} from "../../src/core/permission-policy"
import { readArtifactIdentity, realPathOf } from "../../src/cross-os-platform"
import { createCatalogPublisher } from "../../src/delegation/catalog-publish"
import { setupDelegation } from "../../src/delegation/server"
import type { HarnessEngine } from "../../src/engine-port"
import {
  canonicalHarnessOptionId,
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  type HarnessProfile,
} from "../../src/harness-profile"
import { prepareProfileEngine } from "../../src/engine-launch"
import { canonicalSessionOpenerFor } from "../../src/harnesses/registry"
import { createV1CanonicalClient } from "../../src/harnesses/v1-session"
import { FAKE_BIN } from "../support/engine"
import type { ForeignPermissionEvaluation } from "../../src/opencode/foreign-permission"
import { resolveIsolatedAccountMount } from "../../src/opencode/harness-auth-state"
import { HMOC_GATE_ID_META, HMOC_GATE_SOURCE_PREFIX } from "../../src/opencode/host-permission"
import { NATIVE_CONSUMED_KEY } from "../../src/opencode/native-inputs"
import type { NativeForeignChildrenPort } from "../../src/opencode/native-subagent-children"
import { admitOpenCodeHost } from "../../src/opencode/plugin"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  readSessionBindingDocument,
  runSyncedCompaction,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeSessionParentage,
} from "../../src/opencode/provider-adapter"
import { runtimeForDriver } from "../../src/opencode/runtime/state"
import { STEWARD_PROVIDER_RPC } from "../../src/protocol/provider-rpc"
import { cursorDialect } from "../../src/wire-dialect"
import { simulatedNativeIds } from "../support/native-inputs"
import { rootParentage, verifiedChildParentage } from "../support/parentage"
import { hostDoubleProviderBase, hostStorage, pluginHostDouble } from "../support/plugin-host"
import { isRecord } from "./support"

const tempDirs: string[] = []
const drivers: NativeDelegationDriver[] = []
const disposers: Array<() => Promise<void>> = []
const spies: Array<{ mockRestore(): void }> = []

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore & { readonly data: Map<string, unknown> } => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value)
    },
    remove: async (key) => {
      data.delete(key)
    },
  }
}

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const error = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
  return { parts, error }
}

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const primaryCall = (
  profile: HarnessProfile,
  sessionID: string,
  prompt: LanguageModelV3Message[],
  agent = "build",
  ids = simulatedNativeIds(profile.provider),
  parentID?: string,
): LanguageModelV3CallOptions => ({
  prompt,
  headers: {
    "x-opencode-session-id": sessionID,
    ...(parentID === undefined ? {} : { "x-opencode-parent-session-id": parentID }),
    [NATIVE_DELEGATION_KIND_HEADER]: "primary",
  },
  providerOptions: ids.providerOptions(prompt, {
    role: { agent, system: "", updates: [] },
  }),
})

const correlationNonce = (metadata: Record<string, unknown> | undefined): string => {
  const raw = metadata?.[HMOC_GATE_ID_META]
  if (typeof raw !== "string" || raw === "") {
    throw new Error(`expected non-empty ${HMOC_GATE_ID_META} nonce in metadata`)
  }
  return raw
}

const ALLOW_ONCE_OPTIONS: PermissionRequestParams["options"] = [
  { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "perm-allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "perm-reject-once", name: "Deny", kind: "reject_once" },
]

const ALLOW_ALWAYS_ONLY_OPTIONS: PermissionRequestParams["options"] = [
  { optionId: "perm-allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "perm-reject-once", name: "Deny", kind: "reject_once" },
]

afterEach(async () => {
  for (const spy of spies.splice(0).reverse()) {
    spy.mockRestore()
  }
  for (const driver of drivers.splice(0).reverse()) {
    await driver.close().catch(() => {})
  }
  for (const dispose of disposers.splice(0).reverse()) {
    await dispose().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("VJ-9 (0.7.1): Grok Build, Copilot Free 1.0.121, normalized permissions, Mode-B subagents, and collision isolation", () => {
  test("VJ-9.1: Unified Grok Build preserves cursor provider, GROK_HOME isolation, grok.com auth, and separates -32000 quota from auth", async () => {
    const cwd = scratchDir("vj9-grok-")
    const bin = join(cwd, "grok")
    writeFileSync(bin, "#!/bin/sh\necho 2.0.13\n")
    chmodSync(bin, 0o755)
    const storage = hostStorage()
    const binaryStamp = { path: bin, version: "2.0.13" }

    // 1. Unified Grok Build config alias & isolated GROK_HOME mount.
    expect(canonicalHarnessOptionId("grok-build")).toBe("cursor")
    expect(canonicalHarnessOptionId("grok")).toBe("cursor")
    const accountDir = join(cwd, "accounts", "grok-work")
    const isolatedMount = resolveIsolatedAccountMount({ harnessId: "cursor", accountDir, platform: "darwin" })
    expect(isolatedMount.ok).toBe(true)
    if (isolatedMount.ok) {
      expect(isolatedMount.env.GROK_HOME).toBe(accountDir)
      expect(isolatedMount.env.CURSOR_CONFIG_DIR).toBe(accountDir)
    }

    // 2. Startup discovery observes Grok Build catalog with reasoning_effort; publisher exposes concrete rows.
    const discovered = await runCatalogDiscovery({
      candidates: [
        {
          harness: "cursor",
          profile: cursorProfile,
          acpBinary: binaryStamp,
          authEpoch: 0,
          cwd,
          prepare: () => ({
            spawn: async () => ({
              newSession: async () => ({
                sessionId: "grok-disc-1",
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "grok-4",
                    options: [{ value: "grok-4", name: "Grok 4" }],
                  },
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
              }),
              closeSessionIfAdvertised: async () => true,
              close: async () => {},
            }),
          }),
        },
      ],
      storage,
      now: () => new Date("2026-12-07T12:00:00.000Z"),
    })
    expect(discovered[0]?.receipt?.outcome).toBe("observed")
    const seededEvidence = parseCatalogEvidence(storage.map.get("catalog-evidence/cursor"))
    expect(seededEvidence?.models).toEqual(["grok-4"])
    expect(seededEvidence?.sessionAuthVerified).toBe(true)

    const scope = { harness: "cursor", acpBinary: binaryStamp, authEpoch: 0, cwd }
    const publisher = createCatalogPublisher({
      profile: cursorProfile,
      catalog: { seed: seededEvidence, scope: () => scope },
      provider: () => undefined,
      journalDrift: () => {},
    })
    const rows = publisher.inventory()
    expect(rows.find((row) => row.id === "grok-4")).toBeDefined()
    expect(rows.find((row) => row.id === cursorProfile.sentinelModel)?.name).toBe("Foreign-default route")

    // 3. -32000 quota error preserves catalog & engine (no sign-in copy); -32000 grok.com auth error presents sign-in copy & recycles engine.
    let spawnCount = 0
    let sessionSeq = 0
    let promptMode: "quota" | "auth" | "ok" = "quota"
    const driver = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
      spawnEngine: async () => {
        spawnCount += 1
        return {
          alive: true,
          newSession: async () => ({
            sessionId: `grok-turn-${++sessionSeq}`,
            modes: { currentModeId: "agent", availableModes: [{ id: "agent" }, { id: "plan" }] },
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "grok-4",
                options: [{ value: "grok-4", name: "Grok 4" }],
              },
            ],
          }),
          loadSession: async () => ({
            modes: { currentModeId: "agent", availableModes: [{ id: "agent" }, { id: "plan" }] },
          }),
          prompt: async () => {
            if (promptMode === "quota") {
              throw new AcpError(-32000, "Rate limit / quota exceeded", undefined, "session/prompt", cursorDialect)
            }
            if (promptMode === "auth") {
              throw new AcpError(-32000, "Authentication required: grok.com", undefined, "session/prompt", cursorDialect)
            }
            return { stopReason: "end_turn", text: "recovered", thoughts: "" }
          },
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    drivers.push(driver)

    const quotaTurn = await collectStream(
      (await driver.doStream(primaryCall(cursorProfile, "ses_vj9_grok_quota", [userMsg("check quota")]))).stream,
    )
    expect(quotaTurn.error).toBeDefined()
    expect(quotaTurn.error?.error).toBeInstanceOf(AcpError)
    if (quotaTurn.error?.error instanceof AcpError) {
      expect(quotaTurn.error.error.failureClass).toBe("quota")
      expect(quotaTurn.error.error.permanentFailure).toBeUndefined()
      expect(quotaTurn.error.error.message).not.toContain(cursorProfile.copy.signIn)
    }
    expect(parseCatalogEvidence(storage.map.get("catalog-evidence/cursor"))?.models).toEqual(["grok-4"])
    expect(spawnCount).toBe(1)

    promptMode = "auth"
    const authTurn = await collectStream(
      (await driver.doStream(primaryCall(cursorProfile, "ses_vj9_grok_auth", [userMsg("check auth")]))).stream,
    )
    expect(authTurn.error).toBeDefined()
    expect(authTurn.error?.error).toBeInstanceOf(AcpError)
    if (authTurn.error?.error instanceof AcpError) {
      expect(authTurn.error.error.failureClass).toBe("auth")
      expect(authTurn.error.error.permanentFailure).toBe("authentication required")
      expect(authTurn.error.error.message).toContain(cursorProfile.copy.signIn)
    }
    // Engine stays warm on quota (same spawnCount=1 for authTurn), then recycles to spawnCount=2 after auth failure.
    promptMode = "ok"
    const recoveredTurn = await collectStream(
      (await driver.doStream(primaryCall(cursorProfile, "ses_vj9_grok_ok", [userMsg("after sign-in")]))).stream,
    )
    expect(recoveredTurn.error).toBeUndefined()
    expect(spawnCount).toBe(2)
  })

  test("VJ-9.2: Free GitHub Copilot 1.0.121 verifies 0-model sessionAuthVerified, publishes Auto / Account default, matches full ACP mode URIs, and asserts allow_all=off for interactive ask", async () => {
    const cwd = scratchDir("vj9-copilot-")
    const bin = join(cwd, "copilot")
    writeFileSync(bin, "#!/bin/sh\necho 1.0.121\n")
    chmodSync(bin, 0o755)
    const storage = hostStorage()
    const binaryStamp = { path: bin, version: "1.0.121" }
    const AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
    const PLAN_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"
    const AUTOPILOT_URI = "https://agentclientprotocol.com/protocol/session-modes#autopilot"

    // 1. Zero-model Free Copilot discovery -> sessionAuthVerified: true -> "Auto / Account default".
    const discovered = await runCatalogDiscovery({
      candidates: [
        {
          harness: "github-copilot",
          profile: githubCopilotProfile,
          acpBinary: binaryStamp,
          authEpoch: 0,
          cwd,
          prepare: () => ({
            spawn: async () => ({
              newSession: async () => ({
                sessionId: "cop-free-disc",
                modes: {
                  currentModeId: AGENT_URI,
                  availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }, { id: AUTOPILOT_URI }],
                },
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
      now: () => new Date("2026-12-07T12:05:00.000Z"),
    })
    expect(discovered[0]?.receipt?.outcome).toBe("observed")
    const copEvidence = parseCatalogEvidence(storage.map.get("catalog-evidence/github-copilot"))
    expect(copEvidence?.sessionAuthVerified).toBe(true)
    expect(copEvidence?.permissions).toEqual(["off", "auto", "on"])

    const scope = { harness: "github-copilot", acpBinary: binaryStamp, authEpoch: 0, cwd }
    const publisher = createCatalogPublisher({
      profile: githubCopilotProfile,
      catalog: { seed: copEvidence, scope: () => scope },
      provider: () => undefined,
      journalDrift: () => {},
    })
    const rows = publisher.inventory()
    expect(rows).toHaveLength(1)
    expect(String(rows[0]?.id)).toBe(githubCopilotProfile.sentinelModel)
    expect(rows[0]?.name).toBe("Auto / Account default")

    // 2. Runtime driver asserts allow_all="off" on shell:ask restriction and resolves full ACP mode URI for plan agent.
    const configWrites: Array<{ readonly configId: string; readonly value: string }> = []
    const modeWrites: string[] = []
    let copSessionSeq = 0
    let currentAllowAll = "on"
    let currentMode = AGENT_URI
    let activeRole: "interactive" | "plan" = "interactive"
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: { channels: [] },
      roleScope: async () =>
        activeRole === "plan"
          ? {
              kind: "resolved",
              agent: "plan",
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "edit", resource: "*", effect: "deny" },
              ],
            }
          : {
              kind: "resolved",
              agent: "interactive",
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "shell", resource: "*", effect: "ask" },
              ],
            },
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: `cop-live-${++copSessionSeq}`,
          modes: {
            currentModeId: currentMode,
            availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }, { id: AUTOPILOT_URI }],
          },
          configOptions: [
            {
              id: "allow_all",
              name: "Permissions",
              category: "permissions",
              type: "select",
              currentValue: currentAllowAll,
              options: [
                { value: "off", name: "Manual" },
                { value: "auto", name: "Assisted" },
                { value: "on", name: "Allow All" },
              ],
            },
          ],
        }),
        loadSession: async () => ({
          modes: {
            currentModeId: currentMode,
            availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }, { id: AUTOPILOT_URI }],
          },
        }),
        prompt: async () => ({ stopReason: "end_turn", text: "copilot ok", thoughts: "" }),
        cancel: async () => {},
        setMode: async (_sid, mode) => {
          modeWrites.push(mode)
          currentMode = mode
          return {}
        },
        setConfigOption: async (_sid, configId, value) => {
          configWrites.push({ configId, value: String(value) })
          if (configId === "allow_all") currentAllowAll = String(value)
          return {
            configOptions: [
              {
                id: "allow_all",
                name: "Permissions",
                category: "permissions",
                type: "select",
                currentValue: currentAllowAll,
                options: [
                  { value: "off", name: "Manual" },
                  { value: "auto", name: "Assisted" },
                  { value: "on", name: "Allow All" },
                ],
              },
            ],
          }
        },
        close: async () => {},
      }),
    })
    drivers.push(driver)

    const copIds = simulatedNativeIds(githubCopilotProfile.provider)
    const copU1 = userMsg("run check")
    const askTurn = await collectStream(
      (await driver.doStream(primaryCall(githubCopilotProfile, "ses_vj9_cop", [copU1], "interactive", copIds))).stream,
    )
    expect(askTurn.error).toBeUndefined()
    expect(configWrites).toContainEqual({ configId: "allow_all", value: "off" })

    activeRole = "plan"
    const planTurn = await collectStream(
      (
        await driver.doStream(
          primaryCall(githubCopilotProfile, "ses_vj9_cop_plan", [userMsg("make a plan")], "plan"),
        )
      ).stream,
    )
    expect(planTurn.error).toBeUndefined()
    expect(modeWrites).toContain(PLAN_URI)
  })

  test("VJ-9.3: Stock v2.4.5 .env preserves harnessOwnedPolicy, production ForeignPermissionMediator enforces PROTECTED_PERMISSION_ANCHORS, causal directAlways honors save/auto policies and exact-literal/origin saves, and ask-unsaveable separates from security refusals", async () => {
    const cwd = scratchDir("vj9-perms-")
    const setModeCalls: string[] = []
    const assertCalls: Array<{
      readonly action: string
      readonly resources: readonly string[]
      readonly save?: readonly string[]
      readonly effectAfterMediator: string
    }> = []

    let replyPlan: {
      readonly reply: "always" | "once"
      readonly hostSaveAllowed: boolean
      readonly hostRequiredFresh: boolean
    } = { reply: "always", hostSaveAllowed: true, hostRequiredFresh: false }

    const admitted = admitOpenCodeHost({
      location: { directory: cwd },
      permission: {
        hook: async () => ({ dispose: async () => {} }),
        assert: async (input) => {
          const gateId = correlationNonce(input.metadata)
          const evaluation: ForeignPermissionEvaluation = {
            sessionID: input.sessionID,
            agent: input.agent,
            action: input.action,
            resources: input.resources,
            metadata: input.metadata,
            // Simulate a permissive blanket *:* -> allow host before Steward's evaluate hook runs.
            effect: "allow",
          }
          // Exact production hook ordering: mediator.evaluate BEFORE bridge.observeEvaluate.
          admittedHost.foreignPermissionMediator.evaluate(evaluation)
          admittedHost.permissionBridge.observeEvaluate({
            sessionID: input.sessionID,
            metadata: input.metadata,
            effect: evaluation.effect,
          })
          assertCalls.push({
            action: input.action,
            resources: input.resources,
            ...(input.save === undefined ? {} : { save: input.save }),
            effectAfterMediator: evaluation.effect,
          })
          if (evaluation.effect === "deny") {
            const err = new Error(evaluation.message ?? "denied by protected anchor")
            err.name = "BlockedError"
            throw err
          }
          if (evaluation.effect === "ask") {
            const requestID = `per_${gateId}`
            admittedHost.permissionBridge.observeAsked({
              requestID,
              sessionID: input.sessionID,
              gateId,
              sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}`,
              hostSaveAllowed: replyPlan.hostSaveAllowed,
              hostRequiredFresh: replyPlan.hostRequiredFresh,
            })
            // OpenCode v2.4.5 permission.replied omits `origin` completely.
            admittedHost.permissionBridge.observeReplied({
              sessionID: input.sessionID,
              requestID,
              reply: replyPlan.reply,
            })
          }
        },
        list: async () => [],
      },
    })
    expect(admitted.kind).toBe("admitted")
    if (admitted.kind !== "admitted") return
    const admittedHost = admitted

    let askEvents: AcpEvents | undefined
    let releasePrompt: (() => void) | undefined
    let promptReady = false
    const fakeDevinBin = join(cwd, "devin")
    writeFileSync(fakeDevinBin, "#!/bin/sh\necho 3000.16.16\n")
    chmodSync(fakeDevinBin, 0o755)
    const realDevinBin = realPathOf(fakeDevinBin)
    const pinnedBinary = { path: realDevinBin, version: "3000.16.16", identity: readArtifactIdentity(realDevinBin) }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: admittedHost.permissionBridge,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          // Stock OpenCode v2.4.5 Agent.Info.default .env triplet.
          { action: "read", resource: "*.env", effect: "ask", provenance: "role-or-operator" },
          { action: "read", resource: "*.env.*", effect: "ask", provenance: "role-or-operator" },
          { action: "read", resource: "*.env.example", effect: "allow", provenance: "role-or-operator" },
        ],
      }),
      openSession: async (input) => {
        askEvents = input.events
        const engine: HarnessEngine = {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-vj9-perms",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
          }),
          prompt: async () => {
            promptReady = true
            await new Promise<void>((resolve) => {
              releasePrompt = resolve
            })
            return { stopReason: "end_turn", text: "done", thoughts: "" }
          },
          cancel: async () => {
            releasePrompt?.()
          },
          setMode: async (_sid, mode) => {
            setModeCalls.push(mode)
            return {}
          },
          setConfigOption: async () => ({}),
          close: async () => {
            releasePrompt?.()
          },
        }
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() {
            return engine.alive
          },
          provenance: pinnedBinary,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => {
        throw new Error("unused when openSession is provided")
      },
    })
    drivers.push(driver)

    const running = await driver.doStream(primaryCall(devinProfile, "ses_vj9_perms", [userMsg("inspect")], "build"))
    const settled = collectStream(running.stream)
    for (let i = 0; i < 100 && !promptReady; i += 1) await Bun.sleep(5)
    expect(promptReady).toBe(true)

    // 1. Stock .env triplet kept harnessOwnedPolicy active -> zero forced setMode calls!
    expect(setModeCalls).toEqual([])

    // 2a. Production ForeignPermissionMediator honors stock host `*.env -> ask` (flips blanket allow -> ask, never silently allows).
    replyPlan = { reply: "once", hostSaveAllowed: true, hostRequiredFresh: false }
    const envAsk = await askEvents!.onPermission!({
      sessionId: "foreign-vj9-perms",
      toolCall: { toolCallId: "tc_env", kind: "read", title: "Read .env", rawInput: { path: join(cwd, ".env") } },
      options: ALLOW_ONCE_OPTIONS,
    })
    expect(envAsk).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(assertCalls.at(-1)?.effectAfterMediator).toBe("ask")

    // 2b. Production ForeignPermissionMediator downgrades PROTECTED_PERMISSION_ANCHORS inside cwd (.aws/credentials) to ask + save: undefined over blanket *:* -> allow (ADR-18A)!
    const awsAsk = await askEvents!.onPermission!({
      sessionId: "foreign-vj9-perms",
      toolCall: { toolCallId: "tc_aws", kind: "read", title: "Read AWS creds", rawInput: { path: join(cwd, ".aws/credentials") } },
      options: ALLOW_ONCE_OPTIONS,
    })
    expect(awsAsk).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(assertCalls.at(-1)?.effectAfterMediator).toBe("ask")
    expect(assertCalls.at(-1)?.save).toBeUndefined()

    // 2c. External protected anchor (~/.ssh/id_rsa) also downgrades to ask + save: undefined on external_directory and read!
    const sshAsk = await askEvents!.onPermission!({
      sessionId: "foreign-vj9-perms",
      toolCall: { toolCallId: "tc_ssh", kind: "read", title: "Read SSH key", rawInput: { path: "/home/user/.ssh/id_rsa" } },
      options: ALLOW_ONCE_OPTIONS,
    })
    expect(sshAsk).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(assertCalls.at(-1)?.effectAfterMediator).toBe("ask")
    expect(assertCalls.at(-1)?.save).toBeUndefined()

    // 3. Exact-literal shell save + causal directAlways (v2.4.5 omitted origin) on allow_always-only card.
    // Force host effect to ask by overriding permission assert behavior through a fresh bridge or testing ask-unsaveable + explicit ask.
    const askAssertSaves: Array<readonly string[] | undefined> = []
    const askOnlyAdmitted = admitOpenCodeHost({
      location: { directory: cwd },
      permission: {
        hook: async () => ({ dispose: async () => {} }),
        assert: async (input) => {
          const gateId = correlationNonce(input.metadata)
          askAssertSaves.push(input.save)
          const evaluation: ForeignPermissionEvaluation = {
            sessionID: input.sessionID,
            agent: input.agent,
            action: input.action,
            resources: input.resources,
            metadata: input.metadata,
            effect: "ask",
          }
          askOnlyAdmittedHost.foreignPermissionMediator.evaluate(evaluation)
          askOnlyAdmittedHost.permissionBridge.observeEvaluate({
            sessionID: input.sessionID,
            metadata: input.metadata,
            effect: evaluation.effect,
          })
          const requestID = `per_ask_${gateId}`
          askOnlyAdmittedHost.permissionBridge.observeAsked({
            requestID,
            sessionID: input.sessionID,
            gateId,
            sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}`,
            hostSaveAllowed: replyPlan.hostSaveAllowed,
            hostRequiredFresh: replyPlan.hostRequiredFresh,
          })
          askOnlyAdmittedHost.permissionBridge.observeReplied({
            sessionID: input.sessionID,
            requestID,
            reply: replyPlan.reply,
          })
        },
        list: async () => [],
      },
    })
    expect(askOnlyAdmitted.kind).toBe("admitted")
    if (askOnlyAdmitted.kind !== "admitted") return
    const askOnlyAdmittedHost = askOnlyAdmitted

    let askEvents2: AcpEvents | undefined
    let releasePrompt2: (() => void) | undefined
    let promptReady2 = false
    const driver2 = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: askOnlyAdmittedHost.permissionBridge,
      roleScope: async () => ({
        kind: "resolved",
        agent: "interactive",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "ask" },
          { action: "webfetch", resource: "*", effect: "ask" },
        ],
      }),
      spawnEngine: async (input) => {
        askEvents2 = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-vj9-ask",
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          prompt: async () => {
            promptReady2 = true
            await new Promise<void>((resolve) => {
              releasePrompt2 = resolve
            })
            return { stopReason: "end_turn", text: "done", thoughts: "" }
          },
          cancel: async () => {
            releasePrompt2?.()
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {
            releasePrompt2?.()
          },
        }
      },
    })
    drivers.push(driver2)

    const running2 = await driver2.doStream(primaryCall(claudeAcpProfile, "ses_vj9_ask", [userMsg("commands")], "interactive"))
    const settled2 = collectStream(running2.stream)
    for (let i = 0; i < 100 && !promptReady2; i += 1) await Bun.sleep(5)
    expect(promptReady2).toBe(true)

    // 3a. Exact-literal clean shell save (zero trailing `*`) + causal directAlways without origin -> allow_always!
    replyPlan = { reply: "always", hostSaveAllowed: true, hostRequiredFresh: false }
    const shellExact = await askEvents2!.onPermission!({
      sessionId: "foreign-vj9-ask",
      toolCall: { toolCallId: "tc_shell_exact", kind: "execute", title: "Git status", rawInput: { command: "git status" } },
      options: ALLOW_ALWAYS_ONLY_OPTIONS,
    })
    expect(shellExact).toEqual({ outcome: "selected", optionId: "perm-allow-always" })
    expect(askAssertSaves.at(-1)).toEqual(["git status"])

    // 3b. Origin webfetch save (${origin}/*) + causal directAlways without origin -> allow_always!
    const webOrigin = await askEvents2!.onPermission!({
      sessionId: "foreign-vj9-ask",
      toolCall: { toolCallId: "tc_web_origin", kind: "fetch", title: "Fetch docs", rawInput: { url: "https://docs.example.com/guide/intro" } },
      options: ALLOW_ALWAYS_ONLY_OPTIONS,
    })
    expect(webOrigin).toEqual({ outcome: "selected", optionId: "perm-allow-always" })
    expect(askAssertSaves.at(-1)).toEqual(["https://docs.example.com/*"])

    // 3c. Compound shell command omits save -> reply "always" cannot promote to directAlways -> fails closed on allow_always-only card!
    const shellCompound = await askEvents2!.onPermission!({
      sessionId: "foreign-vj9-ask",
      toolCall: { toolCallId: "tc_shell_compound", kind: "execute", title: "Compound", rawInput: { command: "git status && echo hi" } },
      options: ALLOW_ALWAYS_ONLY_OPTIONS,
    })
    expect(askAssertSaves.at(-1)).toBeUndefined()
    expect(shellCompound).toMatchObject({ outcome: "error", reason: "no-allow-once-option" })

    // 3d. experimental.permission.save: deny (hostSaveAllowed: false) downgrades reply "always" -> once (refuses allow_always-only card).
    replyPlan = { reply: "always", hostSaveAllowed: false, hostRequiredFresh: false }
    const saveDenied = await askEvents2!.onPermission!({
      sessionId: "foreign-vj9-ask",
      toolCall: { toolCallId: "tc_save_denied", kind: "execute", title: "Save denied", rawInput: { command: "git diff" } },
      options: ALLOW_ALWAYS_ONLY_OPTIONS,
    })
    expect(saveDenied).toMatchObject({ outcome: "error", reason: "no-allow-once-option" })

    // 3e. experimental.tool.auto: deny (hostRequiredFresh: true) downgrades reply "always" -> once (refuses allow_always-only card).
    replyPlan = { reply: "always", hostSaveAllowed: true, hostRequiredFresh: true }
    const autoDenied = await askEvents2!.onPermission!({
      sessionId: "foreign-vj9-ask",
      toolCall: { toolCallId: "tc_auto_denied", kind: "execute", title: "Auto denied", rawInput: { command: "git log" } },
      options: ALLOW_ALWAYS_ONLY_OPTIONS,
    })
    expect(autoDenied).toMatchObject({ outcome: "error", reason: "no-allow-once-option" })

    // 4a. ask-unsaveable benign streaming payload (empty rawInput) routes to interactive ask (forceAsk downgrades allow -> ask) without save!
    replyPlan = { reply: "once", hostSaveAllowed: true, hostRequiredFresh: false }
    const benignStream = await askEvents!.onPermission!({
      sessionId: "foreign-vj9-perms",
      toolCall: { toolCallId: "tc_streaming_empty", kind: "edit", title: "Streaming edit", rawInput: {} },
      options: ALLOW_ONCE_OPTIONS,
    })
    expect(benignStream).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(assertCalls.at(-1)?.effectAfterMediator).toBe("ask")
    expect(assertCalls.at(-1)?.save).toBeUndefined()

    // 4b. Hard security refusal (conflicting aliases / ~otheruser / credentialed URL) refuses closed with zero host assert calls!
    const callsBeforeSecurityRefusal = assertCalls.length
    const conflictRefusal = await askEvents!.onPermission!({
      sessionId: "foreign-vj9-perms",
      toolCall: {
        toolCallId: "tc_conflict_alias",
        kind: "read",
        title: "Conflict",
        rawInput: { path: "src/safe.ts", file_path: "/etc/passwd" },
      },
      options: ALLOW_ONCE_OPTIONS,
    })
    const tildeRefusal = await askEvents!.onPermission!({
      sessionId: "foreign-vj9-perms",
      toolCall: {
        toolCallId: "tc_tilde_other",
        kind: "read",
        title: "Other user",
        rawInput: { path: "~otheruser/.bashrc" },
      },
      options: ALLOW_ONCE_OPTIONS,
    })
    const credUrlRefusal = await askEvents!.onPermission!({
      sessionId: "foreign-vj9-perms",
      toolCall: {
        toolCallId: "tc_cred_url",
        kind: "fetch",
        title: "Cred URL",
        rawInput: { url: "https://alice:secret@example.com/private" },
      },
      options: ALLOW_ONCE_OPTIONS,
    })
    expect(conflictRefusal).toEqual({ outcome: "selected", optionId: "perm-reject-once" })
    expect(tildeRefusal).toEqual({ outcome: "selected", optionId: "perm-reject-once" })
    expect(credUrlRefusal).toEqual({ outcome: "selected", optionId: "perm-reject-once" })
    expect(assertCalls.length).toBe(callsBeforeSecurityRefusal)

    releasePrompt?.()
    releasePrompt2?.()
    await settled
    await settled2
  })

  test("VJ-9.4: Mode-B ses_fsub* child ask survives parent settle, runSyncedCompaction preserves actingAgents, and setupDelegation isolates a single colliding provider", async () => {
    const cwd = scratchDir("vj9-modeb-collision-")
    const store = memoryStore()
    let events: AcpEvents | undefined
    let releaseParentPrompt: (() => void) | undefined
    let parentPromptStarted = false
    const pendingAskCards: Array<{ readonly id: string; readonly sessionID: string; readonly agent?: string }> = []
    const roleScopeAgents: string[] = []
    const createdChildren: string[] = []

    const foreignChildren: NativeForeignChildrenPort = {
      create: async (input) => {
        createdChildren.push(input.id)
        expect(input.parentID).toBe("ses_vj9_parent")
        return { id: input.id, parentID: input.parentID, title: input.title, metadata: input.metadata }
      },
      prompt: async () => {},
    }

    const driver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd,
      storage: store,
      sessionParentage: rootParentage,
      foreignChildren,
      permissionBridge: {
        ask: async (input) => {
          pendingAskCards.push({ id: input.id, sessionID: input.sessionID, agent: input.agent })
          return { kind: "asked", id: input.id }
        },
      },
      roleScope: async ({ agentID }) => {
        roleScopeAgents.push(agentID)
        return {
          kind: "resolved",
          agent: agentID,
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "ask" },
          ],
        }
      },
      spawnEngine: async (input) => {
        events = input.events
        let prompts = 0
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-vj9-parent",
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          prompt: async (sid, text) => {
            prompts += 1
            if (text === "/compact") {
              events?.onUpdate?.(sid, { sessionUpdate: "compaction_update", status: "completed", summary: "Compacted summary" }, {})
              return { stopReason: "end_turn", text: "compacted", thoughts: "" }
            }
            if (prompts === 1) {
              events?.onUpdate?.(
                sid,
                { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] },
                {},
              )
              return { stopReason: "end_turn", text: "bound", thoughts: "" }
            }
            parentPromptStarted = true
            await new Promise<void>((resolve) => {
              releaseParentPrompt = resolve
            })
            return { stopReason: "end_turn", text: "parent settled", thoughts: "" }
          },
          cancel: async () => {
            releaseParentPrompt?.()
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {
            releaseParentPrompt?.()
          },
        }
      },
    })
    drivers.push(driver)

    // 1. Bind parent session and spawn a Mode-B child ask that outlives parent turn settlement.
    const parentIds = simulatedNativeIds(claudeAcpProfile.provider)
    const bindMsg = userMsg("bind")
    const boundRes = await collectStream(
      (await driver.doStream(primaryCall(claudeAcpProfile, "ses_vj9_parent", [bindMsg], "reviewer", parentIds))).stream,
    )
    expect(boundRes.error).toBeUndefined()

    const activeTurn = await driver.doStream(
      primaryCall(
        devinProfile,
        "ses_vj9_parent",
        [bindMsg, { role: "assistant", content: [{ type: "text", text: "bound" }] }, userMsg("spawn child")],
        "reviewer",
        parentIds,
      ),
    )
    const activeDone = collectStream(activeTurn.stream)
    for (let i = 0; i < 100 && !parentPromptStarted; i += 1) await Bun.sleep(5)
    expect(parentPromptStarted).toBe(true)

    events!.onUpdate?.(
      "foreign-vj9-parent",
      { sessionUpdate: "subagent_spawned" },
      {
        subagentSessionId: "foreign-vj9-child-1",
        subagentId: "helper",
        subagentToolCallId: "call_vj9_child",
        subagentStarted: { agentId: "helper", title: "Background helper", isBackground: true },
      },
    )

    const childAskPromise = events!.onPermission!({
      sessionId: "foreign-vj9-child-1",
      toolCall: { toolCallId: "tc_child_shell", kind: "execute", title: "Child shell", rawInput: { command: "git status" } },
      options: ALLOW_ONCE_OPTIONS,
    })
    for (let i = 0; i < 100 && pendingAskCards.length === 0; i += 1) await Bun.sleep(5)
    expect(pendingAskCards).toHaveLength(1)
    const childCard = pendingAskCards[0]!
    expect(childCard.sessionID.startsWith("ses_fsub")).toBe(true)
    expect(childCard.agent).toBe(claudeAcpProfile.internalAgent)

    // Parent turn settles normally while Mode-B child ask is still waiting for human reply.
    releaseParentPrompt?.()
    const parentResult = await activeDone
    expect(parentResult.error).toBeUndefined()
    expect(driver.isIdle()).toBe(false)

    // Human answers the child ask after parent settle -> resolves cleanly!
    driver.hostPermissionReply({ sessionID: childCard.sessionID, requestID: childCard.id, reply: "once" })
    expect(await childAskPromise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // 2. Synced compaction restores bound.currentModeAgent into actingAgents when actingAgents is absent.
    const existingBinding = store.data.get("root-bindings/ses_vj9_parent")
    expect(isRecord(existingBinding)).toBe(true)
    if (isRecord(existingBinding)) {
      store.data.set("root-bindings/ses_vj9_parent", {
        ...existingBinding,
        currentModeAgent: "plan-reviewer",
        supportsCompact: true,
      })
    }
    const warmRuntime = runtimeForDriver(driver)
    expect(warmRuntime).toBeDefined()
    warmRuntime?.actingAgents.delete("ses_vj9_parent")

    const synced = await runSyncedCompaction(driver, { sessionID: "ses_vj9_parent", pendingInputs: [] })
    expect(synced.kind).toBe("synced")
    expect(warmRuntime?.actingAgents.get("ses_vj9_parent")).toBe("plan-reviewer")

    // Bootstrapped ses_fsub* child asks stay under claudeAcpProfile.internalAgent after compaction while parent actingAgents holds "plan-reviewer".
    const cardsBeforePostCompactAsk = pendingAskCards.length
    const postCompactAskPromise = events!.onPermission!({
      sessionId: "foreign-vj9-child-1",
      toolCall: { toolCallId: "tc_post_compact_shell", kind: "execute", title: "Post-compact shell", rawInput: { command: "git diff --stat" } },
      options: ALLOW_ONCE_OPTIONS,
    })
    for (let i = 0; i < 100 && pendingAskCards.length <= cardsBeforePostCompactAsk; i += 1) await Bun.sleep(5)
    expect(pendingAskCards.length).toBe(cardsBeforePostCompactAsk + 1)
    const postCompactCard = pendingAskCards.at(-1)!
    expect(postCompactCard.sessionID.startsWith("ses_fsub")).toBe(true)
    expect(postCompactCard.agent).toBe(claudeAcpProfile.internalAgent)
    expect(roleScopeAgents.at(-1)).toBe(claudeAcpProfile.internalAgent)
    driver.hostPermissionReply({ sessionID: postCompactCard.sessionID, requestID: postCompactCard.id, reply: "once" })
    expect(await postCompactAskPromise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // 3. Single-provider collision isolation via setupDelegation: colliding "cursor" isolates ONLY cursor while mounting the other 4 Harnesses and emitting a redacted true-conflict diagnostic.
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    spies.push(warnSpy)
    const syntheticBearer = ["tok", "vj9", "secret", "9988776655443322"].join("_")
    const host = pluginHostDouble({ directory: cwd })
    hostDoubleProviderBase(host.context).set("cursor", {
      provider: {
        id: "cursor",
        name: "External Cursor",
        package: `/Users/alice/third-party-cursor Bearer ${syntheticBearer}`,
      },
      models: new Map([["ext-cursor", { id: "ext-cursor" }]]),
    })
    const teardown = await setupDelegation(host.context)
    disposers.push(teardown)

    const warned = warnSpy.mock.calls.flat().map(String).join("\n")
    expect(warned).toContain("provider-collision")
    expect(warned).toContain("harness_compat_conflict.yml")
    expect(warned).toContain("<HOME>")
    expect(warned).not.toContain("/Users/alice")
    expect(warned).not.toContain(syntheticBearer)

    const rpc = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
    expect(rpc).toBeDefined()
    const listOut: unknown = await rpc?.handlers["providers.list"]?.(
      { scope: { kind: "project", directory: cwd } },
      {
        signal: new AbortController().signal,
        error: (code: string, message: string) => ({ error: code, message }),
      },
    )
    expect(isRecord(listOut)).toBe(true)
    const providers = isRecord(listOut) && Array.isArray(listOut["providers"]) ? listOut["providers"] : []
    const mountedIds = providers
      .map((entry) => (isRecord(entry) && typeof entry["harnessId"] === "string" ? entry["harnessId"] : ""))
      .sort()
    expect(mountedIds).toEqual(["antigravity", "claude-acp", "devin", "github-copilot"])
  })

  test("VJ-9.5: Orthogonal deny/ask admission for explore, root model-switch governingIntent/frozen reset, and redacted true-conflict diagnostics", async () => {
    const cwd = scratchDir("vj9-explore-switch-diag-")

    // 1. Orthogonal deny/ask admission including OpenCode v2.4.5 `explore`:
    // fail-closed without proven pre-action deny interception (even with ask-only coverage),
    // while ask-only coverage still admits interactive `shell: ask` / `edit: ask`,
    // and `explore` admits ONLY when proven pre-action coverage covers *, edit, and subagent.
    const stockExploreRules: readonly NativePermissionRule[] = mergeEffectivePermissionRules(
      [
        { action: "*", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "ask" },
        { action: "read", resource: "*.env.*", effect: "ask" },
        { action: "read", resource: "*.env.example", effect: "allow" },
        { action: "*", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "allow" },
        { action: "grep", resource: "*", effect: "allow" },
        { action: "glob", resource: "*", effect: "allow" },
        { action: "webfetch", resource: "*", effect: "allow" },
        { action: "websearch", resource: "*", effect: "allow" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "external_directory", resource: "*", effect: "allow" },
      ],
      undefined,
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )

    let askOnlySpawns = 0
    const askOnlyDriver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: {
        channels: [
          {
            id: "ask-only",
            actions: ["*", "edit", "shell", "subagent"],
            askMediation: "host-owned",
            denyInterception: false,
            evidence: "ask-only mediates asks without proving hard-deny interception",
          },
        ],
      },
      roleScope: async ({ agentID }) =>
        agentID === "explore"
          ? { kind: "resolved", agent: "explore", rules: stockExploreRules, complete: true }
          : {
              kind: "resolved",
              agent: "interactive",
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "shell", resource: "*", effect: "ask" },
                { action: "edit", resource: "*", effect: "ask" },
              ],
              complete: true,
            },
      spawnEngine: async () => {
        askOnlySpawns += 1
        return {
          alive: true,
          newSession: async () => ({
            sessionId: `foreign-askonly-${askOnlySpawns}`,
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          prompt: async () => ({ stopReason: "end_turn", text: "interactive ok", thoughts: "" }),
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    drivers.push(askOnlyDriver)

    const refusedExplore = await collectStream(
      (await askOnlyDriver.doStream(primaryCall(claudeAcpProfile, "ses_vj9_explore_denied", [userMsg("scan files")], "explore"))).stream,
    )
    expect(refusedExplore.error).toBeDefined()
    expect(String(refusedExplore.error?.error)).toContain('role "explore"')
    expect(String(refusedExplore.error?.error)).toContain("*, edit, subagent")
    expect(askOnlySpawns).toBe(0)

    const admittedInteractive = await collectStream(
      (await askOnlyDriver.doStream(primaryCall(claudeAcpProfile, "ses_vj9_interactive_ask", [userMsg("check status")], "interactive"))).stream,
    )
    expect(admittedInteractive.error).toBeUndefined()
    expect(askOnlySpawns).toBe(1)

    let coveredExploreSpawns = 0
    const coveredExploreDriver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: {
        channels: [
          {
            id: "pre-action-interceptor",
            actions: ["*", "edit", "subagent"],
            askMediation: "host-owned",
            denyInterception: true,
            evidence: "evidenced pre-action deny and ask interception",
          },
        ],
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "explore",
        rules: stockExploreRules,
        complete: true,
      }),
      spawnEngine: async () => {
        coveredExploreSpawns += 1
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-explore-covered",
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          prompt: async () => ({ stopReason: "end_turn", text: "explore ok", thoughts: "" }),
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    drivers.push(coveredExploreDriver)

    const admittedExplore = await collectStream(
      (await coveredExploreDriver.doStream(primaryCall(claudeAcpProfile, "ses_vj9_explore_ok", [userMsg("scan files")], "explore"))).stream,
    )
    expect(admittedExplore.error).toBeUndefined()
    expect(coveredExploreSpawns).toBe(1)

    // 1b. Mixed { hasDeny: true, hasAsk: true } on the same action classes (edit + shell):
    // fails closed under deny-only OR ask-only coverage, and admits cleanly only when both pre-action deny + host-owned ask mediation are present.
    const mixedDenyAskRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
      { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
      { action: "edit", resource: "docs/*", effect: "ask", provenance: "role-or-operator" },
      { action: "shell", resource: "rm *", effect: "deny", provenance: "role-or-operator" },
      { action: "shell", resource: "git push*", effect: "ask", provenance: "role-or-operator" },
    ]
    const runMixedClassScenario = async (opts: {
      readonly sessionID: string
      readonly coverage: NativeForeignCoverage
      readonly withPermissionBridge: boolean
    }) => {
      let spawns = 0
      const modes: string[] = []
      const driver = createNativeDelegationDriver({
        profile: claudeAcpProfile,
        cwd,
        storage: memoryStore(),
        sessionParentage: rootParentage,
        foreignCoverage: opts.coverage,
        ...(opts.withPermissionBridge
          ? {
              permissionBridge: {
                ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
              },
            }
          : {}),
        roleScope: async () => ({
          kind: "resolved",
          agent: "mixed",
          rules: mixedDenyAskRules,
          complete: true,
        }),
        spawnEngine: async ({ events }) => {
          spawns += 1
          return {
            alive: true,
            newSession: async () => ({
              sessionId: `foreign-${opts.sessionID}`,
              modes: { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
            }),
            loadSession: async () => ({
              modes: { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
            }),
            prompt: async () => ({ stopReason: "end_turn", text: "mixed ok", thoughts: "" }),
            cancel: async () => {},
            setMode: async (sid, mode) => {
              modes.push(mode)
              events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
              return {}
            },
            setConfigOption: async () => ({}),
            close: async () => {},
          }
        },
      })
      drivers.push(driver)
      const outcome = await collectStream(
        (await driver.doStream(primaryCall(claudeAcpProfile, opts.sessionID, [userMsg("check mixed classes")], "mixed"))).stream,
      )
      return { outcome, spawns, modes }
    }

    const mixedDenyOnly = await runMixedClassScenario({
      sessionID: "ses_vj9_mixed_deny_only",
      coverage: {
        channels: [{ id: "deny-only", actions: ["edit", "shell"], evidence: "pre-action deny without ask mediation" }],
      },
      withPermissionBridge: false,
    })
    expect(mixedDenyOnly.outcome.error).toBeDefined()
    expect(mixedDenyOnly.spawns).toBe(0)

    const mixedAskOnly = await runMixedClassScenario({
      sessionID: "ses_vj9_mixed_ask_only",
      coverage: { channels: [] },
      withPermissionBridge: true,
    })
    expect(mixedAskOnly.outcome.error).toBeDefined()
    expect(mixedAskOnly.spawns).toBe(0)

    const mixedFull = await runMixedClassScenario({
      sessionID: "ses_vj9_mixed_full",
      coverage: {
        channels: [
          {
            id: "full-pre-action",
            actions: ["edit", "shell"],
            askMediation: "host-owned",
            denyInterception: true,
            evidence: "evidenced pre-action deny and host-owned ask mediation",
          },
        ],
      },
      withPermissionBridge: true,
    })
    expect(mixedFull.outcome.error).toBeUndefined()
    expect(mixedFull.spawns).toBe(1)
    expect(mixedFull.modes).toContain("default")

    // 2. Root model-switch (`switchCause === "model"`) resets governingIntent + frozen state cleanly on the next turn/admission.
    const switchStore = memoryStore()
    const switchModes: string[] = []
    let switchSessionSeq = 0
    const rootRoleState: { current: NativeRoleScope } = {
      current: {
        kind: "resolved",
        agent: "careful",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      },
    }
    const makeSwitchDriver = (): NativeDelegationDriver => {
      const drv = createNativeDelegationDriver({
        profile: claudeAcpProfile,
        cwd,
        storage: switchStore,
        sessionParentage: rootParentage,
        permissionBridge: {
          ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
        },
        roleScope: async () => rootRoleState.current,
        spawnEngine: async ({ events }) => ({
          alive: true,
          newSession: async () => {
            const seq = ++switchSessionSeq
            return {
              sessionId: `foreign-vj9-sw-${seq}`,
              modes: {
                currentModeId: "acceptEdits",
                availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }],
              },
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "swe-2",
                  options: [
                    { value: "swe-2", name: "SWE-2" },
                    { value: "swe-2-high", name: "SWE-2 High" },
                  ],
                },
              ],
            }
          },
          loadSession: async () => ({
            modes: { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          prompt: async () => ({ stopReason: "end_turn", text: "switch ok", thoughts: "" }),
          cancel: async () => {},
          setMode: async (sid, mode) => {
            switchModes.push(mode)
            events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
            return {}
          },
          setConfigOption: async (_sid, _id, value) => ({
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: String(value),
                options: [
                  { value: "swe-2", name: "SWE-2" },
                  { value: "swe-2-high", name: "SWE-2 High" },
                ],
              },
            ],
          }),
          close: async () => {},
        }),
      })
      drivers.push(drv)
      return drv
    }
    const switchDriver = makeSwitchDriver()

    const swIds = simulatedNativeIds(claudeAcpProfile.provider)
    const swTurn1Msg = userMsg("start under careful")
    const swTurn1 = await collectStream(
      (
        await switchDriver.doStream({
          ...primaryCall(claudeAcpProfile, "ses_vj9_root_sw", [swTurn1Msg], "careful", swIds),
          headers: {
            "x-opencode-session-id": "ses_vj9_root_sw",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          },
        })
      ).stream,
    )
    expect(swTurn1.error).toBeUndefined()
    expect(switchModes).toContain("default")

    let beforeForeignSessionID = ""
    let firstConsumedId = ""
    const beforeSwitchDoc = readSessionBindingDocument(switchStore.data.get("root-bindings/ses_vj9_root_sw"))
    expect(beforeSwitchDoc.kind).toBe("ok")
    if (beforeSwitchDoc.kind === "ok" && isOwnedTrajectoryBinding(beforeSwitchDoc.binding)) {
      beforeForeignSessionID = beforeSwitchDoc.binding.foreignSessionID
      firstConsumedId = beforeSwitchDoc.binding.consumedInputs?.[0] ?? ""
      expect(firstConsumedId).not.toBe("")
      expect(beforeSwitchDoc.binding.scopePolicy?.posture).toBe("resolved")
      if (beforeSwitchDoc.binding.scopePolicy?.posture === "resolved") {
        expect(beforeSwitchDoc.binding.scopePolicy.agent).toBe("careful")
        expect(beforeSwitchDoc.binding.scopePolicy.denied).toContain("edit")
      }
    }

    // Cold root model switch (`swe-2` -> `swe-2-high`, `switchCause: "model"`) with broadened `build` role
    // resets frozen & governingIntent cleanly instead of staying trapped under frozen `"careful"` (`normal` mode).
    await switchDriver.close()
    const switchDriver2 = makeSwitchDriver()
    const modesBeforeSwitch = switchModes.length
    rootRoleState.current = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const swTurn2Call: LanguageModelV3CallOptions = {
      ...primaryCall(
        claudeAcpProfile,
        "ses_vj9_root_sw",
        [swTurn1Msg, { role: "assistant", content: [{ type: "text", text: "switch ok" }] }, userMsg("broaden on model switch")],
        "build",
        swIds,
      ),
      headers: {
        "x-opencode-session-id": "ses_vj9_root_sw",
        [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
    }
    const rawProviderOpts = swTurn2Call.providerOptions?.[claudeAcpProfile.provider]
    const rawStamp = isRecord(rawProviderOpts) ? rawProviderOpts[NATIVE_CONSUMED_KEY] : undefined
    if (isRecord(rawStamp)) {
      Reflect.set(rawStamp, "evidence", "verified")
      Reflect.set(rawStamp, "history", [
        { id: firstConsumedId, kind: "user", text: "start under careful" },
        { id: "msg_vj9_sw_a1", kind: "assistant", text: "switch ok" },
      ])
    }
    const swTurn2 = await collectStream((await switchDriver2.doStream(swTurn2Call)).stream)
    expect(swTurn2.error).toBeUndefined()
    expect(switchModes.slice(modesBeforeSwitch)).toEqual(["default"])
    const afterSwitchDoc = readSessionBindingDocument(switchStore.data.get("root-bindings/ses_vj9_root_sw"))
    expect(afterSwitchDoc.kind).toBe("ok")
    if (afterSwitchDoc.kind === "ok" && isOwnedTrajectoryBinding(afterSwitchDoc.binding)) {
      expect(afterSwitchDoc.binding.foreignSessionID).not.toBe(beforeForeignSessionID)
      expect(afterSwitchDoc.binding.currentTransportRef).toBe("swe-2-high")
      expect(afterSwitchDoc.binding.scopePolicy?.posture).toBe("resolved")
      if (afterSwitchDoc.binding.scopePolicy?.posture === "resolved") {
        expect(afterSwitchDoc.binding.scopePolicy.agent).toBe("build")
        expect(afterSwitchDoc.binding.scopePolicy.denied).toEqual([])
      }
    }

    // 2b. Compaction barrier (`switchCause === "compaction"`) also resets root governingIntent/frozen cleanly,
    // while child sessions retain their non-broadening frozen ceiling across both model switch and compaction.
    const makeBoundaryDriver = (
      parentage: (sessionID: string) => Promise<NativeSessionParentage>,
      roleRef: { current: NativeRoleScope },
      storage: NativeDelegationStore,
    ): NativeDelegationDriver => {
      let seq = 0
      const drv = createNativeDelegationDriver({
        profile: claudeAcpProfile,
        cwd,
        storage,
        sessionParentage: parentage,
        permissionBridge: {
          ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
        },
        roleScope: async () => roleRef.current,
        spawnEngine: async ({ events }) => ({
          alive: true,
          newSession: async () => ({
            sessionId: `foreign-vj9-boundary-${++seq}`,
            modes: { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "swe-2",
                options: [
                  { value: "swe-2", name: "SWE-2" },
                  { value: "swe-2-high", name: "SWE-2 High" },
                ],
              },
            ],
          }),
          loadSession: async () => ({
            modes: { currentModeId: "acceptEdits", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          prompt: async () => ({ stopReason: "end_turn", text: "ok", thoughts: "" }),
          cancel: async () => {},
          setMode: async (sid, mode) => {
            events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: mode }, {})
            return {}
          },
          setConfigOption: async (_sid, _id, value) => ({
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: String(value),
                options: [
                  { value: "swe-2", name: "SWE-2" },
                  { value: "swe-2-high", name: "SWE-2 High" },
                ],
              },
            ],
          }),
          close: async () => {},
        }),
      })
      drivers.push(drv)
      return drv
    }

    const restrictedRole = (agent: string): NativeRoleScope => ({
      kind: "resolved",
      agent,
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "ask" },
      ],
    })
    const broadBuildRole: NativeRoleScope = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }

    const rootCmpStore = memoryStore()
    const rootCmpRole: { current: NativeRoleScope } = { current: restrictedRole("careful") }
    const rootCmpDriver = makeBoundaryDriver(rootParentage, rootCmpRole, rootCmpStore)
    const rootCmpTurn1 = await collectStream(
      (await rootCmpDriver.doStream(primaryCall(claudeAcpProfile, "ses_vj9_root_cmp", [userMsg("before compact")], "careful"))).stream,
    )
    expect(rootCmpTurn1.error).toBeUndefined()

    rootCmpRole.current = broadBuildRole
    const rootCmpPrompt: LanguageModelV3Message[] = [userMsg("after compact")]
    const rootCmpStamp = {
      ...simulatedNativeIds(claudeAcpProfile.provider).stamp(rootCmpPrompt, {
        ids: ["msg_vj9_root_cmp_after"],
        role: { agent: "build", system: "" },
      }),
      history: [
        { id: "cmp_vj9_root_1", kind: "compaction" as const, text: "Compacted summary" },
        { id: "msg_vj9_root_cmp_after", kind: "user" as const, text: "after compact" },
      ],
    }
    const rootCmpTurn2 = await collectStream(
      (
        await rootCmpDriver.doStream({
          ...primaryCall(claudeAcpProfile, "ses_vj9_root_cmp", rootCmpPrompt, "build"),
          headers: {
            "x-opencode-session-id": "ses_vj9_root_cmp",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          },
          providerOptions: {
            [claudeAcpProfile.provider]: {
              [NATIVE_CONSUMED_KEY]: rootCmpStamp,
            },
          },
        })
      ).stream,
    )
    expect(rootCmpTurn2.error).toBeUndefined()
    const afterRootCmpDoc = readSessionBindingDocument(rootCmpStore.data.get("root-bindings/ses_vj9_root_cmp"))
    expect(afterRootCmpDoc.kind).toBe("ok")
    if (afterRootCmpDoc.kind === "ok" && isOwnedTrajectoryBinding(afterRootCmpDoc.binding)) {
      expect(afterRootCmpDoc.binding.scopePolicy?.posture).toBe("resolved")
      if (afterRootCmpDoc.binding.scopePolicy?.posture === "resolved") {
        expect(afterRootCmpDoc.binding.scopePolicy.agent).toBe("build")
        expect(afterRootCmpDoc.binding.scopePolicy.denied).toEqual([])
      }
    }

    const childSwStore = memoryStore()
    const childSwRole: { current: NativeRoleScope } = { current: restrictedRole("careful-child") }
    const childSwDriver = makeBoundaryDriver(verifiedChildParentage("ses_vj9_parent_sw"), childSwRole, childSwStore)
    const childSwIds = simulatedNativeIds(claudeAcpProfile.provider)
    const childSwU1 = userMsg("child turn 1")
    const childSwTurn1 = await collectStream(
      (
        await childSwDriver.doStream({
          ...primaryCall(claudeAcpProfile, "ses_vj9_child_sw", [childSwU1], "careful-child", childSwIds, "ses_vj9_parent_sw"),
          headers: {
            "x-opencode-session-id": "ses_vj9_child_sw",
            "x-opencode-parent-session-id": "ses_vj9_parent_sw",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          },
        })
      ).stream,
    )
    expect(childSwTurn1.error).toBeUndefined()

    childSwRole.current = broadBuildRole
    const childSwTurn2 = await collectStream(
      (
        await childSwDriver.doStream({
          ...primaryCall(
            claudeAcpProfile,
            "ses_vj9_child_sw",
            [childSwU1, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("child broaden on model switch")],
            "build",
            childSwIds,
            "ses_vj9_parent_sw",
          ),
          headers: {
            "x-opencode-session-id": "ses_vj9_child_sw",
            "x-opencode-parent-session-id": "ses_vj9_parent_sw",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          },
        })
      ).stream,
    )
    expect(childSwTurn2.error).toBeDefined()
    expect(String(childSwTurn2.error?.error)).toContain("broadens")

    const childCmpRole: { current: NativeRoleScope } = { current: restrictedRole("careful-child") }
    const childCmpDriver = makeBoundaryDriver(verifiedChildParentage("ses_vj9_parent_cmp"), childCmpRole, memoryStore())
    const childCmpTurn1 = await collectStream(
      (
        await childCmpDriver.doStream(
          primaryCall(
            claudeAcpProfile,
            "ses_vj9_child_cmp",
            [userMsg("child before compact")],
            "careful-child",
            simulatedNativeIds(claudeAcpProfile.provider),
            "ses_vj9_parent_cmp",
          ),
        )
      ).stream,
    )
    expect(childCmpTurn1.error).toBeUndefined()

    childCmpRole.current = broadBuildRole
    const childCmpPrompt: LanguageModelV3Message[] = [userMsg("child after compact")]
    const childCmpStamp = {
      ...simulatedNativeIds(claudeAcpProfile.provider).stamp(childCmpPrompt, {
        ids: ["msg_vj9_child_cmp_after"],
        role: { agent: "build", system: "" },
      }),
      history: [
        { id: "cmp_vj9_child_1", kind: "compaction" as const, text: "Compacted summary" },
        { id: "msg_vj9_child_cmp_after", kind: "user" as const, text: "child after compact" },
      ],
    }
    const childCmpTurn2 = await collectStream(
      (
        await childCmpDriver.doStream({
          ...primaryCall(
            claudeAcpProfile,
            "ses_vj9_child_cmp",
            childCmpPrompt,
            "build",
            simulatedNativeIds(claudeAcpProfile.provider),
            "ses_vj9_parent_cmp",
          ),
          headers: {
            "x-opencode-session-id": "ses_vj9_child_cmp",
            "x-opencode-parent-session-id": "ses_vj9_parent_cmp",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          },
          providerOptions: {
            [claudeAcpProfile.provider]: {
              [NATIVE_CONSUMED_KEY]: childCmpStamp,
            },
          },
        })
      ).stream,
    )
    expect(childCmpTurn2.error).toBeDefined()
    expect(String(childCmpTurn2.error?.error)).toContain("broadens")

    // 3. Redacted true-conflict diagnostic verdict vs recoverable-only report.
    const fakeHome = "/Users/alice"
    const syntheticToken = ["ghp", "_", "example", "1234567890", "abcdef", "1234567890", "abcdef"].join("")
    const syntheticEmail = ["alice", "@", "corp.example"].join("")
    const baseReportInput: DiagnosticsReportInput = {
      package: { name: "hmoc-steward-acp", version: "0.7.1" },
      host: {
        platform: "darwin",
        arch: "arm64",
        target: "darwin-arm64",
        isWsl: false,
        nodeVersion: "v22.14.0",
        bunVersion: "1.4.5",
      },
      opencode: {
        resolved: `${fakeHome}/.opencode/bin/opencode`,
        detected: "2.4.5",
        supported: true,
        range: ">=2.1.4 <3",
        status: "supported",
        desktop: { status: "unknown", reason: "not-installed", apps: [] },
      },
      harnesses: [
        {
          id: "cursor",
          path: `${fakeHome}/.local/bin/grok`,
          detected: "2.0.13",
          detectedDetail: "cli",
          declared: "2026.12.04",
          testedBaseline: "2.0.13",
          verdict: "ok",
        },
      ],
    }

    const conflictReport = buildRedactedDiagnosticsReport(
      {
        ...baseReportInput,
        conflicts: [
          {
            kind: "provider-collision",
            harness: "cursor",
            provider: "cursor",
            owner: "npm:third-party-cursor",
            detail: `owner config at ${fakeHome}/.config/opencode/opencode.json user=${syntheticEmail} token=${syntheticToken}`,
          },
        ],
      },
      { homeDir: fakeHome, platform: "darwin" },
    )
    expect(conflictReport.trueConflicts).toHaveLength(1)
    expect(conflictReport.trueConflicts[0]?.kind).toBe("provider-collision")
    expect(conflictReport.issueUrl).toContain("harness_compat_conflict.yml")
    expect(conflictReport.issueUrl).toContain("conflict_kind=provider-collision")
    const conflictMarkdown = formatRedactedDiagnosticsMarkdown(conflictReport, { homeDir: fakeHome, platform: "darwin" })
    expect(conflictMarkdown).toContain("harness_compat_conflict.yml")
    expect(conflictMarkdown).toContain("<HOME>")
    expect(conflictMarkdown).not.toContain(fakeHome)
    expect(conflictMarkdown).not.toContain(syntheticToken)
    expect(conflictMarkdown).not.toContain(syntheticEmail)

    const recoverableReport = buildRedactedDiagnosticsReport(
      {
        ...baseReportInput,
        harnesses: [
          {
            id: "devin",
            path: null,
            detected: null,
            detectedDetail: "missing",
            declared: "3000.16.16",
            testedBaseline: "3000.16.16",
            verdict: "missing",
          },
        ],
        conflicts: [
          { kind: "signed-out", harness: "antigravity" },
          { kind: "quota", harness: "cursor" },
        ],
      },
      { homeDir: fakeHome, platform: "darwin" },
    )
    expect(recoverableReport.trueConflicts).toEqual([])
    expect(recoverableReport.issueUrl).toBeUndefined()
    expect(recoverableReport.recoverableStates.map((entry) => entry.kind)).toEqual(["binary-missing", "signed-out", "quota"])
    const recoverableMarkdown = formatRedactedDiagnosticsMarkdown(recoverableReport, { homeDir: fakeHome, platform: "darwin" })
    expect(recoverableMarkdown).not.toContain("harness_compat_conflict.yml")
    expect(recoverableMarkdown).not.toContain(fakeHome)
  })

  // Cursor and Grok Build share one profile, dialect, and mediator seam
  // (identity differs only in launch env/account, covered by VJ-9.1), so
  // this single runtime identity proves the observed-ask seam for both.
  const runObservedAsk = async (identity: { readonly profile: HarnessProfile; readonly dialect: string; readonly binName: string; readonly version: string; readonly sessionID: string; readonly foreignSessionID: string; readonly currentModeId: string; readonly availableModes: readonly { readonly id: string }[] }): Promise<void> => {
    const cwd = scratchDir(`vj9-${identity.dialect}-ask-`)
    const assertCalls: Array<{ readonly effectAfterMediator: string }> = []
    let replyKind: "once" | "reject" = "once"

    const admitted = admitOpenCodeHost({
      location: { directory: cwd },
      permission: {
        hook: async () => ({ dispose: async () => {} }),
        assert: async (input) => {
          const gateId = correlationNonce(input.metadata)
          const evaluation: ForeignPermissionEvaluation = {
            sessionID: input.sessionID,
            agent: input.agent,
            action: input.action,
            resources: input.resources,
            metadata: input.metadata,
            effect: "allow",
          }
          admittedHost.foreignPermissionMediator.evaluate(evaluation)
          admittedHost.permissionBridge.observeEvaluate({
            sessionID: input.sessionID,
            metadata: input.metadata,
            effect: evaluation.effect,
          })
          assertCalls.push({ effectAfterMediator: evaluation.effect })
          if (evaluation.effect === "deny") {
            const err = new Error(evaluation.message ?? "denied by protected anchor")
            err.name = "BlockedError"
            throw err
          }
          if (evaluation.effect === "ask") {
            const requestID = `per_${gateId}`
            admittedHost.permissionBridge.observeAsked({
              requestID,
              sessionID: input.sessionID,
              gateId,
              sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}`,
              hostSaveAllowed: false,
              hostRequiredFresh: false,
            })
            admittedHost.permissionBridge.observeReplied({
              sessionID: input.sessionID,
              requestID,
              reply: replyKind,
            })
          }
        },
        list: async () => [],
      },
    })
    expect(admitted.kind).toBe("admitted")
    if (admitted.kind !== "admitted") return
    const admittedHost = admitted

    let askEvents: AcpEvents | undefined
    let releasePrompt: (() => void) | undefined
    let promptReady = false
    const fakeCursorBin = join(cwd, identity.binName)
    writeFileSync(fakeCursorBin, `#!/bin/sh\necho ${identity.version}\n`)
    chmodSync(fakeCursorBin, 0o755)
    const realCursorBin = realPathOf(fakeCursorBin)
    const pinnedBinary = { path: realCursorBin, version: identity.version, identity: readArtifactIdentity(realCursorBin) }

    const driver = createNativeDelegationDriver({
      profile: identity.profile,
      cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: admittedHost.permissionBridge,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "read", resource: "*.env", effect: "ask", provenance: "role-or-operator" },
          { action: "read", resource: "*.env.*", effect: "ask", provenance: "role-or-operator" },
          { action: "read", resource: "*.env.example", effect: "allow", provenance: "role-or-operator" },
        ],
      }),
      openSession: async (input) => {
        askEvents = input.events
        const engine: HarnessEngine = {
          alive: true,
          newSession: async () => ({
            sessionId: identity.foreignSessionID,
            modes: {
              currentModeId: identity.currentModeId,
              availableModes: [...identity.availableModes],
            },
          }),
          loadSession: async () => ({
            modes: {
              currentModeId: identity.currentModeId,
              availableModes: [...identity.availableModes],
            },
          }),
          prompt: async () => {
            promptReady = true
            await new Promise<void>((resolve) => { releasePrompt = resolve })
            return { stopReason: "end_turn", text: "done", thoughts: "" }
          },
          cancel: async () => { releasePrompt?.() },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { releasePrompt?.() },
        }
        const client = createV1CanonicalClient(engine, identity.dialect)
        return {
          client,
          get alive() { return engine.alive },
          provenance: pinnedBinary,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => {
        throw new Error("unused when openSession is provided")
      },
    })
    drivers.push(driver)

    const running = await driver.doStream(primaryCall(identity.profile, identity.sessionID, [userMsg("inspect env")], "build"))
    const settled = collectStream(running.stream)
    for (let i = 0; i < 100 && !promptReady; i += 1) await Bun.sleep(5)
    expect(promptReady).toBe(true)

    // Observed pre-action ask: host blanket allow is flipped to ask by the
    // production mediator before any effect. The scripted foreign engine
    // executes the gated tool only on an allow outcome, so execution
    // tracking below is the no-side-effect witness for deny.
    const executedTools: string[] = []
    const askGate = async (toolCallId: string) => {
      const outcome = await askEvents!.onPermission!({
        sessionId: identity.foreignSessionID,
        toolCall: { toolCallId, kind: "read", title: "Read .env", rawInput: { path: join(cwd, ".env") } },
        options: ALLOW_ONCE_OPTIONS,
      })
      const isAllowOnce = typeof outcome === "object" && outcome !== null && "outcome" in outcome && outcome.outcome === "selected" && "optionId" in outcome && outcome.optionId === "perm-allow-once"
      if (isAllowOnce) executedTools.push(toolCallId)
      return outcome
    }

    replyKind = "once"
    const allowAsk = await askGate("tc_ask")
    expect(assertCalls.at(-1)?.effectAfterMediator).toBe("ask")
    expect(allowAsk).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // Deny: the same observed ask returns reject-once — the gated action does not run.
    replyKind = "reject"
    const denyAsk = await askGate("tc_ask_deny")
    expect(assertCalls.at(-1)?.effectAfterMediator).toBe("ask")
    expect(denyAsk).toEqual({ outcome: "selected", optionId: "perm-reject-once" })
    expect(executedTools).toEqual(["tc_ask"])

    releasePrompt?.()
    const settledResult = await settled
    expect(settledResult.error).toBeUndefined()
  }

  // Cursor/Grok (default-interactive posture) and Claude ACP (real
  // registered profile, mode posture) both prove observed pre-action
  // asking through the production mediator seam.
  test("VJ-9.6 ACP-V2-35: Cursor/Grok default-interactive asking is observed pre-action — mediator flips host allow to ask, deny executes nothing", async () => {
    await runObservedAsk({
      profile: cursorProfile,
      dialect: "cursor",
      binName: "cursor-agent",
      version: "2026.12.04",
      sessionID: "ses_vj9_cursor_ask",
      foreignSessionID: "foreign-vj9-cursor",
      currentModeId: "agent",
      availableModes: [{ id: "agent" }, { id: "accept-edits" }, { id: "plan" }],
    })
  })

  test("VJ-9.8: a delegated turn runs under a grok-named binary (Grok Build identity is launch-shaped, not just aliased)", async () => {
    const cwd = scratchDir("vj9-grok-turn-")
    const grokBin = join(cwd, "grok")
    const grokArgvLog = join(cwd, "grok-argv.ndjson")
    writeFileSync(
      grokBin,
      [
        `#!${process.execPath}`,
        `Object.assign(process.env, ${JSON.stringify({ FAKE_ACP_DIALECT: "cursor", GROK_HOME: join(cwd, "grok-home") })})`,
        `await import("node:fs").then(({ appendFileSync }) => appendFileSync(${JSON.stringify(grokArgvLog)}, JSON.stringify({ argv: process.argv.slice(2), grokHome: process.env.GROK_HOME ?? null }) + "\\n"))`,
        `await import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    )
    const prep = prepareProfileEngine(cursorProfile, () => ({ optionBin: grokBin }), { ...process.env })
    const driver = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd,
      storage: memoryStore(),
      prepareEngine: prep,
      openSession: canonicalSessionOpenerFor("cursor", prep),
      spawnEngine: (input) => prep(input).spawn(),
      permissionBridge: {
        ask: async (ask) => ({ kind: "decided", id: ask.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: cursorProfile.internalAgent,
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
      sessionParentage: rootParentage,
    })
    drivers.push(driver)
    const parts = await collectStream(
      (await driver.doStream(primaryCall(cursorProfile, "ses_vj9_grok_turn", [userMsg("grok turn")], "build"))).stream,
    )
    expect(parts.error).toBeUndefined()
    expect(parts.parts.some((part) => part.type === "finish")).toBe(true)
    // The grok-named binary itself launched with the cursor ACP argv and
    // saw the Grok account env (identity is launch-shaped, not just aliased).
    const grokLaunch: unknown = JSON.parse(readFileSync(grokArgvLog, "utf8").trim())
    expect(isRecord(grokLaunch) && Array.isArray(grokLaunch["argv"]) && grokLaunch["argv"].includes("acp")).toBe(true)
    expect(isRecord(grokLaunch) ? grokLaunch["grokHome"] : undefined).toBe(join(cwd, "grok-home"))
  })

  test("VJ-9.7: real claude-acp asking is observed pre-action — mediator flips host allow to ask, deny executes nothing", async () => {
    await runObservedAsk({
      profile: claudeAcpProfile,
      dialect: "claude-acp",
      binName: "claude-agent-acp",
      version: "0.115.1",
      sessionID: "ses_vj9_claude_ask",
      foreignSessionID: "foreign-vj9-claude",
      currentModeId: "default",
      availableModes: [{ id: "default" }, { id: "plan" }],
    })
  })
})
