// Pre-ADR-022 (0.7.x / 0.8.1) dispatch-cell closures lack newer ports and the
// v2 state bag. Detection, unwrapping, sidecar wiring and synthesized method
// tables live in dispatch-cell-legacy.ts so dispatch-cell.ts stays on one
// modern implementation.
import type { NativeDelegationDriver } from "../opencode/provider-adapter"
import type { DispatchCellImpl, ProviderDispatchCell } from "./dispatch-cell"
import {
  buildLegacyDispatchCellImpl,
  createLegacyCellSidecar,
  patchLegacyDispatchEvents,
  type LegacyDispatchCellSidecar,
} from "./dispatch-cell-legacy"

const DISPATCH_CELL_RAW_LEGACY = Symbol.for("hmoc.steward.dispatchCell.rawLegacy")

const LEGACY_DISPATCH_CELL_METHODS = [
  "adopt", "retire", "forget", "owners", "driverFor", "childInspection", "childState", "childCheckpoint",
  "observeAuthEpoch", "forwardAuthEpoch", "deliverAsked", "deliverReply", "deliverTerminal", "noteQuiescence", "ensureWorkEvents",
] as const
const LEGACY_DISPATCH_CELL_OPTIONAL_METHODS = [
  "interruptSession", "deliverEvaluate", "armEvaluateWitness", "disarmEvaluateWitness", "reconcilePermissions", "forgetSession",
] as const
const LEGACY_LANGUAGE_REQUIRED_METHODS = [
  "doStream", "doGenerate", "inFlightClaim", "childState", "childInspection", "childCheckpoint", "ownsChild",
  "hostPermissionReply", "dropPermissionReplies", "isIdle", "retire", "close",
] as const
const LEGACY_LANGUAGE_OPTIONAL_METHODS = [
  "hasActiveForegroundSubagents", "forgetSession", "noteChildTerminal", "interruptSession", "observeAuthEpoch",
  "onAuthEpochAdvance", "hostPermissionAsked", "hostPermissionEvaluate", "reconcilePendingPermissions",
] as const
const isOptionalMethod = (value: unknown): boolean => value === undefined || typeof value === "function"

export const createDispatchCellTrampoline = (
  provider: string,
  modelId: string,
  getImpl: () => DispatchCellImpl,
): ProviderDispatchCell => {
  const language: NativeDelegationDriver = {
    specificationVersion: "v3",
    provider,
    modelId,
    supportedUrls: {},
    doStream: (call) => getImpl().language.doStream(call),
    doGenerate: (call) => getImpl().language.doGenerate(call),
    inFlightClaim: (id) => getImpl().language.inFlightClaim(id),
    childState: (id) => getImpl().language.childState(id),
    childInspection: (id) => getImpl().language.childInspection(id),
    childCheckpoint: (id) => getImpl().language.childCheckpoint(id),
    ownsChild: (id) => getImpl().language.ownsChild(id),
    hasActiveForegroundSubagents: (id) => getImpl().language.hasActiveForegroundSubagents(id),
    forgetSession: (id) => getImpl().language.forgetSession(id),
    noteChildTerminal: (id) => getImpl().language.noteChildTerminal(id),
    interruptSession: (id, seq) => getImpl().language.interruptSession(id, seq),
    observeAuthEpoch: (epoch) => getImpl().language.observeAuthEpoch(epoch),
    onAuthEpochAdvance: (listener) => getImpl().language.onAuthEpochAdvance(listener),
    hostPermissionAsked: (asked) => getImpl().language.hostPermissionAsked(asked),
    hostPermissionReply: (reply) => getImpl().language.hostPermissionReply(reply),
    hostPermissionEvaluate: (event) => getImpl().language.hostPermissionEvaluate(event),
    reconcilePendingPermissions: () => getImpl().language.reconcilePendingPermissions(),
    dropPermissionReplies: () => getImpl().language.dropPermissionReplies(),
    isIdle: () => getImpl().language.isIdle(),
    retire: () => getImpl().language.retire(),
    close: () => getImpl().language.close(),
  }
  return {
    provider,
    language,
    // `dispatchCellFor` refreshes `bag.impl` before adopt so the newest snapshot owns the generation.
    adopt: (generation, token, deps) => getImpl().adopt(generation, token, deps),
    retire: (token) => getImpl().retire(token),
    forget: (token) => getImpl().forget(token),
    owners: () => getImpl().owners(),
    driverFor: (id) => getImpl().driverFor(id),
    childInspection: (id) => getImpl().childInspection(id),
    childState: (id) => getImpl().childState(id),
    childCheckpoint: (id) => getImpl().childCheckpoint(id),
    observeAuthEpoch: (epoch) => getImpl().observeAuthEpoch(epoch),
    forwardAuthEpoch: (harnessId, epoch) => getImpl().forwardAuthEpoch(harnessId, epoch),
    deliverAsked: (asked) => getImpl().deliverAsked(asked),
    deliverReply: (reply) => getImpl().deliverReply(reply),
    deliverEvaluate: (event) => getImpl().deliverEvaluate(event),
    armEvaluateWitness: (token) => getImpl().armEvaluateWitness(token),
    disarmEvaluateWitness: (token) => getImpl().disarmEvaluateWitness(token),
    reconcilePermissions: () => getImpl().reconcilePermissions(),
    deliverTerminal: (parentID, childID) => getImpl().deliverTerminal(parentID, childID),
    interruptSession: (id, seq) => getImpl().interruptSession(id, seq),
    forgetSession: (id) => getImpl().forgetSession(id),
    noteQuiescence: () => getImpl().noteQuiescence(),
    ensureWorkEvents: (intent) => getImpl().ensureWorkEvents(intent),
  }
}

const isLegacyDispatchCell = (value: unknown): value is ProviderDispatchCell => {
  if (typeof value !== "object" || value === null) return false
  if (typeof Reflect.get(value, "provider") !== "string") return false
  for (const key of LEGACY_DISPATCH_CELL_METHODS) {
    if (typeof Reflect.get(value, key) !== "function") return false
  }
  for (const key of LEGACY_DISPATCH_CELL_OPTIONAL_METHODS) {
    if (!isOptionalMethod(Reflect.get(value, key))) return false
  }
  const lang = Reflect.get(value, "language")
  if (typeof lang !== "object" || lang === null) return false
  for (const key of LEGACY_LANGUAGE_REQUIRED_METHODS) {
    if (typeof Reflect.get(lang, key) !== "function") return false
  }
  for (const key of LEGACY_LANGUAGE_OPTIONAL_METHODS) {
    if (!isOptionalMethod(Reflect.get(lang, key))) return false
  }
  return true
}

const unwrapRawLegacyDispatchCell = (candidate: object): object => {
  let current: object = candidate
  const seen = new Set<object>()
  while (!seen.has(current)) {
    seen.add(current)
    const inner: unknown = Reflect.get(current, DISPATCH_CELL_RAW_LEGACY)
    if (typeof inner !== "object" || inner === null) break
    current = inner
  }
  return current
}

declare global {
  var __hmocStewardDispatchLegacySidecarsV1: WeakMap<object, LegacyDispatchCellSidecar> | undefined
}

const implOf = (sidecar: LegacyDispatchCellSidecar): DispatchCellImpl => {
  const impl = sidecar.impl
  if (impl === undefined) throw new Error("legacy dispatch cell impl missing")
  return impl
}

export const upgradeLegacyDispatchCell = (
  existing: object,
  fallbackModelId: string,
  locationKey?: string,
): ProviderDispatchCell | undefined => {
  const raw = unwrapRawLegacyDispatchCell(existing)
  if (!isLegacyDispatchCell(raw)) return undefined
  const sidecars = (globalThis.__hmocStewardDispatchLegacySidecarsV1 ??= new WeakMap())
  let sidecar = sidecars.get(raw)
  if (sidecar === undefined) {
    sidecar = createLegacyCellSidecar(raw)
    sidecars.set(raw, sidecar)
  } else {
    sidecar.impl = buildLegacyDispatchCellImpl(sidecar)
  }
  if (locationKey !== undefined && sidecar.deps !== undefined && sidecar.deps.locationKey === undefined) {
    sidecar.deps = { ...sidecar.deps, locationKey }
  }
  patchLegacyDispatchEvents(sidecar)
  if (sidecar.adapter === undefined) {
    const modelId = typeof raw.language.modelId === "string" ? raw.language.modelId : fallbackModelId
    const adapter = createDispatchCellTrampoline(raw.provider, modelId, () => implOf(sidecar))
    Object.defineProperty(adapter, DISPATCH_CELL_RAW_LEGACY, {
      value: raw,
      enumerable: false,
      configurable: false,
      writable: false,
    })
    sidecar.adapter = adapter
  }
  return sidecar.adapter
}
