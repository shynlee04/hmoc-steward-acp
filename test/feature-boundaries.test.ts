// DSH-04 (REQ-DS-16/17): real production import/ownership gate.
// Public TypeScript AST extraction preserves type-only edges and nested expressions.
import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, normalize } from "node:path"
import ts from "typescript"

const ROOT = join(import.meta.dirname, "..")

const ROOT_ENTRIES = ["index.ts", "tui.tsx", "native-delegate-provider.mjs"] as const
const COMPOSITION = new Set<string>([
  ...ROOT_ENTRIES,
  "bin/hmoc-steward-acp.mjs",
  "src/gui.tsx",
])
const FOUNDATION = new Set([
  "acp",
  "acp-frames",
  "acp-model-selection",
  "acp-requests",
  "acp-session-catalog",
  "acp-session-core",
  "acp-session-projection",
  "acp-session-writes",
  "acp-types",
  "continuation-provenance",
  "cross-os-archive",
  "cross-os-platform",
  "cross-os-process",
  "host-detect-fold",
  "host-wildcard-match",
  "launch-command-match",
  "launch-resolution",
  "mcp-tool-name",
  "model-capabilities",
  "operator-instructions",
  "package-version",
  "project-options",
  "engine-launch",
  "engine-port",
  "foreign-reachability",
  "harness-antigravity",
  "harness-profile",
  "harness-ui-descriptors",
  "host-compatibility",
  "process-ownership",
  "resume-policy",
  "wire-dialect",
  "wire-dialect-core",
  "wire-dialect-output",
  "wire-dialect-registry",
  "workspace-exclusion",
])
const CORE = new Set([
  "src/core/artifact-upgrade.ts",
  "src/core/catalog-evidence.ts",
  "src/core/catalog-metadata.ts",
  "src/core/conflict-diagnostics.mjs",
  "src/core/detached-subagent-watcher.ts",
  "src/core/discovery.ts",
  "src/core/discovery-helpers.ts",
  "src/core/granular-deny-store.ts",
  "src/core/native-binding.ts",
  "src/core/model-ref.ts",
  "src/core/harness-contract.ts",
  "src/core/harness-permission-config.ts",
  "src/core/permission-anchors.ts",
  "src/core/harness-session.ts",
  "src/core/mode-policy.ts",
  "src/core/permission-action.ts",
  "src/core/permission-mcp.ts",
  "src/core/permission-policy.ts",
  "src/core/permission-coverage.ts",
  "src/core/permission-narrowing.ts",
  "src/core/scoped-lock.ts",
  "src/core/session-bridge.ts",
  "src/core/tool-bridge.ts",
  "src/core/trajectory-transition-planner.ts",
])

// Owner-approved Phase 2 exception set: these two core leaves predate the
// protocol tier and still bind v1 wire shapes. No new file may join this set.
// (`src/core/native-binding.ts` graduated out in ACP-V2-48.)
const GRANDFATHER_LEAVES = new Set([
  "src/core/catalog-evidence.ts",
  "src/core/discovery.ts",
])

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

const toSlash = (path: string): string => path.replace(/\\/g, "/")

const ownerOf = (rel: string): Classification => {
  if (COMPOSITION.has(rel)) return "composition"
  if (rel.startsWith("src/delegation/")) return "delegation"
  if (rel.startsWith("src/opencode/")) return "opencode"
  if (rel.startsWith("src/harnesses/")) return "harnesses"
  if (rel.startsWith("src/tui/")) return "tui"
  if (rel.startsWith("src/gui/")) return "gui"
  if (rel.startsWith("src/protocol/")) return "foundation"
  if (CORE.has(rel)) return "foundation"
  if (rel.startsWith("src/")) {
    const leaf = rel.slice("src/".length)
    // A foundation module may carry a node-distributable `.mjs` body (the
    // packaged seam `bin/` consumes); its basename classifies identically.
    if (!leaf.includes("/") && FOUNDATION.has(leaf.replace(/\.(tsx?|jsx?|mjs|cjs)$/, ""))) return "foundation"
  }
  return "unowned"
}

type Edge =
  | { readonly kind: "literal"; readonly spec: string }
  | { readonly kind: "dynamic"; readonly expression: string }

const scriptKindOf = (rel: string): ts.ScriptKind =>
  rel.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : rel.endsWith(".mjs") || rel.endsWith(".js")
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS

const edgesOf = (filePath: string, rel: string): Edge[] => {
  const text = readFileSync(filePath, "utf8")
  const file = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    false,
    scriptKindOf(rel),
  )
  const edges: Edge[] = []
  const add = (node: ts.Node | undefined) => {
    if (!node) return
    edges.push(
      ts.isStringLiteralLike(node)
        ? { kind: "literal", spec: node.text }
        : { kind: "dynamic", expression: node.getText(file) },
    )
  }
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      add(node.moduleSpecifier)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      add(node.moduleSpecifier)
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) add(node.argument.literal)
      else add(node.argument)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression)
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      if (node.arguments.length > 0) add(node.arguments[0])
      else edges.push({ kind: "dynamic", expression: "missing" })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return edges
}

const resolveSpecifier = (root: string, importerRel: string, spec: string): string | undefined => {
  const base = toSlash(normalize(join(dirname(importerRel), spec)))
  const candidates = /\.(ts|tsx|js|mjs)$/.test(base)
    ? [base, base.replace(/\.(js|mjs)$/, ".ts"), base.replace(/\.(js|mjs)$/, ".tsx")]
    : [`${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.tsx`]
  for (const candidate of candidates) {
    const absolute = join(root, candidate)
    if (existsSync(absolute) && statSync(absolute).isFile()) return candidate
  }
  return undefined
}

const legacyReachOf = (root: string, importerRel: string, spec: string): BoundaryViolation | undefined => {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined
  const normalizedSpec = toSlash(normalize(join(dirname(importerRel), spec)))
  const target = resolveSpecifier(root, importerRel, spec)
  if (normalizedSpec !== "legacy" && !normalizedSpec.startsWith("legacy/") && !target?.startsWith("legacy/")) return undefined
  return {
    kind: "legacy-reach",
    file: importerRel,
    spec,
    ...(target === undefined ? {} : { target }),
  }
}

const walkSources = (root: string, dir: string, sink: string[]): void => {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    const rel = toSlash(normalize(path.slice(root.length + 1)))
    if (statSync(path).isDirectory()) {
      walkSources(root, path, sink)
      continue
    }
    if (!/\.(ts|tsx|mjs)$/.test(entry)) continue
    sink.push(rel)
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
  readonly file: string
  readonly spec?: string
  readonly target?: string
}

const scanTree = (root: string): BoundaryViolation[] => {
  const files: string[] = []
  for (const file of ROOT_ENTRIES) {
    if (existsSync(join(root, file))) files.push(file)
  }
  for (const sub of ["bin", "src"]) {
    const subRoot = join(root, sub)
    if (existsSync(subRoot)) walkSources(root, subRoot, files)
  }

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
      if (!spec.startsWith("./") && !spec.startsWith("../")) continue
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
      if (owner === "unowned" || owner === importer) continue
      const verticalOwner = owner === "delegation" || owner === "opencode" || owner === "harnesses"
      const surfaceOwner = owner === "tui" || owner === "gui"
      const publicEntry = owner === "delegation" ? PUBLIC_ENTRIES.delegation : owner === "opencode" ? PUBLIC_ENTRIES.opencode : undefined
      const kind: BoundaryViolation["kind"] | undefined =
        importer === "foundation" && (verticalOwner || surfaceOwner)
          ? "foundation-to-feature"
          : owner === "composition"
            ? "reaches-composition"
            : (importer === "harnesses" && (owner === "opencode" || owner === "delegation" || surfaceOwner)) ||
                (importer === "opencode" && (owner === "delegation" || surfaceOwner)) ||
                (importer === "delegation" && surfaceOwner) ||
                ((importer === "tui" || importer === "gui") && (verticalOwner || (surfaceOwner && owner !== importer)))
              ? "vertical-layer-breach"
              : importer === "composition" && verticalOwner && (publicEntry === undefined || target !== publicEntry)
                ? "deep-bypass"
                : importer === "composition" && ((owner === "tui" && rel !== "tui.tsx") || (owner === "gui" && rel !== "src/gui.tsx"))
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
  for (const sub of ["bin", "src", "test"]) {
    const subRoot = join(root, sub)
    if (existsSync(subRoot)) walkSources(root, subRoot, files)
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
  if (existsSync(protocolRoot)) walkSources(root, protocolRoot, files)
  if (existsSync(join(root, "src/core/harness-contract.ts"))) files.push("src/core/harness-contract.ts")
  const violations: BoundaryViolation[] = []
  for (const rel of files) {
    for (const edge of edgesOf(join(root, rel), rel)) {
      if (edge.kind !== "literal" || (!edge.spec.startsWith("./") && !edge.spec.startsWith("../"))) continue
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
  walkSources(root, coreRoot, files)
  return files
    .filter((rel) =>
      edgesOf(join(root, rel), rel).some((edge) => {
        if (edge.kind !== "literal" || (!edge.spec.startsWith("./") && !edge.spec.startsWith("../"))) return false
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
  for (const sub of ["bin", "src"]) cpSync(join(ROOT, sub), join(dir, sub), { recursive: true })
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
    inject(dir, "src/protocol/negotiate.ts", "../acp-session-core")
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
      file: "src/protocol/negotiate.ts",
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

  test("feature-boundary-core-grandfather: the actual src/core v1-wire reach set is exactly the two named leaves", () => {
    expect(coreV1WireReaches(ROOT)).toEqual([...GRANDFATHER_LEAVES].sort())
    for (const rel of GRANDFATHER_LEAVES) expect(existsSync(join(ROOT, rel))).toBe(true)

    const dir = copiedTree()
    inject(dir, "src/core/model-ref.ts", "../wire-dialect")
    inject(dir, "src/core/session-bridge.ts", "../acp-types")
    inject(dir, "src/core/planted-core.ts", "../acp-session-core")
    expect(coreV1WireReaches(dir)).toEqual([
      "src/core/catalog-evidence.ts",
      "src/core/discovery.ts",
      "src/core/model-ref.ts",
      "src/core/planted-core.ts",
      "src/core/session-bridge.ts",
    ].sort())
    expect(coreV1WireReaches(dir)).not.toEqual([...GRANDFATHER_LEAVES].sort())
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

  test("feature-boundary-tui-gui-tiers: TUI and GUI modules reach only foundation/self and forbid server/harness/cross-surface edges", () => {
    const dir = copiedTree()
    inject(dir, "src/tui/providers-state.tsx", "../opencode/plugin")
    inject(dir, "src/gui/providers-page.tsx", "../delegation/provider-rpc")
    inject(dir, "src/gui/providers-runtime.tsx", "../tui/providers-state")
    inject(dir, "src/protocol/provider-rpc.ts", "../gui/providers-page")
    inject(dir, "index.ts", "./src/gui/providers-page")
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "vertical-layer-breach",
      file: "src/tui/providers-state.tsx",
      spec: "../opencode/plugin",
      target: "src/opencode/plugin.ts",
    })
    expect(violations).toContainEqual({
      kind: "vertical-layer-breach",
      file: "src/gui/providers-page.tsx",
      spec: "../delegation/provider-rpc",
      target: "src/delegation/provider-rpc.ts",
    })
    expect(violations).toContainEqual({
      kind: "vertical-layer-breach",
      file: "src/gui/providers-runtime.tsx",
      spec: "../tui/providers-state",
      target: "src/tui/providers-state.tsx",
    })
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/protocol/provider-rpc.ts",
      spec: "../gui/providers-page",
      target: "src/gui/providers-page.tsx",
    })
    expect(violations).toContainEqual({
      kind: "deep-bypass",
      file: "index.ts",
      spec: "./src/gui/providers-page",
      target: "src/gui/providers-page.tsx",
    })
  })

  test("feature-boundary-rejects-foundation-import: a literal foundation→delegation edge inside a copied real tree is refused", () => {
    const dir = copiedTree()
    inject(dir, "src/acp.ts", "./delegation/server")
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/acp.ts",
      spec: "./delegation/server",
      target: "src/delegation/server.ts",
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
    inject(dir, "src/acp.ts", "../native-delegate-provider.mjs")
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
      file: "src/acp.ts",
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
    injectCode(dir, "src/acp.ts", 'const templateResult = `${await import("./delegation/server")}`')
    injectCode(dir, "src/acp.ts", 'const importPath = "./delegation/server"; import(importPath)')
    injectCode(dir, "src/acp.ts", 'const requirePath = "./delegation/server"; require(requirePath)')
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/acp.ts",
      spec: "./delegation/server",
      target: "src/delegation/server.ts",
    })
    expect(violations).toContainEqual({
      kind: "dynamic-specifier",
      file: "src/acp.ts",
      spec: "importPath",
    })
    expect(violations).toContainEqual({
      kind: "dynamic-specifier",
      file: "src/acp.ts",
      spec: "requirePath",
    })
  })

  test("feature-boundary-controls-and-prose: escaped, type query, tsx, comment and path normalization edges are caught while text prose is ignored", () => {
    const dir = copiedTree()
    injectCode(dir, "src/acp.ts", 'require(`./delegation/server`)')
    injectCode(dir, "src/acp.ts", 'import type { Entry } from ".\\u002fdelegation/server"')
    injectCode(dir, "src/acp.ts", 'type ImportedEntry = import("./delegation/server").Entry')
    injectCode(dir, "tui.tsx", 'const view = <text>{`${import("./src/delegation/server")}`}</text>')
    injectCode(dir, "src/acp.ts", '/*\n  multiline comment\n*/\nimport /* inline comment */ type { Lane } from "./delegation/server"')
    injectCode(dir, "index.ts", 'import "./src/delegation/../delegation/server"')
    const violations = scanTree(dir)
    expect(violations).toContainEqual({
      kind: "foundation-to-feature",
      file: "src/acp.ts",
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
    injectCode(proseDir, "src/acp.ts", 'const prose = "import(\\"./delegation/server\\")"; const templateProse = `import("./delegation/server")`; const regex = /import\\("\\.\\.\\/delegation\\/server"\\)/; const division = 6 / 2;')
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
  })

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
})
