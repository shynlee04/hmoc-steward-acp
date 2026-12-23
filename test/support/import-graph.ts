import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, posix, relative } from "node:path"
import ts from "typescript"

export type ImportEdge =
  | { readonly kind: "literal"; readonly spec: string; readonly typeOnly: boolean }
  | { readonly kind: "dynamic"; readonly expression: string }

export interface LocalEdge {
  readonly from: string
  readonly to: string
}

export interface CyclicGraphReport {
  readonly components: readonly (readonly string[])[]
  readonly cyclicEdges: readonly LocalEdge[]
}

export interface CycleViolation {
  readonly kind: "new-cyclic-edge" | "stale-residual-edge"
  readonly edge: string
}

export type GuiImportTarget =
  | { readonly kind: "host-allowlisted" }
  | { readonly kind: "local"; readonly target: string }
  | { readonly kind: "legacy"; readonly target?: string }
  | { readonly kind: "escape"; readonly target?: string }
  | { readonly kind: "unresolved" }
  | { readonly kind: "forbidden-external" }

export const CODE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".mts",
  ".cjs",
  ".cts",
] as const

const DECLARATION_FILE_RE = /\.d\.(?:ts|mts|cts)$/
const CODE_FILE_RE = /\.(?:ts|tsx|js|jsx|mjs|mts|cjs|cts)$/

// Closed host module allowlist declared by @opencode/plugin@2.6.6
// gui-experimental/opencode.d.ts:14640-14645 for unbundled Psychoscript GUI plugins.
export const GUI_HOST_ALLOWLIST: ReadonlySet<string> = new Set([
  "@opencode/plugin",
  "@opencode/ui",
  "@rune/ui",
  "@rune/signal",
])

export const toSlash = (path: string): string => path.replace(/\\/g, "/")

export const isCodeFile = (fileName: string): boolean =>
  CODE_FILE_RE.test(fileName) && !DECLARATION_FILE_RE.test(fileName)

export const walkCodeFiles = (root: string, dir: string, sink: string[]): void => {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    const rel = toSlash(relative(root, path))
    if (statSync(path).isDirectory()) {
      walkCodeFiles(root, path, sink)
      continue
    }
    if (!isCodeFile(entry)) continue
    sink.push(rel)
  }
}

export const isRelativeSpecifier = (spec: string): boolean =>
  spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")

export const isAbsoluteSpecifier = (spec: string): boolean =>
  spec.startsWith("/") || spec.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(spec) || spec.startsWith("file:")

const isDirectoryOnlySpecifier = (spec: string): boolean => {
  const slashed = toSlash(spec)
  return (
    slashed === "." ||
    slashed === ".." ||
    slashed.endsWith("/") ||
    slashed.endsWith("/.") ||
    slashed.endsWith("/..")
  )
}

const stripTrailingSlash = (value: string): string =>
  value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value

const joinPosix = (dir: string, leaf: string): string => (dir === "." ? leaf : `${dir}/${leaf}`)

export const normalizeRelativeBase = (importerRel: string, spec: string): string =>
  stripTrailingSlash(posix.normalize(posix.join(toSlash(dirname(importerRel)), toSlash(spec))))

const scriptKindOf = (rel: string): ts.ScriptKind => {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX
  if (rel.endsWith(".jsx")) return ts.ScriptKind.JSX
  if (rel.endsWith(".js") || rel.endsWith(".mjs") || rel.endsWith(".cjs")) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

const unwrapParens = (expr: ts.Expression): ts.Expression => {
  let current = expr
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

const isImportMeta = (expr: ts.Expression): boolean => {
  const inner = unwrapParens(expr)
  return ts.isMetaProperty(inner) && inner.keywordToken === ts.SyntaxKind.ImportKeyword && inner.name.text === "meta"
}

const isModuleLoadCallee = (expr: ts.Expression): boolean => {
  const inner = unwrapParens(expr)
  if (inner.kind === ts.SyntaxKind.ImportKeyword) return true
  if (ts.isIdentifier(inner) && inner.text === "require") return true
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "require" && isImportMeta(inner.expression)) {
    return true
  }
  return (
    ts.isElementAccessExpression(inner) &&
    ts.isStringLiteralLike(inner.argumentExpression) &&
    inner.argumentExpression.text === "require" &&
    isImportMeta(inner.expression)
  )
}

const allTypeOnly = (statements: ReadonlyArray<{ readonly isTypeOnly: boolean }>): boolean =>
  statements.length > 0 && statements.every((statement) => statement.isTypeOnly)

const allNamedImportsTypeOnly = (bindings: ts.NamedImportBindings | undefined): boolean =>
  bindings !== undefined && ts.isNamedImports(bindings) && allTypeOnly(bindings.elements)

const allNamedExportsTypeOnly = (clause: ts.NamedExportBindings | undefined): boolean =>
  clause !== undefined && ts.isNamedExports(clause) && allTypeOnly(clause.elements)

export const edgesOf = (filePath: string, rel: string): ImportEdge[] => {
  const text = readFileSync(filePath, "utf8")
  const file = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    false,
    scriptKindOf(rel),
  )
  const edges: ImportEdge[] = []
  const add = (node: ts.Node | undefined, typeOnly: boolean): void => {
    if (node === undefined) return
    edges.push(
      ts.isStringLiteralLike(node)
        ? { kind: "literal", spec: node.text, typeOnly }
        : { kind: "dynamic", expression: node.getText(file) },
    )
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const typeOnly =
        clause !== undefined &&
        (clause.isTypeOnly || (clause.name === undefined && allNamedImportsTypeOnly(clause.namedBindings)))
      add(node.moduleSpecifier, typeOnly)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const typeOnly = node.isTypeOnly || allNamedExportsTypeOnly(node.exportClause)
      add(node.moduleSpecifier, typeOnly)
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, true)
      else add(node.argument, true)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly)
    } else if (ts.isCallExpression(node) && isModuleLoadCallee(node.expression)) {
      if (node.arguments.length > 0) add(node.arguments[0], false)
      else edges.push({ kind: "dynamic", expression: "missing" })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return edges
}

const resolveFromBase = (
  root: string,
  base: string,
  isDirOnly: boolean,
): string | undefined => {
  if (base === ".." || base.startsWith("../") || isAbsoluteSpecifier(base)) return undefined
  const candidates: string[] = []
  if (isDirOnly) {
    for (const ext of CODE_EXTENSIONS) candidates.push(joinPosix(base, `index${ext}`))
  } else if (isCodeFile(base)) {
    candidates.push(base)
    if (base.endsWith(".js")) {
      const stem = base.slice(0, -3)
      candidates.push(`${stem}.ts`, `${stem}.tsx`)
    } else if (base.endsWith(".jsx")) {
      const stem = base.slice(0, -4)
      candidates.push(`${stem}.tsx`, `${stem}.ts`)
    } else if (base.endsWith(".mjs")) {
      const stem = base.slice(0, -4)
      candidates.push(`${stem}.mts`, `${stem}.ts`, `${stem}.tsx`)
    } else if (base.endsWith(".cjs")) {
      const stem = base.slice(0, -4)
      candidates.push(`${stem}.cts`, `${stem}.ts`)
    }
  } else {
    for (const ext of CODE_EXTENSIONS) candidates.push(`${base}${ext}`)
    for (const ext of CODE_EXTENSIONS) candidates.push(joinPosix(base, `index${ext}`))
  }
  for (const candidate of candidates) {
    const absolute = join(root, candidate)
    if (existsSync(absolute) && statSync(absolute).isFile()) return candidate
  }
  return undefined
}

export const resolveSpecifier = (
  root: string,
  importerRel: string,
  spec: string,
): string | undefined => {
  if (!isRelativeSpecifier(spec)) return undefined
  const base = normalizeRelativeBase(importerRel, spec)
  return resolveFromBase(root, base, isDirectoryOnlySpecifier(spec))
}

export const inspectGuiSpecifier = (
  root: string,
  importerRel: string,
  spec: string,
): GuiImportTarget => {
  if (GUI_HOST_ALLOWLIST.has(spec)) return { kind: "host-allowlisted" }

  if (spec.startsWith("@self/")) {
    const rawSubpath = spec.slice("@self/".length)
    if (rawSubpath === "" || isAbsoluteSpecifier(rawSubpath)) return { kind: "forbidden-external" }
    const subNorm = stripTrailingSlash(posix.normalize(toSlash(rawSubpath)))
    if (subNorm === ".") return { kind: "forbidden-external" }
    const base = stripTrailingSlash(posix.normalize(posix.join("gui", subNorm)))
    const target = resolveFromBase(root, base, isDirectoryOnlySpecifier(rawSubpath))
    if (base === "legacy" || base.startsWith("legacy/") || target?.startsWith("legacy/")) {
      return { kind: "legacy", ...(target === undefined ? {} : { target }) }
    }
    if (subNorm === ".." || subNorm.startsWith("../") || !base.startsWith("gui/")) {
      return { kind: "escape", ...(target === undefined ? {} : { target }) }
    }
    return target !== undefined && target.startsWith("gui/")
      ? { kind: "local", target }
      : { kind: "unresolved" }
  }

  if (isRelativeSpecifier(spec)) {
    const relDirInGui = posix.relative("gui", toSlash(dirname(importerRel)))
    const subNorm = stripTrailingSlash(posix.normalize(posix.join(relDirInGui, toSlash(spec))))
    const base = normalizeRelativeBase(importerRel, spec)
    const target = resolveFromBase(root, base, isDirectoryOnlySpecifier(spec))
    if (base === "legacy" || base.startsWith("legacy/") || target?.startsWith("legacy/")) {
      return { kind: "legacy", ...(target === undefined ? {} : { target }) }
    }
    if (subNorm === ".." || subNorm.startsWith("../") || (base !== "gui" && !base.startsWith("gui/"))) {
      return { kind: "escape", ...(target === undefined ? {} : { target }) }
    }
    return target !== undefined && target.startsWith("gui/")
      ? { kind: "local", target }
      : { kind: "unresolved" }
  }

  return { kind: "forbidden-external" }
}

export const executableLocalEdges = (
  root: string,
  files: readonly string[],
): LocalEdge[] => {
  const edges: LocalEdge[] = []
  for (const rel of files) {
    const isGui = rel.startsWith("gui/")
    for (const edge of edgesOf(join(root, rel), rel)) {
      if (edge.kind !== "literal" || edge.typeOnly) continue
      if (isGui) {
        const inspected = inspectGuiSpecifier(root, rel, edge.spec)
        if (inspected.kind === "local") {
          edges.push({ from: rel, to: inspected.target })
        } else if (inspected.kind === "escape" && inspected.target !== undefined) {
          edges.push({ from: rel, to: inspected.target })
        }
        continue
      }
      if (!isRelativeSpecifier(edge.spec)) continue
      const target = resolveSpecifier(root, rel, edge.spec)
      if (target !== undefined) edges.push({ from: rel, to: target })
    }
  }
  return edges
}

export const edgeKey = (edge: LocalEdge): string => `${edge.from} -> ${edge.to}`

const compareCodeUnits = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0

export const stronglyConnectedComponents = (
  nodes: readonly string[],
  edges: readonly LocalEdge[],
): string[][] => {
  const adjacency = new Map<string, string[]>()
  const ensureNode = (node: string): void => {
    if (!adjacency.has(node)) adjacency.set(node, [])
  }
  for (const node of nodes) ensureNode(node)
  for (const edge of edges) {
    ensureNode(edge.from)
    ensureNode(edge.to)
    const targets = adjacency.get(edge.from)
    if (targets !== undefined && !targets.includes(edge.to)) targets.push(edge.to)
  }
  let nextIndex = 0
  const indexOf = new Map<string, number>()
  const lowLink = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const components: string[][] = []
  const connect = (node: string): void => {
    const current = nextIndex
    nextIndex += 1
    indexOf.set(node, current)
    lowLink.set(node, current)
    stack.push(node)
    onStack.add(node)
    for (const target of adjacency.get(node) ?? []) {
      if (!indexOf.has(target)) {
        connect(target)
        lowLink.set(node, Math.min(lowLink.get(node) ?? current, lowLink.get(target) ?? current))
      } else if (onStack.has(target)) {
        lowLink.set(node, Math.min(lowLink.get(node) ?? current, indexOf.get(target) ?? current))
      }
    }
    if (lowLink.get(node) === indexOf.get(node)) {
      const component: string[] = []
      let member = stack.pop()
      while (member !== undefined) {
        onStack.delete(member)
        component.push(member)
        if (member === node) break
        member = stack.pop()
      }
      component.sort()
      components.push(component)
    }
  }
  for (const node of [...adjacency.keys()].sort()) {
    if (!indexOf.has(node)) connect(node)
  }
  return components
}

export const inspectCyclicGraph = (
  nodes: readonly string[],
  edges: readonly LocalEdge[],
): CyclicGraphReport => {
  const components = stronglyConnectedComponents(nodes, edges)
  const componentOf = new Map<string, number>()
  components.forEach((component, index) => {
    for (const node of component) componentOf.set(node, index)
  })
  const seen = new Set<string>()
  const cyclicEdges: LocalEdge[] = []
  for (const edge of edges) {
    const fromComponent = componentOf.get(edge.from)
    const toComponent = componentOf.get(edge.to)
    const inCycle = edge.from === edge.to || (fromComponent !== undefined && fromComponent === toComponent)
    if (!inCycle) continue
    const key = edgeKey(edge)
    if (seen.has(key)) continue
    seen.add(key)
    cyclicEdges.push(edge)
  }
  cyclicEdges.sort((left, right) => compareCodeUnits(edgeKey(left), edgeKey(right)))
  const cyclicKeys = new Set(cyclicEdges.map(edgeKey))
  const cyclicComponents = components
    .filter((component) => {
      if (component.length > 1) return true
      const only = component[0]
      return only !== undefined && cyclicKeys.has(`${only} -> ${only}`)
    })
    .map((component) => [...component].sort())
    .sort((left, right) => compareCodeUnits(left[0] ?? "", right[0] ?? ""))
  return { components: cyclicComponents, cyclicEdges }
}

export const diffCyclicEdgeKeys = (
  actualKeys: Iterable<string>,
  baseline: readonly string[],
): CycleViolation[] => {
  const actual = new Set(actualKeys)
  const allowed = new Set(baseline)
  const violations: CycleViolation[] = []
  for (const edge of [...actual].sort()) {
    if (!allowed.has(edge)) violations.push({ kind: "new-cyclic-edge", edge })
  }
  for (const edge of [...allowed].sort()) {
    if (!actual.has(edge)) violations.push({ kind: "stale-residual-edge", edge })
  }
  return violations
}

export const cyclicEdgeViolations = (
  nodes: readonly string[],
  edges: readonly LocalEdge[],
  baseline: readonly string[],
): CycleViolation[] =>
  diffCyclicEdgeKeys(inspectCyclicGraph(nodes, edges).cyclicEdges.map(edgeKey), baseline)
