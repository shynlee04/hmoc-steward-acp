import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { buildRedactedDiagnosticsReport, formatRedactedDiagnosticsMarkdown } from "../src/core/conflict-diagnostics.mjs"
import { computeBytesSha256, readArtifactIdentity, realPathOf, resolveCrossOsEnv } from "../src/cross-os-platform"
import { classifyHostOpenCodePosture, nextSafeCommandFor } from "../src/delegation/doctor-report"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { registerOnboardingSurfaces } from "../src/delegation/onboarding-surfaces"
import { setupDelegation } from "../src/delegation/server"
import { prepareProfileEngine } from "../src/engine-launch"
import { qualificationVerifierFor } from "../src/harnesses/registry"
import { buildSyntheticTrustedQualification } from "./support/acp-v2-70-peers"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile, githubCopilotProfile, RUNTIME_PROFILES, type HarnessProfile } from "../src/harness-profile"
import { classifyOpenCodeHostVersion, formatMissingHarnessHint, verdictOf } from "../src/host-detect-fold.mjs"
import { resolveAcpBinary, type AcpBinaryProvenance } from "../src/launch-resolution"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { NATIVE_DELEGATION_KIND_HEADER } from "../src/opencode/provider-adapter"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { LEGACY_PLUGIN_ID, PLUGIN_ID } from "../src/process-ownership"
import { asPlainRecord, isPlainRecord } from "../src/protocol/plain-record"
import {
  MZ_PE_BYTES,
  cleanupTrackedDirs,
  makeInstallerSandbox,
  makeVirtualFsIo,
} from "./support/acp-v2-62-cross-os-helpers"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"
import { mountPsychoscriptGui, nodeText } from "./support/psychoscript-gui"
import { INSTALLER_TIMEOUT_MS } from "./support/timeouts"

const trackedDirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

const activeHostBaseline = (): { readonly active: string; readonly nextPatch: string; readonly nextMinor: string } => {
  const active = classifyOpenCodeHostVersion("2.1.4").testedBaseline
  const parts = active.split(".").map(Number)
  return {
    active,
    nextPatch: `${parts[0]!}.${parts[1]!}.${parts[2]! + 1}`,
    nextMinor: `${parts[0]!}.${parts[1]! + 1}.0`,
  }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  cleanupTrackedDirs(trackedDirs)
})

const SYNTHETIC_FS_PROFILE: HarnessProfile = {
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
    acpVersion: "0.118.1",
    acpPackage: "@synthetic/fs-acp",
    defaultCommand: "synthetic-fs-acp",
    fallbackCommands: ["npx"],
    argv: (bin) => [bin],
  },
  observation: { tool: "synthetic-fs-observation", metaKey: "synthetic-fs", permissionPrefix: "synthetic-fs-" },
}

const makeDirectDoctorDeps = (input: {
  readonly projectDir: string
  readonly hostVersion: string
  readonly platform?: string
  readonly arch?: string
  readonly acpBinary?: Parameters<typeof registerOnboardingSurfaces>[1]["acpBinary"]
  readonly collidedOwners?: ReadonlyMap<string, string>
  readonly runtimeVariant?: "cli" | "language-server"
}) => {
  const osEnv = resolveCrossOsEnv({
    env: { HOME: input.projectDir },
    ...(input.platform === undefined ? {} : { platform: input.platform }),
    ...(input.arch === undefined ? {} : { arch: input.arch }),
  })
  const storage = hostStorage()
  const settingsStore = createProviderSettingsStore({
    storage: { ...storage, lockScope: PLUGIN_ID },
    osEnv,
    activeProjectDirectory: input.projectDir,
    knownHarnessIds: RUNTIME_PROFILES.map((p) => p.id),
    declarativeFor: (harnessId) =>
      harnessId === "github-copilot" && input.runtimeVariant !== undefined
        ? { runtimeVariant: input.runtimeVariant }
        : {},
  })
  return {
    hostVersion: input.hostVersion,
    cwd: input.projectDir,
    activeScope: { kind: "project", directory: input.projectDir } as const,
    osEnv,
    profiles: RUNTIME_PROFILES,
    settingsStore,
    storage,
    acpBinary: input.acpBinary ?? {},
    collidedOwners: input.collidedOwners ?? new Map<string, string>(),
    migrationSummary: {
      status: "not-needed" as const,
      fromPluginId: LEGACY_PLUGIN_ID,
      toPluginId: PLUGIN_ID,
      copiedCount: 0,
      skippedExistingCount: 0,
      failedCount: 0,
      ignoredCount: 0,
      kvCutover: "one-time-namespace-cutover" as const,
      migratedAt: null,
    },
  }
}

describe("ACP-V2-62 Pass 1 C: host version classification, Windows/WSL client-fs, and unified doctor posture", () => {
  test("Issue 2: classifyOpenCodeHostVersion marks newer ONLY strictly above active tested baseline and retains floor 7hex/build/major/numeric prerelease checks", () => {
    const { active, nextPatch, nextMinor } = activeHostBaseline()
    for (const notNewer of [
      `${active}-rc.1`, `opencode v${active}-rc.1`, active, `opencode v${active}`, `${active}+build.42`,
      "2.6.6-rc.1", "2.4.6-rc.1", "opencode v2.6.6-rc.1", "2.6.6", "opencode v2.6.6", "2.6.6+build.42", "2.1.4", "2.1.4+build.1",
    ]) {
      const res = classifyOpenCodeHostVersion(notNewer)
      expect(res.supported, notNewer).toBe(true)
      expect(res.status, notNewer).toBe("supported")
      expect(res.verdict, notNewer).toBe("consistent")
      expect(res.warning, notNewer).toBeUndefined()
    }

    for (const strictlyNewer of [`${nextPatch}-rc.1`, `${nextPatch}-rc.1+build.9`, nextPatch, nextMinor, `opencode v${nextMinor}`]) {
      const res = classifyOpenCodeHostVersion(strictlyNewer)
      expect(res.supported, strictlyNewer).toBe(true)
      expect(res.status, strictlyNewer).toBe("supported")
      expect(res.verdict, strictlyNewer).toBe("newer")
      expect(res.warning, strictlyNewer).toContain("verdict=newer")
    }

    for (const belowOrUnsupported of [
      "2.1.4-rc.1",
      "2.1.4-0a1b2c3",
      "2.1.4-abcdef0",
      "2.1.4-1234567",
      "2.1.4-0123456",
      "2.1.3",
      "1.9.9",
      "3.0.0-rc.1",
      "3.0.0",
      "4.0.0",
      "2.6.6+",
      "2.6.6+a..b",
    ]) {
      const res = classifyOpenCodeHostVersion(belowOrUnsupported)
      expect(res.supported, belowOrUnsupported).toBe(false)
      expect(res.status, belowOrUnsupported).toBe("unsupported")
      expect(res.verdict, belowOrUnsupported).toBe("mismatch")
    }

    expect(verdictOf({ detected: "2.6.7-beta.10", declared: "2.6.7-beta.2", testedBaseline: null })).toEqual({
      verdict: "newer",
      disagreement: ["detected-declared"],
    })
    expect(verdictOf({ detected: "2.6.7-beta.2", declared: "2.6.7-beta.10", testedBaseline: null })).toEqual({
      verdict: "mismatch",
      disagreement: ["detected-declared"],
    })

    const box = makeInstallerSandbox("issue2-pre-baseline", trackedDirs)
    box.writeExe(box.bin, "devin", '#!/bin/sh\necho "devin 3000.17.28"\n')
    const cfg = join(box.project, "opencode.json")

    for (const preVer of [`${active}-rc.1`, active, "2.6.6-rc.1", "2.4.6-rc.1"]) {
      box.writeExe(box.bin, "opencode", `#!/bin/sh\necho "${preVer}"\n`)
      rmSync(cfg, { force: true })
      const installRes = box.runInstaller(["--project", box.project])
      expect(installRes.code, installRes.err).toBe(0)
      expect(installRes.err).not.toContain("verdict=newer")
      const diagJson = box.runInstaller(["--diagnostics", "--json", "--project", box.project])
      expect(diagJson.code, diagJson.err).toBe(0)
      const parsed: unknown = JSON.parse(diagJson.out)
      expect(isPlainRecord(parsed) && isPlainRecord(parsed["opencode"]) && parsed["opencode"]["verdict"] === "consistent").toBe(true)
      const diagMd = box.runInstaller(["--diagnostics", "--project", box.project])
      expect(diagMd.code, diagMd.err).toBe(0)
      expect(diagMd.out).toContain("status=supported verdict=consistent")
    }

    box.writeExe(box.bin, "opencode", `#!/bin/sh\necho "${nextPatch}-rc.1"\n`)
    const newerMd = box.runInstaller(["--diagnostics", "--project", box.project])
    expect(newerMd.code, newerMd.err).toBe(0)
    expect(newerMd.out).toContain("status=supported verdict=newer")

    // Failed opencode --version probe must not leak raw stdout error into --diagnostics opencode.detected
    box.writeExe(box.bin, "opencode", '#!/bin/sh\necho "RAW_CRASH_STACK_LEAK_999"\nexit 17\n')
    const crashDiag = box.runInstaller(["--diagnostics", "--json", "--project", box.project])
    expect(crashDiag.code, crashDiag.err).toBe(0)
    expect(crashDiag.out).not.toContain("RAW_CRASH_STACK_LEAK_999")
    const crashParsed: unknown = JSON.parse(crashDiag.out)
    expect(isPlainRecord(crashParsed) && isPlainRecord(crashParsed["opencode"]) && crashParsed["opencode"]["detected"] === null).toBe(true)
    expect(isPlainRecord(crashParsed) && isPlainRecord(crashParsed["opencode"]) && crashParsed["opencode"]["verdict"] === "mismatch").toBe(true)
  }, INSTALLER_TIMEOUT_MS)

  test("Issue 3a: realistic Windows junctions, PATHEXT, opaque .cmd/.exe shims, pinned package proof, and WSL /mnt/c with prepareProfileEngine + trusted QualificationReceipt", () => {
    const cmdExe = "C:\\Windows\\System32\\cmd.exe"
    const handlers = {
      onReadTextFile: async () => ({ content: "ok" }),
      onWriteTextFile: async () => ({}),
    }

    // 1. Production claude-acp carries zero receipts even on Scoop junction .exe; synthetic trusted receipt passes.
    const claudeScoopReal = "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\0.119.0-beta.2\\bin\\claude-agent-acp.exe"
    const claudeScoopPkg = "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\0.119.0-beta.2\\package.json"
    const claudeWinIo = makeVirtualFsIo({
      files: {
        [cmdExe]: MZ_PE_BYTES,
        [claudeScoopReal]: MZ_PE_BYTES,
        [claudeScoopPkg]: JSON.stringify({
          name: "@agentclientprotocol/claude-agent-acp",
          version: "0.119.0-beta.2",
          bin: { "claude-agent-acp": "bin/claude-agent-acp.exe" },
        }),
      },
      junctions: {
        "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\current": "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\0.119.0-beta.2",
      },
      caseInsensitive: true,
    })
    const claudeWinEnv = {
      PATH: "C:\\Users\\u\\scoop\\apps\\claude-agent-acp\\current\\bin",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      ComSpec: cmdExe,
      USERPROFILE: "C:\\Users\\u",
    }
    const claudeWinTarget = { platform: "win32", arch: "x64", homedir: "C:\\Users\\u", env: claudeWinEnv, io: claudeWinIo }
    expect(qualificationVerifierFor(claudeAcpProfile.id)?.receiptCount).toBe(0)
    const prepClaudeWin = prepareProfileEngine(claudeAcpProfile, undefined, claudeWinEnv)({
      cwd: "C:\\Users\\u\\repo",
      events: handlers,
      hostPermissionAssertAvailable: true,
      qualificationVerifier: qualificationVerifierFor(claudeAcpProfile.id),
      osTarget: claudeWinTarget,
    })
    expect(prepClaudeWin.clientCapabilities.fs).toEqual({ readTextFile: false, writeTextFile: false })
    expect(prepClaudeWin.foreignCoverage.channels).toEqual([])

    const scoopExeReal = "C:\\Users\\u\\scoop\\apps\\synthetic-fs-acp\\0.119.0-beta.2\\bin\\synthetic-fs-acp.exe"
    const scoopExePkg = "C:\\Users\\u\\scoop\\apps\\synthetic-fs-acp\\0.119.0-beta.2\\package.json"
    const winExeIo = makeVirtualFsIo({
      files: {
        [cmdExe]: MZ_PE_BYTES,
        [scoopExeReal]: MZ_PE_BYTES,
        [scoopExePkg]: JSON.stringify({
          name: "@synthetic/fs-acp",
          version: "0.119.0-beta.2",
          bin: { "synthetic-fs-acp": "bin/synthetic-fs-acp.exe" },
        }),
      },
      junctions: {
        "C:\\Users\\u\\scoop\\apps\\synthetic-fs-acp\\current": "C:\\Users\\u\\scoop\\apps\\synthetic-fs-acp\\0.119.0-beta.2",
      },
      caseInsensitive: true,
    })
    const winExeEnv = {
      PATH: "C:\\Users\\u\\scoop\\apps\\synthetic-fs-acp\\current\\bin",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      ComSpec: cmdExe,
      USERPROFILE: "C:\\Users\\u",
    }
    const winExeTarget = { platform: "win32", arch: "x64", homedir: "C:\\Users\\u", env: winExeEnv, io: winExeIo }
    const winExeProv = resolveAcpBinary(SYNTHETIC_FS_PROFILE.launch, {}, "C:\\Users\\u\\repo", winExeEnv, undefined, winExeTarget)
    expect(winExeProv.path).toBe(scoopExeReal)
    expect(winExeProv.version).toBe("0.119.0-beta.2")
    const winExeTrusted = buildSyntheticTrustedQualification({
      harnessId: SYNTHETIC_FS_PROFILE.id,
      dialectId: SYNTHETIC_FS_PROFILE.dialect.id,
      version: "0.119.0-beta.2",
      executableSha256: winExeProv.identity!.sha256,
      resolvedBin: scoopExeReal,
      argv: [scoopExeReal],
      cwd: "C:\\Users\\u\\repo",
      platform: "win32",
      arch: "x64",
      effectiveMode: "default",
      rules: [],
      actions: [["read", "ask"], ["read", "deny"], ["edit", "ask"], ["edit", "deny"]],
    })
    const prepWinExe = prepareProfileEngine(SYNTHETIC_FS_PROFILE, undefined, winExeEnv)({
      cwd: "C:\\Users\\u\\repo",
      events: handlers,
      hostPermissionAssertAvailable: true,
      qualificationVerifier: winExeTrusted.verifier,
      qualificationRoute: winExeTrusted.routeContext,
      osTarget: winExeTarget,
    })
    expect(prepWinExe.commandProcessor).toBeUndefined()
    expect(prepWinExe.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true })
    expect(prepWinExe.foreignCoverage.channels[0]?.id).toBe("client-fs")

    // 2. Realistic Windows directory junction -> runnable .cmd inside qualified package (respects PATHEXT and ComSpec)
    const scoopCmdReal = "C:\\Users\\u\\scoop\\apps\\copilot\\1.0.130-beta.1\\bin\\copilot.cmd"
    const scoopCmdPkg = "C:\\Users\\u\\scoop\\apps\\copilot\\1.0.130-beta.1\\package.json"
    const winCmdIo = makeVirtualFsIo({
      files: {
        [cmdExe]: MZ_PE_BYTES,
        [scoopCmdReal]: "@echo off\r\nexit /b 0\r\n",
        [scoopCmdPkg]: JSON.stringify({
          name: "@github/copilot",
          version: "1.0.130-beta.1",
          bin: { copilot: "bin/copilot.cmd" },
        }),
      },
      junctions: {
        "C:\\Users\\u\\scoop\\apps\\copilot\\current": "C:\\Users\\u\\scoop\\apps\\copilot\\1.0.130-beta.1",
      },
      caseInsensitive: true,
    })
    const winCmdEnv = {
      PATH: "C:\\Users\\u\\scoop\\apps\\copilot\\current\\bin",
      PATHEXT: ".CMD;.EXE",
      ComSpec: cmdExe,
      USERPROFILE: "C:\\Users\\u",
    }
    const winCmdTarget = { platform: "win32", arch: "arm64", homedir: "C:\\Users\\u", env: winCmdEnv, io: winCmdIo }
    const winCmdProfile = { ...githubCopilotProfile, launch: { ...githubCopilotProfile.launch, acpPackage: "@github/copilot" } }
    const winCmdIdentity = readArtifactIdentity("C:\\Users\\u\\scoop\\apps\\copilot\\current\\bin\\copilot.cmd", [], winCmdIo)
    const winCmdTrusted = buildSyntheticTrustedQualification({
      harnessId: winCmdProfile.id,
      dialectId: winCmdProfile.dialect.id,
      version: "1.0.130-beta.1",
      executableSha256: winCmdIdentity.sha256,
      resolvedBin: scoopCmdReal,
      argv: winCmdProfile.launch.argv(scoopCmdReal, scoopCmdReal, "win32"),
      cwd: "C:\\Users\\u\\repo",
      platform: "win32",
      arch: "arm64",
      effectiveMode: "default",
      rules: [],
      actions: [["read", "deny"], ["edit", "deny"]],
    })
    const prepWinCmd = prepareProfileEngine(winCmdProfile, undefined, winCmdEnv)({
      cwd: "C:\\Users\\u\\repo",
      events: handlers,
      hostPermissionAssertAvailable: true,
      qualificationVerifier: winCmdTrusted.verifier,
      qualificationRoute: winCmdTrusted.routeContext,
      osTarget: winCmdTarget,
    })
    expect(prepWinCmd.commandProcessor).toBe(cmdExe)
    expect(prepWinCmd.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true })

    // Custom PATHEXT omitting .CMD fails closed in prepareProfileEngine
    const noCmdEnv = { ...winCmdEnv, PATHEXT: ".EXE" }
    const noCmdTarget = { ...winCmdTarget, env: noCmdEnv }
    expect(() =>
      prepareProfileEngine(githubCopilotProfile, undefined, noCmdEnv)({
        cwd: "C:\\Users\\u\\repo",
        events: handlers,
        osTarget: noCmdTarget,
      }),
    ).toThrow()

    // 3. Fake Windows .cmd -> .js symlink fails closed under default PATHEXT
    const fakeWinLink = "C:\\Users\\u\\AppData\\Local\\Volta\\bin\\synthetic-fs-acp.cmd"
    const fakeWinRealJs = "C:\\Users\\u\\AppData\\Local\\Volta\\tools\\image\\packages\\@synthetic\\fs-acp\\dist\\index.js"
    const fakeWinPkg = "C:\\Users\\u\\AppData\\Local\\Volta\\tools\\image\\packages\\@synthetic\\fs-acp\\package.json"
    const fakeWinIo = makeVirtualFsIo({
      files: {
        [cmdExe]: MZ_PE_BYTES,
        [fakeWinRealJs]: "#!/usr/bin/env node\nconsole.log('ok')\n",
        [fakeWinPkg]: JSON.stringify({
          name: "@synthetic/fs-acp",
          version: "0.119.0",
          bin: { "synthetic-fs-acp": "dist/index.js" },
        }),
      },
      symlinks: { [fakeWinLink]: fakeWinRealJs },
      caseInsensitive: true,
    })
    const fakeWinEnv = { PATH: "C:\\Users\\u\\AppData\\Local\\Volta\\bin", PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: cmdExe, USERPROFILE: "C:\\Users\\u" }
    const fakeWinTarget = { platform: "win32", arch: "x64", homedir: "C:\\Users\\u", env: fakeWinEnv, io: fakeWinIo }
    expect(() =>
      prepareProfileEngine(SYNTHETIC_FS_PROFILE, undefined, fakeWinEnv)({
        cwd: "C:\\Users\\u\\repo",
        events: handlers,
        osTarget: fakeWinTarget,
      }),
    ).toThrow(/not a regular executable|non-executable|PATHEXT/i)

    // 4. Realistic opaque npm .cmd shim, Volta .exe shim, and unbound wrapper beside package.json ALL fail closed without a matching receipt
    const npmShimCmd = "C:\\Users\\u\\AppData\\Roaming\\npm\\synthetic-fs-acp.cmd"
    const adjacentPkgJson = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@synthetic\\fs-acp\\package.json"
    const adjacentDistJs = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@synthetic\\fs-acp\\dist\\index.js"
    const voltaShimExe = "C:\\Users\\u\\AppData\\Local\\Volta\\bin\\synthetic-fs-acp.exe"
    const voltaAdjPkg = "C:\\Users\\u\\AppData\\Local\\Volta\\tools\\image\\packages\\@synthetic\\fs-acp\\package.json"
    const sideWrapperCmd = "C:\\Users\\u\\pkg\\synthetic-fs-acp.cmd"
    const sidePkgJson = "C:\\Users\\u\\pkg\\package.json"
    const shimIo = makeVirtualFsIo({
      files: {
        [cmdExe]: MZ_PE_BYTES,
        [npmShimCmd]: '@echo off\r\nnode "%~dp0\\node_modules\\@synthetic\\fs-acp\\dist\\index.js" %*\r\n',
        [adjacentDistJs]: "#!/usr/bin/env node\n",
        [adjacentPkgJson]: JSON.stringify({ name: "@synthetic/fs-acp", version: "0.119.0", bin: { "synthetic-fs-acp": "dist/index.js" } }),
        [voltaShimExe]: MZ_PE_BYTES,
        [voltaAdjPkg]: JSON.stringify({ name: "@synthetic/fs-acp", version: "0.119.0", bin: { "synthetic-fs-acp": "dist/index.js" } }),
        [sideWrapperCmd]: "@echo off\r\necho spoof\r\n",
        [sidePkgJson]: JSON.stringify({ name: "@synthetic/fs-acp", version: "0.119.0", bin: { "synthetic-fs-acp": "dist/index.js" } }),
      },
      caseInsensitive: true,
    })
    for (const item of [
      { label: "npm-cmd-shim", pathDir: "C:\\Users\\u\\AppData\\Roaming\\npm", expectedBin: npmShimCmd, expectCmdProc: cmdExe },
      { label: "volta-exe-shim", pathDir: "C:\\Users\\u\\AppData\\Local\\Volta\\bin", expectedBin: voltaShimExe, expectCmdProc: undefined },
      { label: "adjacent-pkg-unbound-wrapper", pathDir: "C:\\Users\\u\\pkg", expectedBin: sideWrapperCmd, expectCmdProc: cmdExe },
    ]) {
      const env = { PATH: item.pathDir, PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: cmdExe, USERPROFILE: "C:\\Users\\u" }
      const target = { platform: "win32", arch: "x64", homedir: "C:\\Users\\u", env, io: shimIo }
      const prov = resolveAcpBinary(SYNTHETIC_FS_PROFILE.launch, {}, "C:\\Users\\u\\repo", env, undefined, target)
      expect(prov.path, item.label).toBe(item.expectedBin)
      const prep = prepareProfileEngine(SYNTHETIC_FS_PROFILE, undefined, env)({
        cwd: "C:\\Users\\u\\repo",
        events: handlers,
        hostPermissionAssertAvailable: true,
        qualificationVerifier: winExeTrusted.verifier,
        qualificationRoute: winExeTrusted.routeContext,
        osTarget: target,
      })
      expect(prep.commandProcessor, item.label).toBe(item.expectCmdProc)
      expect(prep.clientCapabilities.fs, item.label).toEqual({ readTextFile: false, writeTextFile: false })
      expect(prep.foreignCoverage.channels, item.label).toEqual([])
    }

    // 5. WSL /mnt/c scenarios: MZ .exe qualifies under WSL on synthetic harness when receipt matches, fails without WSL, opaque /mnt/c shim fails closed
    const wslExeLink = "/mnt/c/Users/u/scoop/apps/synthetic-fs-acp/current/bin/synthetic-fs-acp.exe"
    const wslExeReal = "/mnt/c/Users/u/scoop/apps/synthetic-fs-acp/0.118.2-rc.1/bin/synthetic-fs-acp.exe"
    const wslPkgJson = "/mnt/c/Users/u/scoop/apps/synthetic-fs-acp/0.118.2-rc.1/package.json"
    const wslOpaqueExe = "/mnt/c/Users/u/AppData/Local/Volta/bin/synthetic-fs-acp.exe"
    const wslAdjPkg = "/mnt/c/Users/u/AppData/Local/Volta/tools/image/packages/@synthetic/fs-acp/package.json"
    const wslIo = makeVirtualFsIo({
      files: {
        [wslExeReal]: MZ_PE_BYTES,
        [wslPkgJson]: JSON.stringify({
          name: "@synthetic/fs-acp",
          version: "0.118.2-rc.1",
          bin: { "synthetic-fs-acp": "bin/synthetic-fs-acp.exe" },
        }),
        [wslOpaqueExe]: MZ_PE_BYTES,
        [wslAdjPkg]: JSON.stringify({
          name: "@synthetic/fs-acp",
          version: "0.118.2-rc.1",
          bin: { "synthetic-fs-acp": "bin/synthetic-fs-acp.exe" },
        }),
      },
      junctions: {
        "/mnt/c/Users/u/scoop/apps/synthetic-fs-acp/current": "/mnt/c/Users/u/scoop/apps/synthetic-fs-acp/0.118.2-rc.1",
      },
    })
    const wslEnv = { PATH: "/mnt/c/Users/u/scoop/apps/synthetic-fs-acp/current/bin", HOME: "/home/u", WSL_DISTRO_NAME: "Ubuntu" }
    const wslTarget = { platform: "linux", arch: "x64", homedir: "/home/u", env: wslEnv, io: wslIo }
    const wslProv = resolveAcpBinary(SYNTHETIC_FS_PROFILE.launch, { optionBin: wslExeLink }, "/home/u/repo", wslEnv, undefined, wslTarget)
    const wslTrusted = buildSyntheticTrustedQualification({
      harnessId: SYNTHETIC_FS_PROFILE.id,
      dialectId: SYNTHETIC_FS_PROFILE.dialect.id,
      version: "0.118.2-rc.1",
      executableSha256: wslProv.identity!.sha256,
      resolvedBin: wslExeReal,
      argv: [wslExeReal],
      cwd: "/home/u/repo",
      platform: "linux",
      arch: "x64",
      effectiveMode: "default",
      rules: [],
      actions: [["read", "deny"], ["edit", "deny"]],
    })
    const prepWslOk = prepareProfileEngine(SYNTHETIC_FS_PROFILE, wslExeLink, wslEnv)({
      cwd: "/home/u/repo",
      events: handlers,
      hostPermissionAssertAvailable: true,
      qualificationVerifier: wslTrusted.verifier,
      qualificationRoute: wslTrusted.routeContext,
      osTarget: wslTarget,
    })
    expect(prepWslOk.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true })

    // Plain Linux (no WSL env) rejects /mnt/c MZ .exe in prepareProfileEngine
    const plainLinuxEnv = { PATH: "/mnt/c/Users/u/scoop/apps/synthetic-fs-acp/current/bin", HOME: "/home/u" }
    const plainLinuxTarget = { platform: "linux", arch: "x64", homedir: "/home/u", env: plainLinuxEnv, io: wslIo }
    expect(() =>
      prepareProfileEngine(SYNTHETIC_FS_PROFILE, wslExeLink, plainLinuxEnv)({
        cwd: "/home/u/repo",
        events: handlers,
        osTarget: plainLinuxTarget,
      }),
    ).toThrow(/non-executable|executable header/i)

    // Opaque /mnt/c shim under WSL fails closed on mismatched receipt
    const prepWslOpaque = prepareProfileEngine(SYNTHETIC_FS_PROFILE, wslOpaqueExe, wslEnv)({
      cwd: "/home/u/repo",
      events: handlers,
      hostPermissionAssertAvailable: true,
      qualificationVerifier: wslTrusted.verifier,
      qualificationRoute: wslTrusted.routeContext,
      osTarget: wslTarget,
    })
    expect(prepWslOpaque.clientCapabilities.fs).toEqual({ readTextFile: false, writeTextFile: false })
    expect(prepWslOpaque.foreignCoverage.channels).toEqual([])
    void computeBytesSha256
  })

  test("Issue 3b: production claude refuses uncovered reader-deny pre-spawn while synthetic qualified harness honors captured osEnv across WSL env mutation", async () => {
    const dir = realPathOf(mkdtempSync(join(tmpdir(), "t62c-server-osenv-")))
    trackedDirs.push(dir)
    const journalPath = join(dir, "bridge-journal.ndjson")
    const claudePkgRoot = join(dir, "node_modules", "@agentclientprotocol", "claude-agent-acp")
    const claudeMzExe = join(claudePkgRoot, "bin", "claude-agent-acp.exe")
    mkdirSync(dirname(claudeMzExe), { recursive: true })
    writeFileSync(claudeMzExe, MZ_PE_BYTES, { mode: 0o755 })
    chmodSync(claudeMzExe, 0o755)
    writeFileSync(
      join(claudePkgRoot, "package.json"),
      JSON.stringify({
        name: "@agentclientprotocol/claude-agent-acp",
        version: "0.118.2",
        bin: { "claude-agent-acp": "bin/claude-agent-acp.exe" },
      }),
    )

    const synthPkgRoot = join(dir, "node_modules", "@synthetic", "fs-acp")
    const synthMzExe = join(synthPkgRoot, "bin", "synthetic-fs-acp.exe")
    mkdirSync(dirname(synthMzExe), { recursive: true })
    writeFileSync(synthMzExe, MZ_PE_BYTES, { mode: 0o755 })
    chmodSync(synthMzExe, 0o755)
    writeFileSync(
      join(synthPkgRoot, "package.json"),
      JSON.stringify({
        name: "@synthetic/fs-acp",
        version: "0.118.2",
        bin: { "synthetic-fs-acp": "bin/synthetic-fs-acp.exe" },
      }),
    )

    const origPlatform = Object.getOwnPropertyDescriptor(process, "platform")
    const savedWsl = process.env["WSL_DISTRO_NAME"]
    const savedDiscovery = process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
    const savedBridgeLog = process.env["ND_BRIDGE_LOG"]
    try {
      Object.defineProperty(process, "platform", { value: "linux", configurable: true })
      process.env["WSL_DISTRO_NAME"] = "Ubuntu"
      process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = "0"
      process.env["ND_BRIDGE_LOG"] = journalPath
      const host = pluginHostDouble({
        directory: dir,
        storage: hostStorage(),
        options: { claude_bin: claudeMzExe },
        sessionGet: "child-row",
        childModelProviderID: claudeAcpProfile.provider,
        agentGet: async ({ agentID }) =>
          agentID === "reader-deny"
            ? {
                data: {
                  permissions: [
                    { action: "*", resource: "*", effect: "allow" },
                    { action: "read", resource: "*", effect: "deny" },
                  ],
                },
              }
            : { data: undefined },
      })
      const teardown = await setupDelegation(host.context)
      cleanups.push(teardown)
      const claudeDriver = host.languages.get(claudeAcpProfile.provider)
      expect(claudeDriver).toBeDefined()

      // Production claude-acp has no client-fs evidence -> refuses reader-deny pre-spawn.
      const claudePrompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: "check withdrawn claude" }] }]
      const claudeStream = await claudeDriver!.doStream({
        prompt: claudePrompt,
        abortSignal: AbortSignal.timeout(400),
        headers: {
          "x-opencode-session-id": "ses_t62c_claude_withdrawn",
          "x-opencode-parent-session-id": "ses_parent_osenv",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(claudePrompt, {
          role: { agent: "reader-deny", system: "", updates: [] },
        }),
      })
      const claudeParts: LanguageModelV3StreamPart[] = []
      const claudeReader = claudeStream.stream.getReader()
      for (;;) {
        const { done, value } = await claudeReader.read()
        if (done) break
        claudeParts.push(value)
      }
      const claudeError = claudeParts.find((part) => part.type === "error")
      expect(claudeError?.type).toBe("error")
      if (claudeError?.type === "error") {
        expect(String(claudeError.error)).toContain("fs:false")
      }

      // Synthetic qualified harness preserves captured osEnv threading after ambient WSL_DISTRO_NAME is removed.
      const capturedOsEnv = resolveCrossOsEnv({ env: { ...process.env } })
      const synthProv = resolveAcpBinary(
        SYNTHETIC_FS_PROFILE.launch,
        { optionBin: synthMzExe },
        dir,
        { PATH: process.env["PATH"] ?? "", WSL_DISTRO_NAME: "Ubuntu" },
        undefined,
        capturedOsEnv,
      )
      const synthJournal: Record<string, unknown>[] = []
      const synthHost = pluginHostDouble({
        directory: dir,
        storage: hostStorage(),
        sessionGet: "child-row",
        childModelProviderID: SYNTHETIC_FS_PROFILE.provider,
        agentGet: async ({ agentID }) =>
          agentID === "reader-deny"
            ? {
                data: {
                  permissions: [
                    { action: "*", resource: "*", effect: "allow" },
                    { action: "read", resource: "*", effect: "deny" },
                  ],
                },
              }
            : { data: undefined },
      })
      const synthPrep = prepareProfileEngine(
        SYNTHETIC_FS_PROFILE,
        () => ({ optionBin: synthMzExe }),
        { ...capturedOsEnv.env },
      )
      const synthTrusted = buildSyntheticTrustedQualification({
        harnessId: SYNTHETIC_FS_PROFILE.id,
        dialectId: SYNTHETIC_FS_PROFILE.dialect.id,
        version: "0.118.2",
        executableSha256: synthProv.identity!.sha256,
        resolvedBin: realPathOf(synthMzExe),
        argv: [realPathOf(synthMzExe)],
        cwd: dir,
        platform: "linux",
        arch: capturedOsEnv.arch,
        effectiveMode: "default",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*", effect: "deny" },
        ],
        actions: [["read", "deny"]],
      })
      const synthReg = await registerHarnessDelegation({
        ctx: synthHost.context,
        pluginId: "hmoc-steward-acp-test",
        profile: SYNTHETIC_FS_PROFILE,
        crossOsEnv: capturedOsEnv,
        prepareEngine: synthPrep,
        spawnEngine: (input) => synthPrep(input).spawn(),
        qualificationVerifier: synthTrusted.verifier,
        qualificationEnv: synthTrusted.qualificationEnv,
        bridgeJournal: (entry) => synthJournal.push(entry),
        registerPromptHook: false,
        registerForkHook: false,
      })
      cleanups.push(async () => {
        await synthReg.driver.close()
        for (const d of synthReg.disposables) await d.dispose()
      })

      delete process.env["WSL_DISTRO_NAME"]

      const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: "check wsl osEnv" }] }]
      const result = await synthReg.driver.doStream({
        prompt,
        abortSignal: AbortSignal.timeout(400),
        headers: {
          "x-opencode-session-id": "ses_t62c_osenv_1",
          "x-opencode-parent-session-id": "ses_parent_osenv",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: simulatedNativeIds(SYNTHETIC_FS_PROFILE.provider).providerOptions(prompt, {
          role: { agent: "reader-deny", system: "", updates: [] },
        }),
      })
      const parts: LanguageModelV3StreamPart[] = []
      const reader = result.stream.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        parts.push(value)
      }
      expect(parts.find((part) => part.type === "error")).toBeUndefined()
      const spawnRetry = synthJournal.find(
        (entry) => entry["event"] === "retry" && entry["childSession"] === "ses_t62c_osenv_1",
      )
      expect(spawnRetry).toBeDefined()
      expect(String(spawnRetry?.["provenance"] ?? "")).toContain("ENOEXEC")
    } finally {
      if (origPlatform !== undefined) Object.defineProperty(process, "platform", origPlatform)
      if (savedWsl === undefined) delete process.env["WSL_DISTRO_NAME"]
      else process.env["WSL_DISTRO_NAME"] = savedWsl
      if (savedDiscovery === undefined) delete process.env["HMOC_STEWARD_STARTUP_DISCOVERY"]
      else process.env["HMOC_STEWARD_STARTUP_DISCOVERY"] = savedDiscovery
      if (savedBridgeLog === undefined) delete process.env["ND_BRIDGE_LOG"]
      else process.env["ND_BRIDGE_LOG"] = savedBridgeLog
    }
  })

  test("Issue 4: unified doctor host posture, consistent opencode.verdict across JSON/Markdown, no raw error leaks, and platform-aware Linux agy + Copilot next steps", async () => {
    const { active, nextPatch, nextMinor } = activeHostBaseline()
    expect(classifyHostOpenCodePosture("opencode v2.6.6")).toEqual({
      detected: "2.6.6",
      supported: true,
      status: "supported",
      verdict: "consistent",
      range: ">=2.1.4 <3",
    })
    expect(classifyHostOpenCodePosture(`opencode v${active}`)).toEqual({
      detected: active,
      supported: true,
      status: "supported",
      verdict: "consistent",
      range: ">=2.1.4 <3",
    })
    expect(classifyHostOpenCodePosture("2.6.6-rc.1")).toMatchObject({ detected: "2.6.6-rc.1", supported: true, status: "supported", verdict: "consistent" })
    expect(classifyHostOpenCodePosture("2.4.6-rc.1")).toMatchObject({ detected: "2.4.6-rc.1", supported: true, status: "supported", verdict: "consistent" })
    expect(classifyHostOpenCodePosture(`${active}-rc.1`)).toMatchObject({ detected: `${active}-rc.1`, supported: true, status: "supported", verdict: "consistent" })
    expect(classifyHostOpenCodePosture(`${nextPatch}-rc.1`)).toMatchObject({ detected: `${nextPatch}-rc.1`, supported: true, status: "supported", verdict: "newer" })
    expect(classifyHostOpenCodePosture(`opencode v${nextMinor}`)).toMatchObject({ detected: nextMinor, supported: true, status: "supported", verdict: "newer" })
    expect(classifyHostOpenCodePosture("2.1.4-0a1b2c3")).toMatchObject({ detected: "2.1.4-0a1b2c3", supported: false, status: "unsupported", verdict: "mismatch" })
    expect(classifyHostOpenCodePosture("2.1.4-beta.1")).toMatchObject({ detected: "2.1.4-beta.1", supported: false, status: "unsupported", verdict: "mismatch" })
    expect(classifyHostOpenCodePosture("3.0.0-rc.1")).toMatchObject({ detected: "3.0.0-rc.1", supported: false, status: "unsupported", verdict: "mismatch" })
    expect(classifyHostOpenCodePosture("unknown")).toEqual({ detected: null, supported: false, status: "missing", verdict: "unverified", range: ">=2.1.4 <3" })
    expect(classifyHostOpenCodePosture("")).toEqual({ detected: null, supported: false, status: "missing", verdict: "unverified", range: ">=2.1.4 <3" })
    expect(classifyHostOpenCodePosture("Error: RAW_SECRET_LEAK_123 /Users/alice")).toEqual({
      detected: null,
      supported: false,
      status: "unsupported",
      verdict: "mismatch",
      range: ">=2.1.4 <3",
    })
    expect(classifyHostOpenCodePosture("2.6.6\n## InjectedHeading")).toEqual({
      detected: null,
      supported: false,
      status: "unsupported",
      verdict: "mismatch",
      range: ">=2.1.4 <3",
    })

    // conflict-diagnostics declares and renders opencode.verdict in both JSON and Markdown
    const newerDiag = buildRedactedDiagnosticsReport({
      package: { name: "hmoc-steward-acp", version: "0.8.1" },
      host: { platform: "linux", arch: "x64", target: "linux-x64", isWsl: false, nodeVersion: "24.0.0", bunVersion: "1.5.0" },
      opencode: {
        resolved: "/usr/bin/opencode",
        detected: "2.6.7-rc.1",
        supported: true,
        range: ">=2.1.4 <3",
        status: "supported",
        verdict: "newer",
        desktop: { status: "unknown", reason: "test", apps: [] },
      },
      harnesses: [],
    })
    expect(newerDiag.opencode.verdict).toBe("newer")
    expect(formatRedactedDiagnosticsMarkdown(newerDiag)).toContain("status=supported verdict=newer version=2.6.7-rc.1")

    // In-session hmoc_steward_doctor JSON + /acp-doctor Markdown across opencode prefix, newer, malformed (no raw error leak), Linux agy, and Copilot variants
    const dir = mkdtempSync(join(tmpdir(), "t62c-doctor-posture-"))
    trackedDirs.push(dir)
    const execCtx = { sessionID: "ses_doc_posture", signal: new AbortController().signal, agent: "build" }

    const verifyPosture = async (
      hostVersion: string,
      expected: {
        readonly reportHost: string
        readonly status: string
        readonly verdict: string
        readonly detected: string | null
        readonly forbidRaw?: string
      },
    ): Promise<void> => {
      const host = pluginHostDouble({ directory: dir })
      const regs = await registerOnboardingSurfaces(
        host.context,
        makeDirectDoctorDeps({ projectDir: dir, hostVersion, platform: "linux", arch: "x64" }),
      )
      cleanups.push(async () => { for (const r of regs) await r.dispose() })
      const toolOut = asPlainRecord((await host.tools.get("hmoc_steward_doctor")!.execute({}, execCtx)).output)!
      expect(toolOut["hostVersion"]).toBe(expected.reportHost)
      const diag = asPlainRecord(toolOut["diagnostics"])!
      const opencode = asPlainRecord(diag["opencode"])!
      expect(opencode).toMatchObject({
        detected: expected.detected,
        status: expected.status,
        verdict: expected.verdict,
      })

      await host.commands.get("acp-doctor")!.execute({ sessionID: "ses_doc_cmd", prompt: { text: "" }, delivery: "steer" })
      const synthetic = host.synthetics.at(-1)!
      expect(synthetic.resume).toBe(false)
      expect(synthetic.text).toContain(`status=${expected.status} verdict=${expected.verdict}`)
      const jsonMatch = /```json\n([\s\S]*?)\n```$/.exec(synthetic.text)
      expect(jsonMatch).not.toBeNull()
      const embedded = asPlainRecord(JSON.parse(jsonMatch![1]!))!
      expect(asPlainRecord(embedded["opencode"])?.["verdict"]).toBe(expected.verdict)
      if (expected.forbidRaw !== undefined) {
        expect(JSON.stringify(toolOut)).not.toContain(expected.forbidRaw)
        expect(synthetic.text).not.toContain(expected.forbidRaw)
      }
    }

    await verifyPosture("opencode v2.6.6", { reportHost: "2.6.6", status: "supported", verdict: "consistent", detected: "2.6.6" })
    await verifyPosture("2.6.6-rc.1", { reportHost: "2.6.6-rc.1", status: "supported", verdict: "consistent", detected: "2.6.6-rc.1" })
    await verifyPosture(`opencode v${active}`, { reportHost: active, status: "supported", verdict: "consistent", detected: active })
    await verifyPosture(`${active}-rc.1`, { reportHost: `${active}-rc.1`, status: "supported", verdict: "consistent", detected: `${active}-rc.1` })
    await verifyPosture(`${nextPatch}-rc.1`, { reportHost: `${nextPatch}-rc.1`, status: "supported", verdict: "newer", detected: `${nextPatch}-rc.1` })
    await verifyPosture("unknown", { reportHost: "unknown", status: "missing", verdict: "unverified", detected: null })
    await verifyPosture("Error: RAW_INTERNAL_HOST_STACK_777", {
      reportHost: "unparsed",
      status: "unsupported",
      verdict: "mismatch",
      detected: null,
      forbidRaw: "RAW_INTERNAL_HOST_STACK_777",
    })

    // Platform-aware Linux agy and Copilot variant next steps derived from profiles (zero vendor-ID branching)
    const linuxAgyNext = nextSafeCommandFor({
      profile: antigravityProfile,
      binaryPath: null,
      authStatus: "unknown",
      collided: false,
      enabled: true,
      runtimeVariant: undefined,
      platform: "linux",
      arch: "x64",
    })
    expect(linuxAgyNext).toContain("agy acp")
    expect(linuxAgyNext).toContain("AGY_ACP_BIN")
    expect(linuxAgyNext).toContain("harnesses.antigravity.bin")
    expect(linuxAgyNext).toMatch(/no linux managed fallback/i)
    expect(linuxAgyNext).toContain("agy acp --login")

    const darwinAgyNext = nextSafeCommandFor({
      profile: antigravityProfile,
      binaryPath: null,
      authStatus: "unknown",
      collided: false,
      enabled: true,
      runtimeVariant: undefined,
      platform: "darwin",
      arch: "arm64",
    })
    expect(darwinAgyNext).not.toMatch(/no darwin managed fallback/i)

    const copilotCliNext = nextSafeCommandFor({
      profile: githubCopilotProfile,
      binaryPath: null,
      authStatus: "unknown",
      collided: false,
      enabled: true,
      runtimeVariant: "cli",
      platform: "linux",
      arch: "x64",
    })
    expect(copilotCliNext).toContain("@github/copilot@")
    expect(copilotCliNext).toContain("COPILOT_ACP_BIN")
    expect(copilotCliNext).toContain("harnesses.github-copilot.bin")
    expect(copilotCliNext).toContain("copilot login")

    const copilotLsNext = nextSafeCommandFor({
      profile: githubCopilotProfile,
      binaryPath: null,
      authStatus: "unknown",
      collided: false,
      enabled: true,
      runtimeVariant: "language-server",
      platform: "linux",
      arch: "x64",
    })
    expect(copilotLsNext).toContain("@github/copilot-language-server@")
    expect(copilotLsNext).toContain("COPILOT_ACP_BIN")
    expect(copilotLsNext).toContain("copilot login")

    // formatMissingHarnessHint stays variant-aware for Copilot and platform-aware for Linux agy
    expect(formatMissingHarnessHint("antigravity", "linux")).toContain("Linux has no per-member managed fallback")
    expect(formatMissingHarnessHint("github-copilot", "linux", "copilot-language-server")).toContain("@github/copilot-language-server")
    expect(formatMissingHarnessHint("github-copilot", "linux", "copilot")).toContain("@github/copilot")
    expect(formatMissingHarnessHint("github-copilot", "linux", "copilot")).toContain("copilot login")

    // Preserve T61 missing vs unchecked on collided harness
    const collidedHost = pluginHostDouble({ directory: dir })
    const collidedRegs = await registerOnboardingSurfaces(
      collidedHost.context,
      makeDirectDoctorDeps({
        projectDir: dir,
        hostVersion: "opencode v2.6.6",
        platform: "linux",
        arch: "x64",
        collidedOwners: new Map([["devin", "npm:external-devin"]]),
      }),
    )
    cleanups.push(async () => { for (const r of collidedRegs) await r.dispose() })
    await collidedHost.commands.get("acp-doctor")!.execute({ sessionID: "ses_col", prompt: { text: "" }, delivery: "steer" })
    const colMd = collidedHost.synthetics.at(-1)!.text
    expect(colMd).toContain("status=supported verdict=consistent")
    expect(colMd).toContain("binary=unchecked")
    expect(colMd).toContain("binary=missing")
  })

  test("Antigravity dynamic sign-in instructions (GUI + OAuth) show isolated account flags, managed server GEMINI_HOME, and Windows shell syntax while preserving Linux diagnostics", async () => {
    expect(antigravityProfile.signInAction?.instructions).toBeUndefined()
    expect(antigravityProfile.supplyChain?.unverifiedDownloadRefusal).toContain("CS-SEC-03")
    expect(antigravityProfile.supplyChain?.unverifiedDownloadRefusal).toContain("agy acp")
    expect(antigravityProfile.supplyChain?.unverifiedDownloadRefusal).toContain("AGY_ACP_BIN")
    expect(antigravityProfile.supplyChain?.unverifiedDownloadRefusal).toContain("harnesses.antigravity.bin")

    const renderGuiSignIn = async (opts: {
      readonly platform: "linux" | "darwin" | "win32"
      readonly bin: string
      readonly methodId: "command" | "external"
    }) => {
      const isWin = opts.platform === "win32"
      const homedir = isWin ? "C:\\Users\\tester" : opts.platform === "darwin" ? "/Users/tester" : "/home/tester"
      const accountsRoot = isWin ? "C:\\Users\\tester\\steward-accounts" : `${homedir}/steward-accounts`
      const cwd = isWin ? "C:\\Users\\tester\\repo" : `${homedir}/repo`
      const osEnv = resolveCrossOsEnv({
        platform: opts.platform,
        arch: "x64",
        homedir,
        env: isWin
          ? { USERPROFILE: homedir, APPDATA: `${homedir}\\AppData\\Roaming`, LOCALAPPDATA: `${homedir}\\AppData\\Local` }
          : { HOME: homedir },
      })
      const storage = hostStorage()
      const settingsStore = createProviderSettingsStore({
        storage: { ...storage, lockScope: PLUGIN_ID },
        osEnv,
        activeProjectDirectory: cwd,
        knownHarnessIds: [antigravityProfile.id],
        secretStore: createMemorySecretStore(),
      })
      const oauth = createOAuthIntegrationController({
        profiles: [antigravityProfile],
        storage,
        settingsStore,
        cwd,
        accountsRoot,
        osEnv,
        fs: { mkdir: async () => {}, rm: async () => {}, writeFile: async () => {} },
        resolveBinary: () => opts.bin,
        onAuthChanged: async () => {},
        probeManualAuth: async () => {},
      })
      cleanups.push(() => oauth.dispose())

      let startResult: Awaited<ReturnType<typeof oauth.start>> | undefined
      const gui = mountPsychoscriptGui({
        rpc: {
          "providers.list": async () => ({
            hostLabel: "fixture",
            lastCheckedAt: null,
            capabilities: { canAddHarness: false, canApplyUpdate: false, canUpdateFromSource: false },
            providers: [
              {
                harnessId: "antigravity",
                providerId: "antigravity",
                displayName: "Antigravity",
                version: "1.5.24",
                enabled: true,
                binaryPath: null,
                detectedBinaryPath: opts.bin,
                bridgeMode: true,
                authKind: "command",
                authStatus: "signed-out",
                accounts: [],
                env: [],
                updateState: { status: "idle" },
              },
            ],
          }),
          "providers.permissions.listDenies": async () => ({ denies: [] }),
          "providers.auth.start": async (input: unknown) => {
            const rec = asPlainRecord(input) ?? {}
            const methodId = typeof rec["methodId"] === "string" ? rec["methodId"] : opts.methodId
            startResult = await oauth.start({
              harnessId: "antigravity",
              methodId,
              isolatedProfile: rec["isolatedProfile"] !== false,
            })
            return startResult
          },
        },
      })
      gui.render()
      await gui.flush()
      const ready = gui.render()
      await gui.changeSelect(ready, "Sign-in method", opts.methodId)
      const selected = gui.render()
      await gui.press(selected, "Connect")
      await gui.flush()
      const displayed = nodeText(gui.render())
      return { startResult: startResult!, displayed }
    }

    // 1. Isolated account CLI flags on Linux/POSIX (command + external modes)
    for (const methodId of ["command", "external"] as const) {
      const linuxCli = await renderGuiSignIn({ platform: "linux", bin: "/usr/local/bin/agy", methodId })
      expect(linuxCli.startResult.instructions, methodId).toContain("/usr/local/bin/agy acp --gemini-dir /home/tester/steward-accounts/antigravity/acct_")
      expect(linuxCli.startResult.instructions, methodId).toContain("--app-data-dir antigravity-acp --login")
      expect(linuxCli.startResult.instructions, methodId).toContain(linuxCli.startResult.copyCommand!)
      expect(linuxCli.startResult.instructions, methodId).not.toContain("on Linux, install")
      expect(linuxCli.displayed, methodId).toContain(linuxCli.startResult.instructions!)
    }

    // 2. Managed server GEMINI_HOME on POSIX (agy_acp_server.par)
    const managedPosix = await renderGuiSignIn({
      platform: "darwin",
      bin: "/opt/managed/agy_acp_server.par",
      methodId: "command",
    })
    expect(managedPosix.startResult.instructions).toContain("GEMINI_HOME=/Users/tester/steward-accounts/antigravity/acct_")
    expect(managedPosix.startResult.instructions).toContain("AGY_ACP_FORCE_FILE_STORAGE=1")
    expect(managedPosix.startResult.instructions).toContain("/opt/managed/agy_acp_server.par --login")
    expect(managedPosix.startResult.instructions).not.toContain("agy acp --login")
    expect(managedPosix.startResult.instructions).not.toContain("Keychain")
    expect(managedPosix.displayed).toContain(managedPosix.startResult.instructions!)

    // 3. Windows shell syntax (PowerShell + cmd.exe) for isolated agy.exe and managed agy_acp_server.exe
    const winCli = await renderGuiSignIn({
      platform: "win32",
      bin: "C:\\Users\\tester\\AppData\\Local\\agy\\bin\\agy.exe",
      methodId: "command",
    })
    expect(winCli.startResult.instructions).toContain("Run in PowerShell:")
    expect(winCli.startResult.instructions).toContain("or in cmd.exe:")
    expect(winCli.startResult.instructions).toContain("$env:APPDATA=")
    expect(winCli.startResult.instructions).toContain('set "APPDATA=')
    expect(winCli.startResult.instructions).toContain("--gemini-dir")
    expect(winCli.startResult.instructions).toContain("--app-data-dir")
    expect(winCli.startResult.instructions).toContain("antigravity-acp")
    expect(winCli.startResult.instructions).toContain("--login")
    expect(winCli.displayed).toContain(winCli.startResult.instructions!)

    const winManaged = await renderGuiSignIn({
      platform: "win32",
      bin: "C:\\Users\\tester\\AppData\\Local\\steward\\agy_acp_server.exe",
      methodId: "command",
    })
    expect(winManaged.startResult.instructions).toContain("Run in PowerShell:")
    expect(winManaged.startResult.instructions).toContain("or in cmd.exe:")
    expect(winManaged.startResult.instructions).toContain("$env:GEMINI_HOME='C:\\Users\\tester\\steward-accounts\\antigravity\\acct_")
    expect(winManaged.startResult.instructions).toContain("$env:AGY_ACP_FORCE_FILE_STORAGE='1'")
    expect(winManaged.startResult.instructions).toContain('set "GEMINI_HOME=C:\\Users\\tester\\steward-accounts\\antigravity\\acct_')
    expect(winManaged.startResult.instructions).toContain('set "AGY_ACP_FORCE_FILE_STORAGE=1"')
    expect(winManaged.startResult.instructions).toContain("agy_acp_server.exe")
    expect(winManaged.startResult.instructions).toContain("--login")
    expect(winManaged.startResult.instructions).not.toContain("acp --login")
    expect(winManaged.displayed).toContain(winManaged.startResult.instructions!)
  })
})
