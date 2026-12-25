import { dirname, join, normalize } from "node:path"
import ts from "typescript"
import { scriptKindFor } from "./slot-eviction-guard"

export const NEUTRAL_LOCALITY_TREES = [
  "src/protocol",
  "src/core",
  "src/opencode",
  "src/delegation",
] as const

export const HISTORICAL_PACKAGE_IDENTITIES: ReadonlySet<string> = new Set([
  "hivemind-steward-oc-devin",
  "-hivemind-steward-oc-devin",
  "hivemind-steward-oc-devin-dev",
  "-hivemind-steward-oc-devin-dev",
  "shynlee04/hivemind-steward-oc-devin",
  "shynlee04/hivemind-steward-oc-devin-dev",
  "@shynlee04/hivemind-steward-oc-devin",
  "https://github.com/shynlee04/hivemind-steward-oc-devin",
  "https://github.com/shynlee04/hivemind-steward-oc-devin-dev",
  "https://github.com/shynlee04/hivemind-steward-oc-devin-dev/issues/new",
])

const TOP_LEVEL_HARNESS_HELPERS = new Set([
  "registry",
  "bundles",
  "v1-session",
  "v1-session-meta",
])

const NON_CURSOR_VENDOR_RE =
  /(?:^|[^A-Za-z0-9])(devin|antigravity|claude-acp|claude-agent-acp|claude_bin|claude_acp_bin|claude_code_acp|claude_config_dir|claude|cursor-agent|cursor_bin|cursor_agent_bin|cursor_config_dir|github-copilot-acp|github-copilot|copilot-language-server|copilot_bin|copilot_acp_bin|copilot_home|copilot|grok-build|grok_agent_bin|grok_home|grok|agy_acp_server|agy_acp_bin|agy-cli|agy-par|agy|gemini_home|devin_bin|devin_home|antigravity_bin|antigravity-acp|freebuffSession|freebuff|google-ai-plan|devin-acp-lacks-edit-asking-mode|mcp__claude|mcp__cursor|tool\.execution_start|subagent\.started|subagent\.completed|session\.tools_updated)(?:$|[^A-Za-z0-9])/i

const CURSOR_VENDOR_PATH_OR_ID_RE =
  /^(?:cursor|cursor\/.*|.*\/cursor(?:\/.*)?|.*\.cursor(?:\/.*)?|.*cursor-agent.*)$/i

const REGEX_VENDOR_RE =
  /(?:^|[^A-Za-z0-9])(devin|antigravity|claude|cursor|copilot|grok|agy|freebuff|gemini_home|mcp__claude|mcp__cursor)(?:$|[^A-Za-z0-9])/i

const resolveRelativePath = (fromRel: string, spec: string): string | undefined => {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined
  return normalize(join(dirname(fromRel), spec))
    .replaceAll("\\", "/")
    .replace(/\.(?:ts|tsx|js|jsx|mjs|mts|cjs|cts)$/, "")
    .replace(/\/index$/, "")
}

const verticalTargetOf = (resolved: string): string | undefined => {
  const match = /^src\/harnesses\/([^/]+)(\/.*)?$/.exec(resolved)
  if (match === null) return undefined
  const seg = match[1]!
  const rest = match[2]
  if (rest === undefined && TOP_LEVEL_HARNESS_HELPERS.has(seg)) return undefined
  return seg
}

const isHistoricalPackageString = (text: string): boolean => {
  const trimmed = text.trim()
  if (HISTORICAL_PACKAGE_IDENTITIES.has(trimmed)) return true
  if (trimmed.includes("hivemind-steward-oc-devin")) {
    const stripped = trimmed
      .replaceAll("hivemind-steward-oc-devin-dev", "")
      .replaceAll("hivemind-steward-oc-devin", "")
    return !NON_CURSOR_VENDOR_RE.test(stripped) && !CURSOR_VENDOR_PATH_OR_ID_RE.test(stripped.trim())
  }
  return false
}

const evalStaticString = (
  expr: ts.Expression,
  constStrings: ReadonlyMap<string, string>,
  depth = 0,
): string | undefined => {
  if (depth > 8) return undefined
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return evalStaticString(expr.expression, constStrings, depth + 1)
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
  if (ts.isIdentifier(expr)) return constStrings.get(expr.text)
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalStaticString(expr.left, constStrings, depth + 1)
    const right = evalStaticString(expr.right, constStrings, depth + 1)
    return left !== undefined && right !== undefined ? left + right : undefined
  }
  if (ts.isTemplateExpression(expr)) {
    let acc = expr.head.text
    for (const span of expr.templateSpans) {
      const val = evalStaticString(span.expression, constStrings, depth + 1)
      if (val === undefined) return undefined
      acc += val + span.literal.text
    }
    return acc
  }
  return undefined
}

const matchVendorToken = (text: string): string | undefined => {
  if (text === "" || isHistoricalPackageString(text)) return undefined
  const match = NON_CURSOR_VENDOR_RE.exec(text)
  if (match?.[1] !== undefined) return match[1]
  if (CURSOR_VENDOR_PATH_OR_ID_RE.test(text.trim())) return "cursor"
  return undefined
}

export const findNeutralVendorLeaks = (rel: string, source: string): string[] => {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKindFor(rel))
  const violations: string[] = []
  const seen = new Set<string>()
  const constStrings = new Map<string, string>()

  const record = (node: ts.Node, kind: string, token: string): void => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
    const entry = `${rel}:${line}:${kind}:${token}`
    if (!seen.has(entry)) {
      seen.add(entry)
      violations.push(entry)
    }
  }

  const collectConsts = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const value = evalStaticString(node.initializer, constStrings)
      if (value !== undefined) constStrings.set(node.name.text, value)
    }
    ts.forEachChild(node, collectConsts)
  }
  collectConsts(file)

  const checkImportSpec = (node: ts.Node, spec: string): void => {
    const resolved = resolveRelativePath(rel, spec)
    if (resolved !== undefined) {
      if (verticalTargetOf(resolved) !== undefined || resolved === "src/harness-antigravity") {
        record(node, "vertical-import", spec)
      }
    }
  }

  const isImportSpecifierNode = (node: ts.Node): boolean => {
    const p = node.parent
    if (p === undefined) return false
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) return p.moduleSpecifier === node
    if (ts.isLiteralTypeNode(p) && p.parent !== undefined && ts.isImportTypeNode(p.parent)) return true
    return (
      ts.isCallExpression(p) &&
      p.arguments[0] === node &&
      (p.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(p.expression) && p.expression.text === "require"))
    )
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      checkImportSpec(node.moduleSpecifier, node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      checkImportSpec(node.moduleSpecifier, node.moduleSpecifier.text)
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      checkImportSpec(node.argument.literal, node.argument.literal.text)
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const isDyn = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isReq = ts.isIdentifier(node.expression) && node.expression.text === "require"
      if (isDyn || isReq) {
        const spec = evalStaticString(node.arguments[0]!, constStrings)
        if (spec !== undefined) checkImportSpec(node.arguments[0]!, spec)
      }
    }

    if (ts.isRegularExpressionLiteral(node)) {
      const match = REGEX_VENDOR_RE.exec(node.text)
      if (match?.[1] !== undefined) record(node, "regex", match[1])
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "RegExp" &&
      node.arguments !== undefined &&
      node.arguments.length > 0
    ) {
      const pattern = evalStaticString(node.arguments[0]!, constStrings)
      if (pattern !== undefined) {
        const match = REGEX_VENDOR_RE.exec(pattern)
        if (match?.[1] !== undefined) record(node, "regex", match[1])
      }
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (!isImportSpecifierNode(node)) {
        const token = matchVendorToken(node.text)
        if (token !== undefined) record(node, "literal", token)
      }
    } else if (ts.isTemplateExpression(node)) {
      const folded = evalStaticString(node, constStrings)
      if (folded !== undefined) {
        const token = matchVendorToken(folded)
        if (token !== undefined) record(node, "computed", token)
      } else {
        const headToken = matchVendorToken(node.head.text)
        if (headToken !== undefined) record(node.head, "template", headToken)
        for (const span of node.templateSpans) {
          const spanToken = matchVendorToken(span.literal.text)
          if (spanToken !== undefined) record(span.literal, "template", spanToken)
        }
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const folded = evalStaticString(node, constStrings)
      if (folded !== undefined) {
        const token = matchVendorToken(folded)
        if (token !== undefined) record(node, "computed", token)
      }
    }

    ts.forEachChild(node, visit)
  }
  visit(file)
  return violations.sort()
}

export const findOutsideVerticalImporters = (files: ReadonlyMap<string, string>): string[] => {
  const violations: string[] = []
  for (const [rel, source] of files) {
    if (rel === "src/harnesses/registry.ts") continue
    const ownVertical = /^src\/harnesses\/([^/]+)\//.exec(rel)?.[1]
    const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKindFor(rel))
    const check = (spec: string): void => {
      const resolved = resolveRelativePath(rel, spec)
      if (resolved === undefined) return
      const targetVertical = verticalTargetOf(resolved)
      if (targetVertical !== undefined && targetVertical !== ownVertical) {
        violations.push(`${rel}->${resolved}`)
      }
    }
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) check(node.moduleSpecifier.text)
      else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        check(node.moduleSpecifier.text)
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        check(node.argument.literal.text)
      } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0]!)) {
        const isDyn = node.expression.kind === ts.SyntaxKind.ImportKeyword
        const isReq = ts.isIdentifier(node.expression) && node.expression.text === "require"
        if (isDyn || isReq) check(node.arguments[0]!.text)
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return violations.sort()
}
