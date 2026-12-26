// DSH-04 (REQ-DS-16/17): real production import/ownership gate.
// Public TypeScript AST extraction preserves type-only edges and nested expressions.
import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { identityPin } from "./support/identity-pin"
import {
  edgesOf,
  inspectGuiSpecifier,
  isRelativeSpecifier,
  normalizeRelativeBase,
  resolveSpecifier,
  walkCodeFiles,
} from "./support/import-graph"
import { registerImportGraphTests } from "./support/import-graph-controls"

const ROOT = join(import.meta.dirname, "..")

const ROOT_ENTRIES = ["index.ts", "tui.tsx", "native-delegate-provider.mjs"] as const
const COMPOSITION = new Set<string>([
  ...ROOT_ENTRIES,
  "bin/hmoc-steward-acp.mjs",
])
const FOUNDATION = new Set([
  "acp-frames",
  "acp-initialize",
  "acp-legacy-writes",
  "acp-model-selection",
  "acp-requests",
  "acp-session-catalog",
  "acp-session-core",
  "acp-session-projection",
  "acp-session-writes",
  "acp-types",
  "continuation-provenance",
  "cross-os-archive",
  "cross-os-extract-seal",
  "cross-os-platform",
  "cross-os-process",
  "harness-descriptors",
  "harness-profile-types",
  "harness-ui-descriptors",
  "host-detect-fold",
  "host-wildcard-match",
  "installer-config-scope",
  "installer-configure",
  "launch-command-match",
  "launch-resolution",
  "managed-antigravity-launch",
  "model-capabilities",
  "operator-instructions",
  "package-version",
  "engine-port",
  "foreign-reachability",
  "host-compatibility",
  "process-ownership",
  "resume-policy",
  "wire-dialect-core",
  "wire-dialect-mcp",
  "wire-dialect-output",
  "wire-dialect-subagent",
  "workspace-exclusion",
])
const HARNESS_ROOT_COMPAT = new Set([
  "acp",
  "engine-launch",
  "project-options",
  "harness-antigravity",
  "harness-profile",
  "wire-dialect",
  "wire-dialect-registry",
])
const CORE = new Set([
  "src/core/acp-registry-manifest.ts",
  "src/core/artifact-upgrade.ts",
  "src/core/binding-document.ts",
  "src/core/catalog-context.ts",
  "src/core/catalog-evidence.ts",
  "src/core/catalog-metadata.ts",
  "src/core/catalog-scope.ts",
  "src/core/catalog-types.ts",
  "src/core/conflict-diagnostics.mjs",
  "src/core/config-precedence.ts",
  "src/core/detached-subagent-watcher.ts",
  "src/core/discovery.ts",
  "src/core/discovery-coordinator.ts",
  "src/core/discovery-helpers.ts",
  "src/core/discovery-probe.ts",
  "src/core/granular-deny-store.ts",
  "src/core/harness-bundle.ts",
  "src/core/harness-contract.ts",
  "src/core/harness-permission-config.ts",
  "src/core/harness-session.ts",
  "src/core/index.ts",
  "src/core/interrupt-sequencer.ts",
  "src/core/legacy-disable.ts",
  "src/core/mode-policy.ts",
  "src/core/model-ref.ts",
  "src/core/native-binding.ts",
  "src/core/permission-action.ts",
  "src/core/permission-anchors.ts",
  "src/core/permission-coverage.ts",
  "src/core/permission-mcp.ts",
  "src/core/permission-narrowing.ts",
  "src/core/permission-patch.ts",
  "src/core/permission-policy.ts",
  "src/core/plugin-id-migration.ts",
  "src/core/qualification-receipt.ts",
  "src/core/scoped-lock.ts",
  "src/core/session-bridge.ts",
  "src/core/tool-bridge.ts",
  "src/core/trajectory-transition-planner.ts",
  "src/core/turn-authority.ts",
])

// All src/core leaves have graduated off v1 wire imports (Phase 0B / Candidate 3).
// Zero exceptions remain; any new v1-wire import in src/core fails closed.
const GRANDFATHER_LEAVES = new Set<string>([])

// Frozen identity pin of the grandfathered core v1-wire exceptions so edits
// to GRANDFATHER_LEAVES cannot mask additions, equal-count substitutions, or
// removals without explicitly narrowing this pin too.
const FROZEN_CORE_V1_WIRE_EXCEPTIONS_PIN = {
  count: 0,
  sha256: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
} as const

const PHASE2_V1_WIRE_TARGETS = new Set([
  "src/acp.ts",
  "src/acp-requests.ts",
  "src/acp-types.ts",
  "src/acp-frames.ts",
  "src/acp-session-core.ts",
  "src/acp-session-catalog.ts",
  "src/acp-session-writes.ts",
  "src/acp-session-projection.ts",
  "src/acp-model-selection.ts",
  "src/wire-dialect.ts",
  "src/wire-dialect-core.ts",
  "src/wire-dialect-output.ts",
  "src/wire-dialect-registry.ts",
])

const PUBLIC_ENTRIES = {
  delegation: "src/delegation/index.ts",
  opencode: "src/opencode/plugin.ts",
} as const

type Owner = "composition" | "foundation" | "delegation" | "opencode" | "harnesses" | "tui" | "gui"
type Classification = Owner | "unowned"

const ownerOf = (rel: string): Classification => {
  if (COMPOSITION.has(rel)) return "composition"
  if (rel.startsWith("gui/")) return "gui"
  if (rel.startsWith("src/delegation/")) return "delegation"
  if (rel.startsWith("src/opencode/")) return "opencode"
  if (rel.startsWith("src/harnesses/")) return "harnesses"
  if (rel.startsWith("src/tui/")) return "tui"
  if (rel.startsWith("src/protocol/")) return "foundation"
  if (CORE.has(rel)) return "foundation"
  if (rel.startsWith("src/")) {
    const leaf = rel.slice("src/".length)
    const stem = leaf.replace(/\.(?:tsx?|jsx?|m[jt]s|c[jt]s)$/, "")
    if (!leaf.includes("/") && FOUNDATION.has(stem)) return "foundation"
    if (!leaf.includes("/") && HARNESS_ROOT_COMPAT.has(stem)) return "harnesses"
  }
  return "unowned"
}

const verticalFolderOf = (rel: string): string | undefined => {
  const match = /^src\/harnesses\/([^/]+)\//.exec(rel)
  return match?.[1]
}

const legacyReachOf = (root: string, importerRel: string, spec: string): BoundaryViolation | undefined => {
  if (importerRel.startsWith("gui/")) {
    const inspected = inspectGuiSpecifier(root, importerRel, spec)
    if (inspected.kind !== "legacy") return undefined
    return {
      kind: "legacy-reach",
      file: importerRel,
      spec,
      ...(inspected.target === undefined ? {} : { target: inspected.target }),
    }
  }
  if (!isRelativeSpecifier(spec)) return undefined
  const normalizedSpec = normalizeRelativeBase(importerRel, spec)
  const target = resolveSpecifier(root, importerRel, spec)
  if (normalizedSpec !== "legacy" && !normalizedSpec.startsWith("legacy/") && !target?.startsWith("legacy/")) return undefined
  return {
    kind: "legacy-reach",
    file: importerRel,
    spec,
    ...(target === undefined ? {} : { target }),
  }
}

export interface BoundaryViolation {
  readonly kind:
  | "unowned"
  | "missing-public-entry"
  | "unresolved"
  | "dynamic-specifier"
  | "external-reach"
  | "legacy-reach"
  | "foundation-to-feature"
  | "vertical-layer-breach"
  | "reaches-composition"
  | "deep-bypass"
  | "phase2-v1-wire"
  | "gui-isolation"
  | "gui-forbidden-import"
  | "harness-sibling-reach"
  | "bundles-forbidden-import"
  | "v1-session-value-reach"
  | "compat-vertical-bypass"
  readonly file: string
  readonly spec?: string
  readonly target?: string
}

const PRODUCTION_SUBDIRS = ["bin", "src", "gui"] as const

const productionFiles = (root: string): string[] => {
  const files: string[] = []
  for (const file of ROOT_ENTRIES) {
    if (existsSync(join(root, file))) files.push(file)
  }
  for (const sub of PRODUCTION_SUBDIRS) {
    const subRoot = join(root, sub)
    if (existsSync(subRoot)) walkCodeFiles(root, subRoot, files)
  }
  return files
}

const scanTree = (root: string): BoundaryViolation[] => {
  const files = productionFiles(root)

  const owners = new Map<string, Classification>()
  const violations: BoundaryViolation[] = []
  for (const rel of files) {
    const owner = ownerOf(rel)
    owners.set(rel, owner)
    if (owner === "unowned") violations.push({ kind: "unowned", file: rel })
  }
  for (const entry of Object.values(PUBLIC_ENTRIES)) {
    if (!owners.has(entry)) violations.push({ kind: "missing-public-entry", file: entry })
  }

  for (const rel of files) {
    const importer = owners.get(rel)!
    if (importer === "unowned") continue
    for (const edge of edgesOf(join(root, rel), rel)) {
      if (edge.kind === "dynamic") {
        violations.push({ kind: "dynamic-specifier", file: rel, spec: edge.expression })
        continue
      }
      const { spec } = edge
      if (importer === "gui") {
        const inspected = inspectGuiSpecifier(root, rel, spec)
        switch (inspected.kind) {
          case "host-allowlisted":
            break
          case "local":
            if (owners.get(inspected.target) !== "gui") {
              violations.push({ kind: "gui-isolation", file: rel, spec, target: inspected.target })
            }
            break
          case "legacy":
            violations.push({
              kind: "legacy-reach",
              file: rel,
              spec,
              ...(inspected.target === undefined ? {} : { target: inspected.target }),
            })
            break
          case "escape":
            violations.push({
              kind: "gui-isolation",
              file: rel,
              spec,
              ...(inspected.target === undefined ? {} : { target: inspected.target }),
            })
            break
          case "unresolved":
            violations.push({ kind: "unresolved", file: rel, spec })
            break
          case "forbidden-external":
            violations.push({ kind: "gui-forbidden-import", file: rel, spec })
            break
        }
        continue
      }
      if (!isRelativeSpecifier(spec)) continue
      if (rel === "src/package-version.ts" && spec === "../package.json" && existsSync(join(root, "package.json"))) continue
      const target = resolveSpecifier(root, rel, spec)
      const legacyReach = legacyReachOf(root, rel, spec)
      if (legacyReach !== undefined) {
        violations.push(legacyReach)
        continue
      }
      if (target === undefined) {
        violations.push({ kind: "unresolved", file: rel, spec })
        continue
      }
      const owner = owners.get(target)
      if (owner === undefined) {
        violations.push({ kind: "external-reach", file: rel, spec, target })
        continue
      }
      if (owner === "gui") {
        violations.push({ kind: "gui-isolation", file: rel, spec, target })
        continue
      }
      if (rel === "src/harnesses/bundles.ts") {
        if (verticalFolderOf(target) !== undefined || target === "src/acp.ts" || target === "src/engine-launch.ts" || target === "src/harnesses/v1-session.ts") {
          violations.push({ kind: "bundles-forbidden-import", file: rel, spec, target })
          continue
        }
      }
      if (rel === "src/harnesses/v1-session.ts" && !edge.typeOnly && (target === "src/acp.ts" || target === "src/engine-launch.ts")) {
        violations.push({ kind: "v1-session-value-reach", file: rel, spec, target })
        continue
      }
      const importerVertical = verticalFolderOf(rel)
      const targetVertical = verticalFolderOf(target)
      if (importerVertical !== undefined && targetVertical !== undefined && importerVertical !== targetVertical) {
        violations.push({ kind: "harness-sibling-reach", file: rel, spec, target })
        continue
      }
      if (importer === "harnesses" && importerVertical === undefined && rel !== "src/harnesses/registry.ts" && targetVertical !== undefined) {
        violations.push({ kind: "compat-vertical-bypass", file: rel, spec, target })
        continue
      }
      if (owner === "unowned" || owner === importer) continue
      const verticalOwner = owner === "delegation" || owner === "opencode" || owner === "harnesses"
      const surfaceOwner = owner === "tui"
      const publicEntry = owner === "delegation" ? PUBLIC_ENTRIES.delegation : owner === "opencode" ? PUBLIC_ENTRIES.opencode : undefined
      const kind: BoundaryViolation["kind"] | undefined =
        importer === "foundation" && (verticalOwner || surfaceOwner)
          ? "foundation-to-feature"
          : owner === "composition"
            ? "reaches-composition"
            : (importer === "harnesses" && (owner === "opencode" || owner === "delegation" || surfaceOwner)) ||
                (importer === "opencode" && (owner === "delegation" || surfaceOwner)) ||
                (importer === "delegation" && surfaceOwner) ||
                (importer === "tui" && (verticalOwner || (surfaceOwner && owner !== importer)))
              ? "vertical-layer-breach"
              : importer === "composition" && verticalOwner && (publicEntry === undefined || target !== publicEntry)
                ? "deep-bypass"
                : importer === "composition" && owner === "tui" && rel !== "tui.tsx"
                  ? "deep-bypass"
                  : importer === "delegation" && target.startsWith("src/opencode/runtime/")
                    ? "deep-bypass"
                    : undefined
      if (kind !== undefined) violations.push({ kind, file: rel, spec, target })
    }
  }
  return violations
}

const scanLegacyReaches = (root: string): BoundaryViolation[] => {
  const files: string[] = []
  for (const file of ROOT_ENTRIES) {
    if (existsSync(join(root, file))) files.push(file)
  }
  for (const sub of ["bin", "src", "gui", "test"]) {
    const subRoot = join(root, sub)
    if (existsSync(subRoot)) walkCodeFiles(root, subRoot, files)
  }
  const violations: BoundaryViolation[] = []
  for (const rel of files) {
    for (const edge of edgesOf(join(root, rel), rel)) {
      if (edge.kind !== "literal") continue
      const reach = legacyReachOf(root, rel, edge.spec)
      if (reach !== undefined) violations.push(reach)
    }
  }
  return violations
}

const scanPhase2V1WireReaches = (root: string): BoundaryViolation[] => {
  const files: string[] = []
  const protocolRoot = join(root, "src/protocol")
  if (existsSync(protocolRoot)) walkCodeFiles(root, protocolRoot, files)
  if (existsSync(join(root, "src/core/harness-contract.ts"))) files.push("src/core/harness-contract.ts")
  const violations: BoundaryViolation[] = []
  for (const rel of files) {
    for (const edge of edgesOf(join(root, rel), rel)) {
      if (edge.kind !== "literal" || !isRelativeSpecifier(edge.spec)) continue
      const target = resolveSpecifier(root, rel, edge.spec)
      if (target !== undefined && PHASE2_V1_WIRE_TARGETS.has(target)) {
        violations.push({ kind: "phase2-v1-wire", file: rel, spec: edge.spec, target })
      }
    }
  }
  return violations
}

const coreV1WireReaches = (root: string): string[] => {
  const coreRoot = join(root, "src", "core")
  if (!existsSync(coreRoot)) return []
  const files: string[] = []
  walkCodeFiles(root, coreRoot, files)
  return files
    .filter((rel) =>
      edgesOf(join(root, rel), rel).some((edge) => {
        if (edge.kind !== "literal" || !isRelativeSpecifier(edge.spec)) return false
        const target = resolveSpecifier(root, rel, edge.spec)
        return target !== undefined && PHASE2_V1_WIRE_TARGETS.has(target)
      }),
    )
    .sort()
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const copiedTree = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "fb-tree-"))
  dirs.push(dir)
  for (const sub of ["bin", "src", "gui"]) cpSync(join(ROOT, sub), join(dir, sub), { recursive: true })
  for (const file of ROOT_ENTRIES) cpSync(join(ROOT, file), join(dir, file))
  cpSync(join(ROOT, "package.json"), join(dir, "package.json"))
  return dir
}

const inject = (root: string, file: string, spec: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  appendFileSync(join(root, file), `\nimport "${spec}"\n`)
}

const injectCode = (root: string, file: string, snippet: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  appendFileSync(join(root, file), `\n${snippet}\n`)
}

// Reserved for detector controls that plant a module the real tree no
// longer carries (the retired hosted subtree). The real-tree positive
// test never calls this.
const touch = (root: string, file: string): void => {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  if (!existsSync(path)) writeFileSync(path, "\n")
}

describe("feature-boundaries — REQ-DS-17 real-tree import/ownership gate", () => {
  test("feature-boundary-positive: the real production tree classifies every file and carries zero forbidden edges", () => {
    const violations = scanTree(ROOT)
    expect(violations).toEqual([])
  })

  test("feature-boundary-phase2-v1-wire: protocol and HarnessHost never reach v1 wire modules", () => {
    expect(scanPhase2V1WireReaches(ROOT)).toEqual([])

    const dir = copiedTree()
    inject(dir, "src/protocol/canonical.ts", "../wire-dialect")
    inject(dir, "src/protocol/canonical.ts", "../acp-session-core")
    inject(dir, "src/protocol/v1-translator.ts", "../wire-dialect-core")
    inject(dir, "src/core/harness-contract.ts", "../acp")
    inject(dir, "src/core/harness-contract.ts", "../acp-types")
    expect(scanPhase2V1WireReaches(dir)).toContainEqual({
      kind: "phase2-v1-wire",
      file: "src/protocol/canonical.ts",
      spec: "../wire-dialect",
      target: "src/wire-dialect.ts",
    })
    expect(scanPhase2V1WireReaches(dir)).toContainEqual({
      kind: "phase2-v1-wire",
      file: "src/protocol/canonical.ts",
      spec: "../acp-session-core",
      target: "src/acp-session-core.ts",
    })
    expect(scanPhase2V1WireReaches(dir)).toContainEqual({
      kind: "phase2-v1-wire",
      file: "src/protocol/v1-translator.ts",
      spec: "../wire-dialect-core",
      target: "src/wire-dialect-core.ts",
    })
    expect(scanPhase2V1WireReaches(dir)).toContainEqual({
      kind: "phase2-v1-wire",
      file: "src/core/harness-contract.ts",
      spec: "../acp",
      target: "src/acp.ts",
    })
    expect(scanPhase2V1WireReaches(dir)).toContainEqual({
      kind: "phase2-v1-wire",
      file: "src/core/harness-contract.ts",
      spec: "../acp-types",
      target: "src/acp-types.ts",
    })
  })

  test("feature-boundary-core-grandfather: the actual src/core v1-wire reach set matches the frozen pinned exceptions", () => {
    expect(identityPin(GRANDFATHER_LEAVES), "grandfathered core v1-wire baseline identity").toEqual(
      FROZEN_CORE_V1_WIRE_EXCEPTIONS_PIN,
    )
    const liveReaches = coreV1WireReaches(ROOT)
    expect(liveReaches).toEqual([...GRANDFATHER_LEAVES].sort())
    for (const rel of GRANDFATHER_LEAVES) expect(existsSync(join(ROOT, rel))).toBe(true)

    const dir = copiedTree()
    inject(dir, "src/core/model-ref.ts", "../wire-dialect")
    inject(dir, "src/core/session-bridge.ts", "../acp-types")
    inject(dir, "src/core/planted-core.ts", "../acp-session-core")
    const plantedAdditions = [
      "src/core/model-ref.ts",
      "src/core/planted-core.ts",
      "src/core/session-bridge.ts",
    ]
    const addedReaches = coreV1WireReaches(dir)
    expect(addedReaches).toEqual([...new Set([...GRANDFATHER_LEAVES, ...plantedAdditions])].sort())
    expect(identityPin(addedReaches), "planted additions must not match the frozen pin").not.toEqual(
      FROZEN_CORE_V1_WIRE_EXCEPTIONS_PIN,
    )

    const syntheticBaselinePin = identityPin(["src/core/alpha.ts", "src/core/beta.ts"])
    const swapDir = mkdtempSync(join(tmpdir(), "fb-core-swap-"))
    dirs.push(swapDir)
    touch(swapDir, "src/wire-dialect.ts")
    inject(swapDir, "src/core/beta.ts", "../wire-dialect")
    inject(swapDir, "src/core/replacement.ts", "../wire-dialect")
    const swappedReaches = coreV1WireReaches(swapDir)
    expect(swappedReaches).toEqual(["src/core/beta.ts", "src/core/replacement.ts"])
    const swappedPin = identityPin(swappedReaches)
    expect(swappedPin.count, "equal-count substitution keeps the baseline count").toBe(syntheticBaselinePin.count)
    expect(swappedPin, "equal-count substitution must not match the frozen pin").not.toEqual(syntheticBaselinePin)

    const narrowedDir = mkdtempSync(join(tmpdir(), "fb-core-narrowed-"))
    dirs.push(narrowedDir)
    touch(narrowedDir, "src/wire-dialect.ts")
    inject(narrowedDir, "src/core/beta.ts", "../wire-dialect")
    const narrowedReaches = coreV1WireReaches(narrowedDir)
    expect(narrowedReaches).toEqual(["src/core/beta.ts"])
    const narrowedPin = identityPin(narrowedReaches)
    expect(narrowedPin.count, "removal narrows the count").toBeLessThan(syntheticBaselinePin.count)
    expect(narrowedPin, "removal must not match the un-narrowed frozen pin").not.toEqual(syntheticBaselinePin)
    expect(narrowedPin, "explicitly narrowed pin accepts the removal").toEqual({
      count: 1,
      sha256: "ddd15b80d830a19bb3fcd5f7d1e0210b659e3d9570e5dc435191590e5e4cd23c",
    })
  })

  test("feature-boundary-golden-path-owners: upward protocol/core/harness breaches fail while documented owner imports pass", () => {
    const badDir = copiedTree()
    inject(badDir, "src/protocol/canonical.ts", "../opencode/plugin")
    inject(badDir, "src/core/permission-policy.ts", "../opencode/foreign-permission")
    inject(badDir, "src/harnesses/registry.ts", "../delegation/server")
    const violations = scanTree(badDir)
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/protocol/canonical.ts",
      spec: "../opencode/plugin",
      target: "src/opencode/plugin.ts",
    })
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/core/permission-policy.ts",
      spec: "../opencode/foreign-permission",
      target: "src/opencode/foreign-permission.ts",
    })
    expect(violations).toContainEqual({
      kind: "vertical-layer-breach",
      file: "src/harnesses/registry.ts",
      spec: "../delegation/server",
      target: "src/delegation/server.ts",
    })

    const goodDir = copiedTree()
    inject(goodDir, "src/opencode/host-capabilities.ts", "../core/permission-policy")
    inject(goodDir, "src/delegation/native-registration.ts", "../process-ownership")
    expect(scanTree(goodDir)).toEqual([])
  })

  test("feature-boundary-rejects-revived-hosted: a revived src/hosted module is unowned — the production gate never silently accepts a second feature", () => {
    const dir = copiedTree()
    touch(dir, "src/hosted/lane.ts")
    touch(dir, "src/hosted/registration.tsx")
    const violations = scanTree(dir)
    expect(violations).toContainEqual({ kind: "unowned", file: "src/hosted/lane.ts" })
    expect(violations).toContainEqual({ kind: "unowned", file: "src/hosted/registration.tsx" })
  })

  test("feature-boundary-core-leaves-are-foundation: src/core is owned and still refused a delegation reach", () => {
    const dir = copiedTree()
    for (const file of ["src/core/catalog-evidence.ts", "src/core/discovery.ts", "src/core/native-binding.ts", "src/core/model-ref.ts"]) {
      inject(dir, file, "../delegation/server")
      const violations = scanTree(dir)
      expect(violations).toContainEqual({
        kind: "foundation-to-feature",
        file,
        spec: "../delegation/server",
        target: "src/delegation/server.ts",
      })
    }
  })

  test("feature-boundary-core-inventory: an unknown src/core leaf stays unowned", () => {
    const dir = copiedTree()
    writeFileSync(join(dir, "src/core/unowned.ts"), "export const unowned = true\n")
    expect(scanTree(dir)).toContainEqual({ kind: "unowned", file: "src/core/unowned.ts" })
  })

  test("feature-boundary-phase3-tiers: OpenCode and Harness modules are owned with inward-only edges", () => {
    const dir = copiedTree()
    touch(dir, "src/opencode/plugin.ts")
    touch(dir, "src/opencode/provider-adapter.ts")
    touch(dir, "src/harnesses/devin/index.ts")
    inject(dir, "src/core/model-ref.ts", "../opencode/provider-adapter")
    inject(dir, "src/harnesses/devin/index.ts", "../../opencode/plugin")
    inject(dir, "src/opencode/provider-adapter.ts", "../delegation/server")
    inject(dir, "index.ts", "./src/opencode/provider-adapter")
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/core/model-ref.ts",
      spec: "../opencode/provider-adapter",
      target: "src/opencode/provider-adapter.ts",
    })
    expect(violations).toContainEqual({
      kind: "vertical-layer-breach",
      file: "src/harnesses/devin/index.ts",
      spec: "../../opencode/plugin",
      target: "src/opencode/plugin.ts",
    })
    expect(violations).toContainEqual({
      kind: "vertical-layer-breach",
      file: "src/opencode/provider-adapter.ts",
      spec: "../delegation/server",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "index.ts",
      spec: "./src/opencode/provider-adapter",
      target: "src/opencode/provider-adapter.ts",
    })
  })

  test("feature-boundary-tui-tier: TUI modules reach only foundation/self and forbid server/harness edges", () => {
    const dir = copiedTree()
    inject(dir, "src/tui/providers-state.tsx", "../opencode/plugin")
    inject(dir, "src/protocol/provider-rpc.ts", "../tui/providers-state")
    inject(dir, "index.ts", "./src/tui/providers-state")
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "vertical-layer-breach",
      file: "src/tui/providers-state.tsx",
      spec: "../opencode/plugin",
      target: "src/opencode/plugin.ts",
    })
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/protocol/provider-rpc.ts",
      spec: "../tui/providers-state",
      target: "src/tui/providers-state.tsx",
    })
  })

  test("feature-boundary-rejects-foundation-import: a literal foundation→delegation or foundation→harness-compat edge inside a copied real tree is refused", () => {
    const dir = copiedTree()
    inject(dir, "src/acp-types.ts", "./delegation/server")
    inject(dir, "src/acp-types.ts", "./acp")
    inject(dir, "src/harness-profile-types.ts", "./harness-profile")
    inject(dir, "src/harness-ui-descriptors.ts", "./harness-profile")
    inject(dir, "src/wire-dialect-core.ts", "./wire-dialect")
    inject(dir, "src/engine-port.ts", "./engine-launch")
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/acp-types.ts",
      spec: "./delegation/server",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/acp-types.ts",
      spec: "./acp",
      target: "src/acp.ts",
    })
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/harness-profile-types.ts",
      spec: "./harness-profile",
      target: "src/harness-profile.ts",
    })
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/harness-ui-descriptors.ts",
      spec: "./harness-profile",
      target: "src/harness-profile.ts",
    })
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/wire-dialect-core.ts",
      spec: "./wire-dialect",
      target: "src/wire-dialect.ts",
    })
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/engine-port.ts",
      spec: "./engine-launch",
      target: "src/engine-launch.ts",
    })
  })

  test("feature-boundary-harness-isolation: forbids vertical sibling imports, bundles transport/vertical imports, v1-session value imports, and root compat vertical bypasses", () => {
    const dir = copiedTree()
    inject(dir, "src/harnesses/devin/profile.ts", "../cursor/profile")
    inject(dir, "src/harnesses/bundles.ts", "./devin")
    inject(dir, "src/harnesses/bundles.ts", "../acp")
    injectCode(dir, "src/harnesses/v1-session.ts", 'import { Acp } from "../acp"\nvoid Acp')
    inject(dir, "src/harness-profile.ts", "./harnesses/devin/profile")
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "harness-sibling-reach",
      file: "src/harnesses/devin/profile.ts",
      spec: "../cursor/profile",
      target: "src/harnesses/cursor/profile.ts",
    })
    expect(violations).toContainEqual({
      kind: "bundles-forbidden-import",
      file: "src/harnesses/bundles.ts",
      spec: "./devin",
      target: "src/harnesses/devin/index.ts",
    })
    expect(violations).toContainEqual({
      kind: "bundles-forbidden-import",
      file: "src/harnesses/bundles.ts",
      spec: "../acp",
      target: "src/acp.ts",
    })
    expect(violations).toContainEqual({
      kind: "v1-session-value-reach",
      file: "src/harnesses/v1-session.ts",
      spec: "../acp",
      target: "src/acp.ts",
    })
    expect(violations).toContainEqual({
      kind: "compat-vertical-bypass",
      file: "src/harness-profile.ts",
      spec: "./harnesses/devin/profile",
      target: "src/harnesses/devin/profile.ts",
    })
  })

  test("feature-boundary-rejects-deep-bypass: a literal composition→delegation-internal edge inside a copied real tree is refused", () => {
    const dir = copiedTree()
    inject(dir, "index.ts", "./src/delegation/server")
    inject(dir, "tui.tsx", "./src/delegation/server")
    inject(dir, "native-delegate-provider.mjs", "./src/delegation/server")
    inject(dir, "bin/hmoc-steward-acp.mjs", "../src/delegation/server")
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "index.ts",
      spec: "./src/delegation/server",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "tui.tsx",
      spec: "./src/delegation/server",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "native-delegate-provider.mjs",
      spec: "./src/delegation/server",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "bin/hmoc-steward-acp.mjs",
      spec: "../src/delegation/server",
      target: "src/delegation/server.ts",
    })
  })

  test("feature-boundary-rejects-mjs-entrypoint-reaches-and-unowned: shipped .mjs entrypoints are scanned as JS, forbid reverse reaches from features/foundation, and flag unowned .mjs files", () => {
    const dir = copiedTree()
    injectCode(dir, "native-delegate-provider.mjs", 'const leak = await import("./src/delegation/server.ts")')
    injectCode(dir, "bin/hmoc-steward-acp.mjs", 'import "../src/delegation/server.ts"')
    inject(dir, "src/acp-types.ts", "../native-delegate-provider.mjs")
    inject(dir, "src/delegation/dispatch-cell.ts", "../../bin/hmoc-steward-acp.mjs")
    injectCode(dir, "bin/stray-unowned.mjs", "export const stray = 1")
    injectCode(dir, "src/stray-unowned.mjs", "export const stray = 1")
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "native-delegate-provider.mjs",
      spec: "./src/delegation/server.ts",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "bin/hmoc-steward-acp.mjs",
      spec: "../src/delegation/server.ts",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "reaches-composition",
      file: "src/acp-types.ts",
      spec: "../native-delegate-provider.mjs",
      target: "native-delegate-provider.mjs",
    })
    expect(violations).toContainEqual({
      kind: "reaches-composition",
      file: "src/delegation/dispatch-cell.ts",
      spec: "../../bin/hmoc-steward-acp.mjs",
      target: "bin/hmoc-steward-acp.mjs",
    })
    expect(violations).toContainEqual({
      kind: "unowned",
      file: "bin/stray-unowned.mjs",
    })
    expect(violations).toContainEqual({
      kind: "unowned",
      file: "src/stray-unowned.mjs",
    })
  })

  test("feature-boundary-rejects-template-and-computed-imports: template interpolation containing a delegation import and computed import/require are refused", () => {
    const dir = copiedTree()
    injectCode(dir, "src/acp-types.ts", 'const templateResult = `${await import("./delegation/server")}`')
    injectCode(dir, "src/acp-types.ts", 'const importPath = "./delegation/server"; import(importPath)')
    injectCode(dir, "src/acp-types.ts", 'const requirePath = "./delegation/server"; require(requirePath)')
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/acp-types.ts",
      spec: "./delegation/server",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "dynamic-specifier",
      file: "src/acp-types.ts",
      spec: "importPath",
    })
    expect(violations).toContainEqual({
      kind: "dynamic-specifier",
      file: "src/acp-types.ts",
      spec: "requirePath",
    })
  })

  test("feature-boundary-controls-and-prose: escaped, type query, tsx, comment and path normalization edges are caught while text prose is ignored", () => {
    const dir = copiedTree()
    injectCode(dir, "src/acp-types.ts", 'require(`./delegation/server`)')
    injectCode(dir, "src/acp-types.ts", 'import type { Entry } from ".\\u002fdelegation/server"')
    injectCode(dir, "src/acp-types.ts", 'type ImportedEntry = import("./delegation/server").Entry')
    injectCode(dir, "tui.tsx", 'const view = <text>{`${import("./src/delegation/server")}`}</text>')
    injectCode(dir, "src/acp-types.ts", '/*\n  multiline comment\n*/\nimport /* inline comment */ type { Lane } from "./delegation/server"')
    injectCode(dir, "index.ts", 'import "./src/delegation/../delegation/server"')
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/acp-types.ts",
      spec: "./delegation/server",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "tui.tsx",
      spec: "./src/delegation/server",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "index.ts",
      spec: "./src/delegation/../delegation/server",
      target: "src/delegation/server.ts",
    })

    const proseDir = copiedTree()
    injectCode(proseDir, "src/acp-types.ts", 'const prose = "import(\\"./delegation/server\\")"; const templateProse = `import("./delegation/server")`; const regex = /import\\("\\.\\.\\/delegation\\/server"\\)/; const division = 6 / 2;')
    const proseViolations = scanTree(proseDir)
    expect(proseViolations).toEqual([])
  })

  test("feature-boundary-quarantined-legacy-inventory: all 10 sources and 26 tests/fixtures exist under legacy/, stay absent from src/ and test/, and default discovery is scoped to test/", () => {
    const quarantinedSources = [
      "src/freebuff-auth.ts",
      "src/freebuff-checkpoints.ts",
      "src/freebuff-engine.ts",
      "src/freebuff-fs.ts",
      "src/freebuff-session.ts",
      "src/freebuff-worker.ts",
      "src/harness-freebuff.ts",
      "src/wire-dialect-freebuff.ts",
      "src/harness-claude.ts",
      "src/harness-cursor.ts",
    ]
    const quarantinedTests = [
      "test/claude-auth-journey.test.ts",
      "test/claude-delegate.test.ts",
      "test/claude-profile.test.ts",
      "test/claude-scope-admission.test.ts",
      "test/cursor-delegate.test.ts",
      "test/cursor-profile.test.ts",
      "test/freebuff-admission-consent.test.ts",
      "test/freebuff-auth.test.ts",
      "test/freebuff-catalog-consumers-regression.test.ts",
      "test/freebuff-checkpoints.test.ts",
      "test/freebuff-doctor-publication.test.ts",
      "test/freebuff-e2e.test.ts",
      "test/freebuff-endpoint.test.ts",
      "test/freebuff-fetch-spy.test.ts",
      "test/freebuff-fs-bridge.test.ts",
      "test/freebuff-native-bridge.test.ts",
      "test/freebuff-package.test.ts",
      "test/freebuff-profile.test.ts",
      "test/freebuff-provider-projection.test.ts",
      "test/freebuff-session.test.ts",
      "test/freebuff-worker.test.ts",
      "test/fixtures/claude-agent-acp-0f78dbb-catalog.ts",
      "test/fixtures/cursor-agent-2026.11.05-catalog.ts",
      "test/fixtures/fake-freebuff-sdk.ts",
      "test/fixtures/freebuff-fetch-spy.mjs",
      "test/fixtures/freebuff-loopback-server.ts",
    ]
    const legacySources = [
      "legacy/harnesses/freebuff/freebuff-auth.ts",
      "legacy/harnesses/freebuff/freebuff-checkpoints.ts",
      "legacy/harnesses/freebuff/freebuff-engine.ts",
      "legacy/harnesses/freebuff/freebuff-fs.ts",
      "legacy/harnesses/freebuff/freebuff-session.ts",
      "legacy/harnesses/freebuff/freebuff-worker.ts",
      "legacy/harnesses/freebuff/harness-freebuff.ts",
      "legacy/harnesses/freebuff/wire-dialect-freebuff.ts",
      "legacy/harnesses/claude/harness-claude.ts",
      "legacy/harnesses/cursor/harness-cursor.ts",
    ]
    const legacyTests = [
      "legacy/tests/claude-auth-journey.test.ts",
      "legacy/tests/claude-delegate.test.ts",
      "legacy/tests/claude-profile.test.ts",
      "legacy/tests/claude-scope-admission.test.ts",
      "legacy/tests/cursor-delegate.test.ts",
      "legacy/tests/cursor-profile.test.ts",
      "legacy/tests/freebuff-admission-consent.test.ts",
      "legacy/tests/freebuff-auth.test.ts",
      "legacy/tests/freebuff-catalog-consumers-regression.test.ts",
      "legacy/tests/freebuff-checkpoints.test.ts",
      "legacy/tests/freebuff-doctor-publication.test.ts",
      "legacy/tests/freebuff-e2e.test.ts",
      "legacy/tests/freebuff-endpoint.test.ts",
      "legacy/tests/freebuff-fetch-spy.test.ts",
      "legacy/tests/freebuff-fs-bridge.test.ts",
      "legacy/tests/freebuff-native-bridge.test.ts",
      "legacy/tests/freebuff-package.test.ts",
      "legacy/tests/freebuff-profile.test.ts",
      "legacy/tests/freebuff-provider-projection.test.ts",
      "legacy/tests/freebuff-session.test.ts",
      "legacy/tests/freebuff-worker.test.ts",
      "legacy/tests/fixtures/claude-agent-acp-0f78dbb-catalog.ts",
      "legacy/tests/fixtures/cursor-agent-2026.11.05-catalog.ts",
      "legacy/tests/fixtures/fake-freebuff-sdk.ts",
      "legacy/tests/fixtures/freebuff-fetch-spy.mjs",
      "legacy/tests/fixtures/freebuff-loopback-server.ts",
    ]
    const presentSources = quarantinedSources.filter((rel) => existsSync(join(ROOT, rel)))
    const presentTests = quarantinedTests.filter((rel) => existsSync(join(ROOT, rel)))
    expect(presentSources).toEqual([])
    expect(presentTests).toEqual([])
    if (existsSync(join(ROOT, "legacy"))) {
      const missingLegacy = [...legacySources, ...legacyTests, "legacy/bunfig.toml"]
        .filter((rel) => !existsSync(join(ROOT, rel)))
      expect(missingLegacy).toEqual([])
    }
    const bunfig = readFileSync(join(ROOT, "bunfig.toml"), "utf8")
    expect(bunfig).toMatch(/^\[test\][\s\S]*^root\s*=\s*"test"/m)
  })

  test("feature-boundary-rejects-legacy-reach-control: planted src and active-test imports into legacy/ are rejected while ordinary active imports pass", () => {
    expect(scanLegacyReaches(ROOT)).toEqual([])
    const badDir = copiedTree()
    touch(badDir, "legacy/harnesses/freebuff/freebuff-session.ts")
    inject(badDir, "src/wire-dialect.ts", "../legacy/harnesses/freebuff/freebuff-session")
    inject(badDir, "test/legacy-consumer.test.ts", "../legacy/harnesses/freebuff/freebuff-session")
    expect(scanTree(badDir)).toContainEqual({
      kind: "legacy-reach",
      file: "src/wire-dialect.ts",
      spec: "../legacy/harnesses/freebuff/freebuff-session",
      target: "legacy/harnesses/freebuff/freebuff-session.ts",
    })
    expect(scanLegacyReaches(badDir)).toContainEqual({
      kind: "legacy-reach",
      file: "test/legacy-consumer.test.ts",
      spec: "../legacy/harnesses/freebuff/freebuff-session",
      target: "legacy/harnesses/freebuff/freebuff-session.ts",
    })

    const goodDir = copiedTree()
    inject(goodDir, "src/acp.ts", "./wire-dialect")
    inject(goodDir, "test/active-consumer.test.ts", "../src/acp")
    expect(scanTree(goodDir).filter((v) => v.kind === "legacy-reach")).toEqual([])
    expect(scanLegacyReaches(goodDir)).toEqual([])
  }, 30_000)

  test("feature-boundary-delegation-runtime-bypass: CS-ARCH-01 forbids src/delegation/* deep-importing src/opencode/runtime/* while permitting src/opencode/provider-adapter", () => {
    const badDir = copiedTree()
    injectCode(badDir, "src/delegation/native-registration.ts", 'import { bindingKeyFor } from "../opencode/runtime/state"')
    injectCode(badDir, "src/delegation/session-hooks.ts", 'import type { CompactionWindow } from "../opencode/runtime/compaction-codec"')
    injectCode(badDir, "src/delegation/bridge-catalog-port.ts", 'const m = await import("../opencode/runtime/admission")')
    const violations = scanTree(badDir)
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "src/delegation/native-registration.ts",
      spec: "../opencode/runtime/state",
      target: "src/opencode/runtime/state.ts",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "src/delegation/session-hooks.ts",
      spec: "../opencode/runtime/compaction-codec",
      target: "src/opencode/runtime/compaction-codec.ts",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "src/delegation/bridge-catalog-port.ts",
      spec: "../opencode/runtime/admission",
      target: "src/opencode/runtime/admission.ts",
    })

    const goodDir = copiedTree()
    injectCode(goodDir, "src/delegation/session-hooks.ts", 'import { bindingKeyFor } from "../opencode/provider-adapter"')
    injectCode(goodDir, "src/delegation/bridge-catalog-port.ts", 'import type { NativeDelegationDriver } from "../opencode/provider-adapter"')
    expect(scanTree(goodDir)).toEqual([])
  })

  registerImportGraphTests({
    root: ROOT,
    copiedTree,
    injectCode,
    touch,
    productionFiles,
    scanTree,
    scanLegacyReaches,
  })
})
