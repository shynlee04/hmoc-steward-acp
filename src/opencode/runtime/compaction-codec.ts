import type { SessionCompactionResult } from "@opencode/plugin/promise/session"
import { asPlainRecord } from "../../protocol/plain-record"

export interface StewardCompactionMetadata {
  readonly mode: "in-place"
  readonly harness: string
  readonly foreignSessionID: string
}

const extractBlockText = (block: unknown): string => {
  if (typeof block === "string") return block.trim()
  const record = asPlainRecord(block)
  if (record === undefined) return ""
  const blockType = Reflect.get(record, "type")
  if (blockType === "text") {
    const text = Reflect.get(record, "text")
    return typeof text === "string" ? text.trim() : ""
  }
  if (blockType === "resource") {
    const resource = asPlainRecord(Reflect.get(record, "resource"))
    if (resource === undefined) return ""
    const text = Reflect.get(resource, "text")
    if (typeof text === "string" && text.trim() !== "") return text.trim()
    const uri = Reflect.get(resource, "uri")
    return typeof uri === "string" && uri.trim() !== "" ? `[resource: ${uri.trim()}]` : ""
  }
  if (blockType === "resource_link") {
    const name = Reflect.get(record, "name")
    const title = Reflect.get(record, "title")
    const uri = Reflect.get(record, "uri")
    const label =
      typeof name === "string" && name.trim() !== ""
        ? name.trim()
        : typeof title === "string" && title.trim() !== ""
          ? title.trim()
          : typeof uri === "string" && uri.trim() !== ""
            ? uri.trim()
            : ""
    return label === "" ? "" : `[resource: ${label}]`
  }
  if (blockType === "content") {
    const nested = Reflect.get(record, "content")
    if (Array.isArray(nested)) {
      return nested.map(extractBlockText).filter((part) => part !== "").join("\n\n").trim()
    }
    return extractBlockText(nested)
  }
  return ""
}

// ACP v1 sends `summary: string`; ACP v2 `CompactionUpdate` sends
// `summary: ContentBlock[] | null`. Both decode into a single trimmed summary.
export const decodeCompactionSummary = (update: unknown): string => {
  if (typeof update === "string") return update.trim()
  if (Array.isArray(update)) {
    return update.map(extractBlockText).filter((part) => part !== "").join("\n\n").trim()
  }
  const record = asPlainRecord(update)
  if (record === undefined) return ""
  const rawSummary = Reflect.get(record, "summary")
  if (typeof rawSummary === "string") return rawSummary.trim()
  if (Array.isArray(rawSummary)) {
    return rawSummary.map(extractBlockText).filter((part) => part !== "").join("\n\n").trim()
  }
  return ""
}

export const decodeCompactionChunkText = (update: unknown): string => {
  const record = asPlainRecord(update)
  if (record === undefined) return ""
  const content = Reflect.get(record, "content")
  if (Array.isArray(content)) {
    return content.map(extractBlockText).filter((part) => part !== "").join("\n\n")
  }
  const contentRecord = asPlainRecord(content)
  if (contentRecord === undefined) return ""
  const text = Reflect.get(contentRecord, "text")
  if (typeof text === "string") return text
  return extractBlockText(contentRecord)
}

export const extractCompactionWindowMessages = (record: unknown): readonly unknown[] | undefined => {
  const obj = asPlainRecord(record)
  if (obj === undefined) return undefined
  const nativeRec = asPlainRecord(Reflect.get(obj, "native"))
  const nativeMessages = nativeRec === undefined ? undefined : Reflect.get(nativeRec, "messages")
  if (Array.isArray(nativeMessages)) return nativeMessages
  const providerContext = Reflect.get(obj, "providerContext")
  const providerCtxRec = asPlainRecord(providerContext)
  const providerCtxMessages = providerCtxRec === undefined ? undefined : Reflect.get(providerCtxRec, "messages")
  if (Array.isArray(providerCtxMessages)) return providerCtxMessages
  if (Array.isArray(providerContext)) return providerContext
  return undefined
}

export const extractStewardCompactionMetadata = (record: unknown): StewardCompactionMetadata | undefined => {
  const obj = asPlainRecord(record)
  if (obj === undefined) return undefined
  const metadata = asPlainRecord(Reflect.get(obj, "metadata")) ?? obj
  const tag = asPlainRecord(Reflect.get(metadata, "stewardCompaction"))
  if (tag === undefined) return undefined
  const mode = Reflect.get(tag, "mode")
  const harness = Reflect.get(tag, "harness")
  const foreignSessionID = Reflect.get(tag, "foreignSessionID")
  if (
    mode !== "in-place" ||
    typeof harness !== "string" ||
    harness.length === 0 ||
    typeof foreignSessionID !== "string" ||
    foreignSessionID.length === 0
  ) {
    return undefined
  }
  return { mode, harness, foreignSessionID }
}

const isValidCompletedBarrier = (record: Record<string, unknown>): boolean => {
  if (Reflect.get(record, "type") !== "compaction" || Reflect.get(record, "status") !== "completed") {
    return false
  }
  const summary = Reflect.get(record, "summary")
  if (typeof summary === "string" && summary.trim() !== "") return true
  if (extractCompactionWindowMessages(record) !== undefined) return true
  const metadata = asPlainRecord(Reflect.get(record, "metadata"))
  if (extractStewardCompactionMetadata(metadata) !== undefined) return true
  if (metadata !== undefined && Reflect.get(metadata, "source") === "native-delegation") {
    const fold = Reflect.get(metadata, "fold")
    if (fold === "bare") return true
    const transcript = Reflect.get(metadata, "transcript")
    const pendingInputs = Reflect.get(metadata, "pendingInputs")
    return (fold !== undefined && typeof transcript === "string" && transcript.trim() !== "") || pendingInputs !== undefined
  }
  return false
}

// Recognizes standard summaries, Steward fold/synced barriers, and foreign
// native compactions (`summary: ""` with `native.messages` / `providerContext.messages`).
export const newestCompletedBarrier = (infos: readonly unknown[]): Record<string, unknown> | undefined => {
  for (let i = infos.length - 1; i >= 0; i -= 1) {
    const record = asPlainRecord(infos[i])
    if (record !== undefined && isValidCompletedBarrier(record)) return record
  }
  return undefined
}

export const isBarrierSyncedToBinding = (
  barrier: Record<string, unknown>,
  bound: { readonly foreignSessionID: string; readonly lastSyncedBarrierID?: string },
): boolean => {
  const id = Reflect.get(barrier, "id")
  if (typeof id === "string" && id.length > 0 && id === bound.lastSyncedBarrierID) {
    return true
  }
  const stewardMeta = extractStewardCompactionMetadata(barrier)
  return stewardMeta !== undefined && stewardMeta.mode === "in-place" && stewardMeta.foreignSessionID === bound.foreignSessionID
}

export const isCompactionSettlementObserved = (
  capabilityKind: "acp-native" | "slash-command",
  rpcSettled: boolean,
  rpcValue: unknown,
  doneNotified: boolean,
  decodedSummary: string,
): boolean => {
  if (decodedSummary.trim() === "") return false
  const rpcRecord = asPlainRecord(rpcValue)
  if (rpcRecord !== undefined) {
    const error = Reflect.get(rpcRecord, "error")
    if (error !== undefined && error !== null) return false
    const state = Reflect.get(rpcRecord, "state")
    if (state === "error" || state === "failed" || state === "cancelled") return false
    const stopReason = Reflect.get(rpcRecord, "stopReason")
    const observation = asPlainRecord(Reflect.get(rpcRecord, "observation"))
    const rawStopReason = observation === undefined ? undefined : Reflect.get(observation, "rawStopReason")
    if (stopReason === "cancelled" || rawStopReason === "cancelled") return false
    if (capabilityKind === "slash-command") {
      if (doneNotified) return true
      if (!rpcSettled) return false
      if (state !== "idle") return false
      const hasStopReason =
        (typeof stopReason === "string" && stopReason !== "") ||
        (typeof rawStopReason === "string" && rawStopReason !== "")
      return hasStopReason
    }
    const rpcSummary = decodeCompactionSummary(rpcRecord)
    return doneNotified || (rpcSettled && rpcSummary !== "")
  }
  if (capabilityKind === "slash-command") {
    return doneNotified
  }
  return doneNotified
}

export const awaitRaceTimeout = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await Promise.race([
    promise.then(() => false),
    new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), ms)
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  return timedOut
}

export const buildCompactionSyncedResult = (input: {
  readonly summary: string
  readonly harness: string
  readonly foreignSessionID: string
  readonly pendingInputs: readonly { readonly id: string; readonly text: string }[]
  readonly contextLimit?: number
  readonly cost?: { readonly amount: number; readonly currency: string }
  readonly tokens?: SessionCompactionResult["tokens"]
}): SessionCompactionResult => ({
  summary: input.summary,
  metadata: {
    source: "native-delegation",
    fold: "foreign-synced",
    foreignSessionID: input.foreignSessionID,
    stewardCompaction: {
      mode: "in-place",
      harness: input.harness,
      foreignSessionID: input.foreignSessionID,
    },
    ...(input.pendingInputs.length > 0 ? { pendingInputs: [...input.pendingInputs] } : {}),
    ...(input.contextLimit === undefined ? {} : { contextLimit: input.contextLimit }),
    ...(input.cost === undefined ? {} : { cost: input.cost }),
  },
  ...(input.tokens === undefined ? {} : { tokens: input.tokens }),
})
