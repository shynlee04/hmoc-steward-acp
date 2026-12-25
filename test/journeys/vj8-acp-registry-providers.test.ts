import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, type AcpEvents, type SessionUpdate, type UpdateMeta, type WireObservation } from "../../src/acp"
import { readArtifactIdentity, realPathOf } from "../../src/cross-os-platform"
import { registerContextReplay } from "../../src/delegation/context-replay"
import { registerHarnessDelegation } from "../../src/delegation/native-registration"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../../src/engine-launch"
import type { HarnessEngine } from "../../src/engine-port"
import { antigravityProfile } from "../../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  RUNTIME_PROFILES,
} from "../../src/harness-profile"
import { canonicalSessionOpenerFor } from "../../src/harnesses/registry"
import { createV1CanonicalClient } from "../../src/harnesses/v1-session"
import { NATIVE_DELEGATION_KIND_HEADER } from "../../src/opencode/provider-adapter"
import { FAKE_BIN } from "../support/engine"
import { simulatedNativeIds } from "../support/native-inputs"
import { hostStorage, pluginHostDouble } from "../support/plugin-host"
import { isRecord } from "./support"

const tempDirs: string[] = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const FAKE_LAUNCHED = realPathOf(FAKE_BIN)
const FAKE_STAMP = { path: FAKE_LAUNCHED, version: null, identity: readArtifactIdentity(FAKE_LAUNCHED) }

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const EXPECTED_DIALECT_AGENT_INFO = {
  devin: { name: "fake-devin", title: "Fake Devin", version: "0.0.0-fake" },
  antigravity: { name: "antigravity-acp", title: "Antigravity", version: "0.0.0-agy" },
  "claude-acp": { name: "claude-agent-acp", title: "Claude Agent ACP", version: "0.118.1" },
  cursor: { name: "cursor-agent-acp", title: "Cursor", version: "2026.12.10" },
  "github-copilot": { name: "github-copilot-acp", title: "GitHub Copilot", version: "1.0.129" },
} as const

describe("VJ-8 ACP registry multi-harness vertical slice (devin, antigravity, claude-acp, cursor, github-copilot)", () => {
  test("fake agentInfo versions match RUNTIME_PROFILES acpVersion pins", () => {
    const byId = new Map(RUNTIME_PROFILES.map((p) => [p.id, p] as const))
    expect(byId.get("claude-acp")).toBe(claudeAcpProfile)
    expect(byId.get("cursor")).toBe(cursorProfile)
    expect(byId.get("github-copilot")).toBe(githubCopilotProfile)
    expect(byId.get("antigravity")).toBe(antigravityProfile)
    expect(byId.get("devin")).toBe(devinProfile)

    expect<string | undefined>(claudeAcpProfile.launch.acpVersion).toBe(EXPECTED_DIALECT_AGENT_INFO["claude-acp"].version)
    expect<string | undefined>(cursorProfile.launch.acpVersion).toBe(EXPECTED_DIALECT_AGENT_INFO.cursor.version)
    expect<string | undefined>(githubCopilotProfile.launch.acpVersion).toBe(EXPECTED_DIALECT_AGENT_INFO["github-copilot"].version)
    expect(antigravityProfile.launch.acpVersion).toBe("1.4.3")
    expect(devinProfile.launch.acpVersion).toBeUndefined()
  })

  for (const harnessId of ["devin", "antigravity", "claude-acp", "cursor", "github-copilot"] as const) {
    test(`${harnessId} completes, streams dialect tool_call + usage_update + subagent/compaction contract`, async () => {
      const profile = RUNTIME_PROFILES.find((p) => p.id === harnessId)
      expect(profile).toBeDefined()
      if (profile === undefined) throw new Error(`missing profile for ${harnessId}`)

      const cwd = makeTempDir(`vj8-${harnessId}-`)
      const seenUpdates: Array<{ readonly sessionId: string; readonly update: SessionUpdate; readonly meta: UpdateMeta }> = []
      const seenObservations: WireObservation[] = []
      const seenNotifications: Array<{ readonly method: string; readonly params: unknown }> = []

      // 1. Canonical opener spawning test/fake-acp.ts over real stdio JSON-RPC with each harness's explicit dialect.
      const prepareFakeAcp = (input: EngineLaunchInput): PreparedEngineLaunch => {
        const clientCapabilities = {
          fs: {
            readTextFile: input.clientCapabilities?.fs?.readTextFile === true,
            writeTextFile: input.clientCapabilities?.fs?.writeTextFile === true,
          },
          ...(input.clientCapabilities?.plan === undefined ? {} : { plan: input.clientCapabilities.plan }),
          ...(input.clientCapabilities?.subagents === undefined ? {} : { subagents: input.clientCapabilities.subagents }),
        }
        return {
          acpBinaryProvenance: FAKE_STAMP,
          clientCapabilities,
          foreignCoverage: { channels: [], notes: [] },
          spawn: () =>
            Acp.spawn({
              argv: [FAKE_BIN, "acp"],
              cwd: input.cwd,
              autoApprove: true,
              requestTimeoutMs: 5_000,
              dialect: profile.dialect,
              clientCapabilities,
              events: input.events,
              env: {
                FAKE_ACP_SCENARIO: "basic",
                FAKE_ACP_DIALECT: harnessId,
                FAKE_ACP_SUBAGENTS: "1",
                FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
              },
            }),
        }
      }

      const opener = canonicalSessionOpenerFor(harnessId, prepareFakeAcp)
      expect(opener).toBeFunction()
      if (opener === undefined) throw new Error(`missing opener for ${harnessId}`)

      const session = await opener({
        cwd,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, subagents: true },
        events: {
          onUpdate: (sessionId, update, meta) => {
            seenUpdates.push({ sessionId, update, meta })
          },
          onObservation: (observation) => {
            seenObservations.push(observation)
          },
          onNotification: (method, params) => {
            seenNotifications.push({ method, params })
          },
        },
      })

      try {
        expect(session.alive).toBe(true)
        expect(session.capabilities?.initialized?.agentInfo).toEqual(EXPECTED_DIALECT_AGENT_INFO[harnessId])

        const created = await session.client.newSession({ cwd })
        expect(created.sessionId).toBeTruthy()

        const dispatch = await session.client.prompt({
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "u1" }],
        })
        expect(dispatch.kind).toBe("dispatched")

        const settlement = await session.client.settleTurn(created.sessionId)
        expect(settlement.state).toBe("idle")
        expect(settlement.stopReason).toBe("end_turn")
        if ("observation" in settlement) {
          expect(settlement.observation?.text).toContain("pong: u1")
        }

        const toolCallEntry = seenUpdates.find(
          (entry) => entry.update.sessionUpdate === "tool_call" && entry.update.toolCallId === "call-fake-1",
        )
        expect(toolCallEntry).toBeDefined()
        if (toolCallEntry === undefined) throw new Error(`missing tool_call update for ${harnessId}`)
        const decodedToolFacts = profile.dialect.toolFacts?.({
          name: toolCallEntry.meta.toolName,
          kind: toolCallEntry.update.kind,
          title: toolCallEntry.update.title,
          rawInput: toolCallEntry.update.rawInput,
        })
        const resolvedToolRole =
          decodedToolFacts?.toolRole ??
          (toolCallEntry.meta.toolName === undefined ? undefined : profile.dialect.toolRole?.(toolCallEntry.meta.toolName))
        expect(decodedToolFacts?.command).toBe("echo u1")

        if (harnessId === "devin") {
          expect(resolvedToolRole).toBe("shell")
          expect(toolCallEntry.meta.toolName).toBe("exec")
          expect(toolCallEntry.meta.commandNames).toEqual(["echo"])
        } else if (harnessId === "antigravity") {
          // Antigravity strips all vendor _meta keys on ACP updates; command decodes from rawInput and ACP kind is "execute".
          expect(resolvedToolRole).toBeUndefined()
          expect(toolCallEntry.update.kind).toBe("execute")
          expect(toolCallEntry.meta.toolName).toBeUndefined()
          expect(toolCallEntry.meta.commandNames).toBeUndefined()
        } else if (harnessId === "claude-acp") {
          expect(resolvedToolRole).toBe("shell")
          expect(toolCallEntry.meta.toolName).toBe("Bash")
        } else if (harnessId === "cursor") {
          expect(resolvedToolRole).toBe("shell")
          expect(toolCallEntry.meta.toolName).toBeUndefined()
          expect(isRecord(toolCallEntry.update.rawInput) ? toolCallEntry.update.rawInput["_toolName"] : undefined).toBe("shell")
        } else if (harnessId === "github-copilot") {
          expect(resolvedToolRole).toBe("shell")
          expect(toolCallEntry.meta.toolName).toBe("bash")
          expect(seenObservations).toEqual([])
          const copilotEvents = seenNotifications.flatMap((entry) => {
            if (entry.method !== "github.com/copilot/sessionEvent" || !isRecord(entry.params)) return []
            return [entry.params]
          })
          expect(
            copilotEvents.find((params) => params.type === "tool.execution_start"),
          ).toMatchObject({
            type: "tool.execution_start",
            sessionId: created.sessionId,
            data: { toolCallId: "call-fake-1", toolName: "bash" },
          })
        }

        const subagentStarted = seenUpdates.find((entry) => entry.meta.subagentStarted?.agentId === "sub-1")?.meta.subagentStarted
        const subagentCompleted = seenUpdates.find((entry) => entry.meta.subagentCompleted?.agentId === "sub-1")?.meta.subagentCompleted
        if (harnessId === "antigravity") {
          // Contrast: Antigravity exposes zero ACP wire subagent frames (detached children come from disk watchers).
          expect(subagentStarted).toBeUndefined()
          expect(subagentCompleted).toBeUndefined()
        } else {
          expect(subagentStarted).toMatchObject({ agentId: "sub-1", title: "Scout the repo" })
          expect(subagentCompleted).toMatchObject({ agentId: "sub-1", success: true })
          if (harnessId === "cursor") {
            expect(subagentStarted?.model).toBe("composer-1")
            expect(subagentCompleted?.summary).toBe("3 modules mapped")
            expect(seenUpdates.some((entry) => entry.update.sessionUpdate === "subagent_spawned")).toBe(true)
            expect(seenUpdates.some((entry) => entry.update.sessionUpdate === "subagent_state_update")).toBe(true)
            expect(
              seenUpdates.some(
                (entry) =>
                  entry.sessionId === "sub-1" &&
                  entry.update.sessionUpdate === "tool_call" &&
                  entry.update.toolCallId === "sub-call-1",
              ),
            ).toBe(true)
          } else {
            expect(seenUpdates.some((entry) => entry.meta.subagentParent === "sub-1")).toBe(true)
            if (harnessId === "claude-acp") {
              expect(subagentCompleted?.summary).toBe("3 modules mapped")
              expect(seenUpdates.some((entry) => entry.update.sessionUpdate === "subagent_update")).toBe(true)
              expect(
                seenUpdates.some(
                  (entry) =>
                    entry.update.sessionUpdate === "tool_call" &&
                    entry.update.toolCallId === "sub-call-1" &&
                    entry.meta.subagentParent === "sub-1" &&
                    entry.meta.toolName === "Read",
                ),
              ).toBe(true)
            } else if (harnessId === "github-copilot") {
              expect(subagentCompleted?.summary).toBe("3 modules mapped")
              expect(
                seenUpdates.some(
                  (entry) =>
                    entry.update.sessionUpdate === "tool_call" &&
                    entry.update.toolCallId === "sub-call-1" &&
                    entry.meta.subagentParent === "sub-1" &&
                    entry.meta.toolName === "view",
                ),
              ).toBe(true)
              const copilotEvents = seenNotifications.flatMap((entry) => {
                if (entry.method !== "github.com/copilot/sessionEvent" || !isRecord(entry.params)) return []
                return [entry.params]
              })
              expect(
                copilotEvents.some(
                  (params) =>
                    params.type === "subagent.started" &&
                    isRecord(params.data) &&
                    params.data.agentId === "sub-1",
                ),
              ).toBe(true)
              expect(
                copilotEvents.some(
                  (params) =>
                    params.type === "subagent.completed" &&
                    isRecord(params.data) &&
                    params.data.agentId === "sub-1" &&
                    params.data.success === true,
                ),
              ).toBe(true)
            }
          }
        }

        const usageEntry = seenUpdates.find((entry) => entry.update.sessionUpdate === "usage_update")
        expect(usageEntry).toBeDefined()
        if (usageEntry === undefined) throw new Error(`missing usage_update for ${harnessId}`)
        expect(usageEntry.update["used"]).toBe(1234)
        expect(usageEntry.update["size"]).toBe(262000)
        if (harnessId === "cursor" || harnessId === "antigravity") {
          expect(usageEntry.meta.inputTokens).toBeUndefined()
          expect(usageEntry.meta.outputTokens).toBeUndefined()
        } else {
          expect(usageEntry.meta.inputTokens).toBe(1100)
          expect(usageEntry.meta.outputTokens).toBe(134)
        }
      } finally {
        await session.close()
      }

      // 2. Synced /compact behavior through registerHarnessDelegation across each R5 harness.
      const storage = hostStorage()
      const sessionID = `ses_vj8_${harnessId}`
      const host = pluginHostDouble({ storage, directory: cwd })
      Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
        id,
        permissions: [],
        model: { providerID: profile.provider, id: profile.sentinelModel },
      }))
      Reflect.set(host.context.session, "context", async () => [{ id: "msg_1", type: "user", text: "inspect repo" }])

      let capturedEvents: AcpEvents | undefined
      const sentPrompts: string[] = []
      const engine: HarnessEngine = {
        alive: true,
        newSession: async () => ({
          sessionId: `${harnessId}-compact-1`,
          modes: {
            availableModes: [{ id: profile.delegatedMode, name: profile.delegatedMode }],
            currentModeId: profile.delegatedMode,
          },
        }),
        loadSession: async () => ({
          modes: {
            availableModes: [{ id: profile.delegatedMode, name: profile.delegatedMode }],
            currentModeId: profile.delegatedMode,
          },
        }),
        prompt: async (sid, content) => {
          const text = typeof content === "string"
            ? content
            : content.flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("")
          sentPrompts.push(text)
          if (text === "/compact") {
            capturedEvents?.onUpdate?.(
              sid,
              { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: `${harnessId} compacted. ` } },
              {},
            )
            capturedEvents?.onUpdate?.(
              sid,
              { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed", summary: `${harnessId} summary` },
              {},
            )
            return { text: "", thoughts: "", stopReason: "end_turn" }
          }
          if (harnessId !== "antigravity") {
            capturedEvents?.onUpdate?.(
              sid,
              { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] },
              {},
            )
          }
          capturedEvents?.onUpdate?.(
            sid,
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${harnessId}` } },
            {},
          )
          return { text: `ok:${harnessId}`, thoughts: "", stopReason: "end_turn" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }

      const replayDisposables = await registerContextReplay(host.context)
      const reg = await registerHarnessDelegation({
        ctx: host.context,
        pluginId: `test-vj8-${harnessId}`,
        profile,
        openSession: async (input: EngineLaunchInput) => {
          capturedEvents = input.events
          const client = createV1CanonicalClient(engine, harnessId)
          return {
            client,
            get alive() { return engine.alive },
            provenance: FAKE_STAMP,
            capabilities: {
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
              initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            },
            close: client.close,
          }
        },
        spawnEngine: async () => {
          throw new Error("unused")
        },
      })
      cleanups.push(async () => {
        await reg.driver.close()
        for (const d of reg.disposables) await d.dispose()
        for (const d of replayDisposables) await d.dispose()
      })

      const stamp = simulatedNativeIds(profile.provider)
      const reader = (
        await reg.language.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "inspect repo" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream.getReader()
      while (!(await reader.read()).done) {}

      const compactionHook = host.sessionHooks.find(
        (hook) => hook.name === "compaction" && isRecord(hook.options) && hook.options["providerID"] === profile.provider,
      )
      expect(compactionHook).toBeDefined()
      const compactEvent: {
        sessionID: string
        agent: string
        model: { providerID: string; id: string }
        kind: string
        system: unknown[]
        messages: unknown[]
        options: Record<string, unknown>
        tools: Record<string, unknown>
        result?: Record<string, unknown>
      } = {
        sessionID,
        agent: "build",
        model: { providerID: profile.provider, id: profile.sentinelModel },
        kind: "compaction",
        system: [],
        messages: [{ role: "user", content: [{ type: "text", text: "inspect repo" }] }],
        options: {},
        tools: {},
        result: undefined,
      }
      await compactionHook!.callback(compactEvent)
      if (harnessId === "antigravity") {
        // Contrast: Antigravity exposes no /compact command or native compaction -> falls back to Steward bound checkpoint fold (never "foreign-synced").
        expect(sentPrompts).not.toContain("/compact")
        expect(compactEvent.result).toMatchObject({
          metadata: {
            source: "native-delegation",
            fold: "bound",
          },
        })
      } else {
        expect(sentPrompts).toContain("/compact")
        expect(compactEvent.result).toEqual({
          summary: `${harnessId} summary`,
          metadata: {
            source: "native-delegation",
            fold: "foreign-synced",
            foreignSessionID: `${harnessId}-compact-1`,
            stewardCompaction: {
              mode: "in-place",
              harness: harnessId,
              foreignSessionID: `${harnessId}-compact-1`,
            },
          },
        })
      }
    })
  }
})
