import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import plugin from "../index"
import { scanContent } from "../scripts/scan-secrets"
import { COMPAT_CONFLICT_ISSUE_URL } from "../src/core/conflict-diagnostics.mjs"
import { classifySyntheticRow } from "../src/opencode/native-inputs"
import { PACKAGE_VERSION } from "../src/package-version"
import { PLUGIN_ID } from "../src/process-ownership"
import { asPlainRecord, isPlainRecord } from "../src/protocol/plain-record"
import {
  deleteHostContextPath,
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

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  for (const [key, prev] of savedEnv.entries()) {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("ACP-V2-61: native build-agent onboarding skill, hmoc_steward_doctor tool, and acp-doctor command", () => {
  test("Nyquist 1: full v2.6.6 host registers pre-loaded Skill.Info, hmoc_steward_doctor (input+output schemas), and acp-doctor with zero setup/init/delegate tools and clean teardown", async () => {
    const root = makeTempDir("acp-v2-61-full-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))
    const { host, cleanup } = await boot({ directory: projectDir })

    expect([...host.skills.keys()]).toEqual(["hmoc-steward-acp-onboarding"])
    const skill = host.skills.get("hmoc-steward-acp-onboarding")
    expect(skill).toBeDefined()
    expect(skill?.id).toBe("hmoc-steward-acp-onboarding")
    expect(skill?.name).toBe("hmoc-steward-acp-onboarding")
    expect(typeof skill?.description).toBe("string")
    expect((skill?.description ?? "").length).toBeGreaterThan(20)
    expect(skill?.autoinvoke).toBe(false)
    expect(isAbsolute(skill?.path ?? "")).toBe(true)
    expect(skill?.path.replaceAll("\\", "/").endsWith("/skills/hmoc-steward-acp-onboarding/SKILL.md")).toBe(true)
    expect(skill?.content.startsWith("---")).toBe(false)
    expect(skill?.content).toContain("# hmoc-steward-acp onboarding")
    // Shipped onboarding skill documents read-only doctor tool & /acp-doctor behavior honestly
    expect(skill?.content).toContain("hmoc_steward_doctor")
    expect(skill?.content).toContain("/acp-doctor")
    expect(skill?.content).toContain("resume: false")
    expect(skill?.content).toMatch(/next turn/i)
    expect(skill?.content).toMatch(/summary/i)
    expect(skill?.content).not.toContain("1.0.125")
    expect(skill?.content).not.toContain("2027-01-09")
    expect(skill?.content).not.toContain("Unpaid Services")

    expect([...host.tools.keys()]).toEqual(["hmoc_steward_doctor"])
    const doctorTool = host.tools.get("hmoc_steward_doctor")
    expect(doctorTool).toBeDefined()
    const inputSchema = asPlainRecord(doctorTool?.input)
    const standard = asPlainRecord(inputSchema?.["~standard"])
    expect(standard?.["version"]).toBe(1)
    expect(typeof standard?.["validate"]).toBe("function")
    const jsonSchema = asPlainRecord(standard?.["jsonSchema"])
    expect(typeof jsonSchema?.["input"]).toBe("function")
    if (typeof jsonSchema?.["input"] === "function") {
      const rendered: unknown = Reflect.apply(jsonSchema["input"], jsonSchema, [{ target: "draft-2020-12" }])
      expect(rendered).toMatchObject({ type: "object", additionalProperties: false })
    }

    const outputSchema = asPlainRecord(doctorTool?.output)
    const outStandard = asPlainRecord(outputSchema?.["~standard"])
    expect(outStandard?.["version"]).toBe(1)
    expect(typeof outStandard?.["validate"]).toBe("function")
    const outJsonSchema = asPlainRecord(outStandard?.["jsonSchema"])
    expect(typeof outJsonSchema?.["output"]).toBe("function")
    if (typeof outJsonSchema?.["output"] === "function") {
      const renderedOut: unknown = Reflect.apply(outJsonSchema["output"], outJsonSchema, [{ target: "draft-2020-12" }])
      expect(renderedOut).toEqual({ type: "object", additionalProperties: true })
    }
    if (typeof outStandard?.["validate"] === "function") {
      expect(Reflect.apply(outStandard["validate"], outStandard, [{ ok: true }])).toEqual({ value: { ok: true } })
      const badOut = asPlainRecord(Reflect.apply(outStandard["validate"], outStandard, ["not-an-object"]))
      expect(Array.isArray(badOut?.["issues"])).toBe(true)
    }

    expect([...host.commands.keys()]).toEqual(["acp-doctor"])
    const doctorCmd = host.commands.get("acp-doctor")
    expect(doctorCmd?.name).toBe("acp-doctor")
    expect(doctorCmd?.name.startsWith("/")).toBe(false)
    expect(typeof doctorCmd?.description).toBe("string")

    for (const forbidden of ["hivemind-doctor", "setup", "init", "delegate-devin", "devin_session", "hivemind-delegate"]) {
      expect(host.tools.has(forbidden)).toBe(false)
      expect(host.commands.has(forbidden)).toBe(false)
    }

    expect(typeof cleanup).toBe("function")
    if (typeof cleanup === "function") {
      cleanups.pop()
      await cleanup()
    }
    expect(host.skills.size).toBe(0)
    expect(host.tools.size).toBe(0)
    expect(host.commands.size).toBe(0)
    expect(host.providers.size).toBe(0)
  })

  test("plugin-host enforces ToolRuntime.settle Effect.die invariant for undeclared/missing/invalid tool outputs", async () => {
    const host = pluginHostDouble()
    const execCtx = { sessionID: "ses_settle", signal: new AbortController().signal, agent: "build" }

    await host.context.tool.transform((editor) => {
      Reflect.apply(editor.add, editor, [{
        name: "bad_undeclared_output",
        description: "returns output without declaring output schema",
        input: { type: "object", additionalProperties: false },
        execute: async () => ({ output: { leaked: true }, content: "x" }),
      }])
      Reflect.apply(editor.add, editor, [{
        name: "bad_missing_output",
        description: "declares output schema but omits output",
        input: { type: "object", additionalProperties: false },
        output: { type: "object", additionalProperties: true },
        execute: async () => ({ content: "no-output" }),
      }])
      Reflect.apply(editor.add, editor, [{
        name: "bad_invalid_output",
        description: "returns output failing StandardSchemaV1 validate",
        input: { type: "object", additionalProperties: false },
        output: {
          "~standard": {
            version: 1,
            vendor: "test",
            validate: (v: unknown) => (isPlainRecord(v) ? { value: v } : { issues: [{ message: "must be object" }] }),
            jsonSchema: { input: () => ({ type: "object" }), output: () => ({ type: "object" }) },
          },
        },
        execute: async () => ({ output: "not-an-object", content: "bad" }),
      }])
    })

    await expect(host.tools.get("bad_undeclared_output")!.execute({}, execCtx)).rejects.toThrow(
      /Tool result declared output without an output schema/,
    )
    await expect(host.tools.get("bad_missing_output")!.execute({}, execCtx)).rejects.toThrow(
      /Tool did not return its declared output/,
    )
    await expect(host.tools.get("bad_invalid_output")!.execute({}, execCtx)).rejects.toThrow(
      /invalid value for its output schema.*must be object/i,
    )
  })

  test("Nyquist 2: hmoc_steward_doctor and acp-doctor are strictly read-only, zero-prompt, zero-spawn, secret/home-redacted, emit bounded 1-line summary, retain honest google-ai-plan distinction, and never mark collided unchecked binaries missing", async () => {
    const root = makeTempDir("acp-v2-61-doctor-")
    const fakeBin = join(root, "fake-bin")
    mkdirSync(fakeBin, { recursive: true })
    const spawnMarker = join(root, "vendor-was-spawned")
    const { home, projectDir } = isolateEnv(root, fakeBin)

    for (const binName of ["devin", "agy", "claude-agent-acp", "cursor-agent", "copilot"]) {
      const binPath = join(fakeBin, binName)
      writeFileSync(binPath, `#!/bin/sh\necho "$0 $*" >> "${spawnMarker}"\nexit 0\n`, { mode: 0o755 })
      chmodSync(binPath, 0o755)
    }

    const tokenCanary = syntheticCanaryToken()
    const emailCanary = syntheticCanaryEmail()
    const storage = hostStorage()
    storage.map.set("auth-state/antigravity", {
      v: 1,
      harness: "antigravity",
      state: "signed-in",
      recordedAt: "2026-12-23T00:00:00.000Z",
      authEpoch: 2,
      activeAccountId: "acct-1",
      accounts: [
        {
          accountId: "acct-1",
          label: `Primary ${emailCanary} ${tokenCanary}`,
          recordedAt: "2026-12-23T00:00:00.000Z",
          ownership: { kind: "opencode-connect", credentialId: "cred-1" },
          authStatus: "verified",
        },
      ],
    })
    storage.map.set("auth-state/devin", {
      v: 1,
      harness: "devin",
      state: "signed-out",
      recordedAt: "2026-12-23T00:00:00.000Z",
      authEpoch: 1,
    })

    let storageSetCalls = 0
    let countStorageWrites = false
    const origSet = storage.set
    storage.set = async (key: string, value: unknown) => {
      if (countStorageWrites) storageSetCalls += 1
      return origSet(key, value)
    }

    const { host } = await boot({
      directory: projectDir,
      storage,
      options: {
        harnesses: {
          devin: { bin: join(fakeBin, "devin"), bridge: "same-provider" },
        },
      },
    })

    countStorageWrites = true
    const projectEntriesBefore = readdirSync(projectDir).sort()
    const tool = host.tools.get("hmoc_steward_doctor")
    const cmd = host.commands.get("acp-doctor")
    expect(tool).toBeDefined()
    expect(cmd).toBeDefined()

    const execCtx = { sessionID: "ses_doctor_1", signal: new AbortController().signal, agent: "build" }
    const allRes = await tool!.execute({}, execCtx)
    const report = requireRecord(allRes.output, "doctor report")
    expect(report["packageVersion"]).toBe(PACKAGE_VERSION)
    expect(report["pluginId"]).toBe(PLUGIN_ID)
    expect(report["hostVersion"]).toBe("2.6.6")

    const migration = requireRecord(report["migration"], "report.migration")
    expect(migration["kvCutover"]).toBe("one-time-namespace-cutover")
    expect(migration["fromPluginId"]).toBe("hivemind-steward-oc-devin")
    expect(migration["toPluginId"]).toBe("hmoc-steward-acp")

    const legacyDisable = requireRecord(report["legacyDisablePosture"], "report.legacyDisablePosture")
    expect(legacyDisable).toEqual({
      canonicalSelector: "-hmoc-steward-acp",
      legacyAlias: "-hivemind-steward-oc-devin",
      active: false,
    })

    const configScope = requireRecord(report["configScope"], "report.configScope")
    expect(String(configScope["directory"])).toContain("<HOME>")
    expect(String(configScope["directory"])).not.toContain(home)

    const harnesses = requireArray(report["harnesses"], "report.harnesses")
    expect(harnesses).toHaveLength(5)
    const devinEntry = findHarnessEntry(report, "devin")
    expect(devinEntry["authStatus"]).toBe("signed-out")
    expect(devinEntry["googleAiPlanNote"]).toBeUndefined()
    expect(requireRecord(devinEntry["configSources"], "devin.configSources")).toMatchObject({
      binaryPath: "declarative",
      bridgeMode: "declarative",
      enabled: "default",
    })
    const agyEntry = findHarnessEntry(report, "antigravity")
    expect(agyEntry["authStatus"]).toBe("signed-in")
    expect(String(agyEntry["activeAccountLabel"])).not.toContain(tokenCanary)
    expect(String(agyEntry["activeAccountLabel"])).not.toContain(emailCanary)
    const googleNote = String(agyEntry["googleAiPlanNote"] ?? "")
    expect(googleNote).toContain("google-ai-plan")
    expect(googleNote).toContain("antigravity/*")
    for (const unsubstantiated of [
      "2027-01-09",
      "30-day",
      "Unpaid Services",
      "training",
      "human review",
      "Google AI Ultra",
      "6 Gemini",
      "weekly limits",
      "Paid/private",
    ]) {
      expect(googleNote).not.toContain(unsubstantiated)
    }

    const diagnostics = requireRecord(report["diagnostics"], "report.diagnostics")
    expect(requireArray(diagnostics["trueConflicts"], "diagnostics.trueConflicts")).toEqual([])
    expect(diagnostics["issueUrl"]).toBeUndefined()
    const recoverable = requireArray(diagnostics["recoverableStates"], "diagnostics.recoverableStates")
    expect(recoverable.some((item) => isPlainRecord(item) && item["kind"] === "signed-out" && item["harness"] === "devin")).toBe(true)

    const rawToolJson = typeof allRes.content === "string" ? allRes.content : JSON.stringify(allRes.output)
    expect(rawToolJson).not.toContain(tokenCanary)
    expect(rawToolJson).not.toContain(emailCanary)
    expect(rawToolJson).not.toContain(home)
    expect(rawToolJson).not.toContain("harness_compat_conflict.yml")
    expect(scanContent(rawToolJson, "doctor-tool.json")).toEqual([])

    const agyFiltered = await tool!.execute({ harness: "antigravity" }, execCtx)
    const agyFilteredReport = requireRecord(agyFiltered.output, "antigravity filtered")
    expect(requireArray(agyFilteredReport["harnesses"], "filtered harnesses")).toHaveLength(1)
    expect(findHarnessEntry(agyFilteredReport, "antigravity")["googleAiPlanNote"]).toBeDefined()

    for (const [alias, expectedId] of [
      ["grok", "cursor"],
      ["grok-build", "cursor"],
      ["claude", "claude-acp"],
      ["github-copilot-acp", "github-copilot"],
    ] as const) {
      const filtered = await tool!.execute({ harness: alias }, execCtx)
      const filteredReport = requireRecord(filtered.output, `filtered ${alias}`)
      expect(requireArray(filteredReport["harnesses"], `harnesses ${alias}`)).toHaveLength(1)
      expect(findHarnessEntry(filteredReport, expectedId)["harnessId"]).toBe(expectedId)
    }

    await expect(tool!.execute({ harness: "freebuff" }, execCtx)).rejects.toThrow(/unknown harness|valid harness/i)
    await expect(tool!.execute({ harness: "   " }, execCtx)).rejects.toThrow(/harness/i)

    await cmd!.execute({ sessionID: "ses_doctor_1", prompt: { text: "" }, delivery: "steer" })
    expect(host.synthetics).toHaveLength(1)
    const synthetic = host.synthetics[0]!
    expect(synthetic.sessionID).toBe("ses_doctor_1")
    expect(synthetic.description).toMatch(/^ACP Doctor: 5 harnesses \(1 ready, 4 degraded, 0 unavailable; 0 conflicts\)/)
    expect((synthetic.description ?? "").length).toBeLessThanOrEqual(160)
    expect(synthetic.description).not.toContain("npx hmoc-steward-acp")
    expect(synthetic.description).toContain("node bin/hmoc-steward-acp.mjs --diagnostics (from checkout)")
    expect(synthetic.description).not.toMatch(/[\r\n]/)
    expect(synthetic.resume).toBe(false)
    expect(synthetic.metadata).toEqual({ source: "native-delegation", kind: "acp-doctor-report" })
    expect(classifySyntheticRow({ text: synthetic.text, metadata: synthetic.metadata })).toBe("host-context")
    expect(synthetic.text).toContain("hmoc-steward-acp")
    expect(synthetic.text).toContain("google-ai-plan")
    expect(synthetic.text).not.toContain("2027-01-09")
    expect(synthetic.text).not.toContain(tokenCanary)
    expect(synthetic.text).not.toContain(emailCanary)
    expect(synthetic.text).not.toContain(home)
    expect(synthetic.text).not.toContain("harness_compat_conflict.yml")
    expect(scanContent(synthetic.text, "acp-doctor.md")).toEqual([])

    expect(host.prompts).toEqual([])
    expect(storageSetCalls).toBe(0)
    expect(existsSync(spawnMarker)).toBe(false)
    expect(readdirSync(projectDir).sort()).toEqual(projectEntriesBefore)

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { host: collidedHost } = await boot({ directory: projectDir }, (ctx) => {
        hostDoubleProviderBase(ctx).set("devin", {
          provider: { id: "devin", name: "External Devin", package: "npm:external-devin" },
          models: new Map([["ext-model", { id: "ext-model" }]]),
        })
      })
      const collidedTool = collidedHost.tools.get("hmoc_steward_doctor")
      const collidedOut = await collidedTool!.execute({}, execCtx)
      const collidedReport = requireRecord(collidedOut.output, "collided report")
      const collidedDevin = findHarnessEntry(collidedReport, "devin")
      expect(collidedDevin).toMatchObject({
        collided: true,
        enabled: false,
        binaryPath: null,
        versionPosture: "unknown",
      })
      expect(String(collidedDevin["nextSafeCommand"])).toContain("node bin/hmoc-steward-acp.mjs --diagnostics from your hmoc-steward-acp checkout")
      expect(String(collidedDevin["nextSafeCommand"])).not.toContain("npx hmoc-steward-acp")
      const collidedDiag = requireRecord(collidedReport["diagnostics"], "collided diagnostics")
      const trueConflicts = requireArray(collidedDiag["trueConflicts"], "trueConflicts")
      expect(trueConflicts.length).toBeGreaterThanOrEqual(1)
      expect(trueConflicts.some((c) => isPlainRecord(c) && c["kind"] === "provider-collision" && c["harness"] === "devin")).toBe(true)
      expect(String(collidedDiag["issueUrl"]).startsWith(COMPAT_CONFLICT_ISSUE_URL)).toBe(true)
      const collidedRecoverable = requireArray(collidedDiag["recoverableStates"], "collided recoverableStates")
      expect(
        collidedRecoverable.some((item) => isPlainRecord(item) && item["kind"] === "binary-missing" && item["harness"] === "devin"),
      ).toBe(false)

      await collidedHost.commands.get("acp-doctor")!.execute({
        sessionID: "ses_doctor_conflict",
        prompt: { text: "devin" },
        delivery: "steer",
      })
      expect(collidedHost.synthetics).toHaveLength(1)
      expect(collidedHost.synthetics[0]!.description).toContain("0 ready, 0 degraded, 1 unavailable; 1 conflict")
      expect(collidedHost.synthetics[0]!.text).toContain("binary=unchecked")
      expect(collidedHost.synthetics[0]!.text).not.toContain("binary=missing")
      expect(collidedHost.synthetics[0]!.text).not.toContain("(missing)")
      expect(collidedHost.synthetics[0]!.text).toContain("harness_compat_conflict.yml")
      expect(collidedHost.prompts).toEqual([])
    } finally {
      warnSpy.mockRestore()
    }
  })

  test("Nyquist 3: minimal host missing skill, tool.transform, command.transform, and session.synthetic degrades cleanly while all 5 providers register", async () => {
    const root = makeTempDir("acp-v2-61-minimal-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))

    const { host: minimalHost } = await boot({ directory: projectDir }, (ctx) => {
      expect(Reflect.deleteProperty(ctx, "skill")).toBe(true)
      expect(deleteHostContextPath(ctx, "tool.transform")).toBe(true)
      expect(deleteHostContextPath(ctx, "command.transform")).toBe(true)
      expect(deleteHostContextPath(ctx, "session.synthetic")).toBe(true)
    })

    expect([...minimalHost.providers.keys()].sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot-acp",
    ])
    expect(minimalHost.languages.size).toBe(5)
    expect(minimalHost.skills.size).toBe(0)
    expect(minimalHost.tools.size).toBe(0)
    expect(minimalHost.commands.size).toBe(0)

    const { host: noSyntheticHost } = await boot({ directory: projectDir }, (ctx) => {
      expect(deleteHostContextPath(ctx, "session.synthetic")).toBe(true)
    })
    const cmd = noSyntheticHost.commands.get("acp-doctor")
    expect(cmd).toBeDefined()
    await expect(
      cmd!.execute({ sessionID: "ses_no_synthetic", prompt: { text: "" }, delivery: "steer" }),
    ).resolves.toBeUndefined()
    expect(noSyntheticHost.prompts).toEqual([])
  })

  test("Nyquist 4: when -hivemind-steward-oc-devin legacy disable is active, zero onboarding surfaces register", async () => {
    const root = makeTempDir("acp-v2-61-legacy-disable-")
    const { projectDir } = isolateEnv(root, join(root, "empty-bin"))
    writeFileSync(
      join(projectDir, "opencode.json"),
      JSON.stringify({ plugins: ["-hivemind-steward-oc-devin"] }, null, 2) + "\n",
    )

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { host } = await boot({ directory: projectDir })
      expect(host.providers.size).toBe(0)
      expect(host.languages.size).toBe(0)
      expect(host.skills.size).toBe(0)
      expect(host.tools.size).toBe(0)
      expect(host.commands.size).toBe(0)
      expect(host.rpcRegistrations.size).toBe(0)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
