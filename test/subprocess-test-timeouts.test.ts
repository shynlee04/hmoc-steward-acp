import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import ts from "typescript"

const ROOT = join(import.meta.dirname, "..")
const IS_PRIVATE_CHECKOUT = existsSync(join(ROOT, ".publicignore"))

export const TEST_SCAN_ROOTS: ReadonlyArray<{ dir: string; ext: RegExp }> = [
  { dir: "test", ext: /\.test\.(?:ts|tsx|mjs|mts|cjs)$/ },
]

const CHILD_PROCESS_SPECIFIERS = new Set(["node:child_process", "child_process"])
const BUN_SPAWN_MEMBERS = new Set(["spawn", "spawnSync"])
const TEST_RUNNERS = new Set(["test", "it"])
const INVALID_TIMEOUT_IDENTIFIERS = new Set(["undefined", "NaN", "Infinity"])

function listTestFiles(dir: string, ext: RegExp): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listTestFiles(full, ext))
    else if (entry.isFile() && ext.test(entry.name)) out.push(full)
  }
  return out.sort()
}

export function scanTestFiles(): Array<{ rel: string; code: string }> {
  return TEST_SCAN_ROOTS.flatMap(({ dir, ext }) => listTestFiles(resolve(dir), ext)).map((file) => ({
    rel: relative(resolve(), file).replace(/\\/g, "/"),
    code: readFileSync(file, "utf8"),
  }))
}

export function isValidTimeoutArg(arg: ts.Expression | undefined): boolean {
  if (!arg) return false
  if (ts.isNumericLiteral(arg)) {
    const value = Number(arg.text)
    return Number.isFinite(value) && value > 0
  }
  if (ts.isIdentifier(arg)) {
    return !INVALID_TIMEOUT_IDENTIFIERS.has(arg.text)
  }
  if (ts.isPropertyAccessExpression(arg)) {
    return ts.isIdentifier(arg.expression) && !INVALID_TIMEOUT_IDENTIFIERS.has(arg.name.text)
  }
  if (ts.isObjectLiteralExpression(arg)) {
    return arg.properties.some((prop) => {
      if (ts.isPropertyAssignment(prop)) {
        const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : ""
        return name === "timeout" && isValidTimeoutArg(prop.initializer)
      }
      if (ts.isShorthandPropertyAssignment(prop)) {
        return prop.name.text === "timeout"
      }
      return false
    })
  }
  return false
}

function matchTestCall(node: ts.CallExpression): string | null {
  const callee = node.expression
  if (ts.isIdentifier(callee) && TEST_RUNNERS.has(callee.text) && node.arguments.length >= 2) {
    return callee.text
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    TEST_RUNNERS.has(callee.expression.text) &&
    callee.name.text !== "each" &&
    node.arguments.length >= 2
  ) {
    return `${callee.expression.text}.${callee.name.text}`
  }
  if (
    ts.isCallExpression(callee) &&
    ts.isPropertyAccessExpression(callee.expression) &&
    ts.isIdentifier(callee.expression.expression) &&
    TEST_RUNNERS.has(callee.expression.expression.text) &&
    callee.expression.name.text === "each" &&
    node.arguments.length >= 2
  ) {
    return `${callee.expression.expression.text}.each(...)`
  }
  return null
}

export function scanSubprocessTestTimeouts(files: ReadonlyArray<{ rel: string; code: string }>): string[] {
  const violations: string[] = []
  for (const { rel, code } of files) {
    const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, kind)
    let hasSubprocessDriver = false
    const untimedCalls: Array<{ line: number; call: string }> = []
    let totalTestCalls = 0

    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        CHILD_PROCESS_SPECIFIERS.has(node.moduleSpecifier.text)
      ) {
        hasSubprocessDriver = true
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteral(node.moduleReference.expression) &&
        CHILD_PROCESS_SPECIFIERS.has(node.moduleReference.expression.text)
      ) {
        hasSubprocessDriver = true
      } else if (ts.isCallExpression(node)) {
        const firstArg = node.arguments[0]
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
        const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === "require"
        if (
          (isDynamicImport || isRequireCall) &&
          firstArg &&
          ts.isStringLiteral(firstArg) &&
          CHILD_PROCESS_SPECIFIERS.has(firstArg.text)
        ) {
          hasSubprocessDriver = true
        }
        const testCall = matchTestCall(node)
        if (testCall !== null) {
          totalTestCalls += 1
          if (!isValidTimeoutArg(node.arguments[2])) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
            untimedCalls.push({ line: line + 1, call: testCall })
          }
        }
      } else if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Bun" &&
        BUN_SPAWN_MEMBERS.has(node.name.text)
      ) {
        hasSubprocessDriver = true
      } else if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Bun" &&
        ts.isStringLiteral(node.argumentExpression) &&
        BUN_SPAWN_MEMBERS.has(node.argumentExpression.text)
      ) {
        hasSubprocessDriver = true
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer &&
        ts.isIdentifier(node.initializer) &&
        node.initializer.text === "Bun"
      ) {
        for (const el of node.name.elements) {
          const prop =
            el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : ts.isIdentifier(el.name)
                ? el.name.text
                : ""
          if (BUN_SPAWN_MEMBERS.has(prop)) hasSubprocessDriver = true
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(sf)
    if (!hasSubprocessDriver) continue
    if (totalTestCalls === 0) {
      violations.push(`${rel}: subprocess-driving test file declares no test(...) calls`)
      continue
    }
    for (const { line, call } of untimedCalls) {
      violations.push(`${rel}:${line}: ${call} in subprocess-driving test file is missing an explicit per-test timeout`)
    }
  }
  return violations
}

describe("subprocess-driving test timeout detector (REL-10)", () => {
  test("declares test/** scan coverage and requires explicit per-test timeouts on every subprocess-driving test file", () => {
    const files = scanTestFiles()
    const rels = files.map((f) => f.rel)
    const publicExpected = [
      "test/installer-independence.test.ts",
      "test/secret-scanner.test.ts",
      "test/installer-envelope.test.ts",
      "test/packed-payload-smoke.test.ts",
    ]
    const privateExpected = [
      "test/release-pipeline.test.ts",
      "test/public-export-boundary.test.ts",
      "test/development-baseline.test.ts",
      "test/local-build.test.ts",
      "test/release-packed-payload.test.ts",
      "test/private-workflows.test.ts",
    ]
    const expectedList = IS_PRIVATE_CHECKOUT
      ? [...publicExpected, ...privateExpected]
      : publicExpected
    for (const expected of expectedList) {
      expect(rels).toContain(expected)
    }
    expect(scanSubprocessTestTimeouts(files)).toEqual([])
  })

  test("catches planted subprocess-driving tests missing or having invalid explicit per-test timeouts and accepts timed or non-subprocess controls", () => {
    const plantedBad = [
      {
        rel: "test/planted-cp-import.test.ts",
        code: `import { spawnSync } from "node:child_process"\ntest("unbounded cp", () => { spawnSync("true") })\n`,
      },
      {
        rel: "test/planted-bare-cp-require.test.ts",
        code: `const cp = require("child_process")\nit("unbounded require", () => { cp.execFileSync("true") })\n`,
      },
      {
        rel: "test/planted-dynamic-cp.test.ts",
        code: `test.each([1])("unbounded dynamic %d", async () => { await import("node:child_process") })\n`,
      },
      {
        rel: "test/planted-bun-spawn.test.ts",
        code: `test("unbounded Bun.spawn", () => { Bun.spawn(["true"]) })\n`,
      },
      {
        rel: "test/planted-bun-spawnsync.test.ts",
        code: `it("unbounded Bun.spawnSync", () => { Bun.spawnSync(["true"]) })\n`,
      },
      {
        rel: "test/planted-bun-bracket.test.ts",
        code: `test("unbounded Bun['spawnSync']", () => { Bun["spawnSync"](["true"]) })\n`,
      },
      {
        rel: "test/planted-bun-destructure.test.ts",
        code: `const { spawnSync } = Bun\ntest("unbounded destructured Bun.spawnSync", () => { spawnSync(["true"]) })\n`,
      },
      {
        rel: "test/planted-undefined-timeout.test.ts",
        code: `import { spawnSync } from "node:child_process"\ntest("undefined timeout", () => { spawnSync("true") }, undefined)\n`,
      },
      {
        rel: "test/planted-nan-timeout.test.ts",
        code: `import { spawnSync } from "node:child_process"\ntest("NaN timeout", () => { spawnSync("true") }, NaN)\n`,
      },
      {
        rel: "test/planted-null-timeout.test.ts",
        code: `import { spawnSync } from "node:child_process"\ntest("null timeout", () => { spawnSync("true") }, null as unknown as number)\n`,
      },
      {
        rel: "test/planted-zero-timeout.test.ts",
        code: `import { spawnSync } from "node:child_process"\ntest("zero timeout", () => { spawnSync("true") }, 0)\n`,
      },
      {
        rel: "test/planted-negative-timeout.test.ts",
        code: `import { spawnSync } from "node:child_process"\ntest("negative timeout", () => { spawnSync("true") }, -5000)\n`,
      },
      {
        rel: "test/planted-string-timeout.test.ts",
        code: `import { spawnSync } from "node:child_process"\ntest("string timeout", () => { spawnSync("true") }, "15000" as unknown as number)\n`,
      },
      {
        rel: "test/planted-empty-options.test.ts",
        code: `import { spawnSync } from "node:child_process"\ntest("empty options", () => { spawnSync("true") }, {})\n`,
      },
      {
        rel: "test/planted-retry-only-options.test.ts",
        code: `import { spawnSync } from "node:child_process"\ntest("retry without timeout", () => { spawnSync("true") }, { retry: 2 })\n`,
      },
      {
        rel: "test/planted-no-tests.test.ts",
        code: `import { spawnSync } from "node:child_process"\nspawnSync("true")\n`,
      },
    ]
    for (const sample of plantedBad) {
      expect(
        scanSubprocessTestTimeouts([sample]).length,
        `expected violation for ${sample.rel}`,
      ).toBeGreaterThanOrEqual(1)
    }

    const plantedGood = [
      {
        rel: "test/good-named-constant.test.ts",
        code: `import { spawnSync } from "node:child_process"\nimport { INSTALLER_TIMEOUT_MS } from "./support/timeouts"\ntest("bounded with constant", () => { spawnSync("true") }, INSTALLER_TIMEOUT_MS)\n`,
      },
      {
        rel: "test/good-each-constant.test.ts",
        code: `import { LOCAL_BUILD_TIMEOUT_MS } from "./support/timeouts"\ntest.each([1, 2])("bounded each %d", () => { Bun.spawnSync(["true"]) }, LOCAL_BUILD_TIMEOUT_MS)\n`,
      },
      {
        rel: "test/good-options-timeout.test.ts",
        code: `import { execFileSync } from "node:child_process"\nit("bounded options", () => { execFileSync("true") }, { timeout: 15_000 })\n`,
      },
      {
        rel: "test/good-property-access-timeout.test.ts",
        code: `import { spawnSync } from "node:child_process"\nconst BUDGETS = { DEFAULT: 10_000 }\ntest("bounded member expression", () => { spawnSync("true") }, BUDGETS.DEFAULT)\n`,
      },
      {
        rel: "test/good-no-subprocess.test.ts",
        code: `test("pure unit test", () => { const s = "node:child_process Bun.spawnSync"; expect(s.length).toBeGreaterThan(0) })\n`,
      },
    ]
    expect(scanSubprocessTestTimeouts(plantedGood)).toEqual([])
  })
})
