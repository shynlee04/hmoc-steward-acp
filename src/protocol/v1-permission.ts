// Phase 4 fixture/conformance-only ACP v2 Preview module — excluded from npm
// payloads until REQ-HM-02 live v2 activation; active vendor runtime uses ACP v1.
import type {
  CanonicalPermissionOption,
  CanonicalPermissionRequest,
  CanonicalPermissionSubject,
} from "./permission"

export type V1PermissionTranslation =
  | { readonly kind: "translated"; readonly request: CanonicalPermissionRequest }
  | { readonly kind: "refused"; readonly detail: string }

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const nonBlank = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() === "" ? undefined : typeof value === "string" ? value : undefined

const decodeOption = (value: unknown): CanonicalPermissionOption | undefined => {
  if (!isRecord(value)) return undefined
  const optionId = nonBlank(value["optionId"]) ?? nonBlank(value["id"])
  const name = nonBlank(value["name"])
  const kind = nonBlank(value["kind"])
  if (optionId === undefined || name === undefined || kind === undefined) return undefined
  const securityWarning = nonBlank(value["securityWarning"])
  return {
    optionId,
    name,
    kind,
    ...(securityWarning === undefined ? {} : { securityWarning }),
    ...(value["_meta"] === undefined ? {} : { meta: value["_meta"] }),
  }
}

const decodeSubject = (value: unknown): CanonicalPermissionSubject | undefined => {
  if (!isRecord(value)) return undefined
  const type = nonBlank(value["type"])
  if (type === undefined) return undefined
  if (type === "tool_call") {
    if (!isRecord(value["toolCall"])) return undefined
    const toolCallId = nonBlank(value["toolCall"]["toolCallId"])
    return { type, toolCall: value["toolCall"], ...(toolCallId === undefined ? {} : { toolCallId }) }
  }
  if (type === "command") {
    const command = nonBlank(value["command"])
    if (command === undefined) return undefined
    const cwd = value["cwd"]
    if (cwd !== undefined && cwd !== null && typeof cwd !== "string") return undefined
    return { type, command, ...(cwd === undefined ? {} : { cwd }) }
  }
  return { ...value, type }
}

export const translateV1PermissionRequest = (
  value: unknown,
  requestId?: string | number,
): V1PermissionTranslation => {
  if (!isRecord(value)) return { kind: "refused", detail: "permission params must be an object" }
  const sessionId = nonBlank(value["sessionId"])
  if (sessionId === undefined) return { kind: "refused", detail: "sessionId is required" }
  if (!Array.isArray(value["options"]) || value["options"].length === 0) {
    return { kind: "refused", detail: "options must be a non-empty array" }
  }
  const options: CanonicalPermissionOption[] = []
  const ids = new Set<string>()
  for (const raw of value["options"]) {
    const option = decodeOption(raw)
    if (option === undefined) return { kind: "refused", detail: "option is malformed" }
    if (ids.has(option.optionId)) return { kind: "refused", detail: "optionId values must be unique" }
    ids.add(option.optionId)
    options.push(option)
  }
  const toolCall = value["toolCall"]
  const subject = toolCall === undefined
    ? undefined
    : decodeSubject({ type: "tool_call", toolCall })
  if (toolCall !== undefined && subject === undefined) return { kind: "refused", detail: "toolCall is malformed" }
  const title = nonBlank(isRecord(toolCall) ? toolCall["title"] : undefined) ?? "Permission request"
  const description = value["description"]
  if (description !== undefined && description !== null && typeof description !== "string") {
    return { kind: "refused", detail: "description must be a string or null" }
  }
  return {
    kind: "translated",
    request: {
      ...(requestId === undefined ? {} : { requestId }),
      sessionId,
      title,
      ...(description === undefined ? {} : { description }),
      ...(subject === undefined ? {} : { subject }),
      options,
      ...(value["_meta"] === undefined ? {} : { meta: value["_meta"] }),
    },
  }
}

export { validatePermissionOutcome } from "./permission"
