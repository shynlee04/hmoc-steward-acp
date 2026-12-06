// The neutral engine port (REQ-DS-03): the one contract a spawned Harness
// ACP engine satisfies. The native delegation driver consumes it whole and
// narrows it to its CanonicalHarnessSession. Wire details
// stay inside ./acp — this port names only the method surface.
import type {
  AcpClientCapabilities,
  AcpEvents,
  AcpJsonObject,
  LoadSessionResult,
  McpServerEntry,
  NewSessionResult,
  PromptContent,
  PromptOutcome,
  SessionListResult,
} from "./acp"

export interface HarnessEngine {
  readonly alive: boolean
  newSession(cwd: string, mcpServers?: ReadonlyArray<McpServerEntry>, meta?: AcpJsonObject): Promise<NewSessionResult>
  loadSession(
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
  ): Promise<LoadSessionResult>
  listSessions(cwd?: string): Promise<SessionListResult>
  prompt(sessionId: string, content: string | PromptContent[], signal?: AbortSignal): Promise<PromptOutcome>
  cancel(sessionId: string): Promise<void>
  setMode(sessionId: string, modeId: string): Promise<unknown>
  setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown>
  compact?(
    sessionId: string,
    options?: {
      readonly method?: "acp-native" | "slash-command"
      readonly command?: string
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
    },
  ): Promise<unknown>
  clearToolCallFacts?(sessionId: string): void
  close(): Promise<void>
}

export interface EngineSpawnInput {
  readonly cwd: string
  readonly events: AcpEvents
  readonly clientCapabilities?: AcpClientCapabilities
  readonly accountId?: string
}

export type SpawnEngine = (input: EngineSpawnInput) => Promise<HarnessEngine>
