// Phase 4 fixture/conformance-only ACP v2 Preview module — excluded from npm
// payloads until REQ-HM-02 live v2 activation; active vendor runtime uses ACP v1.
import type {
  DiffChange as SdkDiffChange, McpServer, NewSessionRequest, ResumeSessionRequest, SessionConfigOption, SystemPrompt,
} from "@agentclientprotocol/sdk/experimental/v2"
import { preserveOpenTypeVariant } from "./canonical"
import type {
  CanonicalConfigOption, CanonicalConfigSelectOptions, CanonicalDiffChange, CanonicalError, CanonicalMcpHeader,
  CanonicalMcpHeaderList, CanonicalMcpServerEntry, CanonicalNewSessionRequest, CanonicalReplayFrom,
  CanonicalResumeSessionRequest, CanonicalSystemPrompt,
} from "./canonical"
import { isPlainRecord } from "./plain-record"
import { V2TransportError } from "./transport-error"

const invalidParams = (): never => {
  throw new V2TransportError({ kind: "invalid-params" })
}

const toSdkPairs = (pairs: CanonicalMcpHeaderList): Array<{ readonly name: string; readonly value: string }> =>
  Array.isArray(pairs)
    ? pairs.map((entry) => ({ name: entry.name, value: entry.value }))
    : Object.entries(pairs).map(([name, value]) => ({ name, value }))

const fromSdkPairs = (pairs: readonly unknown[]): readonly CanonicalMcpHeader[] =>
  pairs.map((item) => {
    if (!isPlainRecord(item) || typeof item["name"] !== "string" || typeof item["value"] !== "string") {
      return invalidParams()
    }
    return { name: item["name"], value: item["value"] }
  })

const cloneMeta = (meta: Readonly<Record<string, unknown>> | null | undefined): Record<string, unknown> | null | undefined => {
  if (meta === undefined) return undefined
  return meta === null ? null : { ...meta }
}

export const toSdkSystemPrompt = (prompt: CanonicalSystemPrompt): SystemPrompt => ({
  mode: "append",
  content: [{ type: "text", text: prompt }],
})

export const fromSdkSystemPrompt = (prompt: SystemPrompt | null | undefined): CanonicalSystemPrompt | undefined => {
  if (prompt == null) return undefined
  if (prompt.mode !== "append" || !Array.isArray(prompt.content) || prompt.content.length === 0) {
    return invalidParams()
  }
  const chunks: string[] = []
  for (const block of prompt.content) {
    if (block.type !== "text" || !("text" in block) || typeof block.text !== "string") {
      return invalidParams()
    }
    chunks.push(block.text)
  }
  return chunks.join("")
}

export const toSdkMcpServer = (server: CanonicalMcpServerEntry): McpServer => {
  if (server.type === undefined || server.type === "stdio") {
    return {
      type: "stdio",
      name: server.name,
      command: server.command,
      ...(server.args === undefined ? {} : { args: [...server.args] }),
      ...(server.env === undefined ? {} : { env: toSdkPairs(server.env) }),
    }
  }
  if (server.type === "http") {
    return {
      type: "http",
      name: server.name,
      url: server.url,
      ...(server.headers === undefined ? {} : { headers: toSdkPairs(server.headers) }),
    }
  }
  return invalidParams()
}

export const fromSdkMcpServer = (server: McpServer): CanonicalMcpServerEntry => {
  if (
    server.type === "stdio" &&
    "name" in server && typeof server["name"] === "string" &&
    "command" in server && typeof server["command"] === "string"
  ) {
    const rawArgs = "args" in server ? server["args"] : undefined
    const args = rawArgs == null
      ? undefined
      : Array.isArray(rawArgs) && rawArgs.every((item): item is string => typeof item === "string")
        ? [...rawArgs]
        : invalidParams()
    const rawEnv = "env" in server ? server["env"] : undefined
    const env = rawEnv == null ? undefined : Array.isArray(rawEnv) ? fromSdkPairs(rawEnv) : invalidParams()
    return {
      type: "stdio",
      name: server["name"],
      command: server["command"],
      ...(args === undefined ? {} : { args }),
      ...(env === undefined ? {} : { env }),
    }
  }
  if (
    (server.type === "http" || server.type === "sse") &&
    "name" in server && typeof server["name"] === "string" &&
    "url" in server && typeof server["url"] === "string"
  ) {
    const rawHeaders = "headers" in server ? server["headers"] : undefined
    const headers = rawHeaders == null ? undefined : Array.isArray(rawHeaders) ? fromSdkPairs(rawHeaders) : invalidParams()
    return {
      type: server.type,
      name: server["name"],
      url: server["url"],
      ...(headers === undefined ? {} : { headers }),
    }
  }
  return invalidParams()
}

export const toSdkNewSessionRequest = (request: CanonicalNewSessionRequest): NewSessionRequest => {
  const meta = cloneMeta(request._meta)
  return {
    cwd: request.cwd,
    ...(request.additionalDirectories === undefined ? {} : { additionalDirectories: [...request.additionalDirectories] }),
    ...(request.mcpServers === undefined ? {} : { mcpServers: request.mcpServers.map(toSdkMcpServer) }),
    ...(request.systemPrompt === undefined ? {} : { systemPrompt: toSdkSystemPrompt(request.systemPrompt) }),
    ...(meta === undefined ? {} : { _meta: meta }),
  }
}

export const fromSdkNewSessionRequest = (request: NewSessionRequest): CanonicalNewSessionRequest => {
  const systemPrompt = fromSdkSystemPrompt(request.systemPrompt)
  const meta = cloneMeta(request._meta)
  return {
    cwd: request.cwd,
    ...(request.additionalDirectories === undefined ? {} : { additionalDirectories: [...request.additionalDirectories] }),
    ...(request.mcpServers === undefined ? {} : { mcpServers: request.mcpServers.map(fromSdkMcpServer) }),
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(meta === undefined ? {} : { _meta: meta }),
  }
}

const toSdkReplayFrom = (replayFrom: CanonicalReplayFrom | null | undefined): { readonly type: "start" } | undefined => {
  if (replayFrom == null) return undefined
  if (replayFrom.type !== "start") return invalidParams()
  return { type: "start" }
}

const fromSdkReplayFrom = (replayFrom: ResumeSessionRequest["replayFrom"]): CanonicalReplayFrom | null | undefined => {
  if (replayFrom === undefined) return undefined
  if (replayFrom === null) return null
  if (replayFrom.type === "start") return { type: "start" }
  return invalidParams()
}

export const toSdkResumeSessionRequest = (request: CanonicalResumeSessionRequest): ResumeSessionRequest => {
  const replayFrom = toSdkReplayFrom(request.replayFrom)
  const meta = cloneMeta(request._meta)
  return {
    sessionId: request.sessionId,
    cwd: request.cwd,
    ...(request.additionalDirectories === undefined ? {} : { additionalDirectories: [...request.additionalDirectories] }),
    ...(request.mcpServers === undefined ? {} : { mcpServers: request.mcpServers.map(toSdkMcpServer) }),
    ...(replayFrom === undefined ? {} : { replayFrom }),
    ...(request.systemPrompt === undefined ? {} : { systemPrompt: toSdkSystemPrompt(request.systemPrompt) }),
    ...(meta === undefined ? {} : { _meta: meta }),
  }
}

export const fromSdkResumeSessionRequest = (request: ResumeSessionRequest): CanonicalResumeSessionRequest => {
  const replayFrom = fromSdkReplayFrom(request.replayFrom)
  const systemPrompt = fromSdkSystemPrompt(request.systemPrompt)
  const meta = cloneMeta(request._meta)
  return {
    sessionId: request.sessionId,
    cwd: request.cwd,
    ...(request.additionalDirectories === undefined ? {} : { additionalDirectories: [...request.additionalDirectories] }),
    ...(request.mcpServers === undefined ? {} : { mcpServers: request.mcpServers.map(fromSdkMcpServer) }),
    ...(replayFrom === undefined ? {} : { replayFrom }),
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(meta === undefined ? {} : { _meta: meta }),
  }
}

export const toCanonicalError = (error: unknown): CanonicalError | null | undefined => {
  if (error === undefined) return undefined
  if (error === null) return null
  if (!isPlainRecord(error) || typeof error["code"] !== "number" || !Number.isInteger(error["code"]) || typeof error["message"] !== "string") {
    return invalidParams()
  }
  return {
    code: error["code"],
    message: error["message"],
    ...(error["data"] === undefined ? {} : { data: error["data"] }),
  }
}

export const toCanonicalDiffChange = (change: SdkDiffChange): CanonicalDiffChange => {
  const operation = change.operation
  if (operation === "add" || operation === "delete" || operation === "modify") {
    return "path" in change && typeof change.path === "string" ? { operation, path: change.path } : invalidParams()
  }
  if (operation === "move" || operation === "copy") {
    return "oldPath" in change && typeof change.oldPath === "string" && "path" in change && typeof change.path === "string"
      ? { operation, oldPath: change.oldPath, path: change.path }
      : invalidParams()
  }
  return typeof operation === "string" ? { ...change, operation } : invalidParams()
}

type SdkSelectOption = { readonly value: string; readonly name: string; readonly description?: string | null }
type SdkSelectGroup = { readonly groupId: string; readonly name: string; readonly options: readonly SdkSelectOption[] }

const toSelectOption = (option: SdkSelectOption): SdkSelectOption => ({
  value: option.value,
  name: option.name,
  ...(option.description == null ? {} : { description: option.description }),
})
const isSelectGroup = (entry: SdkSelectOption | SdkSelectGroup): entry is SdkSelectGroup => "groupId" in entry
const toSelectOptions = (options: readonly (SdkSelectOption | SdkSelectGroup)[]): CanonicalConfigSelectOptions => {
  const groups = options.filter(isSelectGroup)
  if (groups.length === options.length) {
    return groups.map((group) => ({ groupId: group.groupId, name: group.name, options: group.options.map(toSelectOption) }))
  }
  const entries = options.filter((entry): entry is SdkSelectOption => !isSelectGroup(entry))
  return entries.length === options.length ? entries.map(toSelectOption) : invalidParams()
}
const configBase = (option: SessionConfigOption): { configId: string; name: string; description?: string | null; category?: string | null } => ({
  configId: option.configId,
  name: option.name,
  ...(option.description == null ? {} : { description: option.description }),
  ...(option.category == null ? {} : { category: option.category }),
})

const CONFIG_TYPES = ["select", "boolean"] as const

const hasNamed = <T extends { readonly type: string }, K extends string>(
  value: T,
  names: readonly K[],
): value is Extract<T, { readonly type: K }> => names.some((name) => name === value.type)

export const toCanonicalConfigOption = (option: SessionConfigOption): CanonicalConfigOption =>
  !hasNamed(option, CONFIG_TYPES)
    ? { ...(preserveOpenTypeVariant({ ...option }) ?? invalidParams()), configId: option.configId, name: option.name }
    : option.type === "select"
      ? { ...configBase(option), type: "select", currentValue: option.currentValue, options: toSelectOptions(option.options) }
      : { ...configBase(option), type: "boolean", currentValue: option.currentValue }
