import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import type { NativeRoleScope } from "../src/core/permission-policy"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { buildProductionFsTakeoverEvidence, setupDelegation } from "../src/delegation/server"
import { prepareProfileEngine, spawnProfileEngine } from "../src/engine-launch"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
} from "../src/harness-profile"
import type { AcpBinaryProvenance } from "../src/launch-resolution"
import { canonicalSessionOpenerFor } from "../src/opencode/plugin"
import { NATIVE_DELEGATION_KIND_HEADER } from "../src/opencode/provider-adapter"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostDoubleCalls, hostStorage, pluginHostDouble } from "./support/plugin-host"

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

const writeClaudeFakeBin = (filePath: string, logPath: string, tag: string): string => {
  const body = [
    `#!${process.execPath}`,
    `// claude-fs-test-tag: ${tag}`,
    `process.env.FAKE_ACP_DIALECT = "claude-acp"`,
    `process.env.FAKE_ACP_INITIAL_MODE = "default"`,
    `process.env.FAKE_ACP_LOG = ${JSON.stringify(logPath)}`,
    `await import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})`,
  ].join("\n")
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, body, { mode: 0o755 })
  chmodSync(filePath, 0o755)
  // Realistic installed-package layout: the executable is the manifest bin
  // entry of @agentclientprotocol/claude-agent-acp at the declared version.
  const packageRoot = join(dirname(filePath), "..")
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
    name: "@agentclientprotocol/claude-agent-acp",
    version: "0.118.1",
    bin: { "claude-agent-acp": "dist/index.js" },
  }))
  return readArtifactIdentity(realPathOf(filePath)).sha256
}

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

const callOptions = (
  headers: Record<string, string>,
  prompt: LanguageModelV3Message[],
  agent: string,
): LanguageModelV3CallOptions => ({
  prompt,
  headers,
  providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(prompt, {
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

const validateStandard = async (
  schema: {
    readonly "~standard": {
      readonly validate: (value: unknown) =>
        | { readonly value?: unknown; readonly issues?: ReadonlyArray<{ readonly message: string }> }
        | Promise<{ readonly value?: unknown; readonly issues?: ReadonlyArray<{ readonly message: string }> }>
    }
  },
  value: unknown,
  label: string,
): Promise<unknown> => {
  const result = await schema["~standard"].validate(value)
  if ("issues" in result && result.issues !== undefined && result.issues.length > 0) {
    throw new Error(`${label} schema validation failed: ${result.issues.map((issue) => issue.message).join("; ")}`)
  }
  return "value" in result ? result.value : value
}

const invokeRpc = async (
  host: ReturnType<typeof pluginHostDouble>,
  method: keyof typeof STEWARD_PROVIDER_RPC.methods,
  input: unknown,
): Promise<unknown> => {
  const spec = STEWARD_PROVIDER_RPC.methods[method]
  const validatedInput = await validateStandard(spec.input, input, `${method}.input`)
  const reg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
  if (reg === undefined) throw new Error("STEWARD_PROVIDER_RPC not registered")
  const handler = reg.handlers[method]
  if (handler === undefined) throw new Error(`Missing RPC handler: ${method}`)
  const controller = new AbortController()
  const rawOutput = await handler(validatedInput, {
    signal: controller.signal,
    error: (code: string, message: string) => {
      throw new Error(`${code}: ${message}`)
    },
  })
  return await validateStandard(spec.output, rawOutput, `${method}.output`)
}

describe("ACP-V2-37: dynamic production fsTakeoverEvidence wiring and client-fs scoping", () => {
  test("buildProductionFsTakeoverEvidence stamps qualified claude-acp provenance and fails closed on unqualified, unadmitted, missing, null, unidentified, or packageRunnerFallback provenance", () => {
    const dir = makeTempDir("acp-v2-37-evidence-")
    const bin = join(dir, "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js")
    mkdirSync(dirname(bin), { recursive: true })
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    writeFileSync(join(dir, "node_modules/@agentclientprotocol/claude-agent-acp/package.json"), JSON.stringify({
      name: "@agentclientprotocol/claude-agent-acp",
      version: "0.118.1",
      bin: { "claude-agent-acp": "dist/index.js" },
    }))
    const resolved = realPathOf(bin)
    const identity = readArtifactIdentity(resolved)

    const validProvenance: AcpBinaryProvenance = {
      path: resolved,
      version: "0.118.1",
      source: "options",
      identity,
    }

    expect(claudeAcpProfile.clientFsTakeover).toEqual({
      readTextFile: true,
      writeTextFile: true,
      evidence:
        "claude-agent-acp routes workspace fs/read_text_file and fs/write_text_file through host-mediated client FS handlers",
    })
    for (const unqualified of [devinProfile, antigravityProfile, cursorProfile, githubCopilotProfile]) {
      expect(unqualified.clientFsTakeover).toBeUndefined()
      expect(buildProductionFsTakeoverEvidence(unqualified, validProvenance, true)).toBeUndefined()
    }

    expect(buildProductionFsTakeoverEvidence(claudeAcpProfile, validProvenance, true)).toEqual({
      harness: "claude-acp",
      acpBinary: {
        path: resolved,
        version: "0.118.1",
        identity,
      },
      readTextFile: true,
      writeTextFile: true,
      evidence: claudeAcpProfile.clientFsTakeover!.evidence,
    })

    expect(buildProductionFsTakeoverEvidence(claudeAcpProfile, validProvenance, false)).toBeUndefined()
    expect(buildProductionFsTakeoverEvidence(claudeAcpProfile, undefined, true)).toBeUndefined()
    expect(
      buildProductionFsTakeoverEvidence(claudeAcpProfile, { path: null, version: null, source: "default" }, true),
    ).toBeUndefined()
    expect(
      buildProductionFsTakeoverEvidence(claudeAcpProfile, { path: resolved, version: null, source: "options" }, true),
    ).toBeUndefined()
    expect(
      buildProductionFsTakeoverEvidence(
        claudeAcpProfile,
        { ...validProvenance, packageRunnerFallback: true },
        true,
      ),
    ).toBeUndefined()
  })

  test("setupDelegation wires dynamic fsTakeoverEvidence for claude-acp: advertises fs:true, mediates fs/read_text_file via ctx.permission.assert (reject blocks disk read, allow returns content), updates dynamically via providers.setBinaryPath, and fails closed on identity drift or packageRunnerFallback", async () => {
    const dir = realPathOf(makeTempDir("acp-v2-37-prod-"))
    const logA = join(dir, "wire-a.ndjson")
    const logB = join(dir, "wire-b.ndjson")
    const binA = join(dir, "a/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js")
    const binB = join(dir, "b/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js")
    writeClaudeFakeBin(binA, logA, "v1")
    writeClaudeFakeBin(binB, logB, "v2")

    const secretFile = join(dir, "notes.txt")
    const secretContent = "claude-client-fs-payload-line-1\nclaude-client-fs-payload-line-2\n"
    writeFileSync(secretFile, secretContent)
    const allowedFile = join(dir, "allowed.txt")
    const allowedContent = "claude-client-fs-allowed-line-1\nclaude-client-fs-allowed-line-2\n"
    writeFileSync(allowedFile, allowedContent)

    const makeHost = () =>
      pluginHostDouble({
        storage: hostStorage(),
        directory: dir,
        options: { claude_bin: binA },
        sessionGet: "child-row",
        childModelProviderID: claudeAcpProfile.provider,
        agentGet: async ({ agentID }) => {
          if (agentID === "reader-ask") {
            return {
              data: {
                permissions: [
                  { action: "*", resource: "*", effect: "allow" },
                  { action: "read", resource: "*.txt", effect: "ask" },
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

    const host = makeHost()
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

    const promptMsg = [userMsg(`ND-FS-OP:${JSON.stringify({ op: "read" as const, path: secretFile })}`)]
    const allowedMsg = [userMsg(`ND-FS-OP:${JSON.stringify({ op: "read" as const, path: allowedFile })}`)]

    // 1. Host reject refuses disk read through real fs/read_text_file + ctx.permission.assert.
    assertBehavior = "reject"
    const rejectedTurn = await collectStream(
      (
        await claudeDriver!.doStream(
          callOptions(
            {
              "x-opencode-session-id": "ses_claude_fs_1",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            promptMsg,
            "reader-ask",
          ),
        )
      ).stream,
    )
    expect(rejectedTurn.errorPart).toBeUndefined()
    expect(rejectedTurn.text).toContain("ND-FS-ERR")
    expect(rejectedTurn.text).not.toContain("claude-client-fs-payload-line-1")
    expect(assertCalls.length).toBeGreaterThanOrEqual(1)
    expect(assertCalls[0]).toEqual({
      sessionID: "ses_claude_fs_1",
      agent: "reader-ask",
      action: "read",
      resources: ["notes.txt"],
    })
    expect(readInitCapabilities(logA)).toMatchObject({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
    })

    // 2. Host allow permits the disk read on a distinct file and returns file contents.
    assertBehavior = "allow"
    const allowedTurn = await collectStream(
      (
        await claudeDriver!.doStream(
          callOptions(
            {
              "x-opencode-session-id": "ses_claude_fs_2",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            allowedMsg,
            "reader-ask",
          ),
        )
      ).stream,
    )
    expect(allowedTurn.errorPart).toBeUndefined()
    expect(allowedTurn.text).toContain("ND-FS-OK(read): claude-client-fs-allowed-line-1")

    // 3. On a mounted setupDelegation instance (initially stamped with binA),
    //    providers.setBinaryPath(binB) updates acpBinary dynamically before spawn ->
    //    read:deny (which strictly requires client-fs, never asking-mode) succeeds on binB!
    const dynamicHost = makeHost()
    process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = "0"
    let disposeDynamic: (() => Promise<void>) | undefined
    try {
      disposeDynamic = await setupDelegation(dynamicHost.context)
    } finally {
      if (prevDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = prevDiscovery
    }
    cleanups.push(async () => {
      await disposeDynamic?.()
    })

    const dynamicDriver = dynamicHost.languages.get(claudeAcpProfile.provider)
    expect(dynamicDriver).toBeDefined()

    await invokeRpc(dynamicHost, "providers.setBinaryPath", {
      scope: { kind: "project", directory: dir },
      harnessId: "claude-acp",
      binaryPath: binB,
    })
    const switchedTurn = await collectStream(
      (
        await dynamicDriver!.doStream(
          callOptions(
            {
              "x-opencode-session-id": "ses_claude_fs_3",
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

    // 4. Swapping binB bytes on disk without refreshing provenance creates an identity mismatch ->
    //    recycling the idle slot fails closed (fs:false) and refuses read:deny with zero ACP frames.
    const logSwapped = join(dir, "wire-swapped.ndjson")
    writeClaudeFakeBin(binB, logSwapped, "v2-tampered")
    await dynamicDriver!.observeAuthEpoch?.(1)
    const swappedTurn = await collectStream(
      (
        await dynamicDriver!.doStream(
          callOptions(
            {
              "x-opencode-session-id": "ses_claude_fs_4",
              "x-opencode-parent-session-id": "ses_parent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            allowedMsg,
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

    // 5. Fallback to npx package runner (packageRunnerFallback: true) when binary override is cleared -> fails closed (fs:false).
    const npxDir = join(dir, "npx-only-path")
    mkdirSync(npxDir, { recursive: true })
    const fakeNpx = join(npxDir, "npx")
    writeFileSync(fakeNpx, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    chmodSync(fakeNpx, 0o755)
    const prevPath = process.env["PATH"]
    const prevHome = process.env["HOME"]
    const prevClaudeEnv = process.env["CLAUDE_ACP_BIN"]
    const prevClaudeAlias = process.env["CLAUDE_CODE_ACP"]
    delete process.env["CLAUDE_ACP_BIN"]
    delete process.env["CLAUDE_CODE_ACP"]
    process.env["PATH"] = npxDir
    process.env["HOME"] = dir
    try {
      const fallbackHost = pluginHostDouble({
        storage: hostStorage(),
        directory: dir,
        options: {},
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
          return { data: undefined }
        },
      })
      process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = "0"
      const disposeFallback = await setupDelegation(fallbackHost.context)
      cleanups.push(disposeFallback)
      const fallbackDriver = fallbackHost.languages.get(claudeAcpProfile.provider)
      expect(fallbackDriver).toBeDefined()

      await invokeRpc(fallbackHost, "providers.setBinaryPath", {
        scope: { kind: "project", directory: dir },
        harnessId: "claude-acp",
        binaryPath: binA,
      })
      await invokeRpc(fallbackHost, "providers.setBinaryPath", {
        scope: { kind: "project", directory: dir },
        harnessId: "claude-acp",
        binaryPath: null,
      })
      const fallbackTurn = await collectStream(
        (
          await fallbackDriver!.doStream(
            callOptions(
              {
                "x-opencode-session-id": "ses_claude_fs_5",
                "x-opencode-parent-session-id": "ses_parent",
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              },
              allowedMsg,
              "reader-deny",
            ),
          )
        ).stream,
      )
      expect(fallbackTurn.errorPart?.type).toBe("error")
      if (fallbackTurn.errorPart?.type === "error") {
        expect(String(fallbackTurn.errorPart.error)).toContain("fs:false")
      }
    } finally {
      if (prevDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = prevDiscovery
      if (prevPath === undefined) delete process.env["PATH"]
      else process.env["PATH"] = prevPath
      if (prevHome === undefined) delete process.env["HOME"]
      else process.env["HOME"] = prevHome
      if (prevClaudeEnv !== undefined) process.env["CLAUDE_ACP_BIN"] = prevClaudeEnv
      if (prevClaudeAlias !== undefined) process.env["CLAUDE_CODE_ACP"] = prevClaudeAlias
    }
  })

  test("client-fs never falsely claims denyInterception for shell, grep, webfetch, or explore (* / subagent) hard denies", async () => {
    const dir = realPathOf(makeTempDir("acp-v2-37-deny-scope-"))
    const log = join(dir, "wire-deny.ndjson")
    const bin = join(dir, "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js")
    writeClaudeFakeBin(bin, log, "deny-check")
    const provenance: AcpBinaryProvenance = {
      path: realPathOf(bin),
      version: null,
      source: "options",
      identity: readArtifactIdentity(realPathOf(bin)),
    }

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
        options: { claude_bin: bin },
        sessionGet: "child-row",
        childModelProviderID: claudeAcpProfile.provider,
        agentGet: async () =>
          testCase.rules.kind === "resolved"
            ? { data: { permissions: [...testCase.rules.rules] } }
            : { data: undefined },
      })

      const prepare = prepareProfileEngine(claudeAcpProfile, bin)
      const registration = await registerHarnessDelegation({
        ctx: host.context,
        pluginId: "hmoc-steward-acp-test",
        profile: claudeAcpProfile,
        prepareEngine: prepare,
        spawnEngine: spawnProfileEngine(claudeAcpProfile, bin),
        openSession: canonicalSessionOpenerFor(claudeAcpProfile.id, prepare),
        fsTakeoverEvidence: () => buildProductionFsTakeoverEvidence(claudeAcpProfile, provenance, true),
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
            callOptions(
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
  })
})
