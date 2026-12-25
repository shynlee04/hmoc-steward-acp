import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, test } from "bun:test"
import { IntegrationMethodID } from "@opencode/schema/integration-id"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { antigravityProfile } from "../src/harness-antigravity"
import { harnessUiDescriptor } from "../src/harness-ui-descriptors"
import { ACP_VERSION_SURFACES } from "../src/host-detect-fold.mjs"
import { cursorProfile, devinProfile, githubCopilotProfile, type HarnessProfile } from "../src/harness-profile"
import { declaredFallbackTargets, resolveDetectedBinaryPath } from "../src/launch-resolution"
import { readAuthState } from "../src/opencode/harness-auth-state"
import { createNativeIntegrationBridge, type NativeIntegrationBridgeDeps } from "../src/opencode/native-integration-bridge"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { surfaceExternalIsolatedLoginGuidance, type ManualAccountAuthProber } from "../src/opencode/oauth-login-probe"
import { defaultAcpLogout, executeProfileSignOut } from "../src/opencode/oauth-signout"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { testToken } from "./support/test-tokens"
import { INSTALLER_TIMEOUT_MS } from "./support/timeouts"

const INSTALLER = fileURLToPath(new URL("../bin/hmoc-steward-acp.mjs", import.meta.url))

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []
const scratch = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
const exe = (dir: string, name: string, body = "#!/bin/sh\nexit 0\n"): string => {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, body, { mode: 0o755 })
  return path
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const memoryStorage = () => {
  const map = new Map<string, unknown>()
  return {
    get: async (key: string): Promise<unknown> => map.get(key),
    set: async (key: string, value: unknown): Promise<void> => { map.set(key, value) },
    remove: async (key: string): Promise<void> => { map.delete(key) },
  }
}

const oauthFixture = (input: {
  readonly profiles: readonly HarnessProfile[]
  readonly probe?: ManualAccountAuthProber
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly spawnProcess?: Parameters<typeof createOAuthIntegrationController>[0]["spawnProcess"]
  readonly resolveBinary?: (harnessId: string) => string | null
  readonly platform?: string
  readonly journal?: Array<Record<string, unknown>>
  readonly secretMap?: Map<string, string>
  readonly fs?: Parameters<typeof createOAuthIntegrationController>[0]["fs"]
}) => {
  const root = scratch("acp45-oauth-")
  const storage = memoryStorage()
  const platform = input.platform ?? "darwin"
  const osEnv = resolveCrossOsEnv({
    platform,
    arch: platform === "win32" ? "x64" : undefined,
    homedir: root,
    env: { HOME: root, PATH: "" },
  })
  const secretMap = input.secretMap ?? new Map<string, string>()
  const settingsStore = createProviderSettingsStore({
    storage,
    osEnv,
    secretStore: {
      get: async (key: string) => secretMap.get(key),
      set: async (key: string, value: string) => { secretMap.set(key, value) },
      remove: async (key: string) => { secretMap.delete(key) },
    },
    knownHarnessIds: input.profiles.map((p) => p.id),
  })
  const oauth = createOAuthIntegrationController({
    profiles: input.profiles,
    storage,
    settingsStore,
    cwd: root,
    accountsRoot: join(root, "accounts"),
    osEnv,
    resolveBinary: input.resolveBinary ?? (() => "/opt/bin/agy"),
    onAuthChanged: async () => {},
    ...(input.probe === undefined ? {} : { probeManualAuth: input.probe }),
    ...(input.baseEnv === undefined ? {} : { baseEnv: input.baseEnv }),
    ...(input.spawnProcess === undefined ? {} : { spawnProcess: input.spawnProcess }),
    ...(input.journal === undefined ? {} : { bridgeJournal: (row: Record<string, unknown>) => input.journal?.push(row) }),
    ...(input.fs === undefined ? {} : { fs: input.fs }),
  })
  cleanups.push(() => oauth.dispose())
  return { root, storage, settingsStore, oauth, secretMap }
}

const fakeCopilotBin = (root: string): string => {
  const binDir = join(root, "fake-bin")
  mkdirSync(binDir, { recursive: true })
  const binPath = join(binDir, "copilot")
  const bunPath = process.argv[0] ?? "bun"
  writeFileSync(binPath, `#!${bunPath}
let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1)
    if (line.trim() === "") continue
    const frame = JSON.parse(line)
    if (frame.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1 } }) + "\\n")
    } else if (frame.method === "session/new") {
      const aliases = ["COPILOT_GITHUB_TOKEN", "GH_COPILOT_TOKEN", "GITHUB_COPILOT_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]
      const ok = aliases.some((name) => process.env[name] === "fake-valid")
      process.stdout.write(JSON.stringify(ok
        ? { jsonrpc: "2.0", id: frame.id, result: { sessionId: "fake-1" } }
        : { jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: "auth required" } }) + "\\n")
    } else if (frame.method === "session/close") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }) + "\\n")
    }
  }
})
`, { mode: 0o755 })
  return binPath
}

describe("ACP-V2-45 antigravity api-key settings dir and REQ-HM-06 probe", () => {
  test("api-key account creation writes antigravity-acp/settings.json matching --app-data-dir", async () => {
    let probes = 0
    const { root, storage, oauth } = oauthFixture({
      profiles: [antigravityProfile],
      probe: async () => { probes += 1 },
    })
    const started = await oauth.start({ harnessId: "antigravity", methodId: "api-key", apiKey: testToken("gem-", "key-1"), label: "Key" })
    expect(started.status).toBe("signed-in")
    expect(probes).toBe(1)
    const doc = await readAuthState(storage, "antigravity")
    expect(doc?.accounts?.[0]?.authStatus).toBe("verified")
    const accountDir = doc?.accounts?.[0]?.accountDir
    expect(accountDir).toBeDefined()
    const settingsPath = join(root, "accounts", "antigravity", accountDir!, "antigravity-acp", "settings.json")
    expect(existsSync(settingsPath)).toBe(true)
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ modelProvider: "gemini" })
    expect(existsSync(join(root, "accounts", "antigravity", accountDir!, "antigravity-cli", "settings.json"))).toBe(false)
  }, 15_000)

  test("api-key sign-in fails closed when the verification probe rejects and commits nothing", async () => {
    const { root, storage, oauth } = oauthFixture({
      profiles: [antigravityProfile],
      probe: async () => { throw new Error("sign-in verification failed (auth rejected)") },
    })
    await expect(oauth.start({ harnessId: "antigravity", methodId: "api-key", apiKey: "bad-key", label: "Bad" }))
      .rejects.toThrow(/verification failed/)
    const doc = await readAuthState(storage, "antigravity")
    expect(doc?.accounts ?? []).toEqual([])
    expect(existsSync(join(root, "accounts", "antigravity")) ? readdirSync(join(root, "accounts", "antigravity")) : []).toEqual([])
  }, 15_000)
})

describe("ACP-V2-45 antigravity OAuth env, isolatedProfile and honest methods", () => {
  const urlSpawn = (capture: { readonly argv: string[]; env?: Record<string, string> }) => (
    { argv, env }: { readonly argv: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>> },
  ) => {
    capture.argv.push(...argv)
    capture.env = { ...env }
    return {
      stdout: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("Visit https://auth.example.invalid/code\n")); c.close() } }),
      stderr: new ReadableStream<Uint8Array>({ start(c) { c.close() } }),
      stdin: { write: () => {}, end: () => {} },
      exited: Promise.resolve(0),
      kill: () => {},
    }
  }

  test("isolated OAuth strips ambient GEMINI_API_KEY and applies shared launch defaults", async () => {
    const capture: { argv: string[]; env?: Record<string, string> } = { argv: [] }
    const { oauth } = oauthFixture({
      profiles: [antigravityProfile],
      baseEnv: { PATH: "", GEMINI_API_KEY: testToken("fake-", "env") },
      spawnProcess: urlSpawn(capture),
    })
    const started = await oauth.start({ harnessId: "antigravity", methodId: "oauth-personal", label: "OAuth" })
    expect(started.status).toBe("pending")
    expect(capture.argv).toContain("--app-data-dir")
    expect(capture.argv[capture.argv.indexOf("--app-data-dir") + 1]).toBe("antigravity-acp")
    expect(capture.env?.["GEMINI_API_KEY"]).toBeUndefined()
    expect(capture.env?.["AGY_CLI_DISABLE_AUTO_UPDATE"]).toBe("true")
    await oauth.cancel({ harnessId: "antigravity", attemptId: started.attemptId })
  }, 15_000)

  test("isolatedProfile false launches shared-profile OAuth without --gemini-dir", async () => {
    const capture: { argv: string[]; env?: Record<string, string> } = { argv: [] }
    const { storage, oauth } = oauthFixture({
      profiles: [antigravityProfile],
      baseEnv: { PATH: "", GEMINI_API_KEY: testToken("fake-", "env") },
      spawnProcess: urlSpawn(capture),
    })
    const started = await oauth.start({ harnessId: "antigravity", methodId: "oauth-personal", isolatedProfile: false, label: "Shared" })
    expect(started.status).toBe("pending")
    expect(capture.argv).not.toContain("--gemini-dir")
    expect(capture.env?.["GEMINI_API_KEY"]).toBeUndefined()
    const account = await oauth.complete({ harnessId: "antigravity", attemptId: started.attemptId, codeOrRedirect: "code-1" })
    const doc = await readAuthState(storage, "antigravity")
    expect(doc?.accounts?.find((a) => a.accountId === account.accountId)?.accountDir).toBeUndefined()
  }, 15_000)

  test("antigravity descriptors offer one honest Google account method plus api-key and external", () => {
    const descriptor = harnessUiDescriptor("antigravity")
    expect(descriptor.authMethodOptions.map((o) => o.value)).toEqual(["oauth-personal", "api-key", "external"])
    expect(descriptor.authMethodOptions[0]?.label).toContain("Personal or Enterprise")
    expect(JSON.stringify(descriptor.authMethodOptions)).not.toContain("oauth-enterprise")
  }, 15_000)

  test("ACP version surface for antigravity reflects agy --version", () => {
    expect(ACP_VERSION_SURFACES.antigravity).toEqual({ kind: "argv", argv: ["--version"] })
  }, 15_000)
})

describe("ACP-V2-45 launch resolution and detection", () => {
  test("copilot cli mode never falls back to the language-server home entry", () => {
    const home = scratch("acp45-home-")
    exe(join(home, ".local", "bin"), "copilot-language-server")
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: "" }
    const cliTargets = declaredFallbackTargets(githubCopilotProfile.launch, "copilot", env, { platform: "darwin", homedir: home })
    expect(cliTargets.some((t) => t.includes("copilot-language-server"))).toBe(false)
    const serverTargets = declaredFallbackTargets(githubCopilotProfile.launch, "copilot-language-server", env, { platform: "darwin", homedir: home })
    expect(serverTargets.length).toBeGreaterThan(0)
  }, 15_000)

  test("resolveDetectedBinaryPath reports grok/agent on PATH and honors copilot runtimeVariant", () => {
    const home = scratch("acp45-home-")
    const binDir = join(home, "bin")
    const agentBin = exe(binDir, "agent")
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: binDir }
    expect(agentBin.endsWith("/agent")).toBe(true)
    expect(resolveDetectedBinaryPath(cursorProfile.launch, home, env, { platform: "darwin", homedir: home })?.endsWith("/agent")).toBe(true)

    const lsBin = exe(binDir, "copilot-language-server")
    const copilotEnv: NodeJS.ProcessEnv = { HOME: home, PATH: binDir }
    expect(lsBin.endsWith("/copilot-language-server")).toBe(true)
    expect(resolveDetectedBinaryPath(githubCopilotProfile.launch, home, copilotEnv, { platform: "darwin", homedir: home }, "language-server")?.endsWith("/copilot-language-server")).toBe(true)
    expect(resolveDetectedBinaryPath(githubCopilotProfile.launch, home, copilotEnv, { platform: "darwin", homedir: home }, "cli")).toBeNull()
  }, 15_000)
})

describe("ACP-V2-45 sign-out reliability", () => {
  test("grok isolated sign-out never executes cursor-agent or agent-host fallbacks", async () => {
    const home = scratch("acp45-grok-home-")
    exe(join(home, ".local", "bin"), "cursor-agent")
    const agentHost = exe(join(home, ".grok", "bin"), "agent-host")
    const grokBin = exe(join(home, ".local", "bin"), "grok")
    const emptyBin = join(home, "empty-bin")
    mkdirSync(emptyBin, { recursive: true })
    const osEnv = resolveCrossOsEnv({ platform: "darwin", homedir: home, env: { HOME: home, PATH: emptyBin } })
    const accountDirSegment = "acct_grok45"
    const argvSeen: string[][] = []
    const ran = await executeProfileSignOut({
      profile: cursorProfile,
      account: {
        accountId: "acct_grok45",
        label: "Grok",
        recordedAt: "2026-12-13T00:00:00.000Z",
        oauthBinaryKind: "vendor-cli",
        ownership: { kind: "steward-local" },
        accountDir: accountDirSegment,
      },
      accountDir: join(home, "accounts", "cursor", accountDirSegment),
      resolvedBin: agentHost,
      cwd: home,
      osEnv,
      baseEnv: {},
      runAcpLogout: async () => {},
      runCliLogout: async ({ argv }) => { argvSeen.push([...argv]) },
      onCleanupError: () => () => {},
    })
    expect(ran).toBe(true)
    expect(argvSeen).toHaveLength(1)
    expect(argvSeen[0]?.[0]).toBe(grokBin)
  }, 15_000)

  test("defaultAcpLogout waits for the initialize response before sending logout", async () => {
    const dir = scratch("acp45-acp-logout-")
    const recordPath = join(dir, "record.json")
    const scriptPath = join(dir, "fake-acp.mjs")
    writeFileSync(scriptPath, `
      import { appendFileSync, writeFileSync } from "node:fs"
      let initResponded = false
      let buffer = ""
      const seen = []
      process.stdin.setEncoding("utf8")
      process.stdin.on("data", (chunk) => {
        buffer += chunk
        let idx
        while ((idx = buffer.indexOf("\\n")) >= 0) {
          const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 1)
          if (line.trim() === "") continue
          const frame = JSON.parse(line)
          seen.push({ method: frame.method, initResponded })
          if (frame.method === "initialize") {
            setTimeout(() => {
              initResponded = true
              process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }) + "\\n")
            }, 120)
          }
          if (frame.method === "logout") {
            writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(seen))
          }
        }
      })
      process.stdin.on("end", () => { appendFileSync(${JSON.stringify(recordPath)}, "") })
    `)
    await defaultAcpLogout({
      argv: [process.argv[0] ?? "bun", scriptPath],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 5_000,
    })
    const parsed: unknown = JSON.parse(readFileSync(recordPath, "utf8"))
    const seen = Array.isArray(parsed) ? parsed : []
    const logout = seen.find((entry) => typeof entry === "object" && entry !== null && Reflect.get(entry, "method") === "logout")
    expect(logout).toBeDefined()
    expect(logout !== undefined && Reflect.get(logout, "initResponded")).toBe(true)
  }, 15_000)

  test("antigravity acp sign-out honors acpArgs and requiresIsolatedDir while keeping the darwin guard", async () => {
    const dir = scratch("acp45-agy-signout-")
    const argvSeen: string[][] = []
    const osEnv = resolveCrossOsEnv({ platform: "linux", homedir: dir, env: { HOME: dir, PATH: "" } })
    const ran = await executeProfileSignOut({
      profile: antigravityProfile,
      account: {
        accountId: "acct_agy45",
        label: "Agy",
        recordedAt: "2026-12-13T00:00:00.000Z",
        oauthBinaryKind: "agy-cli",
        ownership: { kind: "steward-local" },
        accountDir: "acct_agy45",
      },
      accountDir: join(dir, "accounts", "antigravity", "acct_agy45"),
      resolvedBin: "/opt/bin/agy",
      cwd: dir,
      osEnv,
      baseEnv: {},
      runAcpLogout: async ({ argv }) => { argvSeen.push([...argv]) },
      onCleanupError: () => () => {},
    })
    expect(ran).toBe(true)
    expect(argvSeen[0]?.[1]).toBe("acp")
    expect(argvSeen[0]).toContain("--gemini-dir")
    expect(argvSeen[0]).toContain("--app-data-dir")

    const darwinEnv = resolveCrossOsEnv({ platform: "darwin", homedir: dir, env: { HOME: dir, PATH: "" } })
    const darwinRan = await executeProfileSignOut({
      profile: antigravityProfile,
      account: {
        accountId: "acct_agy45", label: "Agy", recordedAt: "2026-12-13T00:00:00.000Z",
        oauthBinaryKind: "agy-cli", ownership: { kind: "steward-local" }, accountDir: "acct_agy45",
      },
      accountDir: join(dir, "accounts", "antigravity", "acct_agy45"),
      resolvedBin: "/opt/bin/agy", cwd: dir, osEnv: darwinEnv, baseEnv: {},
      runAcpLogout: async ({ argv }) => { argvSeen.push([...argv]) },
      onCleanupError: () => () => {},
    })
    expect(darwinRan).toBe(false)
  }, 15_000)
})

describe("ACP-V2-45 external isolated guidance in the native bridge", () => {
  test("external isolated reconcile surfaces the exact copyable login command on the host connection status, fresh and existing dirs", async () => {
    const root = scratch("acp45-bridge-")
    const storage = memoryStorage()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", homedir: root, env: { HOME: root, PATH: "" } })
    const settingsStore = createProviderSettingsStore({
      storage, osEnv, secretStore: createMemorySecretStore(), knownHarnessIds: ["cursor"],
    })
    const journal: Record<string, unknown>[] = []
    const statuses: Array<Record<string, unknown>> = []
    const oauth = createOAuthIntegrationController({
      profiles: [cursorProfile],
      storage, settingsStore, cwd: root,
      accountsRoot: join(root, "accounts"), osEnv,
      resolveBinary: () => "/opt/bin/cursor-agent",
      onAuthChanged: async () => {},
      bridgeJournal: (row) => journal.push(row),
    })
    cleanups.push(() => oauth.dispose())

    type IntegrationDomain = NonNullable<NativeIntegrationBridgeDeps["integration"]>
    type Info = Awaited<ReturnType<NonNullable<IntegrationDomain["get"]>>>["data"]
    type CredentialConnection = Extract<Info["connections"][number], { readonly type: "credential" }>
    const provider = cursorProfile.provider
    const credId: CredentialConnection["id"] = "cred_ext_isolated_45"
    const connection: CredentialConnection = { type: "credential", id: credId, label: "Cursor ext", method: "external" }
    const integration: NonNullable<NativeIntegrationBridgeDeps["integration"]> = {
      get: async (input) => ({
        data: { id: input.integrationID, name: provider, methods: [], connections: [connection] },
        location: { directory: root },
      }),
      list: async () => ({ data: [], location: { directory: root } }),
      connection: {
        active: async () => connection,
        resolve: async () => ({ type: "external", methodID: IntegrationMethodID.make("cli-session"), metadata: { isolatedProfile: true } }),
        status: async (input) => { statuses.push({ connection: Reflect.get(input, "connection"), status: Reflect.get(input, "status") }) },
      },
    }
    const bridge = await createNativeIntegrationBridge({
      profiles: [cursorProfile],
      integration,
      storage, settingsStore, oauth,
      resolveBinary: () => "/opt/bin/cursor-agent",
      onReconciled: async () => {},
      osEnv,
      bridgeJournal: (row) => journal.push(row),
    })
    cleanups.push(() => bridge.dispose())
    await bridge.reconcileHarness("cursor")
    const guidance = journal.filter((row) => row["event"] === "external-isolated-login-guidance")
    expect(guidance.length).toBeGreaterThan(0)
    const copyCommand = String(guidance[0]?.["copyCommand"] ?? "")
    expect(copyCommand).toContain("login")
    expect(copyCommand).toContain("GROK_HOME=")
    const needsAuth = statuses.filter((row) => {
      const status = row["status"]
      return typeof status === "object" && status !== null && Reflect.get(status, "status") === "needs_auth"
    })
    expect(needsAuth.length).toBeGreaterThan(0)
    const surfaceMessage = String(Reflect.get(needsAuth[0]?.["status"] ?? {}, "message") ?? "")
    expect(surfaceMessage).toContain(copyCommand)
    expect(surfaceMessage).toContain("GROK_HOME=")

    // Existing-dir reconcile (no fresh allocation) must surface guidance again.
    statuses.length = 0
    await bridge.reconcileHarness("cursor")
    const needsAuthAgain = statuses.filter((row) => {
      const status = row["status"]
      return typeof status === "object" && status !== null && Reflect.get(status, "status") === "needs_auth"
    })
    expect(needsAuthAgain.length).toBeGreaterThan(0)
  }, 15_000)

  test("external guidance surface rejects a failed mount instead of reporting a shared command", async () => {
    const reported: string[] = []
    await expect(
      surfaceExternalIsolatedLoginGuidance({
        profile: antigravityProfile,
        resolvedBin: "/opt/bin/agy",
        accountDir: "/tmp/acp45-agy-acct",
        platform: "darwin",
        oauthBinaryKind: "agy-par",
        reportStatus: async (message: string) => { reported.push(message) },
      }),
    ).rejects.toThrow(/conflicts/)
    expect(reported).toEqual([])
  }, 15_000)
})

describe("ACP-V2-45 installer parity", () => {
  const installerFixture = (label: string) => {
    const root = scratch(`acp45-installer-${label}-`)
    const dirs = {
      bin: join(root, "bin"),
      home: join(root, "home"),
      xdgConfig: join(root, "xdg-config"),
      xdgData: join(root, "xdg-data"),
      project: join(root, "project"),
    }
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
    exe(dirs.bin, "opencode", "#!/bin/sh\necho 2.1.4\n")
    exe(dirs.bin, "devin")
    return { root, ...dirs }
  }
  const runInstaller = (args: string[], f: ReturnType<typeof installerFixture>) => {
    const result = spawnSync(process.execPath, [INSTALLER, ...args], {
      env: {
        PATH: f.bin,
        HOME: f.home,
        XDG_CONFIG_HOME: f.xdgConfig,
        XDG_DATA_HOME: f.xdgData,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: INSTALLER_TIMEOUT_MS - 2000,
    })
    return { code: result.status ?? -1, out: result.stdout ?? "", err: result.stderr ?? "" }
  }

  test("installer prints copilot login and never copilot auth login", () => {
    const f = installerFixture("copy")
    writeFileSync(join(f.project, "opencode.json"), `{ "permissions": [] }\n`)
    const result = runInstaller(["--project", f.project], f)
    expect(result.code, result.err).toBe(0)
    expect(result.out).toContain("copilot login")
    expect(result.out).not.toContain("copilot auth login")
  }, INSTALLER_TIMEOUT_MS)

  test("installer honors harnesses github-copilot runtimeVariant language-server", () => {
    const f = installerFixture("variant")
    const lsBin = exe(f.bin, "copilot-language-server", "#!/bin/sh\necho 1.0.122\n")
    writeFileSync(join(f.project, "opencode.json"), JSON.stringify({
      plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: "language-server" } } } }],
    }) + "\n")
    const result = runInstaller(["--check", "--project", f.project], f)
    expect(result.code, result.err).toBe(0)
    expect(result.out).toMatch(new RegExp(`harness github-copilot acpBinary: resolved=${lsBin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
  }, INSTALLER_TIMEOUT_MS)

  test("installer in cli variant ignores a language-server-only install", () => {
    const f = installerFixture("variantcli")
    exe(f.bin, "copilot-language-server", "#!/bin/sh\necho 1.0.122\n")
    writeFileSync(join(f.project, "opencode.json"), JSON.stringify({
      plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: "cli" } } } }],
    }) + "\n")
    const result = runInstaller(["--check", "--project", f.project], f)
    expect(result.code, result.err).toBe(0)
    expect(result.out).toMatch(/harness github-copilot acpBinary: resolved=null/)
    expect(devinProfile.id).toBe("devin")
    chmodSync(join(f.bin, "opencode"), 0o755)
  }, INSTALLER_TIMEOUT_MS)

  test("installer rejects conflicting copilot runtime variants across plugin entries", () => {
    const f = installerFixture("conflict")
    writeFileSync(join(f.project, "opencode.json"), JSON.stringify({
      plugins: [
        { package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: "cli" } } } },
        { package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: "language-server" } } } },
      ],
    }) + "\n")
    const result = runInstaller(["--check", "--project", f.project], f)
    expect(result.code).toBe(2)
    expect(result.err).toContain("runtimeVariant")
    expect(result.err.toLowerCase()).toContain("conflict")
  }, INSTALLER_TIMEOUT_MS)

  test("installer missing guidance names the configured variant command honestly", () => {
    const f = installerFixture("variantlabel")
    writeFileSync(join(f.project, "opencode.json"), JSON.stringify({
      plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: "language-server" } } } }],
    }) + "\n")
    const result = runInstaller(["--project", f.project], f)
    expect(result.code, result.err).toBe(0)
    expect(result.err).toContain("no `copilot-language-server` on PATH")
  }, INSTALLER_TIMEOUT_MS)

  test("L2 post-install output prints provider ID github-copilot-acp, includes Antigravity /connect alongside agy acp --login, and lists pinned runner fallbacks separately without downloading runners", () => {
    const f = installerFixture("l2-post-install")
    const npxSentinel = join(f.root, "npx-invoked")
    writeFileSync(join(f.bin, "npx"), `#!/bin/sh\necho invoked > ${JSON.stringify(npxSentinel)}\nexit 99\n`, { mode: 0o755 })
    const result = runInstaller(["--project", f.project], f)
    expect(result.code, result.err).toBe(0)
    expect(existsSync(npxSentinel)).toBe(false)
    expect(result.out).toContain("antigravity (`agy acp --login` / `/connect`)")
    expect(result.out).toContain("github-copilot-acp (`copilot login`)")
    expect(result.out).not.toContain("github-copilot (`copilot login`)")
    expect(result.out).toContain("pinned runner fallback")
    expect(result.out).toContain("claude-acp (`npx -y @agentclientprotocol/claude-agent-acp@0.118.1`)")
    expect(result.out).toContain("github-copilot-acp (`npx -y @github/copilot@1.0.129 --acp`)")
    expect(result.out).not.toContain("github-copilot (`npx -y")

    const fLs = installerFixture("l2-post-install-ls")
    const npxLsSentinel = join(fLs.root, "npx-ls-invoked")
    writeFileSync(join(fLs.bin, "npx"), `#!/bin/sh\necho invoked > ${JSON.stringify(npxLsSentinel)}\nexit 99\n`, { mode: 0o755 })
    writeFileSync(
      join(fLs.project, "opencode.json"),
      JSON.stringify({
        plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: "language-server" } } } }],
      }) + "\n",
    )
    const lsResult = runInstaller(["--project", fLs.project], fLs)
    expect(lsResult.code, lsResult.err).toBe(0)
    expect(existsSync(npxLsSentinel)).toBe(false)
    expect(lsResult.out).toContain("github-copilot-acp (`npx -y @github/copilot-language-server@1.582.0 --acp`)")
    expect(lsResult.out).not.toContain("@github/copilot@1.0.129")
  }, INSTALLER_TIMEOUT_MS)
})

describe("ACP-V2-45 repair: api-key verification isolation against a real fake peer", () => {
  test("bad supplied key rejects despite a valid GH_TOKEN settings alias; nothing persisted, disposable mount removed", async () => {
    const secretMap = new Map<string, string>()
    const probeRoot = scratch("acp45-peer-root-")
    const binPath = fakeCopilotBin(probeRoot)
    const fixture = oauthFixture({
      profiles: [githubCopilotProfile],
      secretMap,
      resolveBinary: () => binPath,
    })
    await fixture.settingsStore.setEnv(
      { kind: "project", directory: fixture.root },
      { kind: "harness", harnessId: "github-copilot" },
      "GH_TOKEN",
      "fake-valid",
      false,
    )
    await expect(fixture.oauth.start({ harnessId: "github-copilot", methodId: "api-key", apiKey: testToken("fake-", "bad"), label: "Bad" }))
      .rejects.toThrow(/verification failed/)
    const doc = await readAuthState(fixture.storage, "github-copilot")
    expect(doc?.accounts ?? []).toEqual([])
    expect(secretMap.size).toBe(0)
    const harnessRoot = join(fixture.root, "accounts", "github-copilot")
    expect(existsSync(harnessRoot) ? readdirSync(harnessRoot) : []).toEqual([])
  }, 15_000)

  test("valid supplied key passes despite a bad settings alias, retains shared ownership, and persists the supplied secret only", async () => {
    const secretMap = new Map<string, string>()
    const probeRoot = scratch("acp45-peer-root-")
    const binPath = fakeCopilotBin(probeRoot)
    const fixture = oauthFixture({
      profiles: [githubCopilotProfile],
      secretMap,
      resolveBinary: () => binPath,
    })
    await fixture.settingsStore.setEnv(
      { kind: "project", directory: fixture.root },
      { kind: "harness", harnessId: "github-copilot" },
      "GH_TOKEN",
      "bad-alias",
      false,
    )
    const started = await fixture.oauth.start({ harnessId: "github-copilot", methodId: "api-key", apiKey: testToken("fake-", "valid"), label: "Good" })
    expect(started.status).toBe("signed-in")
    const doc = await readAuthState(fixture.storage, "github-copilot")
    const account = doc?.accounts?.[0]
    expect(account?.accountDir).toBeUndefined()
    expect(account?.authStatus).toBe("verified")
    expect(await fixture.settingsStore.getAccountSecret("github-copilot", account!.accountId, "COPILOT_GITHUB_TOKEN")).toBe("fake-valid")
    const harnessRoot = join(fixture.root, "accounts", "github-copilot")
    expect(existsSync(harnessRoot) ? readdirSync(harnessRoot) : []).toEqual([])
  }, 15_000)

  test("disposable mount cleanup failure is surfaced through the journal with the actual account id", async () => {
    const journal: Array<Record<string, unknown>> = []
    const probeRoot = scratch("acp45-peer-root-")
    const binPath = fakeCopilotBin(probeRoot)
    const fixture = oauthFixture({
      profiles: [githubCopilotProfile],
      journal,
      resolveBinary: () => binPath,
      fs: {
        mkdir: async (dir: string) => { mkdirSync(dir, { recursive: true }) },
        rm: async () => { throw new Error("rm offline") },
        writeFile: async (filePath: string, content: string) => { writeFileSync(filePath, content) },
      },
    })
    const started = await fixture.oauth.start({ harnessId: "github-copilot", methodId: "api-key", apiKey: testToken("fake-", "valid"), label: "Cleanup" })
    expect(started.status).toBe("signed-in")
    const failures = journal.filter((row) => row["event"] === "auth-cleanup-failed")
    expect(failures.length).toBeGreaterThan(0)
    expect(String(failures[0]?.["accountId"] ?? "")).toContain(started.account!.accountId.slice(0, 6))
  }, 15_000)
})

describe("ACP-V2-45 repair: OAuth os target and strict ACP logout handshake", () => {
  test("shared-profile OAuth on a win32 target strips a lowercase ambient gemini key", async () => {
    const capture: { argv: string[]; env?: Record<string, string> } = { argv: [] }
    const fixture = oauthFixture({
      profiles: [antigravityProfile],
      platform: "win32",
      baseEnv: { PATH: "", gemini_api_key: testToken("fake-", "lower") },
      resolveBinary: () => "C:\\tools\\agy.exe",
      spawnProcess: ({ argv, env }) => {
        capture.argv.push(...argv)
        capture.env = { ...env }
        return {
          stdout: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("Visit https://auth.example.invalid/code\n")); c.close() } }),
          stderr: new ReadableStream<Uint8Array>({ start(c) { c.close() } }),
          stdin: { write: () => {}, end: () => {} },
          exited: Promise.resolve(0),
          kill: () => {},
        }
      },
    })
    const started = await fixture.oauth.start({ harnessId: "antigravity", methodId: "oauth-personal", isolatedProfile: false, label: "WinShared" })
    expect(started.status).toBe("pending")
    expect(capture.argv).not.toContain("--gemini-dir")
    const envKeys = Object.keys(capture.env ?? {}).map((key) => key.toLowerCase())
    expect(envKeys).not.toContain("gemini_api_key")
    await fixture.oauth.cancel({ harnessId: "antigravity", attemptId: started.attemptId })
  }, 15_000)

  const logoutServer = (root: string, mode: "error" | "request" | "silent") => {
    const scriptPath = join(root, `fake-logout-${mode}.mjs`)
    const recordPath = join(root, `record-${mode}.json`)
    writeFileSync(scriptPath, `
      import { writeFileSync } from "node:fs"
      let buf = ""
      const seen = []
      process.stdin.setEncoding("utf8")
      process.stdin.on("data", (chunk) => {
        buf += chunk
        let idx
        while ((idx = buf.indexOf("\\n")) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 1)
          if (line.trim() === "") continue
          const frame = JSON.parse(line)
          seen.push(frame.method)
          if (frame.method === "initialize") {
            ${mode === "error" ? `process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: "boom" } }) + "\\n")` : ""}
            ${mode === "request" ? `process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, method: "session/request_permission", params: {} }) + "\\n")` : ""}
          }
          if (frame.method === "logout") writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(seen))
        }
      })
    `)
    return { scriptPath, recordPath }
  }

  test("defaultAcpLogout rejects an error initialize response and never sends logout", async () => {
    const dir = scratch("acp45-logout-error-")
    const { scriptPath, recordPath } = logoutServer(dir, "error")
    await expect(defaultAcpLogout({
      argv: [process.argv[0] ?? "bun", scriptPath], cwd: dir, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 2_000,
    })).rejects.toThrow(/initialize/)
    expect(existsSync(recordPath)).toBe(false)
  }, 15_000)

  test("defaultAcpLogout rejects a request-shaped initialize response and never sends logout", async () => {
    const dir = scratch("acp45-logout-request-")
    const { scriptPath, recordPath } = logoutServer(dir, "request")
    await expect(defaultAcpLogout({
      argv: [process.argv[0] ?? "bun", scriptPath], cwd: dir, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 2_000,
    })).rejects.toThrow(/initialize/)
    expect(existsSync(recordPath)).toBe(false)
  }, 15_000)

  test("defaultAcpLogout bounds a silent peer by timeout and rejects truthfully", async () => {
    const dir = scratch("acp45-logout-silent-")
    const { scriptPath, recordPath } = logoutServer(dir, "silent")
    const startedAt = Date.now()
    await expect(defaultAcpLogout({
      argv: [process.argv[0] ?? "bun", scriptPath], cwd: dir, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 400,
    })).rejects.toThrow(/initialize/)
    expect(Date.now() - startedAt).toBeLessThan(3_000)
    expect(existsSync(recordPath)).toBe(false)
  }, 15_000)
})
