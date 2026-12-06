// VJ-1 (REQ-HM-06/24): zero-config startup publishes freshly observed
// Devin and Antigravity catalog rows before the first model prompt, with
// zero session/prompt frames, no sentinel turn, no init or doctor call and
// no setup-time provider reload.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import plugin from "../../index"
import { catalogEvidenceKey, parseCatalogEvidence } from "../../src/acp-session-core"
import { catalogDiscoveryKey, parseCatalogDiscoveryReceipt } from "../../src/core/discovery"
import { FAKE_BIN } from "../support/engine"
import { hostStorage, pluginHostDouble } from "../support/plugin-host"
import { optInStartupDiscovery } from "../support/startup-discovery"
import type { StartupDiscoveryOptIn } from "../support/startup-discovery"
import { isRecord, sentMethods, sentParams } from "./support"

const DIRS: string[] = []
const CLEANUPS: Array<() => unknown> = []
const DISCOVERY_OPT_INS: StartupDiscoveryOptIn[] = []

const dir = (prefix: string): string => {
  const created = mkdtempSync(join(tmpdir(), prefix))
  DIRS.push(created)
  return created
}

const writeFile = (path: string, content: string, mode?: number): void => writeFileSync(path, content, mode === undefined ? undefined : { mode })

const fakeBin = (directory: string, name: string, env: Record<string, string>): string => {
  const bin = join(directory, name)
  writeFile(
    bin,
    `#!${process.execPath}\nObject.assign(process.env, ${JSON.stringify(env)})\nawait import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})\n`,
    0o755,
  )
  return bin
}

const configFile = (directory: string, name: string, options: readonly Record<string, unknown>[]): string => {
  const path = join(directory, name)
  writeFile(path, JSON.stringify(options))
  return path
}

const initCaps = JSON.stringify({
  loadSession: true,
  promptCapabilities: { embeddedContext: true },
  sessionCapabilities: { close: {} },
})

const modelsOf = (host: ReturnType<typeof pluginHostDouble>, providerID: string): Record<string, Record<string, unknown>> => {
  const row = host.providers.get(providerID)
  const models = row?.["models"]
  if (!isRecord(models)) return {}
  const result: Record<string, Record<string, unknown>> = {}
  for (const [id, model] of Object.entries(models)) {
    if (isRecord(model)) result[id] = model
  }
  return result
}

const variantsOf = (model: Record<string, unknown> | undefined): string[] => {
  const variants = model?.["variants"]
  if (!Array.isArray(variants)) return []
  const result: string[] = []
  for (const entry of variants) {
    if (isRecord(entry) && typeof entry["id"] === "string") result.push(entry["id"])
  }
  return result
}

const devinOptions = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "swe-2-pro",
    options: [{ value: "swe-2-pro", name: "SWE 2 Pro" }, { value: "swe-1-7", name: "SWE 1.7" }],
  },
  {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [{ value: "medium" }, { value: "high" }, { value: "max" }],
  },
]

const antigravityOptions = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-argon",
    options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }, { value: "gemini-4-carbon", name: "Gemini 4 Carbon" }],
  },
  {
    id: "thinking_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "xhigh",
    options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
  },
]

interface Boot {
  readonly host: ReturnType<typeof pluginHostDouble>
  readonly storage: ReturnType<typeof hostStorage>
  readonly directory: string
  readonly wire: { readonly devin: string; readonly antigravity: string }
  readonly cleanup: () => Promise<void>
}

const boot = async (input: {
  readonly directory: string
  readonly storage: ReturnType<typeof hostStorage>
  readonly devinBin: string
  readonly antigravityBin: string
}): Promise<Boot> => {
  const wire = { devin: join(input.directory, "devin-wire.ndjson"), antigravity: join(input.directory, "antigravity-wire.ndjson") }
  const host = pluginHostDouble({
    directory: input.directory,
    storage: input.storage,
    options: { harnesses: { devin: { bin: input.devinBin }, antigravity: { bin: input.antigravityBin } } },
  })
  const cleanup = await plugin.setup(host.context)
  const close = async () => {
    if (typeof cleanup === "function") await cleanup()
  }
  CLEANUPS.push(close)
  return { host, storage: input.storage, directory: input.directory, wire, cleanup: close }
}

const prepareExecutables = (
  directory: string,
  env: { readonly devin?: Record<string, string>; readonly antigravity?: Record<string, string> } = {},
) => {
  const devinConfig = configFile(directory, "devin-config.json", devinOptions)
  const antigravityConfig = configFile(directory, "antigravity-config.json", antigravityOptions)
  const devin = fakeBin(directory, "fake-devin", {
    FAKE_ACP_SCENARIO: "basic",
    FAKE_ACP_LOG: join(directory, "devin-wire.ndjson"),
    FAKE_ACP_INIT_CAPS: initCaps,
    FAKE_ACP_CONFIG: devinConfig,
    ...(env.devin ?? {}),
  })
  const antigravity = fakeBin(directory, "fake-antigravity", {
    FAKE_ACP_SCENARIO: "basic",
    FAKE_ACP_LOG: join(directory, "antigravity-wire.ndjson"),
    FAKE_ACP_INIT_CAPS: initCaps,
    FAKE_ACP_CONFIG: antigravityConfig,
    FAKE_ACP_DIALECT: "antigravity",
    ...(env.antigravity ?? {}),
  })
  return { devin, antigravity }
}

beforeEach(() => {
  DISCOVERY_OPT_INS.push(optInStartupDiscovery())
})

afterEach(async () => {
  for (const cleanup of CLEANUPS.splice(0).reverse()) await cleanup()
  for (const optIn of DISCOVERY_OPT_INS.splice(0).reverse()) optIn.restore()
  for (const path of DIRS.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("VJ-1 zero-config startup discovery", () => {
  test("publishes both Harnesses before the first turn with zero prompt frames and no binding writes", async () => {
    const directory = dir("vj1-both-")
    const storage = hostStorage()
    const bins = prepareExecutables(directory)
    const first = await boot({ directory, storage, devinBin: bins.devin, antigravityBin: bins.antigravity })
    expect(first.host.providerReloads, "setup never calls provider.reload").toBe(0)

    for (const [harness, path] of [["devin", first.wire.devin], ["antigravity", first.wire.antigravity]] as const) {
      const methods = sentMethods(path)
      expect(methods, `${harness} starts with initialize then session/new`).toEqual(
        expect.arrayContaining(["initialize", "session/new"]),
      )
      expect(methods, `${harness} sends zero session/prompt frames`).not.toContain("session/prompt")
      expect(methods, `${harness} never loads a session`).not.toContain("session/load")
      expect(methods, `${harness} never authenticates`).not.toContain("authenticate")
      expect(methods, `${harness} never writes a mode`).not.toContain("session/set_mode")
      expect(methods, `${harness} never writes a config option`).not.toContain("session/set_config_option")
      expect(methods, `${harness} closes the advertised session`).toContain("session/close")
      expect(methods, `${harness} never prompts a sentinel turn`).not.toContain("session/prompt")

      const newSession = sentParams(path, "session/new")[0]
      expect(newSession?.["mcpServers"]).toEqual([])

      const evidence = parseCatalogEvidence(storage.map.get(catalogEvidenceKey(harness)))
      expect(evidence, `${harness} writes scoped catalog evidence`).toBeDefined()
      expect(evidence?.harness).toBe(harness)
      expect(evidence?.models).toContain(harness === "devin" ? "swe-2-pro" : "gemini-4-argon")
      expect(evidence?.thinking).toEqual(
        harness === "devin" ? ["medium", "high", "max"] : ["low", "high", "xhigh"],
      )
      expect(evidence?.acpBinary?.path).toBe(realpathSync(harness === "devin" ? bins.devin : bins.antigravity))
      expect(evidence?.cwd).toBe(directory)

      const receipt = parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey(harness)))
      expect(receipt, `${harness} writes a discovery receipt`).toMatchObject({
        harness,
        outcome: "observed",
        source: "session/new",
        teardown: "session-closed+process-closed",
        authEpoch: 0,
        cwd: directory,
      })
      expect(receipt?.disclosure.length).toBeGreaterThan(0)
      expect(receipt?.acpBinary?.path).toBe(realpathSync(harness === "devin" ? bins.devin : bins.antigravity))
      expect(receipt?.acpBinary?.identity?.sha256, `${harness} receipt records artifact identity`).toMatch(/^[a-f0-9]{64}$/)
      expect(evidence?.acpBinary?.identity).toEqual(receipt?.acpBinary?.identity)
    }

    const devinModels = modelsOf(first.host, "devin")
    expect(Object.keys(devinModels)).toContain("swe-2-pro")
    expect(variantsOf(devinModels["swe-2-pro"]).sort()).toEqual(["high", "max", "medium"])
    const antigravityModels = modelsOf(first.host, "antigravity")
    expect(Object.keys(antigravityModels)).toContain("gemini-4-argon")
    expect(variantsOf(antigravityModels["gemini-4-argon"]).sort()).toEqual(["high", "low", "xhigh"])

    expect(Object.keys(devinModels)).not.toEqual(["nd-delegate"])
    expect(Object.keys(antigravityModels)).not.toEqual(["nd-delegate"])
    expect(first.host.prompts).toEqual([])
    expect([...storage.map.keys()].filter((key) => key.startsWith("bindings/") || key.startsWith("root-bindings/"))).toEqual([])
    expect([...storage.map.keys()].filter((key) => key.startsWith("auth-state/"))).toEqual([])
    expect([...storage.map.keys()].filter((key) => key.startsWith("version-posture/")), "no doctor check ran").toEqual([])

    const before = { devin: sentMethods(first.wire.devin).length, antigravity: sentMethods(first.wire.antigravity).length }
    await first.cleanup()

    const second = await boot({ directory, storage, devinBin: bins.devin, antigravityBin: bins.antigravity })
    expect(second.host.providerReloads, "the suppressed second boot also never reloads").toBe(0)
    expect(sentMethods(second.wire.devin).length, "second boot skips the fresh Devin scope").toBe(before.devin)
    expect(sentMethods(second.wire.antigravity).length, "second boot skips the fresh Antigravity scope").toBe(before.antigravity)
    expect(Object.keys(modelsOf(second.host, "devin"))).toContain("swe-2-pro")
    expect(Object.keys(modelsOf(second.host, "antigravity"))).toContain("gemini-4-argon")
  }, 20_000)

  test("an auth-required observation publishes no row, mutates no auth and records a discovery receipt", async () => {
    const directory = dir("vj1-auth-")
    const storage = hostStorage()
    const recordedAt = new Date().toISOString()
    storage.map.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-out",
      recordedAt,
      authEpoch: 3,
    })
    const bins = prepareExecutables(directory, { devin: { FAKE_ACP_AUTH_REQUIRED: "1" } })
    const host = pluginHostDouble({
      directory,
      storage,
      options: { harnesses: { devin: { bin: bins.devin }, antigravity: { bin: bins.antigravity } } },
    })
    const cleanup = await plugin.setup(host.context)
    CLEANUPS.push(async () => {
      if (typeof cleanup === "function") await cleanup()
    })

    const devinMethods = sentMethods(join(directory, "devin-wire.ndjson"))
    expect(devinMethods).toContain("initialize")
    expect(devinMethods).not.toContain("authenticate")
    expect(devinMethods).not.toContain("session/prompt")
    expect(existsSync(join(directory, "antigravity-wire.ndjson"))).toBe(false)
    expect(parseCatalogEvidence(storage.map.get(catalogEvidenceKey("devin")))).toBeUndefined()
    expect(parseCatalogEvidence(storage.map.get(catalogEvidenceKey("antigravity")))).toBeUndefined()
    expect(parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey("devin")))?.outcome).toBe("auth-required")
    expect(parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey("antigravity")))).toMatchObject({
      outcome: "auth-required",
      teardown: "not-spawned",
      detail: "recorded signed-out state — no probe attempted",
    })
    expect(storage.map.get("auth-state/antigravity")).toEqual({
      v: 1,
      harness: "antigravity",
      state: "signed-out",
      recordedAt,
      authEpoch: 3,
    })
    expect(storage.map.get("auth-state/devin")).toBeUndefined()

  }, 20_000)

  test("stored setup policy neither suppresses discovery nor mutates during startup", async () => {
    const directory = dir("vj1-stored-policy-")
    const storage = hostStorage()
    const stored = {
      v: 1,
      revision: 1,
      harnesses: [
        { id: "devin", rank: 1, enabled: false },
        { id: "antigravity", rank: 2, enabled: true },
      ],
    }
    storage.map.set("config/delegate", stored)
    const bins = prepareExecutables(directory)
    const host = pluginHostDouble({
      directory,
      storage,
      options: { harnesses: { devin: { bin: bins.devin }, antigravity: { bin: bins.antigravity } } },
    })
    const cleanup = await plugin.setup(host.context)
    CLEANUPS.push(async () => {
      if (typeof cleanup === "function") await cleanup()
    })

    expect(sentMethods(join(directory, "devin-wire.ndjson"))).toContain("session/new")
    expect(parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey("devin")))?.outcome).toBe("observed")
    expect(parseCatalogEvidence(storage.map.get(catalogEvidenceKey("devin")))?.models).toContain("swe-2-pro")

    const antigravityMethods = sentMethods(join(directory, "antigravity-wire.ndjson"))
    expect(antigravityMethods).toContain("session/new")
    expect(parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey("antigravity")))?.outcome).toBe("observed")
    expect(parseCatalogEvidence(storage.map.get(catalogEvidenceKey("antigravity")))?.models).toContain("gemini-4-argon")
    expect(storage.map.get("config/delegate")).toEqual(stored)
  }, 20_000)

  test("discovers both Devin and Antigravity with zero options via PATH and ~/.local/bin/agy", async () => {
    const directory = dir("vj1-zero-options-")
    const fakePath = join(directory, "path-bin")
    const fakeHome = join(directory, "home")
    const fakeHomeBin = join(fakeHome, ".local", "bin")
    const fakeXdgData = join(directory, "xdg-data")
    for (const d of [fakePath, fakeHomeBin, fakeXdgData]) mkdirSync(d, { recursive: true })

    const devinWire = join(directory, "devin-wire.ndjson")
    const agyWire = join(directory, "antigravity-wire.ndjson")
    const devinArgvLog = join(directory, "devin-argv.json")
    const agyArgvLog = join(directory, "agy-argv.json")
    const devinConfig = configFile(directory, "devin-config.json", devinOptions)
    const agyConfig = configFile(directory, "antigravity-config.json", antigravityOptions)

    const writeRecordingBin = (target: string, argvLog: string, env: Record<string, string>): string => {
      writeFile(
        target,
        `#!${process.execPath}\nimport { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)))\nObject.assign(process.env, ${JSON.stringify(env)})\nawait import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})\n`,
        0o755,
      )
      return target
    }

    const devinBin = writeRecordingBin(join(fakePath, "devin"), devinArgvLog, {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_LOG: devinWire,
      FAKE_ACP_INIT_CAPS: initCaps,
      FAKE_ACP_CONFIG: devinConfig,
    })
    const agyBin = writeRecordingBin(join(fakeHomeBin, "agy"), agyArgvLog, {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_LOG: agyWire,
      FAKE_ACP_INIT_CAPS: initCaps,
      FAKE_ACP_CONFIG: agyConfig,
      FAKE_ACP_DIALECT: "antigravity",
    })

    const saved = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      DEVIN_BIN: process.env.DEVIN_BIN,
      AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    }
    const storage = hostStorage()
    try {
      process.env.PATH = fakePath
      process.env.HOME = fakeHome
      process.env.XDG_DATA_HOME = fakeXdgData
      delete process.env.DEVIN_BIN
      delete process.env.AGY_ACP_BIN

      const host = pluginHostDouble({ directory, storage, options: undefined })
      const cleanup = await plugin.setup(host.context)
      CLEANUPS.push(async () => {
        if (typeof cleanup === "function") await cleanup()
      })

      expect(host.providerReloads, "zero-options setup never calls provider.reload").toBe(0)
      expect(host.prompts).toEqual([])
      expect(JSON.parse(readFileSync(devinArgvLog, "utf8"))).toEqual(["acp"])
      expect(JSON.parse(readFileSync(agyArgvLog, "utf8"))).toEqual(["acp"])

      for (const [harness, wirePath, expectedBin, expectedModel] of [
        ["devin", devinWire, devinBin, "swe-2-pro"],
        ["antigravity", agyWire, agyBin, "gemini-4-argon"],
      ] as const) {
        const methods = sentMethods(wirePath)
        expect(methods, `${harness} runs initialize and session/new`).toEqual(
          expect.arrayContaining(["initialize", "session/new"]),
        )
        expect(methods, `${harness} sends zero session/prompt frames`).not.toContain("session/prompt")
        expect(methods, `${harness} never authenticates`).not.toContain("authenticate")
        expect(methods, `${harness} never writes a mode`).not.toContain("session/set_mode")
        expect(methods, `${harness} never writes a config option`).not.toContain("session/set_config_option")
        expect(methods, `${harness} closes the discovery session`).toContain("session/close")

        const evidence = parseCatalogEvidence(storage.map.get(catalogEvidenceKey(harness)))
        expect(evidence?.models).toContain(expectedModel)
        expect(evidence?.acpBinary?.path).toBe(realpathSync(expectedBin))
        expect(evidence?.acpBinary?.version).toBeNull()

        const receipt = parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey(harness)))
        expect(receipt).toMatchObject({
          harness,
          outcome: "observed",
          source: "session/new",
          teardown: "session-closed+process-closed",
        })
        expect(receipt?.acpBinary?.path).toBe(realpathSync(expectedBin))
      }

      const devinModels = modelsOf(host, "devin")
      expect(Object.keys(devinModels)).toContain("swe-2-pro")
      expect(variantsOf(devinModels["swe-2-pro"]).sort()).toEqual(["high", "max", "medium"])
      const antigravityModels = modelsOf(host, "antigravity")
      expect(Object.keys(antigravityModels)).toContain("gemini-4-argon")
      expect(variantsOf(antigravityModels["gemini-4-argon"]).sort()).toEqual(["high", "low", "xhigh"])
      expect([...storage.map.keys()].filter((key) => key.startsWith("bindings/") || key.startsWith("root-bindings/"))).toEqual([])
      expect([...storage.map.keys()].filter((key) => key.startsWith("auth-state/") || key.startsWith("version-posture/"))).toEqual([])
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }, 20_000)
})
