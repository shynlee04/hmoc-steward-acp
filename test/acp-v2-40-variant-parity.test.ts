import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, type WireObservation } from "../src/acp"
import {
  expandFallbackCandidates,
  platformOfTarget,
  resolveCrossOsEnv,
  SUPPORTED_TARGETS,
  type PlatformIo,
} from "../src/cross-os-platform"
import { markPinnedArtifactLaunch, prepareProfileEngine } from "../src/engine-launch"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  type HarnessProfile,
} from "../src/harness-profile"
import { canonicalSessionOpenerFor } from "../src/harnesses/registry"
import {
  DECLARED_ACP_VERSIONS_BY_TARGET,
  declaredAcpVersionFor,
} from "../src/host-detect-fold.mjs"
import { resolveAcpBinary, resolveLaunch } from "../src/launch-resolution"
import { resolveIsolatedAccountMount } from "../src/opencode/harness-auth-state"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { enc, fakeIo, type FakeFile } from "./support/cross-os-fs"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"

const tempDirs: string[] = []
const activeDrivers: NativeDelegationDriver[] = []

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore => {
  const map = new Map<string, unknown>()
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const writeFakeWrapper = (dir: string, name: string, env: Record<string, string>): string => {
  const bin = join(dir, name)
  writeFileSync(
    bin,
    `#!${process.execPath}\nObject.assign(process.env, ${JSON.stringify(env)})\nawait import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})\n`,
    { mode: 0o755 },
  )
  chmodSync(bin, 0o755)
  return bin
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

interface CapturedNotification {
  readonly method: string
  readonly params: unknown
}

const copilotEventParamsOf = (
  notifications: readonly CapturedNotification[],
): ReadonlyArray<Readonly<Record<string, unknown>>> =>
  notifications.flatMap((entry) => {
    if (entry.method !== "github.com/copilot/sessionEvent" || !isRecord(entry.params)) return []
    return [entry.params]
  })

const ioWithRead = (files: Record<string, FakeFile>): PlatformIo => {
  const base = fakeIo(files)
  return {
    ...base,
    readFile: (filePath) => {
      let entry = files[filePath]
      while (entry !== undefined && entry.kind === "symlink") entry = files[entry.target]
      if (entry === undefined || entry.kind !== "file") {
        throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" })
      }
      return entry.bytes
    },
  }
}

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const text = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
  const error = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
  return { parts, text, error }
}

const callFor = (profile: HarnessProfile, sessionID: string, text: string): LanguageModelV3CallOptions => {
  const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text }] }]
  return {
    prompt,
    headers: {
      "x-opencode-session-id": sessionID,
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
    },
    providerOptions: simulatedNativeIds(profile.provider).providerOptions(prompt, {
      role: { agent: "build", system: "", updates: [] },
    }),
  }
}

afterEach(async () => {
  for (const driver of activeDrivers.splice(0).reverse()) {
    await driver.close().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("ACP-V2-40: Behavioral variant differentiation, Grok/LS discovery, and cross-OS target parity", () => {
  test("github-copilot: cli vs language-server variants diverge behaviorally in agentInfo, facets, and sessionEvent payloads", async () => {
    const dir = scratchDir("acp40-copilot-variants-")
    const cliBin = writeFakeWrapper(dir, "copilot", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "github-copilot",
      FAKE_ACP_VARIANT: "cli",
      FAKE_ACP_SUBAGENTS: "1",
      FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
      FAKE_ACP_LOG: join(dir, "cli-wire.ndjson"),
    })
    const lsBin = writeFakeWrapper(dir, "copilot-language-server", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "github-copilot",
      FAKE_ACP_VARIANT: "language-server",
      FAKE_ACP_SUBAGENTS: "1",
      FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
      FAKE_ACP_LOG: join(dir, "ls-wire.ndjson"),
    })

    const runVariant = async (variant: "cli" | "language-server", bin: string) => {
      const observations: WireObservation[] = []
      const notifications: CapturedNotification[] = []
      const prep = prepareProfileEngine(
        githubCopilotProfile,
        () => ({ optionBin: bin, runtimeVariant: variant }),
        { ...process.env },
      )
      const openSession = canonicalSessionOpenerFor("github-copilot", prep)
      expect(openSession).toBeFunction()
      if (openSession === undefined) throw new Error("missing github-copilot opener")
      const session = await openSession({
        cwd: dir,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, subagents: true },
        events: {
          onObservation: (obs) => observations.push(obs),
          onNotification: (method, params) => {
            notifications.push({ method, params })
          },
        },
      })
      try {
        const created = await session.client.newSession({ cwd: dir })
        const dispatch = await session.client.prompt({
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: `probe-${variant}` }],
        })
        expect(dispatch.kind).toBe("dispatched")
        const settled = await session.client.settleTurn(created.sessionId)
        expect(settled.stopReason).toBe("end_turn")
        return {
          agentInfo: session.capabilities?.initialized?.agentInfo,
          configOptions: created.configOptions ?? [],
          observations,
          notifications,
        }
      } finally {
        await session.close()
      }
    }

    const cliResult = await runVariant("cli", cliBin)
    const lsResult = await runVariant("language-server", lsBin)

    expect(cliResult.agentInfo).toEqual({
      name: "github-copilot-acp",
      title: "GitHub Copilot",
      version: "1.0.129",
    })
    expect(lsResult.agentInfo).toEqual({
      name: "copilot-language-server",
      title: "GitHub Copilot Language Server",
      version: "1.582.0",
    })

    const cliModelFacet = cliResult.configOptions.find((opt) => opt.configId === "model")
    const lsModelFacet = lsResult.configOptions.find((opt) => opt.configId === "model")
    expect(cliModelFacet?.currentValue).toBe("gpt-5.4")
    expect(lsModelFacet?.currentValue).toBe("gpt-4.1-copilot-ls")
    expect(cliResult.configOptions.some((opt) => opt.configId === "allow_all")).toBe(true)
    expect(lsResult.configOptions.some((opt) => opt.configId === "allow_all")).toBe(false)

    expect(cliResult.observations).toEqual([])
    expect(lsResult.observations).toEqual([])
    const cliCopilotEvents = copilotEventParamsOf(cliResult.notifications)
    const lsCopilotEvents = copilotEventParamsOf(lsResult.notifications)
    const cliToolStart = cliCopilotEvents.find((event) => event.type === "tool.execution_start")
    const lsToolStart = lsCopilotEvents.find((event) => event.type === "tool.execution_start")
    expect(isRecord(cliToolStart?.data) ? cliToolStart.data : undefined).toMatchObject({
      toolName: "bash",
      executionMode: "cli",
      model: "gpt-5.4",
    })
    expect(isRecord(lsToolStart?.data) ? lsToolStart.data : undefined).toMatchObject({
      toolName: "powershell",
      executionMode: "language-server",
      model: "gpt-4.1-copilot-ls",
    })
    expect(cliCopilotEvents.some((event) => event.type === "assistant.message_delta")).toBe(false)
    const lsDelta = lsCopilotEvents.find((event) => event.type === "assistant.message_delta")
    expect(isRecord(lsDelta?.data) ? lsDelta.data : undefined).toMatchObject({
      executionMode: "language-server",
      deltaContent: "ls subagent note",
    })
  }, 20_000)

  test("antigravity: agy-cli vs agy-par diverge behaviorally on --gemini-dir rejection, GEMINI_HOME isolation, agentInfo, and catalog", async () => {
    const dir = scratchDir("acp40-agy-variants-")
    const cliDir = join(dir, "cli-store")
    const parDir = join(dir, "par-store")
    const parAuthReqDir = join(dir, "par-auth-req")
    mkdirSync(cliDir, { recursive: true })
    mkdirSync(parDir, { recursive: true })
    mkdirSync(parAuthReqDir, { recursive: true })
    writeFileSync(join(parAuthReqDir, "auth-required"), "1")

    const agyCliBin = writeFakeWrapper(dir, "agy", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "antigravity",
      FAKE_ACP_VARIANT: "agy-cli",
      FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
    })
    const parBundleDir = join(dir, "par-bundle")
    mkdirSync(parBundleDir, { recursive: true })
    writeFileSync(join(parBundleDir, "localharness_external"), "companion")
    const agyParBin = writeFakeWrapper(parBundleDir, "agy_acp_server.par", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "antigravity",
      FAKE_ACP_VARIANT: "agy-par",
      FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
    })

    // 1. agy-par rejects --gemini-dir on argv just like real agy_acp_server.par.
    const parReject = spawnSync(agyParBin, ["--gemini-dir", parDir], { encoding: "utf8" })
    expect(parReject.status).toBe(2)
    expect(parReject.stderr).toContain("--gemini-dir")

    // 2. Drive agy-cli via isolated mount (--gemini-dir) and agy-par via GEMINI_HOME through canonical driver.
    const cliMount = resolveIsolatedAccountMount({
      harnessId: "antigravity",
      accountDir: cliDir,
      mountLayout: antigravityProfile.accountIsolation?.mountLayout,
      runningBinaryVariant: "agy-cli",
      platform: "darwin",
    })
    const parMount = resolveIsolatedAccountMount({
      harnessId: "antigravity",
      accountDir: parDir,
      mountLayout: antigravityProfile.accountIsolation?.mountLayout,
      runningBinaryVariant: "agy-par",
      platform: "darwin",
    })
    if (!cliMount.ok) throw new Error(cliMount.reason)
    if (!parMount.ok) throw new Error(parMount.reason)
    expect(cliMount.extraArgs).toEqual(["--gemini-dir", cliDir, "--app-data-dir", "antigravity-acp"])
    expect(parMount.extraArgs).toBeUndefined()
    expect(parMount.env["GEMINI_HOME"]).toBe(parDir)

    type OkMount = Extract<ReturnType<typeof resolveIsolatedAccountMount>, { readonly ok: true }>
    const driveAgy = async (
      bin: string,
      mount: OkMount,
      sessionID: string,
    ) => {
      const prep = prepareProfileEngine(
        antigravityProfile,
        () => ({ optionBin: bin, extraArgs: mount.extraArgs }),
        { ...process.env },
        mount.env,
      )
      const openSession = canonicalSessionOpenerFor("antigravity", prep)
      if (openSession === undefined) throw new Error("missing antigravity opener")
      const session = await openSession({ cwd: dir, events: {} })
      try {
        const created = await session.client.newSession({ cwd: dir })
        expect(created.sessionId).toBeTruthy()
      } finally {
        await session.close()
      }

      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: memoryStore(),
        prepareEngine: prep,
        openSession,
        spawnEngine: () => {
          throw new Error("expected canonical opener")
        },
        sessionParentage: rootParentage,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
      })
      activeDrivers.push(driver)
      const res = await collectStream((await driver.doStream(callFor(antigravityProfile, sessionID, "hello variant"))).stream)
      expect(res.error).toBeUndefined()
      return { text: res.text, driver, session }
    }

    const cliOpener = canonicalSessionOpenerFor(
      "antigravity",
      prepareProfileEngine(antigravityProfile, () => ({ optionBin: agyCliBin, extraArgs: cliMount.extraArgs }), { ...process.env }, cliMount.env),
    )!
    const parOpener = canonicalSessionOpenerFor(
      "antigravity",
      prepareProfileEngine(antigravityProfile, () => ({ optionBin: agyParBin, extraArgs: parMount.extraArgs }), { ...process.env }, parMount.env),
    )!

    const cliProbe = await cliOpener({ cwd: dir, events: {} })
    const parProbe = await parOpener({ cwd: dir, events: {} })
    try {
      expect(cliProbe.capabilities?.initialized?.agentInfo).toEqual({
        name: "agy-acp",
        title: "Antigravity CLI",
        version: "1.5.26",
      })
      expect(parProbe.capabilities?.initialized?.agentInfo).toEqual({
        name: "agy-acp-server",
        title: "Antigravity Managed Server",
        version: "1.4.3",
      })
      const cliCreated = await cliProbe.client.newSession({ cwd: dir })
      const parCreated = await parProbe.client.newSession({ cwd: dir })
      const selectValues = (options: readonly object[] | undefined, id: string): string[] => {
        const found = options?.find((o) => Reflect.get(o, "configId") === id)
        if (found === undefined || Reflect.get(found, "type") !== "select") return []
        const rawOpts = Reflect.get(found, "options")
        if (!Array.isArray(rawOpts)) return []
        return rawOpts.flatMap((entry) => {
          if (typeof entry !== "object" || entry === null) return []
          const val = Reflect.get(entry, "value")
          return typeof val === "string" ? [val] : []
        })
      }
      const cliModels = selectValues(cliCreated.configOptions, "model")
      const parModels = selectValues(parCreated.configOptions, "model")
      expect(cliModels).toEqual(["gemini-4-argon", "gemini-4-hydrogen"])
      expect(parModels).toEqual(["gemini-4-hydrogen"])
    } finally {
      await cliProbe.close()
      await parProbe.close()
    }

    const cliTurn = await driveAgy(agyCliBin, cliMount, "ses_agy_cli_variant")
    const parTurn = await driveAgy(agyParBin, parMount, "ses_agy_par_variant")
    expect(cliTurn.text).toContain(`[agy-cli geminiDir=${cliDir}]`)
    expect(parTurn.text).toContain(`[agy-par geminiHome=${parDir}]`)

    // 3. agy-par obeys GEMINI_HOME auth state (auth-required in GEMINI_HOME yields -32000).
    const parAuthProbe = await canonicalSessionOpenerFor(
      "antigravity",
      prepareProfileEngine(antigravityProfile, () => ({ optionBin: agyParBin }), { ...process.env }, { GEMINI_HOME: parAuthReqDir }),
    )!({ cwd: dir, events: {} })
    try {
      const err = await parAuthProbe.client.newSession({ cwd: dir }).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      expect(err).toBeInstanceOf(AcpError)
      if (err instanceof AcpError) expect(err.code).toBe(-32000)
    } finally {
      await parAuthProbe.close()
    }
  }, 25_000)

  test("Grok PATH commands (grok, agent) and ~/.grok/bin/agent-host homeFallback resolve without optionBin, plus real handshake", async () => {
    const dir = scratchDir("acp40-grok-discovery-")
    const pathDir = join(dir, "bin")
    const homeDir = join(dir, "home")
    mkdirSync(pathDir, { recursive: true })
    mkdirSync(join(homeDir, ".grok", "bin"), { recursive: true })

    // 1. PATH `grok` (no cursor-agent, no optionBin, no CURSOR_AGENT_BIN/GROK_AGENT_BIN).
    const grokPathBin = writeFakeWrapper(pathDir, "grok", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "cursor",
    })
    const grokEnv: NodeJS.ProcessEnv = { PATH: pathDir, HOME: homeDir }
    const grokLaunch = resolveLaunch(cursorProfile.launch, {}, dir, grokEnv)
    expect(grokLaunch.outcome).toMatchObject({
      kind: "resolved",
      executable: realpathSync(grokPathBin),
      argv: [realpathSync(grokPathBin), "acp"],
      acpBinarySource: "path",
      resolvedViaFallbackCommand: true,
    })

    // Prove real ACP handshake on the discovered PATH `grok` binary.
    const grokPrep = prepareProfileEngine(cursorProfile, () => ({}), grokEnv)
    const grokOpener = canonicalSessionOpenerFor("cursor", grokPrep)
    const grokSession = await grokOpener!({ cwd: dir, events: {} })
    try {
      expect(grokSession.capabilities?.initialized?.agentInfo?.name).toBe("cursor-agent-acp")
    } finally {
      await grokSession.close()
    }

    // 2. PATH `agent` when `cursor-agent` and `grok` are absent.
    rmSync(grokPathBin, { force: true })
    const agentPathBin = writeFakeWrapper(pathDir, "agent", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "cursor",
    })
    const agentLaunch = resolveLaunch(cursorProfile.launch, {}, dir, grokEnv)
    expect(agentLaunch.outcome).toMatchObject({
      kind: "resolved",
      executable: realpathSync(agentPathBin),
      argv: [realpathSync(agentPathBin), "acp"],
      acpBinarySource: "path",
      resolvedViaFallbackCommand: true,
    })

    // 3. `~/.grok/bin/agent-host` homeFallback when PATH is empty and no optionBin is configured.
    rmSync(agentPathBin, { force: true })
    const emptyPath = join(dir, "empty-path")
    mkdirSync(emptyPath, { recursive: true })
    const agentHostBin = writeFakeWrapper(join(homeDir, ".grok", "bin"), "agent-host", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "cursor",
    })
    const homeOnlyEnv: NodeJS.ProcessEnv = { PATH: emptyPath, HOME: homeDir }
    const homeLaunch = resolveLaunch(cursorProfile.launch, {}, dir, homeOnlyEnv)
    expect(homeLaunch.outcome).toMatchObject({
      kind: "resolved",
      executable: realpathSync(agentHostBin),
      argv: [realpathSync(agentHostBin), "acp"],
      acpBinarySource: "home",
    })
    expect(resolveAcpBinary(cursorProfile.launch, {}, dir, homeOnlyEnv, homeLaunch)).toMatchObject({
      path: realpathSync(agentHostBin),
      source: "home",
    })

    // 4. Cross-OS win32 `~/.grok/bin/agent-host.exe` homeFallback without optionBin.
    const winEnv: NodeJS.ProcessEnv = {
      USERPROFILE: "C:\\Users\\o",
      LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local",
      PATH: "C:\\empty",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    }
    const winIo = ioWithRead({
      "C:\\Users\\o\\.grok\\bin\\agent-host.exe": {
        kind: "file",
        bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00]),
        mode: 0o755,
      },
    })
    const winHomeLaunch = resolveLaunch(cursorProfile.launch, {}, "C:\\work", winEnv, {
      platform: "win32",
      arch: "x64",
      io: winIo,
    })
    expect(winHomeLaunch.outcome).toMatchObject({
      kind: "resolved",
      executable: "C:\\Users\\o\\.grok\\bin\\agent-host.exe",
      argv: ["C:\\Users\\o\\.grok\\bin\\agent-host.exe", "acp"],
      acpBinarySource: "home",
    })
  }, 20_000)

  test("copilot-language-server discovers via homeFallback and cliCompanion fallbacks match launch Windows entries", () => {
    const mz = new Uint8Array([0x4d, 0x5a, 0x90, 0x00])

    // 1. POSIX ~/.local/bin/copilot-language-server via homeFallback (both variant and default).
    const posixEnv: NodeJS.ProcessEnv = { HOME: "/Users/o", PATH: "/opt/empty" }
    const posixIo = ioWithRead({
      "/Users/o/.local/bin/copilot-language-server": {
        kind: "file",
        bytes: enc("#!/bin/sh\nexit 0\n"),
        mode: 0o755,
      },
    })
    const posixVariant = resolveLaunch(
      githubCopilotProfile.launch,
      { runtimeVariant: "language-server" },
      "/work",
      posixEnv,
      { platform: "darwin", arch: "arm64", io: posixIo },
    )
    expect(posixVariant.outcome).toMatchObject({
      kind: "resolved",
      executable: "/Users/o/.local/bin/copilot-language-server",
      argv: ["/Users/o/.local/bin/copilot-language-server", "--acp"],
      acpBinarySource: "home",
    })
    // ACP-V2-45: default `cli` mode must NOT fall back to the language-server home entry.
    const posixFallback = resolveLaunch(githubCopilotProfile.launch, {}, "/work", posixEnv, {
      platform: "darwin",
      arch: "arm64",
      io: posixIo,
    })
    expect(posixFallback.outcome).toMatchObject({
      kind: "failed",
      reason: "missing",
    })

    // 2. When only ~/.local/bin/copilot exists, language-server variant must NOT misresolve ~/.local/bin/copilot.
    const copilotCliOnlyIo = ioWithRead({
      "/Users/o/.local/bin/copilot": { kind: "file", bytes: enc("#!/bin/sh\nexit 0\n"), mode: 0o755 },
    })
    const lsMiss = resolveLaunch(
      githubCopilotProfile.launch,
      { runtimeVariant: "language-server" },
      "/work",
      posixEnv,
      { platform: "darwin", arch: "arm64", io: copilotCliOnlyIo },
    )
    expect(lsMiss.outcome.kind).toBe("failed")

    // 3. Windows .exe / .cmd homeFallback for copilot-language-server.
    const winEnv: NodeJS.ProcessEnv = {
      USERPROFILE: "C:\\Users\\o",
      LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local",
      PATH: "C:\\empty",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    }
    const winIo = ioWithRead({
      "C:\\Users\\o\\.local\\bin\\copilot-language-server.cmd": {
        kind: "file",
        bytes: enc("@echo off\n"),
        mode: 0o755,
      },
    })
    const winVariant = resolveLaunch(
      githubCopilotProfile.launch,
      { runtimeVariant: "language-server" },
      "C:\\work",
      winEnv,
      { platform: "win32", arch: "x64", io: winIo },
    )
    expect(winVariant.outcome).toMatchObject({
      kind: "resolved",
      executable: "C:\\Users\\o\\.local\\bin\\copilot-language-server.cmd",
      argv: ["C:\\Users\\o\\.local\\bin\\copilot-language-server.cmd", "--acp"],
      acpBinarySource: "home",
    })

    // 4. Companion Windows homeFallback alignment (while keeping antigravityProfile.launch.cliCompanion intact).
    expect(antigravityProfile.launch.cliCompanion).toEqual({ command: "agy" })
    const winCtx = resolveCrossOsEnv({ platform: "win32", arch: "x64", env: winEnv })
    expect(expandFallbackCandidates(devinProfile.launch.cliCompanion?.homeFallback ?? [], winCtx)).toEqual(
      expandFallbackCandidates(devinProfile.launch.homeFallback ?? [], winCtx),
    )
    expect(expandFallbackCandidates(cursorProfile.launch.cliCompanion?.homeFallback ?? [], winCtx)).toEqual(
      expandFallbackCandidates(cursorProfile.launch.homeFallback ?? [], winCtx),
    )
    const devinCompanionIo = ioWithRead({
      "C:\\Users\\o\\AppData\\Local\\devin\\cli\\bin\\devin.exe": { kind: "file", bytes: mz, mode: 0o755 },
    })
    expect(devinCompanionIo.stat?.("C:\\Users\\o\\AppData\\Local\\devin\\cli\\bin\\devin.exe").isFile()).toBe(true)
  }, 20_000)

  test("cross-OS antigravity argv preserves --uid= for linux targets evaluated on darwin in both resolveLaunch and pinned cold-restart prepareProfileEngine", () => {
    const linuxPar = "/opt/antigravity/agy_acp_server.par"
    const shebang = enc("#!/bin/sh\nexit 0\n")
    const io = ioWithRead({
      [linuxPar]: { kind: "file", bytes: shebang, mode: 0o755 },
    })
    const env: NodeJS.ProcessEnv = { HOME: "/Users/o", PATH: "/opt/empty" }

    // 1. resolveLaunch targeting linux-x64 and linux-arm64 (evaluated on any host OS, including darwin).
    for (const arch of ["x64", "arm64"] as const) {
      const resolved = resolveLaunch(
        antigravityProfile.launch,
        { optionBin: linuxPar },
        "/work",
        env,
        { platform: "linux", arch, io },
      )
      expect(resolved.outcome.kind).toBe("resolved")
      if (resolved.outcome.kind === "resolved") {
        expect(resolved.outcome.argv).toEqual([linuxPar, "--uid="])
      }
    }

    // 2. Darwin and Windows targets omit --uid=.
    const darwinResolved = resolveLaunch(
      antigravityProfile.launch,
      { optionBin: linuxPar },
      "/work",
      env,
      { platform: "darwin", arch: "arm64", io },
    )
    expect(darwinResolved.outcome.kind).toBe("resolved")
    if (darwinResolved.outcome.kind === "resolved") {
      expect(darwinResolved.outcome.argv).toEqual([linuxPar])
    }

    // 3. Pinned cold-restart rebuild in prepareProfileEngine preserves --uid= for linux osTarget.
    const resolvedLinux = resolveLaunch(
      antigravityProfile.launch,
      { optionBin: linuxPar },
      "/work",
      env,
      { platform: "linux", arch: "x64", io },
    )
    if (resolvedLinux.outcome.kind !== "resolved") throw new Error("expected resolved linux launch")
    const pinned = markPinnedArtifactLaunch({
      ...resolvedLinux.outcome,
      argv: [linuxPar],
    })
    const prep = prepareProfileEngine(antigravityProfile, () => ({ optionBin: linuxPar }), env)
    const prepared = prep({
      cwd: "/work",
      events: {},
      launch: pinned,
      osTarget: { platform: "linux", arch: "x64", io },
    })
    expect(prepared.resolvedLaunch?.argv).toEqual([linuxPar, "--uid="])
  }, 20_000)

  test("installer fold per-target declared versions match antigravityProfile.launch.acpVersionForTarget and separate standalone agy CLI", () => {
    for (const target of SUPPORTED_TARGETS) {
      const platform = platformOfTarget(target)
      const arch = target.endsWith("arm64") ? "arm64" : "x64"
      if (platform === undefined) throw new Error(`missing platform for ${target}`)
      const expected = antigravityProfile.launch.acpVersionForTarget?.(platform, arch) ?? null
      expect(DECLARED_ACP_VERSIONS_BY_TARGET["antigravity"]?.[target] ?? null, target).toBe(expected)
      expect(declaredAcpVersionFor("antigravity", platform, arch), target).toBe(expected)
      expect(
        declaredAcpVersionFor("antigravity", platform, arch, "/opt/antigravity/agy_acp_server.par"),
        `${target} par`,
      ).toBe(expected)
      expect(
        declaredAcpVersionFor("antigravity", platform, arch, "/usr/local/bin/agy"),
        `${target} standalone agy CLI`,
      ).toBeNull()
    }
  }, 20_000)
})
