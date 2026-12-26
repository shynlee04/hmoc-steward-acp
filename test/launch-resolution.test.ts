import { verifiedChildParentage } from "./support/parentage"
import { describe, expect, test } from "bun:test"
import { spawn } from "bun"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, devinDialect } from "../src/acp"
import { declaredFallbackTargets, LaunchResolutionError, resolveAcpBinary, resolveExecutable, resolveLaunch, verifyManagedLaunchTarget } from "../src/launch-resolution"
import type { AcpBinarySource, ConfiguredLaunch, LaunchSpec } from "../src/launch-resolution"
import { gzipSync } from "node:zlib"
import {
  computeBytesSha256,
  isWindowsPlatform,
  normalizeSpawnArgv,
  pathFor,
  platformOfTarget,
  resolveCrossOsEnv,
  SUPPORTED_TARGETS,
  type PlatformIo,
} from "../src/cross-os-platform"
import { platformKeyForHost, validatePinnedRegistrySnapshot } from "../src/core/acp-registry-manifest"
import {
  EXTRACT_SEAL_RECEIPT_FILENAME,
  extractAndSealRawBinary,
  extractAndSealTarGz,
} from "../src/cross-os-extract-seal.mjs"
import { ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT } from "../src/harnesses/antigravity/artifacts"
import { enc, fakeIo, type FakeFile } from "./support/cross-os-fs"
import { createNativeDelegationDriver } from "../src/opencode/provider-adapter"
import { stampCallNative } from "./support/native-inputs"
import { prepareProfileEngine, resolveLaunchCommandProcessor } from "../src/engine-launch"
import { claudeAcpProfile, devinProfile, githubCopilotProfile } from "../src/harness-profile"
import type { HarnessProfile } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeFixtureProfile, cursorFixtureProfile } from "./support/profile"
import { classifyRowScope } from "../src/core/catalog-evidence"

const SCRATCH = realpathSync(tmpdir())
const FAKE = new URL("./fake-acp.ts", import.meta.url).href
const trailing = ["acp", "--model", "unchanged-model", "--cloud", "--agent-type", "review", "--refusal-fallback", "one,two"]

const fixture = () => {
  const dir = mkdtempSync(join(SCRATCH, "executable-"))
  const cwd = join(dir, "launch")
  const home = join(dir, "home")
  const path = join(dir, "path")
  const log = join(dir, "launch.json")
  const wire = join(dir, "wire.ndjson")
  for (const directory of [cwd, path, join(home, ".local/bin"), join(cwd, "bin")]) mkdirSync(directory, { recursive: true })
  const env = { PATH: path, HOME: home, LAUNCH_LOG: log, FAKE_ACP_LOG: wire, STARTUP_MARKER: "kept", FAKE_ACP_INITIAL_MODE: "accept-edits" }
  const executable = (target: string, tag: string, mode = 0o755) => {
    writeFileSync(target, `#!${process.execPath}\nimport { writeFileSync } from "node:fs"\nwriteFileSync(process.env.LAUNCH_LOG, JSON.stringify({tag:${JSON.stringify(tag)},argv:process.argv.slice(2),cwd:process.cwd(),marker:process.env.STARTUP_MARKER}))\nawait import(${JSON.stringify(FAKE)})\n`)
    chmodSync(target, mode)
    return target
  }
  const saved = process.env.DEVIN_BIN
  delete process.env.DEVIN_BIN
  return {
    dir, cwd, home, path, log, wire, env, executable, close: () => {
      if (saved === undefined) delete process.env.DEVIN_BIN
      else process.env.DEVIN_BIN = saved
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

for (const selection of ["home-symlink", "PATH-first", "PATH-non-executable", "absolute", "bare", "relative"] as const) {
  test(`ND-22 ${selection} launches the selected executable, preserving cwd, environment and every trailing argument`, async () => {
    const f = fixture()
    let acp: Acp | undefined
    try {
      const homeBinary = f.executable(join(f.dir, "installed-devin"), "home")
      symlinkSync(homeBinary, join(f.home, ".local/bin/devin"))
      if (selection !== "home-symlink") f.executable(join(f.path, "devin"), "PATH", selection === "PATH-non-executable" ? 0o644 : 0o755)
      const explicit = f.executable(join(f.cwd, "bin/chosen"), "explicit")
      if (selection === "bare") symlinkSync(explicit, join(f.path, "chosen"))
      const command = selection === "absolute" ? explicit : selection === "bare" ? "chosen" : selection === "relative" ? "./bin/chosen" : "devin"
      const env = { ...f.env, ...(selection === "home-symlink" || selection === "PATH-first" || selection === "PATH-non-executable" ? {} : { DEVIN_BIN: command }) }
      expect(f.cwd).not.toBe(process.cwd())
      acp = await Acp.spawn({ argv: [command, ...trailing], cwd: f.cwd, env, autoApprove: false, requestTimeoutMs: 5000, dialect: devinDialect, spec: devinProfile.launch })
      const launched: unknown = JSON.parse(readFileSync(f.log, "utf8"))
      expect(launched).toEqual({ tag: selection === "home-symlink" || selection === "PATH-non-executable" ? "home" : selection === "PATH-first" ? "PATH" : "explicit", argv: trailing, cwd: f.cwd, marker: "kept" })
      expect((await acp.newSession(f.cwd)).sessionId).toContain("fake-session")
    } finally { await acp?.close(); f.close() }
  })
}

test("ND-22 an unusable earlier PATH entry does not hide a later executable PATH selection", async () => {
  const f = fixture()
  let acp: Acp | undefined
  try {
    symlinkSync(join(f.path, "devin"), join(f.path, "devin"))
    f.executable(join(f.cwd, "bin/devin"), "later-PATH")
    f.executable(join(f.home, ".local/bin/devin"), "home-must-not-win")
    acp = await Acp.spawn({
      argv: ["devin", ...trailing], cwd: f.cwd, dialect: devinDialect, spec: devinProfile.launch,
      env: { ...f.env, PATH: `${f.path}:${join(f.cwd, "bin")}` }, autoApprove: false, requestTimeoutMs: 5000
    })
    expect(JSON.parse(readFileSync(f.log, "utf8"))).toEqual({ tag: "later-PATH", argv: trailing, cwd: f.cwd, marker: "kept" })
  } finally { await acp?.close(); f.close() }
})

for (const selection of ["default-missing", "default-non-executable", "absolute-missing", "absolute-non-executable", "bare-missing", "bare-non-executable", "relative-missing", "relative-non-executable", "explicit-devin-missing"] as const) {
  test(`ND-22 ${selection} terminates the real driver without selecting available defaults or changing its binding`, async () => {
    const f = fixture()
    const abort = new AbortController()
    const waits: number[] = []
    const journal: Record<string, unknown>[] = []
    let attempts = 0
    let writes = 0
    let local: unknown
    const binding = { version: 1, childSessionID: "ses_selected", foreignSessionID: "retained-foreign", turn: 0, phase: "bound", digest: "", foreignAck: null }
    const records = new Map<string, unknown>([["bindings/ses_selected", binding]])
    let command = "devin"
    const defaultSelection = selection.startsWith("default-")
    if (!defaultSelection) f.executable(join(f.home, ".local/bin/devin"), "forbidden-home")
    if (!defaultSelection && selection !== "explicit-devin-missing") f.executable(join(f.path, "devin"), "forbidden-PATH")
    if (selection.startsWith("absolute-")) command = join(f.cwd, "bin/missing")
    if (selection.startsWith("relative-")) command = "./bin/missing"
    if (selection.startsWith("bare-")) command = "missing"
    if (selection.endsWith("non-executable")) {
      const target = defaultSelection ? join(f.home, ".local/bin/devin") : command === "missing" ? join(f.path, "missing") : join(f.cwd, "bin/missing")
      f.executable(target, "must-not-launch", 0o644)
    }
    const env = { ...f.env, ...(defaultSelection ? {} : { DEVIN_BIN: command }) }
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
      profile: devinProfile, cwd: f.cwd,
      storage: { get: async (key) => records.get(key), set: async (key, value) => { writes++; records.set(key, value) }, remove: async (key) => { records.delete(key) } },
      spawnEngine: async (input) => {
        attempts++
        try { return await Acp.spawn({ argv: [command, "acp"], cwd: input.cwd, events: input.events, env, autoApprove: false, dialect: devinDialect, spec: devinProfile.launch }) }
        catch (error) { local = error; throw error }
      },
      retryClock: { now: () => 0, wait: async (ms) => { waits.push(ms); abort.abort(new Error("owned stop: unexpected startup retry")) } },
      bridgeJournal: (entry) => journal.push(entry),
    })
    try {
      const parts: LanguageModelV3StreamPart[] = []
      const result = await driver.doStream(stampCallNative({
        headers: { "x-opencode-session-id": "ses_selected", "x-steward-kind": "primary" },
        prompt: [{ role: "user", content: [{ type: "text", text: "never send" }] }], abortSignal: abort.signal
      }))
      for await (const part of result.stream) parts.push(part)
      expect(waits).toEqual([])
      expect(attempts).toBe(1)
      expect(parts.flatMap((part) => part.type === "error" ? [part.error] : [])).toEqual([local])
      expect(local).toBeInstanceOf(LaunchResolutionError)
      if (!(local instanceof LaunchResolutionError)) throw new Error("missing boundary evidence")
      expect(local.reason).toBe(selection.endsWith("non-executable") ? "non-executable" : "missing")
      expect(local.cause).toBeInstanceOf(Error)
      expect(local.data.checkedLocations.length).toBeGreaterThan(0)
      expect(local.data.command).toBe(command)
      expect(local).not.toHaveProperty("code")
      expect(local).not.toHaveProperty("errorKind")
      expect(local).not.toHaveProperty("wireMessage")
      expect(journal.filter((entry) => entry.event === "retry")).toMatchObject([
        {
          reason: "terminal LOCAL startup failure", physicalAttempt: 1, baseWaitMs: null, effectiveWaitMs: null,
          provenance: expect.stringContaining("foreign code unreported; kind unreported; message unreported; local failure")
        },
      ])
      expect(parts.filter((part) => part.type === "reasoning-delta" || part.type === "text-delta")).toEqual([])
      expect(records.get("bindings/ses_selected")).toBe(binding)
      expect(writes).toBe(0)
      expect(existsSync(f.log)).toBe(false)
      expect(existsSync(f.wire)).toBe(false)
    } finally { abort.abort(); await driver.close(); f.close() }
  })
}

for (const failure of ["missing-interpreter", "unknown-filesystem", "generic-ENOENT", "generic-EACCES"] as const) {
  test(`ND-22 ${failure} remains unknown/transient and the real driver retries the same binding`, async () => {
    const f = fixture()
    const selected = join(f.cwd, "bin/selected")
    const good = f.executable(join(f.cwd, "bin/good"), "recovered")
    if (failure === "missing-interpreter") { writeFileSync(selected, `#!${join(f.dir, "absent-interpreter")}\n`); chmodSync(selected, 0o755) }
    if (failure === "unknown-filesystem") symlinkSync(selected, selected)
    const waits: number[] = []
    let attempts = 0
    let original: unknown
    const binding = { version: 1, childSessionID: "ses_transient", foreignSessionID: "same-foreign", turn: 0, phase: "bound", digest: "", foreignAck: null }
    const records = new Map<string, unknown>([["bindings/ses_transient", binding]])
    const abort = new AbortController()
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
      profile: devinProfile, cwd: f.cwd,
      storage: { get: async (key) => records.get(key), set: async (key, value) => { records.set(key, value) }, remove: async (key) => { records.delete(key) } },
      spawnEngine: async (input) => {
        attempts++
        try {
          if (attempts === 1 && (failure === "generic-ENOENT" || failure === "generic-EACCES")) throw Object.assign(new Error("unproven ENOENT / EACCES local exception"), { code: failure === "generic-ENOENT" ? "ENOENT" : "EACCES" })
          return await Acp.spawn({ argv: [attempts === 1 ? selected : good, "acp"], cwd: input.cwd, events: input.events, env: f.env, autoApprove: false, requestTimeoutMs: 5000, dialect: devinDialect })
        } catch (error) { original = error; throw error }
      }, retryClock: { now: () => 0, wait: async (ms) => { waits.push(ms); if (waits.length > 1) abort.abort(new Error("owned retry safety stop")) } },
    })
    try {
      if (failure === "missing-interpreter") {
        expect(statSync(selected).isFile()).toBe(true)
        expect(resolveExecutable(selected, f.cwd, f.env)).toBe(selected)
        let raw: unknown
        try { const proc = spawn([selected], { cwd: f.cwd, env: f.env }); await proc.exited }
        catch (error) { raw = error }
        expect(raw).toBeInstanceOf(Error)
        expect(raw).not.toBeInstanceOf(LaunchResolutionError)
        expect(raw).toHaveProperty("code", "ENOENT")
      }
      const result = await driver.doStream(stampCallNative({
        headers: { "x-opencode-session-id": "ses_transient", "x-steward-kind": "primary" },
        prompt: [{ role: "user", content: [{ type: "text", text: "recover once" }] }], abortSignal: abort.signal
      }))
      const parts: LanguageModelV3StreamPart[] = []
      for await (const part of result.stream) parts.push(part)
      expect(original).toBeInstanceOf(Error)
      expect(original).not.toBeInstanceOf(LaunchResolutionError)
      expect(waits).toEqual([1000])
      expect(attempts).toBe(2)
      expect(parts.at(-1)?.type).toBe("finish")
      const physical = readFileSync(f.wire, "utf8").split("\n")
      expect(physical.filter((frame) => frame.includes('"direction":"in"') && frame.includes('"method":"session/new"'))).toEqual([])
      expect(physical.filter((frame) => frame.includes('"direction":"in"') && frame.includes('"method":"session/prompt"'))).toHaveLength(1)
      expect(records.get("bindings/ses_transient")).toMatchObject({ foreignSessionID: "same-foreign", phase: "acknowledged" })
    } finally { abort.abort(); await driver.close(); f.close() }
  })
}

test("ND-22 disappearance during load recovery stops once at the nested startup boundary", async () => {
  const f = fixture()
  const selected = f.executable(join(f.cwd, "bin/selected"), "first-launch")
  const binding = { version: 1, childSessionID: "ses_disappeared", foreignSessionID: "retained-foreign", turn: 0, phase: "bound", digest: "", foreignAck: null }
  const waits: number[] = []
  const journal: Record<string, unknown>[] = []
  let attempts = 0
  let writes = 0
  const abort = new AbortController()
  const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
    profile: devinProfile, cwd: f.cwd,
    storage: { get: async () => binding, set: async () => { writes++ }, remove: async () => { } },
    spawnEngine: async (input) => {
      attempts++
      const acp = await Acp.spawn({ argv: [selected, "acp"], cwd: input.cwd, events: input.events, env: f.env, autoApprove: false, dialect: devinDialect })
      acp.loadSession = async () => {
        await acp.close()
        rmSync(selected)
        throw new Error("controlled lost connection before load dispatch")
      }
      return acp
    }, retryClock: {
      now: () => 0, wait: async (ms) => {
        waits.push(ms)
        if (waits.length > 1) abort.abort(new Error("owned red stop: nested terminal startup wrongly retried"))
      }
    },
    bridgeJournal: (entry) => journal.push(entry),
  })
  try {
    const result = await driver.doStream(stampCallNative({
      headers: { "x-opencode-session-id": "ses_disappeared", "x-steward-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "never send" }] }], abortSignal: abort.signal
    }))
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of result.stream) parts.push(part)
    expect(waits).toEqual([1000])
    expect(attempts).toBe(2)
    const errors = parts.flatMap((part) => part.type === "error" ? [part.error] : [])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(LaunchResolutionError)
    expect(journal.filter((entry) => entry.event === "retry" && entry.reason === "terminal LOCAL startup failure")).toMatchObject([
      { physicalAttempt: 4, baseWaitMs: null, effectiveWaitMs: null, provenance: expect.stringContaining("foreign code unreported; kind unreported; message unreported; local failure") },
    ])
    expect(errors[0]).toMatchObject({ source: "LOCAL", reason: "missing", data: { command: selected } })
    expect(errors[0] instanceof Error ? errors[0].cause : undefined).toBeInstanceOf(Error)
    expect(parts.filter((part) => part.type === "reasoning-delta" || part.type === "text-delta")).toEqual([])
    expect(writes).toBe(0)
    const wire = readFileSync(f.wire, "utf8")
    expect(wire).not.toContain('"method":"session/new"')
    expect(wire).not.toContain('"method":"session/prompt"')
  } finally { abort.abort(); await driver.close(); f.close() }
})

describe("E2 configured-bin version at admission", () => {
  const sha = (text: string): string => createHash("sha256").update(text).digest("hex")

  test("a configured bin resolves on stat+hash alone — it is never executed, so a wrong or absent `--version` cannot be observed", () => {
    const f = fixture()
    try {
      const bin = f.executable(join(f.cwd, "bin/configured"), "wrong-version-if-run")
      const resolved = resolveLaunch(devinProfile.launch, { optionBin: bin }, f.cwd, f.env)
      if (resolved.outcome.kind !== "resolved") throw new Error("fixture")
      expect(resolved.outcome.executable).toBe(realpathSync(bin))
      expect(resolved.outcome.identity?.sha256).toHaveLength(64)
      const provenance = resolveAcpBinary(devinProfile.launch, { optionBin: bin }, f.cwd, f.env)
      expect(provenance).toMatchObject({ path: realpathSync(bin), version: null, source: "options" })
      const prepared = prepareProfileEngine(devinProfile, () => ({ optionBin: bin }), f.env)({ cwd: f.cwd, events: {} })
      expect(prepared.acpBinaryProvenance).toMatchObject({ path: realpathSync(bin), version: null })
      // The marker script fires on ANY execution — resolution and engine
      // preparation never produced one.
      expect(existsSync(f.log)).toBe(false)
    } finally { f.close() }
  })

  const STAMP_ROWS: readonly {
    readonly profile: HarnessProfile
    readonly configured: ConfiguredLaunch
    readonly envKey?: string
    readonly version: string | null
    readonly source: AcpBinarySource
  }[] = [
    { profile: devinProfile, configured: { optionBin: "" }, version: null, source: "options" },
    { profile: claudeFixtureProfile, configured: { optionBin: "" }, version: null, source: "options" },
    { profile: cursorFixtureProfile, configured: { optionBin: "" }, version: null, source: "options" },
    { profile: antigravityProfile, configured: { optionBin: "" }, version: null, source: "options" },
    { profile: antigravityProfile, configured: {}, envKey: "AGY_ACP_BIN", version: null, source: "env" },
  ]
  for (const row of STAMP_ROWS) {
    test(`the ${row.source} selection for ${row.profile.id} reports version ${JSON.stringify(row.version)} without executing`, () => {
      const f = fixture()
      try {
        const bin = f.executable(join(f.cwd, `bin/${row.profile.id}-fake`), "not-the-pinned-version")
        const configured = row.envKey === undefined ? { optionBin: bin } : row.configured
        const env = row.envKey === undefined ? f.env : { ...f.env, [row.envKey]: bin }
        const provenance = resolveAcpBinary(row.profile.launch, configured, f.cwd, env)
        expect(provenance.path).toBe(realpathSync(bin))
        expect(provenance.version).toBe(row.version)
        expect(provenance.source).toBe(row.source)
        // The frozen digest is the fake's own bytes; version stays null for
        // direct binaries (detection happens via --version probes, never a
        // profile constant masquerading as the installed build).
        expect(provenance.identity?.sha256).toHaveLength(64)
        expect(existsSync(f.log)).toBe(false)
      } finally { f.close() }
    })
  }

  test("a managed artifact earns its version only after both installed members verify", () => {
    const f = fixture()
    try {
      const managedDir = join(f.dir, "managed")
      mkdirSync(managedDir, { recursive: true })
      const server = join(managedDir, "server")
      writeFileSync(server, "measured-server")
      chmodSync(server, 0o755)
      const companion = join(managedDir, "companion")
      writeFileSync(companion, "measured-companion")
      const spec: LaunchSpec = {
        envOverride: "E2_MANAGED_BIN",
        managedInstall: server,
        acpVersion: "1.4.3",
        managedManifest: () => ({
          binary: "server",
          members: [
            { name: "server", sha256: sha("measured-server") },
            { name: "companion", sha256: sha("measured-companion") },
          ],
        }),
        artifactDependencies: (executable) => [join(dirname(executable), "companion")],
        argv: (bin) => [bin],
      }
      const expected = {
        path: server,
        version: "1.4.3",
        identity: {
          sha256: sha("measured-server"),
          dependencies: [expect.objectContaining({ sha256: sha("measured-companion") })],
        },
      }
      expect(resolveAcpBinary(spec, {}, f.cwd, f.env)).toMatchObject({ ...expected, source: "managed" })
      expect(resolveAcpBinary(spec, { optionBin: server }, f.cwd, f.env)).toMatchObject({ path: server, version: null, source: "options" })
      const alias = join(f.dir, "managed-alias")
      symlinkSync(server, alias)
      expect(resolveAcpBinary(spec, {}, f.cwd, { ...f.env, E2_MANAGED_BIN: alias })).toMatchObject({ path: server, version: null, source: "env" })
      expect(resolveAcpBinary(spec, {}, managedDir, { ...f.env, E2_MANAGED_BIN: "./server" })).toMatchObject({ path: server, version: null, source: "env" })

      writeFileSync(companion, "tampered-companion")
      // Managed selection: the artifact exists and probes runnable, but the
      // measured pins refuse it.
      expect(resolveLaunch(spec, {}, f.cwd, f.env)).toMatchObject({
        outcome: { kind: "failed", reason: "integrity", checked: [{ target: server, reason: "integrity", member: "companion", detail: expect.any(String) }] },
        cause: expect.any(Error),
      })
      expect(resolveAcpBinary(spec, {}, f.cwd, f.env)).toEqual({ path: null, version: null, source: "managed" })
      expect(resolveLaunch(spec, { optionBin: server }, f.cwd, f.env).outcome).toMatchObject({ kind: "failed", reason: "integrity" })
      expect(resolveLaunch(spec, {}, managedDir, { ...f.env, E2_MANAGED_BIN: "./server" }).outcome).toMatchObject({ kind: "failed", reason: "integrity" })
      expect(resolveLaunch(spec, { optionBin: alias }, f.cwd, f.env).outcome).toMatchObject({ kind: "failed", reason: "integrity" })

      const twin = join(f.cwd, "bin/server")
      writeFileSync(twin, "measured-server", { mode: 0o755 })
      writeFileSync(join(dirname(twin), "companion"), "measured-companion")
      for (const configured of [{ optionBin: twin }, { docBin: twin }] as const) {
        expect(resolveAcpBinary(spec, configured, f.cwd, f.env)).toMatchObject({ path: twin, version: null })
      }
    } finally { f.close() }
  })
})

// MH-28 1A: the migrated lookup reaches win32 targets through the injected
// target/io seam — deterministic on this host, zero spawns, zero foreign
// bytes executed.
describe("ACP-V2-33 package-runner route identity", () => {
  test("distinct package-runner harnesses stamp distinct package identity through the same npx runner and partition catalog scope", () => {
    const f = fixture()
    try {
      const runner = join(f.path, "npx")
      writeFileSync(runner, "#!/bin/sh\nexit 99\n", { mode: 0o700 })
      const env = { ...f.env, PATH: f.path }
      const stampFor = (launch: typeof githubCopilotProfile.launch) => {
        const resolution = resolveLaunch(launch, {}, f.cwd, env)
        if (resolution.outcome.kind !== "resolved") throw new Error("expected resolved package-runner")
        return resolveAcpBinary(launch, {}, f.cwd, env, resolution)
      }
      const copilot = stampFor(githubCopilotProfile.launch)
      const claude = stampFor(claudeAcpProfile.launch)
      expect(copilot.package).toBe("@github/copilot@1.0.129")
      expect(claude.package).toBe("@agentclientprotocol/claude-agent-acp@0.118.1")
      expect(copilot.version).toBe("1.0.129")
      expect(claude.version).toBe("0.118.1")
      const toStamp = (p: typeof copilot) => {
        if (p.path === null) throw new Error("expected resolved binary path")
        return { path: p.path, version: p.version, ...(p.identity === undefined ? {} : { identity: p.identity }), ...(p.package === undefined ? {} : { package: p.package }) }
      }
      const copilotRow = { harness: "github-copilot", acpBinary: toStamp(copilot), authEpoch: 1 }
      const altExpected = { harness: "github-copilot", acpBinary: toStamp(claude), authEpoch: 1 }
      expect(classifyRowScope(copilotRow, altExpected).kind).toBe("foreign-scope")
      expect(classifyRowScope(copilotRow, { harness: "github-copilot", acpBinary: toStamp(copilot), authEpoch: 1 }).kind).toBe("in-scope")
      expect(classifyRowScope(copilotRow, { harness: "github-copilot", acpBinary: toStamp(copilot), authEpoch: 2 }).kind).toBe("foreign-scope")
      // Package field isolation: identical runner path+version, different package only.
      const sameVersionAlt = { ...toStamp(claude), version: copilot.version }
      const pkgOnly = classifyRowScope(copilotRow, { harness: "github-copilot", acpBinary: sameVersionAlt, authEpoch: 1 })
      expect(pkgOnly.kind).toBe("foreign-scope")
      if (pkgOnly.kind === "foreign-scope") expect(pkgOnly.mismatchedFields).toContain("acpBinary.package")
      // One-sided package (stamped row predates package identity): unprovable, never in-scope.
      const copilotStamp = toStamp(copilot)
      const legacyStamp = { path: copilotStamp.path, version: copilotStamp.version, ...(copilotStamp.identity === undefined ? {} : { identity: copilotStamp.identity }) }
      expect(classifyRowScope(
        { harness: "github-copilot", acpBinary: legacyStamp, authEpoch: 1 },
        { harness: "github-copilot", acpBinary: toStamp(copilot), authEpoch: 1 },
      ).kind).toBe("unknown-scope")
    } finally {
      f.close()
    }
  })
})

describe("ACP-V2-33 symlinked package runners keep package identity", () => {
  test("npx -> npx-cli.js symlink stamps distinct Copilot and Claude ACP packages and versions", () => {
    const f = fixture()
    try {
      const cliJs = join(f.path, "npx-cli.js")
      writeFileSync(cliJs, "#!/bin/sh\nexit 99\n", { mode: 0o700 })
      symlinkSync(cliJs, join(f.path, "npx"))
      const env = { ...f.env, PATH: f.path }
      const stampFor = (launch: typeof githubCopilotProfile.launch) => {
        const resolution = resolveLaunch(launch, {}, f.cwd, env)
        if (resolution.outcome.kind !== "resolved") throw new Error("expected resolved package-runner")
        return resolveAcpBinary(launch, {}, f.cwd, env, resolution)
      }
      const copilot = stampFor(githubCopilotProfile.launch)
      const claude = stampFor(claudeAcpProfile.launch)
      expect(copilot.package).toBe("@github/copilot@1.0.129")
      expect(claude.package).toBe("@agentclientprotocol/claude-agent-acp@0.118.1")
      expect(copilot.version).toBe("1.0.129")
      expect(claude.version).toBe("0.118.1")
    } finally {
      f.close()
    }
  })

  test("bunx -> bun symlink stamps the Copilot CLI package", () => {
    const f = fixture()
    try {
      const bunReal = join(f.path, "bun")
      symlinkSync(process.execPath, bunReal)
      const bunxLink = join(f.path, "bunx")
      symlinkSync(bunReal, bunxLink)
      const env = { ...f.env, PATH: f.path }
      const resolution = resolveLaunch(githubCopilotProfile.launch, { optionBin: bunxLink }, f.cwd, env)
      if (resolution.outcome.kind !== "resolved") throw new Error("expected resolved bunx copilot")
      const provenance = resolveAcpBinary(githubCopilotProfile.launch, { optionBin: bunxLink }, f.cwd, env, resolution)
      expect(provenance.package).toBe("@github/copilot@1.0.129")
      expect(provenance.version).toBe("1.0.129")
    } finally {
      f.close()
    }
  })
})

describe("MH-28 resolveExecutable on an injected win32 target", () => {
  const win32 = { platform: "win32", arch: "x64" as const }
  const env = {
    USERPROFILE: "C:\\Users\\o",
    PATH: '"C:\\Program Files\\devin";C:\\tools',
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local",
  }
  const mz = new Uint8Array([0x4d, 0x5a, 0x90, 0x00])

  test("bare command sweeps PATH × PATHEXT only — workspace cwd files never shadow PATH, while explicit relative paths resolve", () => {
    const io = fakeIo({
      "C:\\work\\devin.CMD": { kind: "file", bytes: enc("@echo hijack"), mode: 0o777 },
      "C:\\tools\\devin.EXE": { kind: "file", bytes: mz, mode: 0o777 },
    })
    expect(resolveExecutable("devin", "C:\\work", env, { ...win32, io })).toBe("C:\\tools\\devin.EXE")
    const cwdOnly = fakeIo({ "C:\\work\\devin.CMD": { kind: "file", bytes: enc("@echo hi"), mode: 0o777 } })
    expect(() => resolveExecutable("devin", "C:\\work", env, { ...win32, io: cwdOnly })).toThrow(LaunchResolutionError)
    expect(resolveExecutable(".\\devin.CMD", "C:\\work", env, { ...win32, io: cwdOnly })).toBe("C:\\work\\devin.CMD")
  })

  test("explicit DEVIN_BIN failure never falls through to PATH or home candidates", () => {
    const io = fakeIo({
      "C:\\tools\\devin.EXE": { kind: "file", bytes: mz, mode: 0o777 },
      "C:\\Users\\o\\.local\\bin\\devin.exe": { kind: "file", bytes: mz, mode: 0o777 },
    })
    const withBin = { ...env, DEVIN_BIN: "C:\\absent\\devin.exe" }
    try {
      resolveExecutable("C:\\absent\\devin.exe", "C:\\work", withBin, { ...win32, io })
      expect.unreachable("explicit candidate must fail")
    } catch (error) {
      expect(error).toBeInstanceOf(LaunchResolutionError)
      const e = error as LaunchResolutionError
      expect(e.reason).toBe("missing")
      expect(e.data.checkedLocations).toEqual(["C:\\absent\\devin.exe"])
      expect(e.data.checkedLocations.join(";")).not.toContain("devin.EXE")
      expect(e.data.checkedLocations.join(";")).not.toContain(".local\\bin")
    }
  })

  test("bare devin falls back to the declared home/LOCALAPPDATA candidates when PATH misses", () => {
    // The declared spec data — not a command-name branch — supplies the
    // fallback candidates now (MH-33).
    const extras = { extraTargets: declaredFallbackTargets(devinProfile.launch, "devin", env, win32) }
    const io = fakeIo({ "C:\\Users\\o\\AppData\\Local\\devin\\cli\\bin\\devin.exe": { kind: "file", bytes: mz, mode: 0o777 } })
    expect(resolveExecutable("devin", "C:\\work", env, { ...win32, io }, extras)).toBe(
      "C:\\Users\\o\\AppData\\Local\\devin\\cli\\bin\\devin.exe",
    )
    const home = fakeIo({ "C:\\Users\\o\\.local\\bin\\devin.cmd": { kind: "file", bytes: enc("@echo hi"), mode: 0o777 } })
    expect(resolveExecutable("devin", "C:\\work", env, { ...win32, io: home }, extras)).toBe("C:\\Users\\o\\.local\\bin\\devin.cmd")
    // A bare command with no declared spec searches PATH only — a generic
    // name never inherits another vendor's fallback table.
    const noExtras = fakeIo({ "C:\\Users\\o\\AppData\\Local\\devin\\cli\\bin\\devin.exe": { kind: "file", bytes: mz, mode: 0o777 } })
    expect(() => resolveExecutable("devin", "C:\\work", env, { ...win32, io: noExtras })).toThrow(LaunchResolutionError)
  })

  test("resolveLaunch searches the spec's declared fallback table — including LOCALAPPDATA (MH-33)", () => {
    const io = fakeIo({ "C:\\Users\\o\\AppData\\Local\\devin\\cli\\bin\\devin.exe": { kind: "file", bytes: mz, mode: 0o777 } })
    const resolved = resolveLaunch(devinProfile.launch, {}, "C:\\work", env, { ...win32, io })
    expect(resolved.outcome.kind).toBe("resolved")
    const miss = resolveLaunch(devinProfile.launch, {}, "C:\\work", env, { ...win32, io: fakeIo({}) })
    expect(miss.outcome.kind).toBe("failed")
    const checked = miss.outcome.kind === "failed" ? miss.outcome.checked.map((check) => check.target) : []
    expect(checked).toContain("C:\\Users\\o\\AppData\\Local\\devin\\cli\\bin\\devin.exe")
    expect(checked).toContain("C:\\Users\\o\\AppData\\Local\\Microsoft\\WindowsApps\\devin.exe")
  })

  test("a launch failure names the caller's dialect and binary override — never another vendor (MH-33)", () => {
    const io = fakeIo({})
    try {
      resolveExecutable("agy_acp_server.par", "C:\\work", env, { ...win32, io }, {
        hints: { displayName: "Antigravity", envOverride: "AGY_ACP_BIN" },
      })
      expect.unreachable("missing executable must fail")
    } catch (error) {
      expect(error).toBeInstanceOf(LaunchResolutionError)
      const message = (error as Error).message
      expect(message).toContain("LOCAL Antigravity startup")
      expect(message).toContain("AGY_ACP_BIN")
      expect(message).not.toMatch(/Devin|DEVIN_BIN/)
    }
    // No hints: a neutral label — the resolver claims no vendor at all.
    try {
      resolveExecutable("someharness", "C:\\work", env, { ...win32, io })
      expect.unreachable("missing executable must fail")
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain("LOCAL startup")
      expect(message).not.toMatch(/Devin|DEVIN_BIN/)
    }
    // The Devin hints keep the historical Devin wording byte-for-byte.
    try {
      resolveExecutable("devin", "C:\\work", env, { ...win32, io }, {
        hints: { displayName: "Devin", envOverride: "DEVIN_BIN" },
      })
      expect.unreachable("missing executable must fail")
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain("LOCAL Devin startup")
      expect(message).toContain("Install the Devin CLI")
      expect(message).toContain("DEVIN_BIN")
    }
  })

  test("lookup depth stays probe-level: a runnable-named regular file resolves; header checks are verifyExecutableFile's job", () => {
    const io = fakeIo({ "C:\\x\\devin.exe": { kind: "file", bytes: enc("nope"), mode: 0o777 } })
    // Pre-seam `unavailable` never read content either — resolution stays a
    // permission fact; strict MZ/PE verification gates installs/launches,
    // not PATH discovery.
    expect(resolveExecutable("C:\\x\\devin.exe", "C:\\work", env, { ...win32, io })).toBe("C:\\x\\devin.exe")
    const nonRunnable = fakeIo({ "C:\\x\\devin.txt": { kind: "file", bytes: mz, mode: 0o777 } })
    try {
      resolveExecutable("C:\\x\\devin.txt", "C:\\work", env, { ...win32, io: nonRunnable })
      expect.unreachable("non-PATHEXT name must not resolve")
    } catch (error) {
      expect(error).toBeInstanceOf(LaunchResolutionError)
      const e = error as LaunchResolutionError
      // The literal file records non-executable; its PATHEXT appends record
      // missing, so the terminal reason is the last checked location's.
      expect(e.reason).toBe("missing")
      expect(e.data.failures[0]).toMatchObject({ target: "C:\\x\\devin.txt", reason: "non-executable" })
    }
  })
})

describe("Phase 3D 1.2: Antigravity agy-primary + managed fallback across 4-OS matrix", () => {
  const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
  const mz = new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
  const shebang = enc("#!/bin/sh\nexit 0\n")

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

  for (const target of SUPPORTED_TARGETS) {
    const platform = platformOfTarget(target)!
    const arch: "arm64" | "x64" = target.endsWith("arm64") ? "arm64" : "x64"
    const win = isWindowsPlatform(platform)
    const cwd = win ? "C:\\work" : "/work"
    const env: NodeJS.ProcessEnv = win
      ? {
          USERPROFILE: "C:\\Users\\o",
          LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local",
          PATH: '"C:\\Program Files\\Antigravity";C:\\tools',
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        }
      : {
          HOME: "/Users/o",
          PATH: "/opt/bin:/usr/bin",
        }
    const pathAgy = win ? "C:\\tools\\agy.EXE" : "/opt/bin/agy"
    const homeCandidates = win
      ? [
          "C:\\Users\\o\\.local\\bin\\agy.exe",
          "C:\\Users\\o\\.local\\bin\\agy.cmd",
          "C:\\Users\\o\\AppData\\Local\\agy\\bin\\agy.exe",
          "C:\\Users\\o\\AppData\\Local\\Microsoft\\WindowsApps\\agy.exe",
        ]
      : ["/Users/o/.local/bin/agy"]
    const lin = platform === "linux"
    const managedVersion = lin ? "1.5.2" : "1.4.3"
    const managedDir = win
      ? `C:\\Users\\o\\.local\\share\\opencode\\hmoc-steward-acp\\antigravity-acp\\${managedVersion}`
      : `/Users/o/.local/share/opencode/hmoc-steward-acp/antigravity-acp/${managedVersion}`
    const managedBinaryName = win ? "agy_acp_server.exe" : "agy_acp_server.par"
    const managedCompanionName = win ? "localharness_external.exe" : "localharness_external"
    const managedBin = win ? `${managedDir}\\${managedBinaryName}` : `${managedDir}/${managedBinaryName}`
    const managedCompanion = win ? `${managedDir}\\${managedCompanionName}` : `${managedDir}/${managedCompanionName}`
    const explicitBin = win ? "C:\\custom\\agy-explicit.exe" : "/custom/agy-explicit"
    const missingExplicitBin = win ? "C:\\custom\\absent-agy.exe" : "/custom/absent-agy"
    const primaryBytes = win ? new Uint8Array([0x4d, 0x5a, 0x01, 0x02]) : enc("#!/bin/sh\n# managed-server\n")
    const companionBytes = enc(`companion-${target}`)
    const exeBytes = win ? mz : shebang
    const verifiedManagedSpec: LaunchSpec = {
      ...antigravityProfile.launch,
      managedInstall: managedBin,
      managedInstallFor: () => managedBin,
      managedManifest: () => ({
        binary: managedBinaryName,
        members: [
          { name: managedBinaryName, sha256: sha(primaryBytes) },
          { name: managedCompanionName, sha256: sha(companionBytes) },
        ],
      }),
    }

    describe(target, () => {
      test("agy on PATH resolves first with acp argv even when managed server exists", () => {
        const io = ioWithRead({
          [pathAgy]: { kind: "file", bytes: exeBytes, mode: 0o755 },
          [managedBin]: { kind: "file", bytes: primaryBytes, mode: 0o755 },
          [managedCompanion]: { kind: "file", bytes: companionBytes, mode: 0o644 },
        })
        const resolved = resolveLaunch(verifiedManagedSpec, {}, cwd, env, { platform, arch, io })
        expect(resolved.source).toBe("default")
        expect(resolved.outcome).toMatchObject({
          kind: "resolved",
          executable: pathAgy,
          argv: [pathAgy, "acp"],
          acpBinarySource: "path",
          acpBinaryVersion: null,
        })
        expect(resolveAcpBinary(verifiedManagedSpec, {}, cwd, env, resolved, { platform, arch, io })).toMatchObject({
          path: pathAgy,
          source: "path",
          version: null,
        })
      })

      test("agy missing from PATH resolves each declared home/localAppData fallback before managed", () => {
        for (const homeCandidate of homeCandidates) {
          const candidateBytes = homeCandidate.endsWith(".cmd") ? enc("@echo hi") : exeBytes
          const io = ioWithRead({
            [homeCandidate]: { kind: "file", bytes: candidateBytes, mode: 0o755 },
            [managedBin]: { kind: "file", bytes: primaryBytes, mode: 0o755 },
            [managedCompanion]: { kind: "file", bytes: companionBytes, mode: 0o644 },
          })
          const resolved = resolveLaunch(verifiedManagedSpec, {}, cwd, env, { platform, arch, io })
          expect(resolved.outcome, homeCandidate).toMatchObject({
            kind: "resolved",
            executable: homeCandidate,
            argv: [homeCandidate, "acp"],
            acpBinarySource: "home",
            acpBinaryVersion: null,
          })
          expect(resolveAcpBinary(verifiedManagedSpec, {}, cwd, env, resolved, { platform, arch, io }), homeCandidate).toMatchObject({
            path: homeCandidate,
            source: "home",
            version: null,
          })
        }
      })

      test("agy absent from PATH and fallbacks falls back to managed server with two-level integrity verification", () => {
        const io = ioWithRead({
          [managedBin]: { kind: "file", bytes: primaryBytes, mode: 0o755 },
          [managedCompanion]: { kind: "file", bytes: companionBytes, mode: 0o644 },
        })
        if (lin) {
          expect(
            antigravityProfile.launch.managedInstallFor?.(env, antigravityProfile.launch.managedInstall, {
              platform,
              arch,
              homedir: "/Users/o",
            }),
          ).toBeUndefined()
        }
        // Unmodified profile runs real registry member pins on targets with measured members, or misses Linux archive-only targets.
        const realPinCheck = resolveLaunch(antigravityProfile.launch, {}, cwd, env, { platform, arch, io })
        expect(realPinCheck.outcome).toMatchObject(
          lin
            ? {
                kind: "failed",
                reason: "missing",
                checked: [
                  { target: "/opt/bin/agy", reason: "missing" },
                  { target: "/usr/bin/agy", reason: "missing" },
                  { target: "/Users/o/.local/bin/agy", reason: "missing" },
                ],
              }
            : {
                kind: "failed",
                reason: "integrity",
                checked: [{ target: managedBin, reason: "integrity", member: managedBinaryName, detail: expect.any(String) }],
              },
        )

        // Verified primary + companion resolve as managed target version without appending `acp`,
        // preserving `--uid=` on Linux targets even when evaluated cross-OS.
        const resolved = resolveLaunch(verifiedManagedSpec, {}, cwd, env, { platform, arch, io })
        expect(resolved.outcome).toMatchObject({
          kind: "resolved",
          executable: managedBin,
          argv: lin ? [managedBin, "--uid="] : [managedBin],
          acpBinarySource: "managed",
          acpBinaryVersion: managedVersion,
          identity: {
            sha256: sha(primaryBytes),
            dependencies: [expect.objectContaining({ path: managedCompanion, sha256: sha(companionBytes) })],
          },
        })
        expect(resolveAcpBinary(verifiedManagedSpec, {}, cwd, env, resolved, { platform, arch, io })).toMatchObject({
          path: managedBin,
          source: "managed",
          version: managedVersion,
        })

        // Tampered companion refuses managed fallback.
        const tamperedIo = ioWithRead({
          [managedBin]: { kind: "file", bytes: primaryBytes, mode: 0o755 },
          [managedCompanion]: { kind: "file", bytes: enc("tampered"), mode: 0o644 },
        })
        expect(resolveLaunch(verifiedManagedSpec, {}, cwd, env, { platform, arch, io: tamperedIo }).outcome).toMatchObject({
          kind: "failed",
          reason: "integrity",
          checked: [{ target: managedBin, reason: "integrity", member: managedCompanionName }],
        })

        // Nothing present anywhere records checked home + (measured) managed paths and default provenance.
        const emptyIo = ioWithRead({})
        const miss = resolveLaunch(antigravityProfile.launch, {}, cwd, env, { platform, arch, io: emptyIo })
        expect(miss.outcome.kind).toBe("failed")
        const checked = miss.outcome.kind === "failed" ? miss.outcome.checked.map((c) => c.target) : []
        for (const homeCandidate of homeCandidates) expect(checked).toContain(homeCandidate)
        if (lin) {
          expect(checked).not.toContain(managedBin)
        } else {
          expect(checked).toContain(managedBin)
        }
        expect(resolveAcpBinary(antigravityProfile.launch, {}, cwd, env, miss, { platform, arch, io: emptyIo })).toEqual({
          path: null,
          version: null,
          source: "default",
        })
      })

      test("explicit AGY_ACP_BIN and optionBin win over PATH/home/managed and never fall back when missing", () => {
        const io = ioWithRead({
          [pathAgy]: { kind: "file", bytes: exeBytes, mode: 0o755 },
          [homeCandidates[0]!]: { kind: "file", bytes: exeBytes, mode: 0o755 },
          [managedBin]: { kind: "file", bytes: primaryBytes, mode: 0o755 },
          [managedCompanion]: { kind: "file", bytes: companionBytes, mode: 0o644 },
          [explicitBin]: { kind: "file", bytes: exeBytes, mode: 0o755 },
        })

        const viaEnv = resolveLaunch(verifiedManagedSpec, { optionBin: missingExplicitBin }, cwd, { ...env, AGY_ACP_BIN: explicitBin }, { platform, arch, io })
        expect(viaEnv.outcome).toMatchObject({
          kind: "resolved",
          executable: explicitBin,
          argv: [explicitBin, "acp"],
          acpBinarySource: "env",
          acpBinaryVersion: null,
        })

        const viaOption = resolveLaunch(verifiedManagedSpec, { optionBin: explicitBin }, cwd, env, { platform, arch, io })
        expect(viaOption.source).toBe("options")
        expect(viaOption.outcome).toMatchObject({
          kind: "resolved",
          executable: explicitBin,
          argv: [explicitBin, "acp"],
          acpBinarySource: "options",
          acpBinaryVersion: null,
        })

        const envMiss = resolveLaunch(verifiedManagedSpec, {}, cwd, { ...env, AGY_ACP_BIN: missingExplicitBin }, { platform, arch, io })
        expect(envMiss.outcome).toMatchObject({
          kind: "failed",
          reason: "missing",
          checked: [{ target: missingExplicitBin, reason: "missing" }],
        })

        const optionMiss = resolveLaunch(verifiedManagedSpec, { optionBin: missingExplicitBin }, cwd, env, { platform, arch, io })
        expect(optionMiss.source).toBe("options")
        expect(optionMiss.outcome).toMatchObject({
          kind: "failed",
          reason: "missing",
          checked: [{ target: missingExplicitBin, reason: "missing" }],
        })

        // Explicit bare optionBin "agy" must never fall through to homeFallback or managedInstall when absent from PATH.
        const noPathIo = ioWithRead({
          [homeCandidates[0]!]: { kind: "file", bytes: exeBytes, mode: 0o755 },
          [managedBin]: { kind: "file", bytes: primaryBytes, mode: 0o755 },
          [managedCompanion]: { kind: "file", bytes: companionBytes, mode: 0o644 },
        })
        const bareOptionMiss = resolveLaunch(verifiedManagedSpec, { optionBin: "agy" }, cwd, env, { platform, arch, io: noPathIo })
        expect(bareOptionMiss.outcome.kind).toBe("failed")
        const bareChecked = bareOptionMiss.outcome.kind === "failed" ? bareOptionMiss.outcome.checked.map((c) => c.target) : []
        expect(bareChecked).not.toContain(homeCandidates[0])
        expect(bareChecked).not.toContain(managedBin)
      })
    })
  }

  test("symlinked ~/.local/bin/agy pointing to a differently named binary keeps canonical executable and appends acp, while a symlink to agy_acp_server.par omits acp", () => {
    const env = { HOME: "/Users/o", PATH: "/opt/empty" }
    const target = { platform: "darwin", arch: "arm64" as const }

    // Symlinked agy -> /opt/bin/cortex-cli
    const cliIo = ioWithRead({
      "/Users/o/.local/bin/agy": { kind: "symlink", target: "/opt/bin/cortex-cli" },
      "/opt/bin/cortex-cli": { kind: "file", bytes: shebang, mode: 0o755 },
    })
    const cliResolved = resolveLaunch(antigravityProfile.launch, {}, "/work", env, { ...target, io: cliIo })
    expect(cliResolved.outcome).toMatchObject({
      kind: "resolved",
      executable: "/opt/bin/cortex-cli",
      argv: ["/opt/bin/cortex-cli", "acp"],
      acpBinarySource: "home",
    })

    // Symlinked agy -> /opt/managed/agy_acp_server.par (canonical target is managed server binary: MUST NOT append acp!)
    const parIo = ioWithRead({
      "/Users/o/.local/bin/agy": { kind: "symlink", target: "/opt/managed/agy_acp_server.par" },
      "/opt/managed/agy_acp_server.par": { kind: "file", bytes: shebang, mode: 0o755 },
      "/opt/managed/localharness_external": { kind: "file", bytes: enc("companion"), mode: 0o644 },
    })
    const parResolved = resolveLaunch(antigravityProfile.launch, {}, "/work", env, { ...target, io: parIo })
    expect(parResolved.outcome).toMatchObject({
      kind: "resolved",
      executable: "/opt/managed/agy_acp_server.par",
      argv: ["/opt/managed/agy_acp_server.par"],
    })
  })

  test("Windows competing Antigravity candidates: PATH wins over untrusted cwd\\agy.cmd, home/localAppData precedence holds, and .cmd wrapper keeps acp through normalizeSpawnArgv", () => {
    const winEnv: NodeJS.ProcessEnv = {
      USERPROFILE: "C:\\Users\\o",
      LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local",
      PATH: '"C:\\Program Files\\Antigravity";C:\\tools',
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    }
    const target = { platform: "win32", arch: "x64" as const }
    const winCtx = resolveCrossOsEnv({ platform: "win32", arch: "x64", env: winEnv })

    // Competing cwd\agy.CMD vs PATH\agy.EXE vs .local\bin\agy.cmd vs %LOCALAPPDATA%\agy\bin\agy.exe: PATH\agy.EXE wins!
    const allIo = ioWithRead({
      "C:\\work\\agy.CMD": { kind: "file", bytes: enc("@echo untrusted"), mode: 0o755 },
      "C:\\work\\agy.EXE": { kind: "file", bytes: mz, mode: 0o755 },
      "C:\\tools\\agy.EXE": { kind: "file", bytes: mz, mode: 0o755 },
      "C:\\Users\\o\\.local\\bin\\agy.cmd": { kind: "file", bytes: enc("@echo home"), mode: 0o755 },
      "C:\\Users\\o\\AppData\\Local\\agy\\bin\\agy.exe": { kind: "file", bytes: mz, mode: 0o755 },
    })
    const pathWins = resolveLaunch(antigravityProfile.launch, {}, "C:\\work", winEnv, { ...target, io: allIo })
    expect(pathWins.outcome).toMatchObject({
      kind: "resolved",
      executable: "C:\\tools\\agy.EXE",
      argv: ["C:\\tools\\agy.EXE", "acp"],
      acpBinarySource: "path",
    })

    // Without PATH hit, .local\bin\agy.cmd wins over both cwd\agy.CMD and %LOCALAPPDATA%\agy\bin\agy.exe, and wraps cleanly via cmd.exe!
    const homeIo = ioWithRead({
      "C:\\Windows\\System32\\cmd.exe": { kind: "file", bytes: mz, mode: 0o755 },
      "C:\\work\\agy.CMD": { kind: "file", bytes: enc("@echo untrusted"), mode: 0o755 },
      "C:\\Users\\o\\.local\\bin\\agy.cmd": { kind: "file", bytes: enc("@echo home"), mode: 0o755 },
      "C:\\Users\\o\\AppData\\Local\\agy\\bin\\agy.exe": { kind: "file", bytes: mz, mode: 0o755 },
    })
    const homeWins = resolveLaunch(antigravityProfile.launch, {}, "C:\\work", winEnv, { ...target, io: homeIo })
    expect(homeWins.outcome).toMatchObject({
      kind: "resolved",
      executable: "C:\\Users\\o\\.local\\bin\\agy.cmd",
      argv: ["C:\\Users\\o\\.local\\bin\\agy.cmd", "acp"],
      acpBinarySource: "home",
    })
    if (homeWins.outcome.kind !== "resolved") throw new Error("expected resolved")
    expect(normalizeSpawnArgv(homeWins.outcome.argv, winCtx, homeIo)).toEqual([
      "C:\\Windows\\System32\\cmd.exe",
      "/d",
      "/s",
      "/c",
      "C:\\Users\\o\\.local\\bin\\agy.cmd",
      "acp",
    ])

    // Without PATH or .local\bin, %LOCALAPPDATA%\agy\bin\agy.exe still beats untrusted cwd\agy.CMD!
    const localAppDataIo = ioWithRead({
      "C:\\work\\agy.CMD": { kind: "file", bytes: enc("@echo untrusted"), mode: 0o755 },
      "C:\\Users\\o\\AppData\\Local\\agy\\bin\\agy.exe": { kind: "file", bytes: mz, mode: 0o755 },
    })
    const localWins = resolveLaunch(antigravityProfile.launch, {}, "C:\\work", winEnv, { ...target, io: localAppDataIo })
    expect(localWins.outcome).toMatchObject({
      kind: "resolved",
      executable: "C:\\Users\\o\\AppData\\Local\\agy\\bin\\agy.exe",
      argv: ["C:\\Users\\o\\AppData\\Local\\agy\\bin\\agy.exe", "acp"],
      acpBinarySource: "home",
    })
  })

  test("Item #7: resolveLaunchCommandProcessor detects .cmd/.bat from resolved executable even when argv[0] is bare and fails closed without verified cmd.exe", () => {
    const winEnv: NodeJS.ProcessEnv = {
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      SystemRoot: "C:\\Windows",
    }
    const winCtx = resolveCrossOsEnv({ platform: "win32", arch: "x64", env: winEnv })
    const cmdIo = ioWithRead({
      "C:\\Windows\\System32\\cmd.exe": { kind: "file", bytes: mz, mode: 0o755 },
    })
    expect(resolveLaunchCommandProcessor("C:\\Users\\o\\.local\\bin\\agy.cmd", "agy", winCtx, cmdIo)).toBe(
      "C:\\Windows\\System32\\cmd.exe",
    )
    expect(resolveLaunchCommandProcessor("C:\\Users\\o\\bin\\agy.exe", "agy", winCtx, cmdIo)).toBeUndefined()
    expect(() =>
      resolveLaunchCommandProcessor("C:\\Users\\o\\.local\\bin\\agy.cmd", "agy", winCtx, ioWithRead({})),
    ).toThrow(/command processor/i)

    const macCtx = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", env: { HOME: "/Users/o" } })
    expect(resolveLaunchCommandProcessor("/Users/o/.local/bin/agy.cmd", "agy", macCtx, cmdIo)).toBeUndefined()
  })

  test("R1.2: symlinked npx -> npx-cli.js and bunx -> bun preserve package runner args across claude-acp and github-copilot variantArgv", () => {
    const f = fixture()
    try {
      const binDir = join(f.dir, "runner-bins")
      mkdirSync(join(binDir, "direct"), { recursive: true })
      const npxCli = join(binDir, "npx-cli.js")
      const bunBin = join(binDir, "bun")
      const directBunx = join(binDir, "direct", "bunx")
      for (const file of [npxCli, bunBin, directBunx]) {
        writeFileSync(file, "#!/bin/sh\nexit 0\n")
        chmodSync(file, 0o755)
      }
      const npxLink = join(binDir, "npx")
      const bunxLink = join(binDir, "bunx")
      symlinkSync(npxCli, npxLink)
      symlinkSync(bunBin, bunxLink)

      const env = { ...f.env, PATH: binDir }
      const matrix = [
        {
          launch: claudeAcpProfile.launch,
          options: {},
          executable: realpathSync(npxCli),
          argv: [realpathSync(npxCli), "-y", "@agentclientprotocol/claude-agent-acp@0.118.1"],
        },
        {
          launch: claudeAcpProfile.launch,
          options: { optionBin: bunxLink },
          executable: realpathSync(bunBin),
          argv: [realpathSync(bunBin), "x", "@agentclientprotocol/claude-agent-acp@0.118.1"],
        },
        {
          launch: claudeAcpProfile.launch,
          options: { optionBin: directBunx },
          executable: realpathSync(directBunx),
          argv: [realpathSync(directBunx), "@agentclientprotocol/claude-agent-acp@0.118.1"],
        },
        {
          launch: githubCopilotProfile.launch,
          options: { optionBin: npxLink },
          executable: realpathSync(npxCli),
          argv: [realpathSync(npxCli), "-y", "@github/copilot@1.0.129", "--acp"],
        },
        {
          launch: githubCopilotProfile.launch,
          options: { optionBin: bunxLink },
          executable: realpathSync(bunBin),
          argv: [realpathSync(bunBin), "x", "@github/copilot@1.0.129", "--acp"],
        },
        {
          launch: githubCopilotProfile.launch,
          options: { optionBin: directBunx },
          executable: realpathSync(directBunx),
          argv: [realpathSync(directBunx), "@github/copilot@1.0.129", "--acp"],
        },
      ] as const
      for (const entry of matrix) {
        expect(resolveLaunch(entry.launch, entry.options, f.cwd, env).outcome).toMatchObject({
          kind: "resolved",
          executable: entry.executable,
          argv: entry.argv,
        })
      }
    } finally {
      f.close()
    }
  })
})

describe("ACP-V2-68 installed package metadata detection", () => {
  const bundled = [
    { package: "@anthropic-ai/claude-agent-sdk", version: "0.1.2" },
    { package: "@anthropic-ai/claude-code", version: "2.1.353" },
  ]
  const manifestBytes = (name: string, version: string): Uint8Array => enc(JSON.stringify({ name, version }))

  const packageFixture = (platform: string, arch: string) => {
    const sep = pathFor(platform).sep
    const p = pathFor(platform)
    const win = isWindowsPlatform(platform)
    const cwd = win ? "C:\\work" : "/work"
    const home = win ? "C:\\Users\\o" : "/Users/o"
    const packageDir = p.join(cwd, "node_modules", "@agentclientprotocol", "claude-agent-acp")
    const bin = p.join(packageDir, "dist", win ? "claude-acp.cmd" : "claude-acp.js")
    const sdkDir = p.join(packageDir, "node_modules", "@anthropic-ai", "claude-agent-sdk")
    const codeDir = p.join(packageDir, "node_modules", "@anthropic-ai", "claude-code")
    const helperDir = p.join(packageDir, "node_modules", "bundled-helper")
    const sdkManifest = p.join(sdkDir, "package.json")
    const codeManifest = p.join(codeDir, "package.json")
    const helperManifest = p.join(helperDir, "package.json")
    const files: Record<string, FakeFile> = {
      [bin]: { kind: "file", bytes: enc(win ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n"), mode: 0o755 },
      [p.join(packageDir, "package.json")]: {
        kind: "file",
        bytes: manifestBytes("@agentclientprotocol/claude-agent-acp", "0.118.1"),
        mode: 0o644,
      },
      [sdkManifest]: {
        kind: "file",
        bytes: manifestBytes("@anthropic-ai/claude-agent-sdk", "0.1.2"),
        mode: 0o644,
      },
      [codeManifest]: {
        kind: "file",
        bytes: manifestBytes("@anthropic-ai/claude-code", "2.1.353"),
        mode: 0o644,
      },
      [helperManifest]: {
        kind: "file",
        bytes: manifestBytes("bundled-helper", "7.8.9"),
        mode: 0o644,
      },
      ...(win
        ? { "C:\\Windows\\System32\\cmd.exe": { kind: "file" as const, bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), mode: 0o755 } }
        : {}),
    }
    const base = fakeIo(files)
    const reads: string[] = []
    const readdirCalls: string[] = []
    const readFile = (filePath: string): Uint8Array => {
      reads.push(filePath)
      let entry: FakeFile | undefined = files[filePath]
      while (entry !== undefined && entry.kind === "symlink") entry = files[entry.target]
      if (entry === undefined || entry.kind !== "file") {
        throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" })
      }
      return entry.bytes
    }
    const readdir = (dirPath: string): readonly string[] => {
      readdirCalls.push(dirPath)
      const prefix = dirPath.endsWith(sep) ? dirPath : `${dirPath}${sep}`
      const names = new Set<string>()
      for (const key of Object.keys(files)) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        const slash = rest.indexOf(sep)
        const name = slash === -1 ? rest : rest.slice(0, slash)
        if (name !== "" && !name.startsWith(".")) names.add(name)
      }
      return [...names].sort()
    }
    const io: PlatformIo = { ...base, readFile, readdir }
    const env: NodeJS.ProcessEnv = win
      ? { USERPROFILE: home, HOME: home, PATH: p.join(cwd, "empty-path"), PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\System32\\cmd.exe" }
      : { HOME: home, PATH: p.join(cwd, "empty-path") }
    return { cwd, env, bin, files, io, reads, readdirCalls, sdkManifest, codeManifest, helperManifest, target: { platform, arch, homedir: home, io } }
  }

  for (const target of SUPPORTED_TARGETS) {
    const platform = platformOfTarget(target)
    if (platform === undefined) throw new Error(`unsupported target ${target}`)
    const arch = target.endsWith("arm64") ? "arm64" : "x64"
    test(`${target} detects declared package metadata and only declared bundled identities through injected PlatformIo`, () => {
      const fixture = packageFixture(platform, arch)
      const resolved = resolveLaunch(claudeAcpProfile.launch, { optionBin: fixture.bin }, fixture.cwd, fixture.env, fixture.target)
      expect(resolved.outcome.kind).toBe("resolved")
      if (resolved.outcome.kind !== "resolved") throw new Error("expected resolved package launch")
      expect(resolved.outcome.acpBinaryVersion).toBe("0.118.1")
      expect(resolved.outcome.bundledCli).toEqual(bundled)
      expect(resolved.outcome.executable).toBe(fixture.bin)
      expect(fixture.readdirCalls).toEqual([])
      expect(fixture.reads).toContain(fixture.sdkManifest)
      expect(fixture.reads).toContain(fixture.codeManifest)
      expect(fixture.reads).not.toContain(fixture.helperManifest)

      const provenance = resolveAcpBinary(claudeAcpProfile.launch, { optionBin: fixture.bin }, fixture.cwd, fixture.env, resolved, fixture.target)
      expect(provenance.version).toBe("0.118.1")
      expect(provenance.bundledCli).toEqual(bundled)
      expect(provenance.source).toBe("options")

      const direct = resolveLaunch(devinProfile.launch, { optionBin: fixture.bin }, fixture.cwd, fixture.env, fixture.target)
      expect(direct.outcome.kind).toBe("resolved")
      if (direct.outcome.kind === "resolved") {
        expect(direct.outcome.acpBinaryVersion).toBeNull()
        expect(direct.outcome.bundledCli).toBeUndefined()
      }

      const prepare = prepareProfileEngine(claudeAcpProfile, () => ({ optionBin: fixture.bin }), fixture.env)
      const prepared = prepare({ cwd: fixture.cwd, events: {}, osTarget: fixture.target })
      expect(prepared.acpBinaryProvenance.version).toBe("0.118.1")
      expect(prepared.acpBinaryProvenance.bundledCli).toEqual(bundled)
      expect(prepared.resolvedLaunch?.bundledCli).toEqual(bundled)

      const frozen = prepare({ cwd: fixture.cwd, events: {}, launch: prepared.resolvedLaunch, osTarget: fixture.target })
      expect(frozen.acpBinaryProvenance.version).toBe("0.118.1")
      expect(frozen.acpBinaryProvenance.bundledCli).toEqual(bundled)
      expect(frozen.resolvedLaunch?.bundledCli).toEqual(bundled)
    })
  }

  test("declared bundled identities reject manifests whose name differs from the declared package", () => {
    const fixture = packageFixture("darwin", "arm64")
    fixture.files[fixture.codeManifest] = { kind: "file", bytes: manifestBytes("impostor-cli", "9.9.9"), mode: 0o644 }
    const resolved = resolveLaunch(claudeAcpProfile.launch, { optionBin: fixture.bin }, fixture.cwd, fixture.env, fixture.target)
    expect(resolved.outcome.kind).toBe("resolved")
    if (resolved.outcome.kind !== "resolved") throw new Error("expected resolved package launch")
    expect(resolved.outcome.bundledCli).toEqual([{ package: "@anthropic-ai/claude-agent-sdk", version: "0.1.2" }])
    expect(fixture.reads).toContain(fixture.codeManifest)
  })

  test("metadata detection reuses the guarded canonical path and never throws when realpath races after resolution", () => {
    const fixture = packageFixture("darwin", "arm64")
    const baseRealpath = fixture.io.realpath
    if (baseRealpath === undefined) throw new Error("fake io is missing realpath")
    let binRealpaths = 0
    const io: PlatformIo = {
      ...fixture.io,
      realpath: (filePath) => {
        if (filePath === fixture.bin) {
          binRealpaths += 1
          if (binRealpaths > 2) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" })
        }
        return baseRealpath(filePath)
      },
    }
    const target = { platform: "darwin", arch: "arm64", homedir: fixture.target.homedir, io }
    const resolved = resolveLaunch(claudeAcpProfile.launch, { optionBin: fixture.bin }, fixture.cwd, fixture.env, target)
    expect(resolved.outcome.kind).toBe("resolved")
    if (resolved.outcome.kind === "resolved") {
      expect(resolved.outcome.acpBinaryVersion).toBe("0.118.1")
      expect(resolved.outcome.bundledCli).toEqual(bundled)
    }
  })
})

describe("ACP-V2-78 Slice 3: verifyManagedSelection accepts pinned ExtractAndSealReceipt and preserves legacy .par", () => {
  const buildSingleTarGz = (entries: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array; readonly mode?: number }>): Uint8Array => {
    const blocks: Uint8Array[] = []
    for (const entry of entries) {
      const header = new Uint8Array(512)
      const writeAscii = (offset: number, maxLen: number, text: string): void => {
        header.set(Buffer.from(text, "utf8").subarray(0, maxLen), offset)
      }
      writeAscii(0, 100, entry.name)
      writeAscii(100, 8, `${(entry.mode ?? 0o755).toString(8).padStart(7, "0")}\0`)
      writeAscii(108, 8, "0000000\0")
      writeAscii(116, 8, "0000000\0")
      writeAscii(124, 12, `${entry.bytes.length.toString(8).padStart(11, "0")}\0`)
      writeAscii(136, 12, "00000000000\0")
      header.fill(0x20, 148, 156)
      header[156] = "0".charCodeAt(0)
      writeAscii(257, 6, "ustar\0")
      writeAscii(263, 2, "00")
      let sum = 0
      for (let i = 0; i < 512; i += 1) sum += header[i]!
      writeAscii(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `)
      blocks.push(header)
      if (entry.bytes.length > 0) {
        const padded = new Uint8Array(Math.ceil(entry.bytes.length / 512) * 512)
        padded.set(entry.bytes, 0)
        blocks.push(padded)
      }
    }
    blocks.push(new Uint8Array(1024))
    return new Uint8Array(gzipSync(Buffer.concat(blocks)))
  }

  test("antigravityProfile wires read-only ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT while keeping 1.6.2 downloads held and 1.4.3 .par intact", () => {
    expect(antigravityProfile.launch.managedRegistrySnapshot).toBe(ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT)
    expect(antigravityProfile.launch.acpVersion).toBe("1.4.3")
    expect(
      antigravityProfile.launch.managedInstallFor?.(
        { HOME: "/Users/o" },
        antigravityProfile.launch.managedInstall,
        { platform: "linux", arch: "x64", homedir: "/Users/o" },
      ),
    ).toBeUndefined()
  })

  test("verifyManagedSelection accepts a pinned-digest-matched ExtractAndSealReceipt and fails closed on tamper, added file, realpath drift, or unsealed .stage-* dir", () => {
    const f = fixture()
    try {
      const hostCtx = resolveCrossOsEnv()
      const hostTargetKey = platformKeyForHost(hostCtx.platform, hostCtx.arch)
      if (hostTargetKey === undefined) throw new Error("expected supported test host")
      const isWin = isWindowsPlatform(hostCtx.platform)
      const cmdRelPath = isWin ? "./cli_windows_x64.exe" : "./antigravity"
      const binBytes = isWin
        ? new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
        : enc("#!/bin/sh\necho sealed-managed\n")
      const helperBytes = enc("sealed-helper")
      const installDir = join(f.dir, "managed-162", "1.6.2")

      const archiveOrBin = isWin
        ? binBytes
        : buildSingleTarGz([
            { name: cmdRelPath, bytes: binBytes, mode: 0o755 },
            { name: "lib/helper.dat", bytes: helperBytes, mode: 0o644 },
          ])
      const pinnedSha = computeBytesSha256(archiveOrBin)
      const snapshot = validatePinnedRegistrySnapshot({
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        agentId: "antigravity-acp",
        version: "1.6.2",
        targets: {
          [hostTargetKey]: {
            url: `https://example.test/releases/${hostTargetKey}`,
            cmdRelPath,
            args: ["acp", "--process-per-session"],
            sha256: pinnedSha,
          },
        },
      })

      const sealed = isWin
        ? extractAndSealRawBinary(archiveOrBin, {
            targetDir: installDir,
            registrySnapshotRef: snapshot.registrySnapshotRef,
            target: hostTargetKey,
            cmdRelPath,
            expectedArchiveSha256: pinnedSha,
          })
        : extractAndSealTarGz(archiveOrBin, {
            targetDir: installDir,
            registrySnapshotRef: snapshot.registrySnapshotRef,
            target: hostTargetKey,
            cmdRelPath,
            expectedArchiveSha256: pinnedSha,
          })

      const spec: LaunchSpec = {
        envOverride: "ACP78_SEALED_BIN",
        managedInstall: sealed.cmdPath,
        managedRegistrySnapshot: snapshot,
        acpVersion: "1.6.2",
        argv: (bin) => [bin, "acp", "--process-per-session"],
      }

      const resolved = resolveLaunch(spec, {}, f.cwd, f.env)
      expect(resolved.outcome.kind).toBe("resolved")
      if (resolved.outcome.kind !== "resolved") throw new Error("expected sealed managed resolution")
      expect(resolved.outcome.executable).toBe(realpathSync(sealed.cmdPath))
      expect(resolved.outcome.acpBinarySource).toBe("managed")
      expect(resolved.outcome.acpBinaryVersion).toBe("1.6.2")
      expect(resolved.outcome.identity?.sha256).toBe(computeBytesSha256(binBytes))

      // Unsealed sibling .stage-* directory refuses even if addressed explicitly.
      const stageDir = join(f.dir, "managed-162", ".stage-777-unsealed")
      mkdirSync(stageDir, { recursive: true })
      const stageBin = join(stageDir, isWin ? "cli_windows_x64.exe" : "antigravity")
      writeFileSync(stageBin, binBytes)
      if (!isWin) chmodSync(stageBin, 0o755)
      const stageCheck = verifyManagedLaunchTarget(spec, stageBin, f.env)
      expect(stageCheck.kind).toBe("failed")
      expect(resolveLaunch({ ...spec, managedInstall: stageBin }, {}, f.cwd, f.env).outcome).toMatchObject({
        kind: "failed",
        reason: "integrity",
      })

      // Realpath drift via symlinked install dir refuses closed.
      const symlinkInstallDir = join(f.dir, "managed-162", "symlink-1.6.2")
      symlinkSync(installDir, symlinkInstallDir)
      const symlinkBin = join(symlinkInstallDir, isWin ? "cli_windows_x64.exe" : "antigravity")
      expect(resolveLaunch({ ...spec, managedInstall: symlinkBin }, {}, f.cwd, f.env).outcome).toMatchObject({
        kind: "failed",
        reason: "integrity",
      })

      // Added unexpected file inside sealed tree fails closed.
      const addedFile = join(installDir, "unexpected-extra.bin")
      writeFileSync(addedFile, "intruder")
      expect(resolveLaunch(spec, {}, f.cwd, f.env).outcome).toMatchObject({
        kind: "failed",
        reason: "integrity",
      })
      rmSync(addedFile)
      expect(resolveLaunch(spec, {}, f.cwd, f.env).outcome.kind).toBe("resolved")

      // Post-install byte tamper fails closed.
      const targetToTamper = isWin ? sealed.cmdPath : join(installDir, "lib", "helper.dat")
      writeFileSync(targetToTamper, "tampered-post-seal")
      expect(resolveLaunch(spec, {}, f.cwd, f.env).outcome).toMatchObject({
        kind: "failed",
        reason: "integrity",
      })

      // Deleted receipt fails closed.
      rmSync(join(installDir, EXTRACT_SEAL_RECEIPT_FILENAME))
      expect(resolveLaunch(spec, {}, f.cwd, f.env).outcome).toMatchObject({
        kind: "failed",
        reason: "integrity",
      })
    } finally {
      f.close()
    }
  })

  test("Pass 1/2 Finding 1: managed integrity covers Windows case-variants, nested .stage-*/.STAGE-*, Linux managedRoot, and sibling versions", () => {
    const f = fixture()
    try {
      const hostCtx = resolveCrossOsEnv()
      const isWin = isWindowsPlatform(hostCtx.platform)

      // (a) Windows case-variant managed binary path fails closed (never classified as not-managed)
      const winEnv = {
        USERPROFILE: "C:\\Users\\o",
        LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local",
        PATHEXT: ".EXE;.CMD",
      }
      const winTarget = { platform: "win32", arch: "x64" as const, homedir: "C:\\Users\\o" }
      const winManaged = antigravityProfile.launch.managedInstallFor?.(
        winEnv,
        antigravityProfile.launch.managedInstall,
        winTarget,
      )
      if (winManaged === undefined) throw new Error("expected win32 managedInstall")
      const winUpperManaged = winManaged.toUpperCase()
      const winMz = new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
      const winIo = fakeIo({
        [winUpperManaged]: { kind: "file", bytes: winMz, mode: 0o777 },
      })
      expect(
        verifyManagedLaunchTarget(antigravityProfile.launch, winUpperManaged, winEnv, { ...winTarget, io: winIo }).kind,
      ).toBe("failed")
      expect(
        resolveLaunch(antigravityProfile.launch, { optionBin: winUpperManaged }, "C:\\work", winEnv, {
          ...winTarget,
          io: winIo,
        }).outcome,
      ).toMatchObject({ kind: "failed", reason: "integrity" })

      // Synthetic LaunchSpec without managedRootFor still catches Windows case-variant equality
      const syntheticWinManaged = "C:\\managed\\1.4.3\\server.exe"
      const syntheticWinUpper = "C:\\MANAGED\\1.4.3\\SERVER.EXE"
      const syntheticWinSpec: LaunchSpec = {
        envOverride: "SYN_WIN_BIN",
        managedInstall: syntheticWinManaged,
        argv: (bin) => [bin],
      }
      const synWinIo = fakeIo({
        [syntheticWinUpper]: { kind: "file", bytes: winMz, mode: 0o777 },
      })
      expect(
        verifyManagedLaunchTarget(syntheticWinSpec, syntheticWinUpper, winEnv, { ...winTarget, io: synWinIo }).kind,
      ).toBe("failed")

      // (b) Nested <managedRoot>/.stage-*/bin/antigravity fails closed (both with and without managedRootFor)
      const xdgData = join(f.dir, "xdg-data")
      const envWithXdg = { ...f.env, XDG_DATA_HOME: xdgData }
      const managedRoot = join(xdgData, "opencode", "hmoc-steward-acp", "antigravity-acp")
      const nestedStageBin = join(managedRoot, ".stage-42-abc", "bin", isWin ? "cli_windows_x64.exe" : "antigravity")
      mkdirSync(dirname(nestedStageBin), { recursive: true })
      writeFileSync(nestedStageBin, isWin ? winMz : enc("#!/bin/sh\necho stage\n"))
      if (!isWin) chmodSync(nestedStageBin, 0o755)
      expect(verifyManagedLaunchTarget(antigravityProfile.launch, nestedStageBin, envWithXdg).kind).toBe("failed")
      expect(
        resolveLaunch(antigravityProfile.launch, { optionBin: nestedStageBin }, f.cwd, envWithXdg).outcome,
      ).toMatchObject({ kind: "failed", reason: "integrity" })

      const syntheticStageSpec: LaunchSpec = {
        envOverride: "SYN_STAGE_BIN",
        managedInstall: join(managedRoot, "1.6.2", isWin ? "cli_windows_x64.exe" : "antigravity"),
        argv: (bin) => [bin],
      }
      expect(verifyManagedLaunchTarget(syntheticStageSpec, nestedStageBin, envWithXdg).kind).toBe("failed")

      // (c) Windows uppercase .STAGE-123-abc under managedRoot fails closed
      const winManagedRoot = pathFor("win32").dirname(pathFor("win32").dirname(winManaged))
      const winUpperStage = `${winManagedRoot}\\.STAGE-123-abc\\cli_windows_x64.exe`
      const winUpperStageNested = `${winManagedRoot}\\.STAGE-123-abc\\bin\\cli_windows_x64.exe`
      const winStageIo = fakeIo({
        [winUpperStage]: { kind: "file", bytes: winMz, mode: 0o777 },
        [winUpperStageNested]: { kind: "file", bytes: winMz, mode: 0o777 },
      })
      expect(
        verifyManagedLaunchTarget(antigravityProfile.launch, winUpperStage, winEnv, { ...winTarget, io: winStageIo }).kind,
      ).toBe("failed")
      expect(
        verifyManagedLaunchTarget(antigravityProfile.launch, winUpperStageNested, winEnv, { ...winTarget, io: winStageIo }).kind,
      ).toBe("failed")

      // (d) Linux managed paths under <managedRoot>/1.6.2/antigravity and <managedRoot>/.stage-*/antigravity fail closed
      const linuxEnv = { HOME: "/home/tester", XDG_DATA_HOME: "/home/tester/.local/share" }
      const linuxTarget = { platform: "linux", arch: "x64" as const, homedir: "/home/tester" }
      const linuxManagedRoot = "/home/tester/.local/share/opencode/hmoc-steward-acp/antigravity-acp"
      const linux162Bin = `${linuxManagedRoot}/1.6.2/antigravity`
      const linuxStageBin = `${linuxManagedRoot}/.stage-999-abc/antigravity`
      const linuxIo = fakeIo({
        [linux162Bin]: { kind: "file", bytes: enc("#!/bin/sh\necho linux\n"), mode: 0o755 },
        [linuxStageBin]: { kind: "file", bytes: enc("#!/bin/sh\necho stage\n"), mode: 0o755 },
      })
      expect(
        verifyManagedLaunchTarget(antigravityProfile.launch, linux162Bin, linuxEnv, { ...linuxTarget, io: linuxIo }).kind,
      ).toBe("failed")
      expect(
        verifyManagedLaunchTarget(antigravityProfile.launch, linuxStageBin, linuxEnv, { ...linuxTarget, io: linuxIo }).kind,
      ).toBe("failed")

      // (e) Sibling <managedRoot>/1.6.2/... path (and external symlink to it) fails closed when unsealed
      const sibling162Bin = join(managedRoot, "1.6.2", isWin ? "cli_windows_x64.exe" : "antigravity")
      mkdirSync(dirname(sibling162Bin), { recursive: true })
      writeFileSync(sibling162Bin, isWin ? winMz : enc("#!/bin/sh\necho sibling162\n"))
      if (!isWin) chmodSync(sibling162Bin, 0o755)
      expect(verifyManagedLaunchTarget(antigravityProfile.launch, sibling162Bin, envWithXdg).kind).toBe("failed")
      expect(
        resolveLaunch(antigravityProfile.launch, { optionBin: sibling162Bin }, f.cwd, envWithXdg).outcome,
      ).toMatchObject({ kind: "failed", reason: "integrity" })

      const externalAlias = join(f.dir, "external-162-alias")
      symlinkSync(sibling162Bin, externalAlias)
      expect(verifyManagedLaunchTarget(antigravityProfile.launch, externalAlias, envWithXdg).kind).toBe("failed")
    } finally {
      f.close()
    }
  })

  test("Plan 18 Wave 2B (R-14, N-11): sealed antigravity-acp@1.6.2 resolves with [--process-per-session] argv (zero --uid=) and acpBinaryVersion 1.6.2 across darwin-arm64, linux-x64, and win32-x64", () => {
    const f = fixture()
    try {
      const matrix = [
        {
          platform: "darwin" as const,
          arch: "arm64" as const,
          targetKey: "darwin-aarch64" as const,
          cmdRelPath: "./antigravity",
          rawExe: false,
          bytes: enc("#!/bin/sh\necho mac-162\n"),
        },
        {
          platform: "linux" as const,
          arch: "x64" as const,
          targetKey: "linux-x86_64" as const,
          cmdRelPath: "./antigravity",
          rawExe: false,
          bytes: enc("#!/bin/sh\necho linux-162\n"),
        },
        {
          platform: "win32" as const,
          arch: "x64" as const,
          targetKey: "windows-x86_64" as const,
          cmdRelPath: "./cli_windows_x64.exe",
          rawExe: true,
          bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03]),
        },
      ] as const

      for (const row of matrix) {
        const win = isWindowsPlatform(row.platform)
        const p = pathFor(row.platform)
        const payload = row.rawExe
          ? row.bytes
          : buildSingleTarGz([{ name: row.cmdRelPath, bytes: row.bytes, mode: 0o755 }])
        const archiveSha256 = computeBytesSha256(payload)
        const binarySha256 = computeBytesSha256(row.bytes)
        const relCmd = row.cmdRelPath.slice(2)
        const home = win ? "C:\\Users\\o" : "/Users/o"
        const cwd = win ? "C:\\work" : "/work"
        const managedDir = p.join(
          home,
          ".local",
          "share",
          "opencode",
          "hmoc-steward-acp",
          "antigravity-acp",
          "1.6.2",
        )
        const cmdPath = p.join(managedDir, relCmd)
        const receiptPath = p.join(managedDir, EXTRACT_SEAL_RECEIPT_FILENAME)
        const receiptBytes = enc(
          `${JSON.stringify(
            {
              schemaVersion: 1,
              registrySnapshotRef: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef,
              target: row.targetKey,
              cmdRelPath: relCmd,
              archiveSha256,
              sealedAt: "2026-12-26T00:00:00.000Z",
              files: { [relCmd]: binarySha256 },
            },
            null,
            2,
          )}\n`,
        )

        const files: Record<string, FakeFile> = {
          [cmdPath]: { kind: "file", bytes: row.bytes, mode: 0o755 },
          [receiptPath]: { kind: "file", bytes: receiptBytes, mode: 0o600 },
        }
        const baseIo = fakeIo(files)
        const dirStat = {
          isFile: () => false,
          isDirectory: () => true,
          isSymbolicLink: () => false,
          isFIFO: () => false,
          isSocket: () => false,
          isBlockDevice: () => false,
          isCharacterDevice: () => false,
          mode: 0o755,
        }
        const io: PlatformIo = {
          ...baseIo,
          lstat: (targetPath) => (targetPath === managedDir ? dirStat : baseIo.lstat!(targetPath)),
          stat: (targetPath) => (targetPath === managedDir ? dirStat : baseIo.stat!(targetPath)),
          readdir: (dirPath) => {
            if (dirPath === managedDir) return [EXTRACT_SEAL_RECEIPT_FILENAME, relCmd]
            throw Object.assign(new Error(`ENOENT: ${dirPath}`), { code: "ENOENT" })
          },
          readFile: (filePath) => {
            const entry = files[filePath]
            if (entry === undefined || entry.kind !== "file") {
              throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" })
            }
            return entry.bytes
          },
          realpath: (targetPath) => targetPath,
        }

        const snapshot = validatePinnedRegistrySnapshot({
          registrySnapshotRef: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef,
          agentId: "antigravity-acp",
          version: "1.6.2",
          targets: {
            [row.targetKey]: {
              url: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.targets[row.targetKey]!.url,
              cmdRelPath: row.cmdRelPath,
              args: ["acp", "--process-per-session"],
              sha256: archiveSha256,
            },
          },
        })

        // Keep antigravityProfile.launch.argv and legacy acpVersionForTarget ("1.4.3"/"1.5.2")
        // untouched to prove verifiedManagedVersion ("1.6.2") and sealed argv win.
        const spec: LaunchSpec = {
          ...antigravityProfile.launch,
          managedInstall: cmdPath,
          managedInstallFor: () => cmdPath,
          managedRegistrySnapshot: snapshot,
        }
        const env: NodeJS.ProcessEnv = win
          ? { USERPROFILE: home, LOCALAPPDATA: `${home}\\AppData\\Local`, PATH: "C:\\empty", PATHEXT: ".EXE;.CMD" }
          : { HOME: home, PATH: "/empty" }

        const resolved = resolveLaunch(spec, {}, cwd, env, { platform: row.platform, arch: row.arch, homedir: home, io })
        expect(resolved.outcome.kind, row.targetKey).toBe("resolved")
        if (resolved.outcome.kind !== "resolved") throw new Error(`expected resolved for ${row.targetKey}`)
        expect(resolved.outcome.argv, row.targetKey).toEqual([cmdPath, "acp", "--process-per-session"])
        expect(resolved.outcome.argv, row.targetKey).not.toContain("--uid=")
        expect(resolved.outcome.acpBinarySource, row.targetKey).toBe("managed")
        expect(resolved.outcome.acpBinaryVersion, row.targetKey).toBe("1.6.2")

        // Explicit optionBin targeting a sealed 1.6.2 binary inside managedRoot also preserves
        // [--process-per-session] argv (zero --uid=) and verified 1.6.2 version.
        const optionSpec: LaunchSpec = {
          ...antigravityProfile.launch,
          managedRegistrySnapshot: snapshot,
        }
        const optionResolved = resolveLaunch(
          optionSpec,
          { optionBin: cmdPath },
          cwd,
          env,
          { platform: row.platform, arch: row.arch, homedir: home, io },
        )
        expect(optionResolved.outcome.kind, `option ${row.targetKey}`).toBe("resolved")
        if (optionResolved.outcome.kind !== "resolved") throw new Error(`expected option resolved for ${row.targetKey}`)
        expect(optionResolved.outcome.argv, `option ${row.targetKey}`).toEqual([cmdPath, "acp", "--process-per-session"])
        expect(optionResolved.outcome.argv, `option ${row.targetKey}`).not.toContain("--uid=")
        expect(optionResolved.outcome.acpBinaryVersion, `option ${row.targetKey}`).toBe("1.6.2")
      }

      // Direct argv checks: legacy agy_acp_server keeps Linux --uid=, direct agy keeps ["acp"],
      // sealed 1.6.2 names (antigravity, antigravity.exe, cli_windows_*.exe) get ["acp", "--process-per-session"].
      expect(antigravityProfile.launch.argv("/opt/agy/agy_acp_server.par", undefined, "linux")).toEqual([
        "/opt/agy/agy_acp_server.par",
        "--uid=",
      ])
      expect(antigravityProfile.launch.argv("/opt/bin/agy", undefined, "linux")).toEqual(["/opt/bin/agy", "acp"])
      expect(antigravityProfile.launch.argv("/opt/1.6.2/antigravity", undefined, "linux")).toEqual([
        "/opt/1.6.2/antigravity",
        "acp",
        "--process-per-session",
      ])
      expect(antigravityProfile.launch.argv("C:\\1.6.2\\antigravity.exe", undefined, "win32")).toEqual([
        "C:\\1.6.2\\antigravity.exe",
        "acp",
        "--process-per-session",
      ])
      expect(antigravityProfile.launch.argv("C:\\1.6.2\\cli_windows_arm64.exe", undefined, "win32")).toEqual([
        "C:\\1.6.2\\cli_windows_arm64.exe",
        "acp",
        "--process-per-session",
      ])
    } finally {
      f.close()
    }
  })

  test("Plan 18 Wave 2B (N-08): ANTIGRAVITY_SIGN_IN.resolveCommand uses resolvedBin for sealed ./antigravity, ./cli_windows_*.exe, and custom CLI overrides", () => {
    const resolveCmd = antigravityProfile.signInAction?.resolveCommand
    if (resolveCmd === undefined) throw new Error("expected ANTIGRAVITY_SIGN_IN.resolveCommand")
    const resolveRealpath = async (filePath: string): Promise<string> => filePath

    expect(
      resolveCmd({
        resolvedBin: "/Users/o/.local/share/opencode/hmoc-steward-acp/antigravity-acp/1.6.2/antigravity",
        platform: "darwin",
        resolveRealpath,
      }),
    ).toEqual([
      "/Users/o/.local/share/opencode/hmoc-steward-acp/antigravity-acp/1.6.2/antigravity",
      "acp",
      "--login",
    ])
    expect(
      resolveCmd({
        resolvedBin: "C:\\Users\\o\\.local\\share\\opencode\\hmoc-steward-acp\\antigravity-acp\\1.6.2\\cli_windows_x64.exe",
        platform: "win32",
        resolveRealpath,
      }),
    ).toEqual([
      "C:\\Users\\o\\.local\\share\\opencode\\hmoc-steward-acp\\antigravity-acp\\1.6.2\\cli_windows_x64.exe",
      "acp",
      "--login",
    ])
    expect(
      resolveCmd({
        resolvedBin: "/custom/tools/antigravity-custom",
        platform: "linux",
        resolveRealpath,
      }),
    ).toEqual(["/custom/tools/antigravity-custom", "acp", "--login"])
    expect(
      resolveCmd({
        resolvedBin: "/opt/managed/agy_acp_server.par",
        platform: "darwin",
        resolveRealpath,
      }),
    ).toEqual(["/opt/managed/agy_acp_server.par", "--login"])
    expect(
      resolveCmd({
        resolvedBin: null,
        platform: "darwin",
        resolveRealpath,
      }),
    ).toEqual(["agy", "acp", "--login"])
  })

  test("Wave 4 Pass 1/2 (M3/SPEC-1): managed Windows .exe launch refuses side-loaded version.dll even when recorded in receipt alongside genuine .exe", () => {
    const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0xaa, 0xbb, 0xcc, 0xdd])
    const exeSha = computeBytesSha256(exeBytes)
    const dllBytes = new Uint8Array([0x4d, 0x5a, 0xde, 0xad])
    const dllSha = computeBytesSha256(dllBytes)
    const snapshot = validatePinnedRegistrySnapshot({
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      agentId: "antigravity-acp",
      version: "1.6.2",
      targets: {
        "windows-x86_64": {
          url: "https://example.test/releases/cli_windows_x64.exe",
          cmdRelPath: "./cli_windows_x64.exe",
          args: ["acp", "--process-per-session"],
          sha256: exeSha,
        },
      },
    })
    const installDir = "C:\\Users\\o\\AppData\\Local\\opencode\\hmoc-steward-acp\\antigravity-acp\\1.6.2"
    const cmdPath = `${installDir}\\cli_windows_x64.exe`
    const dllPath = `${installDir}\\version.dll`
    const receiptPath = `${installDir}\\${EXTRACT_SEAL_RECEIPT_FILENAME}`
    const dirStat = {
      isFile: () => false,
      isDirectory: () => true,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      mode: 0o755,
    }
    const makeWinIo = (includeDll: boolean): PlatformIo => {
      const receiptBytes = enc(
        `${JSON.stringify(
          {
            schemaVersion: 1,
            registrySnapshotRef: snapshot.registrySnapshotRef,
            target: "windows-x86_64",
            cmdRelPath: "cli_windows_x64.exe",
            archiveSha256: exeSha,
            sealedAt: "2026-12-26T00:00:00.000Z",
            files: includeDll
              ? { "cli_windows_x64.exe": exeSha, "version.dll": dllSha }
              : { "cli_windows_x64.exe": exeSha },
          },
          null,
          2,
        )}\n`,
      )
      const files: Record<string, FakeFile> = {
        [receiptPath]: { kind: "file", bytes: receiptBytes, mode: 0o600 },
        [cmdPath]: { kind: "file", bytes: exeBytes, mode: 0o755 },
        ...(includeDll ? { [dllPath]: { kind: "file", bytes: dllBytes, mode: 0o644 } } : {}),
      }
      const baseIo = fakeIo(files)
      return {
        ...baseIo,
        lstat: (targetPath) => (targetPath === installDir ? dirStat : baseIo.lstat!(targetPath)),
        stat: (targetPath) => (targetPath === installDir ? dirStat : baseIo.stat!(targetPath)),
        readdir: (dirPath) => {
          if (dirPath === installDir) {
            return includeDll
              ? [EXTRACT_SEAL_RECEIPT_FILENAME, "cli_windows_x64.exe", "version.dll"]
              : [EXTRACT_SEAL_RECEIPT_FILENAME, "cli_windows_x64.exe"]
          }
          throw Object.assign(new Error(`ENOENT: ${dirPath}`), { code: "ENOENT" })
        },
        readFile: (filePath) => {
          const entry = files[filePath]
          if (entry === undefined || entry.kind !== "file") {
            throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" })
          }
          return entry.bytes
        },
        realpath: (targetPath) => targetPath,
      }
    }
    const spec: LaunchSpec = {
      envOverride: "PASS1_M3_WIN_BIN",
      managedInstall: cmdPath,
      managedRegistrySnapshot: snapshot,
      acpVersion: "1.6.2",
      argv: (bin) => [bin, "acp", "--process-per-session"],
    }
    const env: NodeJS.ProcessEnv = {
      USERPROFILE: "C:\\Users\\o",
      LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local",
      PATH: "C:\\empty",
      PATHEXT: ".EXE;.CMD",
    }

    // Positive control: clean single-file Windows .exe resolves cleanly.
    expect(
      resolveLaunch(spec, {}, "C:\\work", env, {
        platform: "win32",
        arch: "x64",
        homedir: "C:\\Users\\o",
        io: makeWinIo(false),
      }).outcome.kind,
    ).toBe("resolved")

    // Attack: legitimate .exe + side-loaded version.dll recorded in receipt MUST fail closed with integrity/unexpected_file.
    const verdict = verifyManagedLaunchTarget(spec, cmdPath, env, {
      platform: "win32",
      arch: "x64",
      homedir: "C:\\Users\\o",
      io: makeWinIo(true),
    })
    expect(verdict.kind).toBe("failed")
    if (verdict.kind === "failed") {
      expect(verdict.member).toBe("version.dll")
      expect(verdict.detail ?? "").toMatch(/unexpected entry version\.dll/i)
    }
    const resolved = resolveLaunch(spec, {}, "C:\\work", env, {
      platform: "win32",
      arch: "x64",
      homedir: "C:\\Users\\o",
      io: makeWinIo(true),
    })
    expect(resolved.outcome).toMatchObject({ kind: "failed", reason: "integrity" })
  })
})
