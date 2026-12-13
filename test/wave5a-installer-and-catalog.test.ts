// Wave 5A hardening: the installer's JSONC element-removal spans, the local
// build checker's JSONC dependency resolution, and the published catalog
// row's typed identity projection. The installer cases are behavioral: the
// real CLI runs against a fixture project and the bytes it leaves behind must
// parse as JSONC with exactly the kept entries. A duplicate-run splice that
// overlaps its own separator comma used to fail closed (exit 3) on compact
// configs, so these fixtures are deliberately compressed.
import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "jsonc-parser"
import type { ParseError } from "jsonc-parser"
import { createCatalogPublisher } from "../src/delegation/catalog-publish"
import type { CatalogPublishScope } from "../src/delegation/catalog-publish"
import { devinProfile } from "../src/harness-profile"
import { INSTALLER_TIMEOUT_MS, LOCAL_BUILD_TIMEOUT_MS } from "./support/timeouts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const IS_PRIVATE_CHECKOUT = existsSync(join(ROOT, ".publicignore"))
const INSTALLER = fileURLToPath(new URL("../bin/hmoc-steward-acp.mjs", import.meta.url))
const LOCAL_BUILD = fileURLToPath(new URL("../scripts/local-build.mjs", import.meta.url))
const SPEC = "hmoc-steward-acp"
const LEGACY = "hivemind-steward-oc-devin"

const scratchDirs: string[] = []

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `wave5a-${label}-`))
  scratchDirs.push(dir)
  return dir
}

interface InstallerFixture {
  readonly bin: string
  readonly home: string
  readonly xdgConfig: string
  readonly xdgData: string
  readonly project: string
  readonly config: string
}

const executable = (path: string, body: string): void => {
  writeFileSync(path, body, { mode: 0o755 })
  chmodSync(path, 0o755)
}

const installerFixture = (label: string): InstallerFixture => {
  const root = scratch(label)
  const bin = join(root, "bin")
  const home = join(root, "home")
  const xdgConfig = join(root, "xdg-config")
  const xdgData = join(root, "xdg-data")
  const project = join(root, "project")
  for (const dir of [bin, home, xdgConfig, xdgData, project]) mkdirSync(dir, { recursive: true })
  executable(join(bin, "opencode"), "#!/bin/sh\necho 2.4.6\n")
  executable(join(bin, "devin"), "#!/bin/sh\nexit 0\n")
  return { bin, home, xdgConfig, xdgData, project, config: join(project, "opencode.json") }
}

interface CommandResult {
  readonly code: number | null
  readonly out: string
  readonly err: string
}

const runInstaller = (fixture: InstallerFixture, args: readonly string[]): CommandResult => {
  const result = spawnSync(process.execPath, [INSTALLER, ...args], {
    cwd: fixture.project,
    encoding: "utf8",
    timeout: INSTALLER_TIMEOUT_MS,
    killSignal: "SIGKILL",
    env: {
      PATH: fixture.bin,
      HOME: fixture.home,
      XDG_CONFIG_HOME: fixture.xdgConfig,
      XDG_DATA_HOME: fixture.xdgData,
    },
  })
  if (result.error) throw result.error
  return { code: result.status, out: result.stdout, err: result.stderr }
}

const documentedObject = (text: string): Record<string, unknown> => {
  const errors: ParseError[] = []
  const doc: unknown = parse(text, errors, { allowTrailingComma: true })
  expect(errors).toEqual([])
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("config root is not an object")
  }
  return Object.fromEntries(Object.entries(doc))
}

const pluginsOf = (configPath: string): readonly unknown[] => {
  const plugins = documentedObject(readFileSync(configPath, "utf8")).plugins
  if (!Array.isArray(plugins)) throw new Error("plugins is not an array")
  return plugins
}

test("installer collapses compact duplicate runs without a corrupting splice", () => {
  const fixture = installerFixture("installer-compact")
  const cases: ReadonlyArray<{
    readonly shape: string
    readonly expected: readonly unknown[]
    readonly strictJson?: boolean
    readonly mustContain?: readonly string[]
    readonly mustNotContain?: readonly string[]
  }> = [
    {
      shape: `{"plugins":["${LEGACY}","${LEGACY}","${LEGACY}"],"model":"m"}`,
      expected: [SPEC],
      strictJson: true,
    },
    {
      shape: `{"plugins":["${LEGACY}","${LEGACY}","${LEGACY}",],"model":"m"}`,
      expected: [SPEC],
    },
    {
      shape: `{"plugins":["${LEGACY}",/* kept */"${LEGACY}",/* dropped */"${LEGACY}"],"model":"m"}`,
      expected: [SPEC],
      mustContain: ["/* kept */"],
      mustNotContain: ["/* dropped */"],
    },
    {
      shape: `{"plugins":["keep-a","${LEGACY}","${LEGACY}","${LEGACY}","keep-z"],"model":"m"}`,
      expected: ["keep-a", SPEC, "keep-z"],
      strictJson: true,
    },
    {
      shape: `{"plugins":["keep-a","${LEGACY}","keep-b","${LEGACY}","keep-c","${LEGACY}"],"model":"m"}`,
      expected: ["keep-a", SPEC, "keep-b", "keep-c"],
      strictJson: true,
    },
    {
      shape: `{"plugins":["${LEGACY}","${LEGACY}","${LEGACY}",{"package":"${SPEC}","options":{"a":1}}],"model":"m"}`,
      expected: [{ package: SPEC, options: { a: 1 } }],
      strictJson: true,
    },
  ]
  for (const { shape, expected, strictJson, mustContain, mustNotContain } of cases) {
    writeFileSync(fixture.config, shape)
    const first = runInstaller(fixture, ["--project", fixture.project])
    expect(first.err).not.toContain("internal edit validation failed")
    expect(first.code).toBe(0)
    const afterFirst = readFileSync(fixture.config, "utf8")
    if (strictJson) {
      expect(() => JSON.parse(afterFirst)).not.toThrow()
    }
    for (const token of mustContain ?? []) expect(afterFirst).toContain(token)
    for (const token of mustNotContain ?? []) expect(afterFirst).not.toContain(token)
    expect(pluginsOf(fixture.config)).toEqual(expected)
    expect(documentedObject(afterFirst).model).toBe("m")

    const converged = afterFirst
    const second = runInstaller(fixture, ["--project", fixture.project])
    expect(second.code).toBe(0)
    expect(second.out).toContain("already configured")
    expect(readFileSync(fixture.config, "utf8")).toBe(converged)
  }
}, INSTALLER_TIMEOUT_MS)

test("installer keeps comments on surviving lines and the outer trailing comma", () => {
  const fixture = installerFixture("installer-comments")
  writeFileSync(
    fixture.config,
    [
      "{",
      '  "plugins": [',
      `    "${LEGACY}", // kept tail comment`,
      "    // lead comment before the duplicate run",
      `    "${LEGACY}", /* dies with this duplicate */`,
      `    "${LEGACY}",`,
      '    "other-plugin",',
      "  ],",
      '  "model": "m", // trailing comma on the config object',
      "}",
      "",
    ].join("\n"),
  )

  const result = runInstaller(fixture, ["--project", fixture.project])
  expect(result.code).toBe(0)
  const text = readFileSync(fixture.config, "utf8")
  expect(pluginsOf(fixture.config)).toEqual([SPEC, "other-plugin"])
  expect(text).toContain("// kept tail comment")
  expect(text).toContain("// lead comment before the duplicate run")
  expect(text).not.toContain("dies with this duplicate")
  expect(text).toContain('"model": "m", // trailing comma on the config object')
  expect(documentedObject(text).model).toBe("m")

  const converged = text
  expect(runInstaller(fixture, ["--project", fixture.project]).code).toBe(0)
  expect(readFileSync(fixture.config, "utf8")).toBe(converged)
}, INSTALLER_TIMEOUT_MS)

test.skipIf(!IS_PRIVATE_CHECKOUT)("local-build check reads a commented config that has no node_modules beside it", () => {
  const root = scratch("local-build-isolated")
  const checkout = join(root, "checkout")
  mkdirSync(checkout, { recursive: true })
  writeFileSync(
    join(checkout, "package.json"),
    JSON.stringify({
      name: "wave5a-fixture",
      version: "0.0.0",
      type: "module",
      main: "index.ts",
      files: ["index.ts"],
    }),
  )
  writeFileSync(join(checkout, "index.ts"), "export const fixture = 1\n")
  writeFileSync(join(checkout, "bun.lock"), "wave5a-lock\n")

  const configHome = join(root, "config-home")
  mkdirSync(configHome, { recursive: true })
  const configPath = join(configHome, "opencode.json")
  writeFileSync(
    configPath,
    [
      "{",
      "  // this directory and every ancestor lack a node_modules tree",
      `  "plugins": [${JSON.stringify(checkout)}],`,
      "  /* trailing commas are JSONC */",
      "}",
      "",
    ].join("\n"),
  )
  expect(existsSync(join(configHome, "node_modules"))).toBe(false)
  expect(existsSync(join(root, "node_modules"))).toBe(false)

  const result = spawnSync(
    "node",
    [LOCAL_BUILD, "check", "--checkout", checkout, "--config", configPath],
    { cwd: checkout, encoding: "utf8", timeout: LOCAL_BUILD_TIMEOUT_MS, killSignal: "SIGKILL" },
  )
  if (result.error) throw result.error
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  const report = documentedObject(result.stdout)
  expect(report.status).toBe("clean")
  expect(report.checkout).toBe(checkout)
  expect(report.candidates).toBe(1)
}, LOCAL_BUILD_TIMEOUT_MS)

const DEVIN_BIN = "/fake/devin"
const DEVIN_VERSION = "3000.0.0"
const DEVIN_EPOCH = 3
const DEVIN_CWD = "/fake/workspace/devin"
const OBSERVED_AT = "2026-11-12T00:00:00.000Z"

test("published catalog rows build branded ids and effort variants without casts", async () => {
  const acpBinary = { path: DEVIN_BIN, version: DEVIN_VERSION } as const
  const scope: CatalogPublishScope = {
    harness: "devin",
    acpBinary,
    authEpoch: DEVIN_EPOCH,
    cwd: DEVIN_CWD,
  }
  const drifts: Array<{ readonly target: string; readonly detail: string }> = []
  type PublishedModels = ReturnType<ReturnType<typeof createCatalogPublisher>["inventory"]>
  const pushed: Array<{ readonly providerID: string; readonly models: PublishedModels }> = []
  const publisher = createCatalogPublisher({
    profile: devinProfile,
    catalog: {
      scope: () => scope,
      contextLimits: () => ({ "swe-2-high": 200_000 }),
    },
    provider: () => undefined,
    journalDrift: (target, detail) => {
      drifts.push({ target, detail })
    },
  })
  publisher.bindEditor({
    models: {
      set: (providerID, models) => {
        pushed.push({ providerID: String(providerID), models })
      },
    },
  })
  await publisher.observe({
    v: 1,
    harness: "devin",
    acpBinary,
    authEpoch: DEVIN_EPOCH,
    cwd: DEVIN_CWD,
    observedAt: OBSERVED_AT,
    models: ["swe-2-high"],
    currentModel: "swe-2-high",
    thinking: ["medium", "high", "max"],
    updates: [
      {
        source: "session/new",
        observedAt: OBSERVED_AT,
        foreignSessionID: "dev-ses-wave5a",
        harness: "devin",
        acpBinary,
        authEpoch: DEVIN_EPOCH,
        cwd: DEVIN_CWD,
        model: { choices: ["swe-2-high"], current: "swe-2-high" },
        thinking: { choices: ["medium", "high", "max"], current: "high" },
      },
    ],
  })
  expect(drifts).toEqual([])
  expect(pushed).toHaveLength(1)
  expect(pushed[0]?.providerID).toBe("devin")
  const rows = pushed[0]?.models ?? []
  const carrier = rows.find((model) => String(model.id) === "swe-2-high")
  expect(carrier).toBeDefined()
  expect(String(carrier?.providerID)).toBe("devin")
  expect(String(carrier?.modelID)).toBe("swe-2-high")
  expect(carrier?.variants?.map((variant) => String(variant.id))).toEqual(["medium", "high", "max"])
  const sentinel = rows.find((model) => String(model.id) === devinProfile.sentinelModel)
  expect(sentinel).toBeDefined()
  expect(sentinel?.variants).toEqual([])
  expect(publisher.publishedContextLimit?.("swe-2-high")).toBe(200_000)
}, LOCAL_BUILD_TIMEOUT_MS)
