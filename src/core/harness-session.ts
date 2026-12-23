import type {
  CanonicalConfigOption,
  CanonicalNewSessionRequest,
  CanonicalNewSessionResponse,
  CanonicalPromptRequest,
  CanonicalResumeSessionRequest,
  CanonicalResumeSessionResponse,
  CanonicalSetConfigOptionRequest,
  CanonicalTurnSettlement,
} from "../protocol/canonical"
import type { CatalogBinaryStamp } from "./catalog-evidence"
import type { CanonicalPromptReceipt, CanonicalSessionClient } from "./session-bridge"

export interface HarnessSession<Capabilities = object, Client = CanonicalSessionClient> {
  readonly client: Client
  readonly alive: boolean
  readonly provenance?: CatalogBinaryStamp
  readonly capabilities: Capabilities
  close(): Promise<void>
}

export interface ConfigWriteContext {
  readonly route: "mode" | "option"
  readonly observe?: (response: unknown) => void
  readonly signal?: AbortSignal
}

export interface ObservedSessionClient<SessionInput, SessionObservation, TurnObservation>
  extends CanonicalSessionClient<
    SessionInput,
    CanonicalNewSessionResponse & { readonly observation?: SessionObservation },
    CanonicalResumeSessionResponse & { readonly observation?: SessionObservation },
    CanonicalTurnSettlement & { readonly observation?: TurnObservation },
    ConfigWriteContext
  > {
  newSession(request: CanonicalNewSessionRequest, input?: SessionInput): Promise<CanonicalNewSessionResponse & { readonly observation?: SessionObservation }>
  resumeSession(request: CanonicalResumeSessionRequest, input?: SessionInput): Promise<CanonicalResumeSessionResponse & { readonly observation?: SessionObservation }>
  prompt(request: CanonicalPromptRequest, signal?: AbortSignal): Promise<CanonicalPromptReceipt>
  settleTurn(sessionId: string): Promise<CanonicalTurnSettlement & { readonly observation?: TurnObservation }>
  setConfigOption(request: CanonicalSetConfigOptionRequest, context?: ConfigWriteContext): Promise<readonly CanonicalConfigOption[]>
}
