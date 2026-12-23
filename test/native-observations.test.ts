import { verifiedChildParentage } from "./support/parentage"
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createNativeDelegationDriver, NATIVE_DELEGATION_KIND_HEADER, type NativeDelegationDriver, type NativePermissionBridge } from "../src/opencode/provider-adapter"
import { createNativeObservations } from "../src/opencode/native-observations"
import { FAKE_DIALECTS, fakeEngineSpawn, stubMeta, type FakeDialect } from "./support/engine"
import { simulatedNativeIds, stampCallNative } from "./support/native-inputs"
import { devinProfile, type HarnessProfile } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { foreignToolUpdate, parseAcpJson, type AcpEvents, type PermissionRequestParams, type SessionUpdate, type UpdateMeta } from "../src/acp"
import { AGY_CATALOG, DEVIN_WIRE } from "./support/dialect-fixtures"
import {
  SCRIPTED_SKILL_FRAMES,
  SCRIPTED_SKILL_ID,
  SCRIPTED_WEBFETCH_FRAMES,
  SCRIPTED_WEBFETCH_ID,
} from "./support/public-observation-fixture"

const CHILD = "ses_observation_child"
const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const open = async (
  updates: unknown[] | ((directory: string) => unknown[]),
  dialect?: FakeDialect,
  profile: HarnessProfile = devinProfile,
  opts?: {
    readonly journal?: (entry: Record<string, unknown>) => void
    readonly events?: { current?: AcpEvents }
    readonly permissionBridge?: NativePermissionBridge
  },
) => {
  const dir = mkdtempSync(join(tmpdir(), "nd-observations-"))
  dirs.push(dir)
  const script = join(dir, "updates.json")
  const release = join(dir, "release")
  const wire = join(dir, "wire.ndjson")
  writeFileSync(script, JSON.stringify(typeof updates === "function" ? updates(dir) : updates))
  const config = join(dir, "config.json")
  writeFileSync(config, JSON.stringify(AGY_CATALOG))
  const records = new Map<string, unknown>()
  const baseSpawn = fakeEngineSpawn({ scenario: "observations", dialect, env: {
    FAKE_ACP_LOG: wire, FAKE_ACP_INITIAL_MODE: "accept-edits",
    FAKE_ACP_OBSERVATIONS: script, FAKE_ACP_OBSERVATIONS_RELEASE: release,
    ...(profile === antigravityProfile ? { FAKE_ACP_CONFIG: config } : {}),
  } })
  const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
    profile,
    cwd: dir,
    storage: { get: async (key) => records.get(key), set: async (key, value) => { records.set(key, value) }, remove: async (key) => { records.delete(key) } },
    spawnEngine: (input) => {
      if (opts?.events !== undefined) opts.events.current = input.events
      return baseSpawn(input)
    },
    ...(opts?.journal === undefined ? {} : { bridgeJournal: opts.journal }),
    ...(opts?.permissionBridge === undefined ? {} : { permissionBridge: opts.permissionBridge }),
  })
  drivers.push(driver)
  const stampFor = profile.provider === devinProfile.provider ? stampCallNative : simulatedNativeIds(profile.provider).call
  const response = await driver.doStream(stampFor({
    headers: { "x-opencode-session-id": CHILD, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    prompt: [{ role: "user", content: [{ type: "text", text: "observe foreign work only" }] }],
  }))
  const parts: LanguageModelV3StreamPart[] = []
  const reader = response.stream.getReader()
  const drain = (async () => {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      parts.push(next.value)
    }
  })()
  const until = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (condition()) return
      await Bun.sleep(5)
    }
    throw new Error("observation not emitted before foreign settlement")
  }
  return { dir, driver, stampFor, parts, until, wire, release: async () => { writeFileSync(release, "release"); await drain } }
}

const reasoning = (parts: LanguageModelV3StreamPart[]) => parts.flatMap((part) => part.type === "reasoning-delta" ? [part.delta] : []).join("")
const answer = (parts: LanguageModelV3StreamPart[]) => parts.flatMap((part) => part.type === "text-delta" ? [part.delta] : []).join("")
const calls = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "tool-call")
const results = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "tool-result")
const provenance = (part: LanguageModelV3StreamPart | undefined) =>
  part && (part.type === "tool-call" || part.type === "tool-result") ? part.providerMetadata?.["devin"]?.devin : undefined

for (const dialect of FAKE_DIALECTS) {
  test(`[${dialect}] ND-23 standard frames: the same script normalizes per dialect — vendor-free cards identical, devin's meta names its tool`, async () => {
    // One script, two wire truths: the antigravity arm strips `_meta` before
    // it reaches the client, so a frame carrying a devin tool name earns the
    // generic card there and the named card here — the selector is load-bearing.
    const session = await open(() => [
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "standard thought. " } },
      { sessionUpdate: "tool_call", toolCallId: "std-named", status: "pending", rawInput: { command: "echo hi" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      { sessionUpdate: "tool_call", toolCallId: "std-plain", status: "pending", rawInput: { file_path: "/f.ts" } },
      { sessionUpdate: "tool_call_update", toolCallId: "std-named", status: "completed", rawOutput: { text: "done" } },
      { sessionUpdate: "tool_call_update", toolCallId: "std-plain", status: "completed", rawOutput: { text: "read" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "std answer" } },
    ], dialect)
    try {
      await session.until(() => answer(session.parts).includes("std answer"))
      expect(reasoning(session.parts)).toBe("standard thought. ")
      expect(calls(session.parts).map((part) => [part.toolCallId, part.toolName])).toEqual([
        ["std-named", dialect === "devin" ? "shell" : "devin-observation"],
        ["std-plain", "devin-observation"],
      ])
      expect(results(session.parts).map((part) => part.toolCallId)).toEqual(["std-named", "std-plain"])
      expect(answer(session.parts)).toBe("std answer")
    } finally { await session.release() }
  })
}

for (const withAnswer of [true, false]) {
  test(`ND-23 cards-only: interleaved foreign activity preserves only genuine thoughts and ${withAnswer ? "the actual answer" : "no answer"}`, async () => {
    const thoughts = ["Plan. [Devin retry] is quoted, not telemetry. ", "Checking the actual result. ", "Thoughts complete."]
    const actualAnswer = withAnswer ? "Actual answer mentioning Devin foreign observation." : ""
    const diff = { type: "diff", path: "/foreign/read.ts", oldText: "before\n", newText: "after\n" }
    const running = { sessionUpdate: "tool_call_update", toolCallId: "cards-read", status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "first running output" } }] }
    const failed = { sessionUpdate: "tool_call_update", toolCallId: "cards-exec", status: "failed",
      rawOutput: { error: "actual foreign execution failure", code: "EXEC_DENIED" },
      _meta: { [DEVIN_WIRE.meta.canceled]: true, [DEVIN_WIRE.meta.terminalExit]: { terminal_id: "cards-terminal", exit_code: 17, signal: 15 } } }
    const session = await open((directory) => [
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thoughts[0] } },
      { sessionUpdate: "tool_call", toolCallId: "cards-read", status: "pending", rawInput: { file_path: "/foreign/read.ts", offset: 2, limit: 5 },
        locations: [{ path: "/foreign/read.ts", line: 3 }], _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "read" } },
      running, running,
      { sessionUpdate: "tool_call", toolCallId: "cards-exec", status: "pending", rawInput: { command: `touch '${join(directory, "MUST-NOT-EXECUTE")}'`, cwd: directory },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thoughts[1] } },
      { sessionUpdate: "tool_call_update", toolCallId: "cards-read", status: "in_progress", content: [
        { type: "content", content: { type: "text", text: "replaced latest output" } }, diff,
      ] },
      ...(withAnswer ? [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: actualAnswer } }] : []),
      { sessionUpdate: "tool_call_update", toolCallId: "cards-read", status: "completed" },
      failed, failed,
      { sessionUpdate: "tool_call_update", toolCallId: "cards-read", rawOutput: { text: "late detail must not mutate the result" } },
      { sessionUpdate: "tool_call_update", toolCallId: "cards-orphan", status: "completed", rawOutput: "no call exists" },
      { sessionUpdate: "tool_call_update", toolCallId: "cards-out-of-order", status: "completed", rawOutput: "observed before the actual call" },
      { sessionUpdate: "tool_call", toolCallId: "cards-out-of-order", status: "pending", rawInput: { value: 42 }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "foreign-custom" } },
      { sessionUpdate: "tool_call", toolCallId: "cards-unsettled", rawInput: { pattern: "still running" }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "grep" } },
      { sessionUpdate: "tool_call_update", toolCallId: "cards-unsettled", status: "in_progress" },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thoughts[2] } },
    ])
    try {
      await session.until(() => reasoning(session.parts).includes("Thoughts complete."))
      expect(session.parts.some((part) => part.type === "finish")).toBe(false)
      expect(calls(session.parts).map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
        ["cards-read", "read", true], ["cards-exec", "shell", true], ["cards-out-of-order", "devin-observation", true], ["cards-unsettled", "grep", true],
      ])
      expect(results(session.parts).map((part) => part.toolCallId)).toEqual(["cards-read", "cards-exec", "cards-out-of-order"])
      expect(JSON.parse(calls(session.parts)[0]!.input)).toEqual({ path: "/foreign/read.ts", offset: 2, limit: 5 })
      expect(provenance(calls(session.parts)[0])).toMatchObject({ childSessionID: CHILD, foreignSessionID: expect.stringContaining("fake-session-"), turn: 1, toolCallId: "cards-read",
        foreignToolName: "read", rawInputChars: JSON.stringify({ file_path: "/foreign/read.ts", offset: 2, limit: 5 }).length, locations: [{ path: "/foreign/read.ts", line: 3 }] })
      expect(results(session.parts)[0]).toMatchObject({ toolName: "read", isError: false, result: { type: "text", value: "replaced latest output" } })
      expect(provenance(results(session.parts)[0])).toMatchObject({
        status: "completed", blocks: [{ type: "text", textChars: "replaced latest output".length }, { type: "diff", path: "/foreign/read.ts", newLines: 2, oldLines: 2 }],
        lifecycle: [{ event: "call", status: "pending" }, { event: "update", status: "in_progress" }, { event: "update", status: "in_progress" }, { event: "update", status: "completed" }],
      })
      expect(results(session.parts)[1]).toMatchObject({ toolName: "shell", isError: true, result: { type: "error", value: "actual foreign execution failure" } })
      expect(provenance(results(session.parts)[1])).toMatchObject({ rawOutputChars: JSON.stringify({ error: "actual foreign execution failure", code: "EXEC_DENIED" }).length,
        childSessionID: CHILD, turn: 1, toolCallId: "cards-exec", foreignToolName: "exec", status: "failed", canceled: true,
        rawInputChars: JSON.stringify({ command: `touch '${join(session.dir, "MUST-NOT-EXECUTE")}'`, cwd: session.dir }).length,
        terminalExit: { terminalId: "cards-terminal", exitCode: 17, signal: 15 },
      })
      expect(results(session.parts)[2]).toMatchObject({ result: { type: "text", value: "observed before the actual call" } })
      expect(provenance(results(session.parts)[2])).toMatchObject({ status: "completed", rawInputChars: JSON.stringify({ value: 42 }).length, rawOutputChars: "observed before the actual call".length })
      expect(existsSync(join(session.dir, "MUST-NOT-EXECUTE"))).toBe(false)
      expect(reasoning(session.parts)).toBe(thoughts.join(""))
      expect(answer(session.parts)).toBe(actualAnswer)
    } finally { await session.release() }
    expect(reasoning(session.parts)).toBe(thoughts.join(""))
    expect(answer(session.parts)).toBe(actualAnswer)
    if (!withAnswer) expect(session.parts.filter((part) => part.type === "text-start" || part.type === "text-end")).toEqual([])
    expect(calls(session.parts)).toHaveLength(4)
    expect(results(session.parts).map((part) => part.toolCallId)).toEqual(["cards-read", "cards-exec", "cards-out-of-order", "cards-unsettled"])
    expect(results(session.parts)[3]).toMatchObject({
      toolCallId: "cards-unsettled",
      toolName: "grep",
      isError: true,
      result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
    })
    expect(provenance(results(session.parts)[3])).toMatchObject({
      status: "in_progress",
      rawStatus: "in_progress",
      terminalReason: "turn_end_without_terminal_update",
      foreignToolCallId: "cards-unsettled",
      foreignToolName: "grep",
    })
    expect(session.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" } })
    expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"terminal/create"')
  })
}

test("ND-23: a running foreign shell call precedes settlement without telemetry; one genuine card retains structured correlation", async () => {
  const session = await open((directory) => [
    { sessionUpdate: "tool_call", toolCallId: "foreign-exec#1", title: "Run foreign command", status: "pending", kind: "execute",
      rawInput: { command: `touch '${join(directory, "MUST-NOT-EXIST")}'`, cwd: directory }, locations: [{ path: "/foreign/repo/src/a.ts", line: 7 }],
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec", [DEVIN_WIRE.meta.cwd]: directory } },
    { sessionUpdate: "tool_call_update", toolCallId: "foreign-exec#1", status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "first output before completion" } }] },
  ])
  try {
    await session.until(() => calls(session.parts).length === 1)
    expect(results(session.parts)).toEqual([])
    expect(session.parts.some((part) => part.type === "finish")).toBe(false)
    expect(calls(session.parts)).toHaveLength(1)
    expect(calls(session.parts)[0]).toMatchObject({ toolCallId: "foreign-exec#1", toolName: "shell", providerExecuted: true })
    expect(JSON.parse(calls(session.parts)[0]!.input)).toEqual({ command: `touch '${join(session.dir, "MUST-NOT-EXIST")}'`, workdir: session.dir })
    expect(provenance(calls(session.parts)[0])).toMatchObject({ childSessionID: CHILD, foreignSessionID: expect.stringContaining("fake-session-"), turn: 1, foreignToolName: "exec",
      rawInputChars: JSON.stringify({ command: `touch '${join(session.dir, "MUST-NOT-EXIST")}'`, cwd: session.dir }).length, locations: [{ path: "/foreign/repo/src/a.ts", line: 7 }] })
    expect(reasoning(session.parts)).toBe("")
    expect(answer(session.parts)).toBe("")
    expect(existsSync(join(session.dir, "MUST-NOT-EXIST"))).toBe(false)
  } finally {
    await session.release()
  }
  expect(results(session.parts)).toHaveLength(1)
  expect(results(session.parts)[0]).toMatchObject({
    toolCallId: "foreign-exec#1",
    toolName: "shell",
    isError: true,
    result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
  })
  expect(provenance(results(session.parts)[0])).toMatchObject({
    status: "in_progress",
    rawStatus: "in_progress",
    terminalReason: "turn_end_without_terminal_update",
    foreignToolCallId: "foreign-exec#1",
    foreignToolName: "exec",
    locations: [{ path: "/foreign/repo/src/a.ts", line: 7 }],
  })
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"terminal/create"')
})

test("ND-23: interleaved sparse updates converge once with structured diffs, errors and cancellation", async () => {
  const running = { sessionUpdate: "tool_call_update", toolCallId: "foreign-edit#2", status: "in_progress",
    content: [{ type: "diff", path: "/foreign/a.ts", oldText: "old\n", newText: "new\n" }] }
  const failed = { sessionUpdate: "tool_call_update", toolCallId: "foreign-edit#2", status: "failed",
    rawOutput: { error: "foreign edit refused", code: "DENIED" },
    _meta: { [DEVIN_WIRE.meta.canceled]: true, [DEVIN_WIRE.meta.terminalExit]: { terminal_id: "foreign-terminal", exit_code: 2, signal: null } } }
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "foreign-edit#2", title: "Edit foreign file", status: "pending", kind: "edit",
      rawInput: { file_path: "/foreign/a.ts", old_string: "old\n", new_string: "new\n" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" } },
    { sessionUpdate: "tool_call", toolCallId: "foreign-mcp#3", rawInput: { query: "actual query" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "mcp.acme.search" } },
    running, running,
    { sessionUpdate: "tool_call_update", toolCallId: "foreign-mcp#3", status: "completed", rawOutput: { matches: ["actual result"] } },
    failed, failed,
    { sessionUpdate: "tool_call_update", toolCallId: "foreign-edit#2", status: "in_progress" },
    { sessionUpdate: "tool_call", toolCallId: "foreign-cancel#4", _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "mystery-tool" } },
    { sessionUpdate: "tool_call_update", toolCallId: "foreign-cancel#4", status: "cancelled", rawOutput: { reason: "user stopped foreign work" } },
  ])
  try {
    await session.until(() => results(session.parts).length === 3)
    expect(calls(session.parts).map((part) => part.toolCallId)).toEqual(["foreign-mcp#3", "foreign-edit#2", "foreign-cancel#4"])
    expect(results(session.parts).map((part) => part.toolCallId)).toEqual(["foreign-mcp#3", "foreign-edit#2", "foreign-cancel#4"])
    expect(JSON.parse(calls(session.parts)[1]!.input)).toEqual({ path: "/foreign/a.ts", oldString: "old\n", newString: "new\n" })
    const edit = results(session.parts)[1]!
    expect(edit).toMatchObject({
      toolName: "edit",
      isError: true,
      result: {
        type: "error",
        value: "foreign edit refused",
      },
    })
    expect(provenance(edit)).toMatchObject({ rawOutputChars: JSON.stringify({ error: "foreign edit refused", code: "DENIED" }).length,
      foreignToolName: "edit", status: "failed", canceled: true,
        rawInputChars: JSON.stringify({ file_path: "/foreign/a.ts", old_string: "old\n", new_string: "new\n" }).length,
        blocks: [{ type: "diff", path: "/foreign/a.ts", newLines: 2, oldLines: 2 }],
      terminalExit: { terminalId: "foreign-terminal", exitCode: 2, signal: null } })
    expect(results(session.parts)[0]).toMatchObject({ toolName: "devin-observation", isError: false,
      result: { type: "text", value: "actual result" } })
    expect(provenance(results(session.parts)[0])).toMatchObject({ rawOutputChars: JSON.stringify({ matches: ["actual result"] }).length, foreignToolName: "mcp.acme.search", rawInputChars: JSON.stringify({ query: "actual query" }).length })
    expect(results(session.parts)[2]).toMatchObject({ toolName: "devin-observation", isError: true,
      result: { type: "error", value: "user stopped foreign work" } })
    expect(provenance(results(session.parts)[2])).toMatchObject({ rawOutputChars: JSON.stringify({ reason: "user stopped foreign work" }).length, status: "cancelled", missing: expect.arrayContaining(["input not reported"]) })
    expect(provenance(edit)).toMatchObject({ lifecycle: [
      { event: "call", status: "pending" }, { event: "update", status: "in_progress" }, { event: "update", status: "failed" },
    ] })
    expect(reasoning(session.parts)).toBe("")
    expect(answer(session.parts)).toBe("")
  } finally {
    await session.release()
  }
})

test("ND-23: late foreign result detail cannot mutate or repeat the terminal call/result or become telemetry", async () => {
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "foreign-late#5", rawInput: { file_path: "/foreign/late.ts" }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "read" } },
    { sessionUpdate: "tool_call_update", toolCallId: "foreign-late#5", status: "completed" },
    { sessionUpdate: "tool_call_update", toolCallId: "foreign-late#5", rawOutput: { text: "late result detail" } },
  ])
  await session.release()
  expect(calls(session.parts)).toHaveLength(1)
  expect(results(session.parts)).toHaveLength(1)
  const result = results(session.parts)[0]!
  expect(result.result).toEqual({ type: "text", value: "" })
  expect(provenance(result)).toMatchObject({ status: "completed", missing: ["result not reported"] })
  expect(provenance(result)).not.toHaveProperty("rawOutput")
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
})

test("ND-23: per-ID lifecycle retains running detail before its result; foreign writes/edits never touch local files", async () => {
  const session = await open((directory) => {
    writeFileSync(join(directory, "edit-target.txt"), "local original\n")
    return [
      { sessionUpdate: "tool_call", toolCallId: "foreign-write#7", rawInput: { file_path: join(directory, "WRITE-MUST-NOT-EXIST"), content: "foreign body" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "write" } },
      { sessionUpdate: "tool_call", toolCallId: "foreign-edit#8",
        rawInput: { file_path: join(directory, "edit-target.txt"), old_string: "local original\n", new_string: "foreign rewrite\n" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" } },
      { sessionUpdate: "tool_call_update", toolCallId: "foreign-edit#8", status: "in_progress",
        content: [{ type: "diff", path: join(directory, "edit-target.txt"), oldText: "local original\n", newText: "foreign rewrite\n" }] },
      { sessionUpdate: "tool_call_update", toolCallId: "foreign-write#7", status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: "write step one" } }] },
      { sessionUpdate: "tool_call_update", toolCallId: "foreign-edit#8", status: "completed" },
      { sessionUpdate: "tool_call_update", toolCallId: "foreign-write#7", status: "completed", rawOutput: { written: 12 } },
    ]
  })
  await session.release()
  const at = (predicate: (part: LanguageModelV3StreamPart) => boolean) => session.parts.findIndex(predicate)
  for (const id of ["foreign-write#7", "foreign-edit#8"]) {
    const call = at((part) => part.type === "tool-call" && part.toolCallId === id)
    const result = at((part) => part.type === "tool-result" && part.toolCallId === id)
    expect(call).toBeGreaterThan(-1)
    expect(result).toBeGreaterThan(call)
    expect(session.parts.filter((part) => (part.type === "tool-call" || part.type === "tool-result") && part.toolCallId === id)).toHaveLength(2)
    expect(provenance(results(session.parts).find((part) => part.toolCallId === id))).toMatchObject({ lifecycle: [
      { event: "call" }, { event: "update", status: "in_progress" }, { event: "update", status: "completed" },
    ] })
  }
  expect(results(session.parts).map((part) => part.toolCallId)).toEqual(["foreign-edit#8", "foreign-write#7"])
  expect(provenance(results(session.parts)[0])).toMatchObject({ blocks: [
    { type: "diff", path: join(session.dir, "edit-target.txt"), newLines: 2, oldLines: 2 },
  ] })
  expect(results(session.parts)[0]).toMatchObject({
    toolName: "edit",
    result: {
      type: "text",
      value: `Edited ${join(session.dir, "edit-target.txt")}`,
    },
  })
  expect(results(session.parts)[1]?.result).toEqual({ type: "text", value: "write step one" })
  expect(provenance(results(session.parts)[1])).toMatchObject({ rawOutputChars: JSON.stringify({ written: 12 }).length, blocks: [{ type: "text", textChars: "write step one".length }] })
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
  expect(existsSync(join(session.dir, "WRITE-MUST-NOT-EXIST"))).toBe(false)
  expect(readFileSync(join(session.dir, "edit-target.txt"), "utf8")).toBe("local original\n")
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"fs/write_text_file"')
})

for (const entry of [
  { foreign: "read", input: { file_path: "/foreign/a.ts", offset: 4, limit: 9 }, native: "read", expected: { path: "/foreign/a.ts", offset: 4, limit: 9 }, expectedValue: "" },
  { foreign: "edit", input: { file_path: "/foreign/a.ts", old_string: "a", new_string: "b", replace_all: true }, native: "edit", expected: { path: "/foreign/a.ts", oldString: "a", newString: "b", replaceAll: true }, expectedValue: "Edited /foreign/a.ts" },
  { foreign: "write", input: { file_path: "/foreign/new.ts", content: "actual full file" }, native: "write", expected: { path: "/foreign/new.ts", content: "actual full file" }, expectedValue: "Wrote /foreign/new.ts" },
  { foreign: "apply_patch", input: { patch_text: "*** Begin Patch\n*** Delete File: a.ts\n*** End Patch" }, native: "patch", expected: { patchText: "*** Begin Patch\n*** Delete File: a.ts\n*** End Patch" }, expectedValue: "Applied patch" },
  { foreign: "bash", input: { command: "foreign-command", cwd: "/foreign", timeout: 987, background: false }, native: "shell", expected: { command: "foreign-command", workdir: "/foreign", timeout: 987, background: false }, expectedValue: "" },
  { foreign: "shell", input: { command: "foreign-command" }, native: "shell", expected: { command: "foreign-command" }, expectedValue: "" },
  { foreign: "grep", input: { pattern: "needle", path: "src", include: "*.ts", literal: true, caseSensitive: false, limit: 7 }, native: "grep", expected: { pattern: "needle", path: "src", include: "*.ts", literal: true, caseSensitive: false, limit: 7 }, expectedValue: "" },
  { foreign: "glob", input: { pattern: "**/*.ts", path: "src", hidden: true, limit: 6 }, native: "glob", expected: { pattern: "**/*.ts", path: "src", hidden: true, limit: 6 }, expectedValue: "" },
]) {
  test(`ND-23: ${entry.foreign} uses literal v2.0.25 fields, preserving actual foreign input`, async () => {
    const session = await open([
      { sessionUpdate: "tool_call", toolCallId: `foreign-${entry.foreign}`, rawInput: entry.input, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: entry.foreign } },
      { sessionUpdate: "tool_call_update", toolCallId: `foreign-${entry.foreign}`, status: "completed", rawOutput: { actual: [1, false, null] } },
    ])
    await session.release()
    expect(calls(session.parts)).toHaveLength(1)
    expect(calls(session.parts)[0]).toMatchObject({ toolCallId: `foreign-${entry.foreign}`, toolName: entry.native, providerExecuted: true })
    expect(JSON.parse(calls(session.parts)[0]!.input)).toEqual(entry.expected)
    expect(provenance(calls(session.parts)[0])).toMatchObject({ foreignToolName: entry.foreign, rawInputChars: JSON.stringify(entry.input).length })
    expect(results(session.parts)).toHaveLength(1)
    expect(results(session.parts)[0]).toMatchObject({ toolName: entry.native, result: { type: "text", value: entry.expectedValue } })
    expect(provenance(results(session.parts)[0])).toMatchObject({ rawOutputChars: JSON.stringify({ actual: [1, false, null] }).length, rawInputChars: JSON.stringify(entry.input).length })
  })
}

test("ND-23: scripted skill activation normalizes skill ID without requiring inventory", async () => {
  const session = await open([...SCRIPTED_SKILL_FRAMES])
  await session.release()
  const id = SCRIPTED_SKILL_ID
  expect(calls(session.parts)).toHaveLength(1)
  expect(calls(session.parts)[0]).toMatchObject({ toolName: "skill", toolCallId: id, providerExecuted: true })
  expect(JSON.parse(calls(session.parts)[0]!.input)).toEqual({ id: "playbook-authoring-a-skill" })
  expect(provenance(calls(session.parts)[0])).toMatchObject({ rawInputChars: JSON.stringify({ skill: "playbook-authoring-a-skill" }).length, title: "Invoked skill playbook-authoring-a-skill" })
  expect(results(session.parts)).toHaveLength(1)
  expect(results(session.parts)[0]).toMatchObject({ toolCallId: id, result: { type: "text", value: "" } })
  expect(provenance(results(session.parts)[0])).toMatchObject({ status: "completed", missing: ["result not reported"] })
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
})

test("ND-23: a call still running when the foreign turn settles flushes one honest missing-terminal error tool-result without a synthetic answer/thought", async () => {
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "foreign-unsettled#9", rawInput: { pattern: "never-finishes" }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "grep" } },
    { sessionUpdate: "tool_call_update", toolCallId: "foreign-unsettled#9", status: "in_progress" },
  ])
  await session.release()
  expect(calls(session.parts).map((part) => part.toolCallId)).toEqual(["foreign-unsettled#9"])
  expect(results(session.parts)).toHaveLength(1)
  expect(results(session.parts)[0]).toMatchObject({
    toolCallId: "foreign-unsettled#9",
    toolName: "grep",
    isError: true,
    result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
  })
  expect(provenance(results(session.parts)[0])).toMatchObject({
    status: "in_progress",
    rawStatus: "in_progress",
    terminalReason: "turn_end_without_terminal_update",
    foreignToolCallId: "foreign-unsettled#9",
    foreignToolName: "grep",
  })
  expect(session.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "end_turn" } })
  expect(reasoning(session.parts)).toBe("")
  expect(session.parts.filter((part) => part.type === "reasoning-start" || part.type === "reasoning-delta" || part.type === "reasoning-end")).toEqual([])
  expect(session.parts.filter((part) => part.type === "text-start" || part.type === "text-delta" || part.type === "text-end")).toEqual([])
})

test("ND-23: orphan terminal updates invent no call or telemetry; a later actual call correlates", async () => {
  const session = await open([
    { sessionUpdate: "tool_call_update", toolCallId: "orphan-only", status: "completed", rawOutput: { observed: true } },
    { sessionUpdate: "tool_call_update", toolCallId: "out-of-order", status: "completed", rawOutput: { observed: "before call" } },
    { sessionUpdate: "tool_call", toolCallId: "out-of-order", status: "pending", rawInput: { value: 7 }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "foreign-custom" } },
  ])
  await session.release()
  expect(calls(session.parts).map((part) => part.toolCallId)).toEqual(["out-of-order"])
  expect(results(session.parts).map((part) => part.toolCallId)).toEqual(["out-of-order"])
  expect(results(session.parts)[0]?.result).toEqual({ type: "text", value: "" })
  expect(provenance(results(session.parts)[0])).toMatchObject({ rawOutputChars: JSON.stringify({ observed: "before call" }).length, status: "completed", rawInputChars: JSON.stringify({ value: 7 }).length })
  expect(provenance(results(session.parts)[0])).toMatchObject({ lifecycle: [
    { event: "update", status: "completed" }, { event: "call", status: "pending" },
  ] })
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
})

test("ND-23: MCP diagnostic/log/config traffic cannot manufacture execution or inventory", async () => {
  const session = await open([
    { method: DEVIN_WIRE.method.mcpServerChange, params: { serverName: "acme", status: "connected" } },
    { method: DEVIN_WIRE.method.log, params: { text: "MCP tool available: search", toolCallId: "not-an-execution" } },
    { sessionUpdate: "config_option_update", configOptions: [] },
    { sessionUpdate: "available_commands_update", availableCommands: [{ name: "not-skill-inventory" }] },
  ])
  await session.release()
  expect(calls(session.parts)).toEqual([])
  expect(results(session.parts)).toEqual([])
  expect(reasoning(session.parts)).toBe("")
})

test("ND-23: incomplete known schemas and malformed fields stay generic with honest captured absence", async () => {
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "incomplete-edit", rawInput: { file_path: "/foreign/a.ts" }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" } },
    { sessionUpdate: "tool_call_update", toolCallId: "incomplete-edit", status: "completed" },
    { sessionUpdate: "tool_call", toolCallId: 123, rawInput: { command: "cannot execute" } },
    { sessionUpdate: "tool_call", toolCallId: "absent-fields", rawInput: null, status: 17, locations: [null, { path: 45 }], _meta: { [DEVIN_WIRE.meta.inferenceToolName]: 19 } },
    { sessionUpdate: "tool_call_update", toolCallId: "absent-fields", status: "failed", rawOutput: null },
  ])
  await session.release()
  expect(calls(session.parts).map((part) => part.toolName)).toEqual(["devin-observation", "devin-observation"])
  expect(results(session.parts)).toHaveLength(2)
  expect(results(session.parts)[1]).toMatchObject({ isError: true, result: { type: "error", value: "failed" } })
  expect(provenance(results(session.parts)[1])).toMatchObject({ rawInput: null, rawOutput: null, locations: [], missing: ["tool name not reported"] })
  expect(JSON.parse(calls(session.parts)[1]!.input)).toEqual({ kind: "foreign tool", name: "foreign tool" })
  expect(provenance(calls(session.parts)[1])).toMatchObject({
    missing: ["tool name not reported", "status not reported", "result not reported"], rawInput: null, locations: [],
  })
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
})

test("ACP observation boundary validates nested raw JSON, locations, metadata and diffs without type assertions", () => {
  expect(parseAcpJson({ input: ["a", false, null, 0] })).toEqual({ input: ["a", false, null, 0] })
  expect(parseAcpJson({ nested: { bad: Infinity } })).toBeUndefined()
  expect(parseAcpJson({ nested: { bad: () => 1 } })).toBeUndefined()
  expect(foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: "" })).toBeUndefined()
  expect(foreignToolUpdate({ sessionUpdate: "mcp_server_change", toolCallId: "diagnostic" })).toBeUndefined()
  const update = { sessionUpdate: "tool_call_update", toolCallId: "validated", status: false,
    rawInput: { invalid: undefined }, rawOutput: { actual: false }, locations: [null, { path: "/foreign", line: "not a number" }],
    content: [{ type: "diff", path: "/foreign", newText: 3 }, { type: "diff", path: "/foreign", newText: "valid", oldText: 8 }],
    _meta: { [DEVIN_WIRE.meta.cwd]: 19, [DEVIN_WIRE.meta.canceled]: "true", [DEVIN_WIRE.meta.terminalExit]: { exit_code: "bad", signal: 9 } } }
  const parsed = foreignToolUpdate(update, stubMeta("devin", update))
  expect(parsed?.status).toBeUndefined()
  expect(parsed?.data).toEqual({ rawOutput: { actual: false }, locations: [{ path: "/foreign" }],
    blocks: [{ type: "diff", path: "/foreign", newText: "valid" }], terminalExit: { signal: 9 } })
})

test("ND-23: call previews/diffs are retained, never invented as a foreign result", async () => {
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "preview-only", rawInput: { file_path: "/foreign/new.ts", content: "after" },
      content: [{ type: "content", content: { type: "text", text: "preview, not output" } }, { type: "diff", path: "/foreign/new.ts", newText: "after" }],
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "write" } },
    { sessionUpdate: "tool_call_update", toolCallId: "preview-only", status: "completed" },
  ])
  await session.release()
  expect(results(session.parts)).toHaveLength(1)
  const result = results(session.parts)[0]!
  expect(result.result).toEqual({ type: "text", value: "Wrote /foreign/new.ts" })
  expect(JSON.stringify(result.result)).not.toContain("preview, not output")
  expect(provenance(result)).toMatchObject({ missing: ["result not reported"],
    blocks: [{ type: "text", textChars: "preview, not output".length }, { type: "diff", path: "/foreign/new.ts", newLines: 1 }] })
})

test("ND-23 cards-only: terminal replacement content retains distinct pre-result diffs, never late diffs", async () => {
  const preview = { type: "diff", path: "/foreign/replaced.ts", oldText: "original\n", newText: "preview\n" }
  const applied = { type: "diff", path: "/foreign/replaced.ts", oldText: "original\n", newText: "applied\n" }
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "replaced-diff", status: "pending", rawInput: { file_path: "/foreign/replaced.ts", old_string: "original\n", new_string: "applied\n" },
      content: [preview], _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" } },
    { sessionUpdate: "tool_call_update", toolCallId: "replaced-diff", status: "in_progress", content: [applied, applied] },
    { sessionUpdate: "tool_call_update", toolCallId: "replaced-diff", status: "completed", content: [{ type: "content", content: { type: "text", text: "actual terminal output" } }] },
    { sessionUpdate: "tool_call_update", toolCallId: "replaced-diff", content: [{ type: "diff", path: "/foreign/replaced.ts", newText: "late must not land" }] },
  ])
  await session.release()
  expect(calls(session.parts)).toHaveLength(1)
  expect(results(session.parts)).toHaveLength(1)
  expect(results(session.parts)[0]).toMatchObject({
    toolName: "devin-observation",
    isError: false,
    result: {
      type: "text",
      value: [
        "actual terminal output",
        "",
        "--- a//foreign/replaced.ts",
        "+++ b//foreign/replaced.ts",
        "@@",
        "-original",
        "+preview",
        "@@",
        "-original",
        "+applied",
      ].join("\n"),
    },
  })
  expect(provenance(results(session.parts)[0])).toMatchObject({
    blocks: [{ type: "text", textChars: "actual terminal output".length }],
    diffs: [
      { type: "diff", path: "/foreign/replaced.ts", newLines: 2, oldLines: 2 },
      { type: "diff", path: "/foreign/replaced.ts", newLines: 2, oldLines: 2 },
    ],
    lifecycle: [{ event: "call", status: "pending" }, { event: "update", status: "in_progress" }, { event: "update", status: "completed" }],
  })
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
})

for (const replacement of ["empty", "omitted"] as const) {
  test(`ND-23 empty replacement: ${replacement} terminal content ${replacement === "empty" ? "clears" : "retains"} running output without telemetry or execution`, async () => {
    const diff = { type: "diff", path: "/foreign/cleared.ts", oldText: "before\n", newText: "after\n" }
    const terminal = { sessionUpdate: "tool_call_update", toolCallId: "cleared-output", status: "completed",
      ...(replacement === "empty" ? { content: [] } : {}) }
    const session = await open((directory) => [
      { sessionUpdate: "tool_call", toolCallId: "cleared-output", status: "pending",
        rawInput: { command: `touch '${join(directory, "MUST-NOT-EXECUTE")}'` }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      { sessionUpdate: "tool_call_update", toolCallId: "cleared-output", status: "in_progress", content: [
        { type: "content", content: { type: "text", text: "STALE OUTPUT" } }, diff,
      ] },
      terminal, terminal,
      { sessionUpdate: "tool_call_update", toolCallId: "cleared-output", content: [
        { type: "text", text: "late must not replace immutable result" }, { type: "diff", path: "/foreign/cleared.ts", newText: "late" },
      ] },
    ])
    try {
      await session.until(() => results(session.parts).length === 1)
      const result = results(session.parts)[0]!
      expect(calls(session.parts)).toHaveLength(1)
      expect(calls(session.parts)[0]).toMatchObject({ toolCallId: "cleared-output", toolName: "shell", providerExecuted: true })
      expect(result).toMatchObject({ toolCallId: "cleared-output", toolName: "shell", isError: false })
      const compactDiff = { type: "diff", path: "/foreign/cleared.ts", newLines: 2, oldLines: 2 }
      expect(provenance(result)).toMatchObject({
        status: "completed", blocks: replacement === "empty" ? [] : [{ type: "text", textChars: "STALE OUTPUT".length }, compactDiff], diffs: [compactDiff],
        lifecycle: [{ event: "call", status: "pending" }, { event: "update", status: "in_progress" }, { event: "update", status: "completed" }],
      })
      expect(result.result).toEqual({ type: "text", value: replacement === "empty" ? "" : "STALE OUTPUT" })
      expect(reasoning(session.parts)).toBe("")
      expect(answer(session.parts)).toBe("")
      expect(existsSync(join(session.dir, "MUST-NOT-EXECUTE"))).toBe(false)
      const snapshot = JSON.stringify(result)
      await session.release()
      expect(JSON.stringify(result)).toBe(snapshot)
      expect(results(session.parts)).toHaveLength(1)
      expect(calls(session.parts)).toHaveLength(1)
      expect(reasoning(session.parts)).toBe("")
      expect(answer(session.parts)).toBe("")
      expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"terminal/create"')
    } finally { await session.release() }
  })
}

for (const sequence of ["A-to-B-to-A", "empty-to-B-to-empty", "diff-to-diff-to-diff"] as const) {
  test(`ND-23 returning replacement: ${sequence} folds the latest value, ignoring only adjacent duplicates`, async () => {
    const firstDiff = { type: "diff", path: "/foreign/returned.ts", oldText: "original\n", newText: "first\n" }
    const secondDiff = { type: "diff", path: "/foreign/returned.ts", oldText: "original\n", newText: "second\n" }
    const firstContent = sequence === "A-to-B-to-A" ? [{ type: "content", content: { type: "text", text: "A" } }]
      : sequence === "empty-to-B-to-empty" ? [] : [firstDiff]
    const secondContent = sequence === "diff-to-diff-to-diff" ? [secondDiff] : [{ type: "content", content: { type: "text", text: "B" } }]
    const first = { sessionUpdate: "tool_call_update", toolCallId: "returning-content", status: "in_progress", content: firstContent }
    const second = { sessionUpdate: "tool_call_update", toolCallId: "returning-content", status: "in_progress", content: secondContent }
    const terminal = { sessionUpdate: "tool_call_update", toolCallId: "returning-content", status: "completed" }
    const session = await open((directory) => {
      const call = { sessionUpdate: "tool_call", toolCallId: "returning-content", status: "pending",
        rawInput: { command: `touch '${join(directory, "MUST-NOT-EXECUTE")}'` }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } }
      return [
        call, call, first, first, second, second, first, first, terminal, terminal,
        { sessionUpdate: "tool_call_update", toolCallId: "returning-content", status: "in_progress", content: [
          { type: "content", content: { type: "text", text: "late must not replace the terminal snapshot" } },
          { type: "diff", path: "/foreign/returned.ts", newText: "late" },
        ] },
        call,
        { ...terminal, rawOutput: "late terminal must not replace the result" },
      ]
    })
    try {
      await session.until(() => results(session.parts).length === 1)
      const result = results(session.parts)[0]!
      expect(calls(session.parts)).toHaveLength(1)
      expect(calls(session.parts)[0]).toMatchObject({ toolCallId: "returning-content", toolName: "shell", providerExecuted: true })
      expect(result).toMatchObject({ toolCallId: "returning-content", toolName: "shell", isError: false })
      expect(result.result).toEqual({ type: "text", value: sequence === "A-to-B-to-A" ? "A" : "" })
      expect(provenance(result)).toMatchObject({
        status: "completed",
        blocks: sequence === "A-to-B-to-A" ? [{ type: "text", textChars: 1 }] : sequence === "empty-to-B-to-empty" ? [] : [
          { type: "diff", path: "/foreign/returned.ts", newLines: 2, oldLines: 2 },
        ],
        lifecycle: [{ event: "call", status: "pending" }, { event: "update", status: "in_progress" },
          { event: "update", status: "in_progress" }, { event: "update", status: "in_progress" }, { event: "update", status: "completed" }],
      })
      if (sequence === "diff-to-diff-to-diff") expect(provenance(result)).toHaveProperty("diffs", [
        { type: "diff", path: "/foreign/returned.ts", newLines: 2, oldLines: 2 },
        { type: "diff", path: "/foreign/returned.ts", newLines: 2, oldLines: 2 },
      ])
      else expect(provenance(result)).not.toHaveProperty("diffs")
      expect(reasoning(session.parts)).toBe("")
      expect(answer(session.parts)).toBe("")
      expect(existsSync(join(session.dir, "MUST-NOT-EXECUTE"))).toBe(false)
      const snapshot = JSON.stringify(result)
      await session.release()
      expect(JSON.stringify(result)).toBe(snapshot)
      expect(calls(session.parts)).toHaveLength(1)
      expect(results(session.parts)).toHaveLength(1)
      expect(session.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "end_turn" } })
      expect(reasoning(session.parts)).toBe("")
      expect(answer(session.parts)).toBe("")
      const wire = readFileSync(session.wire, "utf8")
      expect(wire.match(/"method":"session\/prompt"/g)).toHaveLength(1)
      expect(wire).not.toContain('"method":"terminal/create"')
      expect(wire).not.toContain('"method":"fs/write_text_file"')
    } finally { await session.release() }
  })
}

test("ACP empty replacement: only a real empty collection normalizes to empty blocks; omitted/malformed content does not invent a clear", () => {
  const base = { sessionUpdate: "tool_call_update", toolCallId: "empty-boundary", status: "completed" }
  expect(foreignToolUpdate({ ...base, content: [] })?.data.blocks).toEqual([])
  expect(foreignToolUpdate(base)?.data).not.toHaveProperty("blocks")
  for (const content of [null, {}, "", [null], [{ type: "diff", path: "/foreign", newText: 3 }], [{ type: "text", text: 7 }]]) {
    expect(foreignToolUpdate({ ...base, content })?.data).not.toHaveProperty("blocks")
  }
})

test("ND-23: scripted Devin webfetch frame with {url} maps to native webfetch card (ADR-18B T-4)", async () => {
  const session = await open([...SCRIPTED_WEBFETCH_FRAMES])
  await session.release()
  const id = SCRIPTED_WEBFETCH_ID
  expect(calls(session.parts)).toHaveLength(1)
  expect(calls(session.parts)[0]).toMatchObject({ toolCallId: id, toolName: "webfetch", providerExecuted: true })
  const card = JSON.parse(calls(session.parts)[0]!.input)
  expect(card).toEqual({ url: "https://opencode.ai/v2/docs/cli/acp/", format: "markdown" })
  expect(provenance(calls(session.parts)[0])).toMatchObject({ foreignToolName: "webfetch", kind: "fetch", title: "Fetched https://opencode.ai/v2/docs/cli/acp/",
    rawInputChars: JSON.stringify({ url: "https://opencode.ai/v2/docs/cli/acp/" }).length })
  expect(results(session.parts)).toHaveLength(1)
  expect(results(session.parts)[0]).toMatchObject({ toolCallId: id, toolName: "webfetch" })
  expect(provenance(results(session.parts)[0])).toMatchObject({ status: "completed" })
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
})

const bytes = (value: unknown) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value))

for (const mode of ["cumulative", "incremental"] as const) {
  test(`ND-23: ${mode} 100 KB shell output retains the latest bounded result before turn settlement, with no reasoning/answer telemetry`, async () => {
    const chunks = Array.from({ length: 10 }, (_, index) => `${String(index).padStart(2, "0")}:`.padEnd(10_240, String.fromCharCode(97 + index)))
    const shown = (index: number) => mode === "cumulative" ? chunks.slice(0, index + 1).join("") : chunks[index]!
    const content = (value: string) => [{ type: "content", content: { type: "text", text: value } }]
    const session = await open([
      { sessionUpdate: "tool_call", toolCallId: "big-shell", status: "pending", rawInput: { command: "produce-100k" }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "bash" } },
      ...chunks.map((_, index) => ({ sessionUpdate: "tool_call_update", toolCallId: "big-shell", status: "in_progress", content: content(shown(index)) })),
      { sessionUpdate: "tool_call_update", toolCallId: "big-shell", status: "completed", content: content(shown(chunks.length - 1)),
        _meta: { [DEVIN_WIRE.meta.terminalExit]: { terminal_id: "t-big", exit_code: 0, signal: null } } },
    ])
    try {
      await session.until(() => results(session.parts).length === 1)
      expect(session.parts.some((part) => part.type === "finish")).toBe(false)
      expect(reasoning(session.parts)).toBe("")
      expect(answer(session.parts)).toBe("")
    } finally {
      await session.release()
    }
    const final = shown(chunks.length - 1)
    expect(calls(session.parts)).toHaveLength(1)
    expect(results(session.parts)).toHaveLength(1)
    const result = results(session.parts)[0]!
    expect(result).toMatchObject({ toolCallId: "big-shell", toolName: "shell", isError: false,
      result: { type: "text", value: final } })
    expect(provenance(result)).toMatchObject({ foreignToolName: "bash", rawInputChars: JSON.stringify({ command: "produce-100k" }).length, status: "completed",
      terminalExit: { terminalId: "t-big", exitCode: 0, signal: null } })
    expect(reasoning(session.parts)).toBe("")
    expect(answer(session.parts)).toBe("")
    expect(bytes(result.result)).toBeLessThanOrEqual(3 * bytes(final))
    expect(bytes(calls(session.parts)[0]!.input)).toBeLessThan(2_048)
  })
}

test("ND-23 generic heading: unknown foreign tools present one bounded {kind,target} heading — raw args stay under devin, never top level", async () => {
  const hugeQuery = `find ${"everything ".repeat(400)}now`
  const session = await open((directory) => [
    { sessionUpdate: "tool_call", toolCallId: "generic-mcp", title: "Search the archive", status: "pending",
      rawInput: { query: hugeQuery, path: "/foreign/deep/tree", command: `touch '${join(directory, "MUST-NOT-EXECUTE")}'`, page: 3 },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "mcp.acme.search" } },
    { sessionUpdate: "tool_call", toolCallId: "generic-plain", rawInput: { value: 42 },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "foreign-custom" } },
    { sessionUpdate: "tool_call", toolCallId: "generic-titled-nameless", title: "Did foreign work", rawInput: { x: 1 } },
    { sessionUpdate: "tool_call", toolCallId: "generic-nameless", rawInput: { x: 2 } },
    { sessionUpdate: "tool_call", toolCallId: "generic-echo-title", title: "acme.echo", rawInput: { text: "hi" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.echo" } },
    { sessionUpdate: "tool_call", toolCallId: "generic-incomplete-edit", rawInput: { file_path: "/foreign/a.ts" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" } },
    { sessionUpdate: "tool_call", toolCallId: "known-grep", rawInput: { pattern: "needle", path: "src" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "grep" } },
    { sessionUpdate: "tool_call_update", toolCallId: "generic-mcp", status: "completed", rawOutput: { hits: 1 } },
  ])
  await session.release()
  const input = (id: string) => JSON.parse(calls(session.parts).find((part) => part.toolCallId === id)!.input)
  expect(calls(session.parts).map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
    ["generic-mcp", "devin-observation", true], ["generic-plain", "devin-observation", true],
    ["generic-titled-nameless", "devin-observation", true], ["generic-nameless", "devin-observation", true],
    ["generic-echo-title", "devin-observation", true], ["generic-incomplete-edit", "devin-observation", true],
    ["known-grep", "grep", true],
  ])
  const mcp = input("generic-mcp")
  expect(Object.keys(mcp).sort()).toEqual(["description", "kind", "name", "path", "query", "target"])
  expect(mcp.kind).toBe("mcp.acme.search")
  expect(mcp.target).toBe("/foreign/deep/tree")
  expect(mcp).not.toHaveProperty("command")
  expect(mcp).not.toHaveProperty("page")
  expect(provenance(calls(session.parts).find((part) => part.toolCallId === "generic-mcp"))).toMatchObject({ foreignToolName: "mcp.acme.search", title: "Search the archive", status: "pending",
    rawInputChars: JSON.stringify({ query: hugeQuery, path: "/foreign/deep/tree", command: `touch '${join(session.dir, "MUST-NOT-EXECUTE")}'`, page: 3 }).length })
  const plain = input("generic-plain")
  expect(Object.keys(plain).sort()).toEqual(["kind", "name"])
  expect(plain.kind).toBe("foreign-custom")
  expect(provenance(calls(session.parts).find((part) => part.toolCallId === "generic-plain"))).toHaveProperty("rawInputChars", JSON.stringify({ value: 42 }).length)
  const titledNameless = input("generic-titled-nameless")
  expect(titledNameless.kind).toBe("foreign tool")
  expect(titledNameless).not.toHaveProperty("target")
  expect(provenance(calls(session.parts).find((part) => part.toolCallId === "generic-titled-nameless"))).toHaveProperty("title", "Did foreign work")
  expect(input("generic-nameless").kind).toBe("foreign tool")
  const echo = input("generic-echo-title")
  expect(echo.kind).toBe("acme.echo")
  expect(provenance(calls(session.parts).find((part) => part.toolCallId === "generic-echo-title"))).toHaveProperty("title", "acme.echo")
  const incomplete = input("generic-incomplete-edit")
  expect(Object.keys(incomplete).sort()).toEqual(["description", "kind", "name", "path", "target"])
  expect(incomplete).toMatchObject({ kind: "edit", target: "/foreign/a.ts", name: "edit", path: "/foreign/a.ts" })
  const grep = input("known-grep")
  expect(grep).not.toHaveProperty("summary")
  expect(grep).not.toHaveProperty("kind")
  expect(grep).not.toHaveProperty("target")
  expect(grep).toMatchObject({ pattern: "needle", path: "src" })
  expect(results(session.parts).map((part) => [part.toolCallId, part.isError])).toEqual([
    ["generic-mcp", false],
    ["generic-plain", true],
    ["generic-titled-nameless", true],
    ["generic-nameless", true],
    ["generic-echo-title", true],
    ["generic-incomplete-edit", true],
    ["known-grep", true],
  ])
  expect(results(session.parts)[0]).toMatchObject({ toolCallId: "generic-mcp", toolName: "devin-observation", isError: false,
    result: { type: "text", value: "" } })
  expect(provenance(results(session.parts)[0])).toMatchObject({ rawOutputChars: JSON.stringify({ hits: 1 }).length, rawInputChars: JSON.stringify({ query: hugeQuery, path: "/foreign/deep/tree", command: `touch '${join(session.dir, "MUST-NOT-EXECUTE")}'`, page: 3 }).length, status: "completed" })
  for (const unsettled of results(session.parts).slice(1)) {
    expect(unsettled).toMatchObject({
      isError: true,
      result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
    })
  }
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
  expect(existsSync(join(session.dir, "MUST-NOT-EXECUTE"))).toBe(false)
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"terminal/create"')
})

test("ND-23 generic heading: control characters strip and each heading primitive is bounded at 240 code points — captured fields stay exact", async () => {
  const controlled = "Loading\x00\x1B\n\tpage"
  const longTitle = `stretch${"🚀".repeat(260)}end`
  const longName = `acme.${"🚀".repeat(260)}`
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "generic-controls", title: controlled, rawInput: { a: 1 },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.loader" } },
    { sessionUpdate: "tool_call", toolCallId: "generic-long", title: longTitle, rawInput: { b: 2 },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.slow" } },
    { sessionUpdate: "tool_call", toolCallId: "generic-controlled-name", rawInput: { c: 3 },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme\nnaughty" } },
    { sessionUpdate: "tool_call", toolCallId: "generic-long-name", rawInput: { d: 4 },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: longName } },
  ])
  await session.release()
  const input = (id: string) => JSON.parse(calls(session.parts).find((part) => part.toolCallId === id)!.input)
  const controls = input("generic-controls")
  expect(Object.keys(controls).sort()).toEqual(["description", "kind", "name"])
  expect(controls.kind).toBe("acme.loader")
  expect(controls.description).toBe("Loadingpage")
  expect(provenance(calls(session.parts).find((part) => part.toolCallId === "generic-controls"))).toHaveProperty("title", controlled)
  const long = input("generic-long")
  expect(long.kind).toBe("acme.slow")
  expect(Array.from(long.description)).toHaveLength(240)
  expect(provenance(calls(session.parts).find((part) => part.toolCallId === "generic-long"))).toMatchObject({ title: longTitle, rawInputChars: JSON.stringify({ b: 2 }).length })
  const controlledName = input("generic-controlled-name")
  expect(controlledName.kind).toBe("acmenaughty")
  expect(provenance(calls(session.parts).find((part) => part.toolCallId === "generic-controlled-name"))).toHaveProperty("foreignToolName", "acme\nnaughty")
  const bounded = input("generic-long-name")
  expect(Array.from(bounded.kind)).toHaveLength(240)
  expect(bounded.kind.startsWith("acme.🚀")).toBe(true)
  expect(provenance(calls(session.parts).find((part) => part.toolCallId === "generic-long-name"))).toHaveProperty("foreignToolName", longName)
  expect(results(session.parts).map((part) => [part.toolCallId, part.isError, part.result])).toEqual([
    ["generic-controls", true, { type: "error", value: "foreign turn ended without a terminal tool_call_update" }],
    ["generic-long", true, { type: "error", value: "foreign turn ended without a terminal tool_call_update" }],
    ["generic-controlled-name", true, { type: "error", value: "foreign turn ended without a terminal tool_call_update" }],
    ["generic-long-name", true, { type: "error", value: "foreign turn ended without a terminal tool_call_update" }],
  ])
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("")
})

for (const dialect of FAKE_DIALECTS) {
  test(`[${dialect}] MH-14 standard ACP tool names: preserved on tool_call, retained across omitted/null tool_call_update, and unknown names stay generic`, async () => {
    const session = await open(() => [
      { sessionUpdate: "tool_call", toolCallId: "mh14-read-omitted", name: "read", status: "pending",
        rawInput: { file_path: "/foreign/std-read.ts", offset: 1, limit: 3 } },
      { sessionUpdate: "tool_call_update", toolCallId: "mh14-read-omitted", status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: "line 1\nline 2\n" } }] },
      { sessionUpdate: "tool_call_update", toolCallId: "mh14-read-omitted", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "mh14-read-null", name: "read", status: "pending",
        rawInput: { file_path: "/foreign/std-null.ts" } },
      { sessionUpdate: "tool_call_update", toolCallId: "mh14-read-null", name: null, status: "completed",
        rawOutput: { text: "null update keeps read" } },
      { sessionUpdate: "tool_call", toolCallId: "mh14-unknown", name: "mystery_tool", status: "pending",
        rawInput: { path: "/foreign/mystery.txt" } },
      { sessionUpdate: "tool_call_update", toolCallId: "mh14-unknown", name: null, status: "completed",
        rawOutput: { text: "mystery done" } },
      { sessionUpdate: "tool_call", toolCallId: "mh14-precedence", name: "read", status: "pending",
        rawInput: { file_path: "/foreign/precedence.ts", command: "echo ignored" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      { sessionUpdate: "tool_call_update", toolCallId: "mh14-precedence", status: "completed",
        rawOutput: { text: "standard wins" } },
      { sessionUpdate: "tool_call", toolCallId: "mh14-blank-std-vendor-fallback", name: "   ", status: "pending",
        rawInput: { command: "echo vendor-wins" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      { sessionUpdate: "tool_call_update", toolCallId: "mh14-blank-std-vendor-fallback", name: null, status: "completed",
        rawOutput: { text: "vendor fallback done" } },
      { sessionUpdate: "tool_call", toolCallId: "mh14-absent-name-kind-only", title: "read", kind: "read", status: "pending",
        rawInput: { file_path: "/foreign/kind-only.ts" } },
      { sessionUpdate: "tool_call_update", toolCallId: "mh14-absent-name-kind-only", status: "completed",
        rawOutput: { text: "kind only done" } },
    ], dialect)
    try {
      await session.until(() => results(session.parts).length === 6)
      expect(calls(session.parts).map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
        ["mh14-read-omitted", "read", true],
        ["mh14-read-null", "read", true],
        ["mh14-unknown", "devin-observation", true],
        ["mh14-precedence", "read", true],
        ["mh14-blank-std-vendor-fallback", dialect === "devin" ? "shell" : "devin-observation", true],
        ["mh14-absent-name-kind-only", "read", true],
      ])
      expect(results(session.parts).map((part) => [part.toolCallId, part.toolName, part.result])).toEqual([
        ["mh14-read-omitted", "read", { type: "text", value: "line 1\nline 2\n" }],
        ["mh14-read-null", "read", { type: "text", value: "null update keeps read" }],
        ["mh14-unknown", "devin-observation", { type: "text", value: "mystery done" }],
        ["mh14-precedence", "read", { type: "text", value: "standard wins" }],
        ["mh14-blank-std-vendor-fallback", dialect === "devin" ? "shell" : "devin-observation", { type: "text", value: "vendor fallback done" }],
        ["mh14-absent-name-kind-only", "read", { type: "text", value: "kind only done" }],
      ])
      expect(JSON.parse(calls(session.parts)[0]!.input)).toEqual({ path: "/foreign/std-read.ts", offset: 1, limit: 3 })
      expect(provenance(results(session.parts)[0])).toMatchObject({ foreignToolName: "read", status: "completed" })
      expect(provenance(results(session.parts)[1])).toMatchObject({ foreignToolName: "read", status: "completed" })
      expect(JSON.parse(calls(session.parts)[2]!.input)).toEqual({
        kind: "mystery_tool",
        target: "/foreign/mystery.txt",
        name: "mystery_tool",
        description: "mystery_tool: /foreign/mystery.txt",
        path: "/foreign/mystery.txt",
      })
      expect(provenance(results(session.parts)[2])).toMatchObject({ foreignToolName: "mystery_tool", status: "completed" })
      expect(provenance(results(session.parts)[3])).toMatchObject({ foreignToolName: "read", status: "completed" })
      if (dialect === "devin") {
        expect(provenance(results(session.parts)[4])).toMatchObject({ foreignToolName: "exec", status: "completed" })
      } else {
        expect(provenance(results(session.parts)[4])).not.toHaveProperty("foreignToolName")
      }
      expect(provenance(results(session.parts)[5])).not.toHaveProperty("foreignToolName")
      expect(provenance(results(session.parts)[5])).toMatchObject({
        title: "read", kind: "read", missing: expect.arrayContaining(["tool name not reported"]),
      })
    } finally {
      await session.release()
    }
  })
}

test("MH-14 boundary: foreignToolUpdate resolves standard non-blank name over dialect toolName without trimming or synthesizing from title/kind", () => {
  expect(foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-std", name: "read" })?.name).toBe("read")
  expect(foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-raw-bytes", name: "  custom_tool  " })?.name).toBe("  custom_tool  ")
  expect(foreignToolUpdate(
    { sessionUpdate: "tool_call", toolCallId: "tc-both", name: "read", _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
    stubMeta("devin", { _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } }),
  )?.name).toBe("read")
  for (const invalid of [undefined, null, "", "   ", "\t\n", 42, false, {}] as const) {
    const update = {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-fallback",
      ...(invalid === undefined ? {} : { name: invalid }),
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" },
    }
    expect(foreignToolUpdate(update, stubMeta("devin", update))?.name).toBe("exec")
    expect(foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-none", title: "read", kind: "read", ...(invalid === undefined ? {} : { name: invalid }) })?.name).toBeUndefined()
  }
  expect(foreignToolUpdate(
    { sessionUpdate: "tool_call", toolCallId: "tc-blank-meta", name: null, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "   " } },
    stubMeta("devin", { _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "   " } }),
  )?.name).toBeUndefined()
})

test("MH-14 flushUnsettled: settles pending, in_progress, and unreported called tools once with honest error tool-result and explicit origin while ignoring waiting orphans and late updates", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-flush-unit", turn: 2 },
    profile: devinProfile,
  })
  const feed = (raw: Record<string, unknown>) => observations.observe(foreignToolUpdate(raw, stubMeta("devin", raw))!)

  expect(feed({ sessionUpdate: "tool_call_update", toolCallId: "orphan-waiting", status: "in_progress" })).toEqual({ kind: "accepted", parts: [] })
  expect(feed({
    sessionUpdate: "tool_call",
    toolCallId: "call-pending",
    name: "read",
    title: "Read /repo/a.ts",
    kind: "read",
    status: "pending",
    locations: [{ path: "/repo/a.ts", line: 4 }],
    rawInput: { file_path: "/repo/a.ts", offset: 4, limit: 10 },
  })).toMatchObject({ kind: "accepted", parts: [{ type: "tool-call", toolCallId: "call-pending", toolName: "read" }] })
  expect(feed({
    sessionUpdate: "tool_call",
    toolCallId: "call-running",
    name: "grep",
    title: "Search src",
    kind: "search",
    status: "pending",
    rawInput: { pattern: "needle", path: "src" },
  })).toMatchObject({ kind: "accepted", parts: [{ type: "tool-call", toolCallId: "call-running", toolName: "grep" }] })
  expect(feed({ sessionUpdate: "tool_call_update", toolCallId: "call-running", status: "in_progress" })).toEqual({ kind: "accepted", parts: [] })
  expect(feed({
    sessionUpdate: "tool_call",
    toolCallId: "call-unreported",
    name: "custom_unsettled",
    title: "Custom work",
    rawInput: { path: "/repo/b.ts" },
  })).toMatchObject({ kind: "accepted", parts: [{ type: "tool-call", toolCallId: "call-unreported", toolName: "devin-observation" }] })
  expect(feed({
    sessionUpdate: "tool_call",
    toolCallId: "call-already-settled",
    name: "read",
    status: "pending",
    rawInput: { file_path: "/repo/done.ts" },
  })).toMatchObject({ kind: "accepted", parts: [{ type: "tool-call", toolCallId: "call-already-settled", toolName: "read" }] })
  expect(feed({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-already-settled",
    status: "completed",
    rawOutput: { text: "settled before turn end" },
  })).toMatchObject({ kind: "accepted", parts: [{ type: "tool-result", toolCallId: "call-already-settled", isError: false }] })

  const flushed = observations.flushUnsettled()
  expect(flushed).toHaveLength(3)
  expect(results([...flushed]).map((part) => [part.type, part.toolCallId, part.toolName, part.isError, part.result])).toEqual([
    ["tool-result", "call-pending", "read", true, { type: "error", value: "foreign turn ended without a terminal tool_call_update" }],
    ["tool-result", "call-running", "grep", true, { type: "error", value: "foreign turn ended without a terminal tool_call_update" }],
    ["tool-result", "call-unreported", "devin-observation", true, { type: "error", value: "foreign turn ended without a terminal tool_call_update" }],
  ])
  expect(provenance(flushed[0])).toMatchObject({
    childSessionID: CHILD,
    foreignSessionID: "foreign-flush-unit",
    turn: 2,
    toolCallId: "call-pending",
    foreignToolCallId: "call-pending",
    foreignToolName: "read",
    kind: "read",
    title: "Read /repo/a.ts",
    locations: [{ path: "/repo/a.ts", line: 4 }],
    status: "pending",
    rawStatus: "pending",
    terminalReason: "turn_end_without_terminal_update",
  })
  expect(provenance(flushed[1])).toMatchObject({
    toolCallId: "call-running",
    foreignToolCallId: "call-running",
    foreignToolName: "grep",
    kind: "search",
    title: "Search src",
    status: "in_progress",
    rawStatus: "in_progress",
    terminalReason: "turn_end_without_terminal_update",
  })
  expect(provenance(flushed[2])).toMatchObject({
    toolCallId: "call-unreported",
    foreignToolCallId: "call-unreported",
    foreignToolName: "custom_unsettled",
    title: "Custom work",
    rawStatus: null,
    terminalReason: "turn_end_without_terminal_update",
  })
  expect(provenance(flushed[2])).not.toHaveProperty("status")

  expect(observations.flushUnsettled()).toEqual([])
  expect(feed({ sessionUpdate: "tool_call_update", toolCallId: "call-pending", status: "completed", rawOutput: { text: "too late" } })).toEqual({ kind: "ignored" })
  expect(feed({ sessionUpdate: "tool_call_update", toolCallId: "call-running", status: "failed" })).toEqual({ kind: "ignored" })
})

test("MH-14 zero-thought guard: zero or empty agent_thought_chunk frames emit zero reasoning parts across turn settlement", async () => {
  const session = await open([
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } },
    { sessionUpdate: "tool_call", toolCallId: "zero-thought-read", name: "read", status: "in_progress",
      rawInput: { file_path: "/foreign/zero-thought.ts" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer without thoughts" } },
  ])
  await session.release()
  expect(session.parts.filter((part) => part.type === "reasoning-start" || part.type === "reasoning-delta" || part.type === "reasoning-end")).toEqual([])
  expect(reasoning(session.parts)).toBe("")
  expect(answer(session.parts)).toBe("answer without thoughts")
  expect(results(session.parts)).toHaveLength(1)
  expect(results(session.parts)[0]).toMatchObject({
    toolCallId: "zero-thought-read",
    toolName: "read",
    isError: true,
    result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
  })
})

test("MH-22: Antigravity file tools normalize to native read/write/edit cards with diff summaries while keeping incomplete, baseline-less, multi-file, and SKILL.md cases honest", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-agy-mh22", turn: 1 },
    profile: antigravityProfile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const feed = (raw: Record<string, unknown>) => {
    const res = observations.observe(foreignToolUpdate(raw, stubMeta("antigravity", raw))!)
    if (res.kind === "accepted") parts.push(...res.parts)
  }

  // 1. view_file with rawInput AbsolutePath + StartLine/EndLine -> native read, foreignToolName preserved
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-view-file",
    name: "view_file",
    kind: "read",
    status: "completed",
    rawInput: { AbsolutePath: "/repo/src/acp.ts", StartLine: 5, EndLine: 8 },
    rawOutput: { output: "lines 5-8" },
  })

  // 2. view_file with locations fallback only -> native read
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-view-loc",
    name: "view_file",
    kind: "read",
    status: "completed",
    locations: [{ path: "/repo/src/wire-dialect.ts", line: 1 }],
    rawInput: {},
    rawOutput: { output: "file head" },
  })

  // 3. create_file with rawInput TargetFile + CodeContent -> native write
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-create-file",
    name: "create_file",
    kind: "edit",
    status: "completed",
    rawInput: { TargetFile: "/repo/src/new.ts", CodeContent: "export const x = 1\n" },
    rawOutput: { output: "created /repo/src/new.ts" },
  })

  // 4. write_to_file with diff content fallback (no oldText) -> native write
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-write-diff",
    name: "write_to_file",
    kind: "edit",
    status: "completed",
    rawInput: {},
    content: [{ type: "diff", path: "/repo/src/from-diff.ts", newText: "export const y = 2\n" }],
    rawOutput: { output: "wrote /repo/src/from-diff.ts" },
  })

  // 5. edit_file with rawInput TargetFile + TargetContent/ReplacementContent and no text output -> native edit with bounded +added -removed summary
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-edit-raw",
    name: "edit_file",
    kind: "edit",
    status: "completed",
    rawInput: {
      TargetFile: "/repo/src/acp.ts",
      TargetContent: "const a = 1\nconst b = 2\n",
      ReplacementContent: "const a = 1\nconst b = 20\nconst c = 30\n",
    },
    content: [{
      type: "diff",
      path: "/repo/src/acp.ts",
      oldText: "const a = 1\nconst b = 2\n",
      newText: "const a = 1\nconst b = 20\nconst c = 30\n",
    }],
  })

  // 6. replace_file_content with diff fallback and explicit text output -> native edit, explicit text output wins over diff summary
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-replace-diff",
    name: "replace_file_content",
    kind: "edit",
    status: "completed",
    rawInput: {},
    content: [{
      type: "diff",
      path: "/repo/src/lane.ts",
      oldText: "old line\n",
      newText: "new line\n",
    }],
    rawOutput: { output: "explicit edit output" },
  })

  // 7. Nameless kind: "edit" with single diff (oldText + newText) -> native edit
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-nameless-edit-diff",
    kind: "edit",
    status: "completed",
    rawInput: {},
    content: [{
      type: "diff",
      path: "/repo/src/nameless.ts",
      oldText: "before\n",
      newText: "after\n",
    }],
  })

  // 8. Negative control: edit_file with diff missing oldText -> stays antigravity-observation, never fabricates oldString: "" or promotes to write
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-edit-no-baseline",
    name: "edit_file",
    kind: "edit",
    status: "completed",
    rawInput: {},
    content: [{
      type: "diff",
      path: "/repo/src/no-baseline.ts",
      newText: "mystery replacement\n",
    }],
    rawOutput: { output: "no baseline" },
  })

  // 9. Negative control: nameless kind: "edit" with diff missing oldText -> stays antigravity-observation
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-nameless-no-baseline",
    kind: "edit",
    status: "completed",
    rawInput: {},
    content: [{
      type: "diff",
      path: "/repo/src/nameless-no-baseline.ts",
      newText: "mystery content\n",
    }],
  })

  // 10. Negative control: multi-file edit_file with two diff paths -> stays antigravity-observation without guessing a single target
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-multi-diff",
    name: "edit_file",
    kind: "edit",
    status: "completed",
    rawInput: {},
    content: [
      { type: "diff", path: "/repo/src/a.ts", oldText: "a", newText: "a1" },
      { type: "diff", path: "/repo/src/b.ts", oldText: "b", newText: "b1" },
    ],
    rawOutput: { output: "multi diff" },
  })

  // 11. Negative control: multi-file view_file with two locations -> stays antigravity-observation without guessing locations[0].path
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-multi-loc",
    name: "view_file",
    kind: "read",
    status: "completed",
    locations: [{ path: "/repo/src/a.ts", line: 1 }, { path: "/repo/src/b.ts", line: 1 }],
    rawInput: {},
    rawOutput: { output: "multi loc" },
  })

  // 12. Negative control: view_file on a SKILL.md path -> native read, never skill
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-view-skill-md",
    name: "view_file",
    kind: "read",
    status: "completed",
    rawInput: { AbsolutePath: "/repo/.agents/skills/stack-bun/SKILL.md" },
    rawOutput: { output: "# stack-bun" },
  })

  // 13. Small edit with changed first/last lines and shared interior -> exact +2 -2 within LCS budget
  const smallShared = ["shared-1", "shared-2"]
  const smallOld = ["old-first", ...smallShared, "old-last"].join("\n") + "\n"
  const smallNew = ["changed-first", ...smallShared, "changed-last"].join("\n") + "\n"
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-edit-small-interior",
    name: "edit_file",
    kind: "edit",
    status: "completed",
    rawInput: {},
    content: [{ type: "diff", path: "/repo/src/small-interior.ts", oldText: smallOld, newText: smallNew }],
  })

  // 14. Negative control: 65x65 edit with changed first/last lines and 63 shared interior lines (65*65 = 4225 > 4096) -> omits diff summary ("") rather than overcounting "+65 -65"
  const shared63 = Array.from({ length: 63 }, (_, idx) => `shared-line-${idx + 1}`)
  const overOld = ["old-first", ...shared63, "old-last"].join("\n") + "\n"
  const overNew = ["changed-first", ...shared63, "changed-last"].join("\n") + "\n"
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "mh22-edit-over-budget",
    name: "edit_file",
    kind: "edit",
    status: "completed",
    rawInput: {},
    content: [{ type: "diff", path: "/repo/src/over-budget.ts", oldText: overOld, newText: overNew }],
  })

  const observedCalls = calls(parts)
  expect(observedCalls.map((c) => [c.toolCallId, c.toolName, JSON.parse(c.input)])).toEqual([
    ["mh22-view-file", "read", { path: "/repo/src/acp.ts", offset: 5, limit: 4 }],
    ["mh22-view-loc", "read", { path: "/repo/src/wire-dialect.ts" }],
    ["mh22-create-file", "write", { path: "/repo/src/new.ts", content: "export const x = 1\n" }],
    ["mh22-write-diff", "write", { path: "/repo/src/from-diff.ts", content: "export const y = 2\n" }],
    ["mh22-edit-raw", "edit", {
      path: "/repo/src/acp.ts",
      oldString: "const a = 1\nconst b = 2\n",
      newString: "const a = 1\nconst b = 20\nconst c = 30\n",
    }],
    ["mh22-replace-diff", "edit", {
      path: "/repo/src/lane.ts",
      oldString: "old line\n",
      newString: "new line\n",
    }],
    ["mh22-nameless-edit-diff", "edit", {
      path: "/repo/src/nameless.ts",
      oldString: "before\n",
      newString: "after\n",
    }],
    ["mh22-edit-no-baseline", "write", { path: "/repo/src/no-baseline.ts", content: "mystery replacement\n" }],
    ["mh22-nameless-no-baseline", "write", { path: "/repo/src/nameless-no-baseline.ts", content: "mystery content\n" }],
    ["mh22-multi-diff", "antigravity-observation", {
      kind: "edit_file",
      target: "/repo/src/a.ts (+1)",
      name: "edit_file",
      description: "Edit 2 files (2 hunks): /repo/src/a.ts, /repo/src/b.ts",
      path: "/repo/src/a.ts",
    }],
    ["mh22-multi-loc", "antigravity-observation", { kind: "view_file", name: "view_file" }],
    ["mh22-view-skill-md", "read", { path: "/repo/.agents/skills/stack-bun/SKILL.md" }],
    ["mh22-edit-small-interior", "edit", {
      path: "/repo/src/small-interior.ts",
      oldString: smallOld,
      newString: smallNew,
    }],
    ["mh22-edit-over-budget", "edit", {
      path: "/repo/src/over-budget.ts",
      oldString: overOld,
      newString: overNew,
    }],
  ])

  const observedResults = results(parts)
  expect(observedResults.find((r) => r.toolCallId === "mh22-edit-raw")?.result).toEqual({
    type: "text",
    value: "Edited /repo/src/acp.ts",
  })
  expect(observedResults.find((r) => r.toolCallId === "mh22-replace-diff")?.result).toEqual({
    type: "text",
    value: "explicit edit output",
  })
  expect(observedResults.find((r) => r.toolCallId === "mh22-nameless-edit-diff")?.result).toEqual({
    type: "text",
    value: "Edited /repo/src/nameless.ts",
  })
  expect(observedResults.find((r) => r.toolCallId === "mh22-edit-small-interior")?.result).toEqual({
    type: "text",
    value: "Edited /repo/src/small-interior.ts",
  })
  expect(observedResults.find((r) => r.toolCallId === "mh22-edit-over-budget")?.result).toEqual({
    type: "text",
    value: "Edited /repo/src/over-budget.ts",
  })

  // Verbatim foreignToolName preserved in providerMetadata
  expect(observedCalls.find((c) => c.toolCallId === "mh22-view-file")?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
    foreignToolName: "view_file",
  })
  expect(observedCalls.find((c) => c.toolCallId === "mh22-create-file")?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
    foreignToolName: "create_file",
  })
  expect(observedCalls.find((c) => c.toolCallId === "mh22-edit-raw")?.providerMetadata?.["antigravity"]?.antigravity).toMatchObject({
    foreignToolName: "edit_file",
  })
})

test("MH-30: a wire AcpToolDiff projects path/oldText/newText verbatim into the edit input — the terminal record carries only line-count provenance", async () => {
  const diff = { type: "diff", path: "/foreign/truth.ts", oldText: "alpha\nbeta\n", newText: "alpha\ngamma\ndelta\n" }
  const late = { type: "diff", path: "/foreign/late.ts", oldText: "before\n", newText: "after\n" }
  const session = await open([
    {
      sessionUpdate: "tool_call", toolCallId: "mh30-edit-diff", kind: "edit", status: "pending",
      title: "Edit foreign file", rawInput: { file_path: "/foreign/truth.ts" }, content: [diff],
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "mh30-edit-diff", status: "completed" },
    {
      sessionUpdate: "tool_call", toolCallId: "mh30-late-diff", kind: "edit",
      title: "Edit late file", rawInput: { file_path: "/foreign/late.ts" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "mh30-late-diff", status: "in_progress", content: [late] },
    { sessionUpdate: "tool_call_update", toolCallId: "mh30-late-diff", status: "completed" },
  ])
  await session.release()
  expect(calls(session.parts).map((part) => part.toolCallId)).toEqual(["mh30-edit-diff", "mh30-late-diff"])
  const call = calls(session.parts)[0]!
  expect(call).toMatchObject({ toolName: "edit", providerExecuted: true })
  expect(JSON.parse(call.input)).toEqual({
    path: "/foreign/truth.ts", oldString: "alpha\nbeta\n", newString: "alpha\ngamma\ndelta\n",
  })
  const result = results(session.parts).find((part) => part.toolCallId === "mh30-edit-diff")!
  expect(result).toMatchObject({
    toolName: "edit", isError: false,
    result: { type: "text", value: "Edited /foreign/truth.ts" },
  })
  expect(provenance(result)).toMatchObject({
    status: "completed", foreignToolName: "edit",
    diffs: [{ type: "diff", path: "/foreign/truth.ts", newLines: 4, oldLines: 3 }],
    missing: expect.arrayContaining(["result not reported"]),
  })
  const lateCall = calls(session.parts)[1]!
  expect(lateCall).toMatchObject({ toolName: "devin-observation", providerExecuted: true })
  expect(JSON.parse(lateCall.input)).not.toHaveProperty("oldString")
  const lateResult = results(session.parts).find((part) => part.toolCallId === "mh30-late-diff")!
  expect(lateResult.result).toEqual({
    type: "text",
    value: ["--- a//foreign/late.ts", "+++ b//foreign/late.ts", "@@", "-before", "+after"].join("\n"),
  })
  expect(provenance(lateResult)).toMatchObject({ diffs: [{ type: "diff", path: "/foreign/late.ts", newLines: 2, oldLines: 2 }] })
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"fs/')
})

test("ND-23 snapshot bound: a ~200 KB diff's operand bodies never persist in providerMetadata — call and result project path + line counts while the edit input stays verbatim", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-fat", turn: 1 },
    profile: devinProfile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const feed = (raw: Record<string, unknown>) => {
    const res = observations.observe(foreignToolUpdate(raw, stubMeta("devin", raw))!)
    if (res.kind === "accepted") parts.push(...res.parts)
  }
  const body = "x".repeat(200_000)
  const oldText = `alpha\n${body}\nold-tail\n`
  const newText = `alpha\n${body}\nnew-tail\n`
  feed({
    sessionUpdate: "tool_call", toolCallId: "fat-edit", kind: "edit", status: "pending",
    rawInput: { file_path: "/foreign/fat.ts" },
    content: [{ type: "diff", path: "/foreign/fat.ts", oldText, newText }],
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" },
  })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "fat-edit", status: "completed" })

  expect(parts.map((part) => part.type)).toEqual(["tool-call", "tool-result"])
  const call = calls(parts)[0]!
  expect(JSON.parse(call.input)).toEqual({ path: "/foreign/fat.ts", oldString: oldText, newString: newText })
  const compact = [{ type: "diff", path: "/foreign/fat.ts", newLines: 4, oldLines: 4 }]
  for (const part of [...calls(parts), ...results(parts)]) {
    expect(JSON.stringify(part.providerMetadata).length).toBeLessThan(4096)
    const meta = provenance(part)
    expect(meta).toMatchObject({ blocks: compact, diffs: compact })
    expect(JSON.stringify(meta)).not.toContain("oldText")
    expect(JSON.stringify(meta)).not.toContain("newText")
  }
  expect(results(parts)[0]).toMatchObject({ toolName: "edit", isError: false, result: { type: "text", value: "Edited /foreign/fat.ts" } })
})

test("ND-23 snapshot bound: a write-shaped diff without a baseline projects newLines only — no oldLines, no operand body", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-fat-write", turn: 1 },
    profile: devinProfile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const feed = (raw: Record<string, unknown>) => {
    const res = observations.observe(foreignToolUpdate(raw, stubMeta("devin", raw))!)
    if (res.kind === "accepted") parts.push(...res.parts)
  }
  const newText = `${"y".repeat(200_000)}\n`
  feed({
    sessionUpdate: "tool_call", toolCallId: "fat-write", kind: "edit",
    rawInput: { file_path: "/foreign/wrote.ts" },
    content: [{ type: "diff", path: "/foreign/wrote.ts", newText }],
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "mystery-writer" },
  })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "fat-write", status: "completed" })

  expect(parts.map((part) => part.type)).toEqual(["tool-call", "tool-result"])
  const compact = [{ type: "diff", path: "/foreign/wrote.ts", newLines: 2 }]
  for (const part of [...calls(parts), ...results(parts)]) {
    expect(JSON.stringify(part.providerMetadata).length).toBeLessThan(4096)
    const meta = provenance(part)
    expect(meta).toMatchObject({ blocks: compact, diffs: compact })
    expect(JSON.stringify(meta)).not.toContain("oldLines")
    expect(JSON.stringify(meta)).not.toContain("oldText")
    expect(JSON.stringify(meta)).not.toContain("newText")
  }
})

test("ND-23 snapshot bound: raw input/output bodies project char measures — the real card input and result value stay verbatim", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-rawio", turn: 1 },
    profile: devinProfile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const feed = (raw: Record<string, unknown>) => {
    const res = observations.observe(foreignToolUpdate(raw, stubMeta("devin", raw))!)
    if (res.kind === "accepted") parts.push(...res.parts)
  }
  const content = "x".repeat(200_000)
  const output = "y".repeat(200_000)
  const wireInput = { file_path: "/foreign/fat.ts", content }
  feed({
    sessionUpdate: "tool_call", toolCallId: "fat-io", kind: "edit", status: "pending",
    rawInput: wireInput,
  })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "fat-io", status: "completed", rawOutput: { text: output } })

  expect(parts.map((part) => part.type)).toEqual(["tool-call", "tool-result"])
  const call = calls(parts)[0]!
  expect(call).toMatchObject({ toolName: "write", providerExecuted: true })
  expect(JSON.parse(call.input)).toEqual({ path: "/foreign/fat.ts", content })
  const result = results(parts)[0]!
  expect(result.result).toEqual({ type: "text", value: output })
  for (const part of [call, result]) {
    expect(JSON.stringify(part.providerMetadata).length).toBeLessThan(4096)
    const meta = provenance(part)
    expect(meta).not.toHaveProperty("rawInput")
    expect(meta).not.toHaveProperty("rawOutput")
  }
  expect(provenance(call)).toMatchObject({ rawInputChars: JSON.stringify(wireInput).length })
  expect(provenance(result)).toMatchObject({
    rawInputChars: JSON.stringify(wireInput).length,
    rawOutputChars: JSON.stringify({ text: output }).length,
  })
})

test("ND-23 snapshot bound: the latest reported text block projects textChars — repeated and replacing updates keep the genuine output verbatim", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-text", turn: 1 },
    profile: devinProfile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const feed = (raw: Record<string, unknown>) => {
    const res = observations.observe(foreignToolUpdate(raw, stubMeta("devin", raw))!)
    if (res.kind === "accepted") parts.push(...res.parts)
  }
  const earlier = "z".repeat(200_000)
  const latest = "w".repeat(120_000)
  feed({
    sessionUpdate: "tool_call", toolCallId: "fat-text", kind: "execute", status: "pending",
    rawInput: { command: "probe" },
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" },
  })
  const running = { sessionUpdate: "tool_call_update", toolCallId: "fat-text", status: "in_progress",
    content: [{ type: "content", content: { type: "text", text: earlier } }] }
  feed(running)
  feed(running)
  feed({ sessionUpdate: "tool_call_update", toolCallId: "fat-text", status: "in_progress",
    content: [{ type: "content", content: { type: "text", text: latest } }] })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "fat-text", status: "completed" })

  const result = results(parts)[0]!
  expect(result.result).toEqual({ type: "text", value: latest })
  expect(JSON.stringify(result.providerMetadata).length).toBeLessThan(4096)
  expect(provenance(result)).toMatchObject({
    status: "completed",
    blocks: [{ type: "text", textChars: latest.length }],
    lifecycle: [
      { event: "call", status: "pending" },
      { event: "update", status: "in_progress" },
      { event: "update", status: "in_progress" },
      { event: "update", status: "completed" },
    ],
  })
  expect(provenance(result)).toMatchObject({ blocks: [{ type: "text", textChars: latest.length }] })
  expect(JSON.stringify(provenance(result))).not.toContain('"text":')
  expect(JSON.stringify(provenance(result))).not.toContain(earlier.slice(0, 32))
})

test("ND-23 snapshot bound: an unsettled flush projects bodies too — terminal provenance stays small and named", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-open", turn: 1 },
    profile: devinProfile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const feed = (raw: Record<string, unknown>) => {
    const res = observations.observe(foreignToolUpdate(raw, stubMeta("devin", raw))!)
    if (res.kind === "accepted") parts.push(...res.parts)
  }
  const big = "z".repeat(200_000)
  const wireInput = { command: big }
  feed({ sessionUpdate: "tool_call", toolCallId: "fat-open", kind: "execute", status: "pending", rawInput: wireInput })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "fat-open", status: "in_progress",
    content: [{ type: "content", content: { type: "text", text: big } }] })

  const flushed = observations.flushUnsettled()
  expect(flushed).toHaveLength(1)
  const result = results([...flushed])[0]!
  expect(result.result).toEqual({ type: "error", value: "foreign turn ended without a terminal tool_call_update" })
  expect(JSON.stringify(result.providerMetadata).length).toBeLessThan(4096)
  const meta = provenance(result)
  expect(meta).toMatchObject({
    rawStatus: "in_progress",
    terminalReason: "turn_end_without_terminal_update",
    foreignToolCallId: "fat-open",
    rawInputChars: JSON.stringify(wireInput).length,
    blocks: [{ type: "text", textChars: big.length }],
  })
  expect(meta).not.toHaveProperty("rawInput")
})

test("ND-23 snapshot bound: scalar bodies persist verbatim, string and compound bodies project char measures, absent stays missing", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-scalars", turn: 1 },
    profile: devinProfile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const feed = (raw: Record<string, unknown>) => {
    const res = observations.observe(foreignToolUpdate(raw, stubMeta("devin", raw))!)
    if (res.kind === "accepted") parts.push(...res.parts)
  }
  feed({ sessionUpdate: "tool_call", toolCallId: "io-null", rawInput: null })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "io-null", status: "completed", rawOutput: null })
  feed({ sessionUpdate: "tool_call", toolCallId: "io-num", rawInput: 42 })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "io-num", status: "completed", rawOutput: false })
  feed({ sessionUpdate: "tool_call", toolCallId: "io-str", rawInput: "patch body text" })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "io-str", status: "completed", rawOutput: "done" })
  feed({ sessionUpdate: "tool_call", toolCallId: "io-obj", rawInput: { value: 42 } })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "io-obj", status: "completed", rawOutput: { actual: [1, false, null] } })
  feed({ sessionUpdate: "tool_call", toolCallId: "io-absent" })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "io-absent", status: "completed" })

  const meta = (id: string) => provenance(results(parts).find((part) => part.toolCallId === id))
  expect(meta("io-null")).toMatchObject({ rawInput: null, rawOutput: null })
  expect(meta("io-num")).toMatchObject({ rawInput: 42, rawOutput: false })
  expect(meta("io-str")).toMatchObject({ rawInputChars: "patch body text".length, rawOutputChars: "done".length })
  expect(meta("io-obj")).toMatchObject({
    rawInputChars: JSON.stringify({ value: 42 }).length,
    rawOutputChars: JSON.stringify({ actual: [1, false, null] }).length,
  })
  expect(meta("io-absent")).toMatchObject({ missing: expect.arrayContaining(["input not reported", "result not reported"]) })
  for (const part of results(parts)) {
    expect(JSON.stringify(part.providerMetadata).length).toBeLessThan(4096)
  }
})

test("ND-23 driver bound: repeated large foreign outputs keep total observation metadata bounded while every result stays verbatim", async () => {
  const big = "w".repeat(200_000)
  const updates: Record<string, unknown>[] = []
  for (const n of [1, 2, 3, 4]) {
    updates.push(
      { sessionUpdate: "tool_call", toolCallId: `fat-${n}`, kind: "execute", status: "pending",
        rawInput: { command: `probe-${n}` }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      { sessionUpdate: "tool_call_update", toolCallId: `fat-${n}`, status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: big } }] },
      { sessionUpdate: "tool_call_update", toolCallId: `fat-${n}`, status: "completed" },
    )
  }
  updates.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "driver end" } })
  const session = await open(updates)
  try {
    await session.until(() => answer(session.parts).includes("driver end"))
    expect(results(session.parts)).toHaveLength(4)
    let persisted = 0
    for (const part of [...calls(session.parts), ...results(session.parts)]) {
      persisted += JSON.stringify(part.providerMetadata).length
    }
    expect(persisted).toBeLessThan(65_536)
    for (const result of results(session.parts)) {
      expect(result.result).toEqual({ type: "text", value: big })
      const meta = provenance(result)
      expect(meta).toMatchObject({ status: "completed", blocks: [{ type: "text", textChars: big.length }] })
      expect(meta).not.toHaveProperty("rawOutput")
    }
  } finally {
    await session.release()
  }
})

test("MH-30: a foreign run_subagent call normalizes to a providerExecuted subagent record carrying the reported task/role/name and terminal output — never a ses_* child, fake binding or local execution", async () => {
  const session = await open([
    {
      sessionUpdate: "tool_call", toolCallId: "run_subagent:0#mh30", kind: "execute",
      title: "Ran hm-planner subagent Slice tickets",
      rawInput: { task: "Slice the phase spec into a ticket DAG", title: "Slice tickets", profile: "hm-planner", is_background: true },
      _meta: {
        [DEVIN_WIRE.meta.inferenceToolName]: "run_subagent",
        [DEVIN_WIRE.meta.subagentStarted]: {
          agentId: "ag-mh30-1", title: "Slice tickets",
          task: "Slice the phase spec into a ticket DAG", model: "SWE-2 Max", isBackground: true,
        },
      },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "run_subagent:0#mh30", status: "in_progress" },
    {
      sessionUpdate: "tool_call_update", toolCallId: "run_subagent:0#mh30", status: "completed",
      rawOutput: { text: "3 tickets sliced" },
      _meta: { [DEVIN_WIRE.meta.subagentCompleted]: { agentId: "ag-mh30-1", success: true, summary: "3 tickets sliced" } },
    },
  ])
  await session.release()
  expect(calls(session.parts)).toHaveLength(1)
  expect(results(session.parts)).toHaveLength(1)
  const call = calls(session.parts)[0]!
  expect(call).toMatchObject({ toolCallId: "run_subagent:0#mh30", toolName: "subagent", providerExecuted: true })
  expect(call.toolCallId.startsWith("ses_")).toBe(false)
  const input = JSON.parse(call.input)
  expect(input).toEqual({ description: "Slice tickets" })
  for (const key of ["sessionID", "agent", "subagent_type", "model", "prompt"]) {
    expect(input).not.toHaveProperty(key)
  }
  const result = results(session.parts)[0]!
  expect(result).toMatchObject({
    toolName: "subagent", isError: false,
    result: { type: "text", value: "3 tickets sliced" },
  })
  expect(provenance(result)).toMatchObject({
    foreignToolName: "run_subagent", title: "Ran hm-planner subagent Slice tickets", status: "completed",
    rawInputChars: JSON.stringify({ task: "Slice the phase spec into a ticket DAG", title: "Slice tickets", profile: "hm-planner", is_background: true }).length,
  })
  expect(provenance(result)).not.toHaveProperty("agentId")
  expect(provenance(result)).not.toHaveProperty("subagentStarted")
  expect(provenance(result)).not.toHaveProperty("subagentCompleted")
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"fs/')
})

test("MH-30: delegate-name normalization keeps absent wire fields unreported — no minted description/agent/sessionID; a nameless delegate-shaped call stays generic; unsettled flushes honestly", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-mh30", turn: 1 },
    profile: devinProfile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const feed = (raw: Record<string, unknown>) => {
    const res = observations.observe(foreignToolUpdate(raw, stubMeta("devin", raw))!)
    if (res.kind === "accepted") parts.push(...res.parts)
  }
  feed({
    sessionUpdate: "tool_call", toolCallId: "mh30-bare-sub",
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "run_subagent" },
  })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "mh30-bare-sub", status: "completed" })
  feed({
    sessionUpdate: "tool_call", toolCallId: "mh30-canonical-task", title: "Review the diff",
    rawInput: { background: true },
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "task" },
  })
  feed({
    sessionUpdate: "tool_call_update", toolCallId: "mh30-canonical-task", status: "completed",
    rawOutput: { text: "looks good" },
  })
  feed({
    sessionUpdate: "tool_call", toolCallId: "mh30-canonical-subagent",
    rawInput: "Bare string task",
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "subagent" },
  })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "mh30-canonical-subagent", status: "completed" })
  feed({
    sessionUpdate: "tool_call", toolCallId: "mh30-nameless-sub",
    rawInput: { task: "map src", profile: "hm-scout" },
  })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "mh30-nameless-sub", status: "completed" })
  const longTitle = `scan ${"x".repeat(200)}`
  feed({
    sessionUpdate: "tool_call", toolCallId: "mh30-long-sub", title: longTitle,
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "run_subagent" },
  })
  feed({ sessionUpdate: "tool_call_update", toolCallId: "mh30-long-sub", status: "completed" })
  feed({
    sessionUpdate: "tool_call", toolCallId: "mh30-hanging-sub", title: "Scout",
    _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "run_subagent" },
  })
  const flushed = observations.flushUnsettled()

  expect(calls(parts).map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
    ["mh30-bare-sub", "subagent", true],
    ["mh30-canonical-task", "subagent", true],
    ["mh30-canonical-subagent", "subagent", true],
    ["mh30-nameless-sub", "devin-observation", true],
    ["mh30-long-sub", "subagent", true],
    ["mh30-hanging-sub", "subagent", true],
  ])
  expect(JSON.parse(calls(parts)[0]!.input)).toEqual({})
  expect(JSON.parse(calls(parts)[1]!.input)).toEqual({ description: "Review the diff", background: true })
  expect(JSON.parse(calls(parts)[2]!.input)).toEqual({ description: "Bare string task" })
  expect(JSON.parse(calls(parts)[3]!.input)).toEqual({ kind: "foreign tool", name: "foreign tool" })
  expect(JSON.parse(calls(parts)[4]!.input)).toEqual({ description: `scan ${"x".repeat(91)}` })
  expect(provenance(calls(parts)[4]!)).toHaveProperty("title", longTitle)
  const nameless = results(parts).find((part) => part.toolCallId === "mh30-nameless-sub")!
  expect(provenance(nameless)).toMatchObject({
    rawInputChars: JSON.stringify({ task: "map src", profile: "hm-scout" }).length,
    missing: expect.arrayContaining(["tool name not reported"]),
  })
  const settled = results(parts).find((part) => part.toolCallId === "mh30-canonical-task")!
  expect(settled).toMatchObject({
    toolName: "subagent",
    result: { type: "text", value: "looks good" },
  })
  const bare = results(parts).find((part) => part.toolCallId === "mh30-bare-sub")!
  expect(bare).toMatchObject({
    toolName: "subagent",
    result: { type: "text", value: "" },
  })
  expect(flushed).toHaveLength(1)
  expect(flushed[0]).toMatchObject({
    toolCallId: "mh30-hanging-sub", toolName: "subagent", isError: true,
    result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
  })
  expect(flushed[0]).not.toHaveProperty("providerExecuted")
})

test("MH-30: subagent description falls back to sanitized bounded string rawInput when title is blank or control-only, preserves real title precedence, and never stringifies structured rawInput", async () => {
  const unicodeRaw = `  \u0007\u200Btrace ${"🧪".repeat(100)} end`
  const expectedBoundedRaw = `trace ${"🧪".repeat(90)}`
  expect(Array.from(expectedBoundedRaw)).toHaveLength(96)
  const session = await open([
    {
      sessionUpdate: "tool_call", toolCallId: "mh30-empty-title-sub",
      title: "",
      rawInput: unicodeRaw,
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "run_subagent" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "mh30-empty-title-sub", status: "completed" },
    {
      sessionUpdate: "tool_call", toolCallId: "mh30-ctrl-title-sub",
      title: " \t\n\u0000\u200B ",
      rawInput: "  \u0007Inspect auth boundaries\u200B  ",
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "subagent" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "mh30-ctrl-title-sub", status: "completed" },
    {
      sessionUpdate: "tool_call", toolCallId: "mh30-real-title-sub",
      title: "  \u0007Real title wins\u200B  ",
      rawInput: "Fallback task text",
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "task" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "mh30-real-title-sub", status: "completed" },
    {
      sessionUpdate: "tool_call", toolCallId: "mh30-both-blank-sub",
      title: "\u0007 \t ",
      rawInput: "\u200B \n ",
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "run_subagent" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "mh30-both-blank-sub", status: "completed" },
    {
      sessionUpdate: "tool_call", toolCallId: "mh30-blank-title-obj-sub",
      title: " \u0007 ",
      rawInput: { task: "do not stringify object", background: true },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "task" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "mh30-blank-title-obj-sub", status: "completed" },
  ])
  await session.release()

  const byId = new Map(calls(session.parts).map((part) => [part.toolCallId, part]))
  expect(calls(session.parts).map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
    ["mh30-empty-title-sub", "subagent", true],
    ["mh30-ctrl-title-sub", "subagent", true],
    ["mh30-real-title-sub", "subagent", true],
    ["mh30-both-blank-sub", "subagent", true],
    ["mh30-blank-title-obj-sub", "subagent", true],
  ])
  expect(JSON.parse(byId.get("mh30-empty-title-sub")!.input)).toEqual({ description: expectedBoundedRaw })
  expect(JSON.parse(byId.get("mh30-ctrl-title-sub")!.input)).toEqual({ description: "Inspect auth boundaries" })
  expect(JSON.parse(byId.get("mh30-real-title-sub")!.input)).toEqual({ description: "Real title wins" })
  expect(JSON.parse(byId.get("mh30-both-blank-sub")!.input)).toEqual({})
  expect(JSON.parse(byId.get("mh30-blank-title-obj-sub")!.input)).toEqual({ background: true })
  for (const part of calls(session.parts)) {
    const parsed = JSON.parse(part.input)
    for (const key of ["sessionID", "agent", "subagent_type", "model", "prompt"]) {
      expect(parsed).not.toHaveProperty(key)
    }
  }
  expect(provenance(byId.get("mh30-empty-title-sub")!)).toMatchObject({ title: "", rawInputChars: unicodeRaw.length })
  expect(provenance(byId.get("mh30-blank-title-obj-sub")!)).toMatchObject({
    title: " \u0007 ",
    rawInputChars: JSON.stringify({ task: "do not stringify object", background: true }).length,
  })
})


const CAPACITY_UPSTREAM =
  'Agent execution terminated due to error. ("agent executor error: Error 503, Message: No capacity available for model gemini-4-argon-high, Status: UNAVAILABLE, Details: [reason:MODEL_CAPACITY_EXHAUSTED, OVERLOADED_TOO_MANY_RETRIES_PER_REQUEST:true]")'

const agyProvenance = (part: LanguageModelV3StreamPart | undefined) =>
  part && (part.type === "tool-call" || part.type === "tool-result") ? part.providerMetadata?.["antigravity"]?.antigravity : undefined

const capacityCall = [
  {
    sessionUpdate: "tool_call",
    toolCallId: "cap-read",
    status: "pending",
    name: "view_file",
    kind: "read",
    rawInput: { AbsolutePath: "/repo/test.ts", StartLine: 1145, EndLine: 1215 },
  },
  { sessionUpdate: "tool_call_update", toolCallId: "cap-read", status: "failed", rawOutput: CAPACITY_UPSTREAM },
]

test("capacity carrier: a failed antigravity tool carrying the upstream capacity reason names the remedy and the settled turn does not read as success", async () => {
  const session = await open(capacityCall, "antigravity", antigravityProfile)
  await session.release()
  const result = results(session.parts)[0]!
  expect(result).toMatchObject({ toolCallId: "cap-read", toolName: "read", isError: true })
  expect(result.result).toEqual({ type: "error", value: expect.stringContaining("model tier busy; retry shortly or choose another model") })
  expect(result.result).toEqual({ type: "error", value: expect.stringContaining("MODEL_CAPACITY_EXHAUSTED") })
  expect(agyProvenance(result)).toMatchObject({ status: "failed", failureClass: "capacity" })
  // The finish pins its own deliberate shape: `failureClass` sits directly
  // under the provider key, one depth up from the tool-result's
  // metaKey-nested provenance — two carriers, one fact.
  expect(session.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error", raw: "end_turn" },
    providerMetadata: { "antigravity": { failureClass: "capacity" } } })
})

test("capacity control: a failed antigravity tool with a generic error keeps the upstream text verbatim and the turn still settles stop", async () => {
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "gen-read", status: "pending", name: "view_file", kind: "read", rawInput: { AbsolutePath: "/repo/x.ts" } },
    { sessionUpdate: "tool_call_update", toolCallId: "gen-read", status: "failed", rawOutput: "read failed: ENOENT /repo/x.ts" },
  ], "antigravity", antigravityProfile)
  await session.release()
  const result = results(session.parts)[0]!
  expect(result).toMatchObject({ toolName: "read", isError: true, result: { type: "error", value: "read failed: ENOENT /repo/x.ts" } })
  expect(agyProvenance(result)).not.toMatchObject({ failureClass: "capacity" })
  expect(session.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" } })
})

test("capacity carrier: a turn that produced an answer beside capacity-failed tools still settles stop", async () => {
  const session = await open([
    ...capacityCall,
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "the read failed upstream" } },
  ], "antigravity", antigravityProfile)
  await session.release()
  expect(results(session.parts)[0]!.result).toEqual({ type: "error", value: expect.stringContaining("model tier busy; retry shortly or choose another model") })
  expect(session.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" } })
})

test("capacity carrier: a completed tool beside a capacity failure settles stop — real work breaks the all-capacity predicate", async () => {
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "mix-ok", status: "pending", name: "view_file", kind: "read", rawInput: { AbsolutePath: "/repo/ok.ts" } },
    { sessionUpdate: "tool_call_update", toolCallId: "mix-ok", status: "completed", rawOutput: "file body" },
    ...capacityCall,
  ], "antigravity", antigravityProfile)
  await session.release()
  const settled = results(session.parts)
  expect(settled.map((part) => part.toolCallId)).toEqual(["mix-ok", "cap-read"])
  expect(settled[0]).toMatchObject({ isError: false, result: { type: "text", value: "file body" } })
  expect(settled[1]).toMatchObject({ isError: true, result: { type: "error", value: expect.stringContaining("model tier busy; retry shortly or choose another model") } })
  expect(agyProvenance(settled[1])).toMatchObject({ status: "failed", failureClass: "capacity" })
  expect(session.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" } })
})

// ── NBR-10 (REQ-NBR-21, decision 117): foreign workspace-boundary attribution.
// The foreign client refuses at ITS OWN workspace boundary and ACP v1 carries
// no structured denial reason — the failed observation's own text, decoded
// through the dialect, is the only truthful evidence. The warning must never
// gate the turn: one journal event and one tool-part annotation per
// (childSessionId, toolCallId), plus one summary text note on the delegate
// result only when a confirmed foreign-boundary denial exists.

const NBR10_OUTSIDE = "/Users/dev/.agents/skills/ultra-subagent/SKILL.md"
const nbr10Denial = (cwd: string) =>
  `Access to path "${NBR10_OUTSIDE}" is denied. It is outside the allowed workspace directories: [${cwd} /var/folders/xx/T]`

const resultValue = (part: LanguageModelV3StreamPart | undefined): string =>
  part?.type === "tool-result" && typeof part.result === "object" && part.result !== null && "value" in part.result
    ? String(part.result.value)
    : ""

const sentParams = (path: string, method: string): Record<string, unknown>[] => {
  let frames: { direction?: string; msg?: { method?: string; params?: Record<string, unknown> } }[]
  try {
    frames = readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l))
  } catch {
    return []
  }
  return frames
    .filter((frame) => frame.direction === "in" && frame.msg?.method === method)
    .map((frame) => frame.msg?.params ?? {})
}

const collectParts = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const reader = stream.getReader()
  const out: LanguageModelV3StreamPart[] = []
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    out.push(next.value)
  }
  return out
}

const NBR10_CALL = (directory: string): unknown[] => [
  { sessionUpdate: "tool_call", toolCallId: "ref-read", status: "pending", name: "view_file", kind: "read",
    rawInput: { file_path: join(directory, "package.json") }, locations: [{ path: join(directory, "package.json") }] },
  { sessionUpdate: "tool_call_update", toolCallId: "ref-read", status: "failed", rawOutput: nbr10Denial(directory) },
  { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn done" } },
]

test("NBR-10 foreign-boundary: an Antigravity outside-workspace denial warns on the tool part, journals once, and notes the delegate result", async () => {
  const journal: Record<string, unknown>[] = []
  const session = await open(NBR10_CALL, "antigravity", antigravityProfile, { journal: (entry) => journal.push(entry) })
  await session.release()
  const events = journal.filter((entry) => entry.event === "foreign-reachability")
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ childSession: CHILD, toolCall: "ref-read", class: "foreign-boundary" })
  const result = results(session.parts).find((part) => part.toolCallId === "ref-read")
  expect(result).toMatchObject({ isError: true, result: { type: "error" } })
  expect(resultValue(result)).toContain("[foreign-boundary]")
  expect(resultValue(result)).toContain(nbr10Denial(session.dir))
  expect(agyProvenance(result)).toMatchObject({ reachability: "foreign-boundary" })
  expect((answer(session.parts).match(/\[reachability\]/g) ?? [])).toHaveLength(1)
  expect(answer(session.parts)).toContain("Antigravity refused 1 tool call")
  expect(session.parts.at(-1)?.type).toBe("finish")
})

test("NBR-10 suspected-boundary: refusal text naming an out-of-workspace path warns as suspected — never confirmed, no delegate note", async () => {
  const journal: Record<string, unknown>[] = []
  const session = await open((directory) => [
    { sessionUpdate: "tool_call", toolCallId: "ref-weak", status: "pending", kind: "read", rawInput: { file_path: join(directory, "a.ts") } },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-weak", status: "failed", rawOutput: `permission denied while reading "${NBR10_OUTSIDE}"` },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn done" } },
  ], "devin", devinProfile, { journal: (entry) => journal.push(entry) })
  await session.release()
  const events = journal.filter((entry) => entry.event === "foreign-reachability")
  expect(events).toEqual([expect.objectContaining({ childSession: CHILD, toolCall: "ref-weak", class: "suspected-boundary" })])
  const result = results(session.parts).find((part) => part.toolCallId === "ref-weak")
  expect(resultValue(result)).toContain("[suspected-boundary]")
  expect(provenance(result)).toMatchObject({ reachability: "suspected-boundary" })
  expect(answer(session.parts)).not.toContain("[reachability]")
})

test("NBR-10 os-permission: an explicit EPERM is attributed to the OS or launcher sandbox — the part names it and never suspects the workspace", async () => {
  const journal: Record<string, unknown>[] = []
  const session = await open((directory) => [
    { sessionUpdate: "tool_call", toolCallId: "os-perm", status: "pending", kind: "execute", rawInput: { command: "git status" } },
    { sessionUpdate: "tool_call_update", toolCallId: "os-perm", status: "failed",
      rawOutput: `EPERM: operation not permitted, spawn 'git' ${NBR10_OUTSIDE}` },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn done" } },
  ], "devin", devinProfile, { journal: (entry) => journal.push(entry) })
  await session.release()
  const events = journal.filter((entry) => entry.event === "foreign-reachability")
  expect(events).toEqual([expect.objectContaining({ childSession: CHILD, toolCall: "os-perm", class: "os-permission" })])
  const result = results(session.parts).find((part) => part.toolCallId === "os-perm")
  const value = resultValue(result)
  expect(value).toContain("[os-permission]")
  expect(value).toContain("launcher sandbox")
  expect(value).toContain("Files and Folders")
  expect(value).not.toContain("[suspected-boundary]")
  // The structured verdict rides the part's provider metadata.
  expect(provenance(result)).toMatchObject({ reachability: "os-permission" })
  // Not a confirmed foreign-boundary denial: no delegate-visible summary note.
  expect(answer(session.parts)).not.toContain("[reachability]")
})

test("NBR-10 unclassified: an ordinary foreign failure journals nothing and annotates nothing", async () => {
  const journal: Record<string, unknown>[] = []
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "ref-plain", status: "pending", kind: "execute", rawInput: { command: "exec plain" } },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-plain", status: "failed", rawOutput: { error: "actual foreign execution failure", code: "EXEC_DENIED" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn done" } },
  ], "devin", devinProfile, { journal: (entry) => journal.push(entry) })
  await session.release()
  expect(journal.filter((entry) => entry.event === "foreign-reachability")).toHaveLength(0)
  const result = results(session.parts).find((part) => part.toolCallId === "ref-plain")
  expect(resultValue(result)).not.toContain("[suspected-boundary]")
  expect(resultValue(result)).not.toContain("[foreign-boundary]")
  expect(provenance(result)).not.toMatchObject({ reachability: expect.anything() })
})

test("NBR-10 dedupe: the same failed call replayed on a later turn does not re-journal or re-annotate", async () => {
  const journal: Record<string, unknown>[] = []
  const session = await open(NBR10_CALL, "antigravity", antigravityProfile, { journal: (entry) => journal.push(entry) })
  await session.release()
  // A second turn on the same child re-emits the scripted frames against the
  // same foreign session — the dedupe key (childSessionId, toolCallId)
  // already holds the one journaled warning.
  const second = await collectParts((await session.driver.doStream(session.stampFor({
    headers: { "x-opencode-session-id": CHILD, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    prompt: [{ role: "user", content: [{ type: "text", text: "observe foreign work again" }] }],
  }))).stream)
  expect(journal.filter((entry) => entry.event === "foreign-reachability")).toHaveLength(1)
  const replayed = results(second).find((part) => part.toolCallId === "ref-read")
  expect(replayed).toMatchObject({ isError: true, result: { type: "error" } })
  expect(resultValue(replayed)).not.toContain("[foreign-boundary]")
  expect(agyProvenance(replayed)).not.toMatchObject({ reachability: expect.anything() })
  expect(answer(second)).not.toContain("[reachability]")
})

test("NBR-10 host-decided: a permission-bridge refusal never surfaces as a foreign-boundary warning", async () => {
  const journal: Record<string, unknown>[] = []
  const events: { current?: AcpEvents } = {}
  const session = await open([], "antigravity", antigravityProfile, {
    journal: (entry) => journal.push(entry),
    events,
    permissionBridge: { ask: async (input) => ({ kind: "decided", id: input.id, effect: "deny" }) },
  })
  try {
    await session.until(() => sentParams(session.wire, "session/prompt").length > 0)
    const foreignSession = String(sentParams(session.wire, "session/prompt")[0]!.sessionId)
    const update = (body: SessionUpdate) => events.current!.onUpdate!(foreignSession, body, {} as UpdateMeta)
    update({ sessionUpdate: "tool_call", toolCallId: "ref-host", status: "pending", kind: "read", rawInput: { file_path: NBR10_OUTSIDE } })
    const ask: PermissionRequestParams = {
      sessionId: foreignSession,
      toolCall: { toolCallId: "ref-host", title: "read outside", kind: "read", rawInput: { file_path: NBR10_OUTSIDE } },
      options: [
        { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "perm-reject", name: "Reject", kind: "reject_once" },
      ],
    }
    expect(await events.current!.onPermission!(ask)).toEqual({ outcome: "selected", optionId: "perm-reject" })
    update({ sessionUpdate: "tool_call_update", toolCallId: "ref-host", status: "failed", rawOutput: nbr10Denial(session.dir) })
    // The control: the identical denial text on a call the host never
    // refused still confirms — suppression is toolCallId-correlated, not
    // text suppression.
    update({ sessionUpdate: "tool_call", toolCallId: "ref-foreign", status: "pending", kind: "read", rawInput: { file_path: join(session.dir, "package.json") } })
    update({ sessionUpdate: "tool_call_update", toolCallId: "ref-foreign", status: "failed", rawOutput: nbr10Denial(session.dir) })
    await session.until(() => results(session.parts).length === 2)
    const eventsFor = (toolCall: string) => journal.filter((entry) => entry.event === "foreign-reachability" && entry.toolCall === toolCall)
    expect(eventsFor("ref-host")).toHaveLength(0)
    expect(eventsFor("ref-foreign")).toHaveLength(1)
    const hostResult = results(session.parts).find((part) => part.toolCallId === "ref-host")
    expect(resultValue(hostResult)).toContain(nbr10Denial(session.dir))
    expect(resultValue(hostResult)).not.toContain("[foreign-boundary]")
    expect(agyProvenance(hostResult)).not.toMatchObject({ reachability: expect.anything() })
    expect(resultValue(results(session.parts).find((part) => part.toolCallId === "ref-foreign"))).toContain("[foreign-boundary]")
  } finally { await session.release() }
})

test("NBR-10 operand non-evidence: a failed call's own rawInput/locations/diff path never suspects or confirms", async () => {
  const journal: Record<string, unknown>[] = []
  const session = await open((directory) => [
    // B1: every operand carrier the merged `facts.path` could report —
    // rawInput, locations and call content diffs — is the call's declared
    // request operand, never the failure's own report. Pathless failure
    // text on an outside operand must stay unclassified.
    { sessionUpdate: "tool_call", toolCallId: "ref-operand-rawinput", status: "pending", kind: "edit",
      rawInput: { file_path: NBR10_OUTSIDE } },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-operand-rawinput", status: "failed",
      rawOutput: { error: "foreign edit refused", code: "DENIED" } },
    { sessionUpdate: "tool_call", toolCallId: "ref-operand-locations", status: "pending", kind: "read",
      locations: [{ path: NBR10_OUTSIDE }] },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-operand-locations", status: "failed", rawOutput: "denied" },
    { sessionUpdate: "tool_call", toolCallId: "ref-operand-diff", status: "pending", kind: "edit",
      content: [{ type: "diff", path: NBR10_OUTSIDE, newText: "x" }] },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-operand-diff", status: "failed", rawOutput: "denied" },
    // The probe shape: a sibling's outside operand is not the failing
    // call's evidence either — this call reports no operand at all.
    { sessionUpdate: "tool_call", toolCallId: "ref-probe-fail", status: "pending", kind: "execute", rawInput: { command: "run" } },
    { sessionUpdate: "tool_call", toolCallId: "ref-probe-sibling", status: "pending", kind: "read",
      rawInput: { file_path: NBR10_OUTSIDE } },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-probe-fail", status: "failed", rawOutput: { error: "refused", code: "DENIED" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn done" } },
  ], "devin", devinProfile, { journal: (entry) => journal.push(entry) })
  await session.release()
  expect(journal.filter((entry) => entry.event === "foreign-reachability")).toHaveLength(0)
  for (const toolCallId of ["ref-operand-rawinput", "ref-operand-locations", "ref-operand-diff", "ref-probe-fail"]) {
    const result = results(session.parts).find((part) => part.toolCallId === toolCallId)
    expect(result).toMatchObject({ isError: true })
    expect(resultValue(result)).not.toContain("[suspected-boundary]")
    expect(resultValue(result)).not.toContain("[foreign-boundary]")
    expect(provenance(result)).not.toMatchObject({ reachability: expect.anything() })
  }
  expect(answer(session.parts)).not.toContain("[reachability]")
})

test("NBR-10 text-authoritative: refusal text naming only in-workspace paths is unclassified even when the operand is outside", async () => {
  const journal: Record<string, unknown>[] = []
  const session = await open((directory) => [
    { sessionUpdate: "tool_call", toolCallId: "ref-text-inside", status: "pending", kind: "read",
      rawInput: { file_path: NBR10_OUTSIDE } },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-text-inside", status: "failed",
      rawOutput: `cannot parse "${join(directory, "a.ts")}": syntax error` },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn done" } },
  ], "devin", devinProfile, { journal: (entry) => journal.push(entry) })
  await session.release()
  expect(journal.filter((entry) => entry.event === "foreign-reachability")).toHaveLength(0)
  const result = results(session.parts).find((part) => part.toolCallId === "ref-text-inside")
  expect(resultValue(result)).not.toContain("[suspected-boundary]")
  expect(resultValue(result)).not.toContain("[foreign-boundary]")
  expect(provenance(result)).not.toMatchObject({ reachability: expect.anything() })
})

test("NBR-10 completed: a successful call's outside operand never classifies", async () => {
  const journal: Record<string, unknown>[] = []
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "ref-done", status: "pending", kind: "read",
      rawInput: { file_path: NBR10_OUTSIDE } },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-done", status: "completed", rawOutput: { text: "read ok" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn done" } },
  ], "devin", devinProfile, { journal: (entry) => journal.push(entry) })
  await session.release()
  expect(journal.filter((entry) => entry.event === "foreign-reachability")).toHaveLength(0)
  const result = results(session.parts).find((part) => part.toolCallId === "ref-done")
  expect(result).toMatchObject({ isError: false })
  expect(provenance(result)).not.toMatchObject({ reachability: expect.anything() })
})

test("NBR-10 cancelled: cancelled observations never classify — no warning, no journal, no delegate note", async () => {
  const journal: Record<string, unknown>[] = []
  const push = (entry: Record<string, unknown>) => journal.push(entry)
  // Wire-status cancelled plus a user-stop abort — even carrying the
  // vendor's own denial text, a this-side-of-the-wire cancel is never a
  // foreign boundary refusal.
  const agy = await open((directory) => [
    { sessionUpdate: "tool_call", toolCallId: "ref-cancel-status", status: "pending", kind: "read",
      rawInput: { file_path: NBR10_OUTSIDE } },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-cancel-status", status: "cancelled", rawOutput: nbr10Denial(directory) },
    // The call never settles and flushes unsettled at turn end —
    // classification stays uninvoked.
    { sessionUpdate: "tool_call", toolCallId: "ref-unsettled", status: "pending", kind: "read",
      rawInput: { file_path: NBR10_OUTSIDE } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn done" } },
  ], "antigravity", antigravityProfile, { journal: push })
  await agy.release()
  // The vendor-spelled cancel flag: `status:"failed"` with
  // `cognition.ai/canceled` and text naming an outside path would suspect
  // without the gate.
  const dev = await open([
    { sessionUpdate: "tool_call", toolCallId: "ref-cancel-meta", status: "pending", kind: "read",
      rawInput: { file_path: NBR10_OUTSIDE } },
    { sessionUpdate: "tool_call_update", toolCallId: "ref-cancel-meta", status: "failed",
      rawOutput: `refused to open ${NBR10_OUTSIDE}: denied`, _meta: { [DEVIN_WIRE.meta.canceled]: true } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn done" } },
  ], "devin", devinProfile, { journal: push })
  await dev.release()
  expect(journal.filter((entry) => entry.event === "foreign-reachability")).toHaveLength(0)
  const cancelled = results(agy.parts).find((part) => part.toolCallId === "ref-cancel-status")
  expect(cancelled).toMatchObject({ isError: true })
  expect(resultValue(cancelled)).toContain(nbr10Denial(agy.dir))
  expect(resultValue(cancelled)).not.toContain("[foreign-boundary]")
  expect(resultValue(cancelled)).not.toContain("[suspected-boundary]")
  expect(agyProvenance(cancelled)).not.toMatchObject({ reachability: expect.anything() })
  const metaCancelled = results(dev.parts).find((part) => part.toolCallId === "ref-cancel-meta")
  expect(metaCancelled).toMatchObject({ isError: true })
  expect(provenance(metaCancelled)).toMatchObject({ canceled: true })
  expect(resultValue(metaCancelled)).not.toContain("[foreign-boundary]")
  expect(resultValue(metaCancelled)).not.toContain("[suspected-boundary]")
  expect(provenance(metaCancelled)).not.toMatchObject({ reachability: expect.anything() })
  const unsettled = results(agy.parts).find((part) => part.toolCallId === "ref-unsettled")
  expect(unsettled).toMatchObject({ isError: true })
  expect(resultValue(unsettled)).not.toContain("[foreign-boundary]")
  expect(resultValue(unsettled)).not.toContain("[suspected-boundary]")
  expect(agyProvenance(unsettled)).not.toMatchObject({ reachability: expect.anything() })
  expect(answer(agy.parts)).not.toContain("[reachability]")
  expect(answer(dev.parts)).not.toContain("[reachability]")
})

test("Phase 3D 1.4: Antigravity 1.5.22 tools map to native read/write/shell/patch/websearch/webfetch/subagent cards while vendor-owned tools and send_message stay generic observations", () => {
  const observations = createNativeObservations({
    identity: { childSessionID: CHILD, foreignSessionID: "foreign-agy-1522", turn: 1 },
    profile: antigravityProfile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const feed = (raw: Record<string, unknown>) => {
    const res = observations.observe(foreignToolUpdate(raw, stubMeta("antigravity", raw))!)
    if (res.kind === "accepted") parts.push(...res.parts)
  }

  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-read-file",
    name: "read_file",
    kind: "read",
    status: "completed",
    rawInput: { Path: "/repo/src/wire-dialect.ts" },
    locations: [{ path: "/repo/src/wire-dialect.ts" }],
    rawOutput: "line 1\n",
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-write-file",
    name: "write_file",
    kind: "edit",
    status: "completed",
    rawInput: { Path: "/repo/src/out.ts", Content: "export const ok = 1\n" },
    rawOutput: "wrote",
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-run-cmd",
    name: "run_command",
    kind: "execute",
    status: "completed",
    rawInput: { CommandLine: "bun run typecheck", WaitMsBeforeAsync: 5000, toolSummary: "Typecheck" },
    rawOutput: { output: "0 errors\n", exit_code: 0 },
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-search-query",
    name: "search_web",
    kind: "fetch",
    status: "completed",
    rawInput: { Query: "opencode v2 patch tool" },
    rawOutput: "results",
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-search-url",
    name: "search_web",
    kind: "fetch",
    status: "completed",
    rawInput: { Url: "https://opencode.ai/v2/docs" },
    rawOutput: "# docs",
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-invoke-sub",
    name: "invoke_subagent",
    kind: "other",
    title: "Run invoke_subagent",
    status: "completed",
    rawInput: { Model: "inherit", Prompt: "Audit tool bridge", Role: "Codebase Researcher", TypeName: "research" },
    rawOutput: "done",
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-run-wf",
    name: "run_workflow",
    kind: "other",
    title: "Run run_workflow",
    status: "completed",
    rawInput: { Description: "Fan out lint checks", Script: "pass" },
    rawOutput: "ok",
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-swarm",
    name: "swarm",
    kind: "other",
    title: "Run swarm",
    status: "completed",
    rawInput: { Description: "Parallel review", TypeName: "reviewer", Prompt: "Check diff" },
    rawOutput: "pass",
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-multi-hunk",
    name: "edit_file",
    kind: "edit",
    status: "completed",
    rawInput: { Path: "/repo/src/app.ts" },
    content: [
      { type: "diff", path: "/repo/src/app.ts", oldText: "const a = 1\n", newText: "const a = 2\n" },
      { type: "diff", path: "/repo/src/app.ts", oldText: "return a\n", newText: "return a + 1\n" },
    ],
    rawOutput: "patched",
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-multi-hunk-missing-base",
    name: "edit_file",
    kind: "edit",
    status: "completed",
    rawInput: { Path: "/repo/src/app.ts" },
    content: [
      { type: "diff", path: "/repo/src/app.ts", oldText: "const a = 1\n", newText: "const a = 2\n" },
      { type: "diff", path: "/repo/src/app.ts", newText: "return a + 1\n" },
    ],
  })
  feed({
    sessionUpdate: "tool_call",
    toolCallId: "agy-send-msg",
    name: "send_message",
    kind: "other",
    status: "completed",
    rawInput: { Recipient: "conv-123", Message: "handoff ready" },
    rawOutput: "sent",
  })
  const vendorOwned = [
    "define_subagent",
    "manage_subagents",
    "manage_task",
    "schedule",
    "list_plugin_accounts",
    "search_marketplace",
    "ask_question",
    "generate_image",
  ] as const
  for (const name of vendorOwned) {
    feed({
      sessionUpdate: "tool_call",
      toolCallId: `agy-vendor-${name}`,
      name,
      kind: "other",
      status: "completed",
      rawInput: {},
    })
  }

  const byId = new Map(calls(parts).map((part) => [part.toolCallId, { name: part.toolName, input: JSON.parse(part.input) }]))
  expect(byId.get("agy-read-file")).toEqual({ name: "read", input: { path: "/repo/src/wire-dialect.ts" } })
  expect(byId.get("agy-write-file")).toEqual({ name: "write", input: { path: "/repo/src/out.ts", content: "export const ok = 1\n" } })
  expect(byId.get("agy-run-cmd")).toEqual({ name: "shell", input: { command: "bun run typecheck", timeout: 5000 } })
  expect(byId.get("agy-search-query")).toEqual({ name: "websearch", input: { query: "opencode v2 patch tool" } })
  expect(byId.get("agy-search-url")).toEqual({ name: "webfetch", input: { url: "https://opencode.ai/v2/docs", format: "markdown" } })
  expect(byId.get("agy-invoke-sub")).toEqual({
    name: "subagent",
    input: { description: "Codebase Researcher", agent: "research", prompt: "Audit tool bridge", model: "inherit" },
  })
  expect(byId.get("agy-run-wf")).toEqual({ name: "subagent", input: { description: "Fan out lint checks" } })
  expect(byId.get("agy-swarm")).toEqual({
    name: "subagent",
    input: { description: "Parallel review", agent: "reviewer", prompt: "Check diff" },
  })
  expect(byId.get("agy-multi-hunk")).toEqual({
    name: "antigravity-observation",
    input: {
      kind: "edit_file",
      target: "/repo/src/app.ts",
      name: "edit_file",
      description: "Edit 2 hunks in /repo/src/app.ts",
      path: "/repo/src/app.ts",
    },
  })
  expect(results(parts).find((part) => part.toolCallId === "agy-multi-hunk")?.result).toEqual({
    type: "text",
    value: [
      "patched",
      "",
      "--- a//repo/src/app.ts",
      "+++ b//repo/src/app.ts",
      "@@",
      "-const a = 1",
      "+const a = 2",
      "@@",
      "-return a",
      "+return a + 1",
    ].join("\n"),
  })
  expect(byId.get("agy-multi-hunk-missing-base")).toEqual({
    name: "antigravity-observation",
    input: {
      kind: "edit_file",
      target: "/repo/src/app.ts",
      name: "edit_file",
      description: "Edit 2 hunks in /repo/src/app.ts",
      path: "/repo/src/app.ts",
    },
  })
  expect(byId.get("agy-send-msg")).toEqual({
    name: "antigravity-observation",
    input: {
      kind: "send_message",
      target: "conv-123",
      name: "send_message",
      description: "send_message: conv-123",
    },
  })
  for (const name of vendorOwned) {
    expect(byId.get(`agy-vendor-${name}`)).toEqual({ name: "antigravity-observation", input: { kind: name, name } })
  }
  const multiHunkCall = calls(parts).find((part) => part.toolCallId === "agy-multi-hunk")!
  expect(JSON.stringify(agyProvenance(multiHunkCall))).not.toContain("oldText")
  expect(results(parts).find((part) => part.toolCallId === "agy-run-cmd")?.result).toEqual({ type: "text", value: "0 errors\n" })
})

test("Phase 3D 1.4: ACP plan items stream as deduped providerExecuted observation cards, close open blocks, stay out of turnText, and preserve capacity-only failure detection", async () => {
  const plan1 = {
    sessionUpdate: "plan",
    entries: [
      { content: "Inspect wire dialect", status: "completed", priority: "high" },
      { content: "Emit plan card", status: "in_progress", priority: "medium" },
      { content: "Verify tests", status: "pending", priority: "" },
    ],
  }
  const plan2 = {
    sessionUpdate: "plan",
    entries: [
      { content: "Inspect wire dialect", status: "completed", priority: "high" },
      { content: "Emit plan card", status: "completed", priority: "medium" },
      { content: "Verify tests", status: "in_progress", priority: "" },
    ],
  }
  const session = await open([
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning steps." } },
    plan1,
    plan1,
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started." } },
    plan2,
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " Finished." } },
  ], "antigravity", antigravityProfile)
  await session.release()

  const planCalls = calls(session.parts)
  const planResults = results(session.parts)
  expect(planCalls).toHaveLength(2)
  expect(planResults).toHaveLength(2)
  expect(planCalls.every((part) => part.toolName === "antigravity-observation" && part.providerExecuted === true)).toBe(true)
  expect(planCalls.some((part) => part.toolName === "todowrite")).toBe(false)
  expect(JSON.parse(planCalls[0]!.input)).toEqual({ kind: "plan", target: "v1" })
  expect(planResults[0]!.result).toEqual({
    type: "text",
    value: [
      "- [x] Inspect wire dialect (high)",
      "- [~] Emit plan card (medium)",
      "- [ ] Verify tests",
    ].join("\n"),
  })
  expect(planResults[1]!.result).toEqual({
    type: "text",
    value: [
      "- [x] Inspect wire dialect (high)",
      "- [x] Emit plan card (medium)",
      "- [~] Verify tests",
    ].join("\n"),
  })
  expect(answer(session.parts)).toBe("Started. Finished.")
  expect(reasoning(session.parts)).toBe("Planning steps.")

  const types = session.parts.map((part) => part.type)
  const firstCallIdx = types.indexOf("tool-call")
  const secondCallIdx = types.indexOf("tool-call", firstCallIdx + 1)
  expect(types[firstCallIdx - 1]).toBe("reasoning-end")
  expect(types[secondCallIdx - 1]).toBe("text-end")

  // Plan observation before a sole capacity-failed tool must not break onlyCapacityFailures().
  const capSession = await open([plan1, ...capacityCall], "antigravity", antigravityProfile)
  await capSession.release()
  expect(calls(capSession.parts).map((part) => part.toolName)).toEqual(["antigravity-observation", "read"])
  expect(capSession.parts.at(-1)).toMatchObject({
    type: "finish",
    finishReason: { unified: "error", raw: "end_turn" },
    providerMetadata: { antigravity: { failureClass: "capacity" } },
  })
})

describe("Phase 3D Remediation Unit 1.4: reserved call-IDs (#6), GenericTool diffs (#7A), multi-plan/plan_removed (#7B), and URL redaction (#7C)", () => {
  test("Finding #6: reserved steward: namespace prevents plan vs wire toolCallId collision while preserving raw wire ID in metadata and reachability", () => {
    const reachabilityIds: string[] = []
    const observations = createNativeObservations({
      identity: { childSessionID: CHILD, foreignSessionID: "foreign-id-iso", turn: 1 },
      profile: antigravityProfile,
      reachability: ({ toolCallId }) => {
        reachabilityIds.push(toolCallId)
        return "unclassified"
      },
    })
    const emitted: LanguageModelV3StreamPart[] = []
    const emit = (effect: ReturnType<typeof observations.observe>) => {
      if (effect.kind === "accepted") emitted.push(...effect.parts)
    }

    // Wire tool attempts to collide with both legacy and reserved plan call-ID shapes.
    const collidingWireIds = ["plan:v1:1:1", "steward:plan:1:1:v1"]
    for (const id of collidingWireIds) {
      emit(observations.observe(foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: id, name: "view_file", kind: "read", rawInput: { Path: "a.ts" } }, {})!))
      emit(observations.observe(foreignToolUpdate({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", rawOutput: "boom" }, {})!))
    }
    emit(observations.observePlan({ planId: "v1", content: "- [ ] step 1" }))
    emit(observations.observePlanRemoved("v1"))

    const callIds = calls(emitted).map((part) => part.toolCallId)
    expect(new Set(callIds).size).toBe(callIds.length)
    expect(callIds).toContain("plan:v1:1:1")
    expect(callIds).toContain("steward:wire:steward:plan:1:1:v1")
    expect(callIds).toContain("steward:plan:1:1:v1")
    expect(callIds).toContain("steward:plan-removed:1:2:v1")

    const prop = (v: unknown, key: string): unknown => (typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined)
    const escapedCall = calls(emitted).find((part) => part.toolCallId === "steward:wire:steward:plan:1:1:v1")!
    expect(prop(agyProvenance(escapedCall), "toolCallId")).toBe("steward:plan:1:1:v1")
    expect(reachabilityIds).toEqual(collidingWireIds)
  })

  test("Finding #7A & #7B: late/add-only/multi-file diffs render through GenericTool, genuine apply_patch keeps patch, and multi-planId dedupe + plan_removed work", () => {
    const observations = createNativeObservations({
      identity: { childSessionID: CHILD, foreignSessionID: "foreign-diff-plan", turn: 1 },
      profile: antigravityProfile,
    })
    const parts: LanguageModelV3StreamPart[] = []
    const feed = (raw: Record<string, unknown>) => {
      const effect = observations.observe(foreignToolUpdate(raw, {})!)
      if (effect.kind === "accepted") parts.push(...effect.parts)
    }

    // Late multi-hunk & multi-file + add-only diffs render in GenericTool output, rejecting CR/LF path headers.
    feed({ sessionUpdate: "tool_call", toolCallId: "late-multi", name: "edit_file", kind: "edit", rawInput: {} })
    feed({
      sessionUpdate: "tool_call_update",
      toolCallId: "late-multi",
      status: "completed",
      content: [
        { type: "diff", path: "/repo/new.ts", newText: "export const created = true\n" },
        { type: "diff", path: "/repo/a.ts", oldText: "x = 1\n", newText: "x = 2\n" },
        { type: "diff", path: "/repo/bad\nheader.ts", oldText: "a\n", newText: "b\n" },
      ],
    })
    // Genuine apply_patch stays on patch.
    feed({
      sessionUpdate: "tool_call",
      toolCallId: "real-patch",
      name: "apply_patch",
      kind: "edit",
      status: "completed",
      rawInput: { patchText: "*** Begin Patch\n*** Update File: /repo/x.ts\n@@\n-1\n+2\n*** End Patch" },
    })

    expect(calls(parts).find((p) => p.toolCallId === "late-multi")?.toolName).toBe("antigravity-observation")
    const lateVal = results(parts).find((p) => p.toolCallId === "late-multi")?.result
    expect(lateVal).toEqual({
      type: "text",
      value: [
        "--- /dev/null",
        "+++ b//repo/new.ts",
        "@@",
        "+export const created = true",
        "",
        "--- a//repo/a.ts",
        "+++ b//repo/a.ts",
        "@@",
        "-x = 1",
        "+x = 2",
      ].join("\n"),
    })
    expect(calls(parts).find((p) => p.toolCallId === "real-patch")?.toolName).toBe("patch")

    // Interleaved multi-planId dedupe & removal.
    expect(observations.observePlan({ planId: "p-a", content: "A1" }).kind).toBe("accepted")
    expect(observations.observePlan({ planId: "p-b", content: "B1" }).kind).toBe("accepted")
    expect(observations.observePlan({ planId: "p-a", content: "A1" }).kind).toBe("ignored")
    expect(observations.observePlanRemoved("   ").kind).toBe("ignored")
    const removed = observations.observePlanRemoved("p-a")
    expect(removed.kind).toBe("accepted")
    // Re-emitting p-a after removal is accepted again.
    expect(observations.observePlan({ planId: "p-a", content: "A1" }).kind).toBe("accepted")
  })

  test("Finding #7C: credentialed URLs and sensitive query/hash params are redacted across inputs and titles while clean URLs remain verbatim", () => {
    const observations = createNativeObservations({
      identity: { childSessionID: CHILD, foreignSessionID: "foreign-url-redact", turn: 1 },
      profile: antigravityProfile,
    })
    const canaryUrl = "https://alice:hunter2@api.example.test/v1/items?token=SECRET_Q&page=2&api_key=KEY_Q#access_token=SECRET_H&section=top"
    const cleanUrl = "https://opencode.ai/v2/docs?page=2#intro"
    const parts: LanguageModelV3StreamPart[] = []
    const feed = (raw: Record<string, unknown>) => {
      const effect = observations.observe(foreignToolUpdate(raw, {})!)
      if (effect.kind === "accepted") parts.push(...effect.parts)
    }

    feed({ sessionUpdate: "tool_call", toolCallId: "u-fetch", name: "search_web", kind: "fetch", title: `Fetch ${canaryUrl}`, rawInput: { Url: canaryUrl } })
    feed({ sessionUpdate: "tool_call", toolCallId: "u-clean", name: "search_web", kind: "fetch", rawInput: { Url: cleanUrl } })
    feed({ sessionUpdate: "tool_call", toolCallId: "u-shell", name: "run_command", kind: "execute", rawInput: { CommandLine: `curl ${canaryUrl}` } })
    feed({ sessionUpdate: "tool_call", toolCallId: "u-query", name: "search_web", kind: "search", rawInput: { Query: `docs ${canaryUrl}` } })
    feed({ sessionUpdate: "tool_call", toolCallId: "u-sub", name: "invoke_subagent", kind: "other", rawInput: { Role: `Check ${canaryUrl}`, Prompt: `Inspect ${canaryUrl}` } })
    feed({ sessionUpdate: "tool_call", toolCallId: "u-generic", name: "read_url_content", kind: "other", rawInput: { Url: canaryUrl } })
    const extraCanary = "postgres://pguser:pgpass@db.internal:5432/app?accessToken=CAMEL_T&clientSecret=CAMEL_S#/callback?access_token=HASH_ROUTER_T"
    feed({
      sessionUpdate: "tool_call",
      toolCallId: "u-output",
      name: "run_command",
      kind: "execute",
      rawInput: { CommandLine: "echo ok" },
    })
    feed({
      sessionUpdate: "tool_call_update",
      toolCallId: "u-output",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `Connected to ${extraCanary} and ${canaryUrl}` } }],
    })
    const planEffect = observations.observePlan({ planId: "p-secret", content: `See ${extraCanary}` })
    if (planEffect.kind === "accepted") parts.push(...planEffect.parts)

    const serialized = JSON.stringify(parts)
    for (const secret of ["alice", "hunter2", "SECRET_Q", "KEY_Q", "SECRET_H", "pguser", "pgpass", "CAMEL_T", "CAMEL_S", "HASH_ROUTER_T"]) {
      expect(serialized).not.toContain(secret)
    }
    const fetchInput = JSON.parse(calls(parts).find((p) => p.toolCallId === "u-fetch")!.input) as { url: string }
    expect(fetchInput.url).toBe("https://api.example.test/v1/items?token=REDACTED&page=2&api_key=REDACTED#access_token=REDACTED&section=top")
    const cleanInput = JSON.parse(calls(parts).find((p) => p.toolCallId === "u-clean")!.input) as { url: string }
    expect(cleanInput.url).toBe(cleanUrl)
    const prop = (v: unknown, key: string): unknown => (typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined)
    const fetchTitle = String(prop(agyProvenance(calls(parts).find((p) => p.toolCallId === "u-fetch")!), "title") ?? "")
    expect(fetchTitle).toContain("token=REDACTED")
    expect(fetchTitle).not.toContain("hunter2")
    const outVal = results(parts).find((p) => p.toolCallId === "u-output")?.result
    expect(String(prop(outVal, "value") ?? "")).toContain("postgres://db.internal:5432/app?accessToken=REDACTED&clientSecret=REDACTED#/callback?access_token=REDACTED")
  })

  test("Finding #7B: runtime engine-events projects plan_update/plan_removed only when clientCapabilities.plan is negotiated, while always projecting legacy plan", async () => {
    const frames: SessionUpdate[] = [
      { sessionUpdate: "plan", entries: [{ content: "Legacy step", priority: "high", status: "in_progress" }] },
      { sessionUpdate: "plan_update", plan: { type: "markdown", planId: "id-plan", content: "# Structured Plan" } },
      { sessionUpdate: "plan_removed", planId: "id-plan" },
    ]
    const withPlan = await open(frames, "antigravity", antigravityProfile)
    await withPlan.release()
    expect(calls(withPlan.parts).map((p) => JSON.parse(p.input))).toEqual([
      { kind: "plan", target: "v1" },
      { kind: "plan", target: "id-plan" },
      { kind: "plan_removed", target: "id-plan" },
    ])

    // Without negotiated plan capability, identified plan_update and plan_removed are dropped while legacy plan still projects.
    let onUpdate: AcpEvents["onUpdate"]
    const data = new Map<string, unknown>()
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: process.cwd(),
      storage: {
        get: async (k) => data.get(k),
        set: async (k, v) => { data.set(k, v) },
        remove: async (k) => { data.delete(k) },
      },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => {
        onUpdate = input.events.onUpdate
        return {
          alive: true,
          provenance: {
            path: "/fake",
            version: null,
            identity: { path: "/fake", realpath: "/fake", sha256: "a".repeat(64), dependencies: [] },
          },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } },
          client: {
            newSession: async () => ({ sessionId: "f-no-plan" }),
            resumeSession: async () => ({}),
            setConfigOption: async () => [],
            prompt: async () => {
              for (const frame of frames) onUpdate?.("f-no-plan", frame, {})
              return { kind: "dispatched" }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => ({ state: "idle", stopReason: "end_turn", observation: { text: "ok", thoughts: "" } }),
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }
      },
    })
    const stampFor = simulatedNativeIds(antigravityProfile.provider).call
    const { stream } = await driver.doStream(stampFor({
      headers: { "x-opencode-session-id": "child-no-plan", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    }))
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of stream) parts.push(part)
    expect(calls(parts).map((p) => JSON.parse(p.input))).toEqual([{ kind: "plan", target: "v1" }])
  })

  test("Item #6A: deferred edit carrier promotes late/multi-hunk diffs to generic observation and flushes unsettled deferred edits honestly", () => {
    const observations = createNativeObservations({
      identity: { childSessionID: CHILD, foreignSessionID: "foreign-defer-edit", turn: 1 },
      profile: antigravityProfile,
    })

    // 1. Non-terminal edit_file defers tool-call emission; late diff promotes to antigravity-observation with matching toolName and hunk output.
    const callEff = observations.observe(foreignToolUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "defer-late-1",
      name: "edit_file",
      kind: "edit",
      status: "in_progress",
      rawInput: { TargetFile: "/repo/src/app.ts", TargetContent: "const a = 1\n", ReplacementContent: "const a = 2\n" },
    }, {})!)
    expect(callEff).toEqual({ kind: "accepted", parts: [] })

    const updEff = observations.observe(foreignToolUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "defer-late-1",
      status: "in_progress",
      content: [
        { type: "diff", path: "/repo/src/app.ts", oldText: "const a = 1\n", newText: "const a = 2\n" },
        { type: "diff", path: "/repo/src/app.ts", oldText: "return a\n", newText: "return a + 1\n" },
      ],
    }, {})!)
    expect(updEff).toEqual({ kind: "accepted", parts: [] })

    const doneEff = observations.observe(foreignToolUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "defer-late-1",
      status: "completed",
    }, {})!)
    expect(doneEff.kind).toBe("accepted")
    if (doneEff.kind !== "accepted") throw new Error("expected accepted")
    expect(doneEff.parts.map((p) => [p.type, p.toolName])).toEqual([
      ["tool-call", "antigravity-observation"],
      ["tool-result", "antigravity-observation"],
    ])
    expect(JSON.parse((doneEff.parts[0] as Extract<LanguageModelV3StreamPart, { type: "tool-call" }>).input)).toEqual({
      kind: "edit_file",
      target: "/repo/src/app.ts",
      name: "edit_file",
      description: "Edit 2 hunks in /repo/src/app.ts",
      path: "/repo/src/app.ts",
    })
    expect((doneEff.parts[1] as Extract<LanguageModelV3StreamPart, { type: "tool-result" }>).result).toEqual({
      type: "text",
      value: [
        "--- a//repo/src/app.ts",
        "+++ b//repo/src/app.ts",
        "@@",
        "-const a = 1",
        "+const a = 2",
        "@@",
        "-return a",
        "+return a + 1",
      ].join("\n"),
    })

    // 2. Deferred edit_file that never receives a terminal update emits BOTH tool-call and tool-result on flushUnsettled().
    expect(observations.observe(foreignToolUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "defer-unsettled-2",
      name: "edit_file",
      kind: "edit",
      status: "in_progress",
      rawInput: { TargetFile: "/repo/src/hung.ts", TargetContent: "x", ReplacementContent: "y" },
    }, {})!)).toEqual({ kind: "accepted", parts: [] })
    const flushed = observations.flushUnsettled()
    expect(flushed.map((p) => [p.type, p.toolCallId, p.toolName])).toEqual([
      ["tool-call", "defer-unsettled-2", "edit"],
      ["tool-result", "defer-unsettled-2", "edit"],
    ])
    expect((flushed[1] as Extract<LanguageModelV3StreamPart, { type: "tool-result" }>).isError).toBe(true)
    expect((flushed[1] as Extract<LanguageModelV3StreamPart, { type: "tool-result" }>).result).toEqual({
      type: "error",
      value: "foreign turn ended without a terminal tool_call_update",
    })

    // 3. Promoted edit_file keeps all late diff hunks even when terminal tool_call_update carries content: [].
    expect(observations.observe(foreignToolUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "defer-empty-terminal-3",
      name: "edit_file",
      kind: "edit",
      status: "in_progress",
      rawInput: { path: "/repo/src/b.ts", oldString: "old", newString: "new" },
    }, {})!)).toEqual({ kind: "accepted", parts: [] })
    expect(observations.observe(foreignToolUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "defer-empty-terminal-3",
      status: "in_progress",
      content: [
        { type: "diff", path: "/repo/src/b.ts", oldText: "first old\n", newText: "first new\n" },
        { type: "diff", path: "/repo/src/b.ts", oldText: "second old\n", newText: "second new\n" },
      ],
    }, {})!)).toEqual({ kind: "accepted", parts: [] })
    const emptyDone = observations.observe(foreignToolUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "defer-empty-terminal-3",
      status: "completed",
      content: [],
    }, {})!)
    expect(emptyDone.kind).toBe("accepted")
    if (emptyDone.kind !== "accepted") throw new Error("expected accepted")
    expect(emptyDone.parts.map((p) => [p.type, p.toolName])).toEqual([
      ["tool-call", "antigravity-observation"],
      ["tool-result", "antigravity-observation"],
    ])
    expect((emptyDone.parts[1] as Extract<LanguageModelV3StreamPart, { type: "tool-result" }>).result).toEqual({
      type: "text",
      value: [
        "--- a//repo/src/b.ts",
        "+++ b//repo/src/b.ts",
        "@@",
        "-first old",
        "+first new",
        "@@",
        "-second old",
        "+second new",
      ].join("\n"),
    })
  })

  test("Item #6B: scrubs credentialed URLs across edit/write/patch/read/grep/glob/shell inputs, diff hunks/paths, snapshot cwd/locations/diffs, and planId/plan_removed", () => {
    const observations = createNativeObservations({
      identity: { childSessionID: CHILD, foreignSessionID: "foreign-scrub-all", turn: 1 },
      profile: antigravityProfile,
    })
    const canary = "https://alice:hunter2@api.example.test/v1?token=SECRET_Q#access_token=SECRET_H"
    const parts: LanguageModelV3StreamPart[] = []
    const feed = (raw: Record<string, unknown>) => {
      const eff = observations.observe(foreignToolUpdate(raw, {})!)
      if (eff.kind === "accepted") parts.push(...eff.parts)
    }

    feed({
      sessionUpdate: "tool_call", toolCallId: "s-edit", name: "edit_file", kind: "edit", status: "completed",
      rawInput: { TargetFile: `/repo/${canary}/f.ts`, TargetContent: `old ${canary}`, ReplacementContent: `new ${canary}` },
    })
    feed({
      sessionUpdate: "tool_call", toolCallId: "s-write", name: "write_file", kind: "edit", status: "completed",
      rawInput: { TargetFile: `/repo/${canary}/w.ts`, CodeContent: `body ${canary}` },
    })
    feed({
      sessionUpdate: "tool_call", toolCallId: "s-patch", name: "apply_patch", kind: "edit", status: "completed",
      rawInput: { PatchText: `patch ${canary}` },
    })
    feed({
      sessionUpdate: "tool_call", toolCallId: "s-read", name: "read_file", kind: "read", status: "completed",
      rawInput: { AbsolutePath: `/repo/${canary}/r.ts` },
    })
    feed({
      sessionUpdate: "tool_call", toolCallId: "s-grep", name: "grep", kind: "search", status: "completed",
      rawInput: { pattern: `pat ${canary}`, path: `/repo/${canary}`, include: `*.ts ${canary}` },
    })
    feed({
      sessionUpdate: "tool_call", toolCallId: "s-shell", name: "run_command", kind: "execute", status: "completed",
      rawInput: { CommandLine: "echo hi", WorkingDir: `/repo/${canary}` },
      locations: [{ path: `/repo/${canary}/loc.ts` }],
    })
    feed({
      sessionUpdate: "tool_call", toolCallId: "s-diff", name: "edit_file", kind: "edit", status: "in_progress",
      rawInput: { TargetFile: "/repo/a.ts", TargetContent: "a", ReplacementContent: "b" },
    })
    feed({
      sessionUpdate: "tool_call_update", toolCallId: "s-diff", status: "completed",
      content: [{ type: "diff", path: `/repo/${canary}/d.ts`, oldText: `const u = "${canary}"\n`, newText: `const v = "${canary}"\n` }],
    })
    const planAdd = observations.observePlan({ planId: `plan:${canary}`, content: `step ${canary}` })
    if (planAdd.kind === "accepted") parts.push(...planAdd.parts)
    const planRem = observations.observePlanRemoved(`plan:${canary}`)
    if (planRem.kind === "accepted") parts.push(...planRem.parts)

    const serialized = JSON.stringify(parts)
    for (const secret of ["alice", "hunter2", "SECRET_Q", "SECRET_H"]) {
      expect(serialized).not.toContain(secret)
    }
    const diffRes = results(parts).find((p) => p.toolCallId === "s-diff")!
    expect(String((diffRes.result as { value: string }).value)).toContain("token=REDACTED")
    expect(String((diffRes.result as { value: string }).value)).toContain("access_token=REDACTED")
  })

  test("complete 18-tool Antigravity observation projection: edit_file Target/Replacement, run_command IsDaemon, update_steps checklist output, and vendor targets", () => {
    const observations = createNativeObservations({
      identity: { childSessionID: CHILD, foreignSessionID: "foreign-18tools", turn: 1 },
      profile: antigravityProfile,
    })
    const allParts: LanguageModelV3StreamPart[] = []
    const send = (callId: string, name: string, rawInput: Record<string, unknown>, rawOutput?: unknown) => {
      const e1 = observations.observe(foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: callId, name, status: "in_progress", rawInput }, {})!)
      if (e1.kind === "accepted") allParts.push(...e1.parts)
      const e2 = observations.observe(foreignToolUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: "completed",
        ...(rawOutput === undefined ? {} : { rawOutput }),
      }, {})!)
      if (e2.kind === "accepted") allParts.push(...e2.parts)
    }

    send("t-read", "read_file", { Path: "/repo/a.ts", StartLine: 1, EndLine: 20 }, "lines")
    send("t-write", "write_file", { Path: "/repo/b.ts", Content: "export const x = 1\n" }, "ok")
    send("t-edit", "edit_file", { Path: "/repo/c.ts", Target: "old", Replacement: "new" }, "ok")
    send("t-cmd", "run_command", { CommandLine: "bun run dev", WorkingDirectory: "/repo", IsDaemon: true, WaitMsBeforeAsync: 500 }, { output: "started" })
    send("t-task", "manage_task", { Action: "status", TaskId: "task-1" }, "running")
    send("t-web", "search_web", { query: "opencode v2" }, "results")
    send("t-ask", "ask_question", { questions: [{ question: "Deploy to https://u:p@host.dev/?api_key=XYZ now?", options: ["Yes", "No"] }] })
    send("t-focus", "update_focus", { focus: "Bridging tools" }, "OK")
    send("t-steps", "update_steps", { steps: [{ title: "Step A", status: "done" }, { title: "Step B", status: "in_progress" }] })
    send("t-sched", "schedule", { DurationSeconds: 30, Prompt: "Wake up" }, "scheduled")
    send("t-msg", "send_message", { Recipient: "parent-1", Message: "done" }, "sent")
    send("t-sub", "invoke_subagent", { Role: "Reviewer", TypeName: "reviewer", Prompt: "Audit", Model: "inherit" })
    send("t-def", "define_subagent", { Name: "auditor" }, "defined")
    send("t-msub", "manage_subagents", { Action: "kill", ConversationIds: ["conv-a", "conv-b"] }, "[]")
    send("t-wf", "run_workflow", { ScriptPath: "/repo/workflows/ci.py", Cwd: "/repo" })
    send("t-acct", "list_plugin_accounts", { Plugin: "firebase" }, "[]")
    send("t-mkt", "search_marketplace", { queries: ["postgres mcp", "sqlite"], kind: "plugin" }, "[]")
    send("t-img", "generate_image", { ImageName: "diagram", Prompt: "Draw" }, { imagePath: "/repo/diagram.png" })
    send("t-steps-fail", "update_steps", { steps: [{ title: "Build", status: "done" }, { title: "Verify", status: "failed" }] })
    send("t-edit-multi", "edit_file", { Path: "/repo/m.ts", Edits: [{ Target: "a", Replacement: "b" }, { Target: "c", Replacement: "d" }] }, "ok")

    const byId = new Map(calls(allParts).map((c) => [c.toolCallId, { toolName: c.toolName, input: JSON.parse(c.input) as Record<string, unknown> }]))
    expect(byId.get("t-read")).toEqual({ toolName: "read", input: { path: "/repo/a.ts", offset: 1, limit: 20 } })
    expect(byId.get("t-write")).toEqual({ toolName: "write", input: { path: "/repo/b.ts", content: "export const x = 1\n" } })
    expect(byId.get("t-edit")).toEqual({ toolName: "edit", input: { path: "/repo/c.ts", oldString: "old", newString: "new" } })
    expect(byId.get("t-edit-multi")).toEqual({
      toolName: "antigravity-observation",
      input: { kind: "edit_file", target: "/repo/m.ts", name: "edit_file", description: "Edit 2 hunks in /repo/m.ts", path: "/repo/m.ts" },
    })
    expect(byId.get("t-cmd")).toEqual({ toolName: "shell", input: { command: "bun run dev", workdir: "/repo", timeout: 500, background: true } })
    expect(byId.get("t-web")).toEqual({ toolName: "websearch", input: { query: "opencode v2" } })
    expect(byId.get("t-sub")).toEqual({ toolName: "subagent", input: { description: "Reviewer", agent: "reviewer", prompt: "Audit", model: "inherit" } })
    expect(byId.get("t-wf")).toEqual({ toolName: "subagent", input: { description: "/repo/workflows/ci.py" } })
    expect(byId.get("t-task")).toEqual({ toolName: "antigravity-observation", input: { kind: "manage_task", target: "status task-1", name: "manage_task", description: "manage_task: status task-1" } })
    expect(byId.get("t-ask")).toEqual({ toolName: "antigravity-observation", input: { kind: "ask_question", target: "Deploy to https://host.dev/?api_key=REDACTED now?", name: "ask_question", description: "ask_question: Deploy to https://host.dev/?api_key=REDACTED now?" } })
    expect(byId.get("t-focus")).toEqual({ toolName: "antigravity-observation", input: { kind: "update_focus", target: "Bridging tools", name: "update_focus", description: "update_focus: Bridging tools" } })
    expect(byId.get("t-steps")).toEqual({ toolName: "antigravity-observation", input: { kind: "update_steps", target: "1/2 steps", name: "update_steps", description: "update_steps: 1/2 steps" } })
    expect(byId.get("t-steps-fail")).toEqual({ toolName: "antigravity-observation", input: { kind: "update_steps", target: "1/2 steps (1 failed)", name: "update_steps", description: "update_steps: 1/2 steps (1 failed)" } })
    expect(byId.get("t-sched")).toEqual({ toolName: "antigravity-observation", input: { kind: "schedule", target: "in 30s: Wake up", name: "schedule", description: "schedule: in 30s: Wake up" } })
    expect(byId.get("t-msg")).toEqual({ toolName: "antigravity-observation", input: { kind: "send_message", target: "parent-1", name: "send_message", description: "send_message: parent-1" } })
    expect(byId.get("t-def")).toEqual({ toolName: "antigravity-observation", input: { kind: "define_subagent", target: "auditor", name: "define_subagent", description: "define_subagent: auditor" } })
    expect(byId.get("t-msub")).toEqual({ toolName: "antigravity-observation", input: { kind: "manage_subagents", target: "kill conv-a, conv-b", name: "manage_subagents", description: "manage_subagents: kill conv-a, conv-b" } })
    expect(byId.get("t-acct")).toEqual({ toolName: "antigravity-observation", input: { kind: "list_plugin_accounts", target: "firebase", name: "list_plugin_accounts", description: "list_plugin_accounts: firebase" } })
    expect(byId.get("t-mkt")).toEqual({ toolName: "antigravity-observation", input: { kind: "search_marketplace", target: "plugin: postgres mcp, sqlite", name: "search_marketplace", description: "search_marketplace: plugin: postgres mcp, sqlite" } })
    expect(byId.get("t-img")).toEqual({ toolName: "antigravity-observation", input: { kind: "generate_image", target: "diagram", name: "generate_image", description: "generate_image: diagram" } })

    const stepsResult = results(allParts).find((r) => r.toolCallId === "t-steps")!
    expect(stepsResult.result).toEqual({ type: "text", value: "- [x] Step A\n- [~] Step B" })
    const stepsFailResult = results(allParts).find((r) => r.toolCallId === "t-steps-fail")!
    expect(stepsFailResult.result).toEqual({ type: "text", value: "- [x] Build\n- [!] Verify" })
    const stepsMeta = (stepsResult.providerMetadata?.antigravity as Record<string, unknown> | undefined)?.antigravity as { missing?: string[] } | undefined
    expect(stepsMeta?.missing).not.toContain("result not reported")

    const imgResult = results(allParts).find((r) => r.toolCallId === "t-img")!
    expect(imgResult.result).toEqual({ type: "text", value: "/repo/diagram.png" })
  })

  test("Devin run_subagent prefers rawInput.title for parent card description and falls back cleanly when wire title is absent or generic", () => {
    const observations = createNativeObservations({
      identity: { childSessionID: CHILD, foreignSessionID: "foreign-devin-sub", turn: 1 },
      profile: devinProfile,
    })
    const emitted: LanguageModelV3StreamPart[] = []
    for (const raw of [
      {
        sessionUpdate: "tool_call",
        toolCallId: "devin-no-title",
        title: "Run run_subagent",
        rawInput: { title: "Planner: ticket slices", profile: "hm-planner", task: "Slice spec", is_background: true },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "run_subagent" },
      },
      { sessionUpdate: "tool_call_update", toolCallId: "devin-no-title", status: "completed", rawOutput: "done" },
    ]) {
      const res = observations.observe(foreignToolUpdate(raw, stubMeta("devin", raw))!)
      if (res.kind === "accepted") emitted.push(...res.parts)
    }
    const call = calls(emitted)[0]!
    expect(call.toolName).toBe("subagent")
    expect(JSON.parse(call.input)).toEqual({ description: "Planner: ticket slices" })
  })
})
