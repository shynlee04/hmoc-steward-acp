import { decodeFrozenAppliedReceipts, decodeServingWitness, type StoredSlotSource } from "../continuation-provenance"
import { isCanonicalIsoTimestamp, isStringArray } from "./catalog-scope"
import type { BindingCompatibility } from "./harness-bundle"
import {
  bindingNumber,
  bindingRecord,
  bindingText,
  isVerbatimBindingRecord,
  nonEmptyTextArray,
  type BindingSubdocumentDecoders,
  type ForeignObservedChildBindingDocument,
  type FrozenCreationApplied,
  type FrozenCurrentApplied,
  type InputDisposition,
  type OwnedTrajectoryBindingDocument,
  type SessionBindingReadOf,
} from "./binding-document"

export {
  bindingRecord,
  bindingText,
  currentSettingsView,
  isForeignObservedChildBinding,
  isOwnedTrajectoryBinding,
  parseBindingArtifactIdentity,
  type BindingSubdocumentDecoders,
  type ForeignObservedChildBindingDocument,
  type InputDisposition,
  type OwnedTrajectoryBindingDocument,
  type SessionBindingDocument,
  type SessionBindingReadOf,
  type VerbatimBindingOf,
} from "./binding-document"

const decodeCreationCatalog = (
  raw: unknown,
): { readonly ok: true; readonly value: OwnedTrajectoryBindingDocument<unknown, unknown, unknown>["creationCatalog"] } | { readonly ok: false } => {
  if (raw === undefined) return { ok: true, value: undefined }
  const catalog = bindingRecord(raw)
  const source = catalog === undefined ? undefined : bindingText(catalog.source)
  if (catalog === undefined || (source !== "session/new" && source !== "session/load")) return { ok: false }
  if (catalog.observedAt !== undefined && (bindingText(catalog.observedAt) === undefined || !isCanonicalIsoTimestamp(bindingText(catalog.observedAt)!))) {
    return { ok: false }
  }
  let choices: NonNullable<OwnedTrajectoryBindingDocument<unknown, unknown, unknown>["creationCatalog"]>["choices"]
  if (catalog.choices !== undefined) {
    const record2 = bindingRecord(catalog.choices)
    if (record2 === undefined) return { ok: false }
    const modelChoices = record2.model
    if (modelChoices !== undefined && !isStringArray(modelChoices)) return { ok: false }
    const thinkingChoices = record2.thinking
    if (thinkingChoices !== undefined && !isStringArray(thinkingChoices)) return { ok: false }
    choices = {
      ...(modelChoices === undefined ? {} : { model: modelChoices }),
      ...(thinkingChoices === undefined ? {} : { thinking: thinkingChoices }),
    }
  }
  return {
    ok: true,
    value: {
      source,
      ...(bindingText(catalog.model) === undefined ? {} : { model: bindingText(catalog.model)! }),
      ...(bindingText(catalog.thinking) === undefined ? {} : { thinking: bindingText(catalog.thinking)! }),
      ...(catalog.observedAt === undefined ? {} : { observedAt: bindingText(catalog.observedAt)! }),
      ...(choices === undefined ? {} : { choices }),
    },
  }
}

const decodeCreationApplied = (
  raw: unknown,
): { readonly ok: true; readonly value: FrozenCreationApplied | undefined } | { readonly ok: false } => {
  if (raw === undefined) return { ok: true, value: undefined }
  const applied = bindingRecord(raw)
  if (applied === undefined) return { ok: false }
  let slotIndex: number | undefined
  if (applied.slotIndex !== undefined) {
    if (typeof applied.slotIndex !== "number" || !Number.isSafeInteger(applied.slotIndex) || applied.slotIndex < 0) {
      return { ok: false }
    }
    slotIndex = applied.slotIndex
  }
  let slotSource: StoredSlotSource | undefined
  if (applied.slotSource !== undefined) {
    if (applied.slotSource !== "config" && applied.slotSource !== "explicit") return { ok: false }
    slotSource = applied.slotSource
  }
  if ((slotIndex === undefined) !== (slotSource === undefined)) return { ok: false }
  const decodedReceipts = decodeFrozenAppliedReceipts(applied.receipts)
  if (!decodedReceipts.ok) return { ok: false }
  return {
    ok: true,
    value: {
      ...(bindingText(applied.model) === undefined ? {} : { model: bindingText(applied.model)! }),
      ...(bindingText(applied.thinking) === undefined ? {} : { thinking: bindingText(applied.thinking)! }),
      ...(slotIndex === undefined ? {} : { slotIndex }),
      ...(slotSource === undefined ? {} : { slotSource }),
      ...(decodedReceipts.value === undefined ? {} : { receipts: decodedReceipts.value }),
    },
  }
}

const decodeCurrentApplied = (
  raw: unknown,
): { readonly ok: true; readonly value: FrozenCurrentApplied | undefined } | { readonly ok: false } => {
  if (raw === undefined) return { ok: true, value: undefined }
  const applied = bindingRecord(raw)
  if (applied === undefined) return { ok: false }
  const decodedReceipts = decodeFrozenAppliedReceipts(applied.receipts)
  if (!decodedReceipts.ok) return { ok: false }
  if (applied.thinkingCleared !== undefined && applied.thinkingCleared !== true) return { ok: false }
  return {
    ok: true,
    value: {
      ...(bindingText(applied.model) === undefined ? {} : { model: bindingText(applied.model)! }),
      ...(bindingText(applied.thinking) === undefined ? {} : { thinking: bindingText(applied.thinking)! }),
      ...(applied.thinkingCleared === true ? { thinkingCleared: true as const } : {}),
      ...(decodedReceipts.value === undefined ? {} : { receipts: decodedReceipts.value }),
    },
  }
}

export const createSessionBindingReader = <Grant, ScopePolicy, HarnessPin, ForeignSubagent>(
  decoders: BindingSubdocumentDecoders<Grant, ScopePolicy, HarnessPin, ForeignSubagent>,
  compatibility?: BindingCompatibility,
): ((raw: unknown) => SessionBindingReadOf<Grant, ScopePolicy, HarnessPin, ForeignSubagent>) => (raw) => {
  if (raw === undefined) return { kind: "absent" }
  const record = bindingRecord(raw)
  if (record === undefined) return { kind: "corrupt" }
  let declaredKind: "owned-trajectory" | "foreign-observed-child" | undefined
  if (record.kind !== undefined) {
    if (record.kind !== "owned-trajectory" && record.kind !== "foreign-observed-child") return { kind: "corrupt" }
    declaredKind = record.kind
  }
  const childSessionID = bindingText(record.childSessionID)
  const foreignSessionID = bindingText(record.foreignSessionID)
  const turn = bindingNumber(record.turn)
  const phase = bindingText(record.phase)
  const digest = bindingText(record.digest)
  if (record.version !== 1 || childSessionID === undefined || foreignSessionID === undefined || turn === undefined) {
    return { kind: "corrupt" }
  }
  if (phase !== "bound" && phase !== "sent" && phase !== "accepted" && phase !== "acknowledged") return { kind: "corrupt" }
  if (!Number.isSafeInteger(turn) || turn < 0 || (phase !== "bound" && turn === 0)) return { kind: "corrupt" }
  if (digest === undefined && (turn !== 0 || phase !== "bound")) return { kind: "corrupt" }
  let foreignAck: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["foreignAck"] = null
  if (record.foreignAck !== undefined && record.foreignAck !== null) {
    const ack = bindingRecord(record.foreignAck)
    const ackTurn = ack === undefined ? undefined : bindingNumber(ack.turn)
    const ackStop = ack === undefined ? undefined : bindingText(ack.stopReason)
    if (ackTurn === undefined || ackStop === undefined) return { kind: "corrupt" }
    foreignAck = { turn: ackTurn, stopReason: ackStop }
  }
  const recoveredAt = bindingText(record.recoveredAt)
  const sentText = bindingText(record.sentText)
  let consumedInputs: readonly string[] | undefined
  if (record.consumedInputs !== undefined) {
    if (!nonEmptyTextArray(record.consumedInputs)) return { kind: "corrupt" }
    consumedInputs = record.consumedInputs
  }
  let inputDispositions: Readonly<Record<string, InputDisposition>> | undefined
  if (record.inputDispositions !== undefined) {
    const rawDispositions = bindingRecord(record.inputDispositions)
    if (rawDispositions === undefined) return { kind: "corrupt" }
    const decoded: Record<string, InputDisposition> = {}
    for (const [inputId, value] of Object.entries(rawDispositions)) {
      if (inputId.length === 0) return { kind: "corrupt" }
      if (value !== "completed" && value !== "cancelled" && value !== "compacted") return { kind: "corrupt" }
      decoded[inputId] = value
    }
    inputDispositions = decoded
  }
  let replayableCancelledInputs: readonly string[] | undefined
  if (record.replayableCancelledInputs !== undefined) {
    if (!nonEmptyTextArray(record.replayableCancelledInputs)) return { kind: "corrupt" }
    replayableCancelledInputs = record.replayableCancelledInputs
  }
  let catchUpRows: readonly string[] | undefined
  if (record.catchUpRows !== undefined) {
    if (!nonEmptyTextArray(record.catchUpRows)) return { kind: "corrupt" }
    catchUpRows = record.catchUpRows
  }
  let roleDelivery: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["roleDelivery"]
  if (record.roleDelivery !== undefined) {
    const marker = bindingRecord(record.roleDelivery)
    const agent = marker === undefined ? undefined : bindingText(marker.agent)
    const markerDigest = marker === undefined ? undefined : bindingText(marker.digest)
    if (agent === undefined || markerDigest === undefined) return { kind: "corrupt" }
    roleDelivery = { agent, digest: markerDigest }
  }
  const roleSystemText = record.roleSystemText
  if (roleSystemText !== undefined && (typeof roleSystemText !== "string" || roleSystemText.trim() === "")) {
    return { kind: "corrupt" }
  }
  let operator: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["operator"]
  if (record.operator !== undefined) {
    const section = bindingRecord(record.operator)
    const text = section === undefined ? undefined : bindingText(section.text)
    const sectionDigest = section === undefined ? undefined : bindingText(section.digest)
    if (text === undefined || sectionDigest === undefined) return { kind: "corrupt" }
    operator = { text, digest: sectionDigest }
  }
  let operatorDelivery: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["operatorDelivery"]
  if (record.operatorDelivery !== undefined) {
    const marker = bindingRecord(record.operatorDelivery)
    const markerDigest = marker === undefined ? undefined : bindingText(marker.digest)
    if (markerDigest === undefined) return { kind: "corrupt" }
    operatorDelivery = { digest: markerDigest }
  }
  let bridge: Grant | undefined
  if (record.bridge !== undefined && (bridge = decoders.grant(record.bridge)) === undefined) return { kind: "corrupt" }
  const catalogDecoded = decodeCreationCatalog(record.creationCatalog)
  if (!catalogDecoded.ok) return { kind: "corrupt" }
  const creationCatalog = catalogDecoded.value
  const creationAppliedDecoded = decodeCreationApplied(record.creationApplied)
  if (!creationAppliedDecoded.ok) return { kind: "corrupt" }
  const creationApplied = creationAppliedDecoded.value
  const currentAppliedDecoded = decodeCurrentApplied(record.currentApplied)
  if (!currentAppliedDecoded.ok) return { kind: "corrupt" }
  const currentApplied = currentAppliedDecoded.value
  let quotaFailover: { readonly from: string; readonly to: string } | undefined
  if (record.quotaFailover !== undefined) {
    const failover = bindingRecord(record.quotaFailover)
    const from = failover === undefined ? undefined : bindingText(failover.from)
    const to = failover === undefined ? undefined : bindingText(failover.to)
    if (from === undefined || to === undefined) return { kind: "corrupt" }
    quotaFailover = { from, to }
  }
  let creationTransportRef: string | undefined
  if (record.creationTransportRef !== undefined && (creationTransportRef = bindingText(record.creationTransportRef)) === undefined) {
    return { kind: "corrupt" }
  }
  let creationRefusal: string | undefined
  if (record.creationRefusal !== undefined && (creationRefusal = bindingText(record.creationRefusal)) === undefined) {
    return { kind: "corrupt" }
  }
  let creationAdmission: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["creationAdmission"]
  if (record.creationAdmission !== undefined) {
    const value = bindingText(record.creationAdmission)
    if (value !== "pending" && value !== "admitted" && value !== "refused") return { kind: "corrupt" }
    creationAdmission = value
  }
  const decodedWitness = decodeServingWitness(record.servingWitness, isCanonicalIsoTimestamp)
  if (!decodedWitness.ok) return { kind: "corrupt" }
  const servingWitness = decodedWitness.value
  const ignoredKey = compatibility?.ignoredSessionKey
  if (
    ignoredKey !== undefined &&
    ignoredKey !== "" &&
    Object.hasOwn(record, ignoredKey) &&
    record[ignoredKey] !== undefined &&
    bindingRecord(record[ignoredKey]) === undefined
  ) {
    return { kind: "corrupt" }
  }
  let scopePolicy: ScopePolicy | undefined
  if (record.scopePolicy !== undefined && (scopePolicy = decoders.scopePolicy(record.scopePolicy)) === undefined) {
    return { kind: "corrupt" }
  }
  let harnessPolicy: HarnessPin | undefined
  if (record.harnessPolicy !== undefined && (harnessPolicy = decoders.harnessPin(record.harnessPolicy)) === undefined) {
    return { kind: "corrupt" }
  }
  let harness: string
  if (record.harness !== undefined) {
    const parsed = bindingText(record.harness)
    if (parsed === undefined) return { kind: "corrupt" }
    harness = parsed
  } else {
    const fallback = bindingText(compatibility?.missingHarnessDefault)
    if (fallback === undefined) return { kind: "corrupt" }
    harness = fallback
  }
  let switchPredecessor: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin>["switchPredecessor"]
  if (record.switchPredecessor !== undefined) {
    const predecessor = bindingRecord(record.switchPredecessor)
    const predecessorSid = predecessor === undefined ? undefined : bindingText(predecessor.foreignSessionID)
    const predecessorTurn = predecessor === undefined ? undefined : bindingNumber(predecessor.turn)
    if (
      predecessorSid === undefined ||
      predecessorTurn === undefined ||
      !Number.isSafeInteger(predecessorTurn) ||
      predecessorTurn < 0
    ) {
      return { kind: "corrupt" }
    }
    switchPredecessor = { foreignSessionID: predecessorSid, turn: predecessorTurn }
  }
  let foreignExecuted: true | undefined
  if (record.foreignExecuted !== undefined) {
    if (record.foreignExecuted !== true) return { kind: "corrupt" }
    foreignExecuted = true
  }
  let foreignSubagent: ForeignSubagent | undefined
  if (record.foreignSubagent !== undefined && (foreignSubagent = decoders.foreignSubagent(record.foreignSubagent)) === undefined) {
    return { kind: "corrupt" }
  }
  if (declaredKind === "owned-trajectory" && (foreignExecuted === true || foreignSubagent !== undefined)) {
    return { kind: "corrupt" }
  }
  if (declaredKind === undefined && foreignSubagent !== undefined && foreignExecuted !== true) {
    return { kind: "corrupt" }
  }
  const isForeignObserved =
    declaredKind === "foreign-observed-child" || (declaredKind === undefined && foreignExecuted === true)
  if (isForeignObserved) {
    if (foreignSubagent === undefined) return { kind: "corrupt" }
    const foreignDoc: ForeignObservedChildBindingDocument<ForeignSubagent> = {
      kind: "foreign-observed-child",
      version: 1,
      harness,
      childSessionID,
      foreignSessionID,
      turn,
      phase,
      digest: digest ?? "",
      foreignAck,
      ...(consumedInputs === undefined ? {} : { consumedInputs }),
      ...(servingWitness === undefined ? {} : { servingWitness }),
      foreignExecuted: true,
      foreignSubagent,
    }
    if (!isVerbatimBindingRecord<Grant, ScopePolicy, HarnessPin, ForeignSubagent>(record)) return { kind: "corrupt" }
    return { kind: "ok", binding: foreignDoc, record }
  }
  let currentTransportRef: string | undefined
  if (record.currentTransportRef !== undefined) {
    currentTransportRef = bindingText(record.currentTransportRef)
    if (currentTransportRef === undefined) return { kind: "corrupt" }
  } else {
    const currentAppliedRef =
      currentApplied?.model === undefined
        ? undefined
        : currentApplied.thinking !== undefined && currentApplied.thinkingCleared !== true
          ? `${currentApplied.model}#${currentApplied.thinking}`
          : currentApplied.model
    const creationAppliedRef =
      creationApplied?.model === undefined
        ? undefined
        : creationApplied.thinking !== undefined
          ? `${creationApplied.model}#${creationApplied.thinking}`
          : creationApplied.model
    currentTransportRef = currentAppliedRef ?? creationTransportRef ?? creationAppliedRef ?? bindingText(record.model)
  }
  let currentModeAgent: string | undefined
  if (record.currentModeAgent !== undefined) {
    currentModeAgent = bindingText(record.currentModeAgent)
    if (currentModeAgent === undefined) return { kind: "corrupt" }
  } else {
    const scopeRecord = bindingRecord(record.scopePolicy)
    const scopeAgent =
      scopeRecord !== undefined && bindingText(scopeRecord.posture) === "resolved"
        ? bindingText(scopeRecord.agent)
        : undefined
    currentModeAgent = roleDelivery?.agent ?? scopeAgent ?? bindingText(record.agent)
  }
  let lastSyncedBarrierID: string | undefined
  if (record.lastSyncedBarrierID !== undefined && (lastSyncedBarrierID = bindingText(record.lastSyncedBarrierID)) === undefined) {
    return { kind: "corrupt" }
  }
  let supportsCompact: boolean | undefined
  if (record.supportsCompact !== undefined) {
    if (typeof record.supportsCompact !== "boolean") return { kind: "corrupt" }
    supportsCompact = record.supportsCompact
  }
  let compactKind: "acp-native" | "slash-command" | undefined
  if (record.compactKind !== undefined) {
    if (record.compactKind !== "acp-native" && record.compactKind !== "slash-command") return { kind: "corrupt" }
    compactKind = record.compactKind
  }
  let promotedFromForeignObserved: boolean | undefined
  if (record.promotedFromForeignObserved !== undefined) {
    if (typeof record.promotedFromForeignObserved !== "boolean") return { kind: "corrupt" }
    promotedFromForeignObserved = record.promotedFromForeignObserved
  }
  let baselineModeId: string | undefined
  if (record.baselineModeId !== undefined) {
    baselineModeId = bindingText(record.baselineModeId)
    if (baselineModeId === undefined || baselineModeId.trim() === "") return { kind: "corrupt" }
  }
  let accountId: string | undefined
  if (record.accountId !== undefined) {
    accountId = bindingText(record.accountId)
    if (accountId === undefined || accountId.trim() === "") return { kind: "corrupt" }
  }
  const ownedDoc: OwnedTrajectoryBindingDocument<Grant, ScopePolicy, HarnessPin> = {
    kind: "owned-trajectory",
    version: 1,
    harness,
    childSessionID,
    foreignSessionID,
    turn,
    phase,
    digest: digest ?? "",
    foreignAck,
    ...(recoveredAt === undefined ? {} : { recoveredAt }),
    ...(sentText === undefined ? {} : { sentText }),
    ...(consumedInputs === undefined ? {} : { consumedInputs }),
    ...(inputDispositions === undefined ? {} : { inputDispositions }),
    ...(replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs }),
    ...(catchUpRows === undefined ? {} : { catchUpRows }),
    ...(roleDelivery === undefined ? {} : { roleDelivery }),
    ...(operator === undefined ? {} : { operator }),
    ...(roleSystemText === undefined ? {} : { roleSystemText }),
    ...(operatorDelivery === undefined ? {} : { operatorDelivery }),
    ...(bridge === undefined ? {} : { bridge }),
    ...(creationCatalog === undefined ? {} : { creationCatalog }),
    ...(creationApplied === undefined ? {} : { creationApplied }),
    ...(currentApplied === undefined ? {} : { currentApplied }),
    ...(quotaFailover === undefined ? {} : { quotaFailover }),
    ...(creationTransportRef === undefined ? {} : { creationTransportRef }),
    ...(currentTransportRef === undefined ? {} : { currentTransportRef }),
    ...(currentModeAgent === undefined ? {} : { currentModeAgent }),
    ...(lastSyncedBarrierID === undefined ? {} : { lastSyncedBarrierID }),
    ...(supportsCompact === undefined ? {} : { supportsCompact }),
    ...(compactKind === undefined ? {} : { compactKind }),
    ...(promotedFromForeignObserved === undefined ? {} : { promotedFromForeignObserved }),
    ...(creationRefusal === undefined ? {} : { creationRefusal }),
    ...(creationAdmission === undefined ? {} : { creationAdmission }),
    ...(servingWitness === undefined ? {} : { servingWitness }),
    ...(scopePolicy === undefined ? {} : { scopePolicy }),
    ...(harnessPolicy === undefined ? {} : { harnessPolicy }),
    ...(switchPredecessor === undefined ? {} : { switchPredecessor }),
    ...(baselineModeId === undefined ? {} : { baselineModeId }),
    ...(accountId === undefined ? {} : { accountId }),
  }
  if (!isVerbatimBindingRecord<Grant, ScopePolicy, HarnessPin, ForeignSubagent>(record)) return { kind: "corrupt" }
  return { kind: "ok", binding: ownedDoc, record }
}
