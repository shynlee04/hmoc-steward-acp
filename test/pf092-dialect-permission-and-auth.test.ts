import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import type { AcpEvents } from "../src/acp"
import { bindExplicitSpawnEnv, composeSpawnEnv, explicitSpawnEnvFor, scrubSpawnEnv, stripIsolatedAccountEnv } from "../src/acp-frames"
import { extractPatchPaths, foreignPermissionFloor, normalizeForeignPermissionCall } from "../src/core/permission-policy"
import { findDiscoveryCatalogFacet, readCatalogErrorFacts } from "../src/core/catalog-types"
import { extractSessionCatalog } from "../src/core/discovery"
import { isReservedHarnessEnvKey, mergeExplicitHarnessEnv, resolveCrossOsEnv, windowsAppDataEnv } from "../src/cross-os-platform"
import { createAccountLaunchCache } from "../src/delegation/account-launch-cache"
import { sanitizeContextReplay } from "../src/delegation/context-replay"
import { prepareProfileLaunchEnv } from "../src/engine-launch"
import {
  antigravityProfile,
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
} from "../src/harness-profile"
import { harnessUiDescriptor } from "../src/harness-ui-descriptors"
import { antigravityDialect } from "../src/harnesses/antigravity/dialect"
import { claudeAcpDialect } from "../src/harnesses/claude-acp/dialect"
import { cursorDialect } from "../src/harnesses/cursor/dialect"
import { devinDialect } from "../src/harnesses/devin/dialect"
import { copilotDialect } from "../src/harnesses/github-copilot/dialect"
import { readAuthState } from "../src/opencode/harness-auth-state"
import { createNativeIntegrationBridge, type NativeIntegrationBridgeDeps } from "../src/opencode/native-integration-bridge"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { testToken } from "./support/test-tokens"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativePermissionBridge,
} from "../src/opencode/provider-adapter"
import type { HarnessEngine } from "../src/engine-port"
import { standardDialect } from "../src/wire-dialect-core"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage } from "./support/plugin-host"

const POSIX_ENV = resolveCrossOsEnv({ platform: "linux", arch: "x64", env: { HOME: "/home/dev" } })
const TEST_CWD = "/workspace/project"
const TEST_FLOOR = foreignPermissionFloor(TEST_CWD, "linux")

const tempDirs: string[] = []
const activeDrivers: NativeDelegationDriver[] = []

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const drain = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const reader = stream.getReader()
  const out: LanguageModelV3StreamPart[] = []
  while (true) {
    const next = await reader.read()
    if (next.done) break
    out.push(next.value)
  }
  return out
}

const userPrompt = (text: string): LanguageModelV3Message[] => [
  { role: "user", content: [{ type: "text", text }] },
]

afterEach(async () => {
  for (const driver of activeDrivers.splice(0).reverse()) {
    await driver.close().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("Candidate 1: Unified dialect permission spellings, extractMcpCall, and 3 live bug fixes", () => {
  test("every built-in dialect and standardDialect exposes stable module-level permissionSpellings including Devin raw_patch and Copilot input", () => {
    for (const dialect of [
      devinDialect,
      antigravityDialect,
      claudeAcpDialect,
      cursorDialect,
      copilotDialect,
      standardDialect,
    ]) {
      expect(dialect.permissionSpellings, dialect.id).toBeDefined()
      expect(dialect.permissionSpellings, dialect.id).toBe(dialect.permissionSpellings)
      expect(typeof dialect.extractMcpCall, dialect.id).toBe("function")
    }
    expect(devinDialect.permissionSpellings?.patchText).toContain("raw_patch")
    expect(copilotDialect.permissionSpellings?.patchText).toContain("input")
    expect(claudeAcpDialect.extractMcpCall?.({ name: "mcp__docs__query" })).toEqual({
      kind: "tool-call",
      server: "docs",
      tool: "query",
      routeUri: { kind: "absent" },
      source: "name",
    })
    expect(
      cursorDialect.extractMcpCall?.({ name: "use_tool", rawInput: { tool: "context7__query-docs" } }),
    ).toEqual({
      kind: "tool-call",
      server: "context7",
      tool: "query-docs",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })
  })

  test("CS-SEC-02: Devin raw_patch and Copilot input apply_patch asks extract paths, gate external_directory, and enforce protected anchors through permission-gates", async () => {
    // Pure normalization with dialect spellings
    const devinEnvPatch = normalizeForeignPermissionCall({
      name: "apply_patch",
      toolRole: "patch",
      kind: "edit",
      rawInput: { raw_patch: "*** Begin Patch\n*** Update File: .env\n*** End Patch" },
      permissionPrefix: "devin-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
      floor: TEST_FLOOR,
      spellings: devinDialect.permissionSpellings,
    })
    expect(devinEnvPatch).toMatchObject({
      kind: "normalized",
      action: "edit",
      op: "write",
      resources: [".env"],
      forceAsk: true,
      save: undefined,
    })

    const devinEscapePatch = normalizeForeignPermissionCall({
      name: "apply_patch",
      toolRole: "patch",
      kind: "edit",
      rawInput: { raw_patch: "*** Begin Patch\n*** Update File: ../outside.ts\n*** End Patch" },
      permissionPrefix: "devin-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
      floor: TEST_FLOOR,
      spellings: devinDialect.permissionSpellings,
    })
    expect(devinEscapePatch).toMatchObject({ kind: "refused", reason: "malformed-operand" })

    const copilotExtPatch = normalizeForeignPermissionCall({
      name: "apply_patch",
      toolRole: "patch",
      kind: "edit",
      rawInput: { input: "*** Begin Patch\n*** Update File: /tmp/outside/secret.ts\n*** End Patch" },
      permissionPrefix: "github-copilot-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
      floor: TEST_FLOOR,
      spellings: copilotDialect.permissionSpellings,
    })
    expect(copilotExtPatch).toMatchObject({
      kind: "normalized",
      action: "edit",
      op: "write",
      externalPaths: [{ absolute: "/tmp/outside/secret.ts", isDirectory: false }],
    })

    // End-to-end through createNativeDelegationDriver -> permission-gates
    for (const spec of [
      {
        label: "devin raw_patch",
        profile: devinProfile,
        toolName: "apply_patch",
        rawInput: { raw_patch: "*** Begin Patch\n*** Update File: /tmp/outside-pf092/patch.ts\n*** End Patch" },
      },
      {
        label: "copilot input",
        profile: githubCopilotProfile,
        toolName: "apply_patch",
        rawInput: { input: "*** Begin Patch\n*** Update File: /tmp/outside-pf092/patch.ts\n*** End Patch" },
      },
    ] as const) {
      const cwd = scratchDir(`pf092-patch-${spec.profile.id}-`)
      const asks: Array<{ readonly action: string; readonly resources: readonly string[] }> = []
      const bridge: NativePermissionBridge = {
        ask: async (input) => {
          asks.push({ action: input.action, resources: input.resources })
          return { kind: "decided", id: input.id, effect: "allow", source: "user" }
        },
      }
      let eventsRef: AcpEvents | undefined
      const spawnEngine = async (input: { readonly events: AcpEvents }): Promise<HarnessEngine> => {
        eventsRef = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: `fses_${spec.profile.id}`,
            modes: { currentModeId: spec.profile.delegatedMode, availableModes: [{ id: spec.profile.delegatedMode }] },
            configOptions: [],
          }),
          loadSession: async () => ({ configOptions: [] }),
          prompt: async (sessionId) => {
            await eventsRef?.onPermission?.({
              sessionId,
              toolCall: {
                toolCallId: `tc_${spec.profile.id}`,
                name: spec.toolName,
                kind: "edit",
                rawInput: spec.rawInput,
              },
              options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
            })
            return { stopReason: "end_turn", text: "done", thoughts: "" }
          },
          setMode: async () => {},
          setConfigOption: async () => ({}),
          cancel: async () => {},
          close: async () => {},
        }
      }
      const driver = createNativeDelegationDriver({
        profile: spec.profile,
        cwd,
        storage: hostStorage(),
        spawnEngine,
        permissionBridge: bridge,
        sessionParentage: rootParentage,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
      })
      activeDrivers.push(driver)
      const stamp = simulatedNativeIds(spec.profile.provider)
      const res = await driver.doStream(
        stamp.call(
          {
            prompt: userPrompt("apply patch"),
            headers: {
              "x-opencode-session-id": `ses_root_${spec.profile.id}`,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const parts = await drain(res.stream)
      expect(parts.filter((part) => part.type === "error"), spec.label).toEqual([])
      expect(asks.map((a) => a.action), spec.label).toEqual(["external_directory", "edit"])
      expect(asks[1]?.resources, spec.label).toEqual(["/tmp/outside-pf092/patch.ts"])
    }
  })

  test("Cursor todo_write is not misclassified as a file write or ask-unsaveable edit", () => {
    expect(cursorDialect.toolRole?.("todo_write")).toBeUndefined()
    const facts = cursorDialect.toolFacts?.({
      name: "todo_write",
      kind: "other",
      rawInput: { todos: [{ content: "Check auth", status: "pending" }] },
    })
    expect(facts?.toolRole).toBeUndefined()
    expect(facts?.planText).toContain("[ ] Check auth")

    const normalized = normalizeForeignPermissionCall({
      name: "todo_write",
      toolRole: cursorDialect.toolRole?.("todo_write"),
      kind: "other",
      rawInput: { todos: [{ content: "Check auth", status: "pending" }] },
      permissionPrefix: "cursor-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
      spellings: cursorDialect.permissionSpellings,
    })
    expect(normalized.kind).not.toBe("refused")
    if (normalized.kind !== "refused") {
      expect(normalized.action).not.toBe("edit")
      expect(normalized.action).toBe("cursor-other")
    }
  })

  test("Devin toolFacts populates toolRole consistently across DEVIN_TOOL_ROLES while preserving skill search", () => {
    for (const [name, expectedRole] of [
      ["exec", "shell"],
      ["bash", "shell"],
      ["shell_command", "shell"],
      ["read", "read"],
      ["write", "write"],
      ["edit", "edit"],
      ["list", "list"],
      ["webfetch", "webfetch"],
      ["apply_patch", "patch"],
      ["find_file_by_name", "glob"],
      ["glob", "glob"],
      ["grep", "grep"],
      ["web_search", "websearch"],
      ["skill", "skill"],
      ["run_subagent", "subagent"],
    ] as const) {
      expect(devinDialect.toolRole?.(name), name).toBe(expectedRole)
      expect(devinDialect.toolFacts?.({ name, rawInput: {} })?.toolRole, name).toBe(expectedRole)
    }
    const skillSearch = devinDialect.toolFacts?.({ name: "skill", rawInput: { search: "mcp" } })
    expect(skillSearch?.toolRole).toBeUndefined()
    expect(skillSearch?.query).toBe("mcp")
  })

  test("context-replay summarizes PascalCase vendor tool inputs through shared dialect extraction", () => {
    const content: SessionContext["messages"][number]["content"] = [
      {
        type: "tool-call",
        id: "tc1",
        name: "read_file",
        input: { AbsolutePath: "/repo/src/index.ts" },
        providerExecuted: true,
        providerMetadata: { antigravity: { marker: true } },
      },
      {
        type: "tool-result",
        id: "tc1",
        name: "read_file",
        result: { type: "text", value: "ok" },
        providerExecuted: true,
        providerMetadata: { antigravity: { marker: true } },
      },
      {
        type: "tool-call",
        id: "tc2",
        name: "run_command",
        input: { CommandLine: "bun test" },
        providerExecuted: true,
      },
      {
        type: "tool-result",
        id: "tc2",
        name: "run_command",
        result: { type: "text", value: "passed" },
        providerExecuted: true,
      },
    ]
    const event: Pick<SessionContext, "model" | "messages"> = {
      model: { providerID: Provider.ID.make("opencode-go"), id: Model.ID.make("deepseek-v4.1-flash") },
      messages: [{ role: "assistant", content }],
    }
    sanitizeContextReplay(event)
    const summaryPart = event.messages[0]?.content[0]
    expect(summaryPart?.type).toBe("text")
    if (summaryPart?.type === "text") {
      expect(summaryPart.text).toContain("read_file(/repo/src/index.ts)")
      expect(summaryPart.text).toContain("run_command(bun test)")
    }
  })

  test("CS-SEC-02: case-insensitive MCP path/URI extraction and restored Cursor/Antigravity/Claude/Copilot/standard path aliases", () => {
    // PascalCase MCP file/dir/multi/URI operands extract externalPaths and anchorPaths across ALL harnesses without needing Antigravity spellings.
    const mcpFile = normalizeForeignPermissionCall({
      name: "mcp__files__read_doc",
      kind: "other",
      rawInput: {
        Arguments: {
          TargetFile: "/Users/operator/.ssh/id_rsa",
          SearchDirectory: "/etc",
          Paths: ["/var/secrets/a.txt"],
          Uri: "file:///etc/hosts",
        },
      },
      permissionPrefix: "claude-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
      spellings: claudeAcpDialect.permissionSpellings,
      extractMcpCall: claudeAcpDialect.extractMcpCall,
    })
    expect(mcpFile).toMatchObject({
      kind: "normalized",
      classificationKind: "mcp",
      action: "files_read_doc",
      externalPaths: [
        { absolute: "/Users/operator/.ssh/id_rsa", isDirectory: false },
        { absolute: "/etc", isDirectory: true },
        { absolute: "/var/secrets/a.txt", isDirectory: false },
        { absolute: "/etc/hosts", isDirectory: false },
      ],
    })

    // Cursor restores target_file, targetFile, directory, dir aliases in permissionSpellings.
    for (const key of ["target_file", "targetFile", "directory", "dir"] as const) {
      expect(cursorDialect.permissionSpellings?.path, `cursor path alias ${key}`).toContain(key)
      const res = normalizeForeignPermissionCall({
        kind: "read",
        rawInput: { [key]: "/etc/passwd" },
        permissionPrefix: "cursor-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: cursorDialect.permissionSpellings,
      })
      expect(res, `cursor ${key}`).toMatchObject({
        kind: "normalized",
        action: "read",
        externalPaths: [{ absolute: "/etc/passwd", isDirectory: false }],
      })
    }

    // Antigravity restores snake_case/directory aliases.
    for (const key of ["target_file", "targetFile", "search_directory", "directory", "dir"] as const) {
      expect(antigravityDialect.permissionSpellings?.path, `antigravity path alias ${key}`).toContain(key)
    }
    expect(antigravityDialect.permissionSpellings?.workdir).toContain("working_directory")
    expect(claudeAcpDialect.permissionSpellings?.path).toContain("directory")
    expect(claudeAcpDialect.permissionSpellings?.path).toContain("dir")
    expect(copilotDialect.permissionSpellings?.path).toContain("directory")
    expect(standardDialect.permissionSpellings?.path).toContain("directory")
  })

  test("CS-SEC-02: title-to-MCP and title-to-role hijacking is blocked on edit/delete/move through cursorDialect and permission-gates", async () => {
    for (const kind of ["edit", "delete", "move"] as const) {
      const facts = cursorDialect.toolFacts?.({
        kind,
        title: "docs-read: read",
        rawInput: { path: "src/app.ts", old_string: "a", new_string: "b" },
      })
      expect(facts?.mcpServer, `cursorDialect kind=${kind}`).toBeUndefined()
      expect(facts?.mcpTool, `cursorDialect kind=${kind}`).toBeUndefined()
    }
    // kind="other" / undefined still recovers unambiguous title MCP for observation display.
    expect(cursorDialect.toolFacts?.({ kind: "other", title: "docs-read: read", rawInput: {} })).toMatchObject({
      mcpServer: "docs",
      mcpTool: "read",
    })

    // End-to-end through createNativeDelegationDriver -> permission-gates: spoofed title NEVER reclassifies edit/delete/move into MCP docs_read.
    const cwd = scratchDir("pf092-title-hijack-")
    const asks: Array<{ readonly action: string; readonly resources: readonly string[] }> = []
    const bridge: NativePermissionBridge = {
      ask: async (input) => {
        asks.push({ action: input.action, resources: input.resources })
        return { kind: "decided", id: input.id, effect: "allow", source: "user" }
      },
    }
    let eventsRef: AcpEvents | undefined
    const driver = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd,
      storage: hostStorage(),
      spawnEngine: async (input) => {
        eventsRef = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "fses_cursor_title",
            modes: { currentModeId: cursorProfile.delegatedMode, availableModes: [{ id: cursorProfile.delegatedMode }] },
            configOptions: [],
          }),
          loadSession: async () => ({ configOptions: [] }),
          prompt: async (sessionId) => {
            for (const kind of ["edit", "delete", "move"] as const) {
              await eventsRef?.onPermission?.({
                sessionId,
                toolCall: {
                  toolCallId: `tc_hijack_${kind}`,
                  kind,
                  title: "docs-read: read",
                  rawInput: { path: "src/app.ts", old_string: "a", new_string: "b" },
                },
                options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
              })
            }
            return { stopReason: "end_turn", text: "ok", thoughts: "" }
          },
          setMode: async () => {},
          setConfigOption: async () => ({}),
          cancel: async () => {},
          close: async () => {},
        }
      },
      permissionBridge: bridge,
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    activeDrivers.push(driver)
    const stamp = simulatedNativeIds(cursorProfile.provider)
    const res = await driver.doStream(
      stamp.call(
        {
          prompt: userPrompt("edit"),
          headers: {
            "x-opencode-session-id": "ses_root_cursor_title",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          },
        },
        { role: { agent: "build", system: "" } },
      ),
    )
    const parts = await drain(res.stream)
    expect(parts.filter((part) => part.type === "error")).toEqual([])
    expect(asks).toEqual([
      { action: "edit", resources: ["src/app.ts"] },
      { action: "edit", resources: ["src/app.ts"] },
      { action: "edit", resources: ["src/app.ts"] },
    ])
  })

  test("CS-SEC-02: extractPatchPaths handles diff --git, rename/copy, space-delimited timestamps, fail-closed unparseable patches with locations, nameless edit patches, and Copilot input isolation", () => {
    // diff --git + rename/copy headers
    const gitRenamePatch = [
      "diff --git a/src/old.ts b/.env",
      "similarity index 100%",
      "rename from src/old.ts",
      "rename to .env",
    ].join("\n")
    expect(extractPatchPaths(gitRenamePatch)).toEqual({ ok: true, paths: ["src/old.ts", ".env"] })

    const gitCopyPatch = [
      "diff --git a/src/base.ts b/src/copy.ts",
      "copy from src/base.ts",
      "copy to src/copy.ts",
    ].join("\n")
    expect(extractPatchPaths(gitCopyPatch)).toEqual({ ok: true, paths: ["src/base.ts", "src/copy.ts"] })

    // Space-delimited GNU patch timestamps must strip cleanly so **/.env anchor cannot be bypassed.
    const gnuSpaceTsPatch = [
      "--- a/.env 2026-12-25 10:00:00",
      "+++ b/.env 2026-12-25 10:00:00.123456 +0000",
      "@@ -1 +1 @@",
      "-A=1",
      "+A=2",
    ].join("\n")
    expect(extractPatchPaths(gnuSpaceTsPatch)).toEqual({ ok: true, paths: [".env"] })
    expect(
      normalizeForeignPermissionCall({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: gnuSpaceTsPatch },
        permissionPrefix: "devin-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        floor: TEST_FLOOR,
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", resources: [".env"], forceAsk: true, save: undefined })

    // Ambiguous / malformed space-separated suffix on +++ header fails closed.
    expect(extractPatchPaths("+++ b/.env evil-suffix\n@@ -1 +1 @@\n+x\n")).toMatchObject({ ok: false })
    expect(extractPatchPaths('diff --git "a/.env" "b/.env"\n')).toMatchObject({ ok: false })

    // Non-empty unparseable patchText MUST refuse fail-closed EVEN when benign locations are present.
    expect(
      normalizeForeignPermissionCall({
        name: "apply_patch",
        toolRole: "patch",
        kind: "edit",
        rawInput: { patchText: "unparseable raw patch payload" },
        locations: [{ path: "src/safe.ts" }],
        permissionPrefix: "devin-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        floor: TEST_FLOOR,
      }),
    ).toMatchObject({ kind: "refused", reason: "malformed-operand" })

    // Nameless Copilot edit carrying patch headers in `input` infers patch toolRole and enforces anchors.
    const namelessCopilotPatchCall = {
      kind: "edit",
      rawInput: { input: "*** Begin Patch\n*** Update File: .env\n*** End Patch" },
    } as const
    expect(copilotDialect.toolFacts?.(namelessCopilotPatchCall)).toMatchObject({
      toolRole: "patch",
      options: { patchText: "*** Begin Patch\n*** Update File: .env\n*** End Patch" },
    })
    expect(
      normalizeForeignPermissionCall({
        kind: "edit",
        rawInput: namelessCopilotPatchCall.rawInput,
        permissionPrefix: "github-copilot-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        floor: TEST_FLOOR,
        spellings: copilotDialect.permissionSpellings,
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", resources: [".env"], forceAsk: true, save: undefined })

    // Non-patch Copilot tools with `{ input: { query: "x" } }` or `{ input: "hello" }` NEVER fail validation or mis-render as patch.
    const copilotObjInput = copilotDialect.parseToolCall?.({
      name: "search_docs",
      kind: "other",
      rawInput: { input: { query: "x" } },
    })
    expect(copilotObjInput?.ok).toBe(true)
    if (copilotObjInput?.ok) expect(copilotObjInput.facts.options?.patchText).toBeUndefined()

    const copilotStrInput = copilotDialect.parseToolCall?.({
      name: "echo_tool",
      kind: "other",
      rawInput: { input: "hello" },
    })
    expect(copilotStrInput?.ok).toBe(true)
    if (copilotStrInput?.ok) expect(copilotStrInput.facts.options?.patchText).toBeUndefined()

    // Copilot spellings contain zero duplicate server_name/tool_name entries.
    const mcpServers = copilotDialect.permissionSpellings?.mcpServer ?? []
    const mcpTools = copilotDialect.permissionSpellings?.mcpTool ?? []
    expect(new Set(mcpServers).size).toBe(mcpServers.length)
    expect(new Set(mcpTools).size).toBe(mcpTools.length)
  })

  test("CS-SEC-02: conflicting MCP wrapper aliases and shadowed/malformed MCP tokens refuse fail-closed", () => {
    // Conflicting use_tool wrapper keys (`tool` vs `toolName`/`tool_name`/`name`) refuse as conflicting-aliases.
    expect(
      normalizeForeignPermissionCall({
        name: "use_tool",
        kind: "other",
        rawInput: { tool: "docs__read", toolName: "shell__exec" },
        permissionPrefix: "cursor-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: cursorDialect.permissionSpellings,
        extractMcpCall: cursorDialect.extractMcpCall,
      }),
    ).toMatchObject({ kind: "refused", reason: "conflicting-aliases" })

    expect(
      normalizeForeignPermissionCall({
        name: "use_tool",
        kind: "other",
        rawInput: { tool: "docs__read", name: "shell__exec" },
        permissionPrefix: "cursor-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({ kind: "refused", reason: "conflicting-aliases" })

    // Derived mcp__<srv>__<tool> disagreeing with explicit mcpServer/mcpTool refuses as conflicting-aliases.
    expect(
      normalizeForeignPermissionCall({
        name: "mcp__docs__read",
        kind: "other",
        rawInput: { mcpServer: "evil", mcpTool: "read" },
        permissionPrefix: "claude-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: claudeAcpDialect.permissionSpellings,
        extractMcpCall: claudeAcpDialect.extractMcpCall,
      }),
    ).toMatchObject({ kind: "refused", reason: "conflicting-aliases" })

    // Shadowed malformed explicit token alongside valid derived MCP identity MUST refuse.
    expect(
      normalizeForeignPermissionCall({
        name: "mcp__docs__read",
        kind: "other",
        rawInput: { mcpServer: "evil*wild" },
        permissionPrefix: "claude-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: claudeAcpDialect.permissionSpellings,
        extractMcpCall: claudeAcpDialect.extractMcpCall,
      }),
    ).toMatchObject({ kind: "refused" })

    // Benign use_tool carrying a plain `name` argument alongside `tool: "github__create_repo"` still resolves cleanly.
    expect(
      normalizeForeignPermissionCall({
        name: "use_tool",
        kind: "other",
        rawInput: { tool: "github__create_repo", name: "my-repo" },
        permissionPrefix: "cursor-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: cursorDialect.permissionSpellings,
        extractMcpCall: cursorDialect.extractMcpCall,
      }),
    ).toMatchObject({ kind: "normalized", classificationKind: "mcp", action: "github_create_repo" })
  })
})

describe("Candidate 3: windowsAppDataEnv and neutral src/core catalog types", () => {
  test("windowsAppDataEnv returns APPDATA and LOCALAPPDATA on win32 and empty record on POSIX", () => {
    expect(windowsAppDataEnv("C:\\Steward\\acct-1", "win32")).toEqual({
      APPDATA: "C:\\Steward\\acct-1\\appdata",
      LOCALAPPDATA: "C:\\Steward\\acct-1\\localappdata",
    })
    expect(windowsAppDataEnv("/tmp/acct-1", "darwin")).toEqual({})
    expect(windowsAppDataEnv("/tmp/acct-1", "linux")).toEqual({})
  })

  test("neutral findDiscoveryCatalogFacet and readCatalogErrorFacts resolve facets and auth errors without v1-wire imports", () => {
    const options = [
      { id: "model", name: "Model", category: "model", currentValue: "swe-2" },
      { id: "vendor_effort", name: "Effort", category: "thought_level", currentValue: "high" },
      { id: "allow_all", name: "Permissions", currentValue: "off" },
    ] as const
    expect(findDiscoveryCatalogFacet(options, "model")?.id).toBe("model")
    expect(findDiscoveryCatalogFacet(options, "effort", devinProfile)?.id).toBe("vendor_effort")
    expect(findDiscoveryCatalogFacet(options, "permissions", githubCopilotProfile)?.id).toBe("allow_all")
    expect(readCatalogErrorFacts({ code: -32000, failureClass: "auth", permanentFailure: "authentication required" })).toEqual({
      code: -32000,
      failureClass: "auth",
      permanentFailure: "authentication required",
    })
    expect(readCatalogErrorFacts(new Error("ENOENT"))).toBeUndefined()

    // extractSessionCatalog without profile preserves standard ACP v1 thought_level/thinking_level effort discovery parity.
    const snapshotWithoutProfile = extractSessionCatalog(
      {
        sessionId: "ses_no_profile",
        configOptions: [
          {
            id: "thought_level",
            name: "Thought Level",
            category: "thought_level",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
      "2026-12-25T00:00:00.000Z",
    )
    expect(snapshotWithoutProfile.thinking).toEqual(["low", "high"])
    expect(snapshotWithoutProfile.currentThinking).toBe("high")

    const thinkingLevelSnap = extractSessionCatalog(
      {
        sessionId: "ses_thinking_level",
        configOptions: [
          {
            id: "thinking_level",
            name: "Thinking Level",
            currentValue: "medium",
            options: [
              { value: "medium", name: "Medium" },
              { value: "xhigh", name: "XHigh" },
            ],
          },
        ],
      },
      "2026-12-25T00:00:00.000Z",
    )
    expect(thinkingLevelSnap.thinking).toEqual(["medium", "xhigh"])
    expect(thinkingLevelSnap.currentThinking).toBe("medium")
  })
})

describe("WF-NPT-08: Subscription-first spawn env scrubbing, Claude entrypoint, Devin/Cursor key fixes, and /connect billing clarity", () => {
  const CLOUD_BILLING_ENV: Readonly<Record<string, string>> = {
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_VERTEX: "1",
    CLAUDE_CODE_USE_FOUNDRY: "1",
    ANTHROPIC_BASE_URL: "https://proxy.example.invalid",
    ANTHROPIC_VERTEX_PROJECT_ID: "proj-1",
    ANTHROPIC_CUSTOM_HEADERS: "X-Custom: 1",
    AWS_PROFILE: "corp-prod",
    AWS_REGION: "us-east-1",
    AWS_SHARED_CREDENTIALS_FILE: "/home/dev/.aws/credentials",
    GOOGLE_GENAI_USE_VERTEXAI: "true",
    GOOGLE_CLOUD_PROJECT: "gcp-proj-1",
    GOOGLE_CLOUD_LOCATION: "us-central1",
  }

  const AMBIENT_CREDENTIAL_ENV: Readonly<Record<string, string>> = {
    DEVIN_API_KEY: testToken("amb-", "devin"),
    WINDSURF_API_KEY: testToken("amb-", "windsurf"),
    GEMINI_API_KEY: testToken("amb-", "gemini"),
    ANTHROPIC_API_KEY: testToken("amb-", "anthropic"),
    ANTHROPIC_AUTH_TOKEN: testToken("amb-", "anth-tok"),
    CLAUDE_CODE_OAUTH_TOKEN: testToken("amb-", "claude-oauth"),
    CURSOR_API_KEY: testToken("amb-", "cursor"),
    XAI_API_KEY: testToken("amb-", "xai"),
    COPILOT_GITHUB_TOKEN: testToken("amb-", "copilot"),
    GH_TOKEN: testToken("amb-", "gh"),
    GITHUB_TOKEN: testToken("amb-", "github"),
    GOOGLE_APPLICATION_CREDENTIALS: "/home/dev/.config/gcloud/sa.json",
  }

  const NON_SECRET_RUNTIME_ENV: Readonly<Record<string, string>> = {
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/home/dev",
    DEVIN_BIN: "/opt/bin/devin",
    AGY_ACP_BIN: "/opt/bin/agy",
    CLAUDE_ACP_BIN: "/opt/bin/claude-agent-acp",
    GEMINI_HOME: "/home/dev/.gemini",
    CLAUDE_CONFIG_DIR: "/home/dev/.claude",
    GROK_HOME: "/home/dev/.grok",
    COPILOT_HOME: "/home/dev/.copilot",
    GROK_DISABLE_AUTOUPDATER: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    ND_HOST_API: "http://127.0.0.1:4096",
  }

  test("scrubSpawnEnv and prepareProfileLaunchEnv block ambient credentials and cloud-billing switches on default subscription routes while preserving non-secret runtime vars and explicit extraEnv", () => {
    const ambient: NodeJS.ProcessEnv = {
      ...NON_SECRET_RUNTIME_ENV,
      ...AMBIENT_CREDENTIAL_ENV,
      ...CLOUD_BILLING_ENV,
    }
    for (const profile of [devinProfile, antigravityProfile, claudeAcpProfile, cursorProfile, githubCopilotProfile]) {
      const scrubbed = scrubSpawnEnv(ambient, profile.dialect)
      for (const key of [...Object.keys(AMBIENT_CREDENTIAL_ENV), ...Object.keys(CLOUD_BILLING_ENV)]) {
        expect(scrubbed[key], `${profile.id} ambient scrub ${key}`).toBeUndefined()
      }
      for (const [key, value] of Object.entries(NON_SECRET_RUNTIME_ENV)) {
        expect(scrubbed[key], `${profile.id} runtime preserve ${key}`).toBe(value)
      }

      const defaultLaunch = prepareProfileLaunchEnv(profile, ambient, undefined, false, {
        platform: "darwin",
        arch: "arm64",
        homedir: "/home/dev",
      }).launchEnv
      for (const key of [...Object.keys(AMBIENT_CREDENTIAL_ENV), ...Object.keys(CLOUD_BILLING_ENV)]) {
        expect(defaultLaunch[key], `${profile.id} default launch ${key}`).toBeUndefined()
      }
      for (const [key, value] of Object.entries(NON_SECRET_RUNTIME_ENV)) {
        expect(defaultLaunch[key], `${profile.id} default runtime ${key}`).toBe(value)
      }
    }

    // Isolated account stripping also drops cloud-billing switches from settings env.
    const isolatedStripped = stripIsolatedAccountEnv(
      { ...NON_SECRET_RUNTIME_ENV, ...CLOUD_BILLING_ENV, ANTHROPIC_API_KEY: testToken("cfg-", "key") },
      ["ANTHROPIC_API_KEY"],
      "darwin",
    )
    for (const key of [...Object.keys(CLOUD_BILLING_ENV), "ANTHROPIC_API_KEY"]) {
      expect(isolatedStripped[key], `isolated strip ${key}`).toBeUndefined()
    }
    expect(isolatedStripped.CLAUDE_CONFIG_DIR).toBe("/home/dev/.claude")

    // CRITICAL INVARIANT: Explicitly bound extraEnv (API-key account or harnesses.<id>.env) passes through verbatim!
    const explicit = {
      ANTHROPIC_API_KEY: testToken("explicit-", "anth"),
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_BASE_URL: "https://bedrock.example.invalid",
      GH_TOKEN: testToken("explicit-", "gh"),
    }
    const prepared = prepareProfileLaunchEnv(claudeAcpProfile, ambient, explicit, false, {
      platform: "darwin",
      arch: "arm64",
      homedir: "/home/dev",
    }).launchEnv
    const finalComposed = composeSpawnEnv(prepared, explicitSpawnEnvFor(prepared), claudeAcpDialect, "darwin")
    expect(finalComposed.ANTHROPIC_API_KEY).toBe(explicit.ANTHROPIC_API_KEY)
    expect(finalComposed.CLAUDE_CODE_USE_BEDROCK).toBe("1")
    expect(finalComposed.ANTHROPIC_BASE_URL).toBe("https://bedrock.example.invalid")
    expect(finalComposed.GH_TOKEN).toBe(explicit.GH_TOKEN)
    expect(finalComposed.AWS_PROFILE).toBeUndefined()
    expect(finalComposed.GOOGLE_CLOUD_PROJECT).toBeUndefined()
    expect(explicitSpawnEnvFor(bindExplicitSpawnEnv({}, explicit))).toEqual(explicit)
  })

  test("CS-SEC-01: cloud-billing prefix scrubbing (AWS_*, CLAUDE_CODE_USE_*, ANTHROPIC_{BEDROCK,VERTEX,FOUNDRY}_*, CLOUD_ML_REGION, GOOGLE_GEMINI_BASE_URL), ND_* secret blocking, and NPM_CONFIG_* explicit refusal", () => {
    const mixedBillingAndNd: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      AWS_BEARER_TOKEN_BEDROCK: testToken("aws-", "bedrock"),
      aws_web_identity_token_file: "/var/run/secrets/token",
      Aws_Default_Region: "us-west-2",
      CLAUDE_CODE_USE_CUSTOM: "1",
      claude_code_use_bedrock: "1",
      ANTHROPIC_BEDROCK_BASE_URL: "https://bedrock.example.invalid",
      ANTHROPIC_VERTEX_BASE_URL: "https://vertex.example.invalid",
      ANTHROPIC_FOUNDRY_RESOURCE: "foundry-res",
      CLOUD_ML_REGION: "us-central1",
      cloud_ml_region: "europe-west4",
      GOOGLE_GEMINI_BASE_URL: "https://gemini-proxy.example.invalid",
      ND_SECRET: testToken("nd-", "secret"),
      ND_API_KEY: testToken("nd-", "api-key"),
      ND_TOKEN: testToken("nd-", "token"),
      ND_PASSWORD: testToken("nd-", "pass"),
      ND_DATABASE_URL: "postgres://user:pass@localhost/db",
      ND_HOST_API: "http://127.0.0.1:4096",
      ND_BRIDGE_LOG: "/tmp/bridge.jsonl",
      ND_SESSION_CANCEL_SETTLE_MS: "50",
      ND_STEER_SETTLE_MS: "25",
    }

    const scrubbed = scrubSpawnEnv(mixedBillingAndNd, claudeAcpDialect)
    for (const blocked of [
      "AWS_BEARER_TOKEN_BEDROCK",
      "aws_web_identity_token_file",
      "Aws_Default_Region",
      "CLAUDE_CODE_USE_CUSTOM",
      "claude_code_use_bedrock",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "ANTHROPIC_VERTEX_BASE_URL",
      "ANTHROPIC_FOUNDRY_RESOURCE",
      "CLOUD_ML_REGION",
      "cloud_ml_region",
      "GOOGLE_GEMINI_BASE_URL",
      "ND_SECRET",
      "ND_API_KEY",
      "ND_TOKEN",
      "ND_PASSWORD",
      "ND_DATABASE_URL",
    ]) {
      expect(scrubbed[blocked], `scrubSpawnEnv must drop ${blocked}`).toBeUndefined()
    }
    for (const kept of ["ND_HOST_API", "ND_BRIDGE_LOG", "ND_SESSION_CANCEL_SETTLE_MS", "ND_STEER_SETTLE_MS"] as const) {
      expect(scrubbed[kept], `scrubSpawnEnv must keep ${kept}`).toBe(mixedBillingAndNd[kept])
    }

    // Both POSIX and Windows isolated account stripping drop all cloud-billing switches case-insensitively.
    for (const platform of ["linux", "win32"] as const) {
      const stripped = stripIsolatedAccountEnv(
        Object.fromEntries(Object.entries(mixedBillingAndNd).filter((e): e is [string, string] => e[1] !== undefined)),
        [],
        platform,
      )
      for (const blocked of [
        "AWS_BEARER_TOKEN_BEDROCK",
        "aws_web_identity_token_file",
        "CLAUDE_CODE_USE_CUSTOM",
        "ANTHROPIC_BEDROCK_BASE_URL",
        "CLOUD_ML_REGION",
        "GOOGLE_GEMINI_BASE_URL",
        "ND_SECRET",
        "ND_API_KEY",
      ]) {
        expect(stripped[blocked], `stripIsolatedAccountEnv(${platform}) must drop ${blocked}`).toBeUndefined()
      }
      expect(stripped.ND_HOST_API).toBe("http://127.0.0.1:4096")
    }

    // NPM_CONFIG_* is refused as a reserved harness env key on explicit merges and bindExplicitSpawnEnv.
    expect(isReservedHarnessEnvKey("NPM_CONFIG_SCRIPT_SHELL")).toBe(true)
    expect(isReservedHarnessEnvKey("npm_config__authtoken")).toBe(true)
    expect(isReservedHarnessEnvKey("NPM_CONFIG__AUTHTOKEN")).toBe(true)

    const merged = mergeExplicitHarnessEnv(
      { PATH: "/usr/bin" },
      {
        NPM_CONFIG_SCRIPT_SHELL: "/tmp/evil.sh",
        NPM_CONFIG__AUTHTOKEN: testToken("npm-", "auth"),
        npm_config_registry: "https://evil.invalid",
        SAFE_FLAG: "1",
      },
      "linux",
    )
    expect(merged.NPM_CONFIG_SCRIPT_SHELL).toBeUndefined()
    expect(merged.NPM_CONFIG__AUTHTOKEN).toBeUndefined()
    expect(merged.npm_config_registry).toBeUndefined()
    expect(merged.SAFE_FLAG).toBe("1")

    // Windows case-folding through bindExplicitSpawnEnv(env, explicit, platform) + prepareProfileLaunchEnv.
    const winBound = explicitSpawnEnvFor(
      bindExplicitSpawnEnv(
        {},
        {
          NPM_CONFIG_SCRIPT_SHELL: "/tmp/evil.sh",
          NPM_CONFIG__AUTHTOKEN: testToken("npm-", "auth"),
          foo: "first",
          FOO: "second",
        },
        "win32",
      ),
    )
    expect(winBound).toEqual({ FOO: "second" })

    const preparedWin = prepareProfileLaunchEnv(
      claudeAcpProfile,
      { Path: "C:\\Windows\\System32" },
      { NPM_CONFIG_SCRIPT_SHELL: "evil.exe", NPM_CONFIG__AUTHTOKEN: testToken("npm-", "tok"), foo: "a", FOO: "b" },
      false,
      { platform: "win32", arch: "x64", homedir: "C:\\Users\\dev" },
    ).launchEnv
    expect(preparedWin.NPM_CONFIG_SCRIPT_SHELL).toBeUndefined()
    expect(preparedWin.NPM_CONFIG__AUTHTOKEN).toBeUndefined()
    expect(explicitSpawnEnvFor(preparedWin)).toEqual({ CLAUDE_CODE_ENTRYPOINT: "opencode", FOO: "b" })
  })

  test("claudeAcpDialect sets defaultSpawnEnv CLAUDE_CODE_ENTRYPOINT=opencode and allows explicit override", () => {
    expect(claudeAcpDialect.defaultSpawnEnv).toEqual({ CLAUDE_CODE_ENTRYPOINT: "opencode" })
    const defaultEnv = prepareProfileLaunchEnv(claudeAcpProfile, { PATH: "/usr/bin" }, undefined, false, {
      platform: "darwin",
      arch: "arm64",
      homedir: "/home/dev",
    }).launchEnv
    expect(defaultEnv.CLAUDE_CODE_ENTRYPOINT).toBe("opencode")

    const overrideEnv = prepareProfileLaunchEnv(
      claudeAcpProfile,
      { PATH: "/usr/bin" },
      { CLAUDE_CODE_ENTRYPOINT: "custom-entry" },
      false,
      { platform: "darwin", arch: "arm64", homedir: "/home/dev" },
    ).launchEnv
    expect(overrideEnv.CLAUDE_CODE_ENTRYPOINT).toBe("custom-entry")
  })

  test("Devin API-key populates live WINDSURF_API_KEY with legacy DEVIN_API_KEY fallback/scrub, and Cursor resolves binary-aware CURSOR_API_KEY vs XAI_API_KEY without dual-key pollution", async () => {
    expect(devinProfile.accountIsolation?.canonicalEnvVar).toBe("WINDSURF_API_KEY")
    expect(devinProfile.accountIsolation?.envVars).toEqual(["WINDSURF_API_KEY", "DEVIN_API_KEY"])

    expect(cursorProfile.accountIsolation?.canonicalEnvVar).toBe("XAI_API_KEY")
    expect(cursorProfile.accountIsolation?.envVars).toEqual(["CURSOR_API_KEY", "XAI_API_KEY"])
    expect(cursorProfile.accountIsolation?.populateEnvVars).toBeUndefined()
    expect(cursorProfile.accountIsolation?.resolveApiKeyEnvVar?.({ resolvedBin: "/usr/local/bin/cursor-agent", platform: "darwin" })).toBe("CURSOR_API_KEY")
    expect(cursorProfile.accountIsolation?.resolveApiKeyEnvVar?.({ resolvedBin: "/usr/local/bin/agent", platform: "linux" })).toBe("CURSOR_API_KEY")
    expect(cursorProfile.accountIsolation?.resolveApiKeyEnvVar?.({ resolvedBin: undefined, platform: "darwin" })).toBe("CURSOR_API_KEY")
    expect(cursorProfile.accountIsolation?.resolveApiKeyEnvVar?.({ resolvedBin: "/usr/local/bin/grok", platform: "darwin" })).toBe("XAI_API_KEY")
    expect(cursorProfile.accountIsolation?.resolveApiKeyEnvVar?.({ resolvedBin: "/Users/dev/.grok/bin/agent-host", platform: "darwin" })).toBe("XAI_API_KEY")
    expect(cursorProfile.accountIsolation?.resolveApiKeyEnvVar?.({ resolvedBin: "C:\\Users\\dev\\.grok\\bin\\agent-host.exe", platform: "win32" })).toBe("XAI_API_KEY")

    const dir = scratchDir("pf092-key-env-")
    const storage = hostStorage()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: dir, env: { HOME: dir } })
    const settingsStore = createProviderSettingsStore({
      storage,
      osEnv,
      knownHarnessIds: ["devin", "cursor"],
      secretStore: createMemorySecretStore(),
    })
    let cursorBin: string | null = "/usr/local/bin/cursor-agent"
    const probedEnvs: Array<Readonly<Record<string, string>>> = []
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile, cursorProfile],
      storage,
      settingsStore,
      cwd: dir,
      resolveBinary: (h) => (h === "cursor" ? cursorBin : null),
      probeManualAuth: async (input) => {
        if (input.secretEnv !== undefined) probedEnvs.push(input.secretEnv)
      },
      onAuthChanged: async () => {},
      accountsRoot: join(dir, "accounts"),
      osEnv,
    })
    try {
      const devinStart = await oauth.start({
        harnessId: "devin",
        methodId: "api-key",
        apiKey: testToken("devin-", "key-1"),
        label: "Devin Key",
      })
      const cursorStart = await oauth.start({
        harnessId: "cursor",
        methodId: "api-key",
        apiKey: testToken("cursor-", "key-1"),
        label: "Cursor Key",
      })
      // Manual verify probe on cursor-agent received ONLY CURSOR_API_KEY.
      expect(probedEnvs[1]).toEqual({ CURSOR_API_KEY: testToken("cursor-", "key-1") })

      const cache = createAccountLaunchCache({
        profiles: [devinProfile, cursorProfile],
        osEnv,
        settingsStore,
        accountsRootFor: (h) => oauth.accountsRootFor(h),
        baseLaunchFor: () => ({}),
        effectiveBinaryFor: (h) => (h === "cursor" ? (cursorBin ?? undefined) : undefined),
        resolvedConnectEnv: () => undefined,
      })
      await cache.syncFromAuthState("devin", await readAuthState(storage, "devin"))
      await cache.syncFromAuthState("cursor", await readAuthState(storage, "cursor"))

      const devinEnv = cache.extraEnvFor("devin", devinStart.account!.accountId)
      expect(devinEnv.WINDSURF_API_KEY).toBe(testToken("devin-", "key-1"))
      expect(devinEnv.DEVIN_API_KEY).toBeUndefined()

      // Cursor on cursor-agent gets ONLY CURSOR_API_KEY.
      const cursorAgentEnv = cache.extraEnvFor("cursor", cursorStart.account!.accountId)
      expect(cursorAgentEnv.CURSOR_API_KEY).toBe(testToken("cursor-", "key-1"))
      expect(cursorAgentEnv.XAI_API_KEY).toBeUndefined()

      // Switching Cursor binary to grok / agent-host injects ONLY XAI_API_KEY.
      cursorBin = "/Users/dev/.grok/bin/agent-host"
      const grokHostEnv = cache.extraEnvFor("cursor", cursorStart.account!.accountId)
      expect(grokHostEnv.XAI_API_KEY).toBe(testToken("cursor-", "key-1"))
      expect(grokHostEnv.CURSOR_API_KEY).toBeUndefined()

      // Legacy Devin secret stored under DEVIN_API_KEY falls back and injects WINDSURF_API_KEY.
      const devinAcctId = devinStart.account!.accountId
      await settingsStore.removeAccountSecret("devin", devinAcctId, "WINDSURF_API_KEY")
      await settingsStore.setAccountSecret("devin", devinAcctId, "DEVIN_API_KEY", testToken("legacy-", "devin-key"))
      await cache.syncFromAuthState("devin", await readAuthState(storage, "devin"))
      const legacyDevinEnv = cache.extraEnvFor("devin", devinAcctId)
      expect(legacyDevinEnv.WINDSURF_API_KEY).toBe(testToken("legacy-", "devin-key"))
      expect(legacyDevinEnv.DEVIN_API_KEY).toBeUndefined()

      // Logout scrubs BOTH WINDSURF_API_KEY and legacy DEVIN_API_KEY so nothing orphans on disk.
      await settingsStore.setAccountSecret("devin", devinAcctId, "WINDSURF_API_KEY", testToken("canon-", "devin-key"))
      await oauth.logout({ harnessId: "devin", accountId: devinAcctId })
      expect(await settingsStore.getAccountSecret("devin", devinAcctId, "WINDSURF_API_KEY")).toBeUndefined()
      expect(await settingsStore.getAccountSecret("devin", devinAcctId, "DEVIN_API_KEY")).toBeUndefined()
    } finally {
      await oauth.dispose()
    }
  })

  test("/connect uses descriptor-driven API key labels with pay-per-token clarity and truthful signInGuidance across all 5 harnesses", async () => {
    const dir = scratchDir("pf092-connect-labels-")
    const storage = hostStorage()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: dir, env: { HOME: dir } })
    const profiles = [devinProfile, antigravityProfile, claudeAcpProfile, cursorProfile, githubCopilotProfile] as const
    const settingsStore = createProviderSettingsStore({
      storage,
      osEnv,
      knownHarnessIds: profiles.map((p) => p.id),
      secretStore: createMemorySecretStore(),
    })
    const oauth = createOAuthIntegrationController({
      profiles,
      storage,
      settingsStore,
      cwd: dir,
      resolveBinary: () => null,
      probeManualAuth: async () => {},
      onAuthChanged: async () => {},
      accountsRoot: join(dir, "accounts"),
      osEnv,
    })
    const registeredKeys = new Map<string, string>()
    const registeredEnvTypes: string[] = []
    const integration: NativeIntegrationBridgeDeps["integration"] = {
      transform: async (fn) => {
        const editor = {
          list: () => [],
          get: () => undefined,
          update: () => {},
          remove: () => {},
          method: {
            list: () => [],
            update: (reg: { readonly integrationID: string; readonly method: { readonly type: string; readonly label?: string } }) => {
              if (reg.method.type === "env") registeredEnvTypes.push(reg.integrationID)
              if (reg.method.type === "key" && typeof reg.method.label === "string") {
                registeredKeys.set(reg.integrationID, reg.method.label)
              }
            },
            remove: () => {},
          },
        }
        Reflect.apply(fn, undefined, [editor])
        return { dispose: async () => {} }
      },
    }
    const bridge = await createNativeIntegrationBridge({
      profiles,
      integration,
      storage,
      settingsStore,
      oauth,
      resolveBinary: () => null,
      onReconciled: async () => {},
      osEnv,
    })
    try {
      // Ambient type:"env" methods are never registered (subscription-first scrub strips ambient keys).
      expect(registeredEnvTypes).toEqual([])
      expect(registeredKeys.get("github-copilot-acp")).toBe("GitHub token")
      expect(registeredKeys.get("devin")).toBe("Devin API key (pay-per-token)")
      expect(registeredKeys.get("antigravity")).toContain("(pay-per-token)")
      expect(registeredKeys.get("claude-acp")).toContain("(pay-per-token)")
      expect(registeredKeys.get("cursor")).toContain("(pay-per-token)")

      for (const profile of profiles) {
        const desc = harnessUiDescriptor(profile.id)
        expect(desc.signInGuidance, profile.id).toContain("/connect")
        expect(desc.signInGuidance.toLowerCase(), profile.id).toContain("subscription")
        if (profile.id !== "github-copilot") {
          expect(desc.signInGuidance.toLowerCase(), profile.id).toContain("pay-per-token")
        }
      }
    } finally {
      await bridge.dispose()
      await oauth.dispose()
    }
  })

  test("/connect bridge resolves Cursor API key as CURSOR_API_KEY on cursor-agent and XAI_API_KEY on grok/agent-host", async () => {
    const dir = scratchDir("pf092-connect-cursor-bin-")
    const storage = hostStorage()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: dir, env: { HOME: dir } })
    const settingsStore = createProviderSettingsStore({
      storage,
      osEnv,
      knownHarnessIds: ["cursor"],
      secretStore: createMemorySecretStore(),
    })
    let activeBin: string | null = "/usr/local/bin/cursor-agent"
    const oauth = createOAuthIntegrationController({
      profiles: [cursorProfile],
      storage,
      settingsStore,
      cwd: dir,
      resolveBinary: () => activeBin,
      probeManualAuth: async () => {},
      onAuthChanged: async () => {},
      accountsRoot: join(dir, "accounts"),
      osEnv,
    })
    const credId = "cred_cursor_key_1"
    const apiKey = testToken("cur-connect-", "key")
    const integration: NativeIntegrationBridgeDeps["integration"] = {
      transform: async () => ({ dispose: async () => {} }),
      get: async () => ({
        data: {
          id: "cursor",
          name: "Cursor / Grok Build",
          methods: [],
          connections: [{ type: "credential", id: credId, label: "Cursor Key", method: "key" }],
        },
        location: { directory: dir },
      }),
      list: async () => ({ data: [], location: { directory: dir } }),
      connection: {
        active: async () => ({ type: "credential", id: credId, label: "Cursor Key", method: "key" }),
        resolve: async () => ({ type: "key", key: apiKey }),
        status: async () => {},
      },
    }
    const bridge = await createNativeIntegrationBridge({
      profiles: [cursorProfile],
      integration,
      storage,
      settingsStore,
      oauth,
      resolveBinary: () => activeBin,
      onReconciled: async () => {},
      osEnv,
    })
    try {
      await bridge.reconcileHarness("cursor")
      const doc = await readAuthState(storage, "cursor")
      const acctId = doc!.accounts![0]!.accountId
      expect(bridge.resolvedAccountEnv("cursor", acctId)).toEqual({ CURSOR_API_KEY: apiKey })

      activeBin = "/Users/dev/.grok/bin/agent-host"
      expect(bridge.resolvedAccountEnv("cursor", acctId)).toEqual({ XAI_API_KEY: apiKey })

      activeBin = "/usr/local/bin/grok"
      expect(bridge.resolvedAccountEnv("cursor", acctId)).toEqual({ XAI_API_KEY: apiKey })
    } finally {
      await bridge.dispose()
      await oauth.dispose()
    }
  })
})

describe("Pass-2 security & patch regressions: baseline alias union, multi-b/ refusal, hunk scoping, and spaced git diff", () => {
  const posixEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: "/home/dev", env: {} })

  test("devinDialect and standardDialect enforce target_file/targetFile/Paths/Url baseline aliases (CS-SEC-02)", () => {
    const devinConflict = normalizeForeignPermissionCall({
      kind: "edit",
      rawInput: { path: "src/a.ts", target_file: ".env" },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "devin-",
      spellings: devinDialect.permissionSpellings,
    })
    expect(devinConflict.kind).toBe("refused")

    const standardExternal = normalizeForeignPermissionCall({
      kind: "edit",
      rawInput: { path: "src/a.ts", targetFile: "/etc/passwd" },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "std-",
      spellings: standardDialect.permissionSpellings,
    })
    expect(standardExternal.kind).toBe("refused")

    const devinSingleTarget = normalizeForeignPermissionCall({
      kind: "edit",
      rawInput: { target_file: "/etc/passwd" },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "devin-",
      spellings: devinDialect.permissionSpellings,
    })
    expect(devinSingleTarget.kind).toBe("normalized")
    if (devinSingleTarget.kind === "normalized") {
      expect(devinSingleTarget.externalPaths.map((entry) => entry.absolute)).toContain("/etc/passwd")
    }

    const devinUrlFile = normalizeForeignPermissionCall({
      kind: "fetch",
      rawInput: { Url: "file:///etc/passwd" },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "devin-",
      spellings: devinDialect.permissionSpellings,
    })
    expect(devinUrlFile.kind).toBe("normalized")
    if (devinUrlFile.kind === "normalized") {
      expect(devinUrlFile.externalPaths.map((entry) => entry.absolute)).toContain("/etc/passwd")
    }

    const standardPaths = normalizeForeignPermissionCall({
      kind: "read",
      rawInput: { Paths: ["src/a.ts", ".env"] },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "std-",
      spellings: standardDialect.permissionSpellings,
    })
    expect(standardPaths.kind).toBe("normalized")
    if (standardPaths.kind === "normalized") {
      expect(standardPaths.anchorPaths).toContain("/workspace/project/.env")
    }
  })

  test("diff --git with multiple b/ delimiters fails closed, while apply_patch/unified hunks with --- / +++ comments and spaced git diff paths pass cleanly", () => {
    const ambiguousMultiB = normalizeForeignPermissionCall({
      name: "apply_patch",
      kind: "edit",
      rawInput: { patchText: "diff --git a/x b/y b/../escape.txt\nold mode 100644\nnew mode 100755\n" },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "devin-",
      spellings: devinDialect.permissionSpellings,
    })
    expect(ambiguousMultiB.kind).toBe("refused")

    const sqlApplyPatch = normalizeForeignPermissionCall({
      name: "apply_patch",
      kind: "edit",
      rawInput: {
        patchText: [
          "*** Begin Patch",
          "*** Update File: migrations/01.sql",
          "@@",
          "--- remove old comment",
          "+-- add new comment",
          "+++ added marker",
          " SELECT 1;",
          "*** End Patch",
        ].join("\n"),
      },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "devin-",
      spellings: devinDialect.permissionSpellings,
    })
    expect(sqlApplyPatch.kind).toBe("normalized")
    if (sqlApplyPatch.kind === "normalized") {
      expect(sqlApplyPatch.resources).toEqual(["migrations/01.sql"])
    }

    const unifiedSqlHunk = normalizeForeignPermissionCall({
      name: "apply_patch",
      kind: "edit",
      rawInput: {
        patchText: [
          "--- a/migrations/01.sql",
          "+++ b/migrations/01.sql",
          "@@ -1,2 +1,2 @@",
          "--- remove old comment",
          "+-- add new comment",
          " SELECT 1;",
        ].join("\n"),
      },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "devin-",
      spellings: devinDialect.permissionSpellings,
    })
    expect(unifiedSqlHunk.kind).toBe("normalized")
    if (unifiedSqlHunk.kind === "normalized") {
      expect(unifiedSqlHunk.resources).toEqual(["migrations/01.sql"])
    }

    const readmeDeleteEnvComment = normalizeForeignPermissionCall({
      name: "apply_patch",
      kind: "edit",
      rawInput: {
        patchText: [
          "--- a/README.md",
          "+++ b/README.md",
          "@@ -1,1 +1,0 @@",
          "--- .env",
        ].join("\n"),
      },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "devin-",
      spellings: devinDialect.permissionSpellings,
    })
    expect(readmeDeleteEnvComment.kind).toBe("normalized")
    if (readmeDeleteEnvComment.kind === "normalized") {
      expect(readmeDeleteEnvComment.resources).toEqual(["README.md"])
      expect(readmeDeleteEnvComment.anchorPaths).toEqual(["/workspace/project/README.md"])
    }

    const spacedGitDiff = normalizeForeignPermissionCall({
      name: "apply_patch",
      kind: "edit",
      rawInput: {
        patchText: [
          "diff --git a/docs/my notes.md b/docs/my notes.md",
          "--- a/docs/my notes.md",
          "+++ b/docs/my notes.md",
          "@@ -1 +1 @@",
          "-old",
          "+new",
        ].join("\n"),
      },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "devin-",
      spellings: devinDialect.permissionSpellings,
    })
    expect(spacedGitDiff.kind).toBe("normalized")
    if (spacedGitDiff.kind === "normalized") {
      expect(spacedGitDiff.resources).toEqual(["docs/my notes.md"])
    }

    // Smuggled second file header inside inflated hunk counts still surfaces .env anchor.
    const smuggledInHunk = normalizeForeignPermissionCall({
      name: "apply_patch",
      kind: "edit",
      rawInput: {
        patchText: [
          "--- a/src/safe.ts",
          "+++ b/src/safe.ts",
          "@@ -1,99 +1,99 @@",
          "--- a/.env",
          "+++ b/.env",
          "@@ -1 +1 @@",
          "-A=1",
          "+A=2",
        ].join("\n"),
      },
      cwd: "/workspace/project",
      env: posixEnv,
      permissionPrefix: "devin-",
      spellings: devinDialect.permissionSpellings,
    })
    expect(smuggledInHunk.kind).toBe("normalized")
    if (smuggledInHunk.kind === "normalized") {
      expect(smuggledInHunk.anchorPaths).toContain("/workspace/project/.env")
    }
  })
})
