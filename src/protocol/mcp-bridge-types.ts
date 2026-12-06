export interface CanonicalMcpHeader {
  readonly name: string
  readonly value: string
}

export type CanonicalMcpHeaderList = ReadonlyArray<CanonicalMcpHeader> | Record<string, string>

export interface CanonicalMcpStdioServer {
  readonly type?: "stdio"
  readonly name: string
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: CanonicalMcpHeaderList
}

export interface CanonicalMcpRemoteServer {
  readonly type: "http" | "sse"
  readonly name: string
  readonly url: string
  readonly headers?: CanonicalMcpHeaderList
}

export type CanonicalMcpServerEntry = CanonicalMcpStdioServer | CanonicalMcpRemoteServer

export type CanonicalSystemPrompt = string

export interface CanonicalSessionMcpFields {
  readonly mcpServers?: readonly CanonicalMcpServerEntry[]
  readonly systemPrompt?: CanonicalSystemPrompt
}

export interface V1NewSessionParams {
  readonly cwd: string
  readonly mcpServers: readonly CanonicalMcpServerEntry[]
  readonly additionalDirectories?: string[]
  readonly systemPrompt?: CanonicalSystemPrompt
}

export interface V1ContinuationParams {
  readonly sessionId: string
  readonly cwd: string
  readonly mcpServers: readonly CanonicalMcpServerEntry[]
  readonly additionalDirectories?: string[]
  readonly systemPrompt?: CanonicalSystemPrompt
}

export interface V1ContinuationRequest {
  readonly method: "session/resume" | "session/load"
  readonly params: V1ContinuationParams
  readonly replay: boolean
}

const cloneMcpServers = (servers?: readonly CanonicalMcpServerEntry[]): CanonicalMcpServerEntry[] =>
  servers === undefined ? [] : [...servers]

export const buildV1NewSessionRequest = (request: {
  readonly cwd: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServers?: readonly CanonicalMcpServerEntry[]
  readonly systemPrompt?: CanonicalSystemPrompt
}): V1NewSessionParams => ({
  cwd: request.cwd,
  mcpServers: cloneMcpServers(request.mcpServers),
  ...(request.additionalDirectories === undefined ? {} : { additionalDirectories: [...request.additionalDirectories] }),
  ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
})

const buildV1ContinuationParams = (request: {
  readonly sessionId: string
  readonly cwd: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServers?: readonly CanonicalMcpServerEntry[]
  readonly systemPrompt?: CanonicalSystemPrompt
}, includeAdditionalDirectories: boolean): V1ContinuationParams => ({
  sessionId: request.sessionId,
  cwd: request.cwd,
  mcpServers: cloneMcpServers(request.mcpServers),
  ...(includeAdditionalDirectories && request.additionalDirectories !== undefined
    ? { additionalDirectories: [...request.additionalDirectories] }
    : {}),
  ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
})

export const buildV1ResumeSessionRequest = (request: {
  readonly sessionId: string
  readonly cwd: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServers?: readonly CanonicalMcpServerEntry[]
  readonly systemPrompt?: CanonicalSystemPrompt
}): V1ContinuationRequest => ({
  method: "session/resume",
  replay: false,
  params: buildV1ContinuationParams(request, true),
})

export const buildV1LoadSessionRequest = (request: {
  readonly sessionId: string
  readonly cwd: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServers?: readonly CanonicalMcpServerEntry[]
  readonly systemPrompt?: CanonicalSystemPrompt
}): V1ContinuationRequest => ({
  method: "session/load",
  replay: true,
  params: buildV1ContinuationParams(request, false),
})
