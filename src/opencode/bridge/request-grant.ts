import type { NativePermissionRule } from "../../core/permission-policy"
import type { HarnessProfile } from "../../harness-profile"
import {
  BRIDGE_CAPABILITIES,
  type BridgeCapability,
  type BridgeDirective,
  type BridgeUnparsedReason,
} from "./directive"

export type BridgeGrantScope = "all" | "same-provider"

export type BridgeGrantRecord = {
  readonly enabled: true
  readonly nonce: string
  readonly allowedTargets: readonly string[]
  readonly scope?: BridgeGrantScope
  readonly issuedAt?: number
  readonly expiresAt?: number
  readonly seeded?: boolean
  readonly selection?: string
  readonly capabilities?: readonly BridgeCapability[]
  readonly depth?: number
}

export interface BridgeGrant {
  readonly foreignSessionID: string
  readonly harness: string
  readonly allowedTargets: readonly string[]
  readonly scope?: BridgeGrantScope
  readonly capabilities: readonly BridgeCapability[]
  readonly nonce: string
  readonly selection?: string
}

export type BridgeGrantRefusal =
  | "not-enabled"
  | "nonce-missing"
  | "nonce-dead"
  | "nonce-expired"
  | "nonce-replayed"
  | "nonce-cross-binding"
  | "nonce-forged"

export type BridgeGrantVerdict =
  | { readonly kind: "refused"; readonly reason: BridgeGrantRefusal }
  | { readonly kind: "granted"; readonly grant: BridgeGrant }

export interface BridgeNonceIndex {
  readonly owner: (nonce: string) => string | undefined
  readonly consumed: (nonce: string) => boolean
  readonly consume: (nonce: string) => void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const BRIDGE_CAPABILITY_SET: ReadonlySet<string> = new Set(BRIDGE_CAPABILITIES)

const isBridgeCapability = (value: unknown): value is BridgeCapability =>
  typeof value === "string" && BRIDGE_CAPABILITY_SET.has(value)

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

export const readGrantRecord = (value: unknown): BridgeGrantRecord | undefined => {
  if (!isRecord(value)) return undefined
  if (value.enabled !== true) return undefined
  if (typeof value.nonce !== "string" || value.nonce === "") return undefined
  const allowedTargets = value.allowedTargets
  if (!isStringArray(allowedTargets)) return undefined
  const capabilities = !Array.isArray(value.capabilities)
    ? undefined
    : value.capabilities.filter(isBridgeCapability)
  const scope: BridgeGrantScope | undefined =
    value.scope === "all" || value.scope === "same-provider" ? value.scope : undefined
  return {
    enabled: true,
    nonce: value.nonce,
    allowedTargets,
    ...(scope === undefined ? {} : { scope }),
    ...(typeof value.issuedAt === "number" ? { issuedAt: value.issuedAt } : {}),
    ...(typeof value.expiresAt === "number" ? { expiresAt: value.expiresAt } : {}),
    ...(value.seeded === true ? { seeded: true } : {}),
    ...(typeof value.selection === "string" && value.selection !== "" ? { selection: value.selection } : {}),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(typeof value.depth === "number" && Number.isInteger(value.depth) && value.depth >= 0 ? { depth: value.depth } : {}),
  }
}

export interface ResolveGrantInput {
  readonly id: string
  readonly foreignSessionID: string
  readonly harness: string
  readonly record: unknown
  readonly nonce: string
  readonly index: BridgeNonceIndex
  readonly now: number
}

export const resolveGrant = (input: ResolveGrantInput): BridgeGrantVerdict => {
  const record = readGrantRecord(input.record)
  if (record === undefined) return { kind: "refused", reason: "not-enabled" }
  if (input.nonce === "") return { kind: "refused", reason: "nonce-missing" }
  const owner = input.index.owner(input.nonce)
  if (owner === undefined) return { kind: "refused", reason: "nonce-dead" }
  if (owner !== input.id) return { kind: "refused", reason: "nonce-cross-binding" }
  if (record.expiresAt !== undefined && input.now >= record.expiresAt) {
    return { kind: "refused", reason: "nonce-expired" }
  }
  if (input.index.consumed(input.nonce)) return { kind: "refused", reason: "nonce-replayed" }
  if (input.nonce !== record.nonce) return { kind: "refused", reason: "nonce-forged" }
  return {
    kind: "granted",
    grant: {
      foreignSessionID: input.foreignSessionID,
      harness: input.harness,
      allowedTargets: record.allowedTargets,
      ...(record.scope === undefined ? {} : { scope: record.scope }),
      capabilities: record.capabilities ?? BRIDGE_CAPABILITIES,
      nonce: record.nonce,
      ...(record.selection === undefined ? {} : { selection: record.selection }),
    },
  }
}

export interface BridgePermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

export interface BridgeAgentRow {
  readonly id: string
  readonly mode?: string
  readonly hidden?: boolean
  readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string }
  readonly permissions?: readonly BridgePermissionRule[]
}

export interface BridgeModelRow {
  readonly providerID: string
  readonly id: string
  readonly enabled: boolean
}

export interface BridgeContinuationIdentity {
  readonly agent?: string
  readonly parentID?: string
  readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string }
  readonly permissions?: readonly NativePermissionRule[]
}

export type BridgeContinuationRead =
  | { readonly kind: "identified"; readonly identity: BridgeContinuationIdentity }
  | { readonly kind: "unreadable"; readonly reason: string }

export interface BridgeToolRow {
  readonly name: string
  readonly input: unknown
}

export interface BridgeCatalog {
  readonly profiles: readonly HarnessProfile[]
  readonly agents?: readonly BridgeAgentRow[]
  readonly models?: readonly BridgeModelRow[]
  readonly tools: readonly BridgeToolRow[]
  readonly references?: readonly string[]
  readonly parentSessionRules?: readonly BridgePermissionRule[]
  readonly platform?: string
}

export const BRIDGE_FOREIGN_TOOL = "subagent"

export const isBridgeOwnedTool = (toolName: string): boolean =>
  toolName === BRIDGE_FOREIGN_TOOL

export const BRIDGE_CALL_PREFIX = "call_bridge_"

export const isBridgeEmittedCallId = (callId: string): boolean => callId.startsWith(BRIDGE_CALL_PREFIX)

export const mintBridgeCallId = (call: { readonly toolName: string; readonly input: Record<string, unknown> }): string =>
  `${
    call.toolName === BRIDGE_FOREIGN_TOOL &&
    call.input.sessionID !== undefined &&
    call.input.agent !== undefined
      ? BRIDGE_CALL_PREFIX
      : "call_"
  }${crypto.randomUUID()}`

export type BridgeTargetRefusal =
  | "target-outside-grant"
  | "agent-not-on-harness"
  | "target-unknown"
  | "tool-not-advertised"
  | "model-not-advertised"
  | "reader-target-invalid"
  | "reader-model-override"
  | "reader-unqualified"
  | "self-selection-unavailable"
  | "continuation-target-invalid"
  | "continuation-model-override"
  | "continuation-identity-unreadable"
  | "continuation-lineage-mismatch"
  | "continuation-agent-mismatch"
  | "continuation-provider-mismatch"
  | "depth-exceeded"

const GRANT_REFUSALS: ReadonlySet<string> = new Set<BridgeGrantRefusal>([
  "not-enabled",
  "nonce-missing",
  "nonce-dead",
  "nonce-expired",
  "nonce-replayed",
  "nonce-cross-binding",
  "nonce-forged",
])

export const isBridgeGrantRefusal = (reason: BridgeGrantRefusal | BridgeTargetRefusal): reason is BridgeGrantRefusal =>
  GRANT_REFUSALS.has(reason)

export const OWNED_NONCE_REFUSALS: ReadonlySet<string> = new Set<BridgeGrantRefusal>([
  "nonce-expired",
  "nonce-replayed",
])

export type BridgeCall =
  | {
      readonly kind: "refused"
      readonly reason: BridgeTargetRefusal
      readonly detail?: string
    }
  | {
      readonly kind: "call"
      readonly toolName: string
      readonly input: Record<string, unknown>
      readonly provenance: { readonly capability: BridgeCapability; readonly target: string }
    }

export type BridgeAdmissionRefusal =
  | { readonly kind: "unparsed"; readonly reason: BridgeUnparsedReason; readonly capability?: BridgeCapability }
  | {
      readonly kind: "refused"
      readonly reason: BridgeGrantRefusal | BridgeTargetRefusal
      readonly detail?: string
    }

export type BridgeAdmission =
  | BridgeAdmissionRefusal
  | { readonly kind: "admitted"; readonly directive: BridgeDirective; readonly call: Extract<BridgeCall, { kind: "call" }> }
