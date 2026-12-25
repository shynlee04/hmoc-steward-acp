import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, type SessionUpdate, type UpdateMeta } from "../src/acp"
import { extractSessionCatalog } from "../src/core/discovery"
import { realPathOf } from "../src/cross-os-platform"
import type { HarnessProfile } from "../src/harness-profile-types"
import { antigravityProfile } from "../src/harnesses/antigravity"
import { claudeAcpProfile } from "../src/harnesses/claude-acp"
import { cursorProfile } from "../src/harnesses/cursor"
import { devinProfile } from "../src/harnesses/devin"
import { githubCopilotProfile } from "../src/harnesses/github-copilot"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  runSyncedCompaction,
} from "../src/opencode/provider-adapter"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

const scratchDir = (prefix: string): string => {
  const dir = realPathOf(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const text = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
  const errorPart = parts.find((p) => p.type === "error")
  const errorText = errorPart?.type === "error" ? String(errorPart.error) : ""
  return { parts, text, errorPart, errorText }
}

interface ProviderRowSpec {
  readonly profile: HarnessProfile
  readonly modeId: string
  readonly modelA: string
  readonly modelB: string
  readonly effortOptionId?: string
  readonly effortA?: string
  readonly effortB?: string
  readonly selectedSwitchRef: string
  readonly unadvertisedModel: string
  readonly compactCapability: "acp-native" | "slash-command"
}

const FIVE_PROVIDER_ROWS: readonly ProviderRowSpec[] = [
  {
    profile: devinProfile,
    modeId: "accept-edits",
    modelA: "swe-2.0",
    modelB: "swe-2.1",
    effortOptionId: "thought_level",
    effortA: "medium",
    effortB: "high",
    selectedSwitchRef: "swe-2.1#high",
    unadvertisedModel: "swe-9.9-missing",
    compactCapability: "slash-command",
  },
  {
    profile: antigravityProfile,
    modeId: antigravityProfile.delegatedMode,
    modelA: "gemini-4-neon",
    modelB: "gemini-4-hydrogen",
    effortOptionId: "thinking_level",
    effortA: "high",
    effortB: "xhigh",
    selectedSwitchRef: "gemini-4-hydrogen#xhigh",
    unadvertisedModel: "gemini-99-missing",
    compactCapability: "slash-command",
  },
  {
    profile: claudeAcpProfile,
    modeId: "default",
    modelA: "claude-sonnet-4-6",
    modelB: "claude-opus-4-6",
    effortOptionId: "effort",
    effortA: "medium",
    effortB: "high",
    selectedSwitchRef: "claude-opus-4-6#high",
    unadvertisedModel: "claude-99-missing",
    compactCapability: "slash-command",
  },
  {
    profile: cursorProfile,
    modeId: "agent",
    modelA: "claude-4.5-sonnet[thinking=medium]",
    modelB: "claude-4.5-sonnet[thinking=high,context=1m]",
    selectedSwitchRef: "claude-4.5-sonnet[thinking=high,context=1m]",
    unadvertisedModel: "cursor-99-missing[x=1]",
    compactCapability: "acp-native",
  },
  {
    profile: githubCopilotProfile,
    modeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    modelA: "gpt-5.2",
    modelB: "claude-sonnet-4.6",
    effortOptionId: "reasoning_effort",
    effortA: "medium",
    effortB: "high",
    selectedSwitchRef: "claude-sonnet-4.6#high",
    unadvertisedModel: "copilot-99-missing",
    compactCapability: "slash-command",
  },
]

interface MatrixPeerOptions {
  readonly protocolVersion?: number
  readonly loadSession?: boolean
  readonly compactCapability?: "acp-native" | "slash-command" | "none"
  readonly slowForCancel?: boolean
  readonly emitToolAndChild?: boolean
}

const writeMatrixPeer = (filePath: string, row: ProviderRowSpec, opts: MatrixPeerOptions): string => {
  mkdirSync(dirname(filePath), { recursive: true })
  const proto = opts.protocolVersion ?? 1
  const loadSession = opts.loadSession ?? true
  const compactCap = opts.compactCapability ?? "none"
  const slowForCancel = opts.slowForCancel ?? false
  const emitToolAndChild = opts.emitToolAndChild ?? false
  const lines = [
    `#!${process.execPath}`,
    `import { createInterface } from "node:readline"`,
    `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
    `let model = ${JSON.stringify(row.modelA)}`,
    `let effort = ${JSON.stringify(row.effortA ?? "")}`,
    `const effortOptId = ${JSON.stringify(row.effortOptionId ?? "")}`,
    `const configOptions = () => [`,
    `  { id: "model", category: "model", type: "select", currentValue: model, options: [{ value: ${JSON.stringify(row.modelA)}, name: "Model A" }, { value: ${JSON.stringify(row.modelB)}, name: "Model B" }] },`,
    `  ...(effortOptId ? [{ id: effortOptId, category: "thought_level", type: "select", currentValue: effort, options: [{ value: ${JSON.stringify(row.effortA ?? "medium")}, name: "Effort A" }, { value: ${JSON.stringify(row.effortB ?? "high")}, name: "Effort B" }] }] : []),`,
    `]`,
    `let activePromptId = null`,
    `let cancelCount = 0`,
    `let promptCount = 0`,
    `let seq = 0`,
    `createInterface({ input: process.stdin }).on("line", (line) => {`,
    `  if (!line.trim()) return`,
    `  const m = JSON.parse(line)`,
    `  if (m.method === "initialize") {`,
    `    const agentCapabilities = {`,
    `      loadSession: ${loadSession},`,
    ...(compactCap === "acp-native" ? [`      sessionCapabilities: { compaction: { method: "session/compact" } },`] : []),
    `    }`,
    `    return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: ${proto}, agentCapabilities, agentInfo: { name: ${JSON.stringify(row.profile.id)}, version: "1.0.0" } } })`,
    `  }`,
    `  if (m.method === "session/new") {`,
    `    const sid = "fses_${row.profile.id}_" + (++seq)`,
    `    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, modes: { currentModeId: ${JSON.stringify(row.modeId)}, availableModes: [{ id: ${JSON.stringify(row.modeId)}, name: "Primary" }] }, configOptions: configOptions() } })`,
    ...(compactCap === "slash-command"
      ? [`    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact session" }] } } })`]
      : []),
    `    return`,
    `  }`,
    `  if (m.method === "session/load") {`,
    `    send({ jsonrpc: "2.0", id: m.id, result: { modes: { currentModeId: ${JSON.stringify(row.modeId)}, availableModes: [{ id: ${JSON.stringify(row.modeId)}, name: "Primary" }] }, configOptions: configOptions() } })`,
    ...(compactCap === "slash-command"
      ? [`    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact session" }] } } })`]
      : []),
    `    return`,
    `  }`,
    `  if (m.method === "session/set_config_option") {`,
    `    if (m.params.configId === "model") {`,
    `      if (m.params.value !== ${JSON.stringify(row.modelA)} && m.params.value !== ${JSON.stringify(row.modelB)}) {`,
    `        return send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "unsupported model: " + m.params.value } })`,
    `      }`,
    `      model = m.params.value`,
    `    } else if (effortOptId && m.params.configId === effortOptId) {`,
    `      effort = m.params.value`,
    `    }`,
    `    return send({ jsonrpc: "2.0", id: m.id, result: { configOptions: configOptions() } })`,
    `  }`,
    `  if (m.method === "session/compact") {`,
    `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "compaction_update", status: "completed", summary: "native-compact-${row.profile.id}" } } })`,
    `    return send({ jsonrpc: "2.0", id: m.id, result: { summary: "native-compact-${row.profile.id}" } })`,
    `  }`,
    `  if (m.method === "session/cancel") {`,
    `    cancelCount += 1`,
    `    if (activePromptId !== null) {`,
    `      const id = activePromptId`,
    `      activePromptId = null`,
    `      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } })`,
    `    }`,
    `    return`,
    `  }`,
    `  if (m.method === "session/prompt") {`,
    `    promptCount += 1`,
    `    const sid = m.params.sessionId`,
    `    const text = m.params.prompt[0]?.text ?? ""`,
    `    if (text === "/compact") {`,
    `      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slash-compact-${row.profile.id}" } } } })`,
    `      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
    `    }`,
    `    if (${slowForCancel}) {`,
    `      activePromptId = m.id`,
    `      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } } })`,
    `      return`,
    `    }`,
    ...(emitToolAndChild
      ? [
          `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_${row.profile.id}_1", kind: "read", title: "Read README", status: "in_progress", rawInput: { path: "README.md" } } } })`,
          `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_${row.profile.id}_1", kind: "read", title: "Read README", status: "completed", rawInput: { path: "README.md" }, rawOutput: { output: "readme-bytes" } } } })`,
          `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "subagent_update", sessionId: "child_${row.profile.id}_1", title: "Helper", state: { state: "running" } } } })`,
          `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "subagent_update", sessionId: "child_${row.profile.id}_1", state: { state: "completed" }, summary: "child-ok" } } })`,
        ]
      : []),
    `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + model + ":" + (effort || "none") + ":p" + promptCount } } } })`,
    `    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
    `  }`,
    `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
    `})`,
  ]
  writeFileSync(filePath, lines.join("\n") + "\n", { mode: 0o755 })
  chmodSync(filePath, 0o755)
  return filePath
}

describe("ACP-V2-70 Plan 16 Five-Provider Acceptance Matrix (G_SPI-owned cells)", () => {
  expect(FIVE_PROVIDER_ROWS.map((r) => r.profile.id)).toEqual([
    "devin",
    "antigravity",
    "claude-acp",
    "cursor",
    "github-copilot",
  ])

  for (const row of FIVE_PROVIDER_ROWS) {
    describe(`Provider row: ${row.profile.id}`, () => {
      test("Cell 1 (Discovery, auth & restrictions): zero-prompt discovery, strict protocolVersion=1, and uncovered-role refusal before prompt", async () => {
        const dir = scratchDir(`acp-v2-70-5r-c1-${row.profile.id}-`)
        const goodPeer = writeMatrixPeer(join(dir, "good.mjs"), row, {})
        const badProtoPeer = writeMatrixPeer(join(dir, "bad-proto.mjs"), row, { protocolVersion: 2 })

        // 1a. Strict runtime initialize refuses protocolVersion !== 1.
        await expect(
          Acp.spawn({ argv: [badProtoPeer], cwd: dir, autoApprove: false, dialect: row.profile.dialect }),
        ).rejects.toThrow(/selected protocol 2|offered protocol 1/i)

        // 1b. Zero-prompt discovery observes models/modes with zero session/prompt frames.
        let promptFrames = 0
        const acp = await Acp.spawn({ argv: [goodPeer], cwd: dir, autoApprove: false, dialect: row.profile.dialect })
        cleanups.push(() => acp.close())
        const origPrompt = acp.prompt.bind(acp)
        acp.prompt = (sid, content, signal) => {
          promptFrames += 1
          return origPrompt(sid, content, signal)
        }
        const created = await acp.newSession(dir)
        const snap = extractSessionCatalog(created, "2026-12-24T12:00:00.000Z")
        expect(promptFrames).toBe(0)
        expect(snap.sessionAuthVerified).toBe(true)
        expect(snap.models).toEqual([row.modelA, row.modelB])

        // 1c. Uncovered restricted role (read: deny, zero trusted QualificationReceipt) refuses BEFORE session/prompt.
        let restrictedPrompts = 0
        const restrictedDriver = createNativeDelegationDriver({
          profile: row.profile,
          cwd: dir,
          storage: hostStorage(),
          spawnEngine: async (input) => {
            const client = await Acp.spawn({
              argv: [goodPeer],
              cwd: input.cwd,
              autoApprove: false,
              dialect: row.profile.dialect,
              events: input.events,
            })
            const orig = client.prompt.bind(client)
            client.prompt = (sid, content, signal) => {
              restrictedPrompts += 1
              return orig(sid, content, signal)
            }
            return client
          },
          sessionParentage: rootParentage,
          roleScope: async () => ({
            kind: "resolved",
            agent: "no-read-role",
            rules: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "read", resource: "*", effect: "deny" },
            ],
          }),
        })
        cleanups.push(() => restrictedDriver.close())
        const p = [userMsg("do not run")]
        const denied = await collectStream(
          (
            await restrictedDriver.doStream({
              prompt: p,
              headers: { "x-opencode-session-id": `ses_c1_deny_${row.profile.id}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
              providerOptions: simulatedNativeIds(row.profile.provider).providerOptions(p, {
                role: { agent: "no-read-role", system: "", updates: [] },
              }),
            })
          ).stream,
        )
        expect(denied.text).toMatch(/refused before any session\/prompt/i)
        expect(restrictedPrompts).toBe(0)
      })

      test("Cell 2 (Prompt, tools, child & bounded cancel): streams tool+subagent_update history and settles bounded cancel cleanly once", async () => {
        const dir = scratchDir(`acp-v2-70-5r-c2-${row.profile.id}-`)
        const toolPeer = writeMatrixPeer(join(dir, "tool-child.mjs"), row, { emitToolAndChild: true })
        const seenSubagentMeta: UpdateMeta[] = []
        const driver = createNativeDelegationDriver({
          profile: row.profile,
          cwd: dir,
          storage: hostStorage(),
          spawnEngine: async (input) =>
            Acp.spawn({
              argv: [toolPeer],
              cwd: input.cwd,
              autoApprove: false,
              dialect: row.profile.dialect,
              events: {
                ...input.events,
                onUpdate: (sid, u: SessionUpdate, meta: UpdateMeta) => {
                  if (u.sessionUpdate === "subagent_update") seenSubagentMeta.push(meta)
                  input.events.onUpdate?.(sid, u, meta)
                },
              },
            }),
          sessionParentage: rootParentage,
        })
        cleanups.push(() => driver.close())

        const p1 = [userMsg("run tool and child")]
        const res1 = await collectStream(
          (
            await driver.doStream({
              prompt: p1,
              headers: { "x-opencode-session-id": `ses_c2_${row.profile.id}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
              providerOptions: simulatedNativeIds(row.profile.provider).providerOptions(p1),
            })
          ).stream,
        )
        expect(res1.errorText).toBe("")
        expect(res1.text).toContain(`reply:${row.modelA}:`)
        expect(res1.parts.some((p) => p.type === "tool-call")).toBe(true)
        expect(res1.parts.some((p) => p.type === "tool-result" && !p.isError)).toBe(true)
        expect(seenSubagentMeta.some((m) => m.subagentStarted?.agentId === `child_${row.profile.id}_1`)).toBe(true)
        expect(seenSubagentMeta.some((m) => m.subagentCompleted?.agentId === `child_${row.profile.id}_1` && m.subagentCompleted.success)).toBe(true)

        // Bounded cancel mid-turn sends session/cancel once and settles cleanly.
        const slowPeer = writeMatrixPeer(join(dir, "slow-cancel.mjs"), row, { slowForCancel: true })
        let cancelCalls = 0
        const cancelDriver = createNativeDelegationDriver({
          profile: row.profile,
          cwd: dir,
          storage: hostStorage(),
          spawnEngine: async (input) => {
            const client = await Acp.spawn({
              argv: [slowPeer],
              cwd: input.cwd,
              autoApprove: false,
              dialect: row.profile.dialect,
              events: input.events,
            })
            const origCancel = client.cancel.bind(client)
            client.cancel = async (sid) => {
              cancelCalls += 1
              return origCancel(sid)
            }
            return client
          },
          sessionParentage: rootParentage,
        })
        cleanups.push(() => cancelDriver.close())

        const ac = new AbortController()
        const pSlow = [userMsg("slow work")]
        const { stream } = await cancelDriver.doStream({
          prompt: pSlow,
          abortSignal: ac.signal,
          headers: { "x-opencode-session-id": `ses_c2_cancel_${row.profile.id}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          providerOptions: simulatedNativeIds(row.profile.provider).providerOptions(pSlow),
        })
        const reader = stream.getReader()
        const collected: LanguageModelV3StreamPart[] = []
        let cancelled = false
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          collected.push(value)
          if (value.type === "text-delta" && !cancelled) {
            cancelled = true
            await reader.cancel()
            break
          }
        }
        expect(cancelled).toBe(true)
        expect(cancelCalls).toBeGreaterThanOrEqual(1)
      })

      test("Cell 3 (Model/effort switch & ordinary fresh-driver reattach): readback switch, unadvertised refusal, and advertised vs absent loadSession controls", async () => {
        const dir = scratchDir(`acp-v2-70-5r-c3-${row.profile.id}-`)
        const storage = hostStorage()
        const loadPeer = writeMatrixPeer(join(dir, "load-yes.mjs"), row, { loadSession: true })
        const noLoadPeer = writeMatrixPeer(join(dir, "load-no.mjs"), row, { loadSession: false })

        // 3a. Unadvertised model refuses visibly.
        const driver1 = createNativeDelegationDriver({
          profile: row.profile,
          cwd: dir,
          storage,
          spawnEngine: async (input) => Acp.spawn({ argv: [loadPeer], cwd: input.cwd, autoApprove: false, dialect: row.profile.dialect, events: input.events }),
          sessionParentage: rootParentage,
        })
        cleanups.push(() => driver1.close())

        const pBad = [userMsg("bad model")]
        const badRes = await collectStream(
          (
            await driver1.doStream({
              prompt: pBad,
              headers: {
                "x-opencode-session-id": `ses_c3_bad_${row.profile.id}`,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: row.unadvertisedModel,
              },
              providerOptions: simulatedNativeIds(row.profile.provider).providerOptions(pBad),
            })
          ).stream,
        )
        expect(badRes.errorText).not.toBe("")

        // 3b. Advertised model/effort switch confirms readback on the wire.
        const pSwitch = [userMsg("switch model")]
        const switchRes = await collectStream(
          (
            await driver1.doStream({
              prompt: pSwitch,
              headers: {
                "x-opencode-session-id": `ses_c3_ok_${row.profile.id}`,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: row.selectedSwitchRef,
              },
              providerOptions: simulatedNativeIds(row.profile.provider).providerOptions(pSwitch),
            })
          ).stream,
        )
        expect(switchRes.errorText).toBe("")
        expect(switchRes.text).toContain(`reply:${row.modelB}:${row.effortB ?? "none"}`)
        await driver1.close()

        // 3c. Fresh driver with loadSession:true reattaches persisted binding and completes turn 2 without reminting.
        let loadCalls = 0
        let newCallsOnReattach = 0
        const driver2 = createNativeDelegationDriver({
          profile: row.profile,
          cwd: dir,
          storage,
          spawnEngine: async (input) => {
            const client = await Acp.spawn({ argv: [loadPeer], cwd: input.cwd, autoApprove: false, dialect: row.profile.dialect, events: input.events })
            const origLoad = client.loadSession.bind(client)
            const origNew = client.newSession.bind(client)
            client.loadSession = (sid, c, o) => { loadCalls += 1; return origLoad(sid, c, o) }
            client.newSession = (c, o) => { newCallsOnReattach += 1; return origNew(c, o) }
            return client
          },
          sessionParentage: rootParentage,
        })
        cleanups.push(() => driver2.close())
        const p2 = [
          userMsg("switch model"),
          { role: "assistant" as const, content: [{ type: "text" as const, text: switchRes.text }] },
          userMsg("turn 2 after restart"),
        ]
        const reattachOk = await collectStream(
          (
            await driver2.doStream({
              prompt: p2,
              headers: {
                "x-opencode-session-id": `ses_c3_ok_${row.profile.id}`,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: row.selectedSwitchRef,
              },
              providerOptions: simulatedNativeIds(row.profile.provider).providerOptions(p2),
            })
          ).stream,
        )
        expect(reattachOk.errorText).toBe("")
        expect(loadCalls).toBe(1)
        expect(newCallsOnReattach).toBe(0)
        await driver2.close()

        // 3d. Fresh driver with loadSession:false refuses reattach cleanly without silent remint.
        let remintCalls = 0
        const driver3 = createNativeDelegationDriver({
          profile: row.profile,
          cwd: dir,
          storage,
          spawnEngine: async (input) => {
            const client = await Acp.spawn({ argv: [noLoadPeer], cwd: input.cwd, autoApprove: false, dialect: row.profile.dialect, events: input.events })
            const origNew = client.newSession.bind(client)
            client.newSession = (c, o) => { remintCalls += 1; return origNew(c, o) }
            return client
          },
          sessionParentage: rootParentage,
        })
        cleanups.push(() => driver3.close())
        const p3 = [
          userMsg("switch model"),
          { role: "assistant" as const, content: [{ type: "text" as const, text: switchRes.text }] },
          userMsg("turn 2 after restart"),
          { role: "assistant" as const, content: [{ type: "text" as const, text: reattachOk.text }] },
          userMsg("turn 3 without loadSession"),
        ]
        const reattachRefused = await collectStream(
          (
            await driver3.doStream({
              prompt: p3,
              headers: {
                "x-opencode-session-id": `ses_c3_ok_${row.profile.id}`,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: row.selectedSwitchRef,
              },
              providerOptions: simulatedNativeIds(row.profile.provider).providerOptions(p3),
            })
          ).stream,
        )
        expect(reattachRefused.errorText).toContain("loadSession")
        expect(remintCalls).toBe(0)
      })

      test("Cell 4 (Compaction honesty): absent capability returns fallback:unsupported with zero frames; advertised capability syncs with correlated summary", async () => {
        const dir = scratchDir(`acp-v2-70-5r-c4-${row.profile.id}-`)
        const absentPeer = writeMatrixPeer(join(dir, "compact-none.mjs"), row, { compactCapability: "none" })
        let absentCompactCalls = 0
        const absentDriver = createNativeDelegationDriver({
          profile: row.profile,
          cwd: dir,
          storage: hostStorage(),
          spawnEngine: async (input) => {
            const client = await Acp.spawn({ argv: [absentPeer], cwd: input.cwd, autoApprove: false, dialect: row.profile.dialect, events: input.events })
            const origPrompt = client.prompt.bind(client)
            const origCompact = client.compact.bind(client)
            client.prompt = (sid, content, signal) => {
              if ((typeof content === "string" && content === "/compact") || (Array.isArray(content) && content.some((b) => b.type === "text" && b.text === "/compact"))) {
                absentCompactCalls += 1
              }
              return origPrompt(sid, content, signal)
            }
            client.compact = (sid, options) => {
              absentCompactCalls += 1
              return origCompact(sid, options)
            }
            return client
          },
          sessionParentage: rootParentage,
        })
        cleanups.push(() => absentDriver.close())

        const p1 = [userMsg("seed absent")]
        expect(
          (
            await collectStream(
              (
                await absentDriver.doStream({
                  prompt: p1,
                  headers: { "x-opencode-session-id": `ses_c4_none_${row.profile.id}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
                  providerOptions: simulatedNativeIds(row.profile.provider).providerOptions(p1),
                })
              ).stream,
            )
          ).errorText,
        ).toBe("")
        const absentResult = await runSyncedCompaction(absentDriver, {
          sessionID: `ses_c4_none_${row.profile.id}`,
          pendingInputs: [],
          timeoutMs: 2_000,
        })
        expect(absentResult).toEqual({ kind: "fallback", reason: "unsupported" })
        expect(absentCompactCalls).toBe(0)

        // Advertised compaction capability syncs once with correlated nonblank summary.
        const advertisedPeer = writeMatrixPeer(join(dir, "compact-yes.mjs"), row, { compactCapability: row.compactCapability })
        const advertisedDriver = createNativeDelegationDriver({
          profile: row.profile,
          cwd: dir,
          storage: hostStorage(),
          spawnEngine: async (input) => Acp.spawn({ argv: [advertisedPeer], cwd: input.cwd, autoApprove: false, dialect: row.profile.dialect, events: input.events }),
          sessionParentage: rootParentage,
        })
        cleanups.push(() => advertisedDriver.close())

        const p2 = [userMsg("seed advertised")]
        expect(
          (
            await collectStream(
              (
                await advertisedDriver.doStream({
                  prompt: p2,
                  headers: { "x-opencode-session-id": `ses_c4_yes_${row.profile.id}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
                  providerOptions: simulatedNativeIds(row.profile.provider).providerOptions(p2),
                })
              ).stream,
            )
          ).errorText,
        ).toBe("")
        const syncedResult = await runSyncedCompaction(advertisedDriver, {
          sessionID: `ses_c4_yes_${row.profile.id}`,
          pendingInputs: [],
          timeoutMs: 2_000,
        })
        expect(syncedResult.kind).toBe("synced")
        if (syncedResult.kind === "synced") {
          const expectedPrefix = row.compactCapability === "acp-native" ? "native-compact-" : "slash-compact-"
          expect(syncedResult.result.summary).toBe(`${expectedPrefix}${row.profile.id}`)
        }
      })
    })
  }
})
