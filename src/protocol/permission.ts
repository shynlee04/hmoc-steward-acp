import type { CanonicalSessionId, CanonicalToolCallId } from "./canonical"

export interface CanonicalPermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: string
  readonly securityWarning?: string
  readonly meta?: unknown
}

export type CanonicalPermissionSubject =
  | { readonly type: "tool_call"; readonly toolCallId?: CanonicalToolCallId; readonly toolCall: Readonly<Record<string, unknown>> }
  | { readonly type: "command"; readonly command: string; readonly cwd?: string | null; readonly toolCallId?: CanonicalToolCallId; readonly terminalId?: string }
  | { readonly type: string; readonly [key: string]: unknown }

export interface CanonicalPermissionRequest {
  readonly requestId?: string | number
  readonly sessionId: CanonicalSessionId
  readonly title: string
  readonly description?: string | null
  readonly subject?: CanonicalPermissionSubject | null
  readonly options: readonly CanonicalPermissionOption[]
  readonly meta?: unknown
}

export type CanonicalPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" }

export interface CanonicalPermissionResponse {
  readonly outcome: CanonicalPermissionOutcome
}

export type CanonicalPermissionHandler = (
  request: CanonicalPermissionRequest,
) => Promise<CanonicalPermissionOutcome>

export type CanonicalPermissionFailure =
  | { readonly kind: "invalid-params"; readonly detail: string }
  | { readonly kind: "unknown-option"; readonly optionId: string }
