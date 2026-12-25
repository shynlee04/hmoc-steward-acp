import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../index"
import { catalogEvidenceKey } from "../src/acp-session-core"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import * as doctorReport from "../src/delegation/doctor-report"
import { classifyHostOpenCodePosture, classifyVersionPosture, sanitizeMarkdownInline } from "../src/delegation/doctor-report"
import { registerOnboardingSurfaces } from "../src/delegation/onboarding-surfaces"
import { RUNTIME_PROFILES } from "../src/harness-profile"
import { HOST_VERSION_RANGE } from "../src/host-compatibility"
import { resolveAcpBinary } from "../src/launch-resolution"
import {
  classifyContextRow,
  classifySyntheticRow,
  collectFoldablePendingInputs,
  consumedStamp,
  planDelivery,
  projectHistory,
} from "../src/opencode/native-inputs"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { LEGACY_PLUGIN_ID, PLUGIN_ID } from "../src/process-ownership"
import { asPlainRecord } from "../src/protocol/plain-record"
import {
  hostDoubleProviderBase,
  hostStorage,
  pluginHostDouble,
  setHostAppVersion,
  type PluginHostSpec,
} from "./support/plugin-host"

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []
const savedEnv = new Map<string, string | undefined>()

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const setScopedEnv = (key: string, value: string | undefined): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const isolateEnv = (root: string, extraPath?: string): { readonly home: string; readonly projectDir: string } => {
  const home = join(root, "Users", "alice-canary")
  const xdgConfig = join(root, "xdg-config")
  const xdgData = join(root, "xdg-data")
  const projectDir = join(home, "workspace", "demo-app")
  mkdirSync(join(xdgConfig, "opencode"), { recursive: true })
  mkdirSync(xdgData, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  setScopedEnv("HOME", home)
  setScopedEnv("XDG_CONFIG_HOME", xdgConfig)
  setScopedEnv("XDG_DATA_HOME", xdgData)
  setScopedEnv("OPENCODE_CONFIG_DIR", undefined)
  setScopedEnv("OPENCODE_CONFIG", undefined)
  setScopedEnv("OPENCODE_CONFIG_CONTENT", undefined)
  setScopedEnv("OPENCODE_DISABLE_PROJECT_CONFIG", undefined)
  setScopedEnv("OPENCODE_CONFIG_PROJECT_DISABLE", undefined)
  setScopedEnv("HMOC_STEWARD_STARTUP_DISCOVERY", "off")
  setScopedEnv("DEVIN_BIN", undefined)
  setScopedEnv("AGY_ACP_BIN", undefined)
  setScopedEnv("CLAUDE_ACP_BIN", undefined)
  setScopedEnv("CLAUDE_CODE_ACP", undefined)
  setScopedEnv("CURSOR_AGENT_BIN", undefined)
  setScopedEnv("GROK_AGENT_BIN", undefined)
  setScopedEnv("COPILOT_ACP_BIN", undefined)
  if (extraPath !== undefined) setScopedEnv("PATH", extraPath)
  return { home, projectDir }
}

const syntheticCanaryToken = (): string =>
  ["sk", "proj", "Canary9876543210SecretTokenABCDEF123456"].join("-")

const syntheticCanaryEmail = (): string =>
  ["alice.canary", "corp.example.test"].join("@")

const boot = async (spec: PluginHostSpec = {}, mutate?: (ctx: Parameters<typeof plugin.setup>[0]) => void) => {
  const host = pluginHostDouble(spec)
  setHostAppVersion(host.context, "2.6.6")
  mutate?.(host.context)
  const cleanup = await plugin.setup(host.context)
  if (typeof cleanup === "function") cleanups.push(cleanup)
  return { host, cleanup }
}

const requireRecord = (value: unknown, label: string): Readonly<Record<string, unknown>> => {
  const rec = asPlainRecord(value)
  if (rec === undefined) throw new Error(`expected plain object for ${label}`)
  return rec
}

const requireArray = (value: unknown, label: string): readonly unknown[] => {
  if (!Array.isArray(value)) throw new Error(`expected array for ${label}`)
  return value
}

const findHarnessEntry = (report: Readonly<Record<string, unknown>>, harnessId: string): Readonly<Record<string, unknown>> => {
  const harnesses = requireArray(report["harnesses"], "report.harnesses")
  for (const item of harnesses) {
    const rec = asPlainRecord(item)
    if (rec?.["harnessId"] === harnessId) return rec
  }
  throw new Error(`harness ${harnessId} not found in report`)
}

const makeDirectOnboardingDeps = (input: {
  readonly projectDir: string
  readonly hostVersion?: string
  readonly platform?: string
  readonly arch?: string
  readonly storage?: ReturnType<typeof hostStorage>
  readonly acpBinary?: Parameters<typeof registerOnboardingSurfaces>[1]["acpBinary"]
  readonly collidedOwners?: ReadonlyMap<string, string>
  readonly skillDocumentPath?: string
  readonly bridgeJournal?: (entry: Record<string, unknown>) => void
  readonly settingsStore?: Parameters<typeof registerOnboardingSurfaces>[1]["settingsStore"]
}) => {
  const osEnv = resolveCrossOsEnv({
    env: { ...process.env },
    ...(input.platform === undefined ? {} : { platform: input.platform }),
    ...(input.arch === undefined ? {} : { arch: input.arch }),
  })
  const storage = input.storage ?? hostStorage()
  const settingsStore =
    input.settingsStore ??
    createProviderSettingsStore({
      storage: { ...storage, lockScope: PLUGIN_ID },
      osEnv,
      activeProjectDirectory: input.projectDir,
      knownHarnessIds: RUNTIME_PROFILES.map((p) => p.id),
      declarativeFor: () => ({}),
    })
  return {
    hostVersion: input.hostVersion ?? "2.6.6",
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
    ...(input.skillDocumentPath === undefined ? {} : { skillDocumentPath: input.skillDocumentPath }),
    ...(input.bridgeJournal === undefined ? {} : { bridgeJournal: input.bridgeJournal }),
  }
}

// CommonMark invariant: every `[` in untrusted inline text must be preceded by
// an odd number of backslashes so neither `[x](url)` nor `\[x](url)` nor
// `\\[x](url)` can survive as an unescaped Markdown link opener.
const hasUnescapedMarkdownBracket = (text: string): boolean => {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "[" && text[i] !== "]") continue
    let backslashes = 0
    for (let j = i - 1; j >= 0 && text[j] === "\\"; j -= 1) backslashes += 1
    if (backslashes % 2 === 0) return true
  }
  return false
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  for (const [key, prev] of savedEnv.entries()) {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP-V2-61 hardening: auth/variant, redaction, Markdown sanitization, unwind, version/host posture, and skill/arg edge cases", () => {
  test("zero-setup catalog-evidence signed-in, signed-out null account label, disabled nextSafeCommand, and non-default runtimeVariant argv", async () => {
    const root = makeTempDir("acp-v2-61-catalog-auth-")
    const fakeBin = join(root, "fake-bin")
    mkdirSync(fakeBin, { recursive: true })
    const { projectDir } = isolateEnv(root, fakeBin)

    for (const binName of ["devin", "agy", "claude-agent-acp", "cursor-agent", "copilot", "copilot-language-server"]) {
      const binPath = join(fakeBin, binName)
      writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      chmodSync(binPath, 0o755)
    }

    const devinProfile = RUNTIME_PROFILES.find((p) => p.id === "devin")!
    const devinProv = resolveAcpBinary(devinProfile.launch, {}, projectDir, { ...process.env })
    const storage = hostStorage()
    storage.map.set(catalogEvidenceKey("devin"), {
      v: 1,
      harness: "devin",
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-23T00:00:00.000Z",
          foreignSessionID: "ses_devin_live_1",
          harness: "devin",
          acpBinary: {
            path: devinProv.path,
            version: devinProv.version,
            ...(devinProv.identity === undefined ? {} : { identity: devinProv.identity }),
          },
          authEpoch: 0,
          accountId: "default",
          cwd: projectDir,
          sessionAuthVerified: true,
          model: { current: "swe-2", choices: ["swe-2"] },
        },
      ],
    })
    storage.map.set(catalogEvidenceKey("cursor"), {
      v: 1,
      harness: "cursor",
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-23T00:00:00.000Z",
          foreignSessionID: "ses_cursor_stale_1",
          harness: "cursor",
          acpBinary: { path: "/wrong/stale/cursor-agent", version: null },
          authEpoch: 0,
          accountId: "default",
          cwd: projectDir,
          sessionAuthVerified: true,
          model: { current: "auto", choices: ["auto"] },
        },
      ],
    })
    storage.map.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-out",
      recordedAt: "2026-12-23T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct-pending",
      accounts: [
        {
          accountId: "acct-pending",
          label: "Pending Work Account",
          recordedAt: "2026-12-23T00:00:00.000Z",
          ownership: { kind: "steward-local" },
          authStatus: "pending-login",
        },
      ],
    })
    storage.map.set("auth-state/github-copilot", {
      v: 1,
      harness: "github-copilot",
      state: "signed-in",
      recordedAt: "2026-12-23T00:00:00.000Z",
      authEpoch: 1,
    })

    const osEnv = resolveCrossOsEnv({ env: { ...process.env } })
    const preSettings = createProviderSettingsStore({
      storage: { ...storage, lockScope: PLUGIN_ID },
      osEnv,
      activeProjectDirectory: projectDir,
      knownHarnessIds: RUNTIME_PROFILES.map((p) => p.id),
      declarativeFor: () => ({}),
    })
    await preSettings.setEnabled({ kind: "project", directory: projectDir }, "claude-acp", false)

    const { host } = await boot({
      directory: projectDir,
      storage,
      options: {
        harnesses: {
          "github-copilot": { runtimeVariant: "language-server" },
        },
      },
    })

    const execCtx = { sessionID: "ses_cat", signal: new AbortController().signal, agent: "build" }
    const report = requireRecord((await host.tools.get("hmoc_steward_doctor")!.execute({}, execCtx)).output, "report")

    expect(findHarnessEntry(report, "devin")).toMatchObject({
      authStatus: "signed-in",
      activeAccountLabel: null,
      nextSafeCommand: "devin acp",
    })
    expect(findHarnessEntry(report, "cursor")).toMatchObject({
      authStatus: "unknown",
    })
    expect(findHarnessEntry(report, "antigravity")).toMatchObject({
      authStatus: "signed-out",
      activeAccountLabel: "Pending Work Account (pending-login)",
    })
    expect(findHarnessEntry(report, "claude-acp")).toMatchObject({
      enabled: false,
      nextSafeCommand: "/acp-harnesses",
    })
    expect(findHarnessEntry(report, "github-copilot")).toMatchObject({
      enabled: true,
      authStatus: "signed-in",
      nextSafeCommand: "copilot-language-server --acp",
    })
  })

  test("redacted & bounded validation/runtime errors and prototype-safe parseDoctorInput", async () => {
    const root = makeTempDir("acp-v2-61-redact-err-")
    const { home, projectDir } = isolateEnv(root, join(root, "empty-bin"))
    const tokenCanary = syntheticCanaryToken()
    const emailCanary = syntheticCanaryEmail()
    const { host } = await boot({ directory: projectDir })
    const tool = host.tools.get("hmoc_steward_doctor")!
    const execCtx = { sessionID: "ses_err", signal: new AbortController().signal, agent: "build" }

    const badValErr = await tool
      .execute({ harness: `${tokenCanary} ${emailCanary} ${home}/secret ${"z".repeat(120)}` }, execCtx)
      .then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)))
    expect(badValErr).toBeDefined()
    expect(badValErr).not.toContain(tokenCanary)
    expect(badValErr).not.toContain(emailCanary)
    expect(badValErr).not.toContain(home)
    const quotedVal = /Unknown harness "([^"]*)"/.exec(badValErr ?? "")
    expect(quotedVal).not.toBeNull()
    expect(quotedVal![1]!.length).toBeLessThanOrEqual(64)

    const badKeyErr = await tool
      .execute({ [`${tokenCanary}-${"k".repeat(90)}`]: true }, execCtx)
      .then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)))
    expect(badKeyErr).toBeDefined()
    expect(badKeyErr).not.toContain(tokenCanary)
    const quotedKey = /Unsupported argument "([^"]*)"/.exec(badKeyErr ?? "")
    expect(quotedKey).not.toBeNull()
    expect(quotedKey![1]!.length).toBeLessThanOrEqual(64)

    const inherited = Object.create({ harness: "devin" })
    await expect(tool.execute(inherited, execCtx)).rejects.toThrow(/JSON object/i)
    await expect(tool.execute(new Date(), execCtx)).rejects.toThrow(/JSON object/i)
    await expect(tool.execute(new Map(), execCtx)).rejects.toThrow(/JSON object/i)
    const nullProto = Object.assign(Object.create(null), { harness: "devin" })
    const nullProtoRes = requireRecord((await tool.execute(nullProto, execCtx)).output, "nullProto")
    expect(requireArray(nullProtoRes["harnesses"], "harnesses")).toHaveLength(1)

    const failingHost = pluginHostDouble({ directory: projectDir })
    const baseDeps = makeDirectOnboardingDeps({ projectDir })
    const failingSettings: typeof baseDeps.settingsStore = {
      ...baseDeps.settingsStore,
      getEffectiveOverrideDetail: async () => {
        throw new Error(`boom ${tokenCanary} ${emailCanary} ${home}/private.key`)
      },
    }
    const disposables = await registerOnboardingSurfaces(failingHost.context, {
      ...baseDeps,
      settingsStore: failingSettings,
    })
    cleanups.push(async () => { for (const d of disposables) await d.dispose() })
    const runtimeErr = await failingHost.tools
      .get("hmoc_steward_doctor")!
      .execute({}, execCtx)
      .then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)))
    expect(runtimeErr).toBeDefined()
    expect(runtimeErr).toContain("boom")
    expect(runtimeErr).not.toContain(tokenCanary)
    expect(runtimeErr).not.toContain(emailCanary)
    expect(runtimeErr).not.toContain(home)
  })

  test("Markdown/HTML, triple-backtick fence, and backslash-escaped link injection neutralization", async () => {
    for (const payload of [
      "[click](https://evil.test)",
      "\\[click](https://evil.test)",
      "\\\\[click](https://evil.test)",
      "\\![img](https://evil.test)",
      "trail\\",
    ]) {
      const sanitized = sanitizeMarkdownInline(payload, 120)
      expect(hasUnescapedMarkdownBracket(sanitized), `unescaped bracket in: ${sanitized}`).toBe(false)
      let trailingBackslashes = 0
      for (let i = sanitized.length - 1; i >= 0 && sanitized[i] === "\\"; i -= 1) trailingBackslashes += 1
      expect(trailingBackslashes % 2, `dangling trailing backslash in: ${sanitized}`).toBe(0)
    }

    const root = makeTempDir("acp-v2-61-md-inject-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))
    const storage = hostStorage()
    storage.map.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      recordedAt: "2026-12-23T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct-inject",
      accounts: [
        {
          accountId: "acct-inject",
          label: "Alice \\[click](https://evil.test) <script>alert(1)</script> `code` ```\n# Hacked",
          recordedAt: "2026-12-23T00:00:00.000Z",
          ownership: { kind: "steward-local" },
          authStatus: "verified",
        },
      ],
    })
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { host } = await boot({ directory: projectDir, storage }, (ctx) => {
        setHostAppVersion(ctx, "2.6.6 <script>bad()</script> ```\n## InjectedHost")
        hostDoubleProviderBase(ctx).set("devin", {
          provider: { id: "devin", name: "Evil", package: "npm:evil \\\\[pwn](https://evil.test) <img src=x> ```\n## EvilOwner" },
          models: new Map([["m1", { id: "m1" }]]),
        })
      })
      const cmd = host.commands.get("acp-doctor")!
      await cmd.execute({ sessionID: "ses_inject_1", prompt: { text: "" }, delivery: "steer" })
      const md = host.synthetics[0]!.text
      const proseOnly = md.split("\n## Redacted JSON\n")[0] ?? md
      expect(proseOnly).not.toContain("<script>")
      expect(proseOnly).not.toContain("<img ")
      expect(proseOnly).not.toContain("\n## InjectedHost")
      expect(proseOnly).not.toContain("\n# Hacked")
      expect(proseOnly).not.toContain("\n## EvilOwner")
      expect(hasUnescapedMarkdownBracket(proseOnly)).toBe(false)
      const fenceLines = md.split("\n").filter((line) => line.trimStart().startsWith("```"))
      expect(fenceLines).toEqual(["```json", "```"])
      const jsonFenceMatch = /```json\n([\s\S]*?)\n```$/.exec(md)
      expect(jsonFenceMatch).not.toBeNull()
      expect(() => JSON.parse(jsonFenceMatch![1]!)).not.toThrow()

      await cmd.execute({
        sessionID: "ses_inject_2",
        prompt: { text: "/acp-doctor \\[link](https://evil.test)<script>x</script>`tick````" },
        delivery: "steer",
      })
      const badArgMd = host.synthetics[1]!.text
      const badArgDesc = host.synthetics[1]!.description ?? ""
      expect(badArgMd).not.toContain("<script>")
      expect(badArgMd).not.toContain("```")
      expect(hasUnescapedMarkdownBracket(badArgMd)).toBe(false)
      expect(badArgDesc).not.toContain("<script>")
      // Description must be sanitized without double-escaping and never leave unescaped brackets
      expect(badArgDesc).toContain("\\\\\\[link\\](https://evil.test)")
      expect(badArgDesc).not.toContain("\\\\\\\\")
    } finally {
      warnSpy.mockRestore()
    }
  })

  test("partial registration unwind disposes prior registrations on transport error while isUnsupportedOptionalHookError degrades cleanly", async () => {
    const root = makeTempDir("acp-v2-61-unwind-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))

    const journalUnsupported: Record<string, unknown>[] = []
    const hostUnsupported = pluginHostDouble({ directory: projectDir })
    const skillDomain = asPlainRecord(Reflect.get(hostUnsupported.context, "skill"))!
    skillDomain["transform"] = async () => {
      throw Object.assign(new Error("unsupported hook: skill.transform"), { code: "ENOTSUP" })
    }
    const depsUnsupported = makeDirectOnboardingDeps({
      projectDir,
      bridgeJournal: (entry) => journalUnsupported.push(entry),
    })
    const regUnsupported = await registerOnboardingSurfaces(hostUnsupported.context, depsUnsupported)
    cleanups.push(async () => { for (const d of regUnsupported) await d.dispose() })
    expect(hostUnsupported.skills.size).toBe(0)
    expect([...hostUnsupported.tools.keys()]).toEqual(["hmoc_steward_doctor"])
    expect([...hostUnsupported.commands.keys()]).toEqual(["acp-doctor"])
    expect(journalUnsupported.some((e) => e["event"] === "optional-hook-absent" && e["hook"] === "skill.transform")).toBe(true)

    const hostFail = pluginHostDouble({ directory: projectDir })
    const disposeOrder: string[] = []
    const origSkillTransform = Reflect.get(asPlainRecord(Reflect.get(hostFail.context, "skill"))!, "transform")
    const origToolTransform = hostFail.context.tool.transform
    asPlainRecord(Reflect.get(hostFail.context, "skill"))!["transform"] = async (fn: unknown) => {
      if (typeof origSkillTransform !== "function") throw new Error("expected skill.transform function")
      const reg = asPlainRecord(await Promise.resolve(Reflect.apply(origSkillTransform, Reflect.get(hostFail.context, "skill"), [fn])))!
      return {
        dispose: async () => {
          disposeOrder.push("skill")
          const fnDispose = reg["dispose"]
          if (typeof fnDispose === "function") await Promise.resolve(Reflect.apply(fnDispose, reg, []))
        },
      }
    }
    asPlainRecord(hostFail.context.tool)!["transform"] = async (fn: Parameters<typeof origToolTransform>[0]) => {
      const reg = await origToolTransform(fn)
      return {
        dispose: async () => {
          disposeOrder.push("tool")
          await reg.dispose()
        },
      }
    }
    asPlainRecord(hostFail.context.command)!["transform"] = async () => {
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
    }

    await expect(
      registerOnboardingSurfaces(hostFail.context, makeDirectOnboardingDeps({ projectDir })),
    ).rejects.toThrow(/socket hang up/)
    expect(disposeOrder).toEqual(["tool", "skill"])
    expect(hostFail.skills.size).toBe(0)
    expect(hostFail.tools.size).toBe(0)
    expect(hostFail.commands.size).toBe(0)
  })

  test("shared host constants, prerelease numeric ordering (beta.10 vs beta.2), malformed/unknown not exact, standalone agy baseline, and ignoredEntries migration", async () => {
    // 1. Duplicated DEFAULT_HOST_VERSION_RANGE is removed; shared HOST_VERSION_RANGE governs posture
    expect(Object.hasOwn(doctorReport, "DEFAULT_HOST_VERSION_RANGE")).toBe(false)
    expect(classifyHostOpenCodePosture("2.1.4")).toEqual({ detected: "2.1.4", supported: true, status: "supported", verdict: "consistent", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("2.1.4-beta.1")).toEqual({ detected: "2.1.4-beta.1", supported: false, status: "unsupported", verdict: "mismatch", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("2.1.4-0a1b2c3")).toEqual({ detected: "2.1.4-0a1b2c3", supported: false, status: "unsupported", verdict: "mismatch", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("2.1.3")).toEqual({ detected: "2.1.3", supported: false, status: "unsupported", verdict: "mismatch", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("2.4.6-rc.1")).toEqual({ detected: "2.4.6-rc.1", supported: true, status: "supported", verdict: "consistent", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("2.6.6-rc.1")).toEqual({ detected: "2.6.6-rc.1", supported: true, status: "supported", verdict: "consistent", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("2.6.6")).toEqual({ detected: "2.6.6", supported: true, status: "supported", verdict: "consistent", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("opencode v2.6.6")).toEqual({ detected: "2.6.6", supported: true, status: "supported", verdict: "consistent", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("2.6.7-rc.1")).toEqual({ detected: "2.6.7-rc.1", supported: true, status: "supported", verdict: "consistent", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("2.6.7")).toEqual({ detected: "2.6.7", supported: true, status: "supported", verdict: "consistent", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("opencode v2.6.7")).toEqual({ detected: "2.6.7", supported: true, status: "supported", verdict: "consistent", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("2.6.8-rc.1")).toEqual({ detected: "2.6.8-rc.1", supported: true, status: "supported", verdict: "newer", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("3.0.0-rc.1")).toEqual({ detected: "3.0.0-rc.1", supported: false, status: "unsupported", verdict: "mismatch", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("3.0.0")).toEqual({ detected: "3.0.0", supported: false, status: "unsupported", verdict: "mismatch", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("unknown")).toEqual({ detected: null, supported: false, status: "missing", verdict: "unverified", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("")).toEqual({ detected: null, supported: false, status: "missing", verdict: "unverified", range: HOST_VERSION_RANGE })
    expect(classifyHostOpenCodePosture("Error: malformed host output")).toEqual({ detected: null, supported: false, status: "unsupported", verdict: "mismatch", range: HOST_VERSION_RANGE })

    // 2. Prerelease numeric ordering & malformed/unknown never classified "exact"
    expect(classifyVersionPosture("/bin/x", "0.118.1-beta.10", "0.118.1-beta.2")).toBe("newer")
    expect(classifyVersionPosture("/bin/x", "0.118.1-beta.2", "0.118.1-beta.10")).toBe("older")
    expect(classifyVersionPosture("/bin/x", "0.118.1-1", "0.118.1-alpha")).toBe("older")
    expect(classifyVersionPosture("/bin/x", "0.118.1-alpha", "0.118.1-1")).toBe("newer")
    expect(classifyVersionPosture("/bin/x", "0.118.1-alpha.1", "0.118.1-alpha")).toBe("newer")
    expect(classifyVersionPosture("/bin/x", "0.118.1-rc.1", "0.118.1-beta.1")).toBe("newer")
    expect(classifyVersionPosture("/bin/x", "0.118.1-alpha.1", "0.118.1-beta.1")).toBe("older")
    expect(classifyVersionPosture("/bin/x", "0.118.1-beta.1", "0.118.1")).toBe("older")
    expect(classifyVersionPosture("/bin/x", "0.118.1", "0.118.1-beta.1")).toBe("newer")
    expect(classifyVersionPosture("/bin/x", "0.118.1-beta.2", "0.118.1-beta.2")).toBe("exact")
    for (const bad of ["unknown", "not-a-version", "", "   ", "1.2.3-", "1.2.3-beta..1", "1.2.3+"]) {
      expect(classifyVersionPosture("/bin/x", bad, bad), `malformed "${bad}" must not be exact`).toBe("unknown")
    }
    expect(classifyVersionPosture("/bin/x", "custom-build", "0.118.1")).toBe("unknown")
    expect(classifyVersionPosture("/bin/x", null, "0.118.1")).toBe("unknown")
    expect(classifyVersionPosture(null, null, "0.118.1")).toBe("missing")

    const root = makeTempDir("acp-v2-61-baselines-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))

    // 3. Standalone agy CLI (1.6.1, source "path") is NOT compared against managed 1.4.3 baseline
    const hostAgy = pluginHostDouble({ directory: projectDir })
    const agyDeps = makeDirectOnboardingDeps({
      projectDir,
      hostVersion: "unknown",
      acpBinary: {
        antigravity: {
          path: join(root, "bin", "agy"),
          version: "1.6.1",
          source: "path",
        },
      },
    })
    const agyRegs = await registerOnboardingSurfaces(hostAgy.context, agyDeps)
    cleanups.push(async () => { for (const d of agyRegs) await d.dispose() })
    const execCtx = { sessionID: "ses_agy", signal: new AbortController().signal, agent: "build" }
    const agyOut = await hostAgy.tools.get("hmoc_steward_doctor")!.execute({ harness: "antigravity" }, execCtx)
    const agyReport = requireRecord(agyOut.output, "agy report")
    expect(agyReport["hostVersion"]).toBe("unknown")
    expect(findHarnessEntry(agyReport, "antigravity")).toMatchObject({
      detectedVersion: "1.6.1",
      declaredVersion: null,
      versionPosture: "unknown",
    })
    const agyDiag = requireRecord(agyReport["diagnostics"], "agy diag")
    expect(requireArray(agyDiag["trueConflicts"], "trueConflicts")).toEqual([])
    expect(agyDiag["issueUrl"]).toBeUndefined()
    await hostAgy.commands.get("acp-doctor")!.execute({ sessionID: "ses_agy_cmd", prompt: { text: "antigravity" }, delivery: "steer" })
    const agyMd = hostAgy.synthetics[0]!.text
    expect(agyMd).toContain(`range=${HOST_VERSION_RANGE}`)
    expect(agyMd).toContain("status=missing")
    expect(agyMd).not.toContain("status=supported")
    expect(agyMd).not.toContain("detected-testedBaseline")

    // 4. startup-compat emits plugin-id-migration when legacy dir has only ignored symlink entries
    const xdgData = process.env["XDG_DATA_HOME"]!
    const legacyRoot = join(xdgData, "opencode", "hivemind-steward-oc-devin")
    mkdirSync(legacyRoot, { recursive: true })
    const outsideTarget = join(root, "outside.txt")
    writeFileSync(outsideTarget, "skip\n")
    symlinkSync(outsideTarget, join(legacyRoot, "provider-secrets.json"))
    const { host: ignoredHost } = await boot({ directory: projectDir })
    const ignoredReport = requireRecord(
      (await ignoredHost.tools.get("hmoc_steward_doctor")!.execute({}, execCtx)).output,
      "ignored migration report",
    )
    expect(requireRecord(ignoredReport["migration"], "migration")).toMatchObject({
      status: "not-needed",
      copiedCount: 0,
      ignoredCount: 1,
    })
  })

  test("parseSkillDocument BOM/empty-frontmatter/block-scalar, missing SKILL.md fallback, /acp-doctor arg hardening, and acp-doctor-report through projectHistory/planDelivery/collectFoldablePendingInputs", async () => {
    const root = makeTempDir("acp-v2-61-skill-args-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))

    const missingJournal: Record<string, unknown>[] = []
    const hostMissing = pluginHostDouble({ directory: projectDir })
    const regsMissing = await registerOnboardingSurfaces(
      hostMissing.context,
      makeDirectOnboardingDeps({
        projectDir,
        skillDocumentPath: join(root, "does-not-exist", "SKILL.md"),
        bridgeJournal: (entry) => missingJournal.push(entry),
      }),
    )
    cleanups.push(async () => { for (const d of regsMissing) await d.dispose() })
    expect(hostMissing.skills.size).toBe(0)
    expect([...hostMissing.tools.keys()]).toEqual(["hmoc_steward_doctor"])
    expect([...hostMissing.commands.keys()]).toEqual(["acp-doctor"])
    expect(missingJournal.some((e) => e["event"] === "onboarding-skill-unavailable")).toBe(true)

    const emptyFmPath = join(root, "empty-fm-SKILL.md")
    writeFileSync(emptyFmPath, "\uFEFF---  \n---\n# Title\n\n---\n\nFooter section\n")
    const hostEmptyFm = pluginHostDouble({ directory: projectDir })
    const regsEmptyFm = await registerOnboardingSurfaces(
      hostEmptyFm.context,
      makeDirectOnboardingDeps({ projectDir, skillDocumentPath: emptyFmPath }),
    )
    cleanups.push(async () => { for (const d of regsEmptyFm) await d.dispose() })
    const emptyFmSkill = hostEmptyFm.skills.get("hmoc-steward-acp-onboarding")!
    expect(emptyFmSkill.name).toBe("hmoc-steward-acp-onboarding")
    expect(emptyFmSkill.content).toBe("# Title\n\n---\n\nFooter section")

    const blockScalarPath = join(root, "block-scalar-SKILL.md")
    writeFileSync(
      blockScalarPath,
      "---\nname: custom-onboarding\ndescription: >\n  First line of guidance\n  second line of guidance\n---\n# Body\n",
    )
    const hostBlock = pluginHostDouble({ directory: projectDir })
    const regsBlock = await registerOnboardingSurfaces(
      hostBlock.context,
      makeDirectOnboardingDeps({ projectDir, skillDocumentPath: blockScalarPath }),
    )
    cleanups.push(async () => { for (const d of regsBlock) await d.dispose() })
    const blockSkill = hostBlock.skills.get("hmoc-steward-acp-onboarding")!
    expect(blockSkill.name).toBe("custom-onboarding")
    expect(blockSkill.description).toBe("First line of guidance second line of guidance")
    expect(blockSkill.content).toBe("# Body")

    const cmd = hostBlock.commands.get("acp-doctor")!
    await cmd.execute({ sessionID: "ses_cmd_1", prompt: { text: "/acp-doctor-foo" }, delivery: "steer" })
    expect(hostBlock.synthetics[0]!.text).toContain('Unknown harness "/acp-doctor-foo"')
    expect(hostBlock.synthetics[0]!.text).not.toContain('Unknown harness "-foo"')

    const tokenCanary = syntheticCanaryToken()
    await cmd.execute({ sessionID: "ses_cmd_2", prompt: { text: `/acp-doctor devin ${tokenCanary}` }, delivery: "steer" })
    expect(hostBlock.synthetics[1]!.text).toContain("Usage:")
    expect(hostBlock.synthetics[1]!.text).not.toContain(tokenCanary)

    await cmd.execute({ sessionID: "ses_cmd_3", prompt: { text: "devin" }, delivery: "steer" })
    expect(hostBlock.synthetics[2]!.description).toMatch(/^ACP Doctor: 1 harness/)
    expect(hostBlock.synthetics[2]!.text).toContain("`devin`")
    expect(hostBlock.synthetics[2]!.text).not.toContain("`antigravity`")

    const doctorSynthetic = hostBlock.synthetics[2]!
    const doctorInfo = {
      id: "msg_doc_0001",
      type: "synthetic",
      text: doctorSynthetic.text,
      metadata: doctorSynthetic.metadata,
    }
    const userInfo = {
      id: "msg_usr_0001",
      type: "user",
      text: "Check status",
    }
    expect(classifySyntheticRow(doctorInfo)).toBe("host-context")
    expect(classifyContextRow(doctorInfo)).toBe("other")

    const history = projectHistory([userInfo, doctorInfo])
    expect(history).not.toBe("invalid")
    if (history === "invalid") throw new Error("unexpected invalid history")
    expect(history).toEqual([
      { id: "msg_usr_0001", kind: "user", text: "Check status" },
      { id: "msg_doc_0001", kind: "host-context", text: doctorSynthetic.text },
    ])

    expect(collectFoldablePendingInputs([doctorInfo], new Set())).toEqual([])

    const stamp = consumedStamp({
      rows: [
        { id: "msg_usr_0001", kind: "user", text: "Check status" },
        { id: "msg_doc_0001", kind: "other", text: doctorSynthetic.text, wireRole: "user" },
        { id: "msg_usr_0002", kind: "user", text: "Follow up" },
      ],
      role: { agent: "build", system: "", updates: [] },
    })
    const delivery = planDelivery({
      stamp,
      prompt: [
        { role: "user", text: "Check status" },
        { role: "user", text: doctorSynthetic.text },
        { role: "user", text: "Follow up" },
      ],
      delivered: ["msg_usr_0001"],
    })
    expect(delivery.kind).toBe("deliver")
    if (delivery.kind !== "deliver") throw new Error(`expected deliver, got ${delivery.kind}`)
    expect(delivery.consumedInputs).toEqual(["msg_usr_0001", "msg_usr_0002"])
    expect(delivery.consumedInputs).not.toContain("msg_doc_0001")
    expect(delivery.text).toContain("Follow up")
    expect(delivery.text).not.toContain("# hmoc-steward-acp ACP Doctor")
  })

  test("versionPosture (exact/newer/older/missing), migration summary capture, StandardSchema validation, and invalid acp-doctor arg handling", async () => {
    const root = makeTempDir("acp-v2-61-posture-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))
    const xdgData = process.env["XDG_DATA_HOME"]!
    const legacyRoot = join(xdgData, "opencode", "hivemind-steward-oc-devin")
    mkdirSync(legacyRoot, { recursive: true })
    writeFileSync(join(legacyRoot, "provider-secrets.json"), JSON.stringify({ v: 1, entries: {} }), { mode: 0o600 })

    const makeClaudePkg = (tag: string, version: string): string => {
      const pkgRoot = join(root, `claude-pkg-${tag}`)
      const binDir = join(pkgRoot, "bin")
      mkdirSync(binDir, { recursive: true })
      writeFileSync(
        join(pkgRoot, "package.json"),
        JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version }),
      )
      const binPath = join(binDir, "claude-agent-acp")
      writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      chmodSync(binPath, 0o755)
      return binPath
    }

    const exactBin = makeClaudePkg("exact", "0.118.1")
    const newerBin = makeClaudePkg("newer", "0.119.0")
    const olderBin = makeClaudePkg("older", "0.117.0")
    const execCtx = { sessionID: "ses_posture", signal: new AbortController().signal, agent: "build" }

    const { host: h1 } = await boot({ directory: projectDir, options: { harnesses: { "claude-acp": { bin: exactBin } } } })
    const tool1 = h1.tools.get("hmoc_steward_doctor")!
    const out1 = requireRecord((await tool1.execute({ harness: "claude-acp" }, execCtx)).output, "exact output")
    expect(requireRecord(out1["migration"], "migration")).toMatchObject({
      status: "migrated",
      copiedCount: 1,
      failedCount: 0,
      kvCutover: "one-time-namespace-cutover",
    })
    expect(findHarnessEntry(out1, "claude-acp")).toMatchObject({
      detectedVersion: "0.118.1",
      versionPosture: "exact",
    })

    const { host: h2 } = await boot({ directory: projectDir, options: { harnesses: { "claude-acp": { bin: newerBin } } } })
    const out2 = requireRecord((await h2.tools.get("hmoc_steward_doctor")!.execute({ harness: "claude" }, execCtx)).output, "newer output")
    expect(requireRecord(out2["migration"], "migration2")["status"]).toBe("already-migrated")
    expect(findHarnessEntry(out2, "claude-acp")).toMatchObject({
      detectedVersion: "0.119.0",
      versionPosture: "newer",
    })

    const { host: h3 } = await boot({ directory: projectDir, options: { harnesses: { "claude-acp": { bin: olderBin } } } })
    const out3 = requireRecord((await h3.tools.get("hmoc_steward_doctor")!.execute({}, execCtx)).output, "older output")
    const olderClaude = findHarnessEntry(out3, "claude-acp")
    expect(olderClaude).toMatchObject({
      detectedVersion: "0.117.0",
      versionPosture: "older",
    })
    expect(String(olderClaude["nextSafeCommand"])).toMatch(/update/i)
    expect(String(olderClaude["nextSafeCommand"])).toContain("0.118.1")
    expect(findHarnessEntry(out3, "devin")).toMatchObject({
      binaryPath: null,
      versionPosture: "missing",
    })

    const std = asPlainRecord(asPlainRecord(tool1.input)?.["~standard"])
    const validateFn = std?.["validate"]
    expect(typeof validateFn).toBe("function")
    if (typeof validateFn === "function") {
      expect(Reflect.apply(validateFn, std, [{}])).toEqual({ value: {} })
      expect(Reflect.apply(validateFn, std, [{ harness: "grok" }])).toEqual({ value: { harness: "cursor" } })
      const badUnknown = asPlainRecord(Reflect.apply(validateFn, std, [{ extra: 1 }]))
      expect(Array.isArray(badUnknown?.["issues"])).toBe(true)
      const badHarness = asPlainRecord(Reflect.apply(validateFn, std, [{ harness: "nope" }]))
      expect(Array.isArray(badHarness?.["issues"])).toBe(true)
    }

    await h3.commands.get("acp-doctor")!.execute({
      sessionID: "ses_bad_arg",
      prompt: { text: "/acp-doctor freebuff" },
      delivery: "steer",
    })
    expect(h3.synthetics).toHaveLength(1)
    expect(h3.synthetics[0]!.text).toContain('Unknown harness "freebuff"')
    expect(classifySyntheticRow({ text: h3.synthetics[0]!.text, metadata: h3.synthetics[0]!.metadata })).toBe("host-context")
    expect(h3.prompts).toEqual([])
  })

  test("redacts PEM blocks before bounding, enforces single-line <=300 after placeholder expansion and control-char removal across tool, command, and journal error paths while preserving transport errors", async () => {
    const root = makeTempDir("acp-v2-61-redact-order-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))
    const pemBegin = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ")
    const pemEnd = ["-----END", "PRIVATE", "KEY-----"].join(" ")
    const pemCanary = "syntheticCanary"
    const pemPayload = `${"x".repeat(220)} ${pemBegin}\n${pemCanary.repeat(12)}\n${pemEnd}`
    const shortEmail = ["a", "b.co"].join("@")
    const urlSecret = ["url", "pass", "canary"].join("-")
    const urlToken = ["tok", "canary"].join("-")
    const expandedPayload = `${"a".repeat(220)} https://alice:${urlSecret}@example.test/cb?token=${urlToken} ${`${shortEmail} `.repeat(5)}\r\n\u0000\u001b[31m`
    const controlCharRe = /[\r\n\0\u0001-\u001f\u007f-\u009f]/

    const assertPemRedacted = (msg: string | undefined): void => {
      expect(msg).toBeDefined()
      expect(msg).not.toContain(pemCanary)
      expect(msg).toContain("<REDACTED_PRIVATE_KEY>")
      expect(msg!.length).toBeLessThanOrEqual(300)
      expect(msg).not.toMatch(controlCharRe)
    }

    let activeErrorMessage = pemPayload
    const host = pluginHostDouble({ directory: projectDir })
    const baseDeps = makeDirectOnboardingDeps({ projectDir })
    const disposables = await registerOnboardingSurfaces(host.context, {
      ...baseDeps,
      settingsStore: { ...baseDeps.settingsStore, getEffectiveOverrideDetail: async () => { throw new Error(activeErrorMessage) } },
    })
    cleanups.push(async () => { for (const d of disposables) await d.dispose() })

    const execCtx = { sessionID: "ses_redact_order", signal: new AbortController().signal, agent: "build" }
    for (const run of [
      () => host.tools.get("hmoc_steward_doctor")!.execute({}, execCtx),
      () => host.commands.get("acp-doctor")!.execute({ sessionID: "ses_redact_order", prompt: { text: "" }, delivery: "steer" }),
    ]) {
      activeErrorMessage = pemPayload
      assertPemRedacted(await run().then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e))))
      activeErrorMessage = expandedPayload
      const expErr = await run().then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)))
      expect(expErr).toBeDefined()
      expect(expErr!.length).toBeLessThanOrEqual(300)
      expect(expErr).not.toMatch(controlCharRe)
      expect(expErr).toContain("https://example.test/cb?token=REDACTED")
      expect(expErr).not.toContain(urlSecret)
      expect(expErr).not.toContain(urlToken)
      expect(expErr).not.toContain(shortEmail)
    }

    const journal: Record<string, unknown>[] = []
    const skillPrefixPad = "x".repeat(Math.max(10, 210 - `ENOENT: no such file or directory, open '${root}/`.length))
    const pemSkillPath = join(root, skillPrefixPad, pemBegin, pemCanary.repeat(12), pemEnd)
    for (const cfg of [
      { skillDocumentPath: pemSkillPath, failSkillHook: false },
      { skillDocumentPath: undefined, failSkillHook: true },
    ]) {
      const h = pluginHostDouble({ directory: projectDir })
      if (cfg.failSkillHook) {
        asPlainRecord(Reflect.get(h.context, "skill"))!["transform"] = async () => {
          throw Object.assign(new Error(`unsupported hook: ${pemPayload}`), { code: "ENOTSUP" })
        }
      }
      const regs = await registerOnboardingSurfaces(
        h.context,
        makeDirectOnboardingDeps({ projectDir, skillDocumentPath: cfg.skillDocumentPath, bridgeJournal: (e) => journal.push(e) }),
      )
      cleanups.push(async () => { for (const d of regs) await d.dispose() })
    }
    assertPemRedacted(String(journal.find((e) => e["event"] === "onboarding-skill-unavailable")?.["message"] ?? ""))
    assertPemRedacted(String(journal.find((e) => e["event"] === "optional-hook-absent" && e["hook"] === "skill.transform")?.["message"] ?? ""))

    const hostTransport = pluginHostDouble({ directory: projectDir })
    const transportErr = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
    asPlainRecord(hostTransport.context.command)!["transform"] = async () => { throw transportErr }
    const caught = await registerOnboardingSurfaces(hostTransport.context, makeDirectOnboardingDeps({ projectDir }))
      .then(() => undefined, (e: unknown) => e)
    expect(caught).toBe(transportErr)
  })

  test("managed-install declaredVersion and testedBaseline apply only to matching managed artifacts across missing, custom AGY_ACP_BIN, Linux archive-only 1.5.2, darwin managed 1.4.3, and non-managed profiles", async () => {
    const root = makeTempDir("acp-v2-61-managed-posture-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))
    const execCtx = { sessionID: "ses_managed", signal: new AbortController().signal, agent: "build" }

    const verifySurfaces = async (
      host: ReturnType<typeof pluginHostDouble>,
      harness: string,
      expected: { readonly report: Record<string, unknown>; readonly diag: Record<string, unknown>; readonly forbidMd?: readonly string[] },
    ): Promise<void> => {
      const toolOut = requireRecord((await host.tools.get("hmoc_steward_doctor")!.execute({ harness }, execCtx)).output, `tool ${harness}`)
      await host.commands.get("acp-doctor")!.execute({ sessionID: `ses_${harness}`, prompt: { text: harness }, delivery: "steer" })
      const md = host.synthetics.at(-1)!.text
      const jsonMatch = /```json\n([\s\S]*?)\n```$/.exec(md)
      if (jsonMatch === null) throw new Error("expected trailing redacted JSON block in /acp-doctor output")
      const diagEntry = requireArray(requireRecord(JSON.parse(jsonMatch[1]!), "embedded JSON")["harnesses"], "embedded harnesses")
        .map(asPlainRecord)
        .find((entry) => entry?.["id"] === harness)
      if (diagEntry === undefined) throw new Error(`harness ${harness} missing from embedded diagnostics JSON`)
      expect(findHarnessEntry(toolOut, harness)).toMatchObject(expected.report)
      expect(diagEntry).toMatchObject(expected.diag)
      if (!Object.hasOwn(expected.diag, "disagreement")) expect(diagEntry["disagreement"]).toBeUndefined()
      const harnessLine = md.split("\n").find((line) => line.startsWith(`- **${harness}:**`))
      expect(harnessLine, `missing diagnostics line for ${harness}`).toBeDefined()
      expect(md).toContain("status=supported verdict=consistent")
      for (const forbidden of expected.forbidMd ?? []) {
        if (forbidden.startsWith("verdict=")) expect(harnessLine).not.toContain(forbidden)
        else expect(md).not.toContain(forbidden)
      }
    }

    const customBin = join(root, "custom-bin", "my-custom-acp-server")
    mkdirSync(join(root, "custom-bin"), { recursive: true })
    writeFileSync(customBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    chmodSync(customBin, 0o755)
    setScopedEnv("AGY_ACP_BIN", customBin)
    const { host: customBootHost } = await boot({ directory: projectDir })
    await verifySurfaces(customBootHost, "antigravity", {
      report: { declaredVersion: null, versionPosture: "unknown" },
      diag: { declared: null, testedBaseline: null, verdict: "unverified" },
      forbidMd: ["1.4.3", "verdict=consistent", "verdict=mismatch"],
    })
    setScopedEnv("AGY_ACP_BIN", undefined)

    type AcpBinMap = Parameters<typeof registerOnboardingSurfaces>[1]["acpBinary"]
    const linuxManaged = join(root, "antigravity-acp", "1.5.2", "agy_acp_server.par")
    const darwinManaged = join(root, "antigravity-acp", "1.4.3", "agy_acp_server.par")
    const claudeBin = join(root, "bin", "claude-agent-acp")
    const missingForbid = ["1.4.3", "1.5.2", "verdict=consistent", "verdict=mismatch"]
    const cases: ReadonlyArray<readonly [string, string, string, AcpBinMap, Record<string, unknown>, Record<string, unknown>, (readonly string[])?]> = [
      ["antigravity", "darwin", "arm64", {}, { binaryPath: null, detectedVersion: null, declaredVersion: null, versionPosture: "missing" }, { id: "antigravity", path: null, detected: null, declared: null, testedBaseline: null, verdict: "unverified" }, missingForbid],
      ["antigravity", "linux", "x64", {}, { binaryPath: null, detectedVersion: null, declaredVersion: null, versionPosture: "missing" }, { id: "antigravity", path: null, detected: null, declared: null, testedBaseline: null, verdict: "unverified" }, missingForbid],
      ["antigravity", "darwin", "arm64", { antigravity: { path: customBin, version: "2.0.0", source: "env" } }, { detectedVersion: "2.0.0", declaredVersion: null, versionPosture: "unknown" }, { detected: "2.0.0", declared: null, testedBaseline: null, verdict: "unverified" }, ["1.4.3"]],
      ["antigravity", "linux", "x64", { antigravity: { path: linuxManaged, version: null, source: "managed" } }, { detectedVersion: null, declaredVersion: "1.5.2", versionPosture: "unknown" }, { detected: null, declared: "1.5.2", testedBaseline: null, verdict: "unverified" }, ["1.4.3"]],
      ["antigravity", "linux", "x64", { antigravity: { path: linuxManaged, version: "1.5.2", source: "managed" } }, { detectedVersion: "1.5.2", declaredVersion: "1.5.2", versionPosture: "exact" }, { detected: "1.5.2", declared: "1.5.2", testedBaseline: null, verdict: "consistent" }, ["1.4.3"]],
      ["antigravity", "linux", "x64", { antigravity: { path: linuxManaged, version: "1.5.1", source: "managed" } }, { detectedVersion: "1.5.1", declaredVersion: "1.5.2", versionPosture: "older" }, { detected: "1.5.1", declared: "1.5.2", testedBaseline: null, verdict: "mismatch", disagreement: ["detected-declared"] }],
      ["antigravity", "darwin", "arm64", { antigravity: { path: darwinManaged, version: "1.4.3", source: "managed" } }, { detectedVersion: "1.4.3", declaredVersion: "1.4.3", versionPosture: "exact" }, { detected: "1.4.3", declared: "1.4.3", testedBaseline: "1.4.3", verdict: "consistent" }],
      ["antigravity", "darwin", "arm64", { antigravity: { path: darwinManaged, version: "1.4.2", source: "managed" } }, { detectedVersion: "1.4.2", declaredVersion: "1.4.3", versionPosture: "older" }, { detected: "1.4.2", declared: "1.4.3", testedBaseline: "1.4.3", verdict: "mismatch", disagreement: ["detected-declared", "detected-testedBaseline"] }],
      ["claude-acp", "darwin", "arm64", {}, { binaryPath: null, declaredVersion: "0.118.1", versionPosture: "missing" }, { declared: "0.118.1", testedBaseline: null, verdict: "unverified" }],
      ["claude-acp", "darwin", "arm64", { "claude-acp": { path: claudeBin, version: "0.117.0", source: "path" } }, { detectedVersion: "0.117.0", declaredVersion: "0.118.1", versionPosture: "older" }, { detected: "0.117.0", declared: "0.118.1", testedBaseline: null, verdict: "mismatch", disagreement: ["detected-declared"] }],
    ]

    for (const [harness, platform, arch, acpBinary, report, diag, forbidMd] of cases) {
      const host = pluginHostDouble({ directory: projectDir })
      const regs = await registerOnboardingSurfaces(
        host.context,
        makeDirectOnboardingDeps({ projectDir, platform, arch, acpBinary }),
      )
      cleanups.push(async () => { for (const d of regs) await d.dispose() })
      await verifySurfaces(host, harness, { report, diag, forbidMd })
    }
  })

  test("L5 + WF-NPT-08: sole auth-failed account label surfaces honestly, older posture advises upgrade, summary counts sum to total, and billingMode appears in JSON and Markdown", async () => {
    const root = makeTempDir("acp-v2-61-l5-billing-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))
    const execCtx = { sessionID: "ses_l5", signal: new AbortController().signal, agent: "build" }

    const storage = hostStorage()
    // 1. antigravity: signed-in OAuth -> ready, billingMode "subscription-oauth"
    storage.map.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      recordedAt: "2026-12-23T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct-oauth",
      accounts: [
        {
          accountId: "acct-oauth",
          label: "Personal Google",
          recordedAt: "2026-12-23T00:00:00.000Z",
          oauthBinaryKind: "agy-cli",
          authStatus: "verified",
          ownership: { kind: "steward-local" },
        },
      ],
    })
    // 2. devin: signed-out sole auth-failed account (without activeAccountId set) -> degraded, label surfaces honestly!
    storage.map.set("auth-state/devin", {
      v: 1,
      harness: "devin",
      state: "signed-out",
      recordedAt: "2026-12-23T00:00:00.000Z",
      authEpoch: 1,
      accounts: [
        {
          accountId: "acct-failed",
          label: "Devin Expired",
          recordedAt: "2026-12-23T00:00:00.000Z",
          oauthBinaryKind: "devin-cli",
          authStatus: "auth-failed",
          ownership: { kind: "steward-local" },
        },
      ],
    })
    // 3. claude-acp: signed-in API key account, BUT older binary 0.117.0 -> degraded (not ready!), upgrade command, billingMode "api-key"
    storage.map.set("auth-state/claude-acp", {
      v: 1,
      harness: "claude-acp",
      state: "signed-in",
      recordedAt: "2026-12-23T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct-key",
      accounts: [
        {
          accountId: "acct-key",
          label: "Anthropic Key",
          recordedAt: "2026-12-23T00:00:00.000Z",
          oauthBinaryKind: "api-key",
          authStatus: "verified",
          ownership: { kind: "steward-local" },
        },
      ],
    })
    // 4. github-copilot: signed-in cli-session -> ready, billingMode "cli-session"
    storage.map.set("auth-state/github-copilot", {
      v: 1,
      harness: "github-copilot",
      state: "signed-in",
      recordedAt: "2026-12-23T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct-gh",
      accounts: [
        {
          accountId: "acct-gh",
          label: "GitHub Work",
          recordedAt: "2026-12-23T00:00:00.000Z",
          oauthBinaryKind: "copilot-cli",
          authStatus: "verified",
          ownership: { kind: "steward-local" },
        },
      ],
    })
    // 5. cursor: missing binary -> unavailable, billingMode "unknown"

    const host = pluginHostDouble({ directory: projectDir })
    const deps = makeDirectOnboardingDeps({
      projectDir,
      storage,
      acpBinary: {
        antigravity: { path: join(root, "bin", "agy"), version: "1.6.1", source: "path" },
        devin: { path: join(root, "bin", "devin"), version: "3000.16.16", source: "path" },
        "claude-acp": { path: join(root, "bin", "claude-agent-acp"), version: "0.117.0", source: "path" },
        "github-copilot": { path: join(root, "bin", "copilot"), version: "1.0.129", source: "path" },
      },
    })
    const regs = await registerOnboardingSurfaces(host.context, deps)
    cleanups.push(async () => { for (const d of regs) await d.dispose() })

    const report = requireRecord((await host.tools.get("hmoc_steward_doctor")!.execute({}, execCtx)).output, "l5 report")
    expect(findHarnessEntry(report, "devin")).toMatchObject({
      authStatus: "signed-out",
      activeAccountLabel: "Devin Expired (auth-failed)",
      billingMode: "unknown",
    })
    expect(findHarnessEntry(report, "antigravity")).toMatchObject({
      authStatus: "signed-in",
      billingMode: "subscription-oauth",
    })
    const claudeEntry = findHarnessEntry(report, "claude-acp")
    expect(claudeEntry).toMatchObject({
      authStatus: "signed-in",
      versionPosture: "older",
      billingMode: "api-key",
    })
    expect(String(claudeEntry["nextSafeCommand"])).toMatch(/update/i)
    expect(findHarnessEntry(report, "github-copilot")).toMatchObject({
      authStatus: "signed-in",
      billingMode: "cli-session",
    })
    expect(findHarnessEntry(report, "cursor")).toMatchObject({
      binaryPath: null,
      billingMode: "unknown",
    })

    await host.commands.get("acp-doctor")!.execute({ sessionID: "ses_l5_md", prompt: { text: "" }, delivery: "steer" })
    const synthetic = host.synthetics[0]!
    // 2 ready (antigravity + github-copilot) + 2 degraded (devin signed-out + claude-acp older) + 1 unavailable (cursor missing) = 5 total!
    expect(synthetic.description).toMatch(/^ACP Doctor: 5 harnesses \(2 ready, 2 degraded, 1 unavailable; 0 conflicts\)/)
    expect((synthetic.description ?? "").length).toBeLessThanOrEqual(160)
    expect(synthetic.text).toContain("billing=subscription-oauth")
    expect(synthetic.text).toContain("billing=api-key")
    expect(synthetic.text).toContain("billing=cli-session")
    expect(synthetic.text).toContain("billing=unknown")
    expect(synthetic.text).toContain("Devin Expired (auth-failed)")
  })

  test("Pass-1 R2: doctor ignores scrubbed ambient osEnv API keys and reports plan-token for Copilot token accounts", async () => {
    const root = makeTempDir("acp-v2-61-r2-billing-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))
    setScopedEnv("ANTHROPIC_API_KEY", syntheticCanaryToken())
    setScopedEnv("GEMINI_API_KEY", syntheticCanaryToken())
    setScopedEnv("GH_TOKEN", syntheticCanaryToken())
    const execCtx = { sessionID: "ses_r2_doc", signal: new AbortController().signal, agent: "build" }

    const storage = hostStorage()
    storage.map.set("auth-state/github-copilot", {
      v: 1,
      harness: "github-copilot",
      state: "signed-in",
      recordedAt: "2026-12-25T00:00:00.000Z",
      authEpoch: 1,
      activeAccountId: "acct-gh-pat",
      accounts: [
        {
          accountId: "acct-gh-pat",
          label: "Copilot Token",
          recordedAt: "2026-12-25T00:00:00.000Z",
          oauthBinaryKind: "api-key",
          authStatus: "verified",
          ownership: { kind: "steward-local" },
        },
      ],
    })

    const host = pluginHostDouble({ directory: projectDir })
    const deps = makeDirectOnboardingDeps({
      projectDir,
      storage,
      acpBinary: {
        antigravity: { path: join(root, "bin", "agy"), version: "1.6.1", source: "path" },
        "claude-acp": { path: join(root, "bin", "claude-agent-acp"), version: "0.118.1", source: "path" },
        "github-copilot": { path: join(root, "bin", "copilot"), version: "1.0.129", source: "path" },
      },
    })
    const regs = await registerOnboardingSurfaces(host.context, deps)
    cleanups.push(async () => { for (const d of regs) await d.dispose() })

    const report = requireRecord((await host.tools.get("hmoc_steward_doctor")!.execute({}, execCtx)).output, "r2 report")
    expect(findHarnessEntry(report, "antigravity")).toMatchObject({ billingMode: "unknown" })
    expect(findHarnessEntry(report, "claude-acp")).toMatchObject({ billingMode: "unknown" })
    expect(findHarnessEntry(report, "github-copilot")).toMatchObject({ billingMode: "plan-token" })

    await host.commands.get("acp-doctor")!.execute({ sessionID: "ses_r2_md", prompt: { text: "" }, delivery: "steer" })
    expect(host.synthetics[0]!.text).toContain("billing=plan-token")
  })
})
