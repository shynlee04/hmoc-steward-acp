import { afterEach, describe, expect, test } from "bun:test"
import {
  accessSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  resolveCrossOsEnv,
  type PlatformIo,
  type StatLike,
} from "../src/cross-os-platform"
import { catalogEvidenceKey } from "../src/acp-session-core"
import { registerStewardProviderRpc } from "../src/delegation/provider-rpc"
import { prepareProfileEngine } from "../src/engine-launch"
import { antigravityManagedRoot, antigravityProfile, resolveAntigravityBinaryName } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  RUNTIME_PROFILES,
  type HarnessProfile,
} from "../src/harness-profile"
import { createAccountDirOps } from "../src/opencode/account-dir-ops"
import {
  addOrActivateAccount,
  resolveIsolatedAccountMount,
  type OAuthBinaryKind,
} from "../src/opencode/harness-auth-state"
import { createNativeIntegrationBridge } from "../src/opencode/native-integration-bridge"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { probeManualAccountAuth, resolveManualSignInCommand } from "../src/opencode/oauth-login-probe"
import { executeProfileSignOut } from "../src/opencode/oauth-signout"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"
import { testToken } from "./support/test-tokens"

const REPO_ROOT = join(import.meta.dirname, "..")
const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const memoryStorage = (): {
  readonly map: Map<string, unknown>
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
} => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key: string) => map.get(key),
    set: async (key: string, value: unknown) => {
      map.set(key, value)
    },
  }
}

const makeFakeFileStat = (size: number, mode = 0o100755): StatLike => ({
  isFile: () => true,
  isDirectory: () => false,
  isSymbolicLink: () => false,
  isFIFO: () => false,
  isSocket: () => false,
  isBlockDevice: () => false,
  isCharacterDevice: () => false,
  mode,
  size,
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP-V2-36: Profile-owned auth consolidation", () => {
  test("all 5 profiles own signInAction, signOutAction, signInLabel, mountLayout, and claude cliCompanion with zero per-harness branches in auth seams", async () => {
    for (const profile of RUNTIME_PROFILES) {
      expect(profile.signInAction).toBeDefined()
      expect(profile.signOutAction).toBeDefined()
      expect(profile.accountIsolation?.canonicalEnvVar).toBeTruthy()
      expect(profile.accountIsolation?.signInLabel).toBeTruthy()
      expect(profile.accountIsolation?.mountLayout).toBeDefined()
    }

    expect(claudeAcpProfile.launch.cliCompanion?.command).toBe("claude")
    expect(claudeAcpProfile.launch.cliCompanion?.homeFallback?.length).toBeGreaterThan(0)
    expect(antigravityProfile.launch.cliCompanion).toEqual({ command: "agy" })

    expect(await resolveManualSignInCommand(devinProfile, "/opt/bin/devin", "darwin")).toEqual(["/opt/bin/devin", "auth", "login"])
    expect(await resolveManualSignInCommand(claudeAcpProfile, "/opt/bin/claude-agent-acp", "darwin")).toEqual(["claude", "auth", "login"])
    expect(await resolveManualSignInCommand(antigravityProfile, "/opt/bin/agy", "darwin")).toEqual(["/opt/bin/agy", "acp", "--login"])
    expect(await resolveManualSignInCommand(antigravityProfile, "/opt/bin/agy_acp_server.par", "darwin")).toEqual(["/opt/bin/agy_acp_server.par", "--login"])
    expect(await resolveManualSignInCommand(cursorProfile, "/opt/bin/cursor-agent", "darwin")).toEqual(["/opt/bin/cursor-agent", "login"])
    expect(await resolveManualSignInCommand(githubCopilotProfile, "/opt/bin/copilot", "darwin")).toEqual(["/opt/bin/copilot", "login"])
    expect(await resolveManualSignInCommand(githubCopilotProfile, null, "darwin")).toEqual(["npx", "-y", `@github/copilot@${githubCopilotProfile.launch.acpVersion}`, "login"])

    // A 6th profile resolves sign-in command, integration label, and mount layout with zero auth-module edits.
    const sixthProfile: HarnessProfile = {
      ...devinProfile,
      id: "sixth-harness",
      provider: "sixth-harness",
      launch: {
        ...devinProfile.launch,
        envOverride: "SIXTH_BIN",
        defaultCommand: "sixth-cli",
        cliCompanion: { command: "sixth-companion" },
      },
      accountIsolation: {
        canonicalEnvVar: "SIXTH_API_KEY",
        envVars: ["SIXTH_API_KEY"],
        populateEnvVars: ["SIXTH_API_KEY", "SIXTH_ALT_KEY"],
        signInLabel: "sixth-companion login",
        mountLayout: {
          requiredSubdirs: [],
          classifyBinaryVariant: () => "default",
          resolveMount: ({ accountDir }) => ({ ok: true, env: { SIXTH_CONFIG_DIR: accountDir }, extraArgs: [] }),
        },
      },
      signInAction: { target: { kind: "cli-companion" }, args: ["login", "--device"] },
      signOutAction: { kind: "cli", target: { kind: "cli-companion" }, args: ["logout"], isolatedOnly: true },
    }
    expect(await resolveManualSignInCommand(sixthProfile, "/opt/bin/sixth-acp", "linux")).toEqual([
      "sixth-companion",
      "login",
      "--device",
    ])

    const loginProbeSrc = readFileSync(join(REPO_ROOT, "src/opencode/oauth-login-probe.ts"), "utf8")
    const bridgeSrc = readFileSync(join(REPO_ROOT, "src/opencode/native-integration-bridge.ts"), "utf8")
    const authStateSrc = readFileSync(join(REPO_ROOT, "src/opencode/harness-auth-state.ts"), "utf8")
    const accountDirOpsSrc = readFileSync(join(REPO_ROOT, "src/opencode/account-dir-ops.ts"), "utf8")
    const launchCacheSrc = readFileSync(join(REPO_ROOT, "src/delegation/account-launch-cache.ts"), "utf8")

    expect(loginProbeSrc).not.toMatch(/\b(?:profile\.id|harnessId)\s*===/)
    expect(bridgeSrc).not.toContain("externalLoginLabel")
    expect(bridgeSrc).not.toContain("apiKeyEnvFor")
    expect(bridgeSrc).not.toMatch(/\b(?:profile\.id|harnessId)\s*===\s*"(?:claude-acp|cursor|github-copilot|devin)"/)
    expect(authStateSrc).not.toMatch(/\bharnessId\s*===/)
    expect(accountDirOpsSrc).not.toContain("XDG_SUBDIR_HARNESSES")
    expect(launchCacheSrc).not.toContain('harnessId === "cursor"')
  })

  test("executes real isolated-env vendor CLI sign-out, skips api-key and global accounts, and preserves Darwin Antigravity Keychain", async () => {
    const dir = scratchDir("acp36-signout-")
    const binDir = join(dir, "bin")
    const accountsRoot = join(dir, "accounts")
    mkdirSync(binDir, { recursive: true })

    const writeLogoutProbe = (name: string, logFile: string, captureVars: readonly string[]): string => {
      const target = join(binDir, name)
      const body = `#!${process.execPath}
import { appendFileSync } from "node:fs";
const envOut = {};
for (const k of ${JSON.stringify(captureVars)}) {
  envOut[k] = process.env[k] ?? null;
}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), env: envOut }) + "\\n");
`
      writeFileSync(target, body, { mode: 0o755 })
      chmodSync(target, 0o755)
      return target
    }

    const devinLog = join(dir, "devin-logout.jsonl")
    const claudeLog = join(dir, "claude-logout.jsonl")
    const grokLog = join(dir, "grok-logout.jsonl")
    const copilotLog = join(dir, "copilot-logout.jsonl")

    const devinBin = writeLogoutProbe("devin", devinLog, ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "WINDSURF_API_KEY", "DEVIN_API_KEY"])
    const claudeAgentBin = writeLogoutProbe("claude-agent-acp", join(dir, "claude-acp.jsonl"), ["CLAUDE_CONFIG_DIR"])
    writeLogoutProbe("claude", claudeLog, ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY"])
    const grokBin = writeLogoutProbe("grok", grokLog, ["CURSOR_CONFIG_DIR", "GROK_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XAI_API_KEY", "CURSOR_API_KEY"])
    const copilotBin = writeLogoutProbe("copilot", copilotLog, ["COPILOT_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "COPILOT_GITHUB_TOKEN"])

    const storage = memoryStorage()
    const baseEnv: Record<string, string> = {
      PATH: binDir,
      HOME: dir,
      WINDSURF_API_KEY: testToken("ambient-", "windsurf"),
      DEVIN_API_KEY: testToken("ambient-", "devin"),
      ANTHROPIC_API_KEY: testToken("ambient-", "anthropic"),
      XAI_API_KEY: testToken("ambient-", "xai"),
      CURSOR_API_KEY: testToken("ambient-", "cursor"),
      COPILOT_GITHUB_TOKEN: testToken("ambient-", "copilot"),
    }
    const osEnv = resolveCrossOsEnv({ platform: "linux", arch: "x64", homedir: dir, env: baseEnv })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })

    const binMap: Record<string, string> = {
      devin: devinBin,
      "claude-acp": claudeAgentBin,
      cursor: grokBin,
      "github-copilot": copilotBin,
      antigravity: "/opt/bin/agy",
    }
    const acpLogoutArgvs: Array<readonly string[]> = []
    const oauth = createOAuthIntegrationController({
      profiles: RUNTIME_PROFILES,
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot,
      osEnv,
      baseEnv,
      resolveBinary: (id) => binMap[id] ?? null,
      onAuthChanged: async () => {},
      runAcpLogout: async ({ argv }) => {
        acpLogoutArgvs.push(argv)
      },
    })
    cleanups.push(() => oauth.dispose())

    const seedIsolatedCli = async (harnessId: string, accountId: string, oauthBinaryKind: OAuthBinaryKind, withDir = true) => {
      if (withDir) {
        const dirOps = createAccountDirOps({ osEnv, accountsRoot, caller: "test-signout" })
        await dirOps.ensureIsolatedAccountDir(harnessId, accountId)
      }
      await addOrActivateAccount(storage, harnessId, {
        accountId,
        label: accountId,
        recordedAt: "2026-12-09T00:00:00Z",
        ...(withDir ? { accountDir: accountId } : {}),
        oauthBinaryKind,
        ownership: { kind: "steward-local" },
      })
    }

    // 1. Real isolated vendor CLI logouts execute with mount env & stripped ambient vendor keys.
    await seedIsolatedCli("devin", "acct_devin_1", "vendor-cli")
    await seedIsolatedCli("claude-acp", "acct_claude_1", "vendor-cli")
    await seedIsolatedCli("cursor", "acct_cursor_1", "vendor-cli")
    await seedIsolatedCli("github-copilot", "acct_copilot_1", "vendor-cli")

    await oauth.logout({ harnessId: "devin", accountId: "acct_devin_1" })
    await oauth.logout({ harnessId: "claude-acp", accountId: "acct_claude_1" })
    await oauth.logout({ harnessId: "cursor", accountId: "acct_cursor_1" })
    await oauth.logout({ harnessId: "github-copilot", accountId: "acct_copilot_1" })

    const devinEntry: unknown = JSON.parse(readFileSync(devinLog, "utf8").trim())
    expect(devinEntry).toEqual({
      argv: ["auth", "logout"],
      env: {
        XDG_CONFIG_HOME: join(accountsRoot, "devin", "acct_devin_1", "config"),
        XDG_DATA_HOME: join(accountsRoot, "devin", "acct_devin_1", "data"),
        WINDSURF_API_KEY: null,
        DEVIN_API_KEY: null,
      },
    })
    expect(existsSync(join(accountsRoot, "devin", "acct_devin_1"))).toBe(false)

    const claudeEntry: unknown = JSON.parse(readFileSync(claudeLog, "utf8").trim())
    expect(claudeEntry).toEqual({
      argv: ["auth", "logout"],
      env: {
        CLAUDE_CONFIG_DIR: join(accountsRoot, "claude-acp", "acct_claude_1"),
        ANTHROPIC_API_KEY: null,
      },
    })

    const grokEntry: unknown = JSON.parse(readFileSync(grokLog, "utf8").trim())
    expect(grokEntry).toEqual({
      argv: ["logout"],
      env: {
        CURSOR_CONFIG_DIR: join(accountsRoot, "cursor", "acct_cursor_1"),
        GROK_HOME: join(accountsRoot, "cursor", "acct_cursor_1"),
        XDG_CONFIG_HOME: join(accountsRoot, "cursor", "acct_cursor_1", "config"),
        XDG_DATA_HOME: join(accountsRoot, "cursor", "acct_cursor_1", "data"),
        XAI_API_KEY: null,
        CURSOR_API_KEY: null,
      },
    })

    const copilotEntry: unknown = JSON.parse(readFileSync(copilotLog, "utf8").trim())
    expect(copilotEntry).toEqual({
      argv: ["logout"],
      env: {
        COPILOT_HOME: join(accountsRoot, "github-copilot", "acct_copilot_1"),
        XDG_CONFIG_HOME: join(accountsRoot, "github-copilot", "acct_copilot_1", "config"),
        XDG_DATA_HOME: join(accountsRoot, "github-copilot", "acct_copilot_1", "data"),
        COPILOT_GITHUB_TOKEN: null,
      },
    })

    // 2. api-key accounts and non-isolated (accountDir: undefined) accounts NEVER invoke CLI logout.
    await seedIsolatedCli("devin", "acct_devin_key", "api-key", true)
    await seedIsolatedCli("devin", "acct_devin_global", "external", false)
    await oauth.logout({ harnessId: "devin", accountId: "acct_devin_key" })
    await oauth.logout({ harnessId: "devin", accountId: "acct_devin_global" })
    expect(readFileSync(devinLog, "utf8").trim().split("\n")).toHaveLength(1)

    // 3. Darwin Antigravity preserves macOS Keychain (skips runAcpLogout), while Linux runs it.
    const darwinDir = join(dir, "darwin-accounts")
    const darwinStorage = memoryStorage()
    const darwinOsEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: dir, env: { PATH: "" } })
    const darwinAcpLogouts: Array<readonly string[]> = []
    const darwinOauth = createOAuthIntegrationController({
      profiles: [antigravityProfile],
      storage: darwinStorage,
      settingsStore: createProviderSettingsStore({ storage: darwinStorage, secretStore: createMemorySecretStore(), osEnv: darwinOsEnv }),
      cwd: dir,
      accountsRoot: darwinDir,
      osEnv: darwinOsEnv,
      fs: { mkdir: async () => {}, rm: async () => {} },
      resolveBinary: () => "/opt/bin/agy",
      onAuthChanged: async () => {},
      runAcpLogout: async ({ argv }) => { darwinAcpLogouts.push(argv) },
    })
    cleanups.push(() => darwinOauth.dispose())
    await addOrActivateAccount(darwinStorage, "antigravity", {
      accountId: "acct_agy_darwin",
      label: "Darwin Agy",
      recordedAt: "2026-12-09T00:00:00Z",
      accountDir: "acct_agy_darwin",
      oauthBinaryKind: "agy-cli",
      ownership: { kind: "steward-local" },
    })
    await darwinOauth.logout({ harnessId: "antigravity", accountId: "acct_agy_darwin" })
    expect(darwinAcpLogouts).toEqual([])

    await seedIsolatedCli("antigravity", "acct_agy_linux", "agy-cli", true)
    await oauth.logout({ harnessId: "antigravity", accountId: "acct_agy_linux" })
    expect(acpLogoutArgvs).toHaveLength(1)
    expect(acpLogoutArgvs[0]).toContain("--gemini-dir")
  })

  test("probeManualAccountAuth applies Linux CA bundle injection, win32 cmd.exe validation, and managed integrity refusal via prepareProfileEngine", async () => {
    const dir = scratchDir("acp36-probe-engine-")
    const caOut = join(dir, "ca-env.json")
    const peerBin = join(dir, "devin")
    writeFileSync(
      peerBin,
      `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(caOut)}, JSON.stringify({
  SSL_CERT_FILE: process.env.SSL_CERT_FILE ?? null,
  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? null,
}));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "probe-ca-ok" } }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    )
    chmodSync(peerBin, 0o755)

    // 1. Linux CA bundle injection via osTarget.io
    const fakeCaPath = "/etc/ssl/certs/ca-certificates.crt"
    const linuxCaIo: PlatformIo = {
      lstat: (target) => (target === fakeCaPath ? makeFakeFileStat(128, 0o100644) : lstatSync(target)),
      stat: (target) => (target === fakeCaPath ? makeFakeFileStat(128, 0o100644) : statSync(target)),
      access: (target, mode) => {
        if (target === fakeCaPath) return
        accessSync(target, mode)
      },
      readHead: (target, bytes) => readFileSync(target).subarray(0, bytes),
      readFile: (target) => readFileSync(target),
      realpath: (target) => realpathSync(target),
    }
    const linuxOsEnv = resolveCrossOsEnv({ platform: "linux", arch: "x64", homedir: dir, env: { PATH: dir } })
    await probeManualAccountAuth({
      profile: devinProfile,
      resolvedBin: peerBin,
      cwd: dir,
      osEnv: linuxOsEnv,
      baseEnv: { PATH: dir },
      settingsEnv: {},
      oauthBinaryKind: "vendor-cli",
      osTarget: { platform: "linux", arch: "x64", homedir: dir, io: linuxCaIo },
    })
    const capturedCa: unknown = JSON.parse(readFileSync(caOut, "utf8"))
    expect(capturedCa).toEqual({
      SSL_CERT_FILE: fakeCaPath,
      NODE_EXTRA_CA_CERTS: fakeCaPath,
    })

    // 2. Win32-shaped cmd.exe commandProcessor validation & failure propagation
    const mzHeader = new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
    const cmdExe = "C:\\Windows\\System32\\cmd.exe"
    const winWrapper = "C:\\bin\\devin.cmd"
    const cmdBytes = new TextEncoder().encode("@echo off\r\n")
    const winFilesPresent = new Map<string, Uint8Array>([
      [winWrapper, cmdBytes],
      [cmdExe, mzHeader],
    ])
    const makeWinIo = (files: ReadonlyMap<string, Uint8Array>): PlatformIo => {
      const missingErr = (target: string, code: string) => Object.assign(new Error(`${code}: ${target}`), { code })
      return {
        lstat: (target) => {
          const bytes = files.get(target)
          if (bytes === undefined) throw missingErr(target, "ENOENT")
          return makeFakeFileStat(bytes.length)
        },
        stat: (target) => {
          const bytes = files.get(target)
          if (bytes === undefined) throw missingErr(target, "ENOENT")
          return makeFakeFileStat(bytes.length)
        },
        access: (target) => {
          if (!files.has(target)) throw missingErr(target, "EACCES")
        },
        readHead: (target, bytes) => (files.get(target) ?? new Uint8Array()).subarray(0, bytes),
        readFile: (target) => {
          const bytes = files.get(target)
          if (bytes === undefined) throw missingErr(target, "ENOENT")
          return bytes
        },
        realpath: (target) => target,
      }
    }
    const winEnv = resolveCrossOsEnv({
      platform: "win32",
      arch: "x64",
      homedir: "C:\\Users\\dev",
      env: { PATH: "C:\\bin", ComSpec: cmdExe, SystemRoot: "C:\\Windows" },
    })
    const preparedWin = prepareProfileEngine(devinProfile, winWrapper, winEnv.env)({
      cwd: "C:\\Repo",
      events: {},
      osTarget: { platform: "win32", arch: "x64", homedir: "C:\\Users\\dev", io: makeWinIo(winFilesPresent) },
    })
    expect(preparedWin.commandProcessor).toBe(cmdExe)

    const winFilesMissingCmd = new Map<string, Uint8Array>([[winWrapper, cmdBytes]])
    await expect(
      probeManualAccountAuth({
        profile: devinProfile,
        resolvedBin: winWrapper,
        cwd: "C:\\Repo",
        osEnv: winEnv,
        baseEnv: { PATH: "C:\\bin", ComSpec: cmdExe, SystemRoot: "C:\\Windows" },
        settingsEnv: {},
        oauthBinaryKind: "vendor-cli",
        osTarget: { platform: "win32", arch: "x64", homedir: "C:\\Users\\dev", io: makeWinIo(winFilesMissingCmd) },
      }),
    ).rejects.toThrow(/devin: sign-in verification failed \(.*command processor.*\); complete login in your terminal and try again/)

    // 3. verifyManagedLaunchTarget integrity failure propagates through prepareProfileEngine & probeManualAccountAuth
    const dataRoot = join(dir, "xdg-data")
    const managedEnv: Record<string, string> = { PATH: "", HOME: dir, XDG_DATA_HOME: dataRoot }
    const managedRoot = antigravityManagedRoot(managedEnv, "darwin", dir, "arm64")
    const managedBin = join(managedRoot, resolveAntigravityBinaryName("darwin"))
    const companionBin = join(managedRoot, "localharness_external")
    mkdirSync(managedRoot, { recursive: true })
    writeFileSync(managedBin, "#!/bin/sh\necho tampered\n", { mode: 0o755 })
    writeFileSync(companionBin, "#!/bin/sh\necho tampered-companion\n", { mode: 0o755 })
    const darwinOsEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: dir, env: managedEnv })

    await expect(
      probeManualAccountAuth({
        profile: antigravityProfile,
        resolvedBin: managedBin,
        cwd: dir,
        osEnv: darwinOsEnv,
        baseEnv: managedEnv,
        settingsEnv: {},
        oauthBinaryKind: "agy-par",
      }),
    ).rejects.toThrow(/antigravity: sign-in verification failed \(.*managed artifact integrity verification failed.*\); complete login in your terminal and try again/)
  })

  test("probeManualAccountAuth strips settings secret tokens from the isolated probe spawn env", async () => {
    const dir = scratchDir("acp36-probe-settings-env-")
    const envOut = join(dir, "probe-env.json")
    const peerBin = join(dir, "devin")
    writeFileSync(
      peerBin,
      `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
  GOOGLE_API_KEY: process.env.GOOGLE_API_KEY ?? null,
  ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
  NPM_FIXTURE_PUBLISH_KEY: process.env.NPM_FIXTURE_PUBLISH_KEY ?? null,
  WINDSURF_API_KEY: process.env.WINDSURF_API_KEY ?? null,
  FIXTURE_VISIBLE_SETTING: process.env.FIXTURE_VISIBLE_SETTING ?? null,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
}));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "probe-settings-ok" } }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    )
    chmodSync(peerBin, 0o755)

    const accountDir = join(dir, "acct")
    const linuxOsEnv = resolveCrossOsEnv({ platform: "linux", arch: "x64", homedir: dir, env: { PATH: dir } })
    await probeManualAccountAuth({
      profile: devinProfile,
      resolvedBin: peerBin,
      cwd: dir,
      osEnv: linuxOsEnv,
      baseEnv: { PATH: dir },
      settingsEnv: {
        CLAUDE_CODE_OAUTH_TOKEN: testToken("fake-", "claude"),
        GOOGLE_API_KEY: testToken("fake-", "google"),
        ANTHROPIC_AUTH_TOKEN: testToken("fake-", "auth"),
        NPM_FIXTURE_PUBLISH_KEY: testToken("probe-settings-", "publish-key"),
        WINDSURF_API_KEY: testToken("fake-", "ws"),
        FIXTURE_VISIBLE_SETTING: "probe-visible",
      },
      accountDir,
      oauthBinaryKind: "vendor-cli",
    })
    const capturedEnv: unknown = JSON.parse(readFileSync(envOut, "utf8"))
    expect(capturedEnv).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: null,
      GOOGLE_API_KEY: null,
      ANTHROPIC_AUTH_TOKEN: null,
      NPM_FIXTURE_PUBLISH_KEY: null,
      WINDSURF_API_KEY: null,
      FIXTURE_VISIBLE_SETTING: "probe-visible",
      XDG_CONFIG_HOME: join(accountDir, "config"),
    })
  })

  test("preserves byte-identical isolated mount layouts and account dir subdirs across all 5 harnesses (POSIX + win32)", async () => {
    const posixAcct = "/tmp/steward-accts/acct_1"
    const winAcct = "C:\\Accounts\\acct_1"

    expect(resolveIsolatedAccountMount({ harnessId: "devin", accountDir: posixAcct, platform: "linux" })).toEqual({
      ok: true,
      env: { XDG_CONFIG_HOME: `${posixAcct}/config`, XDG_DATA_HOME: `${posixAcct}/data` },
      extraArgs: ["--process-model", "in-process"],
    })
    expect(resolveIsolatedAccountMount({ harnessId: "claude-acp", accountDir: posixAcct, platform: "linux" })).toEqual({
      ok: true,
      env: { CLAUDE_CONFIG_DIR: posixAcct },
    })
    expect(resolveIsolatedAccountMount({ harnessId: "github-copilot", accountDir: posixAcct, platform: "linux" })).toEqual({
      ok: true,
      env: {
        COPILOT_HOME: posixAcct,
        XDG_CONFIG_HOME: `${posixAcct}/config`,
        XDG_DATA_HOME: `${posixAcct}/data`,
      },
    })
    expect(resolveIsolatedAccountMount({ harnessId: "cursor", accountDir: posixAcct, platform: "linux" })).toEqual({
      ok: true,
      env: {
        CURSOR_CONFIG_DIR: posixAcct,
        GROK_HOME: posixAcct,
        XDG_CONFIG_HOME: `${posixAcct}/config`,
        XDG_DATA_HOME: `${posixAcct}/data`,
      },
    })
    expect(resolveIsolatedAccountMount({ harnessId: "antigravity", accountDir: posixAcct, runningBinaryVariant: "agy-cli", platform: "linux" })).toEqual({
      ok: true,
      env: {},
      extraArgs: ["--gemini-dir", posixAcct, "--app-data-dir", "antigravity-acp"],
    })
    expect(resolveIsolatedAccountMount({ harnessId: "antigravity", accountDir: posixAcct, runningBinaryVariant: "agy-par", platform: "linux" })).toEqual({
      ok: true,
      env: { GEMINI_HOME: posixAcct, AGY_ACP_FORCE_FILE_STORAGE: "1" },
    })

    // Ensure XDG_STATE_HOME and AGY_CLI_FORCE_FILE_TOKEN_STORAGE are never emitted.
    for (const profile of RUNTIME_PROFILES) {
      const mount = resolveIsolatedAccountMount({ harnessId: profile.id, accountDir: posixAcct, platform: "linux" })
      expect(mount.ok).toBe(true)
      if (mount.ok) {
        expect(Object.keys(mount.env)).not.toContain("XDG_STATE_HOME")
        expect(Object.keys(mount.env)).not.toContain("AGY_CLI_FORCE_FILE_TOKEN_STORAGE")
      }
      const winMount = resolveIsolatedAccountMount({ harnessId: profile.id, accountDir: winAcct, platform: "win32" })
      expect(winMount.ok).toBe(true)
      if (winMount.ok) {
        expect(winMount.env.APPDATA).toBe(`${winAcct}\\appdata`)
        expect(winMount.env.LOCALAPPDATA).toBe(`${winAcct}\\localappdata`)
      }
    }

    // Account dir ops creates subdirs purely from profile mountLayout.requiredSubdirs
    const dir = scratchDir("acp36-mount-subdirs-")
    const osEnv = resolveCrossOsEnv({ platform: "linux", arch: "x64", homedir: dir, env: { PATH: "" } })
    const dirOps = createAccountDirOps({ osEnv, accountsRoot: join(dir, "accounts"), caller: "acp36-test" })
    for (const profile of RUNTIME_PROFILES) {
      const created = await dirOps.ensureIsolatedAccountDir(profile.id, "acct_sub")
      const entries = readdirSync(created).sort()
      const expected = [...(profile.accountIsolation?.mountLayout?.requiredSubdirs ?? [])].sort()
      expect(entries).toEqual(expected)
    }

    // Native integration bridge emits profile-owned signInLabel & populateEnvVars without per-harness switches.
    const storage = memoryStorage()
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    const oauth = createOAuthIntegrationController({
      profiles: RUNTIME_PROFILES,
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "oauth-accts"),
      osEnv,
      resolveBinary: () => null,
      onAuthChanged: async () => {},
    })
    cleanups.push(() => oauth.dispose())

    const methods: Array<{ readonly integrationID: string; readonly method: { readonly type: string; readonly label?: string } }> = []
    const bridge = await createNativeIntegrationBridge({
      profiles: RUNTIME_PROFILES,
      integration: {
        transform: async (cb) => {
          cb({
            list: () => [],
            get: () => undefined,
            update: () => {},
            remove: () => {},
            method: {
              list: () => [],
              update: (reg) => {
                methods.push({ integrationID: reg.integrationID, method: reg.method })
              },
              remove: () => {},
            },
          })
          return { dispose: async () => {} }
        },
      },
      storage,
      settingsStore,
      oauth,
      resolveBinary: () => null,
      onReconciled: async () => {},
      osEnv,
    })
    cleanups.push(() => bridge.dispose())

    for (const profile of RUNTIME_PROFILES) {
      const ext = methods.find((m) => m.integrationID === profile.provider && m.method.type === "external")
      expect(ext?.method.label).toBe(`Use vendor CLI login (${profile.accountIsolation?.signInLabel})`)
    }
  })

  test("acp-rpc non-Darwin sign-out scrubs GEMINI_API_KEY and merges mount.env; copilot-language-server on homeFallback falls back to npx; darwin Copilot logout executes cleanly", async () => {
    const dir = scratchDir("acp36-repairs-")
    const homeDir = join(dir, "home")
    const localBin = join(homeDir, ".local", "bin")
    const pathDir = join(dir, "path-bin")
    const accountsRoot = join(dir, "accounts")
    mkdirSync(localBin, { recursive: true })
    mkdirSync(pathDir, { recursive: true })

    // (a) acp-rpc non-Darwin sign-out scrubs GEMINI_API_KEY and merges mount.env (linux + win32)
    const linuxAcpEnvs: Array<Readonly<Record<string, string>>> = []
    const linuxOsEnv = resolveCrossOsEnv({ platform: "linux", arch: "x64", homedir: homeDir, env: { PATH: pathDir, HOME: homeDir } })
    const linuxAcctDir = join(accountsRoot, "antigravity", "acct_agy_linux")
    mkdirSync(linuxAcctDir, { recursive: true })
    const linuxRan = await executeProfileSignOut({
      profile: antigravityProfile,
      account: {
        accountId: "acct_agy_linux",
        label: "Linux Agy",
        recordedAt: "2026-12-09T00:00:00Z",
        accountDir: "acct_agy_linux",
        oauthBinaryKind: "agy-cli",
        ownership: { kind: "steward-local" },
      },
      accountDir: linuxAcctDir,
      resolvedBin: "/opt/bin/agy",
      cwd: dir,
      osEnv: linuxOsEnv,
      baseEnv: { PATH: pathDir, HOME: homeDir, GEMINI_API_KEY: testToken("ambient-gemini-", "fixture") },
      runAcpLogout: async ({ env }) => {
        linuxAcpEnvs.push(env)
      },
      onCleanupError: () => () => {},
    })
    expect(linuxRan).toBe(true)
    expect(linuxAcpEnvs).toHaveLength(1)
    expect(linuxAcpEnvs[0]?.GEMINI_API_KEY).toBeUndefined()

    const winAcpCalls: Array<{ readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>> }> = []
    const winOsEnv = resolveCrossOsEnv({
      platform: "win32",
      arch: "x64",
      homedir: "C:\\Users\\dev",
      env: { PATH: "C:\\bin" },
    })
    const winAcctDir = "C:\\Users\\dev\\accounts\\antigravity\\acct_agy_win"
    const winRan = await executeProfileSignOut({
      profile: antigravityProfile,
      account: {
        accountId: "acct_agy_win",
        label: "Win Agy",
        recordedAt: "2026-12-09T00:00:00Z",
        accountDir: "acct_agy_win",
        oauthBinaryKind: "agy-cli",
        ownership: { kind: "steward-local" },
      },
      accountDir: winAcctDir,
      resolvedBin: "C:\\bin\\agy.exe",
      cwd: "C:\\repo",
      osEnv: winOsEnv,
      baseEnv: { PATH: "C:\\bin", GEMINI_API_KEY: testToken("ambient-win-", "gemini") },
      runAcpLogout: async ({ argv, env }) => {
        winAcpCalls.push({ argv, env })
      },
      onCleanupError: () => () => {},
    })
    expect(winRan).toBe(true)
    expect(winAcpCalls).toHaveLength(1)
    expect(winAcpCalls[0]?.env.GEMINI_API_KEY).toBeUndefined()
    expect(winAcpCalls[0]?.env.APPDATA).toBe(`${winAcctDir}\\appdata`)
    expect(winAcpCalls[0]?.env.LOCALAPPDATA).toBe(`${winAcctDir}\\localappdata`)

    // (b) github-copilot with ~/.local/bin/copilot-language-server present and copilot absent:
    // both sign-in and sign-out ignore copilot-language-server and fall back to npx.
    const lsHomeBin = join(localBin, "copilot-language-server")
    const npxPathBin = join(pathDir, "npx")
    writeFileSync(lsHomeBin, "#!/bin/sh\necho unexpected-ls-call >&2\nexit 9\n", { mode: 0o755 })
    writeFileSync(npxPathBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    chmodSync(lsHomeBin, 0o755)
    chmodSync(npxPathBin, 0o755)

    expect(await resolveManualSignInCommand(githubCopilotProfile, lsHomeBin, "linux")).toEqual([
      "npx",
      "-y",
      `@github/copilot@${githubCopilotProfile.launch.acpVersion}`,
      "login",
    ])

    const copilotAcctDir = join(accountsRoot, "github-copilot", "acct_copilot_ls")
    mkdirSync(copilotAcctDir, { recursive: true })
    const cliLogoutArgvs: Array<readonly string[]> = []
    for (const resolvedBin of [lsHomeBin, undefined] as const) {
      const ran = await executeProfileSignOut({
        profile: githubCopilotProfile,
        account: {
          accountId: "acct_copilot_ls",
          label: "Copilot LS",
          recordedAt: "2026-12-09T00:00:00Z",
          accountDir: "acct_copilot_ls",
          oauthBinaryKind: "vendor-cli",
          ownership: { kind: "steward-local" },
        },
        accountDir: copilotAcctDir,
        resolvedBin,
        cwd: dir,
        osEnv: linuxOsEnv,
        baseEnv: { PATH: pathDir, HOME: homeDir },
        runAcpLogout: async () => {},
        runCliLogout: async ({ argv }) => {
          cliLogoutArgvs.push(argv)
        },
        onCleanupError: () => () => {},
      })
      expect(ran).toBe(true)
    }
    expect(cliLogoutArgvs).toEqual([
      [npxPathBin, "-y", `@github/copilot@${githubCopilotProfile.launch.acpVersion}`, "logout"],
      [npxPathBin, "-y", `@github/copilot@${githubCopilotProfile.launch.acpVersion}`, "logout"],
    ])

    // (c) github-copilot logout now executes on darwin as well (no skipPlatforms wall).
    expect(githubCopilotProfile.accountIsolation?.sharedKeychainPlatforms).toEqual(["darwin"])
    expect(
      githubCopilotProfile.signOutAction?.kind === "cli" ? githubCopilotProfile.signOutAction.skipPlatforms : undefined,
    ).toBeUndefined()

    const darwinStorage = memoryStorage()
    const darwinOsEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: homeDir, env: { PATH: pathDir, HOME: homeDir } })
    const darwinCliLogouts: Array<readonly string[]> = []
    const darwinOauth = createOAuthIntegrationController({
      profiles: [githubCopilotProfile],
      storage: darwinStorage,
      settingsStore: createProviderSettingsStore({ storage: darwinStorage, secretStore: createMemorySecretStore(), osEnv: darwinOsEnv }),
      cwd: dir,
      accountsRoot: join(dir, "darwin-copilot-accounts"),
      osEnv: darwinOsEnv,
      baseEnv: { PATH: pathDir, HOME: homeDir },
      fs: { mkdir: async () => {}, rm: async () => {} },
      resolveBinary: () => "/opt/bin/copilot",
      onAuthChanged: async () => {},
      runCliLogout: async ({ argv }) => {
        darwinCliLogouts.push(argv)
      },
    })
    cleanups.push(() => darwinOauth.dispose())
    const started = await darwinOauth.start({ harnessId: "github-copilot" })
    expect(started.instructions ?? "").not.toContain("skips Keychain revocation")
    await darwinOauth.cancel({ harnessId: "github-copilot", attemptId: started.attemptId })

    await addOrActivateAccount(darwinStorage, "github-copilot", {
      accountId: "acct_copilot_darwin",
      label: "Darwin Copilot",
      recordedAt: "2026-12-09T00:00:00Z",
      accountDir: "acct_copilot_darwin",
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    await darwinOauth.logout({ harnessId: "github-copilot", accountId: "acct_copilot_darwin" })
    expect(darwinCliLogouts).toEqual([["/opt/bin/copilot", "logout"]])
  })

  test("providers.list never promotes scoped sessionAuthVerified:false via model lists or later config updates while preserving scoped, legacy, omitted, and active-account rules", async () => {
    const dir = scratchDir("acp68-rpc-auth-")
    const otherDir = join(dir, "other-ws")
    mkdirSync(otherDir, { recursive: true })
    const binPath = join(dir, "claude-acp")
    writeFileSync(binPath, "#!/bin/sh\necho 0.118.1\n", { mode: 0o755 })
    chmodSync(binPath, 0o755)
    const realBin = realpathSync(binPath)
    const binStamp = { path: realBin, version: "0.118.1" }
    const otherBinStamp = { path: realBin, version: "0.119.0" }
    const prov = { ...binStamp, source: "options" as const }
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const osEnv = resolveCrossOsEnv({ platform: "linux", arch: "x64", homedir: dir, env: { PATH: dir } })
    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore(), osEnv })
    let authEpoch = 0

    const oauth = createOAuthIntegrationController({
      profiles: [claudeAcpProfile],
      storage,
      settingsStore,
      cwd: dir,
      accountsRoot: join(dir, "accounts"),
      osEnv,
      resolveBinary: () => realBin,
      onAuthChanged: async () => {},
    })
    cleanups.push(() => oauth.dispose())

    const reg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "acp68-rpc-host",
      cwd: dir,
      profiles: [claudeAcpProfile],
      settingsStore,
      oauth,
      storage,
      acpBinary: { "claude-acp": prov },
      resolveBinaryFor: () => prov,
      resolveDetectedFor: () => realBin,
      resolveBridgeFor: () => true,
      resolveAuthEpoch: () => authEpoch,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      osEnv,
    })
    cleanups.push(() => reg.dispose())

    const listAuthStatus = async (): Promise<unknown> => {
      const handler = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)?.handlers["providers.list"]
      if (handler === undefined) throw new Error("missing providers.list handler")
      const rawOut = await handler(
        { scope: { kind: "global" } },
        { signal: new AbortController().signal, error: (code: string, message: string) => { throw new Error(`${code}: ${message}`) } },
      )
      const validated = await STEWARD_PROVIDER_RPC.methods["providers.list"].output["~standard"].validate(rawOut)
      if (!("value" in validated)) throw new Error("providers.list output validation failed")
      return validated.value.providers.find((entry) => entry.harnessId === "claude-acp")?.authStatus
    }
    const writeEvidence = (updates: readonly Record<string, unknown>[], docAuth?: boolean) => {
      storage.map.set(catalogEvidenceKey("claude-acp"), {
        v: 1,
        harness: "claude-acp",
        acpBinary: binStamp,
        authEpoch,
        accountId: "default",
        cwd: dir,
        observedAt: "2026-12-21T00:00:00.000Z",
        ...(docAuth === undefined ? {} : { sessionAuthVerified: docAuth }),
        updates,
      })
    }
    const row = (
      source: "session/new" | "session/load" | "config_option_update" | "session/set_config_option",
      observedAt: string,
      extra: Record<string, unknown> = {},
    ) => ({
      source,
      observedAt,
      foreignSessionID: "sess_68",
      harness: "claude-acp",
      acpBinary: binStamp,
      authEpoch: 0,
      accountId: "default",
      cwd: otherDir,
      ...extra,
    })

    writeEvidence([row("session/new", "2026-12-21T00:00:00.000Z", { sessionAuthVerified: false, model: { choices: ["haiku"], current: "haiku" } })], false)
    expect(await listAuthStatus()).toBe("unknown")

    writeEvidence([row("session/load", "2026-12-21T00:01:00.000Z", { sessionAuthVerified: false, vendorCatalog: { availableModelIds: ["haiku-4"] } })], false)
    expect(await listAuthStatus()).toBe("unknown")

    writeEvidence([
      row("session/new", "2026-12-21T00:00:00.000Z", { sessionAuthVerified: false, model: { choices: ["haiku"], current: "haiku" } }),
      row("config_option_update", "2026-12-21T00:02:00.000Z", { model: { choices: ["haiku"], current: "haiku" } }),
    ], false)
    expect(await listAuthStatus()).toBe("unknown")

    writeEvidence([
      row("session/load", "2026-12-21T00:00:00.000Z", { sessionAuthVerified: false }),
      row("session/set_config_option", "2026-12-21T00:02:00.000Z", { model: { choices: ["haiku"] } }),
    ], false)
    expect(await listAuthStatus()).toBe("unknown")

    writeEvidence([
      row("session/new", "2026-12-21T00:00:00.000Z", { sessionAuthVerified: true }),
      row("session/new", "2026-12-21T00:01:00.000Z", { accountId: "acct_other", sessionAuthVerified: false, model: { choices: ["haiku"] } }),
      row("session/new", "2026-12-21T00:02:00.000Z", { authEpoch: 1, sessionAuthVerified: false, model: { choices: ["haiku"] } }),
      row("session/new", "2026-12-21T00:03:00.000Z", { acpBinary: otherBinStamp, sessionAuthVerified: false, model: { choices: ["haiku"] } }),
      row("config_option_update", "2026-12-21T00:04:00.000Z", { permissions: { choices: ["ask"], current: "ask" } }),
    ], true)
    expect(await listAuthStatus()).toBe("external")

    authEpoch = 1
    expect(await listAuthStatus()).toBe("unknown")
    authEpoch = 0

    writeEvidence([row("session/new", "2026-12-21T00:00:00.000Z", { model: { choices: ["haiku"] } })])
    expect(await listAuthStatus()).toBe("external")

    writeEvidence([row("session/new", "2026-12-21T00:00:00.000Z", { vendorCatalog: { availableModelIds: ["haiku-4"] } })])
    expect(await listAuthStatus()).toBe("external")

    writeEvidence([
      row("session/new", "2026-12-21T00:00:00.000Z", { sessionAuthVerified: false, model: { choices: ["haiku"] } }),
      row("session/load", "2026-12-21T00:01:00.000Z", { model: { choices: ["haiku"] } }),
    ])
    expect(await listAuthStatus()).toBe("external")

    writeEvidence([
      row("session/new", "2026-12-21T00:00:00.000Z", { sessionAuthVerified: false, model: { choices: ["haiku"] } }),
      row("session/new", "2026-12-21T00:01:00.000Z", { sessionAuthVerified: true }),
    ], true)
    expect(await listAuthStatus()).toBe("external")

    await addOrActivateAccount(storage, "claude-acp", {
      accountId: "acct_live",
      label: "Live",
      recordedAt: "2026-12-21T00:05:00.000Z",
      oauthBinaryKind: "vendor-cli",
      ownership: { kind: "steward-local" },
    })
    writeEvidence([row("session/new", "2026-12-21T00:06:00.000Z", { sessionAuthVerified: false, model: { choices: ["haiku"] } })], false)
    expect(await listAuthStatus()).toBe("signed-in")

    storage.map.set("auth-state/claude-acp", {
      v: 1,
      harness: "claude-acp",
      state: "signed-out",
      recordedAt: "2026-12-21T00:07:00.000Z",
      authEpoch: 0,
      accounts: [],
    })
    writeEvidence([row("session/new", "2026-12-21T00:08:00.000Z", { sessionAuthVerified: true, model: { choices: ["haiku"] } })], true)
    expect(await listAuthStatus()).toBe("signed-out")
  })
})
