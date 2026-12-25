import { expect, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { identityPin } from "./identity-pin"
import { cyclicEdgeViolations, diffCyclicEdgeKeys, executableLocalEdges, inspectCyclicGraph } from "./import-graph"
import {
  FROZEN_RUNTIME_RESIDUAL_CYCLIC_EDGES_PIN,
  MAX_RESIDUAL_CYCLIC_MODULES,
  RUNTIME_RESIDUAL_CYCLIC_EDGES,
  scanRuntimeCycles,
} from "./runtime-cycle-baseline"

export interface BoundaryViolationShape {
  readonly kind: string
  readonly file: string
  readonly spec?: string
  readonly target?: string
}

export interface ImportGraphTestHarness {
  readonly root: string
  readonly copiedTree: () => string
  readonly injectCode: (root: string, file: string, snippet: string) => void
  readonly touch: (root: string, file: string) => void
  readonly productionFiles: (root: string) => string[]
  readonly scanTree: (root: string) => readonly BoundaryViolationShape[]
  readonly scanLegacyReaches: (root: string) => readonly BoundaryViolationShape[]
}

export const registerImportGraphTests = (harness: ImportGraphTestHarness): void => {
  const { root, copiedTree, injectCode, touch, productionFiles, scanTree, scanLegacyReaches } = harness

  test("feature-boundary-gui-isolation: gui/ enforces closed host allowlist, gui-only local and @self/ resolution, extension coverage, and prose controls", () => {
    const allowedDir = copiedTree()
    touch(allowedDir, "gui/index.ts")
    touch(allowedDir, "gui/helper.ts")
    writeFileSync(join(allowedDir, "gui/helper.js"), 'const sig = require("@rune/signal")\nmodule.exports = { sig }\n')
    mkdirSync(join(allowedDir, "gui/sub"), { recursive: true })
    writeFileSync(join(allowedDir, "gui/sub/index.js"), 'const runeUi = require("@rune/ui")\nmodule.exports = { runeUi }\n')
    writeFileSync(join(allowedDir, "gui/sub/nested.ts"), 'import "@self/helper"\nimport ".."\n')
    injectCode(
      allowedDir,
      "gui/init.ts",
      [
        'import "./helper"',
        'import "./helper.js"',
        'import "./sub"',
        'import "@self/helper"',
        'import "@self/helper.js"',
        'import "@self/sub"',
        'const keepPlugin = require("@opencode/plugin")',
        'const keepUi = require("@opencode/ui")',
        'const keepRuneUi = require("@rune/ui")',
        'const keepRuneSignal = require("@rune/signal")',
        'const keepDynamic = () => import("@opencode/ui")',
        '// import { x } from "node:fs"; require("../src/acp"); import "@opencode/plugin/effect"',
        '/* require("fs") import("../legacy/old") import.meta.require("zod") */',
        'const copy = "from \\"node:fs\\" require(\\"effect\\") import(\\"../src/delegation/server\\")"',
        'const tpl = `require("@agentclientprotocol/sdk") from "../src/opencode/plugin"`',
      ].join("\n"),
    )
    expect(scanTree(allowedDir)).toEqual([])
    expect(scanRuntimeCycles(allowedDir, productionFiles(allowedDir)).violations).toEqual([])

    const badDir = copiedTree()
    touch(badDir, "legacy/old.ts")
    touch(badDir, "legacy/old-dyn.ts")
    touch(badDir, "src/gui/leak.ts")
    injectCode(
      badDir,
      "gui/init.ts",
      [
        'import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"',
        'import { authStatusLabel } from "../src/protocol/provider-ui-format"',
        'import { harnessUiDescriptor } from "../src/harness-ui-descriptors"',
        'import { bindingKeyFor } from "../src/opencode/runtime/state"',
        'import "../src/delegation/server"',
        'import "../src/acp"',
        'import "../src/protocol/canonical"',
        'import type { ModelRef } from "../src/core/model-ref"',
        'const guiDyn = () => import("../src/opencode/provider-adapter")',
        'const guiReq = require("../src/opencode/plugin")',
        'import ".."',
        'import "../gui/init"',
        'import "../../outside"',
        'import "@self/.."',
        'import "@self/../gui/init"',
        'import "@self/../src/acp"',
        'import "@self/sub/../../outside"',
        'import "@self/../../../outside"',
        'import "../legacy/old"',
        'const guiLegacyDyn = () => import("../legacy/old-dyn")',
        'import "@self/../legacy/old"',
        'const guiSelfLegacyDyn = () => import("@self/sub/../../legacy/old-dyn")',
        'import "./missing-local"',
        'import "@self/missing-alias"',
        'import "@self"',
        'import "@self/"',
        'import "@self/."',
        'import "@self//etc/passwd"',
        'import "/etc/passwd"',
        'import "file:///etc/passwd"',
        'import fs from "fs"',
        'import nodeFs from "node:fs"',
        'import { Effect } from "effect"',
        'import { z } from "zod"',
        'import "@opencode/plugin/effect"',
        'import "@opencode/plugin/tui"',
        'import "@agentclientprotocol/sdk"',
        'const dynPath = () => import("node:path")',
        'const dynEffect = () => import("effect/runtime")',
        'const dynZod = () => import("zod/v4"); const reqZod = require("zod/v4/core")',
        'const extDelegation = () => import("pkg/delegation/server")',
        'const guiImportPath = "../src/acp"; const guiRequirePath = "../src/acp"; const guiMetaPath = "../src/acp"',
        'const a = () => import(guiImportPath); const b = () => require(guiRequirePath); const c = () => import.meta.require(guiMetaPath)',
      ].join("\n"),
    )
    injectCode(
      badDir,
      "gui/leak.js",
      ['const fs = require("fs")', 'const acp = require("../src/acp")', 'const old = require("../legacy/old")'].join("\n"),
    )
    injectCode(badDir, "gui/widget.jsx", 'export const Widget = () => <box>{require("node:fs")}</box>')
    for (const file of [
      "src/protocol/canonical.ts",
      "src/opencode/provider-adapter.ts",
      "src/harnesses/registry.ts",
      "src/delegation/server.ts",
      "src/tui/providers-state.tsx",
    ]) {
      injectCode(badDir, file, 'import "../../gui/init"')
    }
    injectCode(badDir, "src/core/model-ref.ts", 'import type { ModelRef } from "../../gui/init"')
    injectCode(badDir, "index.ts", 'import "./gui/init"')

    const bad = scanTree(badDir)
    for (const [spec, target] of [
      ["../src/protocol/provider-rpc", "src/protocol/provider-rpc.ts"],
      ["../src/protocol/provider-ui-format", "src/protocol/provider-ui-format.ts"],
      ["../src/harness-ui-descriptors", "src/harness-ui-descriptors.ts"],
      ["../src/opencode/runtime/state", "src/opencode/runtime/state.ts"],
      ["../src/delegation/server", "src/delegation/server.ts"],
      ["../src/acp", "src/acp.ts"],
      ["../src/protocol/canonical", "src/protocol/canonical.ts"],
      ["../src/core/model-ref", "src/core/model-ref.ts"],
      ["../src/opencode/provider-adapter", "src/opencode/provider-adapter.ts"],
      ["../src/opencode/plugin", "src/opencode/plugin.ts"],
      ["..", "index.ts"],
      ["../gui/init", "gui/init.ts"],
      ["@self/..", "index.ts"],
      ["@self/../gui/init", "gui/init.ts"],
      ["@self/../src/acp", "src/acp.ts"],
    ] as const) {
      expect(bad).toContainEqual({ kind: "gui-isolation", file: "gui/init.ts", spec, target })
    }
    for (const spec of ["../../outside", "@self/sub/../../outside", "@self/../../../outside"] as const) {
      expect(bad).toContainEqual({ kind: "gui-isolation", file: "gui/init.ts", spec })
    }
    for (const [file, spec] of [
      ["src/protocol/canonical.ts", "../../gui/init"],
      ["src/core/model-ref.ts", "../../gui/init"],
      ["src/opencode/provider-adapter.ts", "../../gui/init"],
      ["src/harnesses/registry.ts", "../../gui/init"],
      ["src/delegation/server.ts", "../../gui/init"],
      ["src/tui/providers-state.tsx", "../../gui/init"],
      ["index.ts", "./gui/init"],
    ] as const) {
      expect(bad).toContainEqual({ kind: "gui-isolation", file, spec, target: "gui/init.ts" })
    }
    for (const spec of ["./missing-local", "@self/missing-alias"] as const) {
      expect(bad).toContainEqual({ kind: "unresolved", file: "gui/init.ts", spec })
    }
    for (const spec of [
      "@self",
      "@self/",
      "@self/.",
      "@self//etc/passwd",
      "/etc/passwd",
      "file:///etc/passwd",
      "fs",
      "node:fs",
      "effect",
      "zod",
      "@opencode/plugin/effect",
      "@opencode/plugin/tui",
      "@agentclientprotocol/sdk",
      "node:path",
      "effect/runtime",
      "zod/v4",
      "zod/v4/core",
      "pkg/delegation/server",
    ] as const) {
      expect(bad).toContainEqual({ kind: "gui-forbidden-import", file: "gui/init.ts", spec })
    }
    for (const [spec, target] of [
      ["../legacy/old", "legacy/old.ts"],
      ["../legacy/old-dyn", "legacy/old-dyn.ts"],
      ["@self/../legacy/old", "legacy/old.ts"],
      ["@self/sub/../../legacy/old-dyn", "legacy/old-dyn.ts"],
    ] as const) {
      expect(bad).toContainEqual({ kind: "legacy-reach", file: "gui/init.ts", spec, target })
    }
    for (const spec of ["guiImportPath", "guiRequirePath", "guiMetaPath"] as const) {
      expect(bad).toContainEqual({ kind: "dynamic-specifier", file: "gui/init.ts", spec })
    }
    expect(bad).toContainEqual({ kind: "gui-forbidden-import", file: "gui/leak.js", spec: "fs" })
    expect(bad).toContainEqual({ kind: "gui-isolation", file: "gui/leak.js", spec: "../src/acp", target: "src/acp.ts" })
    expect(bad).toContainEqual({ kind: "legacy-reach", file: "gui/leak.js", spec: "../legacy/old", target: "legacy/old.ts" })
    expect(bad).toContainEqual({ kind: "gui-forbidden-import", file: "gui/widget.jsx", spec: "node:fs" })
    expect(bad).toContainEqual({ kind: "unowned", file: "src/gui/leak.ts" })

    const legacyViolations = scanLegacyReaches(badDir)
    expect(legacyViolations).toContainEqual({
      kind: "legacy-reach",
      file: "gui/init.ts",
      spec: "@self/../legacy/old",
      target: "legacy/old.ts",
    })
    expect(legacyViolations).toContainEqual({
      kind: "legacy-reach",
      file: "gui/init.ts",
      spec: "@self/sub/../../legacy/old-dyn",
      target: "legacy/old-dyn.ts",
    })
    expect(legacyViolations).toContainEqual({
      kind: "legacy-reach",
      file: "gui/leak.js",
      spec: "../legacy/old",
      target: "legacy/old.ts",
    })
  }, 30_000)

  test("feature-boundary-relative-and-extensions: bare '.'/'..' directory indexes and all shipped JS/TS extensions are unified across scans", () => {
    const dotDir = copiedTree()
    touch(dotDir, "legacy/index.ts")
    injectCode(dotDir, "src/acp.ts", 'import ".."')
    injectCode(dotDir, "src/delegation/server.ts", 'import "."')
    injectCode(dotDir, "index.ts", 'import "."')
    injectCode(dotDir, "src/delegation/sub/leaf.ts", 'import ".."')
    injectCode(dotDir, "src/wire-dialect.ts", 'import "../legacy"')
    injectCode(dotDir, "test/legacy-dir.test.ts", 'import "../legacy/"')

    const dotTree = scanTree(dotDir)
    expect(dotTree).toContainEqual({
      kind: "reaches-composition",
      file: "src/acp.ts",
      spec: "..",
      target: "index.ts",
    })
    expect(dotTree).toContainEqual({
      kind: "legacy-reach",
      file: "src/wire-dialect.ts",
      spec: "../legacy",
      target: "legacy/index.ts",
    })
    const dotLegacy = scanLegacyReaches(dotDir)
    expect(dotLegacy).toContainEqual({
      kind: "legacy-reach",
      file: "src/wire-dialect.ts",
      spec: "../legacy",
      target: "legacy/index.ts",
    })
    expect(dotLegacy).toContainEqual({
      kind: "legacy-reach",
      file: "test/legacy-dir.test.ts",
      spec: "../legacy/",
      target: "legacy/index.ts",
    })
    const dotEdges = executableLocalEdges(dotDir, productionFiles(dotDir))
    expect(dotEdges).toContainEqual({ from: "src/delegation/sub/leaf.ts", to: "src/delegation/index.ts" })
    const dotCycles = scanRuntimeCycles(dotDir, productionFiles(dotDir)).violations
    expect(dotCycles).toContainEqual({ kind: "new-cyclic-edge", edge: "index.ts -> index.ts" })
    expect(dotCycles).toContainEqual({
      kind: "new-cyclic-edge",
      edge: "src/delegation/index.ts -> src/delegation/server.ts",
    })
    expect(dotCycles).toContainEqual({
      kind: "new-cyclic-edge",
      edge: "src/delegation/server.ts -> src/delegation/index.ts",
    })

    const extDir = copiedTree()
    injectCode(extDir, "src/opencode/runtime/ext-a.mts", 'import "./ext-b.cts"')
    injectCode(extDir, "src/opencode/runtime/ext-b.cts", 'const c = require("./ext-c.cjs"); export { c }')
    injectCode(extDir, "src/opencode/runtime/ext-c.cjs", 'const d = require("./ext-d"); module.exports = { d }')
    injectCode(extDir, "src/opencode/runtime/ext-d.js", 'import "./ext-e"')
    injectCode(extDir, "src/opencode/runtime/ext-e.jsx", 'import "./ext-dir"\nexport const view = () => <box />')
    injectCode(extDir, "src/opencode/runtime/ext-dir/index.mjs", 'import "../ext-a.mts"')
    injectCode(extDir, "src/core/ambient.d.ts", "export type AmbientTs = string")
    injectCode(extDir, "src/core/ambient.d.mts", "export type AmbientMts = string")
    injectCode(extDir, "src/core/ambient.d.cts", "export type AmbientCts = string")
    expect(scanTree(extDir)).toEqual([])
    expect(scanRuntimeCycles(extDir, productionFiles(extDir)).violations).toEqual([
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/ext-a.mts -> src/opencode/runtime/ext-b.cts" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/ext-b.cts -> src/opencode/runtime/ext-c.cjs" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/ext-c.cjs -> src/opencode/runtime/ext-d.js" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/ext-d.js -> src/opencode/runtime/ext-e.jsx" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/ext-dir/index.mjs -> src/opencode/runtime/ext-a.mts" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/ext-e.jsx -> src/opencode/runtime/ext-dir/index.mjs" },
    ])

    const strayDir = copiedTree()
    for (const stray of ["src/stray.js", "src/stray.jsx", "src/stray.mts", "src/stray.cjs", "src/stray.cts"] as const) {
      injectCode(strayDir, stray, "export const stray = 1")
    }
    const strayViolations = scanTree(strayDir)
    for (const stray of ["src/stray.js", "src/stray.jsx", "src/stray.mts", "src/stray.cjs", "src/stray.cts"] as const) {
      expect(strayViolations).toContainEqual({ kind: "unowned", file: stray })
    }

    const normalFiles = productionFiles(root)
    expect(normalFiles).toContain("bin/hmoc-steward-acp.mjs")
    expect(productionFiles(`${root}/`)).toEqual(normalFiles)
    expect(productionFiles(`${root}//`)).toEqual(normalFiles)
  }, 30_000)

  test("feature-boundary-runtime-cycles: executable local edges add no cycles and residual debt matches the exact frozen identity baseline within 11 modules", () => {
    expect(identityPin(RUNTIME_RESIDUAL_CYCLIC_EDGES), "residual runtime cyclic-edge baseline identity").toEqual(
      FROZEN_RUNTIME_RESIDUAL_CYCLIC_EDGES_PIN,
    )
    const scan = scanRuntimeCycles(root, productionFiles(root))
    expect(scan.violations).toEqual([])
    expect(scan.cyclicEdgeKeys).toEqual([...RUNTIME_RESIDUAL_CYCLIC_EDGES].sort())
    expect(identityPin(scan.cyclicEdgeKeys), "live runtime cyclic edges match frozen baseline identity").toEqual(
      FROZEN_RUNTIME_RESIDUAL_CYCLIC_EDGES_PIN,
    )
    expect(scan.residualModules.length).toBeLessThanOrEqual(MAX_RESIDUAL_CYCLIC_MODULES)
    expect(scan.componentSizes.every((size) => size <= MAX_RESIDUAL_CYCLIC_MODULES)).toBe(true)
    expect(scan.cyclicEdgeKeys.length).toBeLessThanOrEqual(30)
    expect(scan.cyclicEdgeKeys).not.toContain("src/opencode/runtime/admission-abort.ts -> src/opencode/runtime/lifecycle.ts")
    for (const rel of scan.residualModules) expect(existsSync(join(root, rel))).toBe(true)

    // Plan 16 Gate #5: ACP-V2-71's four new runtime helpers must stay completely
    // outside the 11-module SCC with zero executable imports into any SCC member.
    const sccSet = new Set(scan.residualModules)
    const acp71Helpers = [
      "src/opencode/runtime/cancel-deadline.ts",
      "src/opencode/runtime/binding-write-queue.ts",
      "src/opencode/runtime/admission-authority.ts",
      "src/opencode/runtime/turn-finalizer.ts",
    ] as const
    const liveEdges = executableLocalEdges(root, productionFiles(root))
    for (const helper of acp71Helpers) {
      expect(existsSync(join(root, helper)), `expected ${helper}`).toBe(true)
      expect(sccSet.has(helper), `${helper} must stay outside the residual SCC`).toBe(false)
      const sccDeps = liveEdges.filter((edge) => edge.from === helper && sccSet.has(edge.to))
      expect(sccDeps, `${helper} must have zero executable imports from SCC modules`).toEqual([])
    }

    const syntheticPin = identityPin(["a -> b", "b -> a"])
    const addedPin = identityPin(["a -> b", "b -> a", "c -> c"])
    const swappedPin = identityPin(["a -> b", "b -> c"])
    const narrowedPin = identityPin(["a -> b"])
    expect(addedPin).not.toEqual(syntheticPin)
    expect(swappedPin.count).toBe(syntheticPin.count)
    expect(swappedPin).not.toEqual(syntheticPin)
    expect(narrowedPin.count).toBeLessThan(syntheticPin.count)
    expect(narrowedPin).not.toEqual(syntheticPin)
  }, 30_000)

  test("feature-boundary-runtime-cycle-controls: self-loops, import.meta.require, GUI @self/ cycles, and intra-component cycles fail while type-only forms are excluded", () => {
    const selfDir = copiedTree()
    injectCode(selfDir, "src/opencode/runtime/lifecycle.ts", 'import "./lifecycle"')
    expect(scanRuntimeCycles(selfDir, productionFiles(selfDir)).violations).toContainEqual({
      kind: "new-cyclic-edge",
      edge: "src/opencode/runtime/lifecycle.ts -> src/opencode/runtime/lifecycle.ts",
    })

    const metaSelfDir = copiedTree()
    injectCode(metaSelfDir, "src/opencode/runtime/lifecycle.ts", 'const selfRef = import.meta.require("./lifecycle")\nvoid selfRef')
    injectCode(metaSelfDir, "src/opencode/runtime/turn-sinks.ts", 'const selfBracket = import.meta["require"]("./turn-sinks")\nvoid selfBracket')
    const metaSelfViolations = scanRuntimeCycles(metaSelfDir, productionFiles(metaSelfDir)).violations
    expect(metaSelfViolations).toContainEqual({
      kind: "new-cyclic-edge",
      edge: "src/opencode/runtime/lifecycle.ts -> src/opencode/runtime/lifecycle.ts",
    })
    expect(metaSelfViolations).toContainEqual({
      kind: "new-cyclic-edge",
      edge: "src/opencode/runtime/turn-sinks.ts -> src/opencode/runtime/turn-sinks.ts",
    })

    const metaComputedDir = copiedTree()
    injectCode(metaComputedDir, "src/acp-types.ts", 'const metaPath = "./delegation/server"; import.meta.require(metaPath)')
    injectCode(metaComputedDir, "src/acp-types.ts", 'const bracketPath = "./delegation/server"; import.meta["require"](bracketPath)')
    injectCode(metaComputedDir, "src/acp-types.ts", 'import.meta.require("./delegation/server")')
    const metaTree = scanTree(metaComputedDir)
    expect(metaTree).toContainEqual({
      kind: "dynamic-specifier",
      file: "src/acp-types.ts",
      spec: "metaPath",
    })
    expect(metaTree).toContainEqual({
      kind: "dynamic-specifier",
      file: "src/acp-types.ts",
      spec: "bracketPath",
    })
    expect(metaTree).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/acp-types.ts",
      spec: "./delegation/server",
      target: "src/delegation/server.ts",
    })

    const insideDir = copiedTree()
    injectCode(insideDir, "src/opencode/runtime/permission-outcomes.ts", 'import "./lifecycle"')
    expect(scanRuntimeCycles(insideDir, productionFiles(insideDir)).violations).toContainEqual({
      kind: "new-cyclic-edge",
      edge: "src/opencode/runtime/permission-outcomes.ts -> src/opencode/runtime/lifecycle.ts",
    })

    const removedEdgeDir = copiedTree()
    injectCode(removedEdgeDir, "src/opencode/runtime/admission-abort.ts", 'import { steerSettleDeadlineMs as readdedDeadline } from "./lifecycle"\nvoid readdedDeadline')
    expect(scanRuntimeCycles(removedEdgeDir, productionFiles(removedEdgeDir)).violations).toContainEqual({
      kind: "new-cyclic-edge",
      edge: "src/opencode/runtime/admission-abort.ts -> src/opencode/runtime/lifecycle.ts",
    })

    const formsDir = copiedTree()
    injectCode(formsDir, "src/opencode/runtime/edge-side-a.ts", 'export const sideValue = 1\nimport "./edge-side-b"')
    injectCode(formsDir, "src/opencode/runtime/edge-side-b.ts", 'export * from "./edge-side-a"')
    injectCode(formsDir, "src/opencode/runtime/edge-require-a.ts", 'export const reqValue = 1\nconst loaded = require("./edge-require-b")\nexport { loaded }')
    injectCode(formsDir, "src/opencode/runtime/edge-require-b.ts", 'export const load = () => import("./edge-require-a")')
    injectCode(formsDir, "src/opencode/runtime/edge-meta-a.ts", 'const metaB = import.meta.require("./edge-meta-b")\nexport { metaB }')
    injectCode(formsDir, "src/opencode/runtime/edge-meta-b.ts", 'export const metaA = () => import.meta.require("./edge-meta-a")')
    expect(scanTree(formsDir)).toEqual([])
    expect(scanRuntimeCycles(formsDir, productionFiles(formsDir)).violations).toEqual([
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/edge-meta-a.ts -> src/opencode/runtime/edge-meta-b.ts" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/edge-meta-b.ts -> src/opencode/runtime/edge-meta-a.ts" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/edge-require-a.ts -> src/opencode/runtime/edge-require-b.ts" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/edge-require-b.ts -> src/opencode/runtime/edge-require-a.ts" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/edge-side-a.ts -> src/opencode/runtime/edge-side-b.ts" },
      { kind: "new-cyclic-edge", edge: "src/opencode/runtime/edge-side-b.ts -> src/opencode/runtime/edge-side-a.ts" },
    ])

    const guiCycleDir = copiedTree()
    injectCode(guiCycleDir, "gui/cycle-a.ts", 'const b = require("@self/cycle-b")\nmodule.exports = { b }')
    injectCode(guiCycleDir, "gui/cycle-b.ts", 'const a = require("@self/cycle-a")\nmodule.exports = { a }')
    injectCode(guiCycleDir, "gui/self-loop.ts", 'import "@self/self-loop"')
    injectCode(guiCycleDir, "gui/helper.js", 'const sub = require("./sub")\nmodule.exports = { sub }')
    injectCode(guiCycleDir, "gui/sub/index.js", 'const helper = require("@self/helper.js")\nmodule.exports = { helper }')
    expect(scanTree(guiCycleDir)).toEqual([])
    expect(scanRuntimeCycles(guiCycleDir, productionFiles(guiCycleDir)).violations).toEqual([
      { kind: "new-cyclic-edge", edge: "gui/cycle-a.ts -> gui/cycle-b.ts" },
      { kind: "new-cyclic-edge", edge: "gui/cycle-b.ts -> gui/cycle-a.ts" },
      { kind: "new-cyclic-edge", edge: "gui/helper.js -> gui/sub/index.js" },
      { kind: "new-cyclic-edge", edge: "gui/self-loop.ts -> gui/self-loop.ts" },
      { kind: "new-cyclic-edge", edge: "gui/sub/index.js -> gui/helper.js" },
    ])

    const typeDir = copiedTree()
    const typeLeaves = [
      ["explicit", 'import type { PlantedHub } from "./type-hub"\nexport type Ref = PlantedHub'],
      ["inline", 'import { type PlantedHub } from "./type-hub"\nexport type Ref = PlantedHub'],
      ["export-type", 'export type { PlantedHub } from "./type-hub"'],
      ["export-inline", 'export { type PlantedHub } from "./type-hub"'],
      ["import-type", 'export type Ref = import("./type-hub").PlantedHub'],
    ] as const
    injectCode(
      typeDir,
      "src/opencode/runtime/type-hub.ts",
      [
        "export type PlantedHub = string",
        ...typeLeaves.map(([name]) => `export const load_${name.replace("-", "_")} = () => import("./type-leaf-${name}")`),
      ].join("\n"),
    )
    for (const [name, source] of typeLeaves) injectCode(typeDir, `src/opencode/runtime/type-leaf-${name}.ts`, source)
    expect(scanTree(typeDir)).toEqual([])
    expect(scanRuntimeCycles(typeDir, productionFiles(typeDir)).violations).toEqual([])
    const typeEdges = executableLocalEdges(typeDir, productionFiles(typeDir))
    expect(typeEdges.filter((edge) => edge.from.startsWith("src/opencode/runtime/type-leaf-"))).toEqual([])
    expect(
      typeEdges
        .filter((edge) => edge.from === "src/opencode/runtime/type-hub.ts")
        .map((edge) => edge.to)
        .sort(),
    ).toEqual([...typeLeaves].map(([name]) => `src/opencode/runtime/type-leaf-${name}.ts`).sort())

    expect(diffCyclicEdgeKeys(["a -> b", "b -> a", "c -> c"], ["a -> b", "a -> c"])).toEqual([
      { kind: "new-cyclic-edge", edge: "b -> a" },
      { kind: "new-cyclic-edge", edge: "c -> c" },
      { kind: "stale-residual-edge", edge: "a -> c" },
    ])

    expect(
      cyclicEdgeViolations(
        ["a", "b", "c"],
        [
          { from: "a", to: "b" },
          { from: "b", to: "a" },
          { from: "c", to: "c" },
        ],
        ["a -> b", "a -> c"],
      ),
    ).toEqual([
      { kind: "new-cyclic-edge", edge: "b -> a" },
      { kind: "new-cyclic-edge", edge: "c -> c" },
      { kind: "stale-residual-edge", edge: "a -> c" },
    ])

    expect(
      inspectCyclicGraph(
        ["a_b", "a-b", "B"],
        [
          { from: "a_b", to: "a_b" },
          { from: "a-b", to: "a-b" },
          { from: "B", to: "B" },
        ],
      ),
    ).toEqual({
      components: [["B"], ["a-b"], ["a_b"]],
      cyclicEdges: [
        { from: "B", to: "B" },
        { from: "a-b", to: "a-b" },
        { from: "a_b", to: "a_b" },
      ],
    })
  }, 30_000)
}
