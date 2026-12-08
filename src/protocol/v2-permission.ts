// Phase 4 fixture/conformance-only ACP v2 Preview module — excluded from npm
// payloads until REQ-HM-02 live v2 activation; active vendor runtime uses ACP v1.
import type {
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk/experimental/v2"
import type {
  CanonicalPermissionHandler,
  CanonicalPermissionOption,
  CanonicalPermissionRequest,
  CanonicalPermissionSubject,
} from "./permission"
import { validatePermissionOutcome } from "./permission"

interface V2PermissionClient {
  onRequest(
    method: "session/request_permission",
    handler: (context: {
      readonly params: RequestPermissionRequest
      readonly requestId: string | number
    }) => Promise<RequestPermissionResponse>,
  ): unknown
}

const toOption = (option: PermissionOption): CanonicalPermissionOption => ({
  optionId: option.optionId,
  name: option.name,
  kind: option.kind,
  ...(option._meta == null ? {} : { meta: option._meta }),
})

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const toSubject = (subject: RequestPermissionRequest["subject"]): CanonicalPermissionSubject | null | undefined => {
  if (subject == null) return subject
  if (subject.type === "tool_call") {
    const toolCall: unknown = subject.toolCall
    if (isRecord(toolCall)) {
      const toolCallId = toolCall.toolCallId
      return {
        type: "tool_call",
        toolCall: { ...toolCall },
        ...(typeof toolCallId === "string" ? { toolCallId } : {}),
      }
    }
  }
  if (subject.type === "command" && typeof subject.command === "string") {
    return {
      type: "command",
      command: subject.command,
      ...(typeof subject.cwd === "string" ? { cwd: subject.cwd } : {}),
      ...(typeof subject.toolCallId === "string" ? { toolCallId: subject.toolCallId } : {}),
      ...(typeof subject.terminalId === "string" ? { terminalId: subject.terminalId } : {}),
    }
  }
  return { ...subject }
}

const toCanonicalV2PermissionRequest = (
  params: RequestPermissionRequest,
  requestId?: string | number,
): CanonicalPermissionRequest => ({
  ...(requestId === undefined ? {} : { requestId }),
  sessionId: params.sessionId,
  title: params.title,
  ...(params.description == null ? {} : { description: params.description }),
  ...(params.subject === undefined ? {} : { subject: toSubject(params.subject) }),
  options: params.options.map(toOption),
  ...(params._meta == null ? {} : { meta: params._meta }),
})

export const bindV2PermissionHandler = (
  client: V2PermissionClient,
  handler: CanonicalPermissionHandler,
): void => {
  client.onRequest("session/request_permission", async (context) => {
    const request = toCanonicalV2PermissionRequest(context.params, context.requestId)
    const outcome = validatePermissionOutcome(request, await handler(request))
    return outcome.outcome === "selected"
      ? { outcome: { outcome: "selected", optionId: outcome.optionId } }
      : { outcome: { outcome: "cancelled" } }
  })
}
