import { expandHomePath, isWindowsPlatform, pathFor, validateFileUriToPath, type CrossOsEnv } from "../cross-os-platform"
import { asPlainRecord } from "../protocol/plain-record"
import type { ProtectedAnchors } from "./harness-bundle"
import { foreignToolKindHostAction, NATIVE_NON_SPLIT_KINDS } from "./harness-permission-config"
import { decideProtectedAnchor, foreignPermissionFloor, type ForeignPermissionFloor, type NativePermissionRule } from "./permission-coverage"
import { isMcpResourceUri, isTrustedMcpRequest, resolveMcpCall, validateMcpUriOperand, type ForeignMcpIdentityCall, type ParsedMcpIdentity } from "./permission-mcp"
import type { McpCallEvidence } from "../wire-dialect-mcp"
import { extractPatchPaths, hasPatchHeaders, type PatchPathExtractionResult } from "./permission-patch"

export { extractPatchPaths, type PatchPathExtractionResult }

const CTRL_CHARS = /[\p{Cc}]/u
const CMD_CTRL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F]/u
const UNEXPANDABLE_TILDE = /^~(?![\\/]|$)/
const LIST_TOOL_NAMES: ReadonlySet<string> = new Set(["ls", "list", "list_dir", "list_directory"])
const GLOB_TOOL_NAMES: ReadonlySet<string> = new Set(["glob", "find_file_by_name"])
const FILE_KINDS: ReadonlySet<string> = new Set(["read", "edit", "write", "delete", "move"])
const FILE_TOOL_ROLES: ReadonlySet<string> = new Set(["read", "edit", "write"])
const slash = (value: string): string => value.replaceAll("\\", "/")
const nonBlankText = (val: unknown): string | undefined => (typeof val === "string" && val.trim() !== "" ? val.trim() : undefined)
const isAbsoluteRawPath = (raw: string): boolean => raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(raw) || /^file:/i.test(raw.trim()) || raw.startsWith("~")

export type ValidatedPathOperand = { readonly ok: true; readonly absolute: string } | { readonly ok: false; readonly detail: string }

export const validateAndNormalizePathOperand = (raw: string, cwd: string, env: CrossOsEnv): ValidatedPathOperand => {
  if (raw.includes("\0") || CTRL_CHARS.test(raw)) return { ok: false, detail: "path operand contains null or control characters" }
  if (raw.trim() === "") return { ok: false, detail: "path operand is empty" }
  const uri = validateFileUriToPath(raw, env.platform)
  if (!uri.ok) return uri
  if (uri.value === raw && UNEXPANDABLE_TILDE.test(raw)) return { ok: false, detail: "unexpandable tilde-user path operand" }
  return { ok: true, absolute: pathFor(env.platform).resolve(cwd, expandHomePath(uri.value, env)) }
}

export interface ForeignPermissionSpellings {
  readonly command?: readonly string[]
  readonly workdir?: readonly string[]
  readonly path?: readonly string[]
  readonly paths?: readonly string[]
  readonly url?: readonly string[]
  readonly pattern?: readonly string[]
  readonly query?: readonly string[]
  readonly patchText?: readonly string[]
  readonly mcpServer?: readonly string[]
  readonly mcpTool?: readonly string[]
}

const DEFAULT_SPELLINGS: Required<ForeignPermissionSpellings> = {
  command: ["command", "cmd"],
  workdir: ["workdir", "cwd", "working_directory", "workingDirectory"],
  path: ["path", "file_path", "filePath", "target_file", "targetFile", "absolute_path", "notebook_path", "directory", "dir"],
  paths: ["paths", "Paths"],
  url: ["url", "Url", "URL", "uri", "Uri"],
  pattern: ["pattern", "glob"],
  query: ["query", "searchTerm", "search_term"],
  patchText: ["patchText", "patch_text", "PatchText", "patch"],
  mcpServer: ["mcpServer", "mcp_server", "serverName", "server_name", "ServerName", "McpServer"],
  mcpTool: ["mcpTool", "mcp_tool", "toolName", "tool_name", "ToolName", "McpTool"],
}

export interface ForeignPermissionCallInput {
  readonly toolCallId?: unknown
  readonly name?: unknown
  readonly toolRole?: string
  readonly kind?: unknown
  readonly title?: unknown
  readonly rawInput?: unknown
  readonly locations?: unknown
  readonly content?: unknown
  readonly diffs?: unknown
  readonly _meta?: unknown
  readonly mcpServerHint?: string
  readonly mcpToolHint?: string
  readonly permissionPrefix: string
  readonly cwd: string
  readonly env: CrossOsEnv
  readonly floor?: ForeignPermissionFloor
  readonly protectedAnchors?: ProtectedAnchors
  readonly rules?: readonly NativePermissionRule[]
  readonly spellings?: ForeignPermissionSpellings
  readonly extractMcpCall?: (call: ForeignMcpIdentityCall & { readonly _meta?: unknown }) => McpCallEvidence
  readonly canonicalizeMcpRawInput?: (rawInput: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>
}

export interface NormalizedExternalPath {
  readonly absolute: string
  readonly isDirectory: boolean
}

export type PermissionRefusalReason =
  | "malformed-operand"
  | "conflicting-aliases"
  | "disallowed-url"
  | "credentialed-url"
  | "malformed-mcp-token"
  | "native-kind-shadowing"
  | "protected-anchor"

export type NormalizedForeignPermissionCall =
  | {
    readonly kind: "normalized"
    readonly classificationKind: "tool" | "url" | "mcp"
    readonly action: string
    readonly op: "read" | "write" | "other"
    readonly resources: readonly string[]
    readonly rawResources: readonly string[]
    readonly externalPaths: readonly NormalizedExternalPath[]
    readonly anchorPaths?: readonly string[]
    readonly mcpServer?: string
    readonly mcpTool?: string
    readonly forceAsk?: boolean
    readonly save?: undefined
    readonly askUnsaveable?: boolean
    readonly hasPatternOrQuery: boolean
    readonly isFallback: boolean
  }
  | {
    readonly kind: "ask-unsaveable"
    readonly action: string
    readonly resources: readonly string[]
    readonly op: "other"
    readonly forceAsk: true
    readonly save: undefined
    readonly externalPaths: readonly NormalizedExternalPath[]
    readonly anchorPaths?: readonly string[]
    readonly reason: string
  }
  | { readonly kind: "refused"; readonly reason: PermissionRefusalReason; readonly detail: string }

type Refusal = Extract<NormalizedForeignPermissionCall, { kind: "refused" }>
type AliasRead = { readonly ok: true; readonly value: string | undefined; readonly nonStandard?: boolean } | Refusal

const refuse = (reason: PermissionRefusalReason, detail: string): Refusal => ({ kind: "refused", reason, detail })
const hasAnyKey = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean => keys.some((k) => record[k] !== undefined)

const readStringAlias = (
  record: Readonly<Record<string, unknown>>,
  field: string,
  keys: readonly string[],
  opts: { readonly trim?: boolean; readonly allowBlank?: boolean; readonly ctrl?: RegExp } = {},
): AliasRead => {
  const seen = new Set<string>()
  let first: string | undefined
  let nonStandard = false
  for (const key of keys) {
    const val = record[key]
    if (val === undefined) continue
    if (typeof val !== "string") { nonStandard = true; continue }
    if (opts.ctrl !== undefined && opts.ctrl.test(val)) return refuse("malformed-operand", `control characters in ${field} operand`)
    if (!opts.allowBlank && val.trim() === "") { nonStandard = true; continue }
    const normalized = opts.trim ? val.trim() : val
    first ??= normalized
    seen.add(normalized)
  }
  if (seen.size > 1) return refuse("conflicting-aliases", `conflicting ${field} aliases`)
  return nonStandard ? { ok: true, value: first, nonStandard: true } : { ok: true, value: first }
}

const readMultiPaths = (
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): { readonly ok: true; readonly values: readonly string[]; readonly nonStandard?: boolean } | Refusal => {
  const out: string[] = []
  let nonStandard = false
  for (const key of keys) {
    const val = record[key]
    if (val === undefined) continue
    const items = typeof val === "string" ? [val] : Array.isArray(val) ? val : undefined
    if (items === undefined) { nonStandard = true; continue }
    for (const item of items) {
      if (typeof item !== "string") { nonStandard = true; continue }
      if (CTRL_CHARS.test(item)) return refuse("malformed-operand", "invalid paths operand")
      if (item.trim() === "") { nonStandard = true; continue }
      out.push(item)
    }
  }
  return { ok: true, values: out, ...(nonStandard ? { nonStandard: true } : {}) }
}

const parseRawInputContainer = (
  rawInput: unknown,
  isPatchTool: boolean,
): { readonly ok: true; readonly record: Readonly<Record<string, unknown>>; readonly barePatchText?: string; readonly nonStandardReason?: string } | Refusal => {
  if (rawInput === undefined || rawInput === null) return { ok: true, record: {} }
  if (typeof rawInput === "string") {
    if (CMD_CTRL_CHAR_RE.test(rawInput)) return refuse("malformed-operand", "rawInput contains control characters")
    if (rawInput.trim() === "") return { ok: true, record: {} }
    try {
      const obj = asPlainRecord(JSON.parse(rawInput))
      return obj === undefined ? { ok: true, record: {}, nonStandardReason: "non-object-raw-input" } : { ok: true, record: obj }
    } catch {
      return isPatchTool ? { ok: true, record: {}, barePatchText: rawInput } : { ok: true, record: {}, nonStandardReason: "non-object-raw-input" }
    }
  }
  const obj = asPlainRecord(rawInput)
  return obj === undefined ? { ok: true, record: {}, nonStandardReason: "non-object-raw-input" } : { ok: true, record: obj }
}

const parseDiffArray = (raw: unknown): { readonly ok: true; readonly paths: readonly string[] } | Refusal => {
  if (!Array.isArray(raw)) return refuse("malformed-operand", "malformed toolCall.diffs block")
  const paths: string[] = []
  for (const item of raw) {
    const rec = asPlainRecord(item)
    if (rec === undefined || (rec.type !== undefined && rec.type !== "diff") || typeof rec.path !== "string" || rec.path.trim() === "" || CTRL_CHARS.test(rec.path) || typeof rec.newText !== "string" || (rec.oldText !== undefined && rec.oldText !== null && typeof rec.oldText !== "string")) {
      return refuse("malformed-operand", "malformed toolCall.diffs block")
    }
    paths.push(rec.path)
  }
  return { ok: true, paths }
}

const extractStructuralPaths = (input: Pick<ForeignPermissionCallInput, "content" | "diffs" | "locations">): { readonly ok: true; readonly paths: readonly string[] } | Refusal => {
  const paths: string[] = []
  if (input.content !== undefined && input.content !== null) {
    if (!Array.isArray(input.content)) return refuse("malformed-operand", "toolCall.content must be an array")
    const diffItems: unknown[] = []
    for (const item of input.content) {
      const rec = asPlainRecord(item)
      if (rec === undefined) return refuse("malformed-operand", "malformed toolCall.content block")
      if (rec.type === "diff") diffItems.push(item)
    }
    if (diffItems.length > 0) { const parsed = parseDiffArray(diffItems); if (!("ok" in parsed)) return parsed; paths.push(...parsed.paths) }
  }
  if (input.diffs !== undefined) { const parsed = parseDiffArray(input.diffs); if (!("ok" in parsed)) return parsed; paths.push(...parsed.paths) }
  if (input.locations !== undefined) {
    if (!Array.isArray(input.locations)) return refuse("malformed-operand", "malformed toolCall.locations row")
    for (const item of input.locations) {
      const rec = asPlainRecord(item)
      if (rec === undefined || typeof rec.path !== "string" || rec.path.trim() === "" || CTRL_CHARS.test(rec.path)) return refuse("malformed-operand", "malformed toolCall.locations row")
      paths.push(rec.path)
    }
  }
  return { ok: true, paths }
}

const insideBoundary = (cwd: string, absolute: string, platform: string): boolean => {
  const p = pathFor(platform)
  const fold = (v: string): string => (isWindowsPlatform(platform) ? v.toLowerCase() : v)
  const rel = p.relative(fold(p.resolve(cwd)), fold(absolute))
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !p.isAbsolute(rel))
}

const createPathAccumulator = (input: ForeignPermissionCallInput) => {
  const pathResources: string[] = [], rawPathResources: string[] = [], externalPaths: NormalizedExternalPath[] = [], anchorPaths: string[] = []
  const floor = input.floor ?? foreignPermissionFloor(input.cwd, input.env.platform, input.protectedAnchors)
  const rules = input.rules ?? [], p = pathFor(input.env.platform)
  let forceAskPatch = false
  return {
    pathResources, rawPathResources, externalPaths, anchorPaths,
    patchForceAsk: () => forceAskPatch,
    register: (rawValue: string, isDirectory: boolean, fromPatch: boolean): Refusal | undefined => {
      const validated = validateAndNormalizePathOperand(rawValue, input.cwd, input.env)
      if (!validated.ok) return refuse("malformed-operand", validated.detail)
      const inside = insideBoundary(input.cwd, validated.absolute, input.env.platform)
      if (fromPatch && !inside && !isAbsoluteRawPath(rawValue)) return refuse("malformed-operand", "apply_patch relative path escapes workspace boundary")
      if (fromPatch) {
        const anchor = decideProtectedAnchor({ rules, floor, action: "edit", resources: [validated.absolute] })
        if (anchor?.effect === "deny") return refuse("protected-anchor", `apply_patch target hits protected anchor: ${rawValue}`)
        if (anchor?.effect === "ask") forceAskPatch = true
      }
      anchorPaths.push(validated.absolute)
      if (!inside) externalPaths.push({ absolute: validated.absolute, isDirectory })
      if (!isDirectory) {
        const rawRes = inside ? p.relative(p.resolve(input.cwd), validated.absolute) || "." : validated.absolute
        rawPathResources.push(rawRes)
        pathResources.push(slash(rawRes))
      }
      return undefined
    },
  }
}

export const normalizeForeignPermissionCall = (input: ForeignPermissionCallInput): NormalizedForeignPermissionCall => {
  const sp: Required<ForeignPermissionSpellings> = { ...DEFAULT_SPELLINGS, ...input.spellings }
  const rawKind = typeof input.kind === "string" && input.kind.length > 0 ? input.kind.toLowerCase() : undefined
  const toolNameRaw = nonBlankText(input.name)
  const toolNameLower = toolNameRaw?.toLowerCase()
  const explicitPatchTool = input.toolRole === "patch" || toolNameLower === "apply_patch"
  const isListTool = input.toolRole === "list" || (toolNameLower !== undefined && LIST_TOOL_NAMES.has(toolNameLower))
  const isGlobTool = input.toolRole === "glob" || (toolNameLower !== undefined && GLOB_TOOL_NAMES.has(toolNameLower))
  const isWebSearchTool = input.toolRole === "websearch" || toolNameLower === "websearch" || toolNameLower === "web_search"
  const isSkillTool = input.toolRole === "skill" || toolNameLower === "skill"
  const fallbackLabel = nonBlankText(input.title) ?? nonBlankText(input.toolCallId) ?? "foreign tool call"
  const bareEditPatch = rawKind === "edit" && typeof input.rawInput === "string" && hasPatchHeaders(input.rawInput)
  const rawParsed = parseRawInputContainer(input.rawInput, explicitPatchTool || bareEditPatch)
  if (!("ok" in rawParsed)) return rawParsed
  const { record, barePatchText, nonStandardReason } = rawParsed
  const inferredPatchTool =
    !explicitPatchTool &&
    rawKind === "edit" &&
    !hasAnyKey(record, sp.path) &&
    !hasAnyKey(record, sp.paths) &&
    (barePatchText !== undefined || sp.patchText.some((k) => typeof record[k] === "string" && hasPatchHeaders(record[k])))
  const isPatchTool = explicitPatchTool || inferredPatchTool
  const structPaths = extractStructuralPaths(input)
  if (!("ok" in structPaths)) return structPaths
  const paths = createPathAccumulator(input)
  let nonStandardOperand = false
  const readAlias = (field: string, keys: readonly string[], opts?: { readonly trim?: boolean; readonly allowBlank?: boolean; readonly ctrl?: RegExp }): AliasRead => {
    const res = readStringAlias(record, field, keys, opts)
    if ("ok" in res && res.nonStandard) nonStandardOperand = true
    return res
  }
  const unsaveable = (action: string, reason: string): NormalizedForeignPermissionCall => ({
    kind: "ask-unsaveable", action, resources: [fallbackLabel], op: "other", forceAsk: true, save: undefined,
    externalPaths: paths.externalPaths, ...(paths.anchorPaths.length > 0 ? { anchorPaths: [...new Set(paths.anchorPaths)] } : {}), reason,
  })
  const normalized = (
    classificationKind: "tool" | "url" | "mcp", action: string, op: "read" | "write" | "other",
    resources: readonly string[], rawResources: readonly string[], hasPatternOrQuery = false,
    extra: { readonly mcpServer?: string; readonly mcpTool?: string } = {},
  ): NormalizedForeignPermissionCall => ({
    kind: "normalized", classificationKind, action, op,
    resources: [...new Set(resources)], rawResources: [...new Set(rawResources)], externalPaths: paths.externalPaths,
    ...(paths.anchorPaths.length > 0 ? { anchorPaths: [...new Set(paths.anchorPaths)] } : {}),
    ...(extra.mcpServer === undefined ? {} : { mcpServer: extra.mcpServer }),
    ...(extra.mcpTool === undefined ? {} : { mcpTool: extra.mcpTool }),
    ...(paths.patchForceAsk() || nonStandardOperand ? { forceAsk: true, save: undefined } : {}),
    ...(nonStandardOperand ? { askUnsaveable: true } : {}),
    hasPatternOrQuery, isFallback: false,
  })
  if (nonStandardReason !== undefined && structPaths.paths.length === 0) {
    return unsaveable(isSkillTool ? "skill" : foreignToolKindHostAction(input.kind, input.permissionPrefix), nonStandardReason)
  }
  const isProtectedNative = rawKind !== undefined && NATIVE_NON_SPLIT_KINDS.has(rawKind)
  const hasConflictingRole = input.toolRole !== undefined
  const rawHasUrl = hasAnyKey(record, sp.url)
  const rawHasMcp = hasAnyKey(record, sp.mcpServer) || hasAnyKey(record, sp.mcpTool)
  if (hasConflictingRole && rawHasMcp) return refuse("native-kind-shadowing", `${input.toolRole} ask cannot carry MCP server/tool operands`)
  const skillShadowsNative = isSkillTool && (rawHasMcp || rawHasUrl || hasAnyKey(record, sp.path) || hasAnyKey(record, sp.paths) || hasAnyKey(record, sp.workdir) || input.mcpServerHint !== undefined || input.mcpToolHint !== undefined || (rawKind !== undefined && rawKind !== "other"))
  if (skillShadowsNative) return refuse("native-kind-shadowing", "skill ask cannot carry MCP, path, url, or native-kind operands")
  if (isSkillTool) {
    const skillRead = readAlias("skill", ["skill", "name", "id", "search", "query"], { trim: true, ctrl: CTRL_CHARS })
    if (!("ok" in skillRead)) return skillRead
    return skillRead.value === undefined ? unsaveable("skill", skillRead.nonStandard ? "non-standard-operand" : "missing-skill-operand") : normalized("tool", "skill", "other", [skillRead.value], [skillRead.value])
  }
  const dialectMcpEvidence = !hasConflictingRole && !isPatchTool && !isListTool && !isGlobTool && !isWebSearchTool && !isSkillTool
    ? input.extractMcpCall?.({
        ...(toolNameRaw === undefined ? {} : { name: toolNameRaw }),
        kind: input.kind,
        title: input.title,
        rawInput: record,
        ...(input.content === undefined ? {} : { content: input.content }),
        ...(input._meta === undefined ? {} : { _meta: input._meta }),
      })
    : undefined
  // CS-SEC-02: never trust title or unstructured content fallback to classify permissions.
  const dialectMcpIdentity: ParsedMcpIdentity | undefined =
    dialectMcpEvidence === undefined || dialectMcpEvidence.kind === "none"
      ? undefined
      : dialectMcpEvidence.kind === "conflict"
        ? { server: "", conflict: true }
        : (dialectMcpEvidence.kind === "tool-call" || dialectMcpEvidence.kind === "list-tools") &&
            dialectMcpEvidence.source !== "title" &&
            dialectMcpEvidence.source !== "content"
          ? { server: dialectMcpEvidence.server, tool: dialectMcpEvidence.tool }
          : undefined
  const dialectRawServer =
    dialectMcpEvidence !== undefined &&
    (dialectMcpEvidence.kind === "tool-call" || dialectMcpEvidence.kind === "list-tools") &&
    dialectMcpEvidence.source !== "title" &&
    dialectMcpEvidence.source !== "content"
      ? dialectMcpEvidence.rawServer
      : undefined
  const isTrustedMcp = isTrustedMcpRequest({
    hasConflictingRole, isPatchTool, isListTool, isGlobTool, isWebSearchTool,
    toolNameRaw, toolNameLower, record, mcpServerKeys: sp.mcpServer, urlKeys: sp.url,
    ...(input.mcpServerHint === undefined ? {} : { mcpServerHint: input.mcpServerHint }),
    ...(input.mcpToolHint === undefined ? {} : { mcpToolHint: input.mcpToolHint }),
    ...(dialectMcpIdentity === undefined ? {} : { dialectMcpIdentity }),
  })
  const executeBlockedMcp = rawKind === "execute" && (hasAnyKey(record, sp.command) || hasAnyKey(record, sp.workdir) || hasAnyKey(record, sp.path) || hasAnyKey(record, sp.paths))
  const mayCarryMcp = rawKind === "read" || (rawKind === "execute" && !executeBlockedMcp)
  if (!isTrustedMcp) {
    if (isProtectedNative && rawHasUrl) return refuse("native-kind-shadowing", `native ${rawKind} ask cannot carry a url operand`)
    if ((rawKind === "fetch" || (isProtectedNative && !mayCarryMcp)) && rawHasMcp) return refuse("native-kind-shadowing", `${rawKind} ask cannot carry MCP server/tool operands`)
  }

  const mayResolveMcp = isTrustedMcp || (!isProtectedNative && rawKind !== "fetch" && rawHasMcp) ||
    (mayCarryMcp && structPaths.paths.length === 0 && rawHasMcp && !hasAnyKey(record, sp.path) && !hasAnyKey(record, sp.paths))
  if (mayResolveMcp) {
    const mcpRecord = input.canonicalizeMcpRawInput !== undefined ? input.canonicalizeMcpRawInput(record) : record
    const srvRead = readStringAlias(mcpRecord, "mcpServer", sp.mcpServer, { trim: true, ctrl: CTRL_CHARS })
    if (!("ok" in srvRead)) return srvRead
    if (srvRead.nonStandard) nonStandardOperand = true
    const hasDecodedNestedMcpTool =
      dialectMcpIdentity !== undefined &&
      dialectMcpIdentity.conflict !== true &&
      mcpRecord["variant"] === "MCPTool" &&
      asPlainRecord(mcpRecord["mcpTool"]) !== undefined
    const mcpToolKeys = hasDecodedNestedMcpTool ? sp.mcpTool.filter((key) => key !== "mcpTool") : sp.mcpTool
    const toolRead = readStringAlias(mcpRecord, "mcpTool", mcpToolKeys, { trim: true, ctrl: CTRL_CHARS })
    if (!("ok" in toolRead)) return toolRead
    if (toolRead.nonStandard) nonStandardOperand = true
    const urlCheck = rawHasUrl ? readAlias("url", sp.url, { trim: true, ctrl: CTRL_CHARS }) : { ok: true as const, value: undefined }
    if (!("ok" in urlCheck)) return urlCheck
    if (urlCheck.value !== undefined) {
      const uriErr = validateMcpUriOperand(urlCheck.value)
      if (!uriErr.ok) return refuse(uriErr.reason, uriErr.detail)
    }
    const canonicalSrvValue =
      dialectRawServer !== undefined && dialectMcpIdentity !== undefined && srvRead.value === dialectRawServer
        ? dialectMcpIdentity.server
        : srvRead.value
    const canonicalRecord =
      dialectRawServer !== undefined &&
      dialectMcpIdentity !== undefined &&
      (mcpRecord["server"] === dialectRawServer || mcpRecord["Server"] === dialectRawServer)
        ? {
            ...mcpRecord,
            ...(mcpRecord["server"] === dialectRawServer ? { server: dialectMcpIdentity.server } : {}),
            ...(mcpRecord["Server"] === dialectRawServer ? { Server: dialectMcpIdentity.server } : {}),
          }
        : mcpRecord
    const resolvedMcp = resolveMcpCall({
      toolNameRaw, toolNameLower, record: canonicalRecord, srvValue: canonicalSrvValue, toolValue: toolRead.value,
      ...(srvRead.nonStandard ? { srvNonStandard: true } : {}),
      ...(toolRead.nonStandard ? { toolNonStandard: true } : {}),
      ...(input.mcpServerHint === undefined ? {} : { mcpServerHint: input.mcpServerHint }),
      ...(input.mcpToolHint === undefined ? {} : { mcpToolHint: input.mcpToolHint }),
      ...(dialectMcpIdentity === undefined ? {} : { dialectMcpIdentity }),
      permissionPrefix: input.permissionPrefix, pathKeys: sp.path, multiPathKeys: sp.paths, workdirKeys: sp.workdir, urlKeys: sp.url,
    })
    if (resolvedMcp.kind === "invalid") return refuse(resolvedMcp.reason, resolvedMcp.detail)
    if (resolvedMcp.kind === "missing-token") return unsaveable(resolvedMcp.action, "missing-mcp-token")
    if (resolvedMcp.kind === "resolved") {
      for (const extracted of resolvedMcp.candidatePaths) { const err = paths.register(extracted.raw, extracted.isDirectory, false); if (err !== undefined) return err }
      for (const rawPath of [...new Set(structPaths.paths)]) { const err = paths.register(rawPath, false, false); if (err !== undefined) return err }
      return normalized("mcp", resolvedMcp.action, "other", [resolvedMcp.resource], [resolvedMcp.resource], false, { mcpServer: resolvedMcp.mcpServer, ...(resolvedMcp.mcpTool === undefined ? {} : { mcpTool: resolvedMcp.mcpTool }) })
    }
  }

  const allowWebSearch = isWebSearchTool && (!isProtectedNative || rawKind === "search")
  const allowListOrGlob = !isProtectedNative || rawKind === "search" || rawKind === "read"
  const listToolActive = isListTool && allowListOrGlob
  const globToolActive = isGlobTool && allowListOrGlob
  const readsPaths =
    isPatchTool || listToolActive || globToolActive || rawKind === "search" ||
    (rawKind !== undefined && FILE_KINDS.has(rawKind)) ||
    (!isProtectedNative && rawKind !== "fetch" && (hasAnyKey(record, sp.path) || hasAnyKey(record, sp.paths)))
  const rawPathTargets: string[] = [...structPaths.paths]
  const patchTargets: string[] = []
  if (readsPaths) {
    const singlePath = readAlias("path", sp.path, { ctrl: CTRL_CHARS })
    if (!("ok" in singlePath)) return singlePath
    if (singlePath.value !== undefined) rawPathTargets.push(singlePath.value)
    const multi = readMultiPaths(record, sp.paths)
    if (!("ok" in multi)) return multi
    if (multi.nonStandard) nonStandardOperand = true
    rawPathTargets.push(...multi.values)
  }
  if (isPatchTool) {
    const patchRead = readAlias("patchText", sp.patchText, { allowBlank: true })
    if (!("ok" in patchRead)) return patchRead
    const patchText = patchRead.value ?? barePatchText
    if (patchText !== undefined && patchText.trim() !== "") {
      const extracted = extractPatchPaths(patchText)
      if (!extracted.ok) return refuse("malformed-operand", extracted.detail)
      if (extracted.paths.length === 0) return refuse("malformed-operand", "apply_patch patchText carries no valid target file paths")
      patchTargets.push(...extracted.paths)
    }
  }
  const workdirRead = hasAnyKey(record, sp.workdir) ? readAlias("workdir", sp.workdir, { ctrl: CTRL_CHARS }) : { ok: true as const, value: undefined }
  if (!("ok" in workdirRead)) return workdirRead
  for (const rawPath of [...new Set(rawPathTargets)]) { const err = paths.register(rawPath, false, false); if (err !== undefined) return err }
  for (const rawPath of [...new Set(patchTargets)]) { const err = paths.register(rawPath, false, true); if (err !== undefined) return err }
  if (workdirRead.value !== undefined) { const err = paths.register(workdirRead.value, true, false); if (err !== undefined) return err }
  if ((rawKind === "read" || rawKind === "execute") && (paths.pathResources.length > 0 || paths.externalPaths.length > 0) && rawHasMcp) {
    return refuse("native-kind-shadowing", `native ${rawKind} ask with path operands cannot carry MCP server/tool operands`)
  }

  if (rawKind === "fetch" || allowWebSearch || (!isProtectedNative && rawHasUrl)) {
    const urlRead = readAlias("url", sp.url, { trim: true, ctrl: CTRL_CHARS })
    if (!("ok" in urlRead)) return urlRead
    if (urlRead.value !== undefined) {
      const uriErr = validateMcpUriOperand(urlRead.value)
      if (!uriErr.ok) return refuse(uriErr.reason, uriErr.detail)
      if (/^file:/i.test(urlRead.value)) {
        const err = paths.register(urlRead.value, false, false)
        if (err !== undefined) return err
        return normalized("tool", `${input.permissionPrefix}other`, "other", paths.pathResources, paths.rawPathResources)
      }
      if (isMcpResourceUri(urlRead.value)) return unsaveable(`${input.permissionPrefix}mcp`, "mcp-resource-uri")
      let parsed: URL
      try { parsed = new URL(urlRead.value) } catch { return refuse("disallowed-url", "URL operand is not a valid URL") }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return refuse("disallowed-url", `URL protocol "${parsed.protocol}" is not permitted`)
      return normalized("url", "webfetch", "other", [parsed.href], [urlRead.value])
    }
    const queryRead = readAlias("query", sp.query, { ctrl: CTRL_CHARS })
    if (!("ok" in queryRead)) return queryRead
    if (queryRead.value !== undefined) return normalized("tool", "websearch", "other", [queryRead.value], [queryRead.value], true)
    return unsaveable(allowWebSearch ? "websearch" : "webfetch", allowWebSearch ? "missing-websearch-query" : "missing-fetch-url")
  }

  if (rawKind === "execute" || input.toolRole === "shell") {
    const cmdRead = readAlias("command", sp.command, { ctrl: CMD_CTRL_CHAR_RE })
    if (!("ok" in cmdRead)) return cmdRead
    return cmdRead.value === undefined ? unsaveable("shell", cmdRead.nonStandard ? "non-standard-operand" : "missing-execute-command") : normalized("tool", "shell", "other", [cmdRead.value], [cmdRead.value])
  }

  if (listToolActive || globToolActive || rawKind === "search") {
    const patRead = readAlias("pattern", sp.pattern, { ctrl: CTRL_CHARS })
    if (!("ok" in patRead)) return patRead
    const qRead = readAlias("query", sp.query, { ctrl: CTRL_CHARS })
    if (!("ok" in qRead)) return qRead
    const searchTokens = [patRead.value, qRead.value].filter((v): v is string => v !== undefined)
    if (listToolActive) return normalized("tool", "list", "read", paths.pathResources.length > 0 ? paths.pathResources : ["."], paths.pathResources.length > 0 ? paths.rawPathResources : ["."])
    if (globToolActive) {
      const combined = [...paths.pathResources, ...searchTokens]
      return combined.length === 0 ? unsaveable("glob", "missing-glob-operand") : normalized("tool", "glob", "read", combined, [...paths.rawPathResources, ...searchTokens], true)
    }
    return searchTokens.length === 0 ? unsaveable("grep", patRead.nonStandard || qRead.nonStandard ? "non-standard-operand" : "missing-search-operand") : normalized("tool", "grep", "other", [...paths.pathResources, ...searchTokens], [...paths.rawPathResources, ...searchTokens], true)
  }

  if (isPatchTool || (rawKind !== undefined && FILE_KINDS.has(rawKind)) || (input.toolRole !== undefined && FILE_TOOL_ROLES.has(input.toolRole))) {
    const roleGoverns = input.toolRole !== undefined && FILE_TOOL_ROLES.has(input.toolRole) && (rawKind === undefined || rawKind === "other")
    const action = !isPatchTool && (roleGoverns ? input.toolRole === "read" : rawKind === "read") ? "read" : "edit"
    return paths.pathResources.length === 0 ? unsaveable(action, nonStandardOperand ? "non-standard-operand" : "missing-path-operand") : normalized("tool", action, action === "read" ? "read" : "write", paths.pathResources, paths.rawPathResources)
  }

  const action = foreignToolKindHostAction(input.kind, input.permissionPrefix)
  return paths.pathResources.length > 0 ? normalized("tool", action, "other", paths.pathResources, paths.rawPathResources) : unsaveable(action, "unmapped-tool-operands")
}
