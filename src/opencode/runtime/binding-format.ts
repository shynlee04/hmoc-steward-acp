import { isCanonicalIsoTimestamp } from "../../core/catalog-evidence"
import {
  bindingRecord,
  bindingText,
  parseBindingArtifactIdentity,
  type BindingSubdocumentDecoders,
  createSessionBindingReader,
} from "../../core/native-binding"
import { type BridgeGrantRecord, readGrantRecord } from "../bridge/request"
import type { ForeignSubagentRecord } from "../native-subagent-children"
import type { OwnedTrajectoryBinding } from "../provider-types"
import { BINDING_COMPATIBILITY } from "../../harness-descriptors.mjs"
import type { NativeScopePolicy, NativePermissionRule, HarnessPolicyPin } from "../../core/permission-policy"

export const BINDING_PREFIX = "bindings/"

// NBR-02 (decision 114): parentless sessions — main sessions and forks —
// persist the same version-1 binding document under this keyspace, while
// `bindings/<id>` stays child-only (ADR-008).
export const ROOT_BINDING_PREFIX = "root-bindings/"

// NBR-06/F2: a model/harness SWITCH holds its replacement binding under
// `pending-switch/<childSessionID>` until the seeded prompt is
// acknowledged. The canonical `bindings/` row — old trajectory, old cursor,
// old ack, old creation provenance — stays byte-identical through every
// candidate write (fresh/partial/refused/admitted/sent). A crash before
// ack leaves a `sent` candidate that pauses the next admission; a pre-send
// candidate is discarded; an acknowledged one promotes idempotently.
export const PENDING_SWITCH_PREFIX = "pending-switch/"

// Continuity: the row a harness switch replaces is preserved here before the new
// harness promotes into the canonical key. Nothing reads this keyspace: it is
// a record only, and no foreign session it names is prompted, cancelled or
// resumed in this MVP (switching back starts a fresh trajectory). Every row
// keys by the replaced trajectory's own foreign session so repeated round-trips
// keep every generation — a preserved row is immutable history, never one
// per-harness slot a later switch overwrites.
export const SWITCHED_OUT_PREFIX = "switched-out/"

export const switchedOutKeyFor = (childSessionID: string, harness: string, foreignSessionID: string): string =>
  `${SWITCHED_OUT_PREFIX}${childSessionID}/${harness}/${foreignSessionID}`

export const bindingKeyFor = (sessionID: string, parentage: "child" | "root"): string =>
  `${parentage === "root" ? ROOT_BINDING_PREFIX : BINDING_PREFIX}${sessionID}`

// MH-27: the frozen role-intent policy decode. A present provenance must be a
// known origin — an unrecognized claim fails closed rather than silently
// widening an intent label — and a resolved posture must name the agent
// identity it froze. The unestablished posture carries no agent identity; a
// stale field on an interim record is dropped on read, never honored.
const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

const decodeScopePolicy = (raw: unknown): NativeScopePolicy | undefined => {
  const policy = bindingRecord(raw)
  if (policy === undefined) return undefined
  const posture = bindingText(policy.posture)
  const rawRules = policy.rules
  const rawDenied = policy.denied
  const complete = policy.complete
  if (
    !Array.isArray(rawRules) ||
    !isStringArray(rawDenied) ||
    (posture !== "resolved" && posture !== "unestablished") ||
    typeof complete !== "boolean"
  ) {
    return undefined
  }
  const rules: NativePermissionRule[] = []
  for (const rawRule of rawRules) {
    const rule = bindingRecord(rawRule)
    const action = rule === undefined ? undefined : bindingText(rule.action)
    const resource = rule === undefined ? undefined : bindingText(rule.resource)
    const effect = rule === undefined ? undefined : bindingText(rule.effect)
    const rawProvenance = rule?.provenance
    const provenance = rawProvenance === undefined ? undefined : bindingText(rawProvenance)
    if (action === undefined || resource === undefined || (effect !== "allow" && effect !== "deny" && effect !== "ask")) {
      return undefined
    }
    if (
      (rawProvenance !== undefined && provenance === undefined) ||
      (provenance !== undefined &&
        provenance !== "role-or-operator" &&
        provenance !== "host-availability" &&
        provenance !== "session")
    ) {
      return undefined
    }
    rules.push({ action, resource, effect, ...(provenance === undefined ? {} : { provenance }) })
  }
  const coverage = policy.coverage
  if (coverage !== undefined && !isStringArray(coverage)) {
    return undefined
  }
  const shared = {
    rules,
    denied: rawDenied,
    complete,
    ...(coverage === undefined ? {} : { coverage }),
  }
  if (posture === "resolved") {
    const agent = bindingText(policy.agent)
    if (agent === undefined) return undefined
    return { posture, agent, ...shared }
  }
  return { posture, ...shared }
}

// Decision 155: the additive pin names the harness and its measured artifact.
// Both halves must decode; a malformed present pin is corrupt, never a
// partial claim.
const decodeHarnessPolicyPin = (raw: unknown): HarnessPolicyPin | undefined => {
  const pin = bindingRecord(raw)
  const harness = pin === undefined ? undefined : bindingText(pin.harness)
  const identity = pin === undefined ? undefined : parseBindingArtifactIdentity(pin.acpBinary)
  if (harness === undefined || identity === undefined) return undefined
  let upgradedFrom: HarnessPolicyPin["upgradedFrom"]
  if (pin?.upgradedFrom !== undefined) {
    const rec = bindingRecord(pin.upgradedFrom)
    const sha256 = rec === undefined ? undefined : bindingText(rec.sha256)
    const upgradedAt = rec === undefined ? undefined : bindingText(rec.upgradedAt)
    if (sha256 === undefined || upgradedAt === undefined || !isCanonicalIsoTimestamp(upgradedAt)) return undefined
    let version: string | undefined
    if (rec!.version !== undefined) {
      version = bindingText(rec!.version)
      if (version === undefined) return undefined
    }
    upgradedFrom = { sha256, ...(version === undefined ? {} : { version }), upgradedAt }
  }
  let pinVersion: string | undefined
  if (pin?.version !== undefined) {
    pinVersion = bindingText(pin.version)
    if (pinVersion === undefined) return undefined
  }
  let pinPackage: string | undefined
  if (pin?.package !== undefined) {
    pinPackage = bindingText(pin.package)
    if (pinPackage === undefined) return undefined
  }
  return {
    harness,
    acpBinary: identity,
    ...(pinVersion === undefined ? {} : { version: pinVersion }),
    ...(pinPackage === undefined ? {} : { package: pinPackage }),
    ...(upgradedFrom === undefined ? {} : { upgradedFrom }),
  }
}

// NBR-07: the durable (parentSessionID, foreignSessionId, toolCallId)
// correlation plus the observed lifecycle and the admitted recorded-item
// cursor. The document-level `foreignExecuted` pairing rule stays in the core
// reader; this decodes the record alone.
const decodeForeignSubagent = (raw: unknown): ForeignSubagentRecord | undefined => {
  const sub = bindingRecord(raw)
  const parentSessionID = sub === undefined ? undefined : bindingText(sub.parentSessionID)
  const foreignSessionId = sub === undefined ? undefined : bindingText(sub.foreignSessionId)
  const toolCallId = sub === undefined ? undefined : bindingText(sub.toolCallId)
  const status = sub === undefined ? undefined : bindingText(sub.status)
  if (
    parentSessionID === undefined || foreignSessionId === undefined || toolCallId === undefined ||
    (status !== "running" && status !== "idle" && status !== "failed")
  ) {
    return undefined
  }
  let recorded: readonly string[] | undefined
  if (sub!.recorded !== undefined) {
    if (!Array.isArray(sub!.recorded) || !sub!.recorded.every((id) => typeof id === "string" && id.length > 0)) {
      return undefined
    }
    recorded = sub!.recorded
  }
  let replayPromptId: string | undefined
  if (sub!.replayPromptId !== undefined) {
    replayPromptId = bindingText(sub!.replayPromptId)
    if (replayPromptId === undefined) return undefined
  }
  return {
    parentSessionID,
    foreignSessionId,
    toolCallId,
    status,
    ...(bindingText(sub!.agentId) === undefined ? {} : { agentId: bindingText(sub!.agentId)! }),
    ...(bindingText(sub!.title) === undefined ? {} : { title: bindingText(sub!.title)! }),
    ...(recorded === undefined ? {} : { recorded }),
    ...(replayPromptId === undefined ? {} : { replayPromptId }),
  }
}

const BINDING_DECODERS: BindingSubdocumentDecoders<
  BridgeGrantRecord,
  NativeScopePolicy,
  HarnessPolicyPin,
  ForeignSubagentRecord
> = {
  grant: readGrantRecord,
  scopePolicy: decodeScopePolicy,
  harnessPin: decodeHarnessPolicyPin,
  foreignSubagent: decodeForeignSubagent,
}

// Exported for the setup catalog-evidence sweep: setup reads every
// `bindings/*` record's creation provenance through the same decode the
// driver uses — a record that fails it is named malformed, never skipped.
export const readSessionBindingDocument = createSessionBindingReader(BINDING_DECODERS, BINDING_COMPATIBILITY)

// Strips legacy `pendingCompaction` before persistence while preserving
// additive R1/R2/R3 trajectory fields (`currentTransportRef`,
// `currentModeAgent`, `lastSyncedBarrierID`, `supportsCompact`, `compactKind`,
// `promotedFromForeignObserved`).
export const cleanPersistedOwnedBinding = (
  binding: OwnedTrajectoryBinding,
): OwnedTrajectoryBinding => {
  const sanitized: OwnedTrajectoryBinding = {
    kind: "owned-trajectory",
    version: binding.version,
    harness: binding.harness,
    childSessionID: binding.childSessionID,
    foreignSessionID: binding.foreignSessionID,
    turn: binding.turn,
    phase: binding.phase,
    digest: binding.digest,
    foreignAck: binding.foreignAck,
    ...(binding.recoveredAt === undefined ? {} : { recoveredAt: binding.recoveredAt }),
    ...(binding.sentText === undefined ? {} : { sentText: binding.sentText }),
    ...(binding.consumedInputs === undefined ? {} : { consumedInputs: binding.consumedInputs }),
    ...(binding.inputDispositions === undefined ? {} : { inputDispositions: binding.inputDispositions }),
    ...(binding.replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs: binding.replayableCancelledInputs }),
    ...(binding.catchUpRows === undefined ? {} : { catchUpRows: binding.catchUpRows }),
    ...(binding.roleDelivery === undefined ? {} : { roleDelivery: binding.roleDelivery }),
    ...(binding.operator === undefined ? {} : { operator: binding.operator }),
    ...(binding.operatorDelivery === undefined ? {} : { operatorDelivery: binding.operatorDelivery }),
    ...(binding.roleSystemText === undefined ? {} : { roleSystemText: binding.roleSystemText }),
    ...(binding.bridge === undefined ? {} : { bridge: binding.bridge }),
    ...(binding.creationCatalog === undefined ? {} : { creationCatalog: binding.creationCatalog }),
    ...(binding.creationApplied === undefined ? {} : { creationApplied: binding.creationApplied }),
    ...(binding.currentApplied === undefined ? {} : { currentApplied: binding.currentApplied }),
    ...(binding.quotaFailover === undefined ? {} : { quotaFailover: binding.quotaFailover }),
    ...(binding.creationTransportRef === undefined ? {} : { creationTransportRef: binding.creationTransportRef }),
    ...(binding.currentTransportRef === undefined ? {} : { currentTransportRef: binding.currentTransportRef }),
    ...(binding.currentModeAgent === undefined ? {} : { currentModeAgent: binding.currentModeAgent }),
    ...(binding.lastSyncedBarrierID === undefined ? {} : { lastSyncedBarrierID: binding.lastSyncedBarrierID }),
    ...(binding.supportsCompact === undefined ? {} : { supportsCompact: binding.supportsCompact }),
    ...(binding.compactKind === undefined ? {} : { compactKind: binding.compactKind }),
    ...(binding.promotedFromForeignObserved === undefined ? {} : { promotedFromForeignObserved: binding.promotedFromForeignObserved }),
    ...(binding.creationRefusal === undefined ? {} : { creationRefusal: binding.creationRefusal }),
    ...(binding.creationAdmission === undefined ? {} : { creationAdmission: binding.creationAdmission }),
    ...(binding.servingWitness === undefined ? {} : { servingWitness: binding.servingWitness }),
    ...(binding.scopePolicy === undefined ? {} : { scopePolicy: binding.scopePolicy }),
    ...(binding.harnessPolicy === undefined ? {} : { harnessPolicy: binding.harnessPolicy }),
    ...(binding.switchPredecessor === undefined ? {} : { switchPredecessor: binding.switchPredecessor }),
    ...(binding.baselineModeId === undefined ? {} : { baselineModeId: binding.baselineModeId }),
    ...(binding.accountId === undefined ? {} : { accountId: binding.accountId }),
  }
  return sanitized
}
