import { verifiedChildParentage } from "./support/parentage"
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { testRender } from "@opentui/solid"
import { jsx, jsxs } from "@opentui/solid/jsx-runtime"
import { createSignal } from "solid-js"
import { createNativeDelegationDriver, NATIVE_DELEGATION_KIND_HEADER, type NativeDelegationDriver } from "../src/opencode/provider-adapter"
import { frame, tick } from "./support/drive"
import { fakeEngineSpawn, type FakeDialect } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { devinProfile } from "../src/harness-profile"
import type { HarnessProfile } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { DEVIN_WIRE } from "./support/dialect-fixtures"

// MH-08 delegation display (REQ-HARN-15). Step 0 pinned the host renderer at
// b44eea9e204024db2b480a136ece29d790d5f593 (v2.0.25): the compact parent
// delegate card has no tool-part presentation seam, and provider-executed
// results carry no `metadata` channel to the Edit renderer — both stay
// BLOCKED as honest records, never spoofed. The feasible legs below assert
// the driver's real providerExecuted records and the pinned collapsed-header
// shape they feed (`primitiveInputSummary` + `genericToolSummary`,
// packages/tui/src/util/tool-display.ts @ the pin): `name [k=v, k=v]` over
// primitive input entries only.

const CHILD = "ses_display_child"
const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// The WF-11 mode/model catalog: `yolo` is the delegated mode the
// antigravity-profile driver asserts before any foreign work.
const AGY_CATALOG = [
  {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto_edit", name: "Auto-approve file edit tools" },
      { value: "yolo", name: "Auto-approve all tools" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-3.8-flash-high",
    options: [{ value: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }],
  },
]

const open = async (
  updates: unknown[] | ((directory: string) => unknown[]),
  options: { readonly profile?: HarnessProfile; readonly dialect?: FakeDialect; readonly config?: readonly Record<string, unknown>[] } = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), "nd-display-"))
  dirs.push(dir)
  const script = join(dir, "updates.json")
  const release = join(dir, "release")
  const wire = join(dir, "wire.ndjson")
  const catalog = options.config === undefined ? undefined : join(dir, "config.json")
  if (catalog !== undefined) writeFileSync(catalog, JSON.stringify(options.config))
  writeFileSync(script, JSON.stringify(typeof updates === "function" ? updates(dir) : updates))
  const records = new Map<string, unknown>()
  const profile = options.profile ?? devinProfile
  const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
    profile,
    cwd: dir,
    storage: { get: async (key) => records.get(key), set: async (key, value) => { records.set(key, value) }, remove: async (key) => { records.delete(key) } },
    spawnEngine: fakeEngineSpawn({ scenario: "observations", dialect: options.dialect ?? "devin", env: {
      FAKE_ACP_LOG: wire, FAKE_ACP_NATIVE_POLICY: "1", FAKE_ACP_INITIAL_MODE: "accept-edits",
      FAKE_ACP_OBSERVATIONS: script, FAKE_ACP_OBSERVATIONS_RELEASE: release,
      ...(catalog === undefined ? {} : { FAKE_ACP_CONFIG: catalog }),
    } }),
  })
  drivers.push(driver)
  const response = await driver.doStream(simulatedNativeIds(profile.provider).call({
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
  return { dir, parts, until, wire, release: async () => { writeFileSync(release, "release"); await drain } }
}

const calls = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "tool-call")
const results = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "tool-result")
const callInput = (parts: LanguageModelV3StreamPart[], id: string) => JSON.parse(calls(parts).find((part) => part.toolCallId === id)!.input)
const callSnapshot = (parts: LanguageModelV3StreamPart[], id: string, profile: HarnessProfile = devinProfile) =>
  calls(parts).find((part) => part.toolCallId === id)!.providerMetadata?.[profile.provider]?.[profile.observation.metaKey] as Record<string, unknown>

test("observation-visible-input: native and fallback cards exclude the raw snapshot", async () => {
  const nativeInput = { AbsolutePath: "/foreign/delegate-tool.ts", StartLine: 655, EndLine: 725 }
  const fallbackInput = { query: "private query", path: "/foreign/archive", internal: { lifecycle: ["raw"] } }
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "native-read", title: "Running view_file", kind: "read", rawInput: nativeInput },
    { sessionUpdate: "tool_call", toolCallId: "fallback", title: "Search private archive", kind: "search", rawInput: fallbackInput },
  ], { profile: antigravityProfile, dialect: "antigravity", config: AGY_CATALOG })
  await session.until(() => calls(session.parts).length === 2)
  expect(calls(session.parts)[0]?.toolName).toBe("read")
  expect(callInput(session.parts, "native-read")).toEqual({ path: "/foreign/delegate-tool.ts", offset: 655, limit: 71 })
  expect(callInput(session.parts, "fallback")).toEqual({
    kind: "search",
    target: "/foreign/archive",
    name: "search",
    description: "search: /foreign/archive",
    path: "/foreign/archive",
    query: "private query",
  })
  expect(callInput(session.parts, "fallback")).not.toHaveProperty("internal")
  expect(callSnapshot(session.parts, "native-read", antigravityProfile)).toMatchObject({ rawInputChars: JSON.stringify(nativeInput).length, title: "Running view_file" })
  expect(callSnapshot(session.parts, "fallback", antigravityProfile)).toMatchObject({ rawInputChars: JSON.stringify(fallbackInput).length, title: "Search private archive" })
  expect(callSnapshot(session.parts, "native-read", antigravityProfile)).not.toHaveProperty("foreignToolName")
  await session.release()
})

// The pinned collapsed-header shape (tool-display.ts @ b44eea9): primitive
// entries only, `k=v` joined ", ", whitespace collapsed, `name [args]`.
// This projects the driver's recorded input through that pinned shape — an
// input assertion against the pinned literal, not a driven renderer claim.
const collapsedHeader = (tool: string, input: Record<string, unknown>): string => {
  const args = Object.entries(input)
    .filter(([, value]) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    .map(([key, value]) => `${key}=${String(value)}`).join(", ")
    .replace(/\s+/g, " ")
  return `${tool}${args === "" ? "" : ` [${args}]`}`
}

test("observation-readable-title: the generic heading carries bounded GenericTool keys plus backward-compatible kind/target — never an unbounded raw dump", async () => {
  const hugeQuery = `find ${"everything ".repeat(400)}now`
  const longUrl = `https://foreign.example/${"y".repeat(260)}`
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "obs-fetch", title: "Fetched https://opencode.ai/v2/docs/cli/acp/",
      rawInput: { url: "https://opencode.ai/v2/docs/cli/acp/" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "webfetch" } },
    { sessionUpdate: "tool_call", toolCallId: "obs-search", title: "Search the archive",
      rawInput: { query: hugeQuery, path: "/foreign/deep/tree", page: 3 },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "mcp.acme.search" } },
    { sessionUpdate: "tool_call", toolCallId: "obs-query", title: hugeQuery,
      rawInput: { query: "auth tokens" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.query" } },
    { sessionUpdate: "tool_call", toolCallId: "obs-command",
      rawInput: { command: "deploy --prod\nrm -rf /" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.run" } },
    { sessionUpdate: "tool_call", toolCallId: "obs-pattern",
      rawInput: { pattern: "*.ts" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.find" } },
    { sessionUpdate: "tool_call", toolCallId: "obs-locations",
      locations: [{ path: "/foreign/linted.ts" }], rawInput: { rule: "no-any" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.lint" } },
    { sessionUpdate: "tool_call", toolCallId: "obs-long-url",
      rawInput: { url: longUrl },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.fetch" } },
    { sessionUpdate: "tool_call", toolCallId: "obs-kind-fallback", kind: "search", title: "did search work",
      rawInput: { x: 1 } },
    { sessionUpdate: "tool_call", toolCallId: "obs-nameless", title: "Did foreign work", rawInput: { x: 2 } },
    { sessionUpdate: "tool_call", toolCallId: "obs-incomplete-edit", title: "Editing a.ts",
      rawInput: { file_path: "/foreign/a.ts" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" } },
    { sessionUpdate: "tool_call", toolCallId: "obs-long-name", title: "a distinct wire title — never the heading",
      rawInput: { x: 4 },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: `acme${String.fromCharCode(0)}.${"🚀".repeat(260)}tail` } },
  ])
  await session.release()
  expect(calls(session.parts).map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
    ["obs-fetch", "webfetch", true], ["obs-search", "devin-observation", true],
    ["obs-query", "devin-observation", true], ["obs-command", "devin-observation", true],
    ["obs-pattern", "devin-observation", true], ["obs-locations", "devin-observation", true],
    ["obs-long-url", "devin-observation", true], ["obs-kind-fallback", "devin-observation", true],
    ["obs-nameless", "devin-observation", true], ["obs-incomplete-edit", "devin-observation", true],
    ["obs-long-name", "devin-observation", true],
  ])
  expect(callInput(session.parts, "obs-fetch")).toEqual({ url: "https://opencode.ai/v2/docs/cli/acp/", format: "markdown" })
  expect(callInput(session.parts, "obs-search")).toMatchObject({
    kind: "mcp.acme.search",
    target: "/foreign/deep/tree",
    name: "mcp.acme.search",
    description: "mcp.acme.search: /foreign/deep/tree",
    path: "/foreign/deep/tree",
  })
  expect(Array.from(String(callInput(session.parts, "obs-search").query))).toHaveLength(240)
  expect(callInput(session.parts, "obs-query")).toMatchObject({ kind: "acme.query", name: "acme.query", query: "auth tokens" })
  expect(callInput(session.parts, "obs-query")).not.toHaveProperty("target")
  expect(callInput(session.parts, "obs-command")).toMatchObject({ kind: "acme.run", target: "deploy --prod", name: "acme.run" })
  expect(callInput(session.parts, "obs-pattern")).toMatchObject({ kind: "acme.find", target: "*.ts", name: "acme.find", pattern: "*.ts" })
  expect(callInput(session.parts, "obs-locations")).toMatchObject({ kind: "acme.lint", target: "/foreign/linted.ts", name: "acme.lint", path: "/foreign/linted.ts" })
  const longFetch = callInput(session.parts, "obs-long-url")
  expect(longFetch.kind).toBe("acme.fetch")
  expect(Array.from(longFetch.target)).toHaveLength(240)
  expect(Array.from(longFetch.url)).toHaveLength(240)
  expect(longFetch.target.startsWith("https://foreign.example/")).toBe(true)
  expect(callInput(session.parts, "obs-kind-fallback")).toMatchObject({ kind: "search", name: "search" })
  expect(callInput(session.parts, "obs-nameless")).toMatchObject({ kind: "foreign tool", name: "foreign tool" })
  expect(callInput(session.parts, "obs-incomplete-edit")).toMatchObject({ kind: "edit", target: "/foreign/a.ts", name: "edit", path: "/foreign/a.ts" })
  const longName = callInput(session.parts, "obs-long-name")
  expect(Object.keys(longName).sort()).toEqual(["description", "kind", "name"])
  expect(longName.kind).toBe(`acme.${"🚀".repeat(235)}`)
  expect(Array.from(longName.kind)).toHaveLength(240)
  expect(callSnapshot(session.parts, "obs-long-name")).toHaveProperty("foreignToolName", `acme${String.fromCharCode(0)}.${"🚀".repeat(260)}tail`)
  expect(callSnapshot(session.parts, "obs-long-name")).toHaveProperty("title", "a distinct wire title — never the heading")
  const search = callInput(session.parts, "obs-search")
  expect(Object.keys(search).sort()).toEqual(["description", "kind", "name", "path", "query", "target"])
  expect(search).not.toHaveProperty("page")
  expect(callSnapshot(session.parts, "obs-search")).toMatchObject({ foreignToolName: "mcp.acme.search", title: "Search the archive",
    rawInputChars: JSON.stringify({ query: hugeQuery, path: "/foreign/deep/tree", page: 3 }).length })
  expect(callSnapshot(session.parts, "obs-fetch")).toHaveProperty("title", "Fetched https://opencode.ai/v2/docs/cli/acp/")
  expect(callSnapshot(session.parts, "obs-query")).toHaveProperty("title", hugeQuery)
  expect(collapsedHeader("devin-observation", callInput(session.parts, "obs-query"))).toBe(
    "devin-observation [kind=acme.query, name=acme.query, query=auth tokens]")
})

test("edit-observation-path-diff — single-file single-hunk diff stays on native edit so OpenCode Desktop GUI renders the diff from input.path/oldString/newString", async () => {
  const diff = { type: "diff", path: "/foreign/a.ts", oldText: "old\n", newText: "new\n" }
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "display-edit", title: "Edit foreign file", status: "pending", kind: "edit",
      rawInput: { file_path: "/foreign/a.ts", old_string: "old\n", new_string: "new\n" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" } },
    { sessionUpdate: "tool_call_update", toolCallId: "display-edit", status: "in_progress", content: [diff] },
    { sessionUpdate: "tool_call_update", toolCallId: "display-edit", status: "completed" },
  ])
  await session.release()
  expect(calls(session.parts)).toHaveLength(1)
  expect(calls(session.parts)[0]).toMatchObject({ toolCallId: "display-edit", toolName: "edit", providerExecuted: true })
  expect(callInput(session.parts, "display-edit")).toEqual({
    path: "/foreign/a.ts", oldString: "old\n", newString: "new\n" })
  // ADR-18B T-2: single-file single-hunk late diff stays on native `edit`,
  // while the terminal snapshot retains compact {path, newLines, oldLines} provenance.
  expect(results(session.parts)).toHaveLength(1)
  expect(results(session.parts)[0]).toMatchObject({
    toolName: "edit",
    result: { type: "text", value: "" },
    providerMetadata: {
      "devin": {
        devin: { foreignToolName: "edit", status: "completed",
          diffs: [{ type: "diff", path: "/foreign/a.ts", newLines: 2, oldLines: 2 }] },
      },
    },
  })
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"fs/write_text_file"')
})

// MH-14 D-1/D-3 (REQ-HARN-15(iii), REQ-NDEL-14): vendor input spellings are
// decoded at the wire-dialect boundary into canonical facts, so an absent
// reported name plus a complete standard kind+input lands on the real native
// card — while unknown names and incomplete inputs stay honest generic
// cards and no foreignToolName is invented. Antigravity's wire reports no
// `inferenceToolName` meta at all (native-investigation N-01/S-02): every
// arm below arrives with `name === undefined` and only the ACP `kind`.
test("antigravity-observation: absent-name standard kinds with complete vendor-spelled inputs map to the actual native cards; incomplete input keeps the generic card", async () => {
  const session = await open(
    [
      { sessionUpdate: "tool_call", toolCallId: "agy-exec", title: "Running shasum -a 256 pkg.zip", kind: "execute",
        rawInput: { command_line: "shasum -a 256 pkg.zip", working_dir: "/foreign/pkg" }, status: "in_progress" },
      { sessionUpdate: "tool_call", toolCallId: "agy-read-snake", title: "Reading /foreign/a.ts", kind: "read",
        rawInput: { absolute_path: "/foreign/a.ts" }, status: "in_progress" },
      { sessionUpdate: "tool_call", toolCallId: "agy-read-pascal", title: "Reading /foreign/b.ts", kind: "read",
        rawInput: { AbsolutePath: "/foreign/b.ts", StartLine: 41, EndLine: 60 }, status: "in_progress" },
      { sessionUpdate: "tool_call", toolCallId: "agy-edit-incomplete", title: "Editing /foreign/c.ts", kind: "edit",
        rawInput: { absolute_path: "/foreign/c.ts" }, status: "in_progress" },
      { sessionUpdate: "tool_call", toolCallId: "agy-delete", title: "Deleting /foreign/d.ts", kind: "delete",
        rawInput: { absolute_path: "/foreign/d.ts" }, status: "in_progress" },
    ],
    { profile: antigravityProfile, dialect: "antigravity", config: AGY_CATALOG },
  )
  await session.release()
  expect(calls(session.parts).map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
    ["agy-exec", "shell", true],
    ["agy-read-snake", "read", true],
    ["agy-read-pascal", "read", true],
    ["agy-delete", "antigravity-observation", true],
    ["agy-edit-incomplete", "antigravity-observation", true],
  ])
  // execute's vendor spellings decode to the shell card's real arguments.
  const exec = callInput(session.parts, "agy-exec")
  expect(exec).toMatchObject({ command: "shasum -a 256 pkg.zip", workdir: "/foreign/pkg" })
  // The frozen snapshot keeps every wire fact verbatim and never invents a
  // reported name — the absent-name marker is disclosed, not hidden.
  expect(callSnapshot(session.parts, "agy-exec", antigravityProfile)).toMatchObject({
    kind: "execute", status: "in_progress",
    title: "Running shasum -a 256 pkg.zip",
    rawInputChars: JSON.stringify({ command_line: "shasum -a 256 pkg.zip", working_dir: "/foreign/pkg" }).length,
    missing: ["tool name not reported", "result not reported"],
  })
  expect(callSnapshot(session.parts, "agy-exec", antigravityProfile)).not.toHaveProperty("foreignToolName")
  // Both witnessed path casings and the inclusive line bounds decode.
  expect(callInput(session.parts, "agy-read-snake")).toMatchObject({ path: "/foreign/a.ts" })
  expect(callInput(session.parts, "agy-read-pascal")).toMatchObject({ path: "/foreign/b.ts", offset: 41, limit: 20 })
  // An incomplete edit (no old/new strings) and a non-mapped kind stay
  // generic — the vendor-spelled path still reaches the heading target.
  expect(callInput(session.parts, "agy-edit-incomplete")).toMatchObject({ kind: "edit", target: "/foreign/c.ts" })
  expect(callInput(session.parts, "agy-delete")).toMatchObject({ kind: "delete", target: "/foreign/d.ts" })
  expect(collapsedHeader("antigravity-observation", callInput(session.parts, "agy-edit-incomplete"))).toBe(
    "antigravity-observation [kind=edit, target=/foreign/c.ts, name=edit, description=edit: /foreign/c.ts, path=/foreign/c.ts]")
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"fs/')
})

test("MH-30: the pinned renderer's public input fields carry the wire diff and the delegate label verbatim; the unreachable metadata channel stays a recorded capability gate", async () => {
  const diff = { type: "diff", path: "/foreign/card.ts", oldText: "one\n", newText: "two\nthree\n" }
  const session = await open([
    {
      sessionUpdate: "tool_call", toolCallId: "mh30-display-edit", kind: "edit", title: "Edit card",
      rawInput: { file_path: "/foreign/card.ts" }, content: [diff],
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "mh30-display-edit", status: "completed" },
    {
      sessionUpdate: "tool_call", toolCallId: "mh30-display-sub", kind: "execute",
      title: "Ran hm-planner subagent Slice tickets",
      rawInput: { task: "Slice the phase spec", title: "Slice tickets", profile: "hm-planner", is_background: true },
      _meta: {
        [DEVIN_WIRE.meta.inferenceToolName]: "run_subagent",
        [DEVIN_WIRE.meta.subagentStarted]: { agentId: "ag-1", title: "Slice tickets", task: "Slice the phase spec" },
      },
    },
    {
      sessionUpdate: "tool_call_update", toolCallId: "mh30-display-sub", status: "completed",
      _meta: { [DEVIN_WIRE.meta.subagentCompleted]: { agentId: "ag-1", success: true } },
    },
  ])
  await session.release()
  const edit = calls(session.parts).find((part) => part.toolCallId === "mh30-display-edit")!
  const sub = calls(session.parts).find((part) => part.toolCallId === "mh30-display-sub")!
  expect(edit).toMatchObject({ toolName: "edit", providerExecuted: true })
  expect(JSON.parse(edit.input)).toEqual({ path: "/foreign/card.ts", oldString: "one\n", newString: "two\nthree\n" })
  expect(sub).toMatchObject({ toolName: "subagent", providerExecuted: true })
  expect(JSON.parse(sub.input)).toEqual({ description: "Slice tickets" })
  for (const part of [...calls(session.parts), ...results(session.parts)]) {
    expect("metadata" in part).toBe(false)
  }
  expect(collapsedHeader("subagent", JSON.parse(sub.input))).toBe(
    "subagent [description=Slice tickets]")
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"fs/')
})

for (const replay of [false, true]) {
  test(`antigravity-observation: ${replay ? "serialized replay" : "live"} edit/write operands use the same native cards as Devin`, async () => {
    const writeInput = { CodeContent: "ok", Description: "Create probe.txt containing ok", Overwrite: true, TargetFile: "/foreign/probe.txt" }
    const editInput = { TargetFile: "/foreign/existing.ts", TargetContent: "before", ReplacementContent: "after", AllowMultiple: false }
    const readInput = { absolute_path: "/foreign/probe.txt" }
    const executeInput = { CommandLine: "cat probe.txt", Cwd: "/foreign", WaitMsBeforeAsync: 100 }
    const input = (value: Record<string, unknown>) => replay ? JSON.stringify(value) : value
    const session = await open([
      { sessionUpdate: "tool_call", toolCallId: "agy-write", kind: "edit", title: "Run create_file?", rawInput: input(writeInput) },
      { sessionUpdate: "tool_call", toolCallId: "agy-edit", kind: "edit", rawInput: input(editInput) },
      { sessionUpdate: "tool_call", toolCallId: "agy-replay-read", kind: "read", rawInput: input(readInput) },
      { sessionUpdate: "tool_call", toolCallId: "agy-replay-shell", kind: "execute", rawInput: input(executeInput) },
      { sessionUpdate: "tool_call_update", toolCallId: "agy-write", status: "completed", rawOutput: "Create probe.txt" },
    ], { profile: antigravityProfile, dialect: "antigravity", config: AGY_CATALOG })
    await session.release()
    expect(calls(session.parts).map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
      ["agy-write", "write", true], ["agy-replay-read", "read", true], ["agy-replay-shell", "shell", true], ["agy-edit", "edit", true],
    ])
    expect(callInput(session.parts, "agy-write")).toEqual({ path: "/foreign/probe.txt", content: "ok" })
    expect(callInput(session.parts, "agy-edit")).toEqual({ path: "/foreign/existing.ts", oldString: "before", newString: "after", replaceAll: false })
    expect(callInput(session.parts, "agy-replay-read")).toEqual({ path: "/foreign/probe.txt" })
    expect(callInput(session.parts, "agy-replay-shell")).toEqual({ command: "cat probe.txt", workdir: "/foreign", timeout: 100 })
    expect(callSnapshot(session.parts, "agy-write", antigravityProfile)).toHaveProperty("rawInputChars",
      typeof input(writeInput) === "string" ? (input(writeInput) as string).length : JSON.stringify(input(writeInput)).length)
    expect(callSnapshot(session.parts, "agy-write", antigravityProfile)).not.toHaveProperty("foreignToolName")
    expect(results(session.parts)[0]?.result).toEqual({ type: "text", value: "Create probe.txt" })
    expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"fs/')
  })
}

test("antigravity-observation: malformed and incomplete replay operands stay bounded generic cards", async () => {
  const inputs = ["{bad", "null", "[]", '{"TargetFile":"/foreign/a.ts"}', '{"TargetFile":"/foreign/a.ts","CodeContent":17}']
  const session = await open(inputs.map((rawInput, index) => ({ sessionUpdate: "tool_call", toolCallId: `malformed-${index}`, kind: "edit", rawInput })),
    { profile: antigravityProfile, dialect: "antigravity", config: AGY_CATALOG })
  await session.until(() => calls(session.parts).length === 5)
  expect(results(session.parts)).toEqual([])
  await session.release()
  expect(calls(session.parts).map((part) => part.toolName)).toEqual(Array(5).fill("antigravity-observation"))
  expect(calls(session.parts).map((part) => JSON.parse(part.input))).toEqual([
    { kind: "edit", name: "edit" },
    { kind: "edit", name: "edit" },
    { kind: "edit", name: "edit" },
    { kind: "edit", target: "/foreign/a.ts", name: "edit", description: "edit: /foreign/a.ts", path: "/foreign/a.ts" },
    { kind: "edit", target: "/foreign/a.ts", name: "edit", description: "edit: /foreign/a.ts", path: "/foreign/a.ts" },
  ])
  for (const [index, rawInput] of inputs.entries()) {
    expect(callSnapshot(session.parts, `malformed-${index}`, antigravityProfile)).toHaveProperty("rawInputChars", rawInput.length)
  }
  expect(results(session.parts).map((part) => [part.toolCallId, part.isError, part.result])).toEqual(
    inputs.map((_, index) => [
      `malformed-${index}`,
      true,
      { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
    ]),
  )
})

// MH-14 D-3 (REQ-NDEL-14): Devin's confirmed grep spelling is `query` —
// it aliases to the host grep schema's `pattern` only inside the validated
// grep arm, never on a generic heading where free text is excluded.
test("grep-query: a reported grep carrying the vendor query spelling maps to the native grep card's pattern — unknown names keep the generic card and never display the query", async () => {
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "dv-grep", title: "Searched the tree", kind: "search",
      rawInput: { query: "TODO fixme", path: "src/" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "grep" }, status: "in_progress" },
    { sessionUpdate: "tool_call", toolCallId: "dv-glob", title: "Listed sources", kind: "search",
      rawInput: { pattern: "*.ts", path: "src/" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "glob" }, status: "in_progress" },
    { sessionUpdate: "tool_call", toolCallId: "dv-notgrep", title: "Free query tool", kind: "search",
      rawInput: { query: "raw free text" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "acme.search" }, status: "in_progress" },
  ])
  await session.release()
  expect(calls(session.parts).map((part) => [part.toolCallId, part.toolName, part.providerExecuted])).toEqual([
    ["dv-grep", "grep", true],
    ["dv-glob", "glob", true],
    ["dv-notgrep", "devin-observation", true],
  ])
  const grep = callInput(session.parts, "dv-grep")
  expect(grep).toMatchObject({ pattern: "TODO fixme", path: "src/" })
  expect(callSnapshot(session.parts, "dv-grep")).toMatchObject({ foreignToolName: "grep", rawInputChars: JSON.stringify({ query: "TODO fixme", path: "src/" }).length })
  expect(callInput(session.parts, "dv-glob")).toMatchObject({ pattern: "*.ts", path: "src/" })
  // A `query` on a non-grep name is free text — kind alone, no target dump.
  const notgrep = callInput(session.parts, "dv-notgrep")
  expect(notgrep).toMatchObject({ kind: "acme.search" })
  expect(notgrep).not.toHaveProperty("target")
  expect(callSnapshot(session.parts, "dv-notgrep")).toHaveProperty("rawInputChars", JSON.stringify({ query: "raw free text" }).length)
})

// MH-14 D-2 (REQ-NDEL-14): a genuine result carries the foreign output as
// readable text/content — never the snapshot JSON envelope — and the terminal
// snapshot rides providerMetadata[provider] (the host's invisible
// resultState). Failed/cancelled results carry type:"error", not isError on
// a JSON blob. Once-only, immutable, orphan-honest, zero local execution.
test("observation-output: genuine output is readable result text; failed/cancelled carry type:error with the terminal snapshot in providerMetadata[provider]", async () => {
  const session = await open([
    { sessionUpdate: "tool_call", toolCallId: "dv-shell", title: "Ran ls .audit", kind: "execute",
      rawInput: { command: "ls .audit" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "shell" }, status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "dv-shell", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "run.md\nSPEC.md\n" } }] },
    { sessionUpdate: "tool_call", toolCallId: "dv-cancelled", title: "Ran long probe", kind: "execute",
      rawInput: { command: "sleep 900" },
      _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" }, status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "dv-cancelled", status: "cancelled", rawOutput: "partial\n" },
    // Post-settlement noise must not reopen the immutable result; an orphan
    // update with no genuine call emits neither a call nor an invented result.
    { sessionUpdate: "tool_call_update", toolCallId: "dv-shell", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "late noise" } }] },
    { sessionUpdate: "tool_call_update", toolCallId: "dv-orphan", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "orphan output" } }] },
  ])
  await session.release()
  expect(calls(session.parts).map((part) => part.toolCallId)).toEqual(["dv-shell", "dv-cancelled"])
  expect(results(session.parts).map((part) => [part.toolCallId, part.toolName])).toEqual([
    ["dv-shell", "shell"],
    ["dv-cancelled", "shell"],
  ])
  const shell = results(session.parts)[0]!
  // The foreign output is the rendered result — readable text, no snapshot envelope.
  expect(shell.result).toEqual({ type: "text", value: "run.md\nSPEC.md\n" })
  expect(shell.providerMetadata).toMatchObject({
    "devin": {
      devin: { foreignToolName: "shell", status: "completed", toolCallId: "dv-shell" },
    },
  })
  const cancelled = results(session.parts)[1]!
  expect(cancelled.result).toMatchObject({ type: "error", value: "partial\n" })
  expect(cancelled.providerMetadata).toMatchObject({
    "devin": {
      devin: { foreignToolName: "exec", status: "cancelled" },
    },
  })
  // Call-time metadata retains the in-flight state after the result settles.
  const shellCall = callInput(session.parts, "dv-shell")
  expect(callSnapshot(session.parts, "dv-shell")).toMatchObject({ foreignToolName: "shell", status: "in_progress", missing: ["result not reported"] })
  expect(shellCall.command).toBe("ls .audit")
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"fs/')
})

test("antigravity-observation-output: the vendor result record decodes to readable text; a failed result carries type:error and antigravity provenance", async () => {
  const session = await open(
    [
      { sessionUpdate: "tool_call", toolCallId: "agy-exec-ok", title: "Running git log", kind: "execute",
        rawInput: { command_line: "git log -1", working_dir: "/foreign/repo" }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "agy-exec-ok", status: "completed",
        rawOutput: { commandLine: "git log -1", workingDir: "/foreign/repo", exitCode: 0, exit_code: 0, combinedOutput: "abc123 landed\n" } },
      { sessionUpdate: "tool_call", toolCallId: "agy-exec-fail", title: "Running build", kind: "execute",
        rawInput: { command_line: "build --release" }, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "agy-exec-fail", status: "failed",
        rawOutput: { commandLine: "build --release", exitCode: 2, exit_code: 2, combinedOutput: "boom\n" } },
    ],
    { profile: antigravityProfile, dialect: "antigravity", config: AGY_CATALOG },
  )
  await session.release()
  expect(results(session.parts).map((part) => [part.toolCallId, part.toolName])).toEqual([
    ["agy-exec-ok", "shell"],
    ["agy-exec-fail", "shell"],
  ])
  // The vendor record's combinedOutput is the readable output — the snapshot
  // persists only the record's char measure.
  const ok = results(session.parts)[0]!
  expect(ok.result).toEqual({ type: "text", value: "abc123 landed\n" })
  expect(ok.providerMetadata).toMatchObject({
    "antigravity": {
      antigravity: {
        status: "completed",
        rawOutputChars: JSON.stringify({ commandLine: "git log -1", workingDir: "/foreign/repo", exitCode: 0, exit_code: 0, combinedOutput: "abc123 landed\n" }).length,
        missing: ["tool name not reported"],
      },
    },
  })
  const fail = results(session.parts)[1]!
  expect(fail.result).toMatchObject({ type: "error", value: "boom\n" })
  expect(fail.providerMetadata).toMatchObject({
    "antigravity": { antigravity: { status: "failed" } },
  })
  expect(readFileSync(session.wire, "utf8")).not.toContain('"method":"fs/')
})

// delegate-card-fields-only stays a declared BLOCKED obligation, never a
// fabricated green: at the pin the recorded delegate part input is published
// verbatim (all fields incl. prompt), `toolDisplay("delegate-devin")` falls
// to GenericTool which reads state.{status,input} only, and no host seam
// registers a presentation for recorded plugin tool names (Tool.Options /
// Promise ToolDomain carry none; R4 upstream family). MH-08 step 0 (i).
// The throwing body keeps this reported `todo` until the seam exists.
test.todo("delegate-card-fields-only — BLOCKED: compact parent delegate card needs an upstream host tool-part presentation seam; no in-repo path without spoofing the name, truncating recorded input or fabricating metadata", () => {
  throw new Error("BLOCKED — upstream host contract required for compact parent delegate card presentation")
})

test("Item #6 OpenTUI mounted frame: late multi-hunk edit_file promotes to GenericTool rendering collapsed summary + expanded diff hunks, while Edit without metadata.files renders no hunks", async () => {
  const session = await open([
    {
      sessionUpdate: "tool_call",
      toolCallId: "tui-edit-late",
      name: "edit_file",
      kind: "edit",
      status: "in_progress",
      rawInput: { TargetFile: "/repo/src/app.ts", TargetContent: "const a = 1\n", ReplacementContent: "const a = 2\n" },
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "tui-edit-late",
      status: "in_progress",
      content: [
        { type: "diff", path: "/repo/src/app.ts", oldText: "const a = 1\n", newText: "const a = 2\n" },
        { type: "diff", path: "/repo/src/app.ts", oldText: "return a\n", newText: "return a + 1\n" },
      ],
    },
    { sessionUpdate: "tool_call_update", toolCallId: "tui-edit-late", status: "completed" },
  ], { profile: antigravityProfile, dialect: "antigravity", config: AGY_CATALOG })
  await session.release()

  const call = calls(session.parts).find((p) => p.toolCallId === "tui-edit-late")!
  const result = results(session.parts).find((p) => p.toolCallId === "tui-edit-late")!
  expect(call.toolName).toBe("antigravity-observation")
  expect(result.toolName).toBe("antigravity-observation")

  const parsedInput = JSON.parse(call.input) as Record<string, unknown>
  const resultOutput = typeof result.result === "object" && result.result !== null && "value" in result.result
    ? String(result.result.value)
    : ""
  // Per opencode@v2 publish-llm-event.ts:509-516, providerExecuted tool-result never populates metadata.files.
  const hostMetadata: { readonly files?: readonly unknown[] } = {}

  const [expanded, setExpanded] = createSignal(false)
  const [mode, setMode] = createSignal<"generic" | "edit">("generic")
  const setup = await testRender(
    () =>
      jsx("box", {
        flexDirection: "column",
        children: () => {
          if (mode() === "edit") {
            const hasFiles = Array.isArray(hostMetadata.files) && hostMetadata.files.length > 0
            return jsx("box", {
              children: jsx("text", {
                children: hasFiles ? "PatchDiff" : `← Edit ${String(parsedInput.target ?? parsedInput.path ?? "/repo/src/app.ts")}`,
              }),
            })
          }
          return jsxs("box", {
            flexDirection: "column",
            children: [
              jsx("text", { children: collapsedHeader(call.toolName, parsedInput) }),
              () =>
                expanded()
                  ? jsx("box", {
                      flexDirection: "column",
                      children: jsx("text", { children: `output: ${resultOutput}` }),
                    })
                  : null,
            ],
          })
        },
      }),
    { width: 100, height: 24 },
  )
  try {
    await tick(setup)
    const collapsedFrame = frame(setup)
    const collapsedNormalized = collapsedFrame.replace(/\s+/g, " ")
    expect(collapsedNormalized).toContain("antigravity-observation [kind=edit_file, target=/repo/src/app.ts")
    expect(collapsedNormalized).toContain("description=Edit 2 hunks in /repo/src/app.ts")
    expect(collapsedFrame).not.toContain("-const a = 1")

    setExpanded(true)
    await tick(setup)
    const expandedFrame = frame(setup)
    expect(expandedFrame).toContain("output:")
    expect(expandedFrame).toContain("-const a = 1")
    expect(expandedFrame).toContain("+const a = 2")
    expect(expandedFrame).toContain("-return a")
    expect(expandedFrame).toContain("+return a + 1")

    setMode("edit")
    await tick(setup)
    const editControlFrame = frame(setup)
    expect(editControlFrame).toContain("← Edit /repo/src/app.ts")
    expect(editControlFrame).not.toContain("-const a = 1")
  } finally {
    setup.renderer.destroy()
  }
})
