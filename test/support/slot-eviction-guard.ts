import ts from "typescript"

export interface EvictSlotOwnershipReport {
  readonly allowedCalls: number
  readonly violations: string[]
}

const TARGET_MEMBER = "evictSlot"
const LIFECYCLE_OWNER = "src/opencode/runtime/lifecycle.ts"
const ENGINE_POOL_OWNER = "src/opencode/runtime/engine-pool.ts"
const LIFECYCLE_OWNER_EXPORT = "evictRuntimeSlot"

type TrackedBinding =
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "globalThis" }
  | { readonly kind: "reflect" }
  | { readonly kind: "object" }
  | { readonly kind: "reflect-getter" }

interface BindingResolver {
  readonly resolveString: (expr: ts.Expression | undefined, scopeNode: ts.Node) => string | undefined
  readonly resolvePropertyName: (name: ts.PropertyName, scopeNode: ts.Node) => string | undefined
  readonly resolveBindingElementKey: (el: ts.BindingElement, scopeNode: ts.Node) => string | undefined
  readonly extractMemberAccess: (
    expr: ts.Expression,
    scopeNode: ts.Node,
  ) => { readonly base: ts.Expression; readonly member: string } | undefined
  readonly resolveBinding: (expr: ts.Expression, scopeNode: ts.Node) => TrackedBinding | undefined
}

export const scriptKindFor = (rel: string): ts.ScriptKind => {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX
  if (rel.endsWith(".jsx")) return ts.ScriptKind.JSX
  if (rel.endsWith(".js") || rel.endsWith(".mjs") || rel.endsWith(".cjs")) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false)

const isTypeOnlyAstNode = (node: ts.Node): boolean =>
  ts.isTypeNode(node) ||
  ts.isInterfaceDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true) ||
  (ts.isExportDeclaration(node) && node.isTypeOnly === true) ||
  hasModifier(node, ts.SyntaxKind.DeclareKeyword)

const isLexicalScopeNode = (node: ts.Node): boolean =>
  ts.isSourceFile(node) ||
  ts.isBlock(node) ||
  ts.isModuleBlock(node) ||
  ts.isCaseBlock(node) ||
  ts.isForStatement(node) ||
  ts.isForInStatement(node) ||
  ts.isForOfStatement(node) ||
  ts.isCatchClause(node) ||
  ts.isFunctionLike(node)

const enclosingScope = (node: ts.Node, file: ts.SourceFile): ts.Node => {
  let current: ts.Node | undefined = node
  while (current !== undefined) {
    if (isLexicalScopeNode(current)) return current
    current = current.parent
  }
  return file
}

const unwrapExpression = (expr: ts.Expression): ts.Expression => {
  let current = expr
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression
  }
  return current
}

const isDirectCallCallee = (node: ts.Expression): boolean => {
  let current: ts.Node = node
  while (
    current.parent !== undefined &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent)) &&
    current.parent.expression === current
  ) {
    current = current.parent
  }
  return (
    current.parent !== undefined &&
    ts.isCallExpression(current.parent) &&
    current.parent.expression === current &&
    current.parent.questionDotToken === undefined
  )
}

const isTargetIdentifier = (expr: ts.Expression | undefined): boolean => {
  if (expr === undefined) return false
  const inner = unwrapExpression(expr)
  return ts.isIdentifier(inner) && inner.text === TARGET_MEMBER
}

const patternBindsTarget = (pattern: ts.BindingName): boolean => {
  if (ts.isIdentifier(pattern)) return pattern.text === TARGET_MEMBER
  if (ts.isObjectBindingPattern(pattern)) {
    return pattern.elements.some((el) => patternBindsTarget(el.name))
  }
  return pattern.elements.some((el) => !ts.isOmittedExpression(el) && patternBindsTarget(el.name))
}

const findLifecycleOwnerInit = (file: ts.SourceFile): ts.Expression | undefined => {
  for (const stmt of file.statements) {
    if (
      !ts.isVariableStatement(stmt) ||
      !hasModifier(stmt, ts.SyntaxKind.ExportKeyword) ||
      hasModifier(stmt, ts.SyntaxKind.DeclareKeyword) ||
      (stmt.declarationList.flags & ts.NodeFlags.Const) === 0
    ) {
      continue
    }
    for (const decl of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.name.text === LIFECYCLE_OWNER_EXPORT &&
        decl.initializer !== undefined
      ) {
        return decl.initializer
      }
    }
  }
  return undefined
}

const memberBinding = (base: TrackedBinding, member: string): TrackedBinding | undefined => {
  if (base.kind === "globalThis") {
    if (member === "globalThis") return { kind: "globalThis" }
    if (member === "Reflect") return { kind: "reflect" }
    if (member === "Object") return { kind: "object" }
    return undefined
  }
  if (base.kind === "reflect") {
    return member === "get" || member === "getOwnPropertyDescriptor" ? { kind: "reflect-getter" } : undefined
  }
  if (base.kind === "object") {
    return member === "getOwnPropertyDescriptor" ? { kind: "reflect-getter" } : undefined
  }
  return undefined
}

const buildBindingResolver = (file: ts.SourceFile): BindingResolver => {
  const declaredInScope = new Map<ts.Node, Set<string>>()
  const bindingsByScope = new Map<ts.Node, Map<string, TrackedBinding>>()
  const constDecls: ts.VariableDeclaration[] = []

  const markDeclared = (scope: ts.Node, name: string): void => {
    let set = declaredInScope.get(scope)
    if (set === undefined) {
      set = new Set<string>()
      declaredInScope.set(scope, set)
    }
    set.add(name)
  }

  const markPatternDeclared = (pattern: ts.BindingName, scope: ts.Node): void => {
    if (ts.isIdentifier(pattern)) {
      markDeclared(scope, pattern.text)
      return
    }
    if (ts.isObjectBindingPattern(pattern)) {
      for (const el of pattern.elements) markPatternDeclared(el.name, scope)
      return
    }
    for (const el of pattern.elements) {
      if (!ts.isOmittedExpression(el)) markPatternDeclared(el.name, scope)
    }
  }

  const collect = (node: ts.Node): void => {
    if (isTypeOnlyAstNode(node)) return
    if (ts.isVariableDeclaration(node)) {
      markPatternDeclared(node.name, enclosingScope(node, file))
      if (
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & ts.NodeFlags.Const) !== 0 &&
        node.initializer !== undefined
      ) {
        constDecls.push(node)
      }
    } else if (ts.isParameter(node)) {
      markPatternDeclared(node.name, enclosingScope(node, file))
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name !== undefined) {
      markDeclared(enclosingScope(node.parent, file), node.name.text)
    }
    ts.forEachChild(node, collect)
  }
  collect(file)

  const lookupBinding = (node: ts.Node, name: string): TrackedBinding | "shadowed" | undefined => {
    let current: ts.Node | undefined = node
    while (current !== undefined) {
      if (isLexicalScopeNode(current)) {
        const bound = bindingsByScope.get(current)?.get(name)
        if (bound !== undefined) return bound
        if (declaredInScope.get(current)?.has(name)) return "shadowed"
      }
      current = current.parent
    }
    return undefined
  }

  const resolveString = (expr: ts.Expression | undefined, scopeNode: ts.Node): string | undefined => {
    if (expr === undefined) return undefined
    const inner = unwrapExpression(expr)
    if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text
    if (ts.isTemplateExpression(inner)) {
      let out = inner.head.text
      for (const span of inner.templateSpans) {
        const part = resolveString(span.expression, scopeNode)
        if (part === undefined) return undefined
        out += part + span.literal.text
      }
      return out
    }
    if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = resolveString(inner.left, scopeNode)
      const right = resolveString(inner.right, scopeNode)
      return left !== undefined && right !== undefined ? left + right : undefined
    }
    if (ts.isIdentifier(inner)) {
      const bound = lookupBinding(scopeNode, inner.text)
      return bound !== undefined && bound !== "shadowed" && bound.kind === "string" ? bound.value : undefined
    }
    return undefined
  }

  const resolvePropertyName = (name: ts.PropertyName, scopeNode: ts.Node): string | undefined => {
    if (ts.isIdentifier(name)) return name.text
    if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text
    if (ts.isComputedPropertyName(name)) return resolveString(name.expression, scopeNode)
    return undefined
  }

  const resolveBindingElementKey = (el: ts.BindingElement, scopeNode: ts.Node): string | undefined => {
    if (el.dotDotDotToken !== undefined) return undefined
    if (el.propertyName !== undefined) return resolvePropertyName(el.propertyName, scopeNode)
    return ts.isIdentifier(el.name) ? el.name.text : undefined
  }

  const extractMemberAccess = (
    expr: ts.Expression,
    scopeNode: ts.Node,
  ): { readonly base: ts.Expression; readonly member: string } | undefined => {
    const inner = unwrapExpression(expr)
    if (ts.isPropertyAccessExpression(inner)) return { base: inner.expression, member: inner.name.text }
    if (ts.isElementAccessExpression(inner)) {
      const member = resolveString(inner.argumentExpression, scopeNode)
      if (member !== undefined) return { base: inner.expression, member }
    }
    return undefined
  }

  const resolveBinding = (expr: ts.Expression, scopeNode: ts.Node): TrackedBinding | undefined => {
    const str = resolveString(expr, scopeNode)
    if (str !== undefined) return { kind: "string", value: str }
    const inner = unwrapExpression(expr)
    if (ts.isIdentifier(inner)) {
      const local = lookupBinding(scopeNode, inner.text)
      if (local === "shadowed") return undefined
      if (local !== undefined) return local
      if (inner.text === "globalThis") return { kind: "globalThis" }
      if (inner.text === "Reflect") return { kind: "reflect" }
      if (inner.text === "Object") return { kind: "object" }
      return undefined
    }
    const access = extractMemberAccess(inner, scopeNode)
    if (access === undefined) return undefined
    const base = resolveBinding(access.base, scopeNode)
    return base === undefined ? undefined : memberBinding(base, access.member)
  }

  const bindConstPattern = (
    pattern: ts.BindingName,
    value: TrackedBinding,
    scope: ts.Node,
    scopeNode: ts.Node,
  ): boolean => {
    if (ts.isIdentifier(pattern)) {
      let map = bindingsByScope.get(scope)
      if (map === undefined) {
        map = new Map<string, TrackedBinding>()
        bindingsByScope.set(scope, map)
      }
      if (map.has(pattern.text)) return false
      map.set(pattern.text, value)
      return true
    }
    if (!ts.isObjectBindingPattern(pattern)) return false
    let changed = false
    for (const el of pattern.elements) {
      const key = resolveBindingElementKey(el, scopeNode)
      if (key === undefined) continue
      const derived = memberBinding(value, key)
      if (derived !== undefined && bindConstPattern(el.name, derived, scope, scopeNode)) changed = true
    }
    return changed
  }

  for (let changed = true; changed; ) {
    changed = false
    for (const decl of constDecls) {
      if (decl.initializer === undefined) continue
      const resolved = resolveBinding(decl.initializer, decl)
      if (resolved !== undefined && bindConstPattern(decl.name, resolved, enclosingScope(decl, file), decl)) {
        changed = true
      }
    }
  }

  return { resolveString, resolvePropertyName, resolveBindingElementKey, extractMemberAccess, resolveBinding }
}

const arraySecondArgIsTarget = (
  expr: ts.Expression | undefined,
  scopeNode: ts.Node,
  resolver: BindingResolver,
): boolean => {
  if (expr === undefined) return false
  const inner = unwrapExpression(expr)
  if (!ts.isArrayLiteralExpression(inner) || inner.elements.length < 2) return false
  const [first, second] = inner.elements
  if (first === undefined || second === undefined) return false
  if (ts.isSpreadElement(first) || ts.isSpreadElement(second)) return false
  return resolver.resolveString(second, scopeNode) === TARGET_MEMBER
}

const isReflectiveEvictSlotCall = (call: ts.CallExpression, resolver: BindingResolver): boolean => {
  const callee = unwrapExpression(call.expression)
  if (resolver.resolveBinding(callee, call)?.kind === "reflect-getter") {
    return resolver.resolveString(call.arguments[1], call) === TARGET_MEMBER
  }
  const access = resolver.extractMemberAccess(callee, call)
  if (access === undefined) return false
  const baseBinding = resolver.resolveBinding(access.base, call)
  if (baseBinding?.kind === "reflect-getter") {
    if (access.member === "call") return resolver.resolveString(call.arguments[2], call) === TARGET_MEMBER
    if (access.member === "apply") return arraySecondArgIsTarget(call.arguments[1], call, resolver)
  }
  const firstArg = call.arguments[0]
  if (
    baseBinding?.kind === "reflect" &&
    access.member === "apply" &&
    firstArg !== undefined &&
    resolver.resolveBinding(firstArg, call)?.kind === "reflect-getter"
  ) {
    return arraySecondArgIsTarget(call.arguments[2], call, resolver)
  }
  return false
}

const isOwnerDirectEvictSlotCall = (call: ts.CallExpression, resolver: BindingResolver): boolean => {
  const callee = unwrapExpression(call.expression)
  if (ts.isIdentifier(callee) && callee.text === TARGET_MEMBER) return true
  const access = resolver.extractMemberAccess(callee, call)
  if (access === undefined) return false
  if ((access.member === "call" || access.member === "apply") && isTargetIdentifier(access.base)) return true
  return (
    access.member === "apply" &&
    resolver.resolveBinding(access.base, call)?.kind === "reflect" &&
    isTargetIdentifier(call.arguments[0])
  )
}

export const inspectEvictSlotOwnership = (rel: string, source: string): EvictSlotOwnershipReport => {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKindFor(rel))
  const isLifecycleOwner = rel === LIFECYCLE_OWNER
  const isEnginePoolOwner = rel === ENGINE_POOL_OWNER
  const lifecycleOwnerInit = isLifecycleOwner ? findLifecycleOwnerInit(file) : undefined
  const resolver = buildBindingResolver(file)

  const violations: string[] = []
  let allowedCalls = 0
  const visitedAssignmentTargets = new WeakSet<ts.Node>()

  const record = (node: ts.Node, kind: string): void => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
    violations.push(`${rel}:${line}:${kind}:${TARGET_MEMBER}`)
  }

  const inspectAssignmentTarget = (expr: ts.Expression, visited: WeakSet<ts.Node>): void => {
    const inner = unwrapExpression(expr)
    if (visited.has(inner)) return
    visited.add(inner)

    if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      inspectAssignmentTarget(inner.left, visited)
      return
    }
    if (ts.isObjectLiteralExpression(inner)) {
      for (const prop of inner.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          if (prop.name.text === TARGET_MEMBER) record(prop, "destructure")
        } else if (ts.isPropertyAssignment(prop)) {
          if (resolver.resolvePropertyName(prop.name, prop) === TARGET_MEMBER) record(prop, "destructure")
          inspectAssignmentTarget(prop.initializer, visited)
        } else if (ts.isSpreadAssignment(prop)) {
          inspectAssignmentTarget(prop.expression, visited)
        }
      }
      return
    }
    if (ts.isArrayLiteralExpression(inner)) {
      for (const element of inner.elements) {
        inspectAssignmentTarget(ts.isSpreadElement(element) ? element.expression : element, visited)
      }
    }
  }

  const visit = (node: ts.Node, inOwnerInit: boolean): void => {
    if (isTypeOnlyAstNode(node)) return
    const nextInOwnerInit = inOwnerInit || (lifecycleOwnerInit !== undefined && node === lifecycleOwnerInit)

    if (isEnginePoolOwner && node.parent === file) {
      if (ts.isVariableStatement(node) && hasModifier(node, ts.SyntaxKind.ExportKeyword)) {
        for (const decl of node.declarationList.declarations) {
          if (patternBindsTarget(decl.name) || isTargetIdentifier(decl.initializer)) record(decl, "owner-export")
        }
      } else if (
        (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
        hasModifier(node, ts.SyntaxKind.ExportKeyword) &&
        node.name?.text === TARGET_MEMBER
      ) {
        record(node, "owner-export")
      } else if (ts.isExportAssignment(node) && isTargetIdentifier(node.expression)) {
        record(node, "owner-export")
      }
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === TARGET_MEMBER) {
      if (isLifecycleOwner && nextInOwnerInit && node.questionDotToken === undefined && isDirectCallCallee(node)) {
        allowedCalls += 1
        if (allowedCalls > 1) record(node, "duplicate-owner-call")
      } else {
        record(node, "dot")
      }
    } else if (
      ts.isElementAccessExpression(node) &&
      resolver.resolveString(node.argumentExpression, node) === TARGET_MEMBER
    ) {
      record(node, "bracket")
    } else if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      resolver.resolveBindingElementKey(node, node) === TARGET_MEMBER
    ) {
      record(node, "destructure")
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      inspectAssignmentTarget(node.left, visitedAssignmentTargets)
    } else if (ts.isForOfStatement(node) && ts.isExpression(node.initializer)) {
      inspectAssignmentTarget(node.initializer, visitedAssignmentTargets)
    } else if (ts.isCallExpression(node)) {
      if (isReflectiveEvictSlotCall(node, resolver)) {
        record(node, "reflect")
      } else if (isEnginePoolOwner && isOwnerDirectEvictSlotCall(node, resolver)) {
        record(node, "owner-direct-call")
      }
    } else if (ts.isImportSpecifier(node) && !node.isTypeOnly) {
      if ((node.propertyName ?? node.name).text === TARGET_MEMBER) record(node, "import")
    } else if (ts.isExportSpecifier(node) && !node.isTypeOnly) {
      if ((node.propertyName ?? node.name).text === TARGET_MEMBER || node.name.text === TARGET_MEMBER) {
        record(node, isEnginePoolOwner ? "owner-export" : "export")
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextInOwnerInit))
  }

  visit(file, false)
  return { allowedCalls, violations }
}

export const findDisallowedEvictSlotAccesses = (rel: string, source: string): string[] =>
  inspectEvictSlotOwnership(rel, source).violations
