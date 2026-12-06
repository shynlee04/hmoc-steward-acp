import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, normalize, relative } from "node:path"
import ts from "typescript"

// MH-28/P-7+S-2: the boundary detector is a tested unit, not just a scan.
// Planted violations must fail, clean controls must pass, and the common
// evasion shapes (dynamic import with spacing/comments, require, re-export,
// multi-line import specifiers, bare side-effect import) must be caught.
// Honest scope: `.ts`/`.tsx` under `src/delegation` and the remaining
// non-delegation `src` leaves — neither ships `.mjs`, and root scripts/bin/
// are outside this boundary's claim. A revived `src/hosted/` subtree is
// rejected as unowned by the AST ownership gate in feature-boundaries.
// Paths assembled at runtime (`"../" + "delegation/x"`) are undetectable at
// line level and are a documented limitation, not a silently-passed gap.

// A specifier targets the forbidden subtree when its path contains a
// `/<boundary>/` segment or names the boundary directory itself.
const specifierTargeting = (boundary: string) => `["'][^"']*\\/${boundary}(?:\\/[^"']*)?["']`

const violationPattern = (boundary: string) =>
  new RegExp(
    [
      // `... from "<spec>"` — static import or re-export, including
      // multi-line specifiers (the `from` clause line is self-sufficient).
      `from\\s*${specifierTargeting(boundary)}`,
      // `import(...)`, tolerating whitespace and block-comment stuffing.
      `import\\s*\\(\\s*(?:/\\*[^*]*\\*/\\s*)*${specifierTargeting(boundary)}`,
      // `require("<spec>")`.
      `require\\s*\\(\\s*${specifierTargeting(boundary)}`,
      // Bare side-effect `import "<spec>"`.
      `import\\s*${specifierTargeting(boundary)}`,
    ].join("|"),
  )

export function importBoundaryViolations(content: string, boundary: string): string[] {
  const pattern = violationPattern(boundary)
  return content.split("\n").filter((line) => pattern.test(line))
}

function collectSourceFiles(dir: string): string[] {
  const results: string[] = []
  const entries = readdirSync(dir)
  for (const entry of entries) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(full))
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      results.push(full)
    }
  }
  return results
}

describe("architecture-boundaries detector controls", () => {
  test("planted static/dynamic/require/re-export violations are all caught", () => {
    const planted = [
      `import { serve } from "../delegation/server"`,
      `import type { Lane } from "../../delegation/native-delegation"`,
      `const m = await import("../delegation/server.js")`,
      `const m = await import ( /* evasion */ "../delegation/server" )`,
      `const s = require("../delegation/server")`,
      `export { serve } from "../delegation/server"`,
      `export * from "../delegation/index"`,
      `import "../delegation/side-effect"`,
      `} from "../delegation/multiline-tail"`, // multi-line import tail
    ].join("\n")
    const violations = importBoundaryViolations(planted, "delegation")
    expect(violations.length).toBe(9)
  })

  test("valid controls pass — shared seam, siblings, builtins and bare strings", () => {
    const clean = [
      `import { findCatalogFacet } from "../acp-session-core"`,
      `import { laneFor } from "./lane"`,
      `import { readFileSync } from "node:fs"`,
      `const note = "delegation boundary keeps hosted separate"`, // prose mention
      `const template = \`\${x}/delegation/not-an-import\``, // assembled string, documented limitation
      `// imports from ../delegation/ would violate the boundary`, // comment
      `const loader = async (p: string) => import(p)`, // dynamic non-literal
    ].join("\n")
    expect(importBoundaryViolations(clean, "delegation")).toEqual([])
  })

  test("evasion: comment-stuffed and spaced dynamic imports do not slip", () => {
    const evasive = [
      `import(/* c1 */ /* c2 */ "../delegation/server")`,
      `import  ("../delegation/server")`,
      `import\t("../delegation/server")`,
    ].join("\n")
    expect(importBoundaryViolations(evasive, "delegation").length).toBe(3)
  })
})

describe("architecture-boundaries protocol tier", () => {
  test("src/protocol reaches no core, delegation, harnesses or opencode source", () => {
    const protocolFiles = collectSourceFiles(join(process.cwd(), "src", "protocol"))
    expect(protocolFiles.length).toBeGreaterThan(0)
    const violations: Array<{ file: string; line: string }> = []
    for (const file of protocolFiles) {
      const content = readFileSync(file, "utf8")
      for (const boundary of ["core", "delegation", "harnesses", "opencode"]) {
        for (const line of importBoundaryViolations(content, boundary)) violations.push({ file, line })
      }
    }
    expect(violations).toEqual([])
  })

  test("planted protocol reaches are caught while protocol siblings and the v2 SDK pass", () => {
    const planted = [
      `import type { Evidence } from "../core/catalog-evidence"`,
      `import { adapter } from "../wire-dialect"`,
      `import { lane } from "../harnesses/devin"`,
      `const laneIn = await import("../delegation/native-delegation")`,
      `import { host } from "../opencode/host"`,
    ].join("\n")
    expect(importBoundaryViolations(planted, "core").length).toBe(1)
    expect(importBoundaryViolations(planted, "wire-dialect").length).toBe(1)
    expect(importBoundaryViolations(planted, "harnesses").length).toBe(1)
    expect(importBoundaryViolations(planted, "delegation").length).toBe(1)
    expect(importBoundaryViolations(planted, "opencode").length).toBe(1)

    const clean = [
      `import { classify } from "./canonical"`,
      `import { adapter } from "../protocol/canonical"`,
      `import { client } from "@agentclientprotocol/sdk/experimental/v2"`,
      `export type { CanonicalSessionUpdate } from "./canonical"`,
    ].join("\n")
    for (const boundary of ["core", "wire-dialect", "delegation", "harnesses", "opencode"]) {
      expect(importBoundaryViolations(clean, boundary)).toEqual([])
    }
  })
})

describe("architecture-boundaries real tree", () => {
  test("non-delegation src leaves must not reach delegation internals (.ts/.tsx scope)", () => {
    const leafFiles = collectSourceFiles(join(process.cwd(), "src")).filter(
      (file) => !file.includes(`${join("src", "delegation")}`),
    )

    const leafViolations: Array<{ file: string; line: string }> = []
    for (const file of leafFiles) {
      for (const line of importBoundaryViolations(readFileSync(file, "utf8"), "delegation")) {
        leafViolations.push({ file, line })
      }
    }

    expect(leafViolations).toEqual([])
  })
})

const REPO_ROOT = join(import.meta.dirname, "..")
const PRODUCTION_ROOT_ENTRIES = ["index.ts", "tui.tsx", "native-delegate-provider.mjs"] as const
const PRODUCTION_ROOT_ENTRY_SET = new Set<string>(PRODUCTION_ROOT_ENTRIES)

const isProductionPath = (rel: string): boolean =>
  rel.startsWith("src/") || rel.startsWith("bin/") || PRODUCTION_ROOT_ENTRY_SET.has(rel)

// Explicit minimal allowlist for value exports re-exported via `src/opencode/native-inputs.ts`
// with no separate production importer outside their owning module:
// - `classifyDivergence`, `readResumeControl`, `FOLDED_INPUT_ID`: public pure-policy,
//   boundary-decoder, and contract-regex seams exercised directly by unit suites.
// `src/opencode/native-subagent-format.ts` and `src/opencode/foreign-subagent-replay.ts`
// carry zero allowlisted entries.
const DEAD_EXPORT_PUBLIC_ALLOWLIST = new Set<string>([
  "src/opencode/inputs/delivery.ts#classifyDivergence",
  "src/opencode/inputs/stamp.ts#readResumeControl",
  "src/opencode/inputs/wire-text.ts#FOLDED_INPUT_ID",
])

type ProductionUsage =
  | { readonly from: string; readonly kind: "import"; readonly importedName: string }
  | {
      readonly from: string
      readonly kind: "reexport"
      readonly importedName: string
      readonly exportedAs: string
    }

const scriptKindFor = (rel: string): ts.ScriptKind =>
  rel.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : rel.endsWith(".mjs") || rel.endsWith(".js")
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false)

const collectBindingNames = (name: ts.BindingName, out: string[]): void => {
  if (ts.isIdentifier(name)) {
    out.push(name.text)
    return
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) collectBindingNames(el.name, out)
  }
}

const extractValueExports = (rel: string, source: string): string[] => {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKindFor(rel))
  const names: string[] = []
  for (const stmt of file.statements) {
    if (hasModifier(stmt, ts.SyntaxKind.DeclareKeyword)) continue
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      names.push("default")
    } else if (ts.isFunctionDeclaration(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) names.push("default")
      else if (stmt.name !== undefined) names.push(stmt.name.text)
    } else if (ts.isClassDeclaration(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) names.push("default")
      else if (stmt.name !== undefined) names.push(stmt.name.text)
    } else if (ts.isEnumDeclaration(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      names.push(stmt.name.text)
    } else if (ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, names)
    } else if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      stmt.moduleSpecifier === undefined &&
      stmt.exportClause !== undefined &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        if (!el.isTypeOnly) names.push(el.name.text)
      }
    }
  }
  return names
}

const resolveRelativeModule = (
  fromRel: string,
  spec: string,
  knownFiles: ReadonlyMap<string, string>,
): string | undefined => {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined
  const base = normalize(join(dirname(fromRel), spec)).replaceAll("\\", "/")
  const candidates = /\.(ts|tsx|js|mjs)$/.test(base)
    ? [base, base.replace(/\.(js|mjs)$/, ".ts"), base.replace(/\.(js|mjs)$/, ".tsx")]
    : [`${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.tsx`]
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate
  }
  return undefined
}

const collectProductionUsages = (
  files: ReadonlyMap<string, string>,
): Map<string, ProductionUsage[]> => {
  const usagesByTarget = new Map<string, ProductionUsage[]>()
  const push = (target: string, usage: ProductionUsage): void => {
    const list = usagesByTarget.get(target)
    if (list !== undefined) list.push(usage)
    else usagesByTarget.set(target, [usage])
  }

  for (const [rel, source] of files) {
    if (!isProductionPath(rel)) continue
    const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKindFor(rel))
    for (const stmt of file.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        stmt.importClause !== undefined &&
        !stmt.importClause.isTypeOnly &&
        ts.isStringLiteralLike(stmt.moduleSpecifier)
      ) {
        const target = resolveRelativeModule(rel, stmt.moduleSpecifier.text, files)
        if (target === undefined) continue
        if (stmt.importClause.name !== undefined) {
          push(target, { from: rel, kind: "import", importedName: "default" })
        }
        const bindings = stmt.importClause.namedBindings
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (el.isTypeOnly) continue
            const importedName = el.propertyName !== undefined ? el.propertyName.text : el.name.text
            push(target, { from: rel, kind: "import", importedName })
          }
        } else if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
          push(target, { from: rel, kind: "import", importedName: "*" })
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        !stmt.isTypeOnly &&
        stmt.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(stmt.moduleSpecifier)
      ) {
        const target = resolveRelativeModule(rel, stmt.moduleSpecifier.text, files)
        if (target === undefined) continue
        if (stmt.exportClause === undefined) {
          push(target, { from: rel, kind: "reexport", importedName: "*", exportedAs: "*" })
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          push(target, {
            from: rel,
            kind: "reexport",
            importedName: "*",
            exportedAs: stmt.exportClause.name.text,
          })
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            if (el.isTypeOnly) continue
            const importedName = el.propertyName !== undefined ? el.propertyName.text : el.name.text
            push(target, { from: rel, kind: "reexport", importedName, exportedAs: el.name.text })
          }
        }
      }
    }
    const visitDynamic = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length > 0 &&
        ts.isStringLiteralLike(node.arguments[0]!)
      ) {
        const target = resolveRelativeModule(rel, node.arguments[0]!.text, files)
        if (target !== undefined) push(target, { from: rel, kind: "import", importedName: "*" })
      }
      ts.forEachChild(node, visitDynamic)
    }
    visitDynamic(file)
  }
  return usagesByTarget
}

const hasProductionConsumer = (
  originRel: string,
  currentRel: string,
  exportName: string,
  usagesByTarget: ReadonlyMap<string, readonly ProductionUsage[]>,
  visited: Set<string>,
): boolean => {
  const key = `${currentRel}#${exportName}`
  if (visited.has(key)) return false
  visited.add(key)
  for (const usage of usagesByTarget.get(currentRel) ?? []) {
    if (usage.from === originRel) continue
    if (usage.importedName !== exportName && usage.importedName !== "*") continue
    if (usage.kind === "import") return true
    const nextName = usage.exportedAs === "*" ? exportName : usage.exportedAs
    if (hasProductionConsumer(originRel, usage.from, nextName, usagesByTarget, visited)) return true
  }
  return false
}

const findDeadValueExports = (
  productionFiles: ReadonlyMap<string, string>,
  targetModules: readonly string[],
  allowlist: ReadonlySet<string> = new Set(),
): string[] => {
  const usagesByTarget = collectProductionUsages(productionFiles)
  const dead: string[] = []
  for (const rel of targetModules) {
    const source = productionFiles.get(rel)
    if (source === undefined) {
      dead.push(`${rel}#<missing-module>`)
      continue
    }
    for (const exportName of extractValueExports(rel, source)) {
      const id = `${rel}#${exportName}`
      if (allowlist.has(id)) continue
      if (!hasProductionConsumer(rel, rel, exportName, usagesByTarget, new Set())) {
        dead.push(id)
      }
    }
  }
  return dead.sort()
}

const loadProductionFiles = (root: string): Map<string, string> => {
  const files = new Map<string, string>()
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (/\.(ts|tsx|mjs)$/.test(entry.name)) {
        const rel = relative(root, abs).replaceAll("\\", "/")
        files.set(rel, readFileSync(abs, "utf8"))
      }
    }
  }
  for (const entry of PRODUCTION_ROOT_ENTRIES) {
    const abs = join(root, entry)
    if (existsSync(abs)) files.set(entry, readFileSync(abs, "utf8"))
  }
  walk(join(root, "src"))
  walk(join(root, "bin"))
  return files
}

describe("CS-REF-02 / CS-ARCH-02 dead and test-only value export guard", () => {
  test("every value export in src/opencode/inputs/*.ts, native-subagent-format.ts, and foreign-subagent-replay.ts has a real production consumer", () => {
    const prodFiles = loadProductionFiles(REPO_ROOT)
    const inputModules = [...prodFiles.keys()]
      .filter((rel) => rel.startsWith("src/opencode/inputs/") && rel.endsWith(".ts"))
      .sort()
    expect(inputModules.length).toBeGreaterThanOrEqual(5)
    const targets = [
      ...inputModules,
      "src/opencode/native-subagent-format.ts",
      "src/opencode/foreign-subagent-replay.ts",
    ]
    expect(findDeadValueExports(prodFiles, targets, DEAD_EXPORT_PUBLIC_ALLOWLIST)).toEqual([])
  })

  test("planted dead, barrel-only, and type-only-imported value exports fail while real direct and barrel production consumers pass", () => {
    const virtualProd = new Map<string, string>([
      [
        "src/opencode/inputs/wire-text.ts",
        [
          "export type ConsumedKind = 'user' | 'other'",
          "export interface ConsumedRow { readonly id: string }",
          "export const classifyContextType = (v: string): ConsumedKind => v === 'user' ? 'user' : 'other'",
          "export const onlyTypeImported = 42",
          "export const usedViaBarrel = (v: string): string => v.trim()",
        ].join("\n"),
      ],
      [
        "src/opencode/native-inputs.ts",
        'export * from "./inputs/wire-text"\n',
      ],
      [
        "src/opencode/native-subagent-format.ts",
        [
          "export const isForeignChildPromptID = (id: string): boolean => id.startsWith('msg_fsub')",
          "export const usedDirectly = (id: string): string => id",
          "export const usedThroughBarrel = (id: string): string => id.toLowerCase()",
        ].join("\n"),
      ],
      [
        "src/opencode/native-subagent-children.ts",
        [
          'import { usedDirectly } from "./native-subagent-format"',
          'export { isForeignChildPromptID, usedThroughBarrel } from "./native-subagent-format"',
          "export const run = (id: string): string => usedDirectly(id)",
        ].join("\n"),
      ],
      [
        "src/opencode/runtime/admission.ts",
        [
          'import type { onlyTypeImported } from "../native-inputs"',
          'import { usedViaBarrel } from "../native-inputs"',
          'import { usedThroughBarrel } from "../native-subagent-children"',
          "export type Mirror = typeof onlyTypeImported",
          "export const check = (v: string): string => usedThroughBarrel(usedViaBarrel(v))",
        ].join("\n"),
      ],
      [
        "test/test-only-consumer.test.ts",
        [
          'import { classifyContextType } from "../src/opencode/native-inputs"',
          'import { isForeignChildPromptID } from "../src/opencode/native-subagent-children"',
          "void classifyContextType",
          "void isForeignChildPromptID",
        ].join("\n"),
      ],
    ])

    const targets = [
      "src/opencode/inputs/wire-text.ts",
      "src/opencode/native-subagent-format.ts",
    ]
    // `classifyContextType` has zero production consumers; `isForeignChildPromptID` is only
    // re-exported by the barrel with zero production importers; `onlyTypeImported` is only
    // referenced via `import type` — all three must fail, while `usedDirectly`,
    // `usedViaBarrel`, `usedThroughBarrel`, and type/interface exports pass.
    expect(findDeadValueExports(virtualProd, targets)).toEqual([
      "src/opencode/inputs/wire-text.ts#classifyContextType",
      "src/opencode/inputs/wire-text.ts#onlyTypeImported",
      "src/opencode/native-subagent-format.ts#isForeignChildPromptID",
    ])

    // Valid good control: every value export consumed by a real production caller passes cleanly.
    const cleanProd = new Map<string, string>([
      [
        "src/opencode/foreign-subagent-replay.ts",
        [
          "export interface ReplayEvent { readonly kind: 'delta' }",
          "export const createReplayChannel = (): ReplayEvent => ({ kind: 'delta' })",
        ].join("\n"),
      ],
      [
        "src/opencode/native-subagent-children.ts",
        'import { createReplayChannel } from "./foreign-subagent-replay"\nexport const boot = () => createReplayChannel()\n',
      ],
    ])
    expect(findDeadValueExports(cleanProd, ["src/opencode/foreign-subagent-replay.ts"])).toEqual([])
  })
})
