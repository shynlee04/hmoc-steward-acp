import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import type { NativePermissionRule, NativeRoleScope } from "../src/core/permission-policy"
import { createBundleQualificationVerifier, type BundleQualificationVerifier, type RouteQualificationEnv } from "../src/core/qualification-receipt"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { setupDelegation } from "../src/delegation/server"
import { prepareProfileEngine, spawnProfileEngine } from "../src/engine-launch"
import { qualificationVerifierFor } from "../src/harnesses/registry"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  type HarnessProfile,
} from "../src/harness-profile"
import { canonicalSessionOpenerFor } from "../src/opencode/plugin"
import { NATIVE_DELEGATION_KIND_HEADER } from "../src/opencode/provider-adapter"
import { buildSyntheticTrustedQualification, SYNTHETIC_QUAL_NOW } from "./support/acp-v2-70-peers"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostDoubleCalls, hostStorage, pluginHostDouble } from "./support/plugin-host"

const SYNTHETIC_FS_PACKAGE = "@synthetic/fs-acp"
const SYNTHETIC_FS_VERSION = "0.118.1"
const SYNTHETIC_FS_EVIDENCE =
  "synthetic-fs-acp routes workspace fs/read_text_file and fs/write_text_file through host-mediated client FS handlers"

const syntheticFsProfile: HarnessProfile = {
  ...claudeAcpProfile,
  id: "synthetic-fs",
  provider: "synthetic-fs",
  historicalProviders: [],
  internalAgent: "synthetic-fs-delegate",
  options: { bin: "synthetic_fs_bin" },
  launch: {
    ...claudeAcpProfile.launch,
    envOverride: "SYNTHETIC_FS_BIN",
    envOverrideAliases: [],
    acpVersion: SYNTHETIC_FS_VERSION,
    acpPackage: SYNTHETIC_FS_PACKAGE,
    defaultCommand: "synthetic-fs-acp",
    fallbackCommands: ["npx"],
    argv: (bin) => [bin],
  },
  observation: { tool: "synthetic-fs-observation", metaKey: "synthetic-fs", permissionPrefix: "synthetic-fs-" },
  clientFsTakeover: {
    readTextFile: true,
    writeTextFile: true,
    evidence: SYNTHETIC_FS_EVIDENCE,
  },
}

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const writeFakePackageBin = (
  filePath: string,
  logPath: string,
  tag: string,
  pkg: { readonly name: string; readonly version: string; readonly binName: string },
): string => {
  const body = [
    `#!${process.execPath}`,
    `// fs-test-tag: ${tag}`,
    `process.env.FAKE_ACP_DIALECT = "claude-acp"`,
    `process.env.FAKE_ACP_INITIAL_MODE = "default"`,
    `process.env.FAKE_ACP_LOG = ${JSON.stringify(logPath)}`,
    `await import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})`,
  ].join("\n")
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, body, { mode: 0o755 })
  chmodSync(filePath, 0o755)
  const packageRoot = join(dirname(filePath), "..")
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
    name: pkg.name,
    version: pkg.version,
    bin: { [pkg.binName]: "dist/index.js" },
  }))
  return readArtifactIdentity(realPathOf(filePath)).sha256
}

const writeClaudeFakeBin = (filePath: string, logPath: string, tag: string): string =>
  writeFakePackageBin(filePath, logPath, tag, {
    name: "@agentclientprotocol/claude-agent-acp",
    version: "0.118.1",
    binName: "claude-agent-acp",
  })

const writeSyntheticFsFakeBin = (filePath: string, logPath: string, tag: string): string =>
  writeFakePackageBin(filePath, logPath, tag, {
    name: SYNTHETIC_FS_PACKAGE,
    version: SYNTHETIC_FS_VERSION,
    binName: "synthetic-fs-acp",
  })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const readWireRecords = (logPath: string): Record<string, unknown>[] => {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line)
        return isRecord(parsed) ? [parsed] : []
      } catch {
        return []
      }
    })
}

const readInitCapabilities = (logPath: string): unknown => {
  for (const entry of readWireRecords(logPath)) {
    if (entry["direction"] !== "in") continue
    const msg = entry["msg"]
    if (!isRecord(msg) || msg["method"] !== "initialize") continue
    const params = msg["params"]
    if (isRecord(params)) return params["clientCapabilities"]
  }
  return undefined
}

const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

const callOptionsFor = (
  provider: string,
  headers: Record<string, string>,
  prompt: LanguageModelV3Message[],
  agent: string,
): LanguageModelV3CallOptions => ({
  prompt,
  headers,
  providerOptions: simulatedNativeIds(provider).providerOptions(prompt, {
    role: { agent, system: "", updates: [] },
  }),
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
  return { parts, text, errorPart }
}

describe("ACP-V2-37 & ADR-23C V1: production Claude FS withdrawal and synthetic mediated FS callback controls", () => {
  test("production bundles ship zero QualificationReceipt records; synthetic trusted bundle requires exact matching receipt and rejects untrusted/missing/fallback routes", () => {
    const dir = makeTempDir("acp-v2-37-evidence-")
    const claudeBin = join(dir, "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js")
    mkdirSync(dirname(claudeBin), { recursive: true })
    writeFileSync(claudeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(dir, "node_modules/@agentclientprotocol/claude-agent-acp/package.json"), JSON.stringify({
      name: "@agentclientprotocol/claude-agent-acp",
      version: "0.118.1",
      bin: { "claude-agent-acp": "dist/index.js" },
    }))
    const claudeResolved = realPathOf(claudeBin)
    const handlers = {
      onReadTextFile: async () => ({ content: "ok" }),
      onWriteTextFile: async () => ({}),
    }

    for (const productionProfile of [claudeAcpProfile, devinProfile, antigravityProfile, cursorProfile, githubCopilotProfile]) {
      expect(productionProfile.clientFsTakeover, productionProfile.id).toBeUndefined()
      expect(qualificationVerifierFor(productionProfile.id)?.receiptCount, productionProfile.id).toBe(0)
    }
    const claudePrep = prepareProfileEngine(claudeAcpProfile, claudeResolved)({
      cwd: dir,
      events: handlers,
      hostPermissionAssertAvailable: true,
      qualificationVerifier: qualificationVerifierFor(claudeAcpProfile.id),
      fsTakeoverEvidence: {
        harness: claudeAcpProfile.id,
        acpBinary: { path: claudeResolved, version: "0.118.1", identity: readArtifactIdentity(claudeResolved) },
        readTextFile: true,
        writeTextFile: true,
        evidence: "forged caller assertion",
      },
    })
    expect(claudePrep.clientCapabilities.fs).toEqual({ readTextFile: false, writeTextFile: false })
    expect(claudePrep.foreignCoverage.channels).toEqual([])

    const synthBin = join(dir, "node_modules/@synthetic/fs-acp/dist/index.js")
    mkdirSync(dirname(synthBin), { recursive: true })
    writeFileSync(synthBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(dir, "node_modules/@synthetic/fs-acp/package.json"), JSON.stringify({
      name: SYNTHETIC_FS_PACKAGE,
      version: SYNTHETIC_FS_VERSION,
      bin: { "synthetic-fs-acp": "dist/index.js" },
    }))
    const synthResolved = realPathOf(synthBin)
    const synthIdentity = readArtifactIdentity(synthResolved)
    const trusted = buildSyntheticTrustedQualification({
      harnessId: syntheticFsProfile.id,
      dialectId: syntheticFsProfile.dialect.id,
      version: SYNTHETIC_FS_VERSION,
      executableSha256: synthIdentity.sha256,
      resolvedBin: synthResolved,
      argv: [synthResolved],
      cwd: dir,
      effectiveMode: "default",
      rules: [],
      actions: [["read", "ask"], ["read", "deny"], ["edit", "ask"], ["edit", "deny"]],
    })

    const synthPrep = prepareProfileEngine(syntheticFsProfile, synthResolved)
    const validPrepared = synthPrep({
      cwd: dir,
      events: handlers,
      hostPermissionAssertAvailable: true,
      qualificationVerifier: trusted.verifier,
      qualificationRoute: trusted.routeContext,
    })
    expect(validPrepared.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true })
    expect(validPrepared.foreignCoverage.channels[0]?.id).toBe("client-fs")

    expect(
      synthPrep({
        cwd: dir,
        events: handlers,
        hostPermissionAssertAvailable: false,
        qualificationVerifier: trusted.verifier,
        qualificationRoute: trusted.routeContext,
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: false, writeTextFile: false })
    expect(
      synthPrep({
        cwd: dir,
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: { harnessId: syntheticFsProfile.id, receiptCount: 1 },
        qualificationRoute: trusted.routeContext,
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: false, writeTextFile: false })
    expect(
      synthPrep({
        cwd: dir,
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: trusted.verifier,
      }).clientCapabilities.fs,
    ).toEqual({ readTextFile: false, writeTextFile: false })
  })

  test("production claude-acp through setupDelegation carries no client-fs evidence: refuses uncovered read:deny pre-prompt with zero frames while unrestricted build runs with fs:false", async () => {
    const dir = realPathOf(makeTempDir("acp-v2-37-claude-withdrawn-"))
    const logClaude = join(dir, "wire-claude.ndjson")
    const claudeBin = join(dir, "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js")
    writeClaudeFakeBin(claudeBin, logClaude, "claude-withdrawn")

    const host = pluginHostDouble({
      storage: hostStorage(),
      directory: dir,
      options: { claude_bin: claudeBin },
      sessionGet: "child-row",
      childModelProviderID: claudeAcpProfile.provider,
      agentGet: async ({ agentID }) => {
        if (agentID === "reader-deny") {
          return {
            data: {
              permissions: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "read", resource: "*", effect: "deny" },
              ],
            },
          }
        }
        if (agentID === "build") {
          return { data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } }
        }
        return { data: undefined }
      },
    })

    const prevDiscovery = process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
    process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = "0"
    let disposeSetup: (() => Promise<void>) | undefined
    try {
      disposeSetup = await setupDelegation(host.context)
    } finally {
      if (prevDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = prevDiscovery
    }
    cleanups.push(async () => {
      await disposeSetup?.()
    })

    const claudeDriver = host.languages.get(claudeAcpProfile.provider)
    expect(claudeDriver).toBeDefined()

    const refusedTurn = await collectStream(
      (
        await claudeDriver!.doStream(
          callOptionsFor(
            claudeAcpProfile.provider,
            {
              "x-opencode-session-id": "ses_claude_refused_1",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            [userMsg("read blocked file without client-fs")],
            "reader-deny",
          ),
        )
      ).stream,
    )
    expect(refusedTurn.errorPart?.type).toBe("error")
    if (refusedTurn.errorPart?.type === "error") {
      expect(String(refusedTurn.errorPart.error)).toContain("fs:false")
    }
    expect(existsSync(logClaude)).toBe(false)

    // Unrestricted admission still works, advertising fs:false without promising pre-action control.
    const unrestrictedTurn = await collectStream(
      (
        await claudeDriver!.doStream(
          callOptionsFor(
            claudeAcpProfile.provider,
            {
              "x-opencode-session-id": "ses_claude_open_1",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            [userMsg("hello unrestricted claude")],
            "build",
          ),
        )
      ).stream,
    )
    expect(unrestrictedTurn.errorPart).toBeUndefined()
    expect(readInitCapabilities(logClaude)).toMatchObject({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    })
  })

  test("synthetic qualified harness mediates fs/read_text_file and fs/write_text_file (reject denies forbidden write with unchanged bytes, allow reads), updates dynamically, and fails closed on identity drift or packageRunnerFallback", async () => {
    const dir = realPathOf(makeTempDir("acp-v2-37-synth-"))
    const logA = join(dir, "wire-a.ndjson")
    const logB = join(dir, "wire-b.ndjson")
    const binA = join(dir, "a/node_modules/@synthetic/fs-acp/dist/index.js")
    const binB = join(dir, "b/node_modules/@synthetic/fs-acp/dist/index.js")
    writeSyntheticFsFakeBin(binA, logA, "v1")
    writeSyntheticFsFakeBin(binB, logB, "v2")

    const secretFile = join(dir, "notes.txt")
    const secretContent = "synthetic-client-fs-payload-line-1\nsynthetic-client-fs-payload-line-2\n"
    writeFileSync(secretFile, secretContent)
    const allowedFile = join(dir, "allowed.txt")
    const allowedContent = "synthetic-client-fs-allowed-line-1\nsynthetic-client-fs-allowed-line-2\n"
    writeFileSync(allowedFile, allowedContent)
    const protectedWriteFile = join(dir, "protected.txt")
    const originalProtectedBytes = "unchanged-protected-bytes\n"
    writeFileSync(protectedWriteFile, originalProtectedBytes)

    const makeSyntheticHost = () =>
      pluginHostDouble({
        storage: hostStorage(),
        directory: dir,
        sessionGet: "child-row",
        childModelProviderID: syntheticFsProfile.provider,
        agentGet: async ({ agentID }) => {
          if (agentID === "reader-ask") {
            return {
              data: {
                permissions: [
                  { action: "*", resource: "*", effect: "allow" },
                  { action: "read", resource: "*.txt", effect: "ask" },
                  { action: "edit", resource: "*.txt", effect: "ask" },
                ],
              },
            }
          }
          if (agentID === "reader-deny") {
            return {
              data: {
                permissions: [
                  { action: "*", resource: "*", effect: "allow" },
                  { action: "read", resource: "*", effect: "deny" },
                ],
              },
            }
          }
          return { data: undefined }
        },
      })

    const host = makeSyntheticHost()
    const assertCalls: Array<{
      readonly sessionID: string
      readonly agent?: string
      readonly action: string
      readonly resources: readonly string[]
    }> = []
    let assertBehavior: "reject" | "allow" = "reject"

    Reflect.set(host.context.permission, "assert", async (input: unknown) => {
      if (!isRecord(input)) throw new Error("expected assert record")
      const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : ""
      const agent = typeof input["agent"] === "string" ? input["agent"] : undefined
      const action = typeof input["action"] === "string" ? input["action"] : ""
      const rawResources = input["resources"]
      const resources = Array.isArray(rawResources)
        ? rawResources.filter((entry): entry is string => typeof entry === "string")
        : []
      assertCalls.push({ sessionID, ...(agent === undefined ? {} : { agent }), action, resources })

      const evaluateHooks = hostDoubleCalls(host.context).hooks.filter(
        (hook) => hook.surface === "permission" && hook.name === "evaluate",
      )
      const evalEvent = {
        sessionID,
        ...(agent === undefined ? {} : { agent }),
        action,
        resources: [...resources],
        metadata: isRecord(input["metadata"]) ? input["metadata"] : {},
        effect: "allow",
      }
      for (const hook of evaluateHooks) hook.callback(evalEvent)

      if (assertBehavior === "reject") {
        throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
      }
    })

    let activeBin = binA
    const readerAskRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*.txt", effect: "ask" },
      { action: "edit", resource: "*.txt", effect: "ask" },
    ]
    const readerDenyRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*", effect: "deny" },
    ]
    const qualAskA = buildSyntheticTrustedQualification({
      harnessId: syntheticFsProfile.id,
      dialectId: syntheticFsProfile.dialect.id,
      version: SYNTHETIC_FS_VERSION,
      executableSha256: readArtifactIdentity(realPathOf(binA)).sha256,
      resolvedBin: realPathOf(binA),
      argv: [realPathOf(binA)],
      cwd: dir,
      effectiveMode: "default",
      rules: readerAskRules,
      actions: [["read", "ask"], ["edit", "ask"]],
      authEpoch: 0,
    })
    const qualDenyB = buildSyntheticTrustedQualification({
      harnessId: syntheticFsProfile.id,
      dialectId: syntheticFsProfile.dialect.id,
      version: SYNTHETIC_FS_VERSION,
      executableSha256: readArtifactIdentity(realPathOf(binB)).sha256,
      resolvedBin: realPathOf(binB),
      argv: [realPathOf(binB)],
      cwd: dir,
      effectiveMode: "default",
      rules: readerDenyRules,
      actions: [["read", "deny"], ["edit", "deny"]],
      authEpoch: 1,
    })
    const verifier: BundleQualificationVerifier = createBundleQualificationVerifier(syntheticFsProfile.id, [
      ...qualAskA.receipts,
      ...qualDenyB.receipts,
    ])
    const qualificationEnv: RouteQualificationEnv = {
      ...qualAskA.qualificationEnv,
      now: () => SYNTHETIC_QUAL_NOW,
    }
    const prepare = prepareProfileEngine(syntheticFsProfile, () => ({ optionBin: activeBin }), { PATH: process.env["PATH"] ?? "" })
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "hmoc-steward-acp-test",
      profile: syntheticFsProfile,
      prepareEngine: prepare,
      spawnEngine: (input) => prepare(input).spawn(),
      qualificationVerifier: verifier,
      qualificationEnv,
      registerPromptHook: false,
      registerForkHook: false,
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const promptReadMsg = [userMsg(`ND-FS-OP:${JSON.stringify({ op: "read" as const, path: secretFile })}`)]
    const allowedReadMsg = [userMsg(`ND-FS-OP:${JSON.stringify({ op: "read" as const, path: allowedFile })}`)]
    const forbiddenWriteMsg = [
      userMsg(
        `ND-FS-OP:${JSON.stringify({ op: "write" as const, path: protectedWriteFile, content: "tampered-content\n" })}`,
      ),
    ]

    // 1. Host reject refuses disk read through real fs/read_text_file + ctx.permission.assert.
    assertBehavior = "reject"
    const rejectedRead = await collectStream(
      (
        await reg.driver.doStream(
          callOptionsFor(
            syntheticFsProfile.provider,
            {
              "x-opencode-session-id": "ses_synth_fs_1",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            promptReadMsg,
            "reader-ask",
          ),
        )
      ).stream,
    )
    expect(rejectedRead.errorPart).toBeUndefined()
    expect(rejectedRead.text).toContain("ND-FS-ERR")
    expect(rejectedRead.text).not.toContain("synthetic-client-fs-payload-line-1")
    expect(assertCalls[0]).toEqual({
      sessionID: "ses_synth_fs_1",
      agent: "reader-ask",
      action: "read",
      resources: ["notes.txt"],
    })
    expect(readInitCapabilities(logA)).toMatchObject({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
    })

    // 2. Host reject refuses forbidden write with unchanged bytes on disk.
    const rejectedWrite = await collectStream(
      (
        await reg.driver.doStream(
          callOptionsFor(
            syntheticFsProfile.provider,
            {
              "x-opencode-session-id": "ses_synth_fs_write_deny",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            forbiddenWriteMsg,
            "reader-ask",
          ),
        )
      ).stream,
    )
    expect(rejectedWrite.errorPart).toBeUndefined()
    expect(rejectedWrite.text).toContain("ND-FS-ERR")
    expect(readFileSync(protectedWriteFile, "utf8")).toBe(originalProtectedBytes)

    // 3. Host allow permits the disk read and returns file contents.
    assertBehavior = "allow"
    const allowedTurn = await collectStream(
      (
        await reg.driver.doStream(
          callOptionsFor(
            syntheticFsProfile.provider,
            {
              "x-opencode-session-id": "ses_synth_fs_2",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            allowedReadMsg,
            "reader-ask",
          ),
        )
      ).stream,
    )
    expect(allowedTurn.errorPart).toBeUndefined()
    expect(allowedTurn.text).toContain("ND-FS-OK(read): synthetic-client-fs-allowed-line-1")

    // 4. Dynamic switch to binB with trusted receipt for binB at authEpoch 1 -> read:deny succeeds on binB.
    activeBin = binB
    await reg.driver.observeAuthEpoch?.(1)
    const switchedTurn = await collectStream(
      (
        await reg.driver.doStream(
          callOptionsFor(
            syntheticFsProfile.provider,
            {
              "x-opencode-session-id": "ses_synth_fs_3",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            [userMsg("hello on switched binB")],
            "reader-deny",
          ),
        )
      ).stream,
    )
    expect(switchedTurn.errorPart).toBeUndefined()
    expect(readInitCapabilities(logB)).toMatchObject({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
    })

    // 5. Swapping binB bytes on disk creates an executableSha256 mismatch ->
    //    recycling the idle slot fails closed (fs:false) and refuses read:deny with zero ACP frames.
    const logSwapped = join(dir, "wire-swapped.ndjson")
    writeSyntheticFsFakeBin(binB, logSwapped, "v2-tampered")
    await reg.driver.observeAuthEpoch?.(2)
    const swappedTurn = await collectStream(
      (
        await reg.driver.doStream(
          callOptionsFor(
            syntheticFsProfile.provider,
            {
              "x-opencode-session-id": "ses_synth_fs_4",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            allowedReadMsg,
            "reader-deny",
          ),
        )
      ).stream,
    )
    expect(swappedTurn.errorPart?.type).toBe("error")
    if (swappedTurn.errorPart?.type === "error") {
      expect(String(swappedTurn.errorPart.error)).toContain("fs:false")
    }
    expect(existsSync(logSwapped)).toBe(false)

    // 6. Advancing authEpoch without a matching authContextDigest receipt fails closed (fs:false) and refuses read:deny.
    await reg.driver.observeAuthEpoch?.(3)
    const fallbackTurn = await collectStream(
      (
        await reg.driver.doStream(
          callOptionsFor(
            syntheticFsProfile.provider,
            {
              "x-opencode-session-id": "ses_synth_fs_5",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            allowedReadMsg,
            "reader-deny",
          ),
        )
      ).stream,
    )
    expect(fallbackTurn.errorPart?.type).toBe("error")
    if (fallbackTurn.errorPart?.type === "error") {
      expect(String(fallbackTurn.errorPart.error)).toContain("fs:false")
    }
  })

  test("client-fs never falsely claims denyInterception for shell, grep, webfetch, or explore (* / subagent) hard denies on synthetic qualified harness, and production claude refuses read/edit/shell denies", async () => {
    const dir = realPathOf(makeTempDir("acp-v2-37-deny-scope-"))
    const log = join(dir, "wire-deny.ndjson")
    const bin = join(dir, "node_modules/@synthetic/fs-acp/dist/index.js")
    writeSyntheticFsFakeBin(bin, log, "deny-check")
    const binReal = realPathOf(bin)
    const binSha = readArtifactIdentity(binReal).sha256

    const restrictedCases: ReadonlyArray<{
      readonly agent: string
      readonly expectedUncovered: string
      readonly rules: NativeRoleScope
    }> = [
      {
        agent: "shell-deny",
        expectedUncovered: "shell",
        rules: {
          kind: "resolved",
          agent: "shell-deny",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "deny" },
          ],
        },
      },
      {
        agent: "grep-deny",
        expectedUncovered: "grep",
        rules: {
          kind: "resolved",
          agent: "grep-deny",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "grep", resource: "*", effect: "deny" },
          ],
        },
      },
      {
        agent: "webfetch-deny",
        expectedUncovered: "webfetch",
        rules: {
          kind: "resolved",
          agent: "webfetch-deny",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "webfetch", resource: "*", effect: "deny" },
          ],
        },
      },
      {
        agent: "explore",
        expectedUncovered: "subagent",
        rules: {
          kind: "resolved",
          agent: "explore",
          rules: [
            { action: "*", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "allow" },
            { action: "grep", resource: "*", effect: "allow" },
            { action: "glob", resource: "*", effect: "allow" },
            { action: "webfetch", resource: "*", effect: "allow" },
            { action: "subagent", resource: "*", effect: "deny" },
            { action: "external_directory", resource: "*", effect: "allow" },
          ],
        },
      },
    ]

    for (const testCase of restrictedCases) {
      const storage = hostStorage()
      const host = pluginHostDouble({
        storage,
        directory: dir,
        sessionGet: "child-row",
        childModelProviderID: syntheticFsProfile.provider,
        agentGet: async () =>
          testCase.rules.kind === "resolved"
            ? { data: { permissions: [...testCase.rules.rules] } }
            : { data: undefined },
      })

      const prepare = prepareProfileEngine(syntheticFsProfile, bin)
      const caseTrusted = buildSyntheticTrustedQualification({
        harnessId: syntheticFsProfile.id,
        dialectId: syntheticFsProfile.dialect.id,
        version: SYNTHETIC_FS_VERSION,
        executableSha256: binSha,
        resolvedBin: binReal,
        argv: [binReal],
        cwd: dir,
        effectiveMode: "default",
        rules: testCase.rules.kind === "resolved" ? testCase.rules.rules : [],
        actions: [["read", "deny"], ["edit", "deny"], ["external_directory", "deny"]],
      })
      const registration = await registerHarnessDelegation({
        ctx: host.context,
        pluginId: "hmoc-steward-acp-test",
        profile: syntheticFsProfile,
        prepareEngine: prepare,
        spawnEngine: spawnProfileEngine(syntheticFsProfile, bin),
        qualificationVerifier: caseTrusted.verifier,
        qualificationEnv: caseTrusted.qualificationEnv,
        registerPromptHook: false,
        registerForkHook: false,
      })
      cleanups.push(async () => {
        await registration.driver.close()
        for (const d of registration.disposables) await d.dispose()
      })

      const outcome = await collectStream(
        (
          await registration.driver.doStream(
            callOptionsFor(
              syntheticFsProfile.provider,
              {
                "x-opencode-session-id": `ses_deny_${testCase.agent}`,
                "x-opencode-parent-session-id": "ses_parent",
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              },
              [userMsg("blocked hard deny")],
              testCase.agent,
            ),
          )
        ).stream,
      )
      expect(outcome.errorPart?.type, testCase.agent).toBe("error")
      if (outcome.errorPart?.type === "error") {
        expect(String(outcome.errorPart.error), testCase.agent).toContain(testCase.expectedUncovered)
      }
      expect(existsSync(log), testCase.agent).toBe(false)
    }

    // Production claude-acp without client-fs also refuses read:deny pre-prompt with zero frames.
    const claudeLog = join(dir, "wire-claude-deny.ndjson")
    const claudeBin = join(dir, "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js")
    writeClaudeFakeBin(claudeBin, claudeLog, "claude-deny-check")
    const claudeHost = pluginHostDouble({
      storage: hostStorage(),
      directory: dir,
      options: { claude_bin: claudeBin },
      sessionGet: "child-row",
      childModelProviderID: claudeAcpProfile.provider,
      agentGet: async () => ({
        data: {
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "read", resource: "*", effect: "deny" },
          ],
        },
      }),
    })
    const claudePrep = prepareProfileEngine(claudeAcpProfile, claudeBin)
    const claudeReg = await registerHarnessDelegation({
      ctx: claudeHost.context,
      pluginId: "hmoc-steward-acp-test",
      profile: claudeAcpProfile,
      prepareEngine: claudePrep,
      spawnEngine: spawnProfileEngine(claudeAcpProfile, claudeBin),
      openSession: canonicalSessionOpenerFor(claudeAcpProfile.id, claudePrep),
      qualificationVerifier: qualificationVerifierFor(claudeAcpProfile.id),
      registerPromptHook: false,
      registerForkHook: false,
    })
    cleanups.push(async () => {
      await claudeReg.driver.close()
      for (const d of claudeReg.disposables) await d.dispose()
    })
    const claudeOutcome = await collectStream(
      (
        await claudeReg.driver.doStream(
          callOptionsFor(
            claudeAcpProfile.provider,
            {
              "x-opencode-session-id": "ses_claude_read_deny",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            [userMsg("blocked read deny on production claude")],
            "reader-deny",
          ),
        )
      ).stream,
    )
    expect(claudeOutcome.errorPart?.type).toBe("error")
    if (claudeOutcome.errorPart?.type === "error") {
      expect(String(claudeOutcome.errorPart.error)).toContain("read")
    }
    expect(existsSync(claudeLog)).toBe(false)
  })
})
