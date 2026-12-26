import { createHash } from "node:crypto"
import type { PermissionRequestParams } from "../../acp"
import { bindingRecord, bindingText } from "../../core/native-binding"
import { ownerScopeKey, toolKey, type OwnerScope } from "../tool-owner"

export type PermissionGateSlug = "external_directory" | "action"

export const requestKeyFor = (request: PermissionRequestParams, ownerScope?: OwnerScope): string => {
  const rawToolCallId = bindingText(request.toolCall?.toolCallId)
  if (ownerScope !== undefined) {
    return rawToolCallId !== undefined
      ? toolKey(ownerScope, rawToolCallId)
      : `${ownerScopeKey(ownerScope)}:${JSON.stringify(request.options ?? [])}`
  }
  return `${request.sessionId}:${rawToolCallId ?? JSON.stringify(request.options ?? [])}`
}

export const pinnedAskId = (key: string): string =>
  `per_nd${createHash("sha256").update(key).digest("hex").slice(0, 24)}`

let nextGateSeq = 0

export const gateIdFor = (
  key: string,
  slug: PermissionGateSlug,
  turnId?: string,
  reGateSeq: number = (nextGateSeq += 1),
): string => pinnedAskId(`${key}:${turnId ?? ""}:${reGateSeq}:${slug}`)

const canonicalJson = (value: unknown): string => {
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "undefined"
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const record = bindingRecord(value)
  if (record === undefined) return "undefined"
  return `{${Object.keys(record)
    .filter((name) => record[name] !== undefined)
    .sort()
    .map((name) => `${JSON.stringify(name)}:${canonicalJson(record[name])}`)
    .join(",")}}`
}

// Covers the delivered gated payload AND offered wire options so a mutated
// tool call or changed option menu under one toolCallId never replays a prior verdict.
export const askIdentityFor = (request: PermissionRequestParams): string => {
  const call = bindingRecord(request.toolCall) ?? {}
  const options = Array.isArray(request.options)
    ? request.options.map((opt) => ({
        optionId: opt.optionId,
        id: opt.id,
        kind: opt.kind,
        name: opt.name,
        securityWarning: opt.securityWarning,
      }))
    : undefined
  return createHash("sha256")
    .update(canonicalJson({
      kind: call.kind,
      title: call.title,
      rawInput: call.rawInput,
      locations: call.locations,
      content: call.content,
      options,
    }))
    .digest("hex")
}
