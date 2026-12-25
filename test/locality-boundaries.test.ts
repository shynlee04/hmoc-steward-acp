import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, normalize, relative } from "node:path"
import ts from "typescript"
import { classifyDiagnosticFault } from "../src/core/conflict-diagnostics.mjs"
import { runCoordinatedDiscovery } from "../src/core/discovery-coordinator"
import { defineHarnessAdapter, HarnessContractError } from "../src/core/harness-contract"
import { decideProtectedAnchor, foreignPermissionFloor } from "../src/core/permission-coverage"
import { planPluginIdMigration } from "../src/core/plugin-id-migration"
import { BINDING_COMPATIBILITY, HARNESS_DIAGNOSTIC_LABELS } from "../src/harness-descriptors.mjs"
import {
  ACTIVE_HARNESS_IDS,
  REGISTERED_PROFILE_BY_ID,
  REGISTERED_PROFILES,
  RUNTIME_PROFILES,
  defaultRuntimeVariantFor,
  isProprietaryClosedCli,
  supportsOpenSourceUpdate,
  type HarnessProfile,
} from "../src/harness-profile"
import {
  authKindForHarness,
  harnessUiDescriptor,
  signInMethodTitleFor,
  supportsFromSourceUi,
} from "../src/harness-ui-descriptors"
import * as registry from "../src/harnesses/registry"
import { HARNESS_ACP_RESOLUTION, RUNTIME_HARNESS_IDS } from "../src/host-detect-fold.mjs"
import * as plugin from "../src/opencode/plugin"
import { readSessionBindingDocument } from "../src/opencode/runtime/binding-format"
import {
  CAPABILITY_DECISION_KEYS,
  SUPPLY_CHAIN_KEYS,
  inspectBuiltinCapabilityDeclarations,
} from "./support/builtin-capability-guard"
import {
  findNeutralVendorLeaks,
  findOutsideVerticalImporters,
  NEUTRAL_LOCALITY_TREES,
} from "./support/harness-locality"
import { walkCodeFiles } from "./support/import-graph"
import { syntheticHostedProfile } from "./support/profile"
import {
  findDisallowedEvictSlotAccesses,
  inspectEvictSlotOwnership,
  scriptKindFor,
} from "./support/slot-eviction-guard"

const ROOT = join(import.meta.dirname, "..")
const V1_SESSION_STEM = "src/harnesses/v1-session"
const REGISTRY_STEM = "src/harnesses/registry"
const PROD_ROOT_FILES = ["index.ts", "tui.tsx", "native-delegate-provider.mjs"] as const
const PROD_SUBDIRS = ["src", "bin", "gui"] as const

const collectProdFiles = (): string[] => {
  const files = PROD_ROOT_FILES.filter((rel) => existsSync(join(ROOT, rel)))
  for (const dir of PROD_SUBDIRS) {
    const abs = join(ROOT, dir)
    if (existsSync(abs)) walkCodeFiles(ROOT, abs, files)
  }
  return files.sort()
}

type ImportTarget = "v1-session" | "registry"
type ScanMode = "prod" | "test"

const walkMatchingFiles = (
  dir: string,
  extPattern: RegExp,
  options: { readonly recursive: boolean; readonly excludeDirs?: ReadonlySet<string> },
): string[] => {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    const rel = relative(ROOT, abs).replaceAll("\\", "/")
    if (entry.isDirectory()) {
      if (options.recursive && !(options.excludeDirs?.has(rel) ?? false)) {
        out.push(...walkMatchingFiles(abs, extPattern, options))
      }
      continue
    }
    if (extPattern.test(entry.name)) out.push(rel)
  }
  return out.sort()
}

const resolveImportTarget = (fromRel: string, spec: string): ImportTarget | undefined => {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined
  const stem = normalize(join(dirname(fromRel), spec))
    .replaceAll("\\", "/")
    .replace(/\.(?:ts|tsx|js|jsx|mjs|mts|cjs|cts)$/, "")
    .replace(/\/index$/, "")
  if (stem === V1_SESSION_STEM) return "v1-session"
  if (stem === REGISTRY_STEM) return "registry"
  return undefined
}

const forbiddenImportsFor = (
  rel: string,
  target: ImportTarget,
  mode: ScanMode,
): ReadonlySet<string> | undefined => {
  if (target === "v1-session") {
    if (rel === "src/harnesses/v1-session.ts") return undefined
    return new Set(["openV1HarnessSession"])
  }
  return new Set(
    mode === "test"
      ? ["openV1HarnessSession", "SESSION_OPENERS", "RUNTIME_PROFILES"]
      : ["openV1HarnessSession"],
  )
}

const isObjectFreezeCall = (expr: ts.Expression): expr is ts.CallExpression =>
  ts.isCallExpression(expr) &&
  ts.isPropertyAccessExpression(expr.expression) &&
  ts.isIdentifier(expr.expression.expression) &&
  expr.expression.expression.text === "Object" &&
  expr.expression.name.text === "freeze" &&
  expr.arguments.length > 0

const unwrapExpression = (expr: ts.Expression): ts.Expression => {
  let current = expr
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAwaitExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    isObjectFreezeCall(current)
  ) {
    current = isObjectFreezeCall(current) ? current.arguments[0]! : current.expression
  }
  return current
}

const stringLiteralText = (node: ts.Node | undefined): string | undefined => {
  if (node === undefined) return undefined
  const expr = ts.isExpression(node) ? unwrapExpression(node) : node
  return ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr) ? expr.text : undefined
}

const moduleCallTarget = (fromRel: string, expr: ts.Expression): ImportTarget | undefined => {
  const inner = unwrapExpression(expr)
  if (!ts.isCallExpression(inner) || inner.arguments.length === 0) return undefined
  const isDynamic = inner.expression.kind === ts.SyntaxKind.ImportKeyword
  const isRequire = ts.isIdentifier(inner.expression) && inner.expression.text === "require"
  if (!isDynamic && !isRequire) return undefined
  const spec = stringLiteralText(inner.arguments[0])
  return spec === undefined ? undefined : resolveImportTarget(fromRel, spec)
}

const findDisallowedOpenerImports = (rel: string, source: string, mode: ScanMode): string[] => {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKindFor(rel))
  const violations: string[] = []
  const aliases = new Map<string, ImportTarget>()
  const registryOpenerAliases = new Set<string>()
  const isRegistryOwner = rel === "src/harnesses/registry.ts"

  const checkSymbol = (target: ImportTarget, symbol: string, via: string): void => {
    const forbidden = forbiddenImportsFor(rel, target, mode)
    if (forbidden?.has(symbol)) violations.push(`${rel}:${via}:${symbol}`)
  }

  const checkBinding = (name: ts.BindingName, target: ImportTarget, via: string): void => {
    if (ts.isIdentifier(name)) {
      aliases.set(name.text, target)
      return
    }
    if (!ts.isObjectBindingPattern(name)) return
    for (const el of name.elements) {
      const prop = el.propertyName
      const key =
        prop === undefined
          ? ts.isIdentifier(el.name)
            ? el.name.text
            : undefined
          : ts.isIdentifier(prop)
            ? prop.text
            : stringLiteralText(prop)
      if (key !== undefined) checkSymbol(target, key, via)
    }
  }

  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const target = resolveImportTarget(rel, node.moduleSpecifier.text)
      const bindings = target === undefined ? undefined : node.importClause?.namedBindings
      if (target !== undefined && bindings !== undefined) {
        if (ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = (el.propertyName ?? el.name).text
            if (isRegistryOwner && target === "v1-session" && imported === "openV1HarnessSession") {
              registryOpenerAliases.add(el.name.text)
              continue
            }
            checkSymbol(target, imported, "import")
          }
        } else if (ts.isNamespaceImport(bindings)) {
          aliases.set(bindings.name.text, target)
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      const target = resolveImportTarget(rel, node.moduleSpecifier.text)
      if (target !== undefined) {
        if (node.exportClause === undefined || ts.isNamespaceExport(node.exportClause)) {
          const forbidden = forbiddenImportsFor(rel, target, mode)
          if (forbidden !== undefined) {
            for (const sym of forbidden) violations.push(`${rel}:reexport-*:${sym}`)
          }
        } else if (ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            checkSymbol(target, (el.propertyName ?? el.name).text, "reexport")
          }
        }
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      const target = resolveImportTarget(rel, node.argument.literal.text)
      if (target !== undefined && node.qualifier !== undefined && ts.isIdentifier(node.qualifier)) {
        checkSymbol(target, node.qualifier.text, "import-type")
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const target = moduleCallTarget(rel, node.initializer)
      if (target !== undefined) checkBinding(node.name, target, "dynamic")
    } else if (ts.isPropertyAccessExpression(node)) {
      const target = moduleCallTarget(rel, node.expression)
      if (target !== undefined) checkSymbol(target, node.name.text, "dynamic")
    } else if (ts.isElementAccessExpression(node)) {
      const target = moduleCallTarget(rel, node.expression)
      const key = stringLiteralText(node.argumentExpression)
      if (target !== undefined && key !== undefined) checkSymbol(target, key, "dynamic")
    }
    ts.forEachChild(node, collect)
  }
  collect(file)

  if (isRegistryOwner) {
    const isRestrictedIdentifier = (name: string): boolean =>
      name === "openV1HarnessSession" ||
      registryOpenerAliases.has(name) ||
      aliases.get(name) === "v1-session"
    const isRestrictedReference = (expr: ts.Expression | undefined): boolean => {
      if (expr === undefined) return false
      const inner = unwrapExpression(expr)
      return ts.isIdentifier(inner) && isRestrictedIdentifier(inner.text)
    }
    const checkLocalExports = (node: ts.Node): void => {
      if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier === undefined &&
        node.exportClause !== undefined &&
        ts.isNamedExports(node.exportClause)
      ) {
        for (const el of node.exportClause.elements) {
          if (isRestrictedIdentifier((el.propertyName ?? el.name).text)) {
            violations.push(`${rel}:local-export:${el.name.text}`)
          }
        }
      } else if (ts.isExportAssignment(node) && isRestrictedReference(node.expression)) {
        violations.push(`${rel}:local-export:default`)
      } else if (
        ts.isVariableStatement(node) &&
        node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && isRestrictedReference(decl.initializer)) {
            violations.push(`${rel}:local-export:${decl.name.text}`)
          }
        }
      }
      ts.forEachChild(node, checkLocalExports)
    }
    checkLocalExports(file)
  }

  if (aliases.size > 0) {
    const checkAliases = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node)) {
        const base = unwrapExpression(node.expression)
        const target = ts.isIdentifier(base) ? aliases.get(base.text) : undefined
        if (target !== undefined) checkSymbol(target, node.name.text, "namespace")
      } else if (ts.isElementAccessExpression(node)) {
        const base = unwrapExpression(node.expression)
        const target = ts.isIdentifier(base) ? aliases.get(base.text) : undefined
        const key = stringLiteralText(node.argumentExpression)
        if (target !== undefined && key !== undefined) checkSymbol(target, key, "namespace")
      } else if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
        const init = unwrapExpression(node.initializer)
        const target = ts.isIdentifier(init) ? aliases.get(init.text) : undefined
        if (target !== undefined && ts.isObjectBindingPattern(node.name)) {
          checkBinding(node.name, target, "namespace")
        }
      }
      ts.forEachChild(node, checkAliases)
    }
    checkAliases(file)
  }

  return violations.sort()
}

interface SharedDecisionSnapshot {
  readonly activeIds: readonly string[]
  readonly registeredProfileIds: readonly string[]
  readonly runtimeProfileIds: readonly string[]
  readonly adapterIds: readonly string[]
  readonly openerAvailable: (id: string) => boolean
  readonly uiDescriptorFor: (id: string) => { readonly harnessId: string; readonly glyph: string }
  readonly supportsFromSource: (id: string) => boolean
  readonly supportsOpenSource: (id: string) => boolean
  readonly foldRuntimeIds: readonly string[]
  readonly foldResolutionKeys: readonly string[]
  readonly diagnosticHarnessLabel: (id: string) => string | null
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, idx) => item === b[idx])

const sharedDecisionParityViolations = (snapshot: SharedDecisionSnapshot): string[] => {
  const issues: string[] = []
  const expected = snapshot.activeIds
  if (!sameList(snapshot.registeredProfileIds, expected)) issues.push("registered-profiles-mismatch")
  if (!sameList(snapshot.runtimeProfileIds, expected)) issues.push("runtime-profiles-mismatch")
  if (!sameList(snapshot.adapterIds, expected)) issues.push("adapters-mismatch")
  if (!sameList(snapshot.foldRuntimeIds, expected)) issues.push("fold-runtime-ids-mismatch")
  if (!sameList([...snapshot.foldResolutionKeys].sort(), [...expected].sort())) {
    issues.push("fold-resolution-keys-mismatch")
  }
  for (const id of expected) {
    if (!snapshot.openerAvailable(id)) issues.push(`missing-opener:${id}`)
    const ui = snapshot.uiDescriptorFor(id)
    if (ui.harnessId !== id || ui.glyph === "▸") issues.push(`missing-ui-descriptor:${id}`)
    if (snapshot.supportsFromSource(id) !== snapshot.supportsOpenSource(id)) {
      issues.push(`from-source-parity:${id}`)
    }
    const label = snapshot.diagnosticHarnessLabel(id)
    if (label === null || label === "Multiple / Host Contract" || !label.includes(`(${id})`)) {
      issues.push(`diagnostic-label:${id}`)
    }
  }
  return issues
}

const ACTIVE_VENDOR_LITERALS: ReadonlySet<string> = new Set([
  ...ACTIVE_HARNESS_IDS,
  ...REGISTERED_PROFILES.map((profile) => profile.provider),
])

const COMPARISON_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
])

const literalElementsIn = (expr: ts.Expression): string[] => {
  const inner = unwrapExpression(expr)
  if (ts.isArrayLiteralExpression(inner)) {
    const out: string[] = []
    for (const el of inner.elements) {
      const text = stringLiteralText(el)
      if (text !== undefined) out.push(text)
    }
    return out
  }
  if (
    ts.isNewExpression(inner) &&
    ts.isIdentifier(inner.expression) &&
    inner.expression.text === "Set" &&
    inner.arguments !== undefined &&
    inner.arguments.length > 0
  ) {
    return literalElementsIn(inner.arguments[0]!)
  }
  return []
}

const findVendorBranchViolations = (
  rel: string,
  source: string,
  literals: ReadonlySet<string> = ACTIVE_VENDOR_LITERALS,
): string[] => {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const hits: string[] = []
  const literalContainers = new Map<string, readonly string[]>()
  const record = (node: ts.Node, literal: string, kind: string): void => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
    hits.push(`${rel}:${line}:${kind}:${literal}`)
  }

  const collectContainers = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const elems = literalElementsIn(node.initializer).filter((el) => literals.has(el))
      if (elems.length > 0) literalContainers.set(node.name.text, elems)
    }
    ts.forEachChild(node, collectContainers)
  }
  collectContainers(file)

  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && COMPARISON_OPERATORS.has(node.operatorToken.kind)) {
      const left = stringLiteralText(node.left)
      const right = stringLiteralText(node.right)
      if (left !== undefined && literals.has(left)) record(node, left, "compare")
      if (right !== undefined && literals.has(right)) record(node, right, "compare")
    } else if (ts.isCaseClause(node)) {
      const text = stringLiteralText(node.expression)
      if (text !== undefined && literals.has(text)) record(node, text, "case")
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "includes" || node.expression.name.text === "has")
    ) {
      const method = node.expression.name.text
      const arg = stringLiteralText(node.arguments[0])
      if (arg !== undefined && literals.has(arg)) record(node, arg, method)
      const receiver = unwrapExpression(node.expression.expression)
      const elems = ts.isIdentifier(receiver)
        ? (literalContainers.get(receiver.text) ?? [])
        : literalElementsIn(receiver)
      for (const el of elems) {
        if (literals.has(el)) record(node, el, method)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return hits
}

describe("locality-boundaries Check 1: direct opener and registry import guard", () => {
  test("real tree keeps openV1HarnessSession inside src/harnesses/registry.ts and bans legacy registry imports in tests", () => {
    const prodFiles = collectProdFiles()
    const testFiles = walkMatchingFiles(join(ROOT, "test"), /\.(?:ts|tsx)$/, {
      recursive: true,
      excludeDirs: new Set(["test/fixtures"]),
    })

    const prodViolations = prodFiles.flatMap((rel) =>
      findDisallowedOpenerImports(rel, readFileSync(join(ROOT, rel), "utf8"), "prod"),
    )
    const testViolations = testFiles.flatMap((rel) =>
      findDisallowedOpenerImports(rel, readFileSync(join(ROOT, rel), "utf8"), "test"),
    )

    expect(prodViolations).toEqual([])
    expect(testViolations).toEqual([])
  })

  test("valid and invalid import controls distinguish owner vs non-owner production and test callers", () => {
    const plantedProd = [
      'import { openV1HarnessSession } from "../harnesses/v1-session"',
      'export { openV1HarnessSession } from "../harnesses/v1-session"',
      'export * from "../harnesses/v1-session"',
      'export * as v1Ns from "../harnesses/v1-session"',
      'const { openV1HarnessSession: dyn } = await import("../harnesses/v1-session")',
      'const req = require("../harnesses/v1-session").openV1HarnessSession',
      'import * as v1 from "../harnesses/v1-session"; void v1.openV1HarnessSession',
      'import { openV1HarnessSession } from "../harnesses/registry"',
    ].join("\n")
    expect(findDisallowedOpenerImports("src/opencode/plugin.ts", plantedProd, "prod")).toHaveLength(8)

    const ownerProd = 'import { openV1HarnessSession } from "./v1-session"\nvoid openV1HarnessSession\n'
    expect(findDisallowedOpenerImports("src/harnesses/registry.ts", ownerProd, "prod")).toEqual([])

    for (const leaked of [
      'export { openV1HarnessSession } from "./v1-session"',
      'export * from "./v1-session"',
      'export * as v1 from "./v1-session"',
      'import { openV1HarnessSession } from "./v1-session"\nexport { openV1HarnessSession }',
      'import { openV1HarnessSession as openV1 } from "./v1-session"\nexport { openV1 as leaked }',
      'import { openV1HarnessSession } from "./v1-session"\nexport { openV1HarnessSession as leaked }',
      'import { openV1HarnessSession } from "./v1-session"\nexport const leaked = openV1HarnessSession',
      'import { openV1HarnessSession } from "./v1-session"\nexport default openV1HarnessSession',
      'import * as v1 from "./v1-session"\nexport { v1 }',
      'import * as v1 from "./v1-session"\nexport { v1 as leaked }',
      'import * as v1 from "./v1-session"\nexport const leaked = v1',
      'import * as v1 from "./v1-session"\nexport default v1',
    ]) {
      expect(findDisallowedOpenerImports("src/harnesses/registry.ts", leaked, "prod")).toHaveLength(1)
    }

    const plantedTest = [
      'import { openV1HarnessSession } from "../src/harnesses/v1-session"',
      'import { SESSION_OPENERS, RUNTIME_PROFILES } from "../src/harnesses/registry"',
      'export { SESSION_OPENERS } from "../src/harnesses/registry"',
      'const { RUNTIME_PROFILES: rp } = await import("../src/harnesses/registry")',
      'const so = require("../src/harnesses/registry")["SESSION_OPENERS"]',
      'import { openV1HarnessSession } from "../src/harnesses/registry"',
    ].join("\n")
    expect(findDisallowedOpenerImports("test/sample.test.ts", plantedTest, "test")).toHaveLength(7)

    const cleanTest = [
      'import { canonicalSessionOpenerFor } from "../src/harnesses/registry"',
      'import { wrapV1HarnessEngine, createV1CanonicalClient } from "../src/harnesses/v1-session"',
      'import { RUNTIME_PROFILES } from "../src/harness-profile"',
      '// comments naming openV1HarnessSession and SESSION_OPENERS are ignored',
    ].join("\n")
    expect(findDisallowedOpenerImports("test/sample.test.ts", cleanTest, "test")).toEqual([])
  })
})

describe("locality-boundaries Check 2: typed adapter entry, prototype-safe lookups, and shared-decision parity", () => {
  test("registry removes test-only exports and all registry/UI helpers reject inherited prototype and unknown keys", () => {
    expect(Object.hasOwn(registry, "SESSION_OPENERS")).toBe(false)
    expect(Object.hasOwn(registry, "RUNTIME_PROFILES")).toBe(false)

    const unusedPrepare = () => {
      throw new Error("unused")
    }
    const watcherContext = {
      accountDirFor: () => undefined,
      extraArgsFor: () => undefined,
    }
    const rejectedKeys = [
      "toString",
      "constructor",
      "__proto__",
      "valueOf",
      "hasOwnProperty",
      "freebuff",
      "github-copilot-acp",
      "unknown-harness",
    ] as const

    for (const key of rejectedKeys) {
      expect(registry.canonicalSessionOpenerFor(key, unusedPrepare)).toBeUndefined()
      expect(plugin.canonicalSessionOpenerFor(key, unusedPrepare)).toBeUndefined()
      expect(registry.detachedChildWatcherFor(key, watcherContext)).toBeUndefined()

      const descriptor = harnessUiDescriptor(key)
      expect(typeof descriptor).toBe("object")
      expect(descriptor.harnessId).toBe(key)
      expect(descriptor.glyph).toBe("▸")
      expect(descriptor.defaultAuthKind).toBe("external")
      expect(descriptor.defaultAuthMethod).toBe("external")
      expect(descriptor.showFromSourceOption).toBe(false)
      expect(descriptor.signInMethodTitle).toBe("Vendor CLI session")
      expect(supportsFromSourceUi(key)).toBe(false)
      expect(authKindForHarness(key, true)).toBe("oauth-browser")
      expect(authKindForHarness(key, false)).toBe("external")
      expect(signInMethodTitleFor({ harnessId: key, authKind: "oauth-browser" })).toBe("Vendor CLI OAuth")
      expect(signInMethodTitleFor({ harnessId: key, authKind: "api-key" })).toBe("Harness API key")
      expect(signInMethodTitleFor({ harnessId: key, authKind: "external" })).toBe("Vendor CLI session")
      expect(signInMethodTitleFor({ harnessId: key, authKind: "oauth-personal" })).toBe("Vendor CLI session")
    }
  })

  test("defineHarnessAdapter enforces typed entry and open synthetic HarnessProfile remains cast-free", () => {
    const valid = defineHarnessAdapter({ id: "synthetic-peer", displayName: " Synthetic Peer ", wireProtocol: 2 })
    expect(valid).toEqual({ id: "synthetic-peer", displayName: "Synthetic Peer", wireProtocol: 2 })
    expect(Object.isFrozen(valid)).toBe(true)

    for (const malformed of [
      null,
      "devin",
      { id: "", displayName: "Devin", wireProtocol: 1 },
      { id: "Devin", displayName: "Devin", wireProtocol: 1 },
      { id: "devin", displayName: "   ", wireProtocol: 1 },
      { id: "devin", displayName: "Devin", wireProtocol: 3 },
      { id: "devin", displayName: "Devin", wireProtocol: "1" },
    ]) {
      expect(() => defineHarnessAdapter(malformed)).toThrow(HarnessContractError)
    }

    const synthetic: HarnessProfile = syntheticHostedProfile({ id: "synthetic-custom", name: "Synthetic" })
    expect(synthetic.id).toBe("synthetic-custom")
    expect(synthetic.provider).toBe("synthetic-custom-native")
  })

  test("all built-in profiles declare exhaustive capability and supplyChain decisions without adding runtime keys", () => {
    const profileSources = new Map<string, string>([
      ["src/harnesses/registry.ts", readFileSync(join(ROOT, "src/harnesses/registry.ts"), "utf8")],
      ["src/harnesses/bundles.ts", readFileSync(join(ROOT, "src/harnesses/bundles.ts"), "utf8")],
      ...ACTIVE_HARNESS_IDS.map((id): [string, string] => [
        `src/harnesses/${id}/profile.ts`,
        readFileSync(join(ROOT, `src/harnesses/${id}/profile.ts`), "utf8"),
      ]),
    ])
    const { declarations, violations } = inspectBuiltinCapabilityDeclarations(profileSources, ACTIVE_HARNESS_IDS)
    expect(violations).toEqual([])
    expect(declarations.size).toBe(ACTIVE_HARNESS_IDS.length)

    const assertKeysMatchOmissions = <T extends object>(
      target: T,
      keys: readonly (keyof T & string)[],
      omitted: ReadonlySet<string>,
    ): void => {
      for (const key of keys) {
        const expectedPresent = !omitted.has(key)
        expect(Object.hasOwn(target, key)).toBe(expectedPresent)
        if (expectedPresent) expect(target[key]).not.toBeUndefined()
        else expect(target[key]).toBeUndefined()
      }
    }

    for (const id of ACTIVE_HARNESS_IDS) {
      const profile = REGISTERED_PROFILE_BY_ID[id]
      const declared = declarations.get(id)!
      const omittedCaps = new Set(declared.omittedCapabilities)
      const omittedSupply = new Set(declared.omittedSupplyChain)

      expect(profile.permissionMetadata).toBeDefined()
      assertKeysMatchOmissions(profile, CAPABILITY_DECISION_KEYS, omittedCaps)
      if (!omittedCaps.has("mcpBridge")) {
        expect(Object.hasOwn(profile.mcpBridge!, "toolMeta")).toBe(true)
        expect(profile.mcpBridge?.toolMeta).toBeDefined()
      }

      const supplyChain = profile.supplyChain
      expect(supplyChain).toBeDefined()
      assertKeysMatchOmissions(supplyChain!, SUPPLY_CHAIN_KEYS, omittedSupply)

      expect(isProprietaryClosedCli(id)).toBe(supplyChain!.proprietaryClosedCli ?? false)
      expect(supportsOpenSourceUpdate(id)).toBe(supplyChain!.supportsOpenSourceUpdate ?? false)
      expect(defaultRuntimeVariantFor(id)).toBe(supplyChain!.defaultRuntimeVariant)
    }

    expect(Object.hasOwn(REGISTERED_PROFILE_BY_ID.cursor, "thinkingFacet")).toBe(false)
    expect(REGISTERED_PROFILE_BY_ID.cursor.thinkingFacet).toBeUndefined()
    expect(Object.hasOwn(REGISTERED_PROFILE_BY_ID.antigravity, "defaultOutputLimit")).toBe(false)
    expect(REGISTERED_PROFILE_BY_ID.antigravity.defaultOutputLimit).toBeUndefined()

    const plantedBad = new Map<string, string>([
      [
        "src/harnesses/bundles.ts",
        'import { devinBundle } from "./devin"\nvoid devinBundle\nexport const createHarnessBundleRegistry = (x: unknown) => x\n',
      ],
      [
        "src/harnesses/registry.ts",
        [
          'import { createHarnessBundleRegistry } from "./bundles"',
          'import { aBundle, pA } from "./a"',
          'import { bBundle, pB } from "./b"',
          'import { cBundle, pC } from "./c"',
          'import { dBundle, pD } from "./d"',
          'import { eBundle, pE } from "./e"',
          'import { fBundle, pF } from "./f"',
          'import { undefBundle, pUndef } from "./undef"',
          'import { shadowBundle, pShadow } from "./shadow"',
          'import { fakeBundle, pFake } from "./fake"',
          'import { okBundle, pOk } from "./ok"',
          "const BUILTIN_BUNDLES = [aBundle, bBundle, cBundle, dBundle, eBundle, fBundle, undefBundle, shadowBundle, fakeBundle, okBundle]",
          "const REGISTRY = createHarnessBundleRegistry(BUILTIN_BUNDLES)",
          "export const REGISTERED_PROFILE_BY_ID = Object.freeze({ a: pA, b: pB, c: pC, d: pD, e: pE, f: pF, undef: pUndef, shadow: pShadow, fake: pFake, ok: pOk })",
          "void REGISTRY",
        ].join("\n"),
      ],
      [
        "src/harnesses/a/profile.ts",
        'import type { BuiltinHarnessProfileDeclarationFor } from "../../harness-profile-types"\nexport const pA = { id: "a" }\n',
      ],
      [
        "src/harnesses/b/profile.ts",
        'import type { BuiltinHarnessProfileDeclarationFor } from "../../harness-profile-types"\nexport const pB = { id: "b" } satisfies HarnessProfile\n',
      ],
      [
        "src/harnesses/c/profile.ts",
        'import type { BuiltinHarnessProfileDeclarationFor } from "../../harness-profile-types"\nconst raw = { id: "c" }\nexport const pC = raw satisfies BuiltinHarnessProfileDeclarationFor<"c", "c">\n',
      ],
      [
        "src/harnesses/d/profile.ts",
        'import type { BuiltinHarnessProfileDeclarationFor } from "../../harness-profile-types"\nexport const pD = { id: "d" } satisfies BuiltinHarnessProfileDeclarationFor<"wrong", "d">\n',
      ],
      [
        "src/harnesses/e/profile.ts",
        'import type { BuiltinHarnessProfileDeclarationFor } from "../../harness-profile-types"\nexport const pE = { id: "e" } satisfies BuiltinHarnessProfileDeclarationFor<"e", "e", keyof HarnessCapabilityDecisions>\n',
      ],
      [
        "src/harnesses/f/profile.ts",
        'import type { BuiltinHarnessProfileDeclarationFor } from "../../harness-profile-types"\nexport const pF = { id: "f" } satisfies BuiltinHarnessProfileDeclarationFor<"f", "f", "defaultRank", keyof HarnessSupplyChainPolicy>\n',
      ],
      [
        "src/harnesses/undef/profile.ts",
        'import type { BuiltinHarnessProfileDeclarationFor } from "../../harness-profile-types"\nexport const pUndef = { id: "undef", defaultRank: undefined, supplyChain: { pinnedArchives: undefined } } satisfies BuiltinHarnessProfileDeclarationFor<"undef", "undef", "defaultRank", "pinnedArchives">\n',
      ],
      [
        "src/harnesses/shadow/profile.ts",
        'type BuiltinHarnessProfileDeclarationFor<H, P, C = never, S = never> = Record<string, unknown>\nexport const pShadow = { id: "shadow" } satisfies BuiltinHarnessProfileDeclarationFor<"shadow", "shadow">\n',
      ],
      [
        "src/harnesses/fake/profile.ts",
        'import type { BuiltinHarnessProfileDeclarationFor } from "./fake-profile"\nexport const pFake = { id: "fake" } satisfies BuiltinHarnessProfileDeclarationFor<"fake", "fake">\n',
      ],
      [
        "src/harnesses/ok/profile.ts",
        'import type { BuiltinHarnessProfileDeclarationFor } from "../../harness-profile-types"\nexport const pOk = { id: "ok" } satisfies BuiltinHarnessProfileDeclarationFor<"ok", "ok", "defaultRank", never>\n',
      ],
    ])
    const badCheck = inspectBuiltinCapabilityDeclarations(plantedBad, [
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
      "undef",
      "shadow",
      "fake",
      "ok",
      "missing",
    ])
    expect(badCheck.violations).toEqual([
      "vertical-import-in-bundles:./devin",
      "missing-bundle-registration:missing",
      "missing-registry-entry:missing",
      "shadowed-declaration-type:src/harnesses/fake/profile.ts",
      "shadowed-declaration-type:src/harnesses/shadow/profile.ts",
      "missing-satisfies:a",
      "wrong-satisfies-target:b",
      "non-literal-profile:c",
      "id-mismatch:d",
      "non-literal-omission:e:capabilities",
      "non-literal-omission:f:supplyChain",
      "omitted-key-present:undef:defaultRank",
      "omitted-key-present:undef:pinnedArchives",
      "missing-canonical-declaration-import:src/harnesses/shadow/profile.ts",
      "missing-canonical-declaration-import:src/harnesses/fake/profile.ts",
    ])
    expect(badCheck.declarations.get("ok")).toEqual({ omittedCapabilities: ["defaultRank"], omittedSupplyChain: [] })
  })

  test("shared-decision parity holds across all active seams derived from ACTIVE_HARNESS_IDS and fails on planted drift", () => {
    const unusedPrepare = () => {
      throw new Error("unused")
    }
    const liveSnapshot: SharedDecisionSnapshot = {
      activeIds: ACTIVE_HARNESS_IDS,
      registeredProfileIds: REGISTERED_PROFILES.map((p) => p.id),
      runtimeProfileIds: RUNTIME_PROFILES.map((p) => p.id),
      adapterIds: registry.CANONICAL_HARNESS_ADAPTERS.map((a) => a.id),
      openerAvailable: (id) =>
        registry.canonicalSessionOpenerFor(id, unusedPrepare) !== undefined &&
        plugin.canonicalSessionOpenerFor(id, unusedPrepare) !== undefined,
      uiDescriptorFor: (id) => harnessUiDescriptor(id),
      supportsFromSource: (id) => supportsFromSourceUi(id),
      supportsOpenSource: (id) => supportsOpenSourceUpdate(id),
      foldRuntimeIds: RUNTIME_HARNESS_IDS,
      foldResolutionKeys: Object.keys(HARNESS_ACP_RESOLUTION),
      diagnosticHarnessLabel: (id) => {
        const verdict = classifyDiagnosticFault({
          kind: "acp-protocol-incompatible",
          harness: id,
          harnessLabels: HARNESS_DIAGNOSTIC_LABELS,
        })
        return new URL(verdict.issueUrl).searchParams.get("harness")
      },
    }
    expect(sharedDecisionParityViolations(liveSnapshot)).toEqual([])

    const sampleId = ACTIVE_HARNESS_IDS[0]
    expect(
      sharedDecisionParityViolations({
        ...liveSnapshot,
        adapterIds: liveSnapshot.adapterIds.slice(1),
        openerAvailable: (id) => id !== sampleId && liveSnapshot.openerAvailable(id),
        uiDescriptorFor: (id) =>
          id === sampleId ? { harnessId: id, glyph: "▸" } : liveSnapshot.uiDescriptorFor(id),
        supportsFromSource: (id) =>
          id === sampleId ? !liveSnapshot.supportsOpenSource(id) : liveSnapshot.supportsFromSource(id),
        foldRuntimeIds: liveSnapshot.foldRuntimeIds.slice(1),
        foldResolutionKeys: liveSnapshot.foldResolutionKeys.filter((k) => k !== sampleId),
        diagnosticHarnessLabel: (id) =>
          id === sampleId ? "Multiple / Host Contract" : liveSnapshot.diagnosticHarnessLabel(id),
      }),
    ).toEqual([
      "adapters-mismatch",
      "fold-runtime-ids-mismatch",
      "fold-resolution-keys-mismatch",
      `missing-opener:${sampleId}`,
      `missing-ui-descriptor:${sampleId}`,
      `from-source-parity:${sampleId}`,
      `diagnostic-label:${sampleId}`,
    ])
  })
})

describe("locality-boundaries Check 3: four-neutral-tree zero-vendor-leak & ADR-23A outside-allowlist guard", () => {
  test("all four neutral trees recursively and neutral outside seams carry zero vendor IDs, aliases, imports, regexes, option spellings, or misplaced event parsers", () => {
    const neutralFiles = NEUTRAL_LOCALITY_TREES.flatMap((tree) =>
      walkMatchingFiles(join(ROOT, tree), /\.(?:ts|tsx|mjs)$/, { recursive: true }),
    )
    expect(neutralFiles.length).toBeGreaterThan(0)
    for (const rel of neutralFiles) {
      expect(statSync(join(ROOT, rel)).isFile()).toBe(true)
    }

    const branchViolations = neutralFiles.flatMap((rel) =>
      findVendorBranchViolations(rel, readFileSync(join(ROOT, rel), "utf8")),
    )
    expect(branchViolations).toEqual([])

    const leakTargets = [
      ...neutralFiles,
      "src/harnesses/bundles.ts",
      "src/harness-ui-descriptors.ts",
      "src/host-detect-fold.mjs",
      "bin/hmoc-steward-acp.mjs",
    ]
    const vendorLeaks = leakTargets.flatMap((rel) =>
      findNeutralVendorLeaks(rel, readFileSync(join(ROOT, rel), "utf8")),
    )
    expect(vendorLeaks).toEqual([])

    const prodFiles = new Map<string, string>(
      collectProdFiles().map((rel) => [rel, readFileSync(join(ROOT, rel), "utf8")]),
    )
    expect(findOutsideVerticalImporters(prodFiles)).toEqual([])
  })

  test("planted vendor imports, computed branches, aliases, regexes, option spellings, and event parsers fail while ordinary cursor identifiers, comments, and historical package identities pass", () => {
    const plantedLeaks = [
      'import { devinProfile } from "../harnesses/devin"',
      'const a = "dev" + "in"',
      'const b = `anti${"gravity"}`',
      'const c = "claude_bin"',
      'const d = /agy_acp_server/i',
      'const e = "tool.execution_start"',
      'const f = "mcp__claude__read"',
      'const g = "cursor"',
      'const h = "grok-build"',
      'const i = "freebuffSession"',
      'const j = "devin-acp-lacks-edit-asking-mode"',
      'const k = new RegExp("copilot", "i")',
    ].join("\n")
    const hits = findNeutralVendorLeaks("src/opencode/sample.ts", plantedLeaks)
    expect(hits.length).toBeGreaterThanOrEqual(12)
    for (let line = 1; line <= 12; line += 1) {
      expect(hits.some((entry) => entry.startsWith(`src/opencode/sample.ts:${line}:`)), `expected leak on line ${line}`).toBe(true)
    }

    const cleanNeutral = [
      '// comments naming devin, antigravity, claude-acp, cursor, and github-copilot are ignored',
      "export const advance = (cursor: number): { readonly cursor: number } => ({ cursor: cursor + 1 })",
      'export const pkg = "hivemind-steward-oc-devin"',
      'export const disable = "-hivemind-steward-oc-devin"',
      'export const reason = "the binding\'s consumed cursor proves delivered inputs"',
    ].join("\n")
    expect(findNeutralVendorLeaks("src/opencode/sample.ts", cleanNeutral)).toEqual([])
  })

  test("valid and invalid controls distinguish planted vendor branches from comments, data-driven checks, and anchor lists", () => {
    const planted = [
      'if (id === "devin") return 1',
      'if (provider !== "github-copilot-acp") return 2',
      'if (id == "cursor") return 3',
      'if (id != "claude-acp") return 4',
      'switch (id) { case "antigravity": break }',
      'if (known.has("devin")) return 5',
      'if (["devin", "cursor"].includes(id)) return 6',
      'if (new Set(["antigravity"]).has(id)) return 7',
      'const SPECIAL = new Set(["claude-acp"]); if (SPECIAL.has(id)) return 8',
      'const FROZEN_SET = Object.freeze(new Set(["antigravity"] as const)); if (FROZEN_SET.has(id)) return 9',
      'const AS_CONST = ["devin"] as const; if (AS_CONST.includes(id)) return 10',
      'const SATISFIED = ["cursor"] satisfies readonly string[]; if (SATISFIED.includes(id)) return 11',
      'const FROZEN = Object.freeze(["claude-acp"]); if (FROZEN.includes(id)) return 12',
      'if ((Object.freeze(["antigravity"]) as const satisfies readonly string[]).includes(id)) return 13',
    ].join("\n")
    expect(findVendorBranchViolations("src/core/sample.ts", planted)).toEqual([
      "src/core/sample.ts:1:compare:devin",
      "src/core/sample.ts:2:compare:github-copilot-acp",
      "src/core/sample.ts:3:compare:cursor",
      "src/core/sample.ts:4:compare:claude-acp",
      "src/core/sample.ts:5:case:antigravity",
      "src/core/sample.ts:6:has:devin",
      "src/core/sample.ts:7:includes:devin",
      "src/core/sample.ts:7:includes:cursor",
      "src/core/sample.ts:8:has:antigravity",
      "src/core/sample.ts:9:has:claude-acp",
      "src/core/sample.ts:10:has:antigravity",
      "src/core/sample.ts:11:includes:devin",
      "src/core/sample.ts:12:includes:cursor",
      "src/core/sample.ts:13:includes:claude-acp",
      "src/core/sample.ts:14:includes:antigravity",
    ])

    const clean = [
      '// comments mentioning id === "devin" and case "antigravity": are allowed',
      "export const matches = (profile: { readonly id: string }, id: string): boolean => profile.id === id",
      'let harness = "devin"',
      'const XDG_SUBTREE_TAILS = ["devin", "antigravity", "claude", "cursor", "grok", "copilot", "github-copilot", "codex"] as const',
      'const out = new Set<string>(); for (const tail of XDG_SUBTREE_TAILS) out.add(`/xdg/${tail}`)',
    ].join("\n")
    expect(findVendorBranchViolations("src/core/sample.ts", clean)).toEqual([])
  })
})

describe("locality-boundaries Check 4: single lifecycle owner for engine slot eviction", () => {
  test("real tree allows exactly one direct evictSlot call inside lifecycle.ts evictRuntimeSlot and zero violations across all production code files", () => {
    const prodFiles = collectProdFiles()
    expect(prodFiles).toEqual(expect.arrayContaining(["native-delegate-provider.mjs", "src/opencode/runtime/lifecycle.ts", "src/opencode/runtime/engine-pool.ts"]))
    const violations: string[] = []
    let lifecycleAllowedCalls = -1
    for (const rel of prodFiles) {
      const report = inspectEvictSlotOwnership(rel, readFileSync(join(ROOT, rel), "utf8"))
      violations.push(...report.violations)
      if (rel === "src/opencode/runtime/lifecycle.ts") lifecycleAllowedCalls = report.allowedCalls
      else expect(report.allowedCalls).toBe(0)
    }
    expect(violations).toEqual([])
    expect(lifecycleAllowedCalls).toBe(1)
  })

  test("controls reject direct, optional, aliased, reflective, destructured, for-of, and value import/export bypasses while allowing type-only and prose controls", () => {
    const prologue = [
      "const a = 'evict'; const b = 'Slot'; const k = a + b; const k2 = k;",
      "const R = globalThis.Reflect; const { get } = Reflect; const { get: g } = R;",
      "const desc = Object.getOwnPropertyDescriptor; const { getOwnPropertyDescriptor: gopd } = Object;",
    ]
    const grouped: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["dot", ["await runtime.enginePool.evictSlot(slot, hooks)", "await runtime.enginePool?.evictSlot(slot, hooks)"]],
      ["bracket", [
        'await runtime.enginePool["evictSlot"](slot, hooks)', 'await runtime.enginePool?.["evictSlot"](slot, hooks)',
        "await runtime.enginePool[`evictSlot`](slot, hooks)", 'await runtime.enginePool[`evict${"Slot"}`](slot, hooks)',
        'await runtime.enginePool["evict" + "Slot"](slot, hooks)', "await runtime.enginePool[k2](slot, hooks)",
      ]],
      ["destructure", [
        "const { evictSlot } = runtime.enginePool", "const { evictSlot: e } = runtime.enginePool",
        'const { "evictSlot": s } = runtime.enginePool', "const { [`evictSlot`]: t } = runtime.enginePool",
        "const { [k]: ck } = runtime.enginePool", 'const { ["evict" + "Slot"]: cc } = runtime.enginePool',
        "const { enginePool: { evictSlot: nested } } = runtime", "let fn: unknown; ({ evictSlot: fn } = runtime.enginePool)",
        "([{ evictSlot: fn }] = [runtime.enginePool])", "({ list: [{ evictSlot: fn }] } = holder)",
        "({ enginePool: { evictSlot: fn } = fallback } = runtime)", "for ({ evictSlot: fn } of pools) {}",
        "for ([{ evictSlot: fn }] of [[runtime.enginePool]]) {}",
      ]],
      ["reflect", [
        'Reflect.get(runtime.enginePool, "evictSlot")', 'Reflect["get"](runtime.enginePool, "evictSlot")',
        'Reflect[`get`](runtime.enginePool, "evictSlot")', '(Reflect).get(runtime.enginePool, "evictSlot")',
        '(Reflect.get)(runtime.enginePool, "evictSlot")', 'globalThis.Reflect.get(runtime.enginePool, "evictSlot")',
        'Reflect.get.call(Reflect, runtime.enginePool, "evictSlot")', 'Reflect.get.apply(Reflect, [runtime.enginePool, "evictSlot"])',
        'Reflect.getOwnPropertyDescriptor(runtime.enginePool, "evictSlot")', 'Object.getOwnPropertyDescriptor(runtime.enginePool, "evictSlot")',
        "get(runtime.enginePool, k2)", "g(runtime.enginePool, k)",
        'desc(runtime.enginePool, "evictSlot")', "gopd.call(null, runtime.enginePool, k)",
      ]],
      ["import", ['import { evictSlot } from "./engine-pool"', 'import { evictSlot as impAlias } from "./engine-pool"']],
      ["export", ["export { evictSlot }", "export { evictSlot as expAlias }"]],
    ]
    const cases = grouped.flatMap(([kind, stmts]) => stmts.map((stmt) => [stmt, kind] as const))
    const planted = [...prologue, ...cases.map(([stmt]) => `${stmt};`)].join("\n")
    expect(findDisallowedEvictSlotAccesses("src/opencode/runtime/engine-auth.ts", planted)).toEqual(
      cases.map(([, kind], i) => `src/opencode/runtime/engine-auth.ts:${prologue.length + i + 1}:${kind}:evictSlot`),
    )
    expect(findDisallowedEvictSlotAccesses("gui/sample.jsx", "export const View = ({ p }) => <div onClick={() => p.evictSlot()} />")).toEqual(["gui/sample.jsx:1:dot:evictSlot"])
    expect(findDisallowedEvictSlotAccesses("bin/sample.cjs", 'module.exports = (p) => p["evictSlot"]()')).toEqual(["bin/sample.cjs:1:bracket:evictSlot"])

    const clean = [
      '// runtime.enginePool.evictSlot(slot, hooks) /* pool["evictSlot"] Reflect.get(pool, "evictSlot") */',
      'import type { evictSlot } from "./engine-pool"; import { type evictSlot as EvictType } from "./engine-pool";',
      "export type { evictSlot }; export { type evictSlot as ExportedEvictType };",
      'const note = "only lifecycle.ts may call evictSlot"; const tpl = `use evictRuntimeSlot not evictSlot`;',
      'interface PoolView { evictSlot(slot: unknown): Promise<void> }; type EvictMethod = PoolView["evictSlot"];',
      "declare const ambientPool: { readonly evictSlot: () => Promise<void> }; export const helper = (pool: { evictSlot(): Promise<void> }) => pool;",
    ].join("\n")
    expect(findDisallowedEvictSlotAccesses("src/opencode/runtime/engine-session.ts", clean)).toEqual([])
  })

  test("owner precision enforces exact lifecycle.ts evictRuntimeSlot single direct call and engine-pool.ts internal-only definition", () => {
    const lc = "src/opencode/runtime/lifecycle.ts"
    const ep = "src/opencode/runtime/engine-pool.ts"
    expect(inspectEvictSlotOwnership(lc, "export const evictRuntimeSlot = async (rt: { enginePool: { evictSlot(): Promise<void> } }) => { await rt.enginePool.evictSlot() }")).toEqual({ allowedCalls: 1, violations: [] })
    const lifecycleBad = [
      "export const evictRuntimeSlot = async (rt: { enginePool: { evictSlot(): Promise<void> } }) => {",
      "  await rt.enginePool.evictSlot(); await rt.enginePool.evictSlot();",
      "  const fn = rt.enginePool.evictSlot; const br = rt.enginePool['evictSlot']; return rt.enginePool.evictSlot;",
      "}",
      "const recycleUnresponsiveTransport = async (rt: { enginePool: { evictSlot(): Promise<void> } }) => { await rt.enginePool.evictSlot() }",
    ].join("\n")
    expect(inspectEvictSlotOwnership(lc, lifecycleBad)).toEqual({
      allowedCalls: 2,
      violations: [
        `${lc}:2:duplicate-owner-call:evictSlot`, `${lc}:3:dot:evictSlot`,
        `${lc}:3:bracket:evictSlot`, `${lc}:3:dot:evictSlot`, `${lc}:5:dot:evictSlot`,
      ],
    })
    expect(inspectEvictSlotOwnership(ep, "export interface WorkspaceEnginePool { evictSlot(): Promise<void> }\nexport const createPool = () => { const evictSlot = async () => {}; return { evictSlot } }")).toEqual({ allowedCalls: 0, violations: [] })
    const poolBad = [
      "const evictSlot = async () => {};",
      "void evictSlot(); void (evictSlot).call(null); void evictSlot.apply(null, []); void pool.evictSlot();",
      "export { evictSlot }; export { evictSlot as leaked }; export const evictSlot = async () => {};",
      "export function evictSlot() {} export default evictSlot;",
    ].join("\n")
    expect(inspectEvictSlotOwnership(ep, poolBad)).toEqual({
      allowedCalls: 0,
      violations: [
        `${ep}:2:owner-direct-call:evictSlot`, `${ep}:2:owner-direct-call:evictSlot`, `${ep}:2:owner-direct-call:evictSlot`,
        `${ep}:2:dot:evictSlot`, `${ep}:3:owner-export:evictSlot`, `${ep}:3:owner-export:evictSlot`,
        `${ep}:3:owner-export:evictSlot`, `${ep}:4:owner-export:evictSlot`, `${ep}:4:owner-export:evictSlot`,
      ],
    })
  })
})

describe("locality-boundaries Check 5: injected protection union, binding defaults, diagnostic labels, migration roots, and discovery scope", () => {
  test("full protection union denies sensitive vendor paths even when a harness row is disabled", () => {
    const floor = foreignPermissionFloor("/workspace/app", "linux", registry.ALL_PROTECTED_ANCHORS)
    const sensitivePaths = [
      "/home/alice/.devin/token.json",
      "/home/alice/.antigravity/auth.json",
      "/home/alice/.gemini/oauth_creds.json",
      "/home/alice/.claude/settings.json",
      "/home/alice/.claude.json",
      "/home/alice/.cursor/auth.json",
      "/home/alice/.grok/session.json",
      "/home/alice/.copilot/hosts.json",
      "/home/alice/.config/github-copilot/apps.json",
    ] as const
    for (const target of sensitivePaths) {
      const verdict = decideProtectedAnchor({
        rules: [],
        floor,
        action: "read",
        resources: [target],
      })
      expect(verdict?.effect, `expected protected-anchor ask/deny for ${target}`).not.toBe("allow")
      expect(verdict?.reason, `expected protected-anchor reason for ${target}`).toBe("protected-anchor")
    }
  })

  test("unknown diagnostic harness label falls back to Multiple / Host Contract while injected labels format known harnesses", () => {
    const unknown = classifyDiagnosticFault({
      kind: "acp-protocol-incompatible",
      harness: "mystery-harness",
      harnessLabels: HARNESS_DIAGNOSTIC_LABELS,
    })
    expect(new URL(unknown.issueUrl).searchParams.get("harness")).toBe("Multiple / Host Contract")

    const unlabelled = classifyDiagnosticFault({
      kind: "acp-protocol-incompatible",
      harness: "devin",
    })
    expect(new URL(unlabelled.issueUrl).searchParams.get("harness")).toBe("Multiple / Host Contract")
  })

  test("binding reader injects legacy default harness, ignores freebuffSession, and rejects corrupt present records", () => {
    expect(BINDING_COMPATIBILITY).toEqual({
      missingHarnessDefault: "devin",
      ignoredSessionKey: "freebuffSession",
    })
    const legacy = readSessionBindingDocument({
      version: 1,
      childSessionID: "ses_1",
      foreignSessionID: "fs_1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
    })
    expect(legacy.kind).toBe("ok")
    if (legacy.kind === "ok" && legacy.binding.kind === "owned-trajectory") {
      expect(legacy.binding.harness).toBe("devin")
    }

    const ignoredFreebuff = readSessionBindingDocument({
      version: 1,
      childSessionID: "ses_1",
      foreignSessionID: "fs_1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      freebuffSession: { sessionId: "fb_1" },
    })
    expect(ignoredFreebuff.kind).toBe("ok")

    const corruptFreebuff = readSessionBindingDocument({
      version: 1,
      childSessionID: "ses_1",
      foreignSessionID: "fs_1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      freebuffSession: "not-a-record",
    })
    expect(corruptFreebuff).toEqual({ kind: "corrupt" })

    const corrupt = readSessionBindingDocument({ version: 1, childSessionID: 123 })
    expect(corrupt).toEqual({ kind: "corrupt" })
  })

  test("plugin ID migration includes injected managed roots from registry without hardcoding vendor dirs in core", () => {
    expect(registry.ALL_MANAGED_MIGRATION_ROOTS).toContain("antigravity-acp")
    const plan = planPluginIdMigration({
      legacyRootExists: true,
      existingReceipt: undefined,
      legacyEntries: [
        { relativePath: "antigravity-acp/1.4.3/agy_acp_server.par", kind: "file", mode: 0o755 },
        { relativePath: "unrecognized-dir/foo.txt", kind: "file", mode: 0o644 },
      ],
      existingTargetPaths: new Set(),
      managedMigrationRoots: registry.ALL_MANAGED_MIGRATION_ROOTS,
    })
    expect(plan.files.map((f) => f.relativePath)).toEqual(["antigravity-acp/1.4.3/agy_acp_server.par"])
    expect(plan.ignoredEntries).toEqual(["unrecognized-dir/foo.txt"])
  })

  test("coordinated discovery separates provider-catalog vs workspace-observation scope and reports interrupted refresh cleanly", async () => {
    const abort = new AbortController()
    abort.abort(new Error("caller interrupted"))
    const aborted = await runCoordinatedDiscovery({
      scopeKind: "provider-catalog",
      signal: abort.signal,
      storage: { get: async () => undefined, set: async () => undefined },
      evidenceKey: (harness) => `catalog-evidence/${harness}`,
      discoveryKey: (harness) => `catalog-discovery/${harness}`,
      boundTimeout: (ms) => (typeof ms === "number" ? ms : 1000),
      parseEvidence: () => undefined,
      probeCandidate: async () => ({
        outcome: "failed",
        teardown: "not-spawned",
        detail: "should not run",
      }),
      candidates: [
        {
          harness: "synthetic-a",
          acpBinary: { path: "/bin/synth", version: "1.0.0" },
          authEpoch: 1,
          cwd: "/workspace/a",
        },
      ],
    })
    expect(aborted).toHaveLength(1)
    expect(aborted[0]?.receipt?.outcome).toBe("failed")
    expect(aborted[0]?.receipt?.detail).toContain("caller interrupted")
  })
})
