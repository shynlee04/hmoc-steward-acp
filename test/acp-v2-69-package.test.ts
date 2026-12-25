// Public-safe package, subpath export, Node-native detect, and projection parity tests.
// Must NEVER import private maintainer scripts (render-harness-descriptors,
// local-build, release-gate, check-baseline, align-baseline, etc.).
import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import * as descriptors from "../src/harness-descriptors.mjs"
import { QUARANTINED_HARNESS_METADATA } from "../src/harness-profile"
import { HARNESS_BUNDLES } from "../src/harnesses/registry"
import {
  REPO_ROOT,
  isPlainRecord,
  packIsolatedConsumer,
  validateExportTargetsOnDisk,
  type PackedHarnessFixture,
} from "./support/harness-package"

const tempDirs: string[] = []
let sharedPack: PackedHarnessFixture | undefined

afterAll(() => {
  sharedPack?.cleanup()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const ensurePackedFixture = async (): Promise<PackedHarnessFixture> => {
  sharedPack ??= await packIsolatedConsumer()
  return sharedPack
}

const comparePublicProjection = (
  actual: Readonly<Record<string, unknown>>,
): readonly string[] => {
  const drifts: string[] = []
  const expectedIds = HARNESS_BUNDLES.map((b) => b.adapter.id)
  if (JSON.stringify(actual["REGISTERED_HARNESS_IDS"]) !== JSON.stringify(expectedIds)) {
    drifts.push("REGISTERED_HARNESS_IDS mismatch")
  }
  if (JSON.stringify(actual["RUNTIME_HARNESS_IDS"]) !== JSON.stringify(expectedIds)) {
    drifts.push("RUNTIME_HARNESS_IDS mismatch")
  }
  const acpSurfaces: Record<string, unknown> = {}
  const cliSurfaces: Record<string, unknown> = {}
  const tested: Record<string, string> = {}
  const declared: Record<string, string> = {}
  const byTarget: Record<string, Readonly<Record<string, string>>> = {}
  const resolution: Record<string, unknown> = {}
  const managedArtifacts: Record<string, unknown> = {}
  const uiDescriptors: Record<string, unknown> = {}
  const diagnosticLabels: Record<string, string> = {}
  const providerIds: Record<string, string> = {}

  for (const b of HARNESS_BUNDLES) {
    const id = b.adapter.id
    acpSurfaces[id] = b.detect.acp
    cliSurfaces[id] = b.detect.cli
    if (b.detect.tested !== null) tested[id] = b.detect.tested
    if (b.detect.declared !== null) declared[id] = b.detect.declared
    if (Object.keys(b.detect.byTarget).length > 0) byTarget[id] = b.detect.byTarget
    resolution[id] = b.detect.resolution
    if (
      b.detect.managedArtifactDir !== undefined ||
      b.detect.managedBinaryNames !== undefined ||
      b.detect.cliCompanionPrefix !== undefined ||
      b.detect.managedBinaryPrefix !== undefined
    ) {
      managedArtifacts[id] = {
        ...(b.detect.managedArtifactDir === undefined ? {} : { managedArtifactDir: b.detect.managedArtifactDir }),
        ...(b.detect.managedBinaryNames === undefined ? {} : { managedBinaryNames: b.detect.managedBinaryNames }),
        ...(b.detect.cliCompanionPrefix === undefined ? {} : { cliCompanionPrefix: b.detect.cliCompanionPrefix }),
        ...(b.detect.managedBinaryPrefix === undefined ? {} : { managedBinaryPrefix: b.detect.managedBinaryPrefix }),
      }
    }
    uiDescriptors[id] = b.ui
    diagnosticLabels[id] = b.diagnosticLabel
    providerIds[id] = b.profile.provider
  }

  const expectedBindingCompat = {
    missingHarnessDefault: HARNESS_BUNDLES[0]?.adapter.id,
    ignoredSessionKey: QUARANTINED_HARNESS_METADATA.find((e) => e.ignoredSessionKey !== undefined)?.ignoredSessionKey,
  }

  const pairs: ReadonlyArray<readonly [string, unknown]> = [
    ["ACP_VERSION_SURFACES", acpSurfaces],
    ["CLI_VERSION_SURFACES", cliSurfaces],
    ["TESTED_BASELINES", tested],
    ["DECLARED_ACP_VERSIONS", declared],
    ["DECLARED_ACP_VERSIONS_BY_TARGET", byTarget],
    ["HARNESS_ACP_RESOLUTION", resolution],
    ["HARNESS_MANAGED_ARTIFACTS", managedArtifacts],
    ["HARNESS_UI_DESCRIPTORS", uiDescriptors],
    ["HARNESS_DIAGNOSTIC_LABELS", diagnosticLabels],
    ["HARNESS_PROVIDER_IDS", providerIds],
    ["BINDING_COMPATIBILITY", expectedBindingCompat],
  ]
  for (const [key, expectedValue] of pairs) {
    if (JSON.stringify(actual[key]) !== JSON.stringify(expectedValue)) {
      drifts.push(`${key} mismatch`)
    }
  }
  return drifts
}

describe("ACP-V2-69 public package subpaths, Node-native detect, and projection parity", () => {
  test("public test and helper carry zero private maintainer script imports", () => {
    const privateRefRe = /render-harness-descriptors|local-build|release-gate|check-baseline|align-baseline|baseline-pin-rendering|baseline-tool-/
    for (const rel of ["test/acp-v2-69-package.test.ts", "test/support/harness-package.ts"] as const) {
      const src = readFileSync(join(REPO_ROOT, rel), "utf8")
      const importLines = src
        .split("\n")
        .filter((line) => /^\s*(?:import|export)\s/.test(line) || /\bimport\s*\(/.test(line))
      for (const line of importLines) {
        expect(privateRefRe.test(line), `${rel} must not import private scripts: ${line}`).toBe(false)
      }
    }
  }, 30_000)

  test("packed consumer imports ./core, all 5 concrete ./harnesses/<id>, ./opencode, and all 5 legacy exports with prod+peer deps only and rejects private subpaths", async () => {
    const packed = await ensurePackedFixture()
    expect(existsSync(join(packed.pkgDir, "node_modules", "zod"))).toBe(false)
    expect(existsSync(join(packed.pkgDir, "node_modules", "@agentclientprotocol"))).toBe(false)

    const probeScript = join(packed.consumerDir, "probe.mjs")
    writeFileSync(
      probeScript,
      `
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"

const core = await import("hmoc-steward-acp/core")
assert.equal(typeof core.defineHarnessAdapter, "function")
assert.equal(typeof core.HarnessContractError, "function")
assert.equal(typeof core.validateQualificationReceipt, "function")
assert.equal(Object.hasOwn(core, "createBundleQualificationVerifier"), false)
assert.equal(core.createBundleQualificationVerifier, undefined)

const opencode = await import("hmoc-steward-acp/opencode")
assert.equal(typeof opencode.admitOpenCodeHost, "function")
assert.ok(Array.isArray(opencode.CANONICAL_HARNESS_ADAPTERS))
assert.equal(opencode.CANONICAL_HARNESS_ADAPTERS.length, 5)

const expectedBundles = [
  ["hmoc-steward-acp/harnesses/devin", "devinBundle", "devin"],
  ["hmoc-steward-acp/harnesses/antigravity", "antigravityBundle", "antigravity"],
  ["hmoc-steward-acp/harnesses/claude-acp", "claudeAcpBundle", "claude-acp"],
  ["hmoc-steward-acp/harnesses/cursor", "cursorBundle", "cursor"],
  ["hmoc-steward-acp/harnesses/github-copilot", "githubCopilotBundle", "github-copilot"],
]
for (const [spec, exportName, id] of expectedBundles) {
  const mod = await import(spec)
  assert.equal(mod[exportName]?.adapter?.id, id, spec + " bundle id")
  assert.equal(mod[exportName]?.profile?.id, id, spec + " profile id")
  assert.equal(mod[exportName]?.dialect?.id, id, spec + " dialect id")
}

// Legacy 5 exports resolve and preserve identities.
const rootMod = await import("hmoc-steward-acp")
const serverMod = await import("hmoc-steward-acp/server")
const tuiMod = await import("hmoc-steward-acp/tui")
const pkgMod = await import("hmoc-steward-acp/package.json", { with: { type: "json" } })
const req = createRequire(import.meta.url)
const guiTomlPath = req.resolve("hmoc-steward-acp/gui-experimental")
assert.equal(rootMod.default, serverMod.default)
assert.equal(typeof tuiMod.default?.setup, "function")
assert.equal(pkgMod.default.name, "hmoc-steward-acp")
assert.ok(readFileSync(guiTomlPath, "utf8").includes('id = "hmoc-steward-acp"'))

// Unexported private subpaths MUST fail package exports encapsulation.
const privateSubpaths = [
  "hmoc-steward-acp/src/core/harness-bundle.ts",
  "hmoc-steward-acp/harnesses/devin/profile.ts",
  "hmoc-steward-acp/src/harnesses/registry.ts",
]
const rejected = []
for (const bad of privateSubpaths) {
  try {
    await import(bad)
    throw new Error("unexpectedly imported private subpath: " + bad)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    assert.ok(!msg.startsWith("unexpectedly imported"), msg)
    rejected.push(bad)
  }
}
console.log(JSON.stringify({ ok: true, rejected }))
`,
      "utf8",
    )

    const res = spawnSync(process.execPath, ["--no-env-file", probeScript], {
      cwd: packed.consumerDir,
      encoding: "utf8",
      timeout: 30_000,
    })
    expect(res.status, res.stderr || res.stdout).toBe(0)
    const parsed: unknown = JSON.parse(res.stdout.trim())
    expect(isPlainRecord(parsed) && parsed["ok"]).toBe(true)
  }, 60_000)

  test("missing export target and stale descriptor projection fail public detection checks", async () => {
    const packed = await ensurePackedFixture()
    const pkgRaw: unknown = JSON.parse(readFileSync(join(packed.pkgDir, "package.json"), "utf8"))
    expect(isPlainRecord(pkgRaw)).toBe(true)
    if (!isPlainRecord(pkgRaw) || !isPlainRecord(pkgRaw["exports"])) return
    const exportsMap: Record<string, string> = {}
    for (const [k, v] of Object.entries(pkgRaw["exports"])) {
      if (typeof v === "string") exportsMap[k] = v
    }
    expect(validateExportTargetsOnDisk(packed.pkgDir, exportsMap)).toEqual([])
    expect(
      validateExportTargetsOnDisk(packed.pkgDir, {
        ...exportsMap,
        "./harnesses/missing": "./src/harnesses/missing/index.ts",
      }),
    ).toEqual(["./harnesses/missing -> ./src/harnesses/missing/index.ts"])

    // Bundle-to-projection parity passes on public files alone and catches stale projection.
    const liveDescriptors: Record<string, unknown> = { ...descriptors }
    expect(comparePublicProjection(liveDescriptors)).toEqual([])
    for (const bundle of HARNESS_BUNDLES) {
      const id = bundle.adapter.id
      if (bundle.profile.launch.variantArgv === undefined) continue
      const projectedRes = descriptors.HARNESS_ACP_RESOLUTION[id]
      const variantPkg = projectedRes?.variantInstallPackage
      const variantVer = projectedRes?.variantInstallVersion
      expect(typeof variantPkg, `${id} variantInstallPackage`).toBe("string")
      expect(typeof variantVer, `${id} variantInstallVersion`).toBe("string")
      const expectedArgv = bundle.profile.launch.variantArgv("npx", "language-server")
      expect(expectedArgv, `${id} language-server variant package parity`).toContain(`${String(variantPkg)}@${String(variantVer)}`)
    }
    const staleDescriptors: Record<string, unknown> = {
      ...liveDescriptors,
      DECLARED_ACP_VERSIONS: {
        ...descriptors.DECLARED_ACP_VERSIONS,
        "claude-acp": "0.0.0-stale",
      },
    }
    expect(comparePublicProjection(staleDescriptors)).toEqual(["DECLARED_ACP_VERSIONS mismatch"])
  }, 60_000)

  test("plain Node imports every detect.mjs, harness-descriptors.mjs, and host-detect-fold.mjs and runs installer --check with zero TypeScript dependencies", () => {
    const detectFiles = HARNESS_BUNDLES.map((b) =>
      pathToFileURL(join(REPO_ROOT, "src", "harnesses", b.adapter.id, "detect.mjs")).href,
    )
    const descUrl = pathToFileURL(join(REPO_ROOT, "src", "harness-descriptors.mjs")).href
    const foldUrl = pathToFileURL(join(REPO_ROOT, "src", "host-detect-fold.mjs")).href
    const nodeEval = `
const urls = ${JSON.stringify(detectFiles)}
const desc = await import(${JSON.stringify(descUrl)})
const fold = await import(${JSON.stringify(foldUrl)})
const loadedIds = []
for (const url of urls) {
  const mod = await import(url)
  const detect = Object.values(mod).find((v) => v && typeof v === "object" && "harnessId" in v && "resolution" in v)
  if (!detect) throw new Error("missing detect export in " + url)
  loadedIds.push(detect.harnessId)
  const projected = desc.HARNESS_ACP_RESOLUTION[detect.harnessId]
  if (JSON.stringify(projected) !== JSON.stringify(detect.resolution)) {
    throw new Error("descriptor mismatch for " + detect.harnessId)
  }
}
if (JSON.stringify(loadedIds) !== JSON.stringify([...desc.REGISTERED_HARNESS_IDS])) {
  throw new Error("detect IDs mismatch")
}
if (JSON.stringify([...fold.REGISTERED_HARNESS_IDS]) !== JSON.stringify([...desc.REGISTERED_HARNESS_IDS])) {
  throw new Error("fold IDs mismatch")
}
console.log(JSON.stringify({ ok: true, count: loadedIds.length }))
`
    const nodeRes = spawnSync("node", ["--input-type=module", "-e", nodeEval], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 15_000,
    })
    expect(nodeRes.status, nodeRes.stderr || nodeRes.stdout).toBe(0)
    expect(JSON.parse(nodeRes.stdout.trim())).toEqual({ ok: true, count: 5 })

    // Run installer --check under plain Node in an isolated HOME/PATH fixture.
    const resolvedNode = spawnSync("node", ["-e", "console.log(process.execPath)"], {
      encoding: "utf8",
      timeout: 5_000,
    }).stdout.trim() || "node"
    const dir = mkdtempSync(join(tmpdir(), "t69-node-installer-"))
    tempDirs.push(dir)
    const binDir = join(dir, "bin")
    const homeDir = join(dir, "home")
    mkdirSync(binDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    writeFileSync(join(binDir, "opencode"), "#!/bin/sh\necho opencode v2.6.7\n", { mode: 0o755 })
    writeFileSync(join(binDir, "devin"), "#!/bin/sh\necho devin 3000.17.27\n", { mode: 0o755 })
    const installerRes = spawnSync(resolvedNode, [join(REPO_ROOT, "bin", "hmoc-steward-acp.mjs"), "--check"], {
      cwd: dir,
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: homeDir,
        XDG_CONFIG_HOME: join(dir, "xdg-config"),
        XDG_DATA_HOME: join(dir, "xdg-data"),
      },
      encoding: "utf8",
      timeout: 15_000,
    })
    expect(installerRes.status, installerRes.stderr || installerRes.stdout).toBe(0)
    expect(installerRes.stdout).toContain("ok: opencode v2.6.7")
    for (const id of HARNESS_BUNDLES.map((b) => b.adapter.id)) {
      expect(installerRes.stdout).toContain(`harness ${id} acpBinary:`)
    }
  }, 30_000)
})
