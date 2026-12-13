import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, normalize } from "node:path"
import ts from "typescript"

const ROOT = join(import.meta.dirname, "..", "..")
const PROTOCOL = join(ROOT, "src", "protocol")

const REQUIRED_MODULES = [
  "src/protocol/canonical.ts",
  "src/protocol/v1-translator.ts",
  "src/core/harness-contract.ts",
] as const
const PREVIEW_MODULES = [
  "src/protocol/negotiate.ts",
  "src/protocol/v2-transport.ts",
] as const
const IS_PRIVATE_CHECKOUT = existsSync(join(ROOT, ".publicignore"))

const V1_WIRE_MODULES = [
  "../acp",
  "../acp-types",
  "../acp-frames",
  "../acp-session-core",
  "../acp-session-catalog",
  "../acp-session-writes",
  "../acp-session-projection",
  "../acp-model-selection",
  "../wire-dialect",
  "../wire-dialect-core",
] as const
const V2_SDK = "@agentclientprotocol/sdk/experimental/v2"
const PLAIN_RECORD_FILE = "src/protocol/plain-record.ts"
const PROVIDER_RPC_FILE = "src/protocol/provider-rpc.ts"
const PROVIDER_UI_FORMAT_FILE = "src/protocol/provider-ui-format.ts"
const PROVIDER_RPC_EXTERNAL_SPECS: readonly string[] = ["@opencode/plugin/rpc", "@standard-schema/spec"]

const allowedExternalSpecsFor = (rel: string): readonly string[] => {
  if (rel === PLAIN_RECORD_FILE) return []
  if (rel === PROVIDER_RPC_FILE) return PROVIDER_RPC_EXTERNAL_SPECS
  if (rel === PROVIDER_UI_FORMAT_FILE) return []
  return [V2_SDK]
}

const protocolEdgeViolations = (rel: string, specs: readonly string[]): string[] => {
  const allowedExternal = allowedExternalSpecsFor(rel)
  return specs.filter((spec) => {
    if (rel === PLAIN_RECORD_FILE) return true
    if (spec.startsWith(".")) {
      const resolved = normalize(join(dirname(rel), spec)).replace(/\\/g, "/")
      if (!resolved.startsWith("src/protocol/")) return true
      if (rel === PROVIDER_UI_FORMAT_FILE && spec !== "./provider-rpc") return true
      return false
    }
    return !allowedExternal.includes(spec)
  })
}

const specifiersOf = (source: string, rel = "planted.ts"): string[] => {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const specs: string[] = []
  const add = (node: ts.Node | undefined) => {
    if (node !== undefined && ts.isStringLiteralLike(node)) specs.push(node.text)
  }
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier)
    else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier ?? undefined)
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal)
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression)
    else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require"
      if (isDynamicImport || isRequire) add(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return specs
}

const specsIn = (rel: string): string[] => specifiersOf(readFileSync(join(ROOT, rel), "utf8"), rel)

const forbiddenLayering = (specs: readonly string[]): string[] =>
  specs.filter((spec) =>
    V1_WIRE_MODULES.some((prefix) => spec === prefix || spec.startsWith(`${prefix}/`))
    || spec === ".." || spec.startsWith("../core") || spec.includes("/core/")
    || spec.startsWith("../delegation") || spec.includes("/delegation/")
    || spec.startsWith("../harnesses") || spec.includes("/harnesses/")
    || spec.startsWith("../opencode") || spec.includes("/opencode/")
    || spec === "effect" || spec.startsWith("solid-js") || spec.startsWith("@opentui")
    || spec === "node:fs" || spec.startsWith("node:fs/"))

const protocolFiles = (): string[] =>
  readdirSync(PROTOCOL)
    .filter((entry) => entry.endsWith(".ts"))
    .map((entry) => `src/protocol/${entry}`)

describe("Phase 2 spine — module size and transport entrypoint", () => {
  test("every Phase 2 module stays under the 500-LOC cap", () => {
    const activeModules = IS_PRIVATE_CHECKOUT
      ? [...REQUIRED_MODULES, ...PREVIEW_MODULES]
      : [...REQUIRED_MODULES]
    for (const rel of activeModules) {
      expect(existsSync(join(ROOT, rel))).toBe(true)
      const lineCount = (readFileSync(join(ROOT, rel), "utf8").match(/\n/g) ?? []).length
      expect(lineCount).toBeLessThan(500)
    }
  })

  test.skipIf(!IS_PRIVATE_CHECKOUT)("the v2 transport imports only the experimental v2 SDK entrypoint", () => {
    const specs = specsIn("src/protocol/v2-transport.ts")
    expect(specs).toContain(V2_SDK)
    expect([...new Set(specs.filter((spec) => spec.startsWith("@agentclientprotocol/sdk")))]).toEqual([V2_SDK])
    expect(specs.some((spec) => spec === "@agentclientprotocol/sdk" || spec.startsWith("@agentclientprotocol/sdk/v1"))).toBe(false)
  })

  test("no Phase 2 file names the retired client class", () => {
    const phase2Files = [
      ...REQUIRED_MODULES,
      ...protocolFiles(),
      ...readdirSync(join(ROOT, "test/protocol"))
        .filter((entry) => entry.endsWith(".ts"))
        .map((entry) => `test/protocol/${entry}`),
    ]
    for (const rel of phase2Files) {
      expect({ rel, mentions: readFileSync(join(ROOT, rel), "utf8").includes(["ClientSide", "Connection"].join("")) }).toEqual({ rel, mentions: false })
    }
  })
})

describe("Phase 2 spine — inward layering and grandfather pins", () => {
  test("protocol modules import only protocol siblings and explicitly allowed contracts", () => {
    for (const rel of protocolFiles()) {
      const specs = specsIn(rel)
      expect({ rel, forbidden: forbiddenLayering(specs) }).toEqual({ rel, forbidden: [] })
      expect({ rel, violations: protocolEdgeViolations(rel, specs) }).toEqual({ rel, violations: [] })
    }
  })

  test("HarnessHost composes the canonical callbacks without a v1 wire or core reach", () => {
    const specs = specsIn("src/core/harness-contract.ts")
    expect(specs).toContain("../protocol/canonical")
    expect(forbiddenLayering(specs)).toEqual([])
    expect(specs.some((spec) => spec.includes("/core/") || spec === "../core")).toBe(false)
  })

  test("planted controls: type-only, require and dynamic reaches are caught; clean edges pass", () => {
    const planted = [
      'import type { Evidence } from "../core/catalog-evidence"',
      'import { adapter } from "../wire-dialect"',
      'import { standardDialect } from "../wire-dialect-core"',
      'const a = require("../acp")',
      'import type { ConfigOption } from "../acp-types"',
      'const b = await import("../delegation/native-delegation")',
      'import type { Mode } from "../acp-session-core"',
      'import { solid } from "solid-js"',
      'import { readFileSync } from "node:fs"',
    ]
    expect(forbiddenLayering(specifiersOf(planted.join("\n")))).toEqual([
      "../core/catalog-evidence",
      "../wire-dialect",
      "../wire-dialect-core",
      "../acp",
      "../acp-types",
      "../delegation/native-delegation",
      "../acp-session-core",
      "solid-js",
      "node:fs",
    ])
    expect(forbiddenLayering(specifiersOf([
      'import { classify } from "./canonical"',
      'import { client } from "@agentclientprotocol/sdk/experimental/v2"',
      'export * from "./negotiate"',
    ].join("\n")))).toEqual([])

    expect(protocolEdgeViolations("src/protocol/canonical.ts", specifiersOf([
      'import { Rpc } from "@opencode/plugin/rpc"',
      'import type { StandardSchemaV1 } from "@standard-schema/spec"',
      'import { x } from "../core/catalog-evidence"',
      'import { readFileSync } from "node:fs"',
      'import { Effect } from "effect"',
      'import { createSignal } from "solid-js"',
      'import { render } from "@opentui/solid"',
      'import { negotiate } from "./negotiate"',
      'import { client } from "@agentclientprotocol/sdk/experimental/v2"',
    ].join("\n")))).toEqual([
      "@opencode/plugin/rpc",
      "@standard-schema/spec",
      "../core/catalog-evidence",
      "node:fs",
      "effect",
      "solid-js",
      "@opentui/solid",
    ])

    expect(protocolEdgeViolations(PROVIDER_RPC_FILE, specifiersOf([
      'import { Rpc } from "@opencode/plugin/rpc"',
      'import { Rpc as PhantomRpc } from "@opencode/schema/rpc"',
      'import type { StandardSchemaV1 } from "@standard-schema/spec"',
      'import { v2 } from "@agentclientprotocol/sdk/experimental/v2"',
      'import { out } from "../delegation/server"',
      'import { readFileSync } from "node:fs"',
    ].join("\n")))).toEqual([
      "@opencode/schema/rpc",
      "@agentclientprotocol/sdk/experimental/v2",
      "../delegation/server",
      "node:fs",
    ])

    expect(protocolEdgeViolations(PROVIDER_UI_FORMAT_FILE, specifiersOf([
      'import type { ProviderSummaryView } from "./provider-rpc"',
      'import { canonical } from "./canonical"',
      'import { Rpc } from "@opencode/plugin/rpc"',
      'import { solid } from "solid-js"',
      'import { host } from "../opencode/plugin"',
    ].join("\n")))).toEqual([
      "./canonical",
      "@opencode/plugin/rpc",
      "solid-js",
      "../opencode/plugin",
    ])
  })
})
