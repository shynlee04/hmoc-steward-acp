import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, normalize, relative } from "node:path"
import ts from "typescript"

const ROOT = join(import.meta.dirname, "..")
const IS_PRIVATE_CHECKOUT = existsSync(join(ROOT, ".publicignore"))
const REQUIRED = [
  "src/core/index.ts",
  "src/core/harness-bundle.ts",
  "src/core/permission-narrowing.ts",
  "src/core/permission-policy.ts",
  "src/core/session-bridge.ts",
  "src/core/tool-bridge.ts",
  "src/core/trajectory-transition-planner.ts",
  "src/harnesses/bundles.ts",
  "src/harnesses/registry.ts",
  "src/harnesses/antigravity/index.ts",
  "src/harnesses/devin/index.ts",
  "src/harnesses/claude-acp/index.ts",
  "src/harnesses/cursor/index.ts",
  "src/harnesses/github-copilot/index.ts",
  "src/opencode/plugin.ts",
  "src/opencode/host-capabilities.ts",
  "src/opencode/workspace-guard.ts",
  "src/opencode/provider-adapter.ts",
  "src/protocol/permission.ts",
] as const
const WAVE_B_SUB500_HELPERS = [
  "src/acp-requests.ts",
  "src/delegation/session-hooks.ts",
  "src/delegation/bridge-catalog-port.ts",
] as const
const PREVIEW_PROTOCOL_REQUIRED = [
  "src/protocol/v1-permission.ts",
  "src/protocol/v2-permission.ts",
  "src/protocol/v2-transport.ts",
] as const

const sourceFiles = (dir: string): string[] => {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx|mjs)$/.test(entry) ? [path] : []
  })
}

const lineCount = (source: string): number => source.trimEnd().split("\n").length

const isLegacyImport = (node: ts.Node): node is ts.StringLiteralLike => {
  if (!ts.isStringLiteralLike(node) || !/(^|\/)legacy(\/|$)/.test(node.text)) return false
  const parent = node.parent
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node
  if (ts.isImportTypeNode(parent) && ts.isLiteralTypeNode(parent.argument)) return parent.argument.literal === node
  return ts.isCallExpression(parent) && parent.arguments[0] === node &&
    (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(parent.expression) && parent.expression.text === "require"))
}

const escapeHatches = (source: string, rel = "candidate.ts"): string[] => {
  const file = ts.createSourceFile(
    rel,
    source,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const violations: string[] = []
  const skipAssertions = new Set<ts.Node>()
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) violations.push("any")
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && !skipAssertions.has(node)) {
      const inner = unwrapParens(node.expression)
      const isDoubleUnknown = isUnknownAssertion(inner)
      if (isDoubleUnknown) {
        violations.push("double-cast-unknown")
        skipAssertions.add(inner)
      }
      if (node.type.kind === ts.SyntaxKind.NeverKeyword) {
        violations.push("as-never")
      } else if (node.type.kind === ts.SyntaxKind.UnknownKeyword) {
        violations.push("as-unknown")
      }
    }
    if (isLegacyImport(node)) violations.push(`legacy:${node.text}`)
    ts.forEachChild(node, visit)
  }
  visit(file)
  violations.push(...commentSuppressionViolations(source, file))
  return violations
}

const nonConstCastViolations = (source: string, rel = "candidate.ts"): string[] => {
  const file = ts.createSourceFile(
    rel,
    source,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : rel.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  )
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && !isConstTypeNode(node.type)) {
      violations.push(node.getText(file))
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return violations
}

const moduleViolations = (source: string, rel = "candidate.ts"): string[] => [
  ...(lineCount(source) >= 500 ? ["size"] : []),
  ...escapeHatches(source, rel),
]

const legacyImportViolations = (source: string, rel = "candidate.ts"): string[] => {
  const file = ts.createSourceFile(
    rel,
    source,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (isLegacyImport(node)) violations.push(`legacy:${node.text}`)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return violations
}

const delegationEscapeHatches = (source: string, rel = "candidate.ts"): string[] => [
  ...testEscapeHatches(source, rel),
  ...legacyImportViolations(source, rel),
]

const BANNED_UI_COPY_PATTERNS = [
  { label: "ACP lane", pattern: /\bACP lanes?\b/i },
  { label: "separate from OpenCode native", pattern: /\bseparate from OpenCode native\b/i },
] as const

const bannedUiCopyViolations = (source: string): string[] =>
  BANNED_UI_COPY_PATTERNS
    .filter(({ pattern }) => pattern.test(source))
    .map(({ label }) => label)

const VENDOR_HARNESS_LITERALS = [
  "devin",
  "antigravity",
  "claude-acp",
  "claude",
  "cursor",
  "github-copilot",
  "copilot",
  "agy",
  "freebuff",
] as const

const vendorHarnessLiteralViolations = (source: string): string[] =>
  VENDOR_HARNESS_LITERALS.filter((vendor) => new RegExp(`\\b${vendor}\\b`, "i").test(source))

const importSpecifiersOf = (source: string, rel: string): string[] => {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const specs: string[] = []
  const add = (node: ts.Node | undefined) => {
    if (node !== undefined && ts.isStringLiteralLike(node)) specs.push(node.text)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) add(node.moduleSpecifier)
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && node.moduleSpecifier !== undefined) add(node.moduleSpecifier)
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require"
      if (isDynamic || isRequire) add(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return specs
}

const resolveLocalImport = (root: string, fromRel: string, spec: string): string | undefined => {
  const base = normalize(join(dirname(fromRel), spec)).replaceAll("\\", "/")
  const candidates = /\.(ts|tsx|js|mjs)$/.test(base)
    ? [base, base.replace(/\.(js|mjs)$/, ".ts"), base.replace(/\.(js|mjs)$/, ".tsx")]
    : [`${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.tsx`]
  for (const candidate of candidates) {
    const abs = join(root, candidate)
    if (existsSync(abs) && statSync(abs).isFile()) return candidate
  }
  return undefined
}

const findRuntimeV2SdkReaches = (
  root: string,
  entryRel: string,
  readSource: (rel: string) => string = (rel) => readFileSync(join(root, rel), "utf8"),
): string[] => {
  const visited = new Set<string>()
  const queue = [entryRel]
  const hits: string[] = []
  while (queue.length > 0) {
    const rel = queue.shift()!
    if (visited.has(rel)) continue
    visited.add(rel)
    for (const spec of importSpecifiersOf(readSource(rel), rel)) {
      if (spec === "@agentclientprotocol/sdk" || spec.startsWith("@agentclientprotocol/sdk/")) {
        hits.push(`${rel}->${spec}`)
        continue
      }
      if (!spec.startsWith("./") && !spec.startsWith("../")) continue
      const target = resolveLocalImport(root, rel, spec)
      if (target === undefined) continue
      if (target === "src/protocol/v2-transport.ts") hits.push(`${rel}->${target}`)
      queue.push(target)
    }
  }
  return hits
}

const syncFsViolations = (source: string): string[] => {
  const file = ts.createSourceFile("candidate.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const hits: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text
      if ((spec === "node:fs" || spec === "fs") && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
        for (const el of node.importClause.namedBindings.elements) {
          if (/Sync$/.test(el.name.text)) hits.push(`sync-fs-import:${el.name.text}`)
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : undefined
      if (callee !== undefined && /(?:stat|lstat|realpath|readFile|writeFile|readdir|readlink|exists|mkdir|rm|unlink|access)Sync$/.test(callee)) {
        hits.push(`sync-fs-call:${callee}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return hits
}

const TEST_EXCLUDED_DIRS = new Set(["test/fixtures"])

// Frozen pre-Phase-3 test files that still carry `as unknown as` or `as never`
// casts from earlier waves. Zero new files may enter this set.
const PRE_PHASE3_HARD_CAST_TESTS = new Set<string>([
  "test/bridge-request.test.ts",
  "test/context-replay.test.ts",
  "test/host-shape-conformance.test.ts",
  "test/native-bridge-routing.test.ts",
  "test/native-bridge-s2.test.ts",
  "test/native-bridge-toolloop.test.ts",
  "test/native-compaction.test.ts",
  "test/native-delegation-retry-hook.test.ts",
  "test/native-host.test.ts",
  "test/native-input-delivery.test.ts",
  "test/native-inputs.test.ts",
  "test/native-permission-gates.test.ts",
  "test/native-switch-claim.test.ts",
  "test/nd17-registration.test.ts",
  "test/support/context.tsx",
  "test/support/plugin-host.ts",
  "test/third-harness.test.ts",
  "test/work-events.test.ts",
])

// Frozen pre-Phase-3 test files that still carry single `as <Type>` casts.
// Every other active `test/**/*.{ts,tsx}` file (all Phase 3, UAT, subagent,
// input, journey, protocol-contract, core, and future test files) must remain
// cast-free (`as const` and `satisfies` stay allowed).
const PRE_PHASE3_SINGLE_CAST_TESTS = new Set<string>([
  "test/acp-preview-conformance.test.ts",
  "test/acp-session-core.test.ts",
  "test/acp-sessions.test.ts",
  "test/acp.test.ts",
  "test/active-surface-quarantine.test.ts",
  "test/antigravity-delegate.test.ts",
  "test/auth-failure-classification.test.ts",
  "test/context-replay.test.ts",
  "test/delegation-display.test.ts",
  "test/development-baseline.test.ts",
  "test/docs-links.test.ts",
  "test/encoding-edges.test.ts",
  "test/engine-launch.test.ts",
  "test/fake-acp.ts",
  "test/foreign-permission.test.ts",
  "test/harness-registration.test.ts",
  "test/host-shape-conformance.test.ts",
  "test/installer-envelope.test.ts",
  "test/installer-independence.test.ts",
  "test/launch-resolution.test.ts",
  "test/mh46-owned-lanes.test.ts",
  "test/native-bridge-dropped.test.ts",
  "test/native-bridge-nested.test.ts",
  "test/native-bridge-s2.test.ts",
  "test/native-bridge-toolloop.test.ts",
  "test/native-compaction.test.ts",
  "test/native-delegation-retry-hook.test.ts",
  "test/native-delegation-retry.test.ts",
  "test/native-delegation.test.ts",
  "test/native-host.test.ts",
  "test/native-input-delivery.test.ts",
  "test/native-inputs.test.ts",
  "test/native-observations.test.ts",
  "test/native-permission-gates.test.ts",
  "test/native-reasoning-observability.test.ts",
  "test/native-stop-reason.test.ts",
  "test/native-switch-claim.test.ts",
  "test/nd17-registration.test.ts",
  "test/os-resource-exhaustion.test.ts",
  "test/process-signal-recovery.test.ts",
  "test/protocol/v2-transport.test.ts",
  "test/provider-dispatch-cell.test.ts",
  "test/public-export-boundary.test.ts",
  "test/release-gate-diagnostics.test.ts",
  "test/release-packed-payload.test.ts",
  "test/release-pipeline.test.ts",
  "test/scope-admission.test.ts",
  "test/secret-scanner.test.ts",
  "test/support/canonical-peer.ts",
  "test/support/context.tsx",
  "test/support/native-inputs.ts",
  "test/support/spawn-env.ts",
  "test/sync-public.test.ts",
  "test/third-harness.test.ts",
  "test/wire-dialect.test.ts",
  "test/work-events.test.ts",
])

const STRICT_CAST_FREE_TEST_ANCHORS = [
  "test/foreign-subagent-replay.test.ts",
  "test/native-synthetic-delivery.test.ts",
  "test/antigravity-subagent-streaming.test.ts",
  "test/same-provider-bridge.test.ts",
  "test/host-permission.test.ts",
  "test/opencode-provider-driver.test.ts",
  "test/phase3-boundaries.test.ts",
  "test/architecture-boundaries.test.ts",
  "test/feature-boundaries.test.ts",
  "test/journeys/vj1.test.ts",
  "test/journeys/vj2.test.ts",
  "test/journeys/vj3.test.ts",
  "test/journeys/vj4.test.ts",
  "test/journeys/vj5.test.ts",
] as const

type TestEscapeHatchKind =
  | "any"
  | "as-never"
  | "double-cast-unknown"
  | "as-cast"
  | "suppression"
  | "eslint-disable"

const activeTestFiles = (root: string, dir = join(root, "test")): string[] => {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    const rel = relative(root, abs).replaceAll("\\", "/")
    if (entry.isDirectory()) {
      if (TEST_EXCLUDED_DIRS.has(rel)) continue
      out.push(...activeTestFiles(root, abs))
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(rel)
    }
  }
  return out.sort()
}

const unwrapParens = (expr: ts.Expression): ts.Expression => {
  let current = expr
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

const isConstTypeNode = (type: ts.TypeNode): boolean =>
  ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && type.typeName.text === "const"

const isUnknownAssertion = (expr: ts.Expression): expr is ts.AsExpression | ts.TypeAssertion =>
  (ts.isAsExpression(expr) || ts.isTypeAssertionExpression(expr)) &&
  expr.type.kind === ts.SyntaxKind.UnknownKeyword

const commentSuppressionViolations = (source: string, file: ts.SourceFile): TestEscapeHatchKind[] => {
  if (!/@ts-(?:ignore|expect-error)\b|eslint-disable\b/.test(source)) return []
  const seen = new Set<number>()
  const hits: TestEscapeHatchKind[] = []
  const inspect = (ranges: readonly ts.CommentRange[] | undefined): void => {
    for (const range of ranges ?? []) {
      if (seen.has(range.pos)) continue
      seen.add(range.pos)
      const text = source.slice(range.pos, range.end)
      if (/@ts-(?:ignore|expect-error)\b/.test(text)) hits.push("suppression")
      if (/eslint-disable\b/.test(text)) hits.push("eslint-disable")
    }
  }
  const walkTokens = (node: ts.Node): void => {
    inspect(ts.getLeadingCommentRanges(source, node.pos))
    inspect(ts.getTrailingCommentRanges(source, node.end))
    for (const child of node.getChildren(file)) walkTokens(child)
  }
  walkTokens(file)
  return hits
}

const testEscapeHatches = (source: string, rel = "candidate.ts"): TestEscapeHatchKind[] => {
  const file = ts.createSourceFile(
    rel,
    source,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const violations: TestEscapeHatchKind[] = []
  const skipAssertions = new Set<ts.Node>()
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) violations.push("any")
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && !skipAssertions.has(node)) {
      const inner = unwrapParens(node.expression)
      const isDoubleUnknown = isUnknownAssertion(inner)
      if (isDoubleUnknown) {
        violations.push("double-cast-unknown")
        skipAssertions.add(inner)
      }
      if (node.type.kind === ts.SyntaxKind.NeverKeyword) {
        violations.push("as-never")
      } else if (!isDoubleUnknown && node.type.kind !== ts.SyntaxKind.AnyKeyword && !isConstTypeNode(node.type)) {
        violations.push("as-cast")
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  violations.push(...commentSuppressionViolations(source, file))
  return violations
}

describe("Phase 3 module boundaries", () => {
  test("every required canonical cutover owner exists", () => {
    for (const rel of REQUIRED) expect({ rel, exists: existsSync(join(ROOT, rel)) }).toEqual({ rel, exists: true })
    if (IS_PRIVATE_CHECKOUT) {
      for (const rel of PREVIEW_PROTOCOL_REQUIRED) {
        expect({ rel, exists: existsSync(join(ROOT, rel)) }).toEqual({ rel, exists: true })
      }
    }
  })

  test("legacy native-delegation monolith is deleted and no active src file exceeds 1000 LOC", () => {
    expect(existsSync(join(ROOT, "src", "delegation", "native-delegation.ts"))).toBe(false)
    const oversized = sourceFiles(join(ROOT, "src"))
      .map((path) => ({ path, lines: lineCount(readFileSync(path, "utf8")) }))
      .filter((entry) => entry.lines > 1000)
    expect(oversized).toEqual([])
    expect(lineCount("const line = 1\n".repeat(1001))).toBeGreaterThan(1000)
    expect(lineCount("const line = 1\n".repeat(1000))).toBe(1000)
  })

  test("every Phase 3 module (recursively across src/{opencode,harnesses,core,protocol}) and Wave B helpers stay below 500 LOC with zero escape hatches", () => {
    const files = [
      ...sourceFiles(join(ROOT, "src", "opencode")),
      ...sourceFiles(join(ROOT, "src", "harnesses")),
      ...sourceFiles(join(ROOT, "src", "core")),
      ...sourceFiles(join(ROOT, "src", "protocol")),
      ...WAVE_B_SUB500_HELPERS.map((rel) => join(ROOT, rel)),
    ]
    expect(files.length).toBeGreaterThanOrEqual(REQUIRED.length + WAVE_B_SUB500_HELPERS.length)
    for (const path of files) {
      expect(existsSync(path)).toBe(true)
      const rel = relative(ROOT, path).replaceAll("\\", "/")
      const source = readFileSync(path, "utf8")
      expect({ path: rel, violations: moduleViolations(source, rel) }).toEqual({ path: rel, violations: [] })
    }
    for (const rel of WAVE_B_SUB500_HELPERS) {
      const plantedOversize = `${"const line = 1\n".repeat(500)}`
      expect(moduleViolations(plantedOversize, rel)).toEqual(["size"])
    }
  })

  test("core SPI and vertical harness modules carry zero runtime devDependency imports (including transitive zod)", () => {
    const pkgRaw: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
    const devDepNames = new Set<string>(
      typeof pkgRaw === "object" && pkgRaw !== null && "devDependencies" in pkgRaw && typeof pkgRaw.devDependencies === "object" && pkgRaw.devDependencies !== null
        ? Object.keys(pkgRaw.devDependencies)
        : [],
    )
    expect(devDepNames.has("zod")).toBe(true)

    const barePkgOf = (spec: string): string | undefined => {
      if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("node:") || spec === "bun" || spec.startsWith("bun:")) {
        return undefined
      }
      if (spec.startsWith("@")) {
        const parts = spec.split("/")
        return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec
      }
      return spec.split("/")[0]
    }

    const findDevDepReaches = (
      entryRels: readonly string[],
      readSource: (rel: string) => string = (rel) => readFileSync(join(ROOT, rel), "utf8"),
    ): string[] => {
      const visited = new Set<string>()
      const queue = [...entryRels]
      const hits: string[] = []
      while (queue.length > 0) {
        const rel = queue.shift()!
        if (visited.has(rel)) continue
        visited.add(rel)
        for (const spec of importSpecifiersOf(readSource(rel), rel)) {
          const pkg = barePkgOf(spec)
          if (pkg !== undefined && devDepNames.has(pkg)) {
            hits.push(`${rel}->${spec}`)
            continue
          }
          if (!spec.startsWith("./") && !spec.startsWith("../")) continue
          const target = resolveLocalImport(ROOT, rel, spec)
          if (target !== undefined) queue.push(target)
        }
      }
      return hits.sort()
    }

    const entryRels = [
      "src/core/index.ts",
      "src/core/harness-bundle.ts",
      ...(existsSync(join(ROOT, "src", "core", "qualification-receipt.ts")) ? ["src/core/qualification-receipt.ts"] : []),
      ...sourceFiles(join(ROOT, "src", "harnesses"))
        .map((abs) => relative(ROOT, abs).replaceAll("\\", "/"))
        .filter((rel) => /^src\/harnesses\/[^/]+\//.test(rel)),
    ].sort()
    expect(entryRels.length).toBeGreaterThanOrEqual(27)
    expect(findDevDepReaches(entryRels)).toEqual([])

    const plantedZod = findDevDepReaches(["src/core/harness-bundle.ts"], (rel) =>
      rel === "src/core/harness-bundle.ts"
        ? `${readFileSync(join(ROOT, rel), "utf8")}\nimport { z } from "zod"\nvoid z\n`
        : readFileSync(join(ROOT, rel), "utf8"),
    )
    expect(plantedZod).toEqual(["src/core/harness-bundle.ts->zod"])

    const plantedVerticalZod = findDevDepReaches(["src/harnesses/devin/index.ts"], (rel) =>
      rel === "src/harnesses/devin/profile.ts"
        ? `${readFileSync(join(ROOT, rel), "utf8")}\nimport { z } from "zod/v4"\nvoid z\n`
        : readFileSync(join(ROOT, rel), "utf8"),
    )
    expect(plantedVerticalZod).toEqual(["src/harnesses/devin/profile.ts->zod/v4"])
  })

  test("planted size, any, suppression, double-cast, unknown-cast, never-cast, eslint-disable, and legacy imports fail while typed clean code passes", () => {
    expect(
      moduleViolations(
        `${"const value = 1\n".repeat(500)}const other: any = 2\nconst d = (other as unknown as number)\nconst dp = (other as unknown) as number\nconst u = (other as unknown)\nconst ua = <unknown>other\nconst a = (other as any)\nconst n = (other as never)\n// @ts-ignore\n// eslint-disable-next-line\nimport '../legacy/x'\n`,
      ),
    ).toEqual([
      "size",
      "any",
      "double-cast-unknown",
      "double-cast-unknown",
      "as-unknown",
      "as-unknown",
      "any",
      "as-never",
      "legacy:../legacy/x",
      "suppression",
      "eslint-disable",
    ])
    expect(moduleViolations("import type { Value } from '../protocol/canonical'\nconst value: Value | undefined = undefined\nconst s = 'x as unknown // @ts-ignore /* eslint-disable */'\n")).toEqual([])
    expect(moduleViolations(`${"const value = 1\n".repeat(499)}`)).toEqual([])
  })

  test("CS-TYPE-01 all active src/**/*.{ts,tsx,mjs} modules contain zero non-const as-casts", () => {
    const allSrcFiles = sourceFiles(join(ROOT, "src")).sort()
    expect(allSrcFiles.length).toBeGreaterThanOrEqual(200)
    for (const path of allSrcFiles) {
      expect(existsSync(path)).toBe(true)
      const rel = relative(ROOT, path).replaceAll("\\", "/")
      const source = readFileSync(path, "utf8")
      expect({ path: rel, casts: nonConstCastViolations(source, rel) }).toEqual({ path: rel, casts: [] })
    }

    const planted = [
      "declare const raw: unknown",
      "const a = raw as string",
      "const b = raw as readonly unknown[]",
      "const c = raw as Record<string, unknown>",
      "const d = raw as unknown",
      "const e = raw as any",
      "const f = raw as never",
      "const g = raw as unknown as number",
      "const h = <string>raw",
    ].join("\n")
    expect(nonConstCastViolations(planted)).toEqual([
      "raw as string",
      "raw as readonly unknown[]",
      "raw as Record<string, unknown>",
      "raw as unknown",
      "raw as any",
      "raw as never",
      "raw as unknown as number",
      "raw as unknown",
      "<string>raw",
    ])

    const clean = [
      'import * as path from "node:path"',
      'import { join as pathJoin } from "node:path"',
      "export { pathJoin as joinAlias }",
      "const items = ['alpha', 'beta'] as const",
      "// comment mentioning raw as string and <number>raw",
      "/* block comment mentioning raw as Record<string, unknown> and raw as unknown */",
      'const literal = "raw as string and <number>raw"',
      "const tpl = `${items[0]} as string`",
      "const checked = { ok: true } satisfies { readonly ok: boolean }",
    ].join("\n")
    expect(nonConstCastViolations(clean)).toEqual([])
  })

  test("index.ts runtime import graph never reaches v2-transport or dev-only @agentclientprotocol/sdk", () => {
    expect(findRuntimeV2SdkReaches(ROOT, "index.ts")).toEqual([])
    const plantedSdk = findRuntimeV2SdkReaches(ROOT, "index.ts", (rel) =>
      rel === "src/harnesses/v1-session.ts"
        ? `${readFileSync(join(ROOT, rel), "utf8")}\nimport { ClientSideConnection as _C } from "@agentclientprotocol/sdk/experimental/v2"\nvoid _C\n`
        : readFileSync(join(ROOT, rel), "utf8"),
    )
    expect(plantedSdk).toContain("src/harnesses/v1-session.ts->@agentclientprotocol/sdk/experimental/v2")
    if (IS_PRIVATE_CHECKOUT) {
      const planted = findRuntimeV2SdkReaches(ROOT, "index.ts", (rel) =>
        rel === "src/harnesses/v1-session.ts"
          ? `${readFileSync(join(ROOT, rel), "utf8")}\nimport { V2TransportError as _E } from "../protocol/v2-transport"\nvoid _E\n`
          : readFileSync(join(ROOT, rel), "utf8"),
      )
      expect(planted).toContain("src/harnesses/v1-session.ts->src/protocol/v2-transport.ts")
      expect(planted).toContain("src/protocol/v2-transport.ts->@agentclientprotocol/sdk/experimental/v2")
    }
  })

  test("src/opencode never uses synchronous node:fs primitives on dispatch paths", () => {
    for (const path of sourceFiles(join(ROOT, "src", "opencode"))) {
      expect({ path, violations: syncFsViolations(readFileSync(path, "utf8")) }).toEqual({ path, violations: [] })
    }
    expect(syncFsViolations('import { statSync } from "node:fs"\nstatSync("/tmp")\n')).toEqual([
      "sync-fs-import:statSync",
      "sync-fs-call:statSync",
    ])
    expect(syncFsViolations('import { stat } from "node:fs/promises"\nawait stat("/tmp")\n')).toEqual([])
  })

  test("transitional canonical-engine adapter is deleted", () => {
    expect(existsSync(join(ROOT, "src", "opencode", "runtime", "canonical-engine.ts"))).toBe(false)
  })

  test("CS-TYPE-01 active test/**/*.ts(x) guard: zero any/suppressions globally, zero new double-cast/never/as casts outside frozen pre-Phase-3 allowlists", () => {
    const files = activeTestFiles(ROOT)
    expect(files.length).toBeGreaterThanOrEqual(STRICT_CAST_FREE_TEST_ANCHORS.length)
    for (const anchor of STRICT_CAST_FREE_TEST_ANCHORS) {
      expect(files).toContain(anchor)
      expect(PRE_PHASE3_HARD_CAST_TESTS.has(anchor)).toBe(false)
      expect(PRE_PHASE3_SINGLE_CAST_TESTS.has(anchor)).toBe(false)
    }

    const globalViolations: Array<{ file: string; violations: TestEscapeHatchKind[] }> = []
    const hardCastViolations: Array<{ file: string; violations: TestEscapeHatchKind[] }> = []
    const singleCastViolations: Array<{ file: string; violations: TestEscapeHatchKind[] }> = []

    for (const rel of files) {
      const found = testEscapeHatches(readFileSync(join(ROOT, rel), "utf8"), rel)
      const globalHits = found.filter((v) => v === "any" || v === "suppression" || v === "eslint-disable")
      if (globalHits.length > 0) globalViolations.push({ file: rel, violations: globalHits })
      if (!PRE_PHASE3_HARD_CAST_TESTS.has(rel)) {
        const hardHits = found.filter((v) => v === "double-cast-unknown" || v === "as-never")
        if (hardHits.length > 0) hardCastViolations.push({ file: rel, violations: hardHits })
      }
      if (!PRE_PHASE3_SINGLE_CAST_TESTS.has(rel)) {
        const castHits = found.filter((v) => v === "as-cast")
        if (castHits.length > 0) singleCastViolations.push({ file: rel, violations: castHits })
      }
    }

    expect(globalViolations).toEqual([])
    expect(hardCastViolations).toEqual([])
    expect(singleCastViolations).toEqual([])
  })

  test("CS-TYPE-01 test escape-hatch detector controls: planted casts/suppressions fail while as const, satisfies, comments, and strings pass", () => {
    const planted = [
      "declare const raw: unknown",
      "const a: any = 1",
      "const b = <any>raw",
      "const c = raw as any",
      "const d = raw as Record<string, unknown>",
      "const e = raw as string",
      "const f = raw as SessionBinding",
      "const g = <string>raw",
      "const h = raw as unknown as number",
      "const i = (raw as unknown) as boolean",
      "const j = raw as never",
      "// @ts-expect-error deliberate planted suppression",
      "/* @ts-ignore deliberate planted suppression */",
      "// eslint-disable-next-line",
    ].join("\n")
    expect(testEscapeHatches(planted)).toEqual([
      "any",
      "any",
      "any",
      "as-cast",
      "as-cast",
      "as-cast",
      "as-cast",
      "double-cast-unknown",
      "double-cast-unknown",
      "as-never",
      "suppression",
      "suppression",
      "eslint-disable",
    ])

    const clean = [
      "// comment mentioning as string, as Record<string, unknown>, and any",
      "/* block comment mentioning as unknown as Foo and as never */",
      'const literal = "raw as Record<string, unknown> // @ts-expect-error"',
      "const items = ['alpha', 'beta'] as const",
      "const tpl = `${items[0]} // @ts-ignore /* eslint-disable */`",
      "const obj = { ok: true } satisfies { readonly ok: boolean }",
    ].join("\n")
    expect(testEscapeHatches(clean)).toEqual([])
  })

  test("src/delegation/** has zero escape hatches or unverified as-casts (1000-LOC cap stays separate from Phase 3 500-LOC cap)", () => {
    const files = sourceFiles(join(ROOT, "src", "delegation"))
    expect(files.length).toBeGreaterThanOrEqual(15)
    for (const path of files) {
      const rel = relative(ROOT, path).replaceAll("\\", "/")
      const source = readFileSync(path, "utf8")
      expect({ path: rel, violations: delegationEscapeHatches(source, rel) }).toEqual({ path: rel, violations: [] })
    }
    const planted = [
      "const a: any = 1",
      "const b = (a as unknown as number)",
      "const bParen = (a as unknown) as number",
      "const bAngle = <number>(a as unknown)",
      "const bAngleIn = (<unknown>a) as number",
      "const c = (a as never)",
      "const cAngle = <never>a",
      "const d = (a as Record<string, unknown>)",
      "// @ts-expect-error planted",
      "// eslint-disable-next-line",
      "import '../legacy/x'",
    ].join("\n")
    expect(delegationEscapeHatches(planted)).toEqual([
      "any",
      "double-cast-unknown",
      "double-cast-unknown",
      "double-cast-unknown",
      "double-cast-unknown",
      "as-never",
      "as-never",
      "as-cast",
      "suppression",
      "eslint-disable",
      "legacy:../legacy/x",
    ])
    const cleanOver500 = [
      "const ok = 'clean' as const\n".repeat(520),
      "const note = 'a as unknown as number // @ts-ignore /* eslint-disable */ import ../legacy/x'",
      "// comment mentioning as never and as Record<string, unknown>",
      "const checked = { ok } satisfies { readonly ok: 'clean' }",
    ].join("\n")
    expect(delegationEscapeHatches(cleanOver500)).toEqual([])
  })

  test("active UI and protocol files never contain retired 'ACP lane' or 'separate from OpenCode native' copy", () => {
    const uiFiles = [
      ...sourceFiles(join(ROOT, "gui")),
      ...sourceFiles(join(ROOT, "src", "tui")),
      join(ROOT, "src", "protocol", "provider-ui-format.ts"),
      join(ROOT, "src", "harness-ui-descriptors.ts"),
      join(ROOT, "tui.tsx"),
    ]
    expect(uiFiles.length).toBeGreaterThanOrEqual(7)
    for (const path of uiFiles) {
      expect(existsSync(path)).toBe(true)
      const rel = relative(ROOT, path).replaceAll("\\", "/")
      expect({ path: rel, violations: bannedUiCopyViolations(readFileSync(path, "utf8")) }).toEqual({
        path: rel,
        violations: [],
      })
    }
    expect(
      bannedUiCopyViolations('const note = "Runs in an ACP lane, separate from OpenCode native providers."'),
    ).toEqual(["ACP lane", "separate from OpenCode native"])
    expect(bannedUiCopyViolations('const plural = "acp lanes"')).toEqual(["ACP lane"])
    expect(
      bannedUiCopyViolations('const good = "Manage ACP Harnesses via OpenCode /connect or Steward-local storage."'),
    ).toEqual([])
  })

  test("src/protocol/provider-ui-format.ts and src/opencode/mcp-bridge/** stay vendor-free with zero vendor harness literals", () => {
    const targets = [
      join(ROOT, "src", "protocol", "provider-ui-format.ts"),
      ...sourceFiles(join(ROOT, "src", "opencode", "mcp-bridge")).sort(),
    ]
    expect(targets.length).toBeGreaterThanOrEqual(3)
    for (const target of targets) {
      expect(existsSync(target)).toBe(true)
      const rel = relative(ROOT, target).replaceAll("\\", "/")
      expect({ path: rel, violations: vendorHarnessLiteralViolations(readFileSync(target, "utf8")) }).toEqual({
        path: rel,
        violations: [],
      })
    }

    const planted = [
      'if (id === "Devin") return "x"',
      'if (id === "antigravity" || id === "agy") return "y"',
      'if (id === "claude-acp" || id === "claude") return "z"',
      'if (id === "cursor") return "w"',
      'if (id === "github-copilot-acp" || id === "copilot") return "q"',
      'if (id === "freebuff") return "f"',
    ].join("\n")
    expect(vendorHarnessLiteralViolations(planted)).toEqual([
      "devin",
      "antigravity",
      "claude-acp",
      "claude",
      "cursor",
      "github-copilot",
      "copilot",
      "agy",
      "freebuff",
    ])
    const clean = [
      'export const authStatusLabel = () => "Authenticated · CLI session"',
      'export const accountOwnershipLabel = () => "OpenCode /connect"',
      'export const pedagogyNote = () => "generic strategy"',
    ].join("\n")
    expect(vendorHarnessLiteralViolations(clean)).toEqual([])
  })
})
