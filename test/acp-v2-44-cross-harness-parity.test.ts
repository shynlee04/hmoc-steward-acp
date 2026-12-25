import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { AcpError } from "../src/acp"
import { readArtifactIdentity, realPathOf, resolveCrossOsEnv, type CrossOsEnv } from "../src/cross-os-platform"
import {
  foreignEffectVerdict,
  normalizeForeignPermissionCall,
  type NativePermissionRule,
} from "../src/core/permission-policy"
import { prepareProfileEngine } from "../src/engine-launch"
import type { HarnessProfile } from "../src/harness-profile"
import { qualificationVerifierFor } from "../src/harnesses/registry"
import { buildSyntheticTrustedQualification } from "./support/acp-v2-70-peers"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile } from "../src/harness-profile"
import type { AcpBinaryProvenance } from "../src/launch-resolution"
import { nativeToolInput } from "../src/opencode/native-observation-format"
import {
  antigravityDialect,
  claudeAcpDialect,
  copilotDialect,
  cursorDialect,
  devinDialect,
} from "../src/wire-dialect"
import { DEVIN_WIRE } from "./support/dialect-fixtures"

const POSIX_ENV: CrossOsEnv = {
  ...resolveCrossOsEnv(),
  platform: "darwin",
  arch: "arm64",
  homedir: "/Users/operator",
}
const TEST_CWD = "/workspace/project"

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const makeBin = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "acp-v2-44-"))
  tempDirs.push(dir)
  const path = join(dir, name)
  writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  chmodSync(path, 0o755)
  return realPathOf(path)
}
const provenanceFor = (path: string, extra: Partial<AcpBinaryProvenance> = {}): AcpBinaryProvenance => ({
  path,
  version: null,
  source: "options",
  identity: readArtifactIdentity(path),
  ...extra,
})

describe("ACP-V2-44: -32000 quota/capacity never degrade to auth on any dialect", () => {
  test("antigravity -32000 quota and capacity classify explicitly, never auth", () => {
    const quota = new AcpError(-32000, "You have exhausted your quota on this model.", undefined, "session/prompt", antigravityDialect)
    expect(quota.failureClass).toBe("quota")
    expect(quota.permanentFailure).toBeUndefined()

    const capacity = new AcpError(-32000, "MODEL_CAPACITY_EXHAUSTED: no serving capacity", undefined, "session/prompt", antigravityDialect)
    expect(capacity.failureClass).toBe("unknown")
    expect(capacity.failureClass).not.toBe("auth")
    expect(capacity.failureClass).not.toBe("quota")
    expect(capacity.terminal).toBe(true)
    expect(capacity.permanentFailure).toBeUndefined()
  })

  test("antigravity capacity carrier on tool output stays carrier-bound (ACP-V2-06)", () => {
    const facts = antigravityDialect.toolFacts?.({ name: "run_command", rawOutput: "MODEL_CAPACITY_EXHAUSTED" })
    expect(facts?.failureClass).toBe("capacity")
    const rpc = new AcpError(-32603, "MODEL_CAPACITY_EXHAUSTED", undefined, "session/prompt", antigravityDialect)
    expect(rpc.failureClass).toBe("unknown")
    expect(rpc.terminal).toBe(false)
  })

  test("cursor quota with a grok.com billing URL classifies quota; bare grok.com never matches auth", () => {
    const quota = new AcpError(
      -32000,
      "Your usage quota has been exceeded. Manage billing at https://grok.com/billing",
      undefined,
      "session/prompt",
      cursorDialect,
    )
    expect(quota.failureClass).toBe("quota")

    expect(cursorDialect.refineError?.({ code: -32000, message: "See https://grok.com/help for details" })?.failureClass).toBeUndefined()
    expect(cursorDialect.refineError?.({ code: -32000, message: "Auth required: grok.com" })?.failureClass).toBe("auth")
  })

  test("copilot subscription limit text classifies quota before auth", () => {
    const premium = new AcpError(-32000, "Copilot subscription premium request limit reached", undefined, "session/prompt", copilotDialect)
    expect(premium.failureClass).toBe("quota")

    const subscription = new AcpError(-32000, "Your copilot subscription limit has been reached", undefined, "session/prompt", copilotDialect)
    expect(subscription.failureClass).toBe("quota")
  })

  test("claude rate-limit text classifies quota before auth", () => {
    const err = new AcpError(-32000, "unauthorized: rate_limit_error, usage limit reached", undefined, "session/prompt", claudeAcpDialect)
    expect(err.failureClass).toBe("quota")
    expect(err.permanentFailure).toBeUndefined()
  })

  test("devin message-only quota/auth classify without structured error.data; structured kinds still win", () => {
    const quota = new AcpError(-32000, "You have exhausted your daily quota", undefined, "session/prompt", devinDialect)
    expect(quota.failureClass).toBe("quota")
    expect(quota.permanentFailure).toBeUndefined()

    const auth = new AcpError(-32000, "not logged in: authentication required", undefined, "session/prompt", devinDialect)
    expect(auth.failureClass).toBe("auth")
    expect(auth.permanentFailure).toBe("authentication required")

    const refusal = new AcpError(-32602, "refused by the foreign side", { [DEVIN_WIRE.meta.errorKind]: "ServerRefusal" }, "session/prompt", devinDialect)
    expect(refusal.failureClass).toBe("refusal")

    const structuredQuota = new AcpError(
      -32602,
      "refused",
      { [DEVIN_WIRE.meta.errorKind]: "QuotaExhausted", [DEVIN_WIRE.meta.lockHolderPid]: 4242, [DEVIN_WIRE.meta.retryable]: true },
      "session/prompt",
      devinDialect,
    )
    expect(structuredQuota.failureClass).toBe("quota")
    expect(structuredQuota.lockHolderPid).toBe(4242)
    expect(structuredQuota.retryable).toBe(true)
  })
})

describe("ACP-V2-44: skill/file toolRole and search_web permission normalization", () => {
  test("skill toolRole normalizes to action skill and honors deny rules across harnesses", () => {
    const cases = [
      { dialect: claudeAcpDialect, name: "Skill", rawInput: { skill: "tdd" }, expected: "tdd" },
      { dialect: devinDialect, name: "skill", rawInput: { name: "tdd" }, expected: "tdd" },
      { dialect: cursorDialect, name: "skill", rawInput: { name: "browser" }, expected: "browser" },
      { dialect: antigravityDialect, name: "skill", rawInput: { name: "wayfinder" }, expected: "wayfinder" },
      { dialect: copilotDialect, name: "skill", rawInput: { skill: "diagnosing-bugs" }, expected: "diagnosing-bugs" },
    ] as const
    for (const row of cases) {
      const expected = row.expected
      const normalized = normalizeForeignPermissionCall({
        name: row.name,
        toolRole: row.dialect.toolRole?.(row.name),
        kind: "other",
        rawInput: row.rawInput,
        permissionPrefix: "x-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      })
      expect(normalized, row.dialect.id).toMatchObject({ kind: "normalized", action: "skill", resources: [expected] })
      if (normalized.kind !== "normalized") throw new Error(`${row.dialect.id} skill did not normalize`)
      const resource = normalized.resources[0] ?? ""
      const denyRules: readonly NativePermissionRule[] = [
        { action: normalized.action, resource, effect: "deny", provenance: "role-or-operator" },
      ]
      const askRules: readonly NativePermissionRule[] = [
        { action: normalized.action, resource, effect: "ask", provenance: "role-or-operator" },
      ]
      expect(foreignEffectVerdict(denyRules, normalized.action, resource).kind, row.dialect.id).toBe("deny")
      expect(foreignEffectVerdict(askRules, normalized.action, resource).kind, row.dialect.id).toBe("ask")
      expect(foreignEffectVerdict(denyRules, normalized.action, "other-skill").kind, row.dialect.id).not.toBe("deny")
    }

    const missing = normalizeForeignPermissionCall({
      name: "skill",
      toolRole: "skill",
      kind: "other",
      rawInput: {},
      permissionPrefix: "x-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
    })
    expect(missing).toMatchObject({ kind: "ask-unsaveable", action: "skill" })
  })

  test("skill asks carrying MCP, path, url, or native-kind operands refuse instead of shadowing, even name-only", () => {
    const refused = { kind: "refused", reason: "native-kind-shadowing" } as const
    expect(normalizeForeignPermissionCall({
      name: "skill", kind: "other", rawInput: { skill: "tdd", mcpServer: "srv" },
      permissionPrefix: "x-", cwd: TEST_CWD, env: POSIX_ENV,
    })).toMatchObject(refused)
    expect(normalizeForeignPermissionCall({
      name: "skill", toolRole: "skill", kind: "other", rawInput: { name: "tdd", path: "src/a.ts" },
      permissionPrefix: "x-", cwd: TEST_CWD, env: POSIX_ENV,
    })).toMatchObject(refused)
    expect(normalizeForeignPermissionCall({
      name: "Skill", kind: "other", rawInput: { skill: "tdd", url: "https://example.test/x" },
      permissionPrefix: "x-", cwd: TEST_CWD, env: POSIX_ENV,
    })).toMatchObject(refused)
    expect(normalizeForeignPermissionCall({
      name: "skill", kind: "execute", rawInput: { name: "tdd", command: "ls" },
      permissionPrefix: "x-", cwd: TEST_CWD, env: POSIX_ENV,
    })).toMatchObject(refused)
    expect(normalizeForeignPermissionCall({
      name: "skill", kind: "other", rawInput: { skill: "tdd", uri: "mcp://srv/x" },
      permissionPrefix: "x-", cwd: TEST_CWD, env: POSIX_ENV,
    })).toMatchObject(refused)
    expect(normalizeForeignPermissionCall({
      name: "skill", kind: "other", rawInput: { skill: "tdd" }, mcpServerHint: "srv",
      permissionPrefix: "x-", cwd: TEST_CWD, env: POSIX_ENV,
    })).toMatchObject(refused)

    // The Devin skill-search variant carries a `command:"search"` discriminator, not a shell operand.
    expect(normalizeForeignPermissionCall({
      name: "skill", toolRole: "skill", kind: "other", rawInput: { command: "search", search: "mcp" },
      permissionPrefix: "x-", cwd: TEST_CWD, env: POSIX_ENV,
    })).toMatchObject({ kind: "normalized", action: "skill", resources: ["mcp"] })
  })

  test("skill facts align across alias spellings and render as skill cards; search_web URL operand renders webfetch", () => {
    const cases = [
      { dialect: claudeAcpDialect, name: "Skill", rawInput: { skill: "tdd" }, expected: "tdd" },
      { dialect: devinDialect, name: "skill", rawInput: { name: "tdd" }, expected: "tdd" },
      { dialect: cursorDialect, name: "skill", rawInput: { name: "browser" }, expected: "browser" },
      { dialect: antigravityDialect, name: "skill", rawInput: { name: "wayfinder" }, expected: "wayfinder" },
      { dialect: copilotDialect, name: "skill", rawInput: { skill: "diagnosing-bugs" }, expected: "diagnosing-bugs" },
    ] as const
    for (const row of cases) {
      const facts = row.dialect.toolFacts?.({ name: row.name, rawInput: row.rawInput })
      expect(facts?.toolRole, row.dialect.id).toBe("skill")
      expect(facts?.options?.skill ?? facts?.options?.id, row.dialect.id).toBe(row.expected)
      const rendered = nativeToolInput(row.name, {}, facts ?? {}, `${row.dialect.id}-observation`, false, row.dialect)
      expect(rendered, row.dialect.id).toMatchObject({ name: "skill", input: { id: row.expected } })
    }

    const queryFacts = antigravityDialect.toolFacts?.({ name: "search_web", rawInput: { Query: "docs" } })
    expect(nativeToolInput("search_web", {}, queryFacts ?? {}, "antigravity-observation", false, antigravityDialect))
      .toEqual({ name: "websearch", input: { query: "docs" } })
    const urlFacts = antigravityDialect.toolFacts?.({ name: "search_web", rawInput: { Url: "https://example.test/docs" } })
    expect(nativeToolInput("search_web", {}, urlFacts ?? {}, "antigravity-observation", false, antigravityDialect))
      .toEqual({ name: "webfetch", input: { url: "https://example.test/docs", format: "markdown" } })
  })

  test("antigravity search_web maps to websearch and normalizes to websearch, not grep", () => {
    expect(antigravityDialect.toolFacts?.({ name: "search_web", rawInput: { Query: "docs" } })?.toolRole).toBe("websearch")
    const normalized = normalizeForeignPermissionCall({
      name: "search_web",
      toolRole: antigravityDialect.toolRole?.("search_web"),
      kind: "search",
      rawInput: { Query: "docs" },
      permissionPrefix: "antigravity-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
      spellings: antigravityDialect.permissionSpellings,
    })
    expect(normalized).toMatchObject({ kind: "normalized", action: "websearch", resources: ["docs"] })
  })

  test("file toolRoles read/edit/write normalize even when kind is omitted or other", () => {
    expect(
      normalizeForeignPermissionCall({
        toolRole: "read",
        kind: "other",
        rawInput: { path: "src/a.ts" },
        permissionPrefix: "devin-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({ kind: "normalized", action: "read", op: "read", resources: ["src/a.ts"] })

    expect(
      normalizeForeignPermissionCall({
        toolRole: "edit",
        rawInput: { path: "src/a.ts" },
        permissionPrefix: "devin-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", resources: ["src/a.ts"] })

    expect(
      normalizeForeignPermissionCall({
        toolRole: "write",
        kind: "other",
        rawInput: { path: "src/b.ts" },
        permissionPrefix: "devin-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", resources: ["src/b.ts"] })
  })
})

describe("ACP-V2-44: MCP resource wrapper parity and parser dedup behavior", () => {
  test("ReadMcpResource, ListMcpResources, and mcp_read_resource resolve as MCP wrappers", () => {
    for (const row of [
      { name: "ReadMcpResource", rawInput: { server: "docs", uri: "mcp://docs/readme" } },
      { name: "ListMcpResources", rawInput: { server: "docs" } },
      { name: "mcp_read_resource", rawInput: { server: "docs", resource_uri: "mcp://docs/readme" } },
    ] as const) {
      const normalized = normalizeForeignPermissionCall({
        name: row.name,
        kind: "other",
        rawInput: row.rawInput,
        permissionPrefix: "claude-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      })
      expect(normalized, row.name).toMatchObject({ kind: "normalized", classificationKind: "mcp", mcpServer: "docs" })
    }
  })

  test("claude mcp__ and cursor use_tool name parsers keep dialect-level behavior after dedup", () => {
    const claudeFacts = claudeAcpDialect.toolFacts?.({ name: "mcp__docs__query" })
    expect(claudeFacts?.mcpServer).toBe("docs")
    expect(claudeFacts?.mcpTool).toBe("query")

    const cursorFacts = cursorDialect.toolFacts?.({
      name: "use_tool",
      kind: "other",
      rawInput: { tool: "context7__query-docs" },
    })
    expect(cursorFacts?.mcpServer).toBe("context7")
    expect(cursorFacts?.mcpTool).toBe("query-docs")
  })
})

const makePackageBin = (opts: {
  readonly pkgName?: string
  readonly binName?: string
  readonly version?: string
  readonly fileRel?: string
  readonly binRel?: string
} = {}): string => {
  const dir = mkdtempSync(join(tmpdir(), "acp-v2-44-pkg-"))
  tempDirs.push(dir)
  const pkgName = opts.pkgName ?? "@synthetic/fs-acp"
  const binName = opts.binName ?? "synthetic-fs-acp"
  const root = join(dir, "node_modules", ...pkgName.split("/"))
  const fileRel = opts.fileRel ?? "dist/index.js"
  const binPath = join(root, fileRel)
  mkdirSync(dirname(binPath), { recursive: true })
  writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  chmodSync(binPath, 0o755)
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: pkgName,
    version: opts.version ?? "0.118.1",
    bin: { [binName]: opts.binRel ?? fileRel },
  }))
  return realPathOf(binPath)
}

describe("ACP-V2-44 & ADR-23C V1: production claude-acp withdraws client-fs while synthetic trusted bundle enforces QualificationReceipt proof", () => {
  test("production claude-acp carries zero receipts regardless of package/manifest/managed provenance; synthetic trusted bundle requires exact matching executableSha256 and version", () => {
    expect(claudeAcpProfile.clientFsTakeover).toBeUndefined()
    expect(qualificationVerifierFor(claudeAcpProfile.id)?.receiptCount).toBe(0)
    const handlers = {
      onReadTextFile: async () => ({ content: "ok" }),
      onWriteTextFile: async () => ({}),
    }
    const claudeGenuine = makePackageBin({
      pkgName: "@agentclientprotocol/claude-agent-acp",
      binName: "claude-agent-acp",
    })
    expect(
      prepareProfileEngine(claudeAcpProfile, claudeGenuine)({
        cwd: dirname(claudeGenuine),
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: qualificationVerifierFor(claudeAcpProfile.id),
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: false, writeTextFile: false })

    const genuine = makePackageBin()
    const cwd = dirname(genuine)
    const synthProfile: HarnessProfile = {
      ...claudeAcpProfile,
      id: "synthetic-fs",
      provider: "synthetic-fs",
      launch: {
        ...claudeAcpProfile.launch,
        acpVersion: "0.118.1",
        acpPackage: "@synthetic/fs-acp",
        defaultCommand: "synthetic-fs-acp",
        argv: (bin) => [bin],
      },
    }
    const trusted = buildSyntheticTrustedQualification({
      harnessId: synthProfile.id,
      dialectId: synthProfile.dialect.id,
      version: "0.118.1",
      executableSha256: readArtifactIdentity(genuine).sha256,
      resolvedBin: genuine,
      argv: [genuine],
      cwd,
      effectiveMode: "default",
      rules: [],
      actions: [["read", "deny"], ["edit", "deny"]],
    })
    expect(
      prepareProfileEngine(synthProfile, genuine)({
        cwd,
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: trusted.verifier,
        qualificationRoute: trusted.routeContext,
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: true, writeTextFile: true })

    // Spoofed/other executable, old version, wrong binary bytes, or missing verifier all fail closed
    const otherBin = makeBin("synthetic-fs-acp")
    expect(
      prepareProfileEngine(synthProfile, otherBin)({
        cwd,
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: trusted.verifier,
        qualificationRoute: trusted.routeContext,
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: false, writeTextFile: false })

    const oldManifest = makePackageBin({ version: "0.1.0" })
    expect(
      prepareProfileEngine(synthProfile, oldManifest)({
        cwd,
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: trusted.verifier,
        qualificationRoute: { ...trusted.routeContext, versionOverride: undefined },
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: false, writeTextFile: false })

    // Static profile.clientFsTakeover metadata without a trusted receipt confers zero coverage
    const staticOnlyProfile: HarnessProfile = {
      ...synthProfile,
      clientFsTakeover: { readTextFile: true, writeTextFile: true, evidence: "untrusted static claim" },
    }
    expect(
      prepareProfileEngine(staticOnlyProfile, genuine)({
        cwd,
        events: handlers,
        hostPermissionAssertAvailable: true,
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: false, writeTextFile: false })
  })
})

describe("ACP-V2-44: profile and dialect structural hygiene", () => {
  test("cursor fallback flag is declared on the dialect and antigravity profile carries permission modes", async () => {
    expect(cursorDialect.neverPromptedLoad32602Fallback).toBe(true)
    expect(antigravityProfile.delegatedModes).toEqual(["default"])
    expect(antigravityProfile.planModes).toEqual(["plan"])
    expect(antigravityProfile.askingModes).toEqual(["default"])

    const config = await import("../src/core/harness-permission-config")
    expect(typeof config.permissionModesFor).toBe("function")
    expect(antigravityProfile.permissionMetadata).toBeDefined()
    expect(config.permissionModesFor(antigravityProfile.permissionMetadata!)).toEqual({
      permissionMetadata: antigravityProfile.permissionMetadata!,
      delegatedMode: "default",
      delegatedModes: ["default"],
      planMode: "plan",
      planModes: ["plan"],
      askingMode: "default",
      askingModes: ["default"],
    })
  })
})
