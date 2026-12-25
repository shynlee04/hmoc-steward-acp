import type {
  FrozenAppliedReceipts,
  ServingWitnessRecord,
  StoredSlotSource,
} from "../continuation-provenance"
import type { ArtifactDependencyIdentity, ArtifactIdentity } from "../cross-os-platform"
import { asPlainRecord as bindingRecord } from "../protocol/plain-record"

export type BindingPhase = "bound" | "sent" | "accepted" | "acknowledged"

export type InputDisposition = "completed" | "cancelled" | "compacted"

export type FrozenCreationApplied = {
  readonly model?: string
  readonly thinking?: string
  readonly slotIndex?: number
  readonly slotSource?: StoredSlotSource
  readonly receipts?: FrozenAppliedReceipts
}

export type FrozenCurrentApplied = {
  readonly model?: string
  readonly thinking?: string
  readonly thinkingCleared?: true
  readonly receipts?: FrozenAppliedReceipts
}

export type OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin> = {
  readonly kind: "owned-trajectory"
  readonly version: 1
  readonly harness: string
  readonly childSessionID: string
  readonly foreignSessionID: string
  readonly turn: number
  readonly phase: BindingPhase
  readonly digest: string
  readonly foreignAck: { readonly turn: number; readonly stopReason: string } | null
  readonly recoveredAt?: string
  readonly sentText?: string
  readonly consumedInputs?: readonly string[]
  readonly inputDispositions?: Readonly<Record<string, InputDisposition>>
  readonly replayableCancelledInputs?: readonly string[]
  readonly catchUpRows?: readonly string[]
  readonly roleDelivery?: { readonly agent: string; readonly digest: string }
  readonly operator?: { readonly text: string; readonly digest: string }
  readonly roleSystemText?: string
  readonly operatorDelivery?: { readonly digest: string }
  readonly bridge?: Grant
  readonly creationCatalog?: {
    readonly source: "session/new" | "session/load"
    readonly model?: string
    readonly thinking?: string
    readonly observedAt?: string
    readonly choices?: {
      readonly model?: readonly string[]
      readonly thinking?: readonly string[]
    }
  }
  readonly creationApplied?: FrozenCreationApplied
  readonly currentApplied?: FrozenCurrentApplied
  readonly quotaFailover?: { readonly from: string; readonly to: string }
  readonly creationTransportRef?: string
  readonly currentTransportRef?: string
  readonly currentModeAgent?: string
  readonly lastSyncedBarrierID?: string
  readonly supportsCompact?: boolean
  readonly compactKind?: "acp-native" | "slash-command"
  readonly promotedFromForeignObserved?: boolean
  readonly creationRefusal?: string
  readonly creationAdmission?: "pending" | "admitted" | "refused"
  readonly servingWitness?: ServingWitnessRecord
  readonly scopePolicy?: ScopePolicy
  readonly harnessPolicy?: HarnessPin
  readonly switchPredecessor?: {
    readonly foreignSessionID: string
    readonly turn: number
  }
  readonly baselineModeId?: string
  readonly accountId?: string
}

export type ForeignObservedChildBindingDocument<ForeignSubagent> = {
  readonly kind: "foreign-observed-child"
  readonly version: 1
  readonly harness: string
  readonly childSessionID: string
  readonly foreignSessionID: string
  readonly turn: number
  readonly phase: BindingPhase
  readonly digest: string
  readonly foreignAck: { readonly turn: number; readonly stopReason: string } | null
  readonly consumedInputs?: readonly string[]
  readonly servingWitness?: ServingWitnessRecord
  readonly foreignExecuted: true
  readonly foreignSubagent: ForeignSubagent
}

export type SessionBindingDocument<Grant, ScopePolicy, HarnessPin, ForeignSubagent> =
  | OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>
  | ForeignObservedChildBindingDocument<ForeignSubagent>

export const isOwnedTrajectoryBinding = <Grant, ScopePolicy, HarnessPin, ForeignSubagent>(
  doc: SessionBindingDocument<Grant, ScopePolicy, HarnessPin, ForeignSubagent>,
): doc is OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin> =>
  doc.kind === "owned-trajectory"

export const isForeignObservedChildBinding = <Grant, ScopePolicy, HarnessPin, ForeignSubagent>(
  doc: SessionBindingDocument<Grant, ScopePolicy, HarnessPin, ForeignSubagent>,
): doc is ForeignObservedChildBindingDocument<ForeignSubagent> =>
  doc.kind === "foreign-observed-child"

export { bindingRecord }

export const bindingText = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

export const bindingNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

export const nonEmptyTextArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.length > 0)

export const parseBindingArtifactIdentity = (value: unknown): ArtifactIdentity | undefined => {
  const record = bindingRecord(value)
  if (record === undefined) return undefined
  const path = bindingText(record.path)
  const realpath = bindingText(record.realpath)
  const sha256 = bindingText(record.sha256)
  if (path === undefined || realpath === undefined || sha256 === undefined || !Array.isArray(record.dependencies)) {
    return undefined
  }
  const dependencies: ArtifactDependencyIdentity[] = []
  for (const raw of record.dependencies) {
    const dep = bindingRecord(raw)
    const depPath = dep === undefined ? undefined : bindingText(dep.path)
    if (dep === undefined || depPath === undefined) return undefined
    if (dep.realpath !== null && dep.realpath !== undefined && bindingText(dep.realpath) === undefined) return undefined
    if (dep.sha256 !== null && dep.sha256 !== undefined && bindingText(dep.sha256) === undefined) return undefined
    dependencies.push({ path: depPath, realpath: bindingText(dep.realpath) ?? null, sha256: bindingText(dep.sha256) ?? null })
  }
  return { path, realpath, sha256, dependencies }
}

type StoredJsonValueOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent> = Exclude<
  | OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>[keyof OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>]
  | ForeignObservedChildBindingDocument<ForeignSubagent>[keyof ForeignObservedChildBindingDocument<ForeignSubagent>],
  undefined
>

declare const verbatimBindingBrand: unique symbol

export type VerbatimBindingOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent> = {
  readonly [key: string]: StoredJsonValueOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent>
  readonly [verbatimBindingBrand]: "binding-v1"
}

export const isVerbatimBindingRecord = <Grant, ScopePolicy, HarnessPin, ForeignSubagent>(
  record: Record<string, unknown>,
): record is VerbatimBindingOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent> =>
  typeof record.childSessionID === "string" && typeof record.foreignSessionID === "string"

export type SessionBindingReadOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent> =
  | { readonly kind: "absent" }
  | {
    readonly kind: "ok"
    readonly binding: SessionBindingDocument<Grant, ScopePolicy, HarnessPin, ForeignSubagent>
    readonly record: VerbatimBindingOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent>
  }
  | { readonly kind: "corrupt" }

export type BindingSubdocumentDecoders<Grant, ScopePolicy, HarnessPin, ForeignSubagent> = {
  readonly grant: (raw: unknown) => Grant | undefined
  readonly scopePolicy: (raw: unknown) => ScopePolicy | undefined
  readonly harnessPin: (raw: unknown) => HarnessPin | undefined
  readonly foreignSubagent: (raw: unknown) => ForeignSubagent | undefined
}

const mergeAppliedChannels = (
  creationApplied: FrozenCreationApplied | undefined,
  current: FrozenCurrentApplied | undefined,
): FrozenCreationApplied | undefined => {
  if (current === undefined) return creationApplied
  const clearThinking = current.thinkingCleared === true && current.thinking === undefined
  const { thinking: creationThinking, receipts: creationReceipts, ...baseCreation } = creationApplied ?? {}
  const baseReceipts = clearThinking
    ? (creationReceipts?.model === undefined ? {} : { model: creationReceipts.model })
    : (creationReceipts ?? {})
  const receipts = { ...baseReceipts, ...(current.receipts ?? {}) }
  const { thinkingCleared: _cleared, ...currentFields } = current
  return {
    ...baseCreation,
    ...(!clearThinking && creationThinking !== undefined ? { thinking: creationThinking } : {}),
    ...currentFields,
    ...(receipts.model === undefined && receipts.thinking === undefined ? {} : { receipts }),
  }
}

export const currentSettingsView = <
  T extends { readonly currentApplied?: FrozenCurrentApplied; readonly creationApplied?: FrozenCreationApplied },
>(
  bound: T,
): T =>
  bound.currentApplied === undefined
    ? bound
    : { ...bound, creationApplied: mergeAppliedChannels(bound.creationApplied, bound.currentApplied) }
