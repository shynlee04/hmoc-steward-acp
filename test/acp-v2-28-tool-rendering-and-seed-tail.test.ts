import { afterEach, describe, expect, test } from "bun:test"
import { testPngHeaderBase64 } from "./support/test-tokens"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, foreignToolUpdate, toolBlocks, type WireObservation } from "../src/acp"
import { decodeConfigOptionsResponse, findCatalogFacet, learnSessionCatalog } from "../src/acp-session-catalog"
import { executeConfirmedConfigWrite } from "../src/acp-session-writes"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  type HarnessProfile,
} from "../src/harness-profile"
import { planDelivery, planSeed } from "../src/opencode/inputs/delivery"
import { applySeedBudget } from "../src/opencode/inputs/seed-budget"
import { projectHistory } from "../src/opencode/inputs/history"
import type { ConsumedStamp } from "../src/opencode/inputs/wire-text"
import { createNativeObservations } from "../src/opencode/native-observations"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  type NativeDelegationDriver,
} from "../src/opencode/provider-adapter"
import type { AcpEvents } from "../src/acp"
import {
  antigravityDialect,
  claudeAcpDialect,
  copilotDialect,
  cursorDialect,
  devinDialect,
} from "../src/wire-dialect"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import type { HarnessEngine } from "../src/engine-port"
import { simulatedNativeIds } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"

const activeCleanups: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const cleanup of activeCleanups.splice(0).reverse()) {
    await cleanup()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseJsonInput = (raw: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed)) throw new Error(`expected JSON object input, got ${raw}`)
  return parsed
}

const resultValueOf = (part: Extract<LanguageModelV3StreamPart, { type: "tool-result" }> | undefined): string => {
  if (part === undefined || !isRecord(part.result)) return ""
  const value = part.result["value"]
  return typeof value === "string" ? value : ""
}

const feedFrames = (profile: HarnessProfile, frames: ReadonlyArray<Record<string, unknown>>) => {
  const obs = createNativeObservations({
    identity: { childSessionID: "ses_t28", foreignSessionID: "foreign_t28", turn: 1 },
    profile,
  })
  const parts: LanguageModelV3StreamPart[] = []
  for (const frame of frames) {
    const meta = profile.dialect.updateMeta?.(frame) ?? {}
    const parsed = foreignToolUpdate(frame, meta)
    if (parsed === undefined) throw new Error(`unparseable frame: ${JSON.stringify(frame)}`)
    const effect = obs.observe(parsed)
    if (effect.kind === "accepted") parts.push(...effect.parts)
  }
  const calls = parts.filter(
    (part): part is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => part.type === "tool-call",
  )
  const results = parts.filter(
    (part): part is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> => part.type === "tool-result",
  )
  return { obs, parts, calls, results }
}

const allProfiles = [
  { label: "devin", profile: devinProfile },
  { label: "antigravity", profile: antigravityProfile },
  { label: "claude-acp", profile: claudeAcpProfile },
  { label: "cursor", profile: cursorProfile },
  { label: "github-copilot", profile: githubCopilotProfile },
] as const

describe("ACP-V2-28 T-1: Universal skeleton carrier deferral & Cursor _meta.cursor.toolName", () => {
  test("cursorDialect.updateMeta decodes _meta.cursor.toolName and _meta.toolName fallback", () => {
    expect(
      cursorDialect.updateMeta?.({
        sessionUpdate: "tool_call_update",
        toolCallId: "cur-meta-1",
        _meta: { cursor: { toolName: "read" } },
      }),
    ).toMatchObject({ toolName: "read" })

    expect(
      cursorDialect.updateMeta?.({
        sessionUpdate: "tool_call_update",
        toolCallId: "cur-meta-2",
        _meta: { toolName: "shell" },
      }),
    ).toMatchObject({ toolName: "shell" })
  })

  test("defers nameless empty skeleton tool_call across all 5 dialects until update supplies identity/operands (Grok 2.0.15 pattern)", () => {
    for (const { label, profile } of allProfiles) {
      const obs = createNativeObservations({
        identity: { childSessionID: `ses_${label}`, foreignSessionID: `f_${label}`, turn: 1 },
        profile,
      })
      const skeleton = {
        sessionUpdate: "tool_call",
        toolCallId: `skel-${label}`,
        status: "in_progress",
        kind: "other",
        title: "",
        rawInput: {},
      }
      const first = obs.observe(foreignToolUpdate(skeleton, profile.dialect.updateMeta?.(skeleton) ?? {})!)
      expect(first, `${label} skeleton must defer`).toEqual({ kind: "accepted", parts: [] })

      const update = {
        sessionUpdate: "tool_call_update",
        toolCallId: `skel-${label}`,
        status: "in_progress",
        kind: "read",
        title: "Read src/app.ts",
        rawInput: { path: "/repo/src/app.ts" },
        ...(label === "cursor" ? { _meta: { cursor: { toolName: "read" } } } : {}),
      }
      const second = obs.observe(foreignToolUpdate(update, profile.dialect.updateMeta?.(update) ?? {})!)
      expect(second.kind).toBe("accepted")
      if (second.kind !== "accepted") throw new Error("expected accepted")
      expect(second.parts).toHaveLength(1)
      expect(second.parts[0]).toMatchObject({ type: "tool-call", toolName: "read" })
      if (second.parts[0]?.type === "tool-call") {
        expect(parseJsonInput(second.parts[0].input)).toEqual({ path: "/repo/src/app.ts" })
      }
    }
  })

  test("defers Claude non-role TodoWrite streaming skeleton (rawInput: {}) until update supplies todos", () => {
    const obs = createNativeObservations({
      identity: { childSessionID: "ses_cl_todo", foreignSessionID: "f_cl_todo", turn: 1 },
      profile: claudeAcpProfile,
    })
    const initial = {
      sessionUpdate: "tool_call",
      toolCallId: "cl-todo-1",
      title: "Update TODOs",
      kind: "other",
      status: "pending",
      rawInput: {},
      _meta: { claudeCode: { toolName: "TodoWrite" } },
    }
    const eff1 = obs.observe(foreignToolUpdate(initial, claudeAcpDialect.updateMeta?.(initial) ?? {})!)
    expect(eff1).toEqual({ kind: "accepted", parts: [] })

    const updated = {
      sessionUpdate: "tool_call_update",
      toolCallId: "cl-todo-1",
      status: "in_progress",
      rawInput: {
        todos: [
          { content: "Implement T-1", status: "completed" },
          { content: "Implement C-1", status: "in_progress" },
        ],
      },
    }
    const eff2 = obs.observe(foreignToolUpdate(updated, claudeAcpDialect.updateMeta?.(updated) ?? {})!)
    expect(eff2.kind).toBe("accepted")
    if (eff2.kind !== "accepted") throw new Error("expected accepted")
    expect(eff2.parts).toHaveLength(1)
    const call = eff2.parts[0]
    expect(call?.type).toBe("tool-call")
    if (call?.type === "tool-call") {
      expect(call.toolName).toBe(claudeAcpProfile.observation.tool)
      expect(parseJsonInput(call.input)).toMatchObject({
        kind: "TodoWrite",
        target: "1/2 todos",
        name: "TodoWrite",
      })
    }
  })
})

describe("ACP-V2-28 T-2 & T-3: Native edit/write for single-file diffs, Antigravity Edits[], and GenericTool keys (240-char cap)", () => {
  test("single-file single-hunk diff arriving in tool_call_update stays on native edit (no sawUpdateDiff demotion) across all 5 dialects", () => {
    for (const { label, profile } of allProfiles) {
      const { calls, results } = feedFrames(profile, [
        {
          sessionUpdate: "tool_call",
          toolCallId: `edit-upd-${label}`,
          kind: "edit",
          status: "in_progress",
          rawInput: { path: "/repo/src/mod.ts" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: `edit-upd-${label}`,
          status: "in_progress",
          content: [{ type: "diff", path: "/repo/src/mod.ts", oldText: "const v = 1\n", newText: "const v = 2\n" }],
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: `edit-upd-${label}`,
          status: "completed",
        },
      ])
      expect(calls, `${label} single update diff`).toHaveLength(1)
      expect(calls[0]?.toolName, `${label} must emit native edit`).toBe("edit")
      expect(parseJsonInput(calls[0]!.input)).toEqual({
        path: "/repo/src/mod.ts",
        oldString: "const v = 1\n",
        newString: "const v = 2\n",
      })
      expect(results[0]?.toolName).toBe("edit")
    }
  })

  test("single-file creation diff (oldText: null or undefined) maps to native write across all 5 dialects", () => {
    for (const oldTextCase of [null, undefined] as const) {
      for (const { label, profile } of allProfiles) {
        const diffBlock =
          oldTextCase === null
            ? { type: "diff", path: "/repo/src/created.ts", oldText: null, newText: "export const created = true\n" }
            : { type: "diff", path: "/repo/src/created.ts", newText: "export const created = true\n" }
        const { calls } = feedFrames(profile, [
          {
            sessionUpdate: "tool_call",
            toolCallId: `create-${label}-${String(oldTextCase)}`,
            kind: "edit",
            status: "in_progress",
            rawInput: { path: "/repo/src/created.ts" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: `create-${label}-${String(oldTextCase)}`,
            status: "completed",
            content: [diffBlock],
          },
        ])
        expect(calls).toHaveLength(1)
        expect(calls[0]?.toolName, `${label} oldText=${String(oldTextCase)}`).toBe("write")
        expect(parseJsonInput(calls[0]!.input)).toEqual({
          path: "/repo/src/created.ts",
          content: "export const created = true\n",
        })
      }
    }
  })

  test("Antigravity edit_file Edits arrays: single edit -> native edit; multi-hunk Edits -> antigravity-observation with GenericTool keys and unified diff output", () => {
    const single = feedFrames(antigravityProfile, [
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-edits-1",
        name: "edit_file",
        kind: "edit",
        status: "completed",
        rawInput: {
          Path: "/repo/src/one.ts",
          Edits: [{ Target: "const x = 1", Replacement: "const x = 2" }],
        },
      },
    ])
    expect(single.calls[0]?.toolName).toBe("edit")
    expect(parseJsonInput(single.calls[0]!.input)).toEqual({
      path: "/repo/src/one.ts",
      oldString: "const x = 1",
      newString: "const x = 2",
    })

    const multi = feedFrames(antigravityProfile, [
      {
        sessionUpdate: "tool_call",
        toolCallId: "agy-edits-2",
        name: "edit_file",
        kind: "edit",
        status: "in_progress",
        rawInput: {
          Path: "/repo/src/multi.ts",
          Edits: [
            { Target: "const a = 1", Replacement: "const a = 2" },
            { Target: "const b = 3", Replacement: "const b = 4" },
          ],
        },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-edits-2",
        status: "completed",
        rawOutput: "applied",
      },
    ])
    expect(multi.calls[0]?.toolName).toBe("antigravity-observation")
    const multiInput = parseJsonInput(multi.calls[0]!.input)
    expect(multiInput).toMatchObject({
      kind: "edit_file",
      target: "/repo/src/multi.ts",
      name: "edit_file",
      path: "/repo/src/multi.ts",
    })
    expect(typeof multiInput["description"]).toBe("string")
    expect(String(multiInput["description"])).toContain("2 hunks")
    expect(String(multiInput["description"])).toContain("/repo/src/multi.ts")
    const multiOut = resultValueOf(multi.results[0])
    expect(multiOut).toContain("-const a = 1")
    expect(multiOut).toContain("+const a = 2")
    expect(multiOut).toContain("-const b = 3")
    expect(multiOut).toContain("+const b = 4")
  })

  test("*-observation emits GenericTool keys (name, description, path/url/query/pattern) with 240-char truncation ceiling and retains kind/target", () => {
    const longTarget = `/repo/src/${"segment/".repeat(40)}file.ts` // > 240 chars
    const midUrl = `https://docs.example.test/${"a".repeat(140)}` // > 96 chars, < 240 chars
    const { calls } = feedFrames(devinProfile, [
      {
        sessionUpdate: "tool_call",
        toolCallId: "obs-long-path",
        kind: "other",
        status: "completed",
        rawInput: { path: longTarget, query: "search term", pattern: "*.ts" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "mcp.acme.inspect" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "obs-mid-url",
        kind: "other",
        status: "completed",
        rawInput: { url: midUrl },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.custom_fetch" },
      },
    ])

    const pathInput = parseJsonInput(calls[0]!.input)
    expect(pathInput["kind"]).toBe("mcp.acme.inspect")
    expect(pathInput["name"]).toBe("mcp.acme.inspect")
    expect(pathInput["query"]).toBe("search term")
    expect(pathInput["pattern"]).toBe("*.ts")
    expect(typeof pathInput["path"]).toBe("string")
    expect(Array.from(String(pathInput["path"]))).toHaveLength(240)
    expect(Array.from(String(pathInput["target"]))).toHaveLength(240)
    expect(typeof pathInput["description"]).toBe("string")
    expect(Array.from(String(pathInput["description"])).length).toBeLessThanOrEqual(240)

    const urlInput = parseJsonInput(calls[1]!.input)
    expect(urlInput["kind"]).toBe("acme.custom_fetch")
    expect(urlInput["name"]).toBe("acme.custom_fetch")
    expect(urlInput["url"]).toBe(midUrl)
    expect(urlInput["target"]).toBe(midUrl)
  })
})

describe("ACP-V2-28 T-4 & T-5: 5-harness roles, shared rawOutput, oldText:null, resource/image/terminal blocks, resilient configOptions & EFFORT_CATEGORIES", () => {
  test("DEVIN_TOOL_ROLES maps read/write/edit/list/webfetch and Claude dialect maps NotebookEdit", () => {
    expect(devinDialect.toolRole?.("read")).toBe("read")
    expect(devinDialect.toolRole?.("write")).toBe("write")
    expect(devinDialect.toolRole?.("edit")).toBe("edit")
    expect(devinDialect.toolRole?.("list")).toBe("list")
    expect(devinDialect.toolRole?.("webfetch")).toBe("webfetch")
    expect(claudeAcpDialect.toolRole?.("NotebookEdit")).toBe("edit")

    const { calls } = feedFrames(devinProfile, [
      {
        sessionUpdate: "tool_call",
        toolCallId: "dv-webfetch",
        status: "completed",
        rawInput: { url: "https://opencode.ai/v2/docs" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "webfetch" },
      },
    ])
    expect(calls[0]?.toolName).toBe("webfetch")
    expect(parseJsonInput(calls[0]!.input)).toEqual({ url: "https://opencode.ai/v2/docs", format: "markdown" })
  })

  test("shared structured rawOutput extraction populates real text/errors across all 5 dialects and never leaves blank text or bare failed", () => {
    const payloads = [
      { rawOutput: { result: "structured result text" }, expected: "structured result text", failed: false },
      { rawOutput: { message: "structured message text" }, expected: "structured message text", failed: false },
      { rawOutput: { stdout: "line out", stderr: "line warn" }, expected: "line out\nline warn", failed: false },
      { rawOutput: { error: "permission refused by backend" }, expected: "permission refused by backend", failed: true },
      { rawOutput: { reason: "user aborted command" }, expected: "user aborted command", failed: true },
      { rawOutput: { matches: ["src/a.ts:10", "src/b.ts:20"] }, expected: "src/a.ts:10\nsrc/b.ts:20", failed: false },
    ] as const

    for (const { label, profile } of allProfiles) {
      for (const [idx, sample] of payloads.entries()) {
        const { results } = feedFrames(profile, [
          {
            sessionUpdate: "tool_call",
            toolCallId: `out-${label}-${idx}`,
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "echo test" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: `out-${label}-${idx}`,
            status: sample.failed ? "failed" : "completed",
            content: [{ type: "content", content: { type: "text", text: "" } }],
            rawOutput: sample.rawOutput,
          },
        ])
        expect(resultValueOf(results[0]), `${label} sample ${idx}`).toBe(sample.expected)
      }
    }
  })

  test("parseToolCallFor accepts ACP standard oldText: null across all 5 dialects", () => {
    for (const dialect of [devinDialect, antigravityDialect, claudeAcpDialect, cursorDialect, copilotDialect]) {
      const parsed = dialect.parseToolCall?.({
        kind: "edit",
        rawInput: { path: "/repo/src/new.ts" },
        diffs: [{ type: "diff", path: "/repo/src/new.ts", oldText: null, newText: "export const ok = 1\n" }],
      })
      expect(parsed?.ok, `${dialect.id} must accept oldText: null`).toBe(true)
      if (parsed?.ok) {
        expect(parsed.paths).toEqual(["/repo/src/new.ts"])
        expect(parsed.facts.options?.content).toBe("export const ok = 1\n")
      }
    }
  })

  test("preserves resource, image, and terminal blocks symmetrically through toolBlocks, reportedTextOutput, and compactBlock provenance", () => {
    const update = {
      sessionUpdate: "tool_call_update",
      toolCallId: "blk-1",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "resource",
            resource: {
              uri: "https://user:secret@docs.example.test/spec?token=TOPSECRET",
              mimeType: "text/markdown",
              text: "# Embedded Spec",
            },
          },
        },
        {
          type: "content",
          content: {
            type: "image",
            mimeType: "image/png",
            data: testPngHeaderBase64(),
          },
        },
        {
          type: "terminal",
          terminalId: "term_99",
        },
      ],
    }

    const decoded = toolBlocks(update)
    expect(decoded.map((block) => block.type)).toEqual(["resource", "image", "terminal"])

    const { results } = feedFrames(antigravityProfile, [
      {
        sessionUpdate: "tool_call",
        toolCallId: "blk-1",
        name: "run_command",
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: "render-preview" },
      },
      update,
    ])
    const outText = resultValueOf(results[0])
    expect(outText).toContain("# Embedded Spec")
    expect(outText).toContain("image/png")
    expect(outText).toContain("term_99")
    expect(outText).not.toContain("secret")
    expect(outText).not.toContain("TOPSECRET")

    const metaRoot = results[0]?.providerMetadata?.["antigravity"]
    const snap = isRecord(metaRoot) ? metaRoot["antigravity"] : undefined
    expect(isRecord(snap)).toBe(true)
    const compactBlocks = isRecord(snap) && Array.isArray(snap["blocks"]) ? snap["blocks"] : []
    expect(compactBlocks).toEqual([
      {
        type: "resource",
        uri: "https://docs.example.test/spec?token=REDACTED",
        mimeType: "text/markdown",
        textChars: "# Embedded Spec".length,
      },
      {
        type: "image",
        mimeType: "image/png",
        dataBytes: testPngHeaderBase64().length,
      },
      {
        type: "terminal",
        terminalId: "term_99",
      },
    ])
  })

  test("EFFORT_CATEGORIES recognizes reasoning_effort and effort categories", () => {
    const reasoningEffort = findCatalogFacet(
      [
        {
          id: "custom_effort_1",
          name: "Reasoning Effort",
          category: "reasoning_effort",
          type: "select",
          currentValue: "high",
          options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
        },
      ],
      "effort",
    )
    expect(reasoningEffort?.id).toBe("custom_effort_1")

    const plainEffort = findCatalogFacet(
      [
        {
          id: "custom_effort_2",
          name: "Effort",
          category: "effort",
          type: "select",
          currentValue: "medium",
          options: [{ value: "medium", name: "Medium" }],
        },
      ],
      "effort",
    )
    expect(plainEffort?.id).toBe("custom_effort_2")
  })

  test("resilient configOptions skips single malformed option with CS-DBG-01 trace and preserves result.models fallback, while write confirmation validates the target and default decode stays strict", async () => {
    const dir = scratchDir("acp-v2-28-config-resilience-")
    const script = join(dir, "resilient-peer.mjs")
    writeFileSync(
      script,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "ses-resilient-1",
        configOptions: [
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "normal", options: [{ value: "normal", name: "Normal" }] },
          { id: "broken_bool", name: "Broken", type: "boolean", currentValue: "not-a-bool" },
        ],
        models: {
          currentModelId: "fallback-model-1",
          availableModels: [{ modelId: "fallback-model-1", name: "Fallback Model 1" }],
        },
      },
    }) + "\\n");
  } else if (msg.method === "session/load") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [{ id: "only_broken", type: "select" }],
        models: {
          currentModelId: "fallback-model-2",
          availableModels: [{ modelId: "fallback-model-2", name: "Fallback Model 2" }],
        },
      },
    }) + "\\n");
  }
});
`,
    )
    const observations: WireObservation[] = []
    const client = await Acp.spawn({
      dialect: devinDialect,
      argv: [process.execPath, script],
      cwd: dir,
      autoApprove: false,
      events: { onObservation: (obs) => observations.push(obs) },
    })
    activeCleanups.push(() => client.close())

    // session/new: valid sibling (`mode`) AND `result.models` fallback BOTH survive despite malformed `broken_bool`
    const created = await client.newSession(dir)
    expect(created.configOptions?.map((opt) => opt.id)).toEqual(["model", "mode"])
    expect(created.configOptions?.find((opt) => opt.id === "model")?.currentValue).toBe("fallback-model-1")
    expect(
      observations.some(
        (obs) => obs.type === "output" && obs.line.channel === "config-options" && (obs.line.message ?? "").includes("broken_bool"),
      ),
    ).toBe(true)

    // session/load: even when ALL configOptions entries are malformed, `result.models` fallback still survives!
    const loaded = await client.loadSession("ses-resilient-1", dir)
    expect(loaded.configOptions?.map((opt) => opt.id)).toEqual(["model"])
    expect(loaded.configOptions?.[0]?.currentValue).toBe("fallback-model-2")

    // Default strict decode still treats a malformed sibling as malformed.
    const strictDecoded = decodeConfigOptionsResponse({
      configOptions: [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m2", name: "M2" }] },
        { id: "broken_bool", type: "boolean", currentValue: "not-a-bool" },
      ],
    })
    expect(strictDecoded.kind).toBe("malformed")

    const catalog = learnSessionCatalog(
      {
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "m1",
            options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }],
          },
        ],
      },
      devinProfile,
    )
    // A valid selected target is confirmed despite a malformed unrelated boolean sibling.
    const writeRes = await executeConfirmedConfigWrite({
      engine: {
        setMode: async () => ({}),
        setConfigOption: async () => ({
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m2", name: "M2" }] },
            { id: "broken_bool", type: "boolean", currentValue: "not-a-bool" },
          ],
        }),
      },
      sessionId: "ses-strict-1",
      profile: devinProfile,
      catalog,
      desired: { model: "m2" },
    })
    expect(writeRes.kind).toBe("confirmed")
    if (writeRes.kind === "confirmed") {
      expect(writeRes.confirmedApplied.model).toBe("m2")
    }

    // A malformed target still fails confirmation while a valid unrelated sibling decodes.
    const malformedTargetRes = await executeConfirmedConfigWrite({
      engine: {
        setMode: async () => ({}),
        setConfigOption: async () => ({
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "", options: [{ value: "m2", name: "M2" }] },
            { id: "broken_bool", type: "boolean", currentValue: true },
          ],
        }),
      },
      sessionId: "ses-strict-2",
      profile: devinProfile,
      catalog,
      desired: { model: "m2" },
    })
    expect(malformedTargetRes.kind).toBe("unconfirmed")
    if (malformedTargetRes.kind === "unconfirmed") {
      expect(malformedTargetRes.reason).toBe("malformed-write-response")
    }
  })
})

describe("ACP-V2-28 C-1: Protected-tail bounded cold seeding (seed-budget.ts & symmetric seams)", () => {
  const buildLongStamp = (opts: {
    readonly oldTurns: number
    readonly toolOutputChars: number
    readonly latestText: string
    readonly folded?: readonly { readonly id: string; readonly text: string }[]
  }): { readonly stamp: ConsumedStamp; readonly prompt: readonly { readonly role: string; readonly text: string }[] } => {
    const rawInfos: Record<string, unknown>[] = []
    const rows: Array<{ readonly id: string; readonly kind: "user" | "other"; readonly text: string }> = []
    const prompt: Array<{ readonly role: string; readonly text: string }> = [{ role: "system", text: "System baseline" }]

    for (let i = 1; i <= opts.oldTurns; i++) {
      const uId = `msg_u${i}`
      const aId = `msg_a${i}`
      const uText = `Earlier user turn ${i}: inspect module ${i}`
      const toolOut = `TOOL_OUTPUT_${i}_` + "x".repeat(opts.toolOutputChars)
      rawInfos.push({ id: uId, type: "user", text: uText })
      rawInfos.push({
        id: aId,
        type: "assistant",
        finish: "stop",
        content: [
          { type: "text", text: `Inspecting turn ${i}. ` },
          {
            type: "tool",
            id: `tc_${i}`,
            name: "read",
            state: { status: "completed", input: { path: `/repo/file${i}.ts` }, content: [{ type: "text", text: toolOut }] },
          },
        ],
      })
      rows.push({ id: uId, kind: "user", text: uText })
      rows.push({ id: aId, kind: "other", text: `Inspecting turn ${i}.` })
      prompt.push({ role: "user", text: uText })
      prompt.push({ role: "assistant", text: `Inspecting turn ${i}.` })
    }

    const latestId = "msg_latest"
    rawInfos.push({ id: latestId, type: "user", text: opts.latestText })
    rows.push({ id: latestId, kind: "user", text: opts.latestText })
    prompt.push({ role: "user", text: opts.latestText })

    const history = projectHistory(rawInfos)
    if (history === "invalid") throw new Error("expected valid projected history")

    const stamp: ConsumedStamp = {
      v: 1,
      rows,
      system: [],
      role: { agent: "build", system: "System baseline", updates: [] },
      history,
      ...(opts.folded === undefined ? {} : { folded: opts.folded }),
    }
    return { stamp, prompt }
  }

  test("planSeed enforces 120_000-char fallback budget when seedBound is absent, trimming oldest tool outputs & middle turns while NEVER truncating latest or folded pending", () => {
    const latestDirective = "FINAL_PROTECTED_USER_DIRECTIVE: refactor src/auth.ts and verify tests"
    const { stamp, prompt } = buildLongStamp({
      oldTurns: 12,
      toolOutputChars: 18_000, // > 216,000 chars total
      latestText: latestDirective,
      folded: [{ id: "msg_fold1", text: "FOLDED_PENDING_PROTECTED_NOTE" }],
    })

    const plan = planSeed({
      stamp,
      prompt,
      priorCursor: ["msg_u1"],
      requireHistory: true,
    })
    expect(plan.kind).toBe("deliver")
    if (plan.kind !== "deliver") throw new Error("expected deliver")
    expect(plan.text.length).toBeLessThanOrEqual(120_000)
    expect(plan.text).toContain(latestDirective)
    expect(plan.text).toContain("FOLDED_PENDING_PROTECTED_NOTE")
    expect(plan.text).toContain("[... earlier transcript/tool output omitted to preserve latest prompt ...]")
    // Consumed inputs still record full history so omitted rows are never re-delivered.
    expect(plan.consumedInputs).toContain("msg_u1")
    expect(plan.consumedInputs).toContain("msg_latest")
    expect(plan.consumedInputs).toContain("msg_fold1")
  })

  test("planDelivery enforces the same protected-tail budget on oversized catch-up transcripts symmetrically", () => {
    const latestDirective = "LATEST_CATCHUP_DIRECTIVE: finish release verification"
    const { stamp, prompt } = buildLongStamp({
      oldTurns: 12,
      toolOutputChars: 18_000,
      latestText: latestDirective,
    })

    const plan = planDelivery({
      stamp,
      prompt,
      delivered: ["msg_u1"],
    })
    expect(plan.kind).toBe("deliver")
    if (plan.kind !== "deliver") throw new Error("expected deliver")
    expect(plan.text.length).toBeLessThanOrEqual(120_000)
    expect(plan.text).toContain(latestDirective)
    expect(plan.text).toContain("[... earlier transcript/tool output omitted to preserve latest prompt ...]")
  })

  test("applySeedBudget drops the optional omission marker when it alone overflows the cap, preserving the protected latest verbatim", () => {
    const latestText = "L".repeat(300)
    const result = applySeedBudget({
      head: ["SYS"],
      transcript: [
        { id: "msg_old", kind: "user", text: "O".repeat(400) },
        { id: "msg_latest", kind: "user", text: latestText },
      ],
      pending: [],
      latest: "msg_latest",
      maxChars: 600,
      allowMarkerOmit: true,
    })
    expect(result.text.length).toBeLessThanOrEqual(600)
    expect(result.text).toContain(latestText)
    expect(result.seedTrimmed?.omittedRows).toBe(1)
    expect(result.seedTrimmed?.finalChars).toBeLessThanOrEqual(600)
    expect(result.seedTrimmed?.markerOmitted).toBe(true)
  })

  test("driver admission budgets transcript against explicit verified seedBound so oversized history succeeds with protected tail, while irreducible oversized latest pauses under NBR-06", async () => {
    const promptsSent: string[] = []
    const journalEvents: Record<string, unknown>[] = []
    const store = new Map<string, unknown>()
    const driver: NativeDelegationDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: process.cwd(),
      storage: {
        get: async (key) => store.get(key),
        set: async (key, value) => {
          store.set(key, value)
        },
        remove: async (key) => {
          store.delete(key)
        },
      },
      sessionParentage: verifiedChildParentage(),
      creationPolicy: { contextLimits: { "nd-delegate": 2_000 } }, // 8,000 chars explicit verified bound
      bridgeJournal: (entry) => journalEvents.push(entry),
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession: async () => {
        const engine: HarnessEngine = {
          alive: true,
          newSession: async () => ({
            sessionId: "devin-seed-1",
            modes: {
              currentModeId: devinProfile.delegatedMode,
              availableModes: [{ id: devinProfile.delegatedMode, name: "Accept Edits" }],
            },
          }),
          loadSession: async () => ({}),
          prompt: async (_sid, content) => {
            const text = typeof content === "string" ? content : content.map((c) => ("text" in c ? c.text : "")).join("")
            promptsSent.push(text)
            return { text: "ok", thoughts: "", stopReason: "end_turn" }
          },
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/devin", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    activeCleanups.push(() => driver.close())

    const sim = simulatedNativeIds("devin")
    // Case A: 40,000-char earlier transcript + concise latest directive against 2,000-token (8,000-char) bound -> TRIMS & DELIVERS!
    const latestOk = "PROTECTED_TAIL_OK_DIRECTIVE"
    const oldBig = "Earlier history padding ".repeat(1_500)
    const callA = sim.call(
      {
        headers: { "x-opencode-session-id": "ses_budget_ok", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: [
          { role: "user", content: [{ type: "text", text: oldBig }] },
          { role: "assistant", content: [{ type: "text", text: "ack" }] },
          { role: "user", content: [{ type: "text", text: latestOk }] },
        ],
      },
      { ids: ["msg_old1", "msg_a1", "msg_last1"] },
    )
    const stampA = callA.providerOptions?.["devin"]?.["nd-consumed"]
    if (isRecord(stampA)) {
      stampA["history"] = [
        { id: "msg_old1", kind: "user", text: oldBig },
        { id: "msg_a1", kind: "assistant", text: "ack" },
        { id: "msg_last1", kind: "user", text: latestOk },
      ]
    }
    const streamA = await driver.doStream(callA)
    const partsA: LanguageModelV3StreamPart[] = []
    for await (const part of streamA.stream) partsA.push(part)
    expect(partsA.some((p) => p.type === "error")).toBe(false)
    expect(promptsSent).toHaveLength(1)
    expect(promptsSent[0]!.length).toBeLessThanOrEqual(8_000)
    expect(promptsSent[0]).toContain(latestOk)
    expect(promptsSent[0]).toContain("[... earlier transcript/tool output omitted to preserve latest prompt ...]")

    // Case B: Irreducible latest prompt ITSELF exceeds 2,000-token (8,000-char) verified bound -> NBR-06 PAUSES!
    const hugeLatest = "IRREDUCIBLE_LATEST_PROMPT_".repeat(500) // ~13,000 chars > 8,000 chars
    const callB = sim.call(
      {
        headers: { "x-opencode-session-id": "ses_budget_pause", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: [{ role: "user", content: [{ type: "text", text: hugeLatest }] }],
      },
      { ids: ["msg_huge_latest"] },
    )
    const stampB = callB.providerOptions?.["devin"]?.["nd-consumed"]
    if (isRecord(stampB)) {
      stampB["history"] = [{ id: "msg_huge_latest", kind: "user", text: hugeLatest }]
    }
    const streamB = await driver.doStream(callB)
    const partsB: LanguageModelV3StreamPart[] = []
    for await (const part of streamB.stream) partsB.push(part)
    const errB = partsB.find((p) => p.type === "error")
    expect(errB).toBeDefined()
    expect(
      journalEvents.some((e) => e["event"] === "paused" && e["reason"] === "oversized-transcript-seed-operator-override"),
    ).toBe(true)
    expect(promptsSent).toHaveLength(1) // no second session/prompt fired!
  })

  test("[M-1] budgeted replan preserves already-settled bridgeCalls across fresh-seed and bound catch-up paths while fitting within seedBound", async () => {
    const promptsSent: string[] = []
    const store = new Map<string, unknown>()
    let sessionSeq = 0
    let bridgeNonce: string | undefined
    let capturedEvents: AcpEvents | undefined
    const driver: NativeDelegationDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: process.cwd(),
      storage: {
        get: async (key) => store.get(key),
        set: async (key, value) => { store.set(key, value) },
        remove: async (key) => { store.delete(key) },
      },
      bridge: true,
      creationPolicy: {
        model: "swe-2-high",
        instructions: { project: "M-1 operator policy" },
        contextLimits: { "swe-2-high": 2_000, "claude-opus-5-5-medium": 2_000 }, // 8,000-char verified bound
      },
      subagentPort: {
        listAgents: async () => [{ id: "general", mode: "subagent" }],
        executeSubagent: async () => ({ sessionID: "ses_sub_m1", status: "completed", output: "sub m1 ok" }),
      },
      bridgeCatalog: async () => ({
        profiles: [devinProfile],
        agents: [{ id: "general", mode: "subagent" }],
        models: [],
        tools: [{ name: "subagent", input: {} }],
      }),
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
      }),
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        const engine: HarnessEngine = {
          alive: true,
          newSession: async () => {
            sessionSeq += 1
            return {
              sessionId: `devin-m1-${sessionSeq}`,
              modes: {
                currentModeId: devinProfile.delegatedMode,
                availableModes: [{ id: devinProfile.delegatedMode, name: "Accept Edits" }],
              },
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "swe-2-high",
                  options: [
                    { value: "swe-2-high", name: "SWE 2 High" },
                    { value: "claude-opus-5-5-medium", name: "Claude Opus" },
                  ],
                },
              ],
            }
          },
          loadSession: async () => ({}),
          prompt: async (sid, content) => {
            const text = typeof content === "string" ? content : content.map((c) => ("text" in c ? c.text : "")).join("")
            promptsSent.push(text)
            const nonceMatch = /Correlation nonce \(send verbatim\): (\S+)/.exec(text)
            if (nonceMatch?.[1] !== undefined) bridgeNonce = nonceMatch[1]
            if ((promptsSent.length === 1 || promptsSent.length === 2) && bridgeNonce !== undefined) {
              const directive = JSON.stringify({
                capability: "delegate",
                nonce: bridgeNonce,
                target: { agent: "general" },
                prompt: `subtask-${promptsSent.length}`,
              })
              const out = `delegating\n\`\`\`hivemind-bridge\n${directive}\n\`\`\``
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } }, {})
              return { text: out, thoughts: "", stopReason: "end_turn" }
            }
            capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
            return { text: "done", thoughts: "", stopReason: "end_turn" }
          },
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async (_sid, _id, val) => ({
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: val,
                options: [
                  { value: "swe-2-high", name: "SWE 2 High" },
                  { value: "claude-opus-5-5-medium", name: "Claude Opus" },
                ],
              },
            ],
          }),
          close: async () => {},
        }
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/devin", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    activeCleanups.push(() => driver.close())

    const sim = simulatedNativeIds("devin")
    const collectParts = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
      const out: LanguageModelV3StreamPart[] = []
      for await (const part of stream) out.push(part)
      return out
    }

    // Turn 1: emits bridge call #1
    const turn1Parts = await collectParts(
      (await driver.doStream(sim.call({
        headers: {
          "x-opencode-session-id": "ses_m1_replan",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
        },
        prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
      }, { ids: ["msg_m1_1"] }))).stream,
    )
    const call1 = turn1Parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call")
    expect(call1).toBeDefined()

    // Turn 2 (bound catch-up replan path): oversized catch-up history > 8,000 chars + bridge result for call #1
    const bigCatchup = "Oversized catch-up transcript line ".repeat(350) // ~12,250 chars > 8,000
    const bridgePayload1 = `BRIDGE_CATCHUP_RESULT_${"z".repeat(1_200)}`
    const call2 = sim.call({
      headers: {
        "x-opencode-session-id": "ses_m1_replan",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
      },
      prompt: [
        { role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "delegating" }] },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: call1!.toolCallId,
            toolName: call1!.toolName,
            output: { type: "text", value: bridgePayload1 },
          }],
        },
        { role: "user", content: [{ type: "text", text: bigCatchup }] },
        { role: "assistant", content: [{ type: "text", text: "catch-up answered" }] },
        { role: "user", content: [{ type: "text", text: "continue after catch-up" }] },
      ],
    }, { ids: ["msg_m1_1", "msg_m1_a1", "msg_m1_t1", "msg_m1_cu1", "msg_m1_cua1", "msg_m1_2"] })
    const stamp2 = call2.providerOptions?.["devin"]?.["nd-consumed"]
    if (isRecord(stamp2)) {
      stamp2["history"] = [
        { id: "msg_m1_1", kind: "user", text: "turn 1" },
        { id: "msg_m1_a1", kind: "assistant", text: "delegating" },
        { id: "msg_m1_cu1", kind: "user", text: bigCatchup },
        { id: "msg_m1_cua1", kind: "assistant", text: "catch-up answered" },
        { id: "msg_m1_2", kind: "user", text: "continue after catch-up" },
      ]
    }
    const turn2Parts = await collectParts((await driver.doStream(call2)).stream)
    expect(turn2Parts.filter((p) => p.type === "error")).toEqual([])
    expect(promptsSent[1]).toContain("<bridge-result>")
    expect(promptsSent[1]).toContain(bridgePayload1)
    expect(promptsSent[1]!.length).toBeLessThanOrEqual(8_000)

    const call2Emitted = turn2Parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call")
    expect(call2Emitted).toBeDefined()

    // Turn 3 (fresh-trajectory replan path via compaction barrier): oversized history + operator instructions + bridge result for call #2
    const bridgePayload2 = `BRIDGE_FRESH_SEED_RESULT_${"w".repeat(1_500)}`
    const padTurn1 = "Earlier post-compaction turn 1 ".repeat(110) // ~3,410 chars
    const padTurn2 = "Earlier post-compaction turn 2 ".repeat(110) // ~3,410 chars
    const call3 = sim.call({
      headers: {
        "x-opencode-session-id": "ses_m1_replan",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
      },
      prompt: [
        { role: "user", content: [{ type: "text", text: padTurn1 }] },
        { role: "assistant", content: [{ type: "text", text: "Ack 1" }] },
        { role: "user", content: [{ type: "text", text: padTurn2 }] },
        { role: "assistant", content: [{ type: "text", text: "delegating" }] },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: call2Emitted!.toolCallId,
            toolName: call2Emitted!.toolName,
            output: { type: "text", value: bridgePayload2 },
          }],
        },
        { role: "user", content: [{ type: "text", text: "continue after fresh seed" }] },
      ],
    }, { ids: ["msg_m1_pad1", "msg_m1_pada1", "msg_m1_pad2", "msg_m1_pada2", "msg_m1_t2", "msg_m1_3"] })
    const stamp3 = call3.providerOptions?.["devin"]?.["nd-consumed"]
    if (isRecord(stamp3)) {
      stamp3["history"] = [
        { id: "msg_m1_comp", kind: "compaction", text: "Summary" },
        { id: "msg_m1_pad1", kind: "user", text: padTurn1 },
        { id: "msg_m1_pada1", kind: "assistant", text: "Ack 1" },
        { id: "msg_m1_pad2", kind: "user", text: padTurn2 },
        { id: "msg_m1_pada2", kind: "assistant", text: "delegating" },
        { id: "msg_m1_3", kind: "user", text: "continue after fresh seed" },
      ]
    }
    const turn3Parts = await collectParts((await driver.doStream(call3)).stream)
    expect(turn3Parts.filter((p) => p.type === "error")).toEqual([])
    expect(promptsSent[2]).toContain("<bridge-result>")
    expect(promptsSent[2]).toContain(bridgePayload2)
    expect(promptsSent[2]!.length).toBeLessThanOrEqual(8_000)
  })
})
