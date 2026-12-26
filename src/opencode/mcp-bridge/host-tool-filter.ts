import type { LanguageModelV3CallOptions, LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { normalizedOpenCodeName } from "../../core/permission-mcp"
import { asPlainRecord, isPlainRecord } from "../../protocol/plain-record"
import type { BridgedHostToolDefinition, HostToolMetadata } from "../provider-types"

const BUILTIN_ELIGIBLE_HOST_TOOLS: ReadonlySet<string> = new Set([
  "execute",
  "question",
  "skill",
])

const ALWAYS_EXCLUDED_HOST_TOOLS: ReadonlySet<string> = new Set([
  "subagent",
  "read",
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "shell",
  "bash",
  "glob",
  "grep",
  "ls",
  "list",
  "webfetch",
  "websearch",
  "codesearch",
  "todowrite",
  "todoread",
  "notebookedit",
])

export interface HostToolFilterInput {
  readonly tools: LanguageModelV3CallOptions["tools"]
  readonly hostTools?: readonly HostToolMetadata[]
  readonly hostMcpServers?: readonly string[]
  readonly hostMcpServersKnown?: boolean
}

const normalizeAmbientServerTokens = (servers: readonly string[] | undefined): ReadonlySet<string> => {
  const tokens = new Set<string>()
  for (const raw of servers ?? []) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const lower = trimmed.toLowerCase()
    tokens.add(lower)
    const openCodeNorm = normalizedOpenCodeName(trimmed).toLowerCase()
    if (openCodeNorm.length > 0) {
      tokens.add(openCodeNorm)
      const underscoreNorm = openCodeNorm.replaceAll("-", "_")
      if (underscoreNorm.length > 0) tokens.add(underscoreNorm)
    }
  }
  return tokens
}

const matchesAmbientMcpServer = (
  toolName: string,
  namespace: string | undefined,
  ambientServers: ReadonlySet<string>,
): boolean => {
  if (ambientServers.size === 0) return false
  if (namespace !== undefined) {
    const trimmedNs = namespace.trim()
    const lowerNs = trimmedNs.toLowerCase()
    const normNs = normalizedOpenCodeName(trimmedNs).toLowerCase()
    const underNs = normNs.replaceAll("-", "_")
    if (
      ambientServers.has(lowerNs) ||
      (normNs.length > 0 && ambientServers.has(normNs)) ||
      (underNs.length > 0 && ambientServers.has(underNs))
    ) {
      return true
    }
  }
  const lower = toolName.toLowerCase()
  for (const server of ambientServers) {
    if (
      lower.startsWith(`${server}_`) ||
      lower.startsWith(`${server}__`) ||
      lower.startsWith(`${server}.`) ||
      lower.startsWith(`${server}:`) ||
      lower.startsWith(`${server}/`) ||
      lower.startsWith(`mcp_${server}_`) ||
      lower.startsWith(`mcp__${server}__`)
    ) {
      return true
    }
  }
  return false
}

const isAlwaysExcludedToolName = (name: string): boolean => {
  const lower = name.trim().toLowerCase()
  if (lower.length === 0) return true
  if (lower.startsWith("opencode_subagent")) return true
  return ALWAYS_EXCLUDED_HOST_TOOLS.has(lower)
}

const normalizeToolInputSchema = (raw: unknown): Readonly<Record<string, unknown>> => {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return { type: "object", properties: {} }
  return typeof rec["type"] === "string" ? rec : { type: "object", ...rec }
}

const isFunctionTool = (tool: unknown): tool is LanguageModelV3FunctionTool =>
  isPlainRecord(tool) && tool["type"] === "function" && typeof tool["name"] === "string" && tool["name"].trim().length > 0

export const filterEligibleHostTools = (input: HostToolFilterInput): readonly BridgedHostToolDefinition[] => {
  if (!Array.isArray(input.tools) || input.tools.length === 0) return []
  const hostMcpServersKnown = input.hostMcpServersKnown ?? Array.isArray(input.hostMcpServers)
  const ambientServers = normalizeAmbientServerTokens(hostMcpServersKnown ? input.hostMcpServers : undefined)
  const metadataById = new Map<string, HostToolMetadata>()
  for (const entry of input.hostTools ?? []) {
    if (entry.id.trim().length === 0) continue
    metadataById.set(entry.id, entry)
  }
  const seen = new Set<string>()
  const eligible: BridgedHostToolDefinition[] = []
  for (const rawTool of input.tools) {
    if (!isFunctionTool(rawTool)) continue
    const name = rawTool.name.trim()
    if (seen.has(name) || isAlwaysExcludedToolName(name)) continue
    const meta = metadataById.get(name)
    if (matchesAmbientMcpServer(name, meta?.namespace, ambientServers)) continue
    const isAllowedBuiltin = BUILTIN_ELIGIBLE_HOST_TOOLS.has(name)
    // F-03 / R-04: fail closed to built-in eligible host tools whenever host MCP enumeration is unknown.
    const isVerifiedCustomDirect = hostMcpServersKnown && meta?.codemode === false
    if (!isAllowedBuiltin && !isVerifiedCustomDirect) continue
    seen.add(name)
    eligible.push({
      name,
      description:
        typeof rawTool.description === "string" && rawTool.description.trim().length > 0
          ? rawTool.description
          : `Host tool "${name}".`,
      inputSchema: normalizeToolInputSchema(rawTool.inputSchema),
    })
  }
  return eligible
}

export const hasCodeModeExecuteTool = (tools: unknown): boolean => {
  if (Array.isArray(tools)) {
    return tools.some((entry) => isFunctionTool(entry) && entry.name.trim() === "execute")
  }
  const rec = asPlainRecord(tools)
  if (rec === undefined) return false
  return Object.hasOwn(rec, "execute") && rec["execute"] !== undefined && rec["execute"] !== null
}

// Guard optional host tool registry access so minimal host capability doubles
// lacking `ctx.tool.list` degrade cleanly to built-in eligible host tools.
export const readOptionalHostTools = async (
  ctx: unknown,
): Promise<readonly HostToolMetadata[] | undefined> => {
  const ctxRec = asPlainRecord(ctx)
  const toolDomain = ctxRec === undefined ? undefined : asPlainRecord(ctxRec["tool"])
  const listFn = toolDomain === undefined ? undefined : toolDomain["list"]
  if (typeof listFn !== "function") return undefined
  let raw: unknown
  try {
    raw = await Promise.resolve(Reflect.apply(listFn, toolDomain, []))
  } catch {
    return undefined
  }
  const rec = asPlainRecord(raw)
  const rows = Array.isArray(raw) ? raw : Array.isArray(rec?.["data"]) ? rec["data"] : undefined
  if (rows === undefined) return undefined
  const out: HostToolMetadata[] = []
  for (const item of rows) {
    const row = asPlainRecord(item)
    if (row === undefined) continue
    const id =
      typeof row["id"] === "string" && row["id"].trim().length > 0
        ? row["id"].trim()
        : typeof row["name"] === "string" && row["name"].trim().length > 0
          ? row["name"].trim()
          : undefined
    if (id === undefined) continue
    const options = asPlainRecord(row["options"])
    const rawCodeMode = options !== undefined && Object.hasOwn(options, "codemode") ? options["codemode"] : row["codemode"]
    const codemode =
      rawCodeMode === false
        ? false
        : rawCodeMode === true || isPlainRecord(rawCodeMode)
          ? true
          : undefined
    const rawNs =
      typeof options?.["namespace"] === "string" && options["namespace"].trim().length > 0
        ? options["namespace"].trim()
        : typeof row["namespace"] === "string" && row["namespace"].trim().length > 0
          ? row["namespace"].trim()
          : undefined
    out.push({
      id,
      ...(codemode === undefined ? {} : { codemode }),
      ...(rawNs === undefined ? {} : { namespace: rawNs }),
    })
  }
  return out
}
