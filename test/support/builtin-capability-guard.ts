import { dirname, join, normalize } from "node:path"
import ts from "typescript"
import { antigravityProfile } from "../../src/harness-antigravity"
import {
  REGISTERED_PROFILE_BY_ID,
  REGISTERED_PROFILES,
  RUNTIME_PROFILES,
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  type ActiveHarnessId,
} from "../../src/harness-profile"
import type {
  BuiltinHarnessProfileDeclarationFor,
  HarnessCapabilityDecisions,
  HarnessProfile,
  HarnessSupplyChainPolicy,
} from "../../src/harness-profile-types"

type AssertTrue<T extends true> = T
type AssertFalse<T extends false> = T
type IsAssignable<From, To> = [From] extends [To] ? true : false
type AssertExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type OptionalKeys<T extends object> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? K : never
}[keyof T]

type ExpectedProviderFor<H extends ActiveHarnessId> =
  H extends "github-copilot" ? "github-copilot-acp" : H
type ExpectedBuiltinProfileMap = {
  readonly [H in ActiveHarnessId]: HarnessProfile & {
    readonly id: H
    readonly provider: ExpectedProviderFor<H>
  }
}

export const CAPABILITY_DECISION_KEYS = [
  "defaultTier",
  "harnessOwnedPolicy",
  "modelFacet",
  "thinkingFacet",
  "parameterizedModelPicker",
  "effortOptionIds",
  "effortVocabulary",
  "effortSelection",
  "subagentQuotaFailover",
  "crossAccountLoadPatterns",
  "defaultRank",
  "defaultOutputLimit",
  "mcpBridge",
] as const satisfies readonly (keyof HarnessCapabilityDecisions)[]

export const SUPPLY_CHAIN_KEYS = [
  "autoDownloadAllowed",
  "unverifiedDownloadRefusal",
  "pinnedArchives",
] as const satisfies readonly (keyof HarnessSupplyChainPolicy)[]

type RemainingProfileOptionalKey =
  | "historicalProviders"
  | "delegatedModes"
  | "askingMode"
  | "askingModes"
  | "planMode"
  | "planModes"
  | "permissionsFacet"
  | "permissionMetadata"
  | "accountIsolation"
  | "signInAction"
  | "signOutAction"
  | "configAliases"

type SampleDecl = BuiltinHarnessProfileDeclarationFor<"devin", "devin", "defaultRank", "pinnedArchives">
type CopilotDecl = BuiltinHarnessProfileDeclarationFor<"github-copilot", "github-copilot-acp">

type BuiltinCapabilityTypeProofs = readonly [
  AssertTrue<AssertExact<typeof REGISTERED_PROFILE_BY_ID, ExpectedBuiltinProfileMap>>,
  AssertTrue<AssertExact<keyof HarnessCapabilityDecisions, (typeof CAPABILITY_DECISION_KEYS)[number]>>,
  AssertTrue<AssertExact<keyof HarnessSupplyChainPolicy, (typeof SUPPLY_CHAIN_KEYS)[number]>>,
  AssertTrue<
    AssertExact<
      OptionalKeys<Omit<HarnessProfile, keyof HarnessCapabilityDecisions | "supplyChain">>,
      RemainingProfileOptionalKey
    >
  >,
  AssertTrue<AssertExact<typeof devinProfile, ExpectedBuiltinProfileMap["devin"]>>,
  AssertTrue<AssertExact<typeof antigravityProfile, ExpectedBuiltinProfileMap["antigravity"]>>,
  AssertTrue<AssertExact<typeof claudeAcpProfile, ExpectedBuiltinProfileMap["claude-acp"]>>,
  AssertTrue<AssertExact<typeof cursorProfile, ExpectedBuiltinProfileMap["cursor"]>>,
  AssertTrue<AssertExact<typeof githubCopilotProfile, ExpectedBuiltinProfileMap["github-copilot"]>>,
  AssertTrue<AssertExact<typeof REGISTERED_PROFILES, readonly HarnessProfile[]>>,
  AssertTrue<AssertExact<typeof RUNTIME_PROFILES, readonly HarnessProfile[]>>,
  AssertTrue<IsAssignable<SampleDecl, ExpectedBuiltinProfileMap["devin"]>>,
  AssertFalse<IsAssignable<Omit<SampleDecl, "defaultTier">, SampleDecl>>,
  AssertFalse<IsAssignable<Omit<SampleDecl, "defaultTier"> & { readonly defaultTier: undefined }, SampleDecl>>,
  AssertFalse<IsAssignable<Omit<SampleDecl, "modelFacet">, SampleDecl>>,
  AssertFalse<IsAssignable<Omit<SampleDecl, "modelFacet"> & { readonly modelFacet: undefined }, SampleDecl>>,
  AssertFalse<IsAssignable<Omit<SampleDecl, "permissionMetadata">, SampleDecl>>,
  AssertFalse<
    IsAssignable<Omit<SampleDecl, "permissionMetadata"> & { readonly permissionMetadata: undefined }, SampleDecl>
  >,
  AssertFalse<IsAssignable<Omit<SampleDecl, "mcpBridge">, SampleDecl>>,
  AssertFalse<IsAssignable<Omit<SampleDecl, "mcpBridge"> & { readonly mcpBridge: Record<never, never> }, SampleDecl>>,
  AssertFalse<
    IsAssignable<Omit<SampleDecl, "mcpBridge"> & { readonly mcpBridge: { readonly toolMeta: undefined } }, SampleDecl>
  >,
  AssertFalse<IsAssignable<Omit<SampleDecl, "supplyChain">, SampleDecl>>,
  AssertFalse<
    IsAssignable<
      Omit<SampleDecl, "supplyChain"> & { readonly supplyChain: Omit<SampleDecl["supplyChain"], "autoDownloadAllowed"> },
      SampleDecl
    >
  >,
  AssertFalse<IsAssignable<Omit<SampleDecl, "defaultRank"> & { readonly defaultRank: false }, SampleDecl>>,
  AssertFalse<
    IsAssignable<
      Omit<SampleDecl, "supplyChain"> & {
        readonly supplyChain: Omit<SampleDecl["supplyChain"], "pinnedArchives"> & {
          readonly pinnedArchives: Record<string, never>
        }
      },
      SampleDecl
    >
  >,
  AssertFalse<IsAssignable<Omit<SampleDecl, "provider"> & { readonly provider: "cursor" }, SampleDecl>>,
  AssertFalse<IsAssignable<Omit<CopilotDecl, "provider"> & { readonly provider: "github-copilot" }, CopilotDecl>>,
  AssertTrue<
    IsAssignable<
      Omit<HarnessProfile, keyof HarnessCapabilityDecisions | "supplyChain" | "permissionMetadata">,
      HarnessProfile
    >
  >,
]

const _proofAnchor: BuiltinCapabilityTypeProofs | undefined = undefined
void _proofAnchor

export interface ExtractedBuiltinDeclaration {
  readonly omittedCapabilities: readonly string[]
  readonly omittedSupplyChain: readonly string[]
}

export const PROFILE_OWNER_STEM = "src/harness-profile-types"
const DECLARATION_TYPE_NAME = "BuiltinHarnessProfileDeclarationFor"
const REGISTRY_REL = "src/harnesses/registry.ts"
const BUNDLES_REL = "src/harnesses/bundles.ts"

const resolveRelativeStem = (fromRel: string, spec: string): string | undefined =>
  spec.startsWith("./") || spec.startsWith("../")
    ? normalize(join(dirname(fromRel), spec))
        .replaceAll("\\", "/")
        .replace(/\.(?:ts|tsx|mjs|js)$/, "")
        .replace(/\/index$/, "")
    : undefined

const unwrapParensOnly = (expr: ts.Expression): ts.Expression => {
  let current = expr
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

const isObjectFreezeCall = (expr: ts.Expression): expr is ts.CallExpression =>
  ts.isCallExpression(expr) &&
  ts.isPropertyAccessExpression(expr.expression) &&
  ts.isIdentifier(expr.expression.expression) &&
  expr.expression.expression.text === "Object" &&
  expr.expression.name.text === "freeze" &&
  expr.arguments.length > 0

const unwrapRegistryExpr = (expr: ts.Expression): ts.Expression => {
  let current = expr
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    isObjectFreezeCall(current)
  ) {
    current = isObjectFreezeCall(current) ? current.arguments[0]! : current.expression
  }
  return current
}

const literalText = (node: ts.Node | undefined): string | undefined => {
  if (node === undefined) return undefined
  const inner = ts.isExpression(node) ? unwrapParensOnly(node) : node
  return ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner) ? inner.text : undefined
}

const propertyKeyText = (name: ts.PropertyName): string | undefined =>
  ts.isIdentifier(name) ? name.text : literalText(name)

const ownLiteralPropertyKeys = (obj: ts.ObjectLiteralExpression): readonly string[] => {
  const keys: string[] = []
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const key = propertyKeyText(prop.name)
      if (key !== undefined) keys.push(key)
    }
  }
  return keys
}

const extractLiteralKeyUnion = (node: ts.TypeNode | undefined): readonly string[] | null => {
  if (node === undefined || node.kind === ts.SyntaxKind.NeverKeyword) return []
  if (ts.isParenthesizedTypeNode(node)) return extractLiteralKeyUnion(node.type)
  if (ts.isLiteralTypeNode(node)) {
    const text = literalText(node.literal)
    return text === undefined ? null : [text]
  }
  if (!ts.isUnionTypeNode(node)) return null
  const out: string[] = []
  for (const member of node.types) {
    const parsed = extractLiteralKeyUnion(member)
    if (parsed === null) return null
    out.push(...parsed)
  }
  return out
}

const inspectRegistryAndBundles = (
  sources: ReadonlyMap<string, string>,
  expectedIds: readonly string[],
): {
  readonly registeredProfileSymbols: ReadonlyMap<string, { readonly stem: string; readonly symbol: string }>
  readonly violations: string[]
} => {
  const violations: string[] = []
  const registeredProfileSymbols = new Map<string, { readonly stem: string; readonly symbol: string }>()

  const bundlesSrc = sources.get(BUNDLES_REL)
  if (bundlesSrc !== undefined) {
    const file = ts.createSourceFile(BUNDLES_REL, bundlesSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    let exportsFactory = false
    for (const stmt of file.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        const stem = resolveRelativeStem(BUNDLES_REL, stmt.moduleSpecifier.text)
        if (stem !== undefined && /^src\/harnesses\/[^/]+(?:\/.*)?$/.test(stem)) {
          violations.push(`vertical-import-in-bundles:${stmt.moduleSpecifier.text}`)
        }
      }
      if (
        ts.isVariableStatement(stmt) &&
        stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === "createHarnessBundleRegistry") {
            exportsFactory = true
          }
        }
      }
      if (
        ts.isFunctionDeclaration(stmt) &&
        stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
        stmt.name?.text === "createHarnessBundleRegistry"
      ) {
        exportsFactory = true
      }
    }
    if (!exportsFactory) violations.push(`missing-bundle-factory:${BUNDLES_REL}`)
  } else {
    violations.push(`missing-bundle-module:${BUNDLES_REL}`)
  }

  const registrySrc = sources.get(REGISTRY_REL)
  if (registrySrc === undefined) {
    violations.push(`missing-registry-module:${REGISTRY_REL}`)
    return { registeredProfileSymbols, violations }
  }

  const file = ts.createSourceFile(REGISTRY_REL, registrySrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const importedFromStem = new Map<string, { readonly stem: string; readonly imported: string }>()
  let importsBundleFactory = false
  let callsBundleFactoryWith: string | undefined
  const bundleArrayIds = new Set<string>()
  const bundleVarNames: string[] = []
  const profileMapBindings = new Map<string, string>()

  for (const stmt of file.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const stem = resolveRelativeStem(REGISTRY_REL, stmt.moduleSpecifier.text)
      const bindings = stmt.importClause?.namedBindings
      if (stem !== undefined && bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text
          importedFromStem.set(el.name.text, { stem, imported })
          if (stem === "src/harnesses/bundles" && imported === "createHarnessBundleRegistry") {
            importsBundleFactory = true
          }
        }
      }
      continue
    }
    if (!ts.isVariableStatement(stmt)) continue
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue
      const init = unwrapRegistryExpr(decl.initializer)
      if (decl.name.text === "BUILTIN_BUNDLES" && ts.isArrayLiteralExpression(init)) {
        for (const el of init.elements) {
          const inner = unwrapRegistryExpr(el)
          if (ts.isIdentifier(inner)) bundleVarNames.push(inner.text)
        }
      } else if (
        ts.isCallExpression(init) &&
        ts.isIdentifier(init.expression) &&
        init.expression.text === "createHarnessBundleRegistry"
      ) {
        const arg = init.arguments[0]
        if (arg !== undefined) {
          const innerArg = unwrapRegistryExpr(arg)
          if (ts.isIdentifier(innerArg)) callsBundleFactoryWith = innerArg.text
          else if (ts.isArrayLiteralExpression(innerArg)) {
            callsBundleFactoryWith = "<inline>"
            for (const el of innerArg.elements) {
              const item = unwrapRegistryExpr(el)
              if (ts.isIdentifier(item)) bundleVarNames.push(item.text)
            }
          }
        }
      } else if (decl.name.text === "REGISTERED_PROFILE_BY_ID" && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const key = propertyKeyText(prop.name)
          const value = unwrapRegistryExpr(prop.initializer)
          if (key !== undefined && ts.isIdentifier(value)) profileMapBindings.set(key, value.text)
        }
      }
    }
  }

  if (!importsBundleFactory || callsBundleFactoryWith === undefined) {
    violations.push(`missing-bundle-validation:${REGISTRY_REL}`)
  }

  for (const varName of bundleVarNames) {
    const origin = importedFromStem.get(varName)
    if (origin !== undefined && /^src\/harnesses\/[^/]+$/.test(origin.stem)) {
      const folderId = origin.stem.slice("src/harnesses/".length)
      bundleArrayIds.add(folderId)
    }
  }

  for (const id of expectedIds) {
    if (!bundleArrayIds.has(id)) {
      violations.push(`missing-bundle-registration:${id}`)
    }
    const localSym = profileMapBindings.get(id)
    if (localSym === undefined) {
      violations.push(`missing-registry-entry:${id}`)
      continue
    }
    const origin = importedFromStem.get(localSym)
    if (origin !== undefined) {
      registeredProfileSymbols.set(id, { stem: origin.stem, symbol: origin.imported })
    } else {
      registeredProfileSymbols.set(id, { stem: `src/harnesses/${id}`, symbol: localSym })
    }
  }

  return { registeredProfileSymbols, violations }
}

export const inspectBuiltinCapabilityDeclarations = (
  sources: ReadonlyMap<string, string>,
  expectedIds: readonly string[],
): { readonly declarations: ReadonlyMap<string, ExtractedBuiltinDeclaration>; readonly violations: string[] } => {
  const exportedDeclsByFile = new Map<string, Map<string, ts.Expression>>()
  const canonicalImportFiles = new Set<string>()
  const shadowedFiles = new Set<string>()
  const { registeredProfileSymbols, violations } = inspectRegistryAndBundles(sources, expectedIds)

  for (const [rel, source] of sources) {
    const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const isOwner = rel === `${PROFILE_OWNER_STEM}.ts`

    const scanShadows = (node: ts.Node): void => {
      if (
        !isOwner &&
        (ts.isTypeAliasDeclaration(node) ||
          ts.isInterfaceDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isEnumDeclaration(node) ||
          ts.isModuleDeclaration(node)) &&
        node.name !== undefined &&
        ts.isIdentifier(node.name) &&
        node.name.text === DECLARATION_TYPE_NAME
      ) {
        shadowedFiles.add(rel)
      }
      ts.forEachChild(node, scanShadows)
    }
    scanShadows(file)

    const decls = new Map<string, ts.Expression>()
    for (const stmt of file.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        const bindings = stmt.importClause?.namedBindings
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (el.name.text !== DECLARATION_TYPE_NAME) continue
            const imported = (el.propertyName ?? el.name).text
            if (
              !isOwner &&
              imported === DECLARATION_TYPE_NAME &&
              resolveRelativeStem(rel, stmt.moduleSpecifier.text) === PROFILE_OWNER_STEM
            ) {
              canonicalImportFiles.add(rel)
            } else {
              shadowedFiles.add(rel)
            }
          }
        }
        continue
      }
      if (
        !ts.isVariableStatement(stmt) ||
        !stmt.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        continue
      }
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue
        decls.set(decl.name.text, decl.initializer)
      }
    }
    exportedDeclsByFile.set(rel, decls)
  }

  for (const rel of [...shadowedFiles].sort()) violations.push(`shadowed-declaration-type:${rel}`)

  const declarations = new Map<string, ExtractedBuiltinDeclaration>()
  for (const id of expectedIds) {
    const binding = registeredProfileSymbols.get(id)
    if (binding === undefined) continue
    const profileRel = `${binding.stem}/profile.ts`
    const initRaw = exportedDeclsByFile.get(profileRel)?.get(binding.symbol)
    if (initRaw === undefined) {
      violations.push(`missing-declaration:${id}:${binding.symbol}`)
      continue
    }
    if (!canonicalImportFiles.has(profileRel)) {
      violations.push(`missing-canonical-declaration-import:${profileRel}`)
      continue
    }
    const init = unwrapParensOnly(initRaw)
    if (!ts.isSatisfiesExpression(init)) {
      violations.push(`missing-satisfies:${id}`)
      continue
    }
    const literal = unwrapParensOnly(init.expression)
    if (!ts.isObjectLiteralExpression(literal)) {
      violations.push(`non-literal-profile:${id}`)
      continue
    }
    if (
      !ts.isTypeReferenceNode(init.type) ||
      !ts.isIdentifier(init.type.typeName) ||
      init.type.typeName.text !== DECLARATION_TYPE_NAME
    ) {
      violations.push(`wrong-satisfies-target:${id}`)
      continue
    }
    const args = init.type.typeArguments ?? []
    const declaredId =
      args[0] !== undefined && ts.isLiteralTypeNode(args[0]) ? literalText(args[0].literal) : undefined
    if (declaredId !== id) {
      violations.push(`id-mismatch:${id}`)
      continue
    }
    const omittedCapabilities = extractLiteralKeyUnion(args[2])
    if (omittedCapabilities === null) {
      violations.push(`non-literal-omission:${id}:capabilities`)
      continue
    }
    const omittedSupplyChain = extractLiteralKeyUnion(args[3])
    if (omittedSupplyChain === null) {
      violations.push(`non-literal-omission:${id}:supplyChain`)
      continue
    }
    const omittedCapSet = new Set(omittedCapabilities)
    for (const key of ownLiteralPropertyKeys(literal)) {
      if (omittedCapSet.has(key)) violations.push(`omitted-key-present:${id}:${key}`)
    }
    const supplyProp = literal.properties.find(
      (prop): prop is ts.PropertyAssignment =>
        ts.isPropertyAssignment(prop) && propertyKeyText(prop.name) === "supplyChain",
    )
    if (supplyProp !== undefined) {
      const supplyLiteral = unwrapParensOnly(supplyProp.initializer)
      if (ts.isObjectLiteralExpression(supplyLiteral)) {
        const omittedSupplySet = new Set(omittedSupplyChain)
        for (const key of ownLiteralPropertyKeys(supplyLiteral)) {
          if (omittedSupplySet.has(key)) violations.push(`omitted-key-present:${id}:${key}`)
        }
      }
    }
    declarations.set(id, { omittedCapabilities, omittedSupplyChain })
  }
  return { declarations, violations }
}
