import type { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionCompactionResult, SessionContext } from "@opencode/plugin/promise/session"
import { isOwnedTrajectoryBinding } from "../core/native-binding"
import { RUNTIME_PROFILES, type HarnessProfile } from "../harness-profile"
import { hasCodeModeExecuteTool } from "../opencode/mcp-bridge/host-tool-filter"
import { foldWindow, isFoldCheckpointRow, type FoldPrior } from "../opencode/native-checkpoint"
import {
  NATIVE_CONSUMED_KEY,
  asRecord,
  classifyContextRow,
  classifySyntheticRow,
  collectFoldablePendingInputs,
  consumedStamp,
  ephemeralGoalReminderText,
  hostNoticeText,
  isForkNoticeRow,
  isStrippedSystemMessage,
  joinedText,
  modeledWireText,
  parsePendingInputs,
  pendingInputsEnvelope,
  projectHistory,
  rawJoinedText,
  stripCodeModeInstructions,
  wireSystemProjection,
  type FoldedInput,
  type WireSystemProjection,
} from "../opencode/native-inputs"
import {
  bindingKeyFor,
  extractCompactionWindowMessages,
  extractStewardCompactionMetadata,
  extractTrailingErroredToolCallIds,
  isBarrierSyncedToBinding,
  newestCompletedBarrier,
  readGuardedBindingKey,
  readSessionBindingDocument,
  runSyncedCompaction,
  syncInPlaceCompactionBarrier,
  type NativeDelegationDriver,
} from "../opencode/provider-adapter"
import { createNativeSelectionObserver, stampNativeSelection } from "../opencode/selection-provenance"
import { asPlainRecord, isPlainRecord } from "../protocol/plain-record"
import { attachChildLineageToCompaction, collectDirectChildLineageIndex } from "./child-lineage-index"
import { sanitizeCompactionReplay } from "./context-replay"
import type { ProviderDispatchCell } from "./dispatch-cell"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
type SelectionObserverHandle = ReturnType<typeof createNativeSelectionObserver>

export const safeReadSession = async (
  sessionApi: Pick<PluginContext["session"], "get"> | undefined,
  sessionID: string,
): Promise<Readonly<Record<string, unknown>> | undefined> => {
  if (typeof sessionApi?.get !== "function") return undefined
  try {
    const row = await Promise.resolve(sessionApi.get({ sessionID }))
    return isPlainRecord(row) ? row : undefined
  } catch {
    return undefined
  }
}

const barrierMetadata = (barrier: Record<string, unknown>): Record<string, unknown> | undefined =>
  asPlainRecord(barrier.metadata)

const collectForeignChildCandidates = (
  infos: readonly unknown[] | undefined,
  messages?: readonly unknown[],
): string[] => {
  const candidates = new Set<string>()
  const scanMeta = (raw: unknown): void => {
    const meta = asRecord(raw)
    if (meta?.["source"] !== "subagent") return
    const childID = meta["childID"]
    if (typeof childID === "string" && childID.startsWith("ses_fsub")) candidates.add(childID)
  }
  for (const info of infos ?? []) scanMeta(asRecord(info)?.["metadata"])
  for (const msg of messages ?? []) scanMeta(asRecord(msg)?.["metadata"])
  return [...candidates]
}

const resolvePromotedForeignChildIDs = async (
  storageGet: (key: string) => Promise<unknown>,
  sessionApi: Pick<PluginContext["session"], "get"> | undefined,
  activeProvider: string,
  infos: readonly unknown[] | undefined,
  messages?: readonly unknown[],
): Promise<ReadonlySet<string> | undefined> => {
  const candidates = collectForeignChildCandidates(infos, messages)
  if (candidates.length === 0) return undefined
  const promoted = new Set<string>()
  await Promise.all(
    candidates.map(async (childID) => {
      const read = readSessionBindingDocument(await storageGet(bindingKeyFor(childID, "child")).catch(() => undefined))
      if (read.kind !== "ok") return
      if (isOwnedTrajectoryBinding(read.binding)) {
        promoted.add(childID)
        return
      }
      const childSession = await safeReadSession(sessionApi, childID)
      const childModel = asPlainRecord(childSession?.["model"])
      const childProviderID = typeof childModel?.["providerID"] === "string" ? childModel["providerID"].trim() : ""
      if (
        childProviderID !== "" &&
        childProviderID !== activeProvider &&
        !RUNTIME_PROFILES.some((profile) => profile.provider === childProviderID)
      ) {
        promoted.add(childID)
      }
    }),
  )
  return promoted.size === 0 ? undefined : promoted
}

const isForeignSubagentNoticeRow = (record: Record<string, unknown> | undefined): string | undefined => {
  if (record?.["type"] !== "synthetic") return undefined
  const meta = asRecord(record["metadata"])
  const childID = meta?.["childID"]
  if (meta?.["source"] !== "subagent" || typeof childID !== "string" || !childID.startsWith("ses_fsub")) return undefined
  return typeof record["id"] === "string" && record["id"] !== "" ? record["id"] : undefined
}

const isForeignSubagentNoticeMessage = (
  record: Record<string, unknown> | undefined,
  info: Record<string, unknown> | undefined,
): string | undefined => {
  if (info !== undefined) return isForeignSubagentNoticeRow(info)
  if (record?.["role"] !== "user" && record?.["type"] !== "synthetic") return undefined
  const meta = asRecord(record["metadata"])
  const childID = meta?.["childID"]
  if (meta?.["source"] !== "subagent" || typeof childID !== "string" || !childID.startsWith("ses_fsub")) return undefined
  return typeof record["id"] === "string" && record["id"] !== "" ? record["id"] : undefined
}

const resolveSuppressedNoticeIds = async (
  storageGet: (key: string) => Promise<unknown>,
  sessionID: string,
  infos: readonly unknown[] | undefined,
  knownConsumed?: ReadonlySet<string>,
  messages?: readonly unknown[],
): Promise<ReadonlySet<string> | undefined> => {
  if (infos === undefined || infos.length === 0) return undefined
  const infoById = new Map<string, Record<string, unknown>>()
  let completedBarrierIdx = -1
  for (let i = 0; i < infos.length; i += 1) {
    const rec = asRecord(infos[i])
    if (rec === undefined) continue
    if (typeof rec["id"] === "string" && rec["id"] !== "") infoById.set(rec["id"], rec)
    if (rec["type"] === "compaction" && rec["status"] === "completed") completedBarrierIdx = i
  }
  const hasNoticeInInfos = infos.some((info) => isForeignSubagentNoticeRow(asRecord(info)) !== undefined)
  const hasNoticeInMessages =
    messages !== undefined &&
    messages.some((msg) => {
      const rec = asRecord(msg)
      const id = typeof rec?.["id"] === "string" ? rec["id"] : undefined
      return isForeignSubagentNoticeMessage(rec, id === undefined ? undefined : infoById.get(id)) !== undefined
    })
  if (!hasNoticeInInfos && !hasNoticeInMessages) return undefined
  let consumed = knownConsumed
  if (consumed === undefined) {
    for (const parentage of ["child", "root"] as const) {
      const read = readSessionBindingDocument(await storageGet(bindingKeyFor(sessionID, parentage)).catch(() => undefined))
      if (read.kind === "ok" && isOwnedTrajectoryBinding(read.binding)) {
        consumed = new Set(read.binding.consumedInputs ?? [])
        break
      }
    }
  }
  const suppressed = new Set<string>()
  let seenSupersedingTurn = false
  for (let i = infos.length - 1; i >= 0; i -= 1) {
    const rec = asRecord(infos[i])
    if (rec === undefined) continue
    if (rec["type"] === "assistant" || (rec["type"] === "compaction" && rec["status"] === "completed")) {
      seenSupersedingTurn = true
      continue
    }
    if (!seenSupersedingTurn) continue
    const id = isForeignSubagentNoticeRow(rec)
    if (id !== undefined && consumed?.has(id) !== true) suppressed.add(id)
  }
  if (messages !== undefined && messages.length > 0) {
    const postBarrierIds = new Set<string>()
    if (completedBarrierIdx >= 0) {
      for (let i = completedBarrierIdx + 1; i < infos.length; i += 1) {
        const rec = asRecord(infos[i])
        if (typeof rec?.["id"] === "string" && rec["id"] !== "") postBarrierIds.add(rec["id"])
      }
    }
    let firstPostBarrierMsgIdx = messages.length
    if (postBarrierIds.size > 0) {
      const idx = messages.findIndex((msg) => {
        const id = asRecord(msg)?.["id"]
        return typeof id === "string" && postBarrierIds.has(id)
      })
      if (idx >= 0) firstPostBarrierMsgIdx = idx
    }
    let seenMsgSupersedingTurn = false
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const rec = asRecord(messages[i])
      if (rec === undefined) continue
      const msgId = typeof rec["id"] === "string" && rec["id"] !== "" ? rec["id"] : undefined
      const info = msgId === undefined ? undefined : infoById.get(msgId)
      const effectiveType = info?.["type"] ?? rec["type"]
      const effectiveStatus = info?.["status"] ?? rec["status"]
      if (
        effectiveType === "assistant" ||
        rec["role"] === "assistant" ||
        (effectiveType === "compaction" && effectiveStatus === "completed")
      ) {
        seenMsgSupersedingTurn = true
        continue
      }
      const isPreBarrierOmitted = completedBarrierIdx >= 0 && info === undefined && i < firstPostBarrierMsgIdx
      if (!seenMsgSupersedingTurn && !isPreBarrierOmitted) continue
      const id = isForeignSubagentNoticeMessage(rec, info)
      if (id !== undefined && consumed?.has(id) !== true) suppressed.add(id)
    }
  }
  return suppressed.size === 0 ? undefined : suppressed
}

const priorFoldOf = (
  barrier: Record<string, unknown> | undefined,
  metadata: Record<string, unknown> | undefined,
): FoldPrior | undefined => {
  if (barrier === undefined) return undefined
  const id = barrier.id
  const isPriorFold = metadata?.source === "native-delegation" && metadata["fold"] !== undefined
  const transcript = isPriorFold && typeof metadata["transcript"] === "string" && metadata["transcript"] !== ""
    ? metadata["transcript"]
    : undefined
  const summary = isPriorFold && typeof barrier.summary === "string" && barrier.summary !== ""
    ? barrier.summary
    : undefined
  return {
    ...(typeof id === "string" ? { checkpointID: id } : {}),
    ...(transcript === undefined ? {} : { transcript }),
    ...(summary === undefined ? {} : { summary }),
  }
}

const isBridgeModeEnabled = (mode: boolean | "same-provider" | "same-provider-auto" | undefined): boolean =>
  mode === true || mode === "same-provider" || mode === "same-provider-auto"

export interface SessionHookDeps {
  readonly ctx: PluginContext
  readonly pluginId: string
  readonly profile: Pick<HarnessProfile, "id" | "provider">
  readonly cell: ProviderDispatchCell
  readonly driver: NativeDelegationDriver
  readonly selectionObserver: SelectionObserverHandle
  readonly resolveBridge?: () => boolean | "same-provider" | "same-provider-auto" | undefined
}

export const buildSessionContextHook = (deps: SessionHookDeps) => {
  const { ctx, profile, cell, driver, selectionObserver, resolveBridge } = deps
  return async (event: SessionContext): Promise<void> => {
    const options = event.options
    const messages = event.messages
    if (!Array.isArray(messages) || options === undefined || options === null || typeof options !== "object") return
    const selection = await selectionObserver.selectionFor({ sessionID: event.sessionID, agent: event.agent, model: event.model })
    if (selection !== undefined) stampNativeSelection(options, selection)
    const lookup = ctx.session.context
    const infos = typeof lookup === "function" ? await lookup({ sessionID: event.sessionID }).then((rows) => rows, () => undefined) : undefined
    const storageGet = (key: string) => readGuardedBindingKey(cell.driverFor(event.sessionID) ?? driver, key)
    const [promotedChildIDs, suppressedNoticeIds] = await Promise.all([
      resolvePromotedForeignChildIDs(storageGet, ctx.session, profile.provider, infos, messages),
      resolveSuppressedNoticeIds(storageGet, event.sessionID, infos, undefined, messages),
    ])
    const barrier = infos === undefined ? undefined : newestCompletedBarrier(infos)
    const nativeWindow = typeof barrier?.summary === "string" && barrier.summary.trim() !== ""
      ? undefined : extractCompactionWindowMessages(barrier)
    const beforeBarrier = new Set<string>()
    const infoById = new Map<string, Record<string, unknown>>()
    const skillNames = new Map<string, string>()
    if (infos !== undefined) {
      let foldedPrefix = barrier !== undefined
      for (const info of infos) {
        if (info === barrier) foldedPrefix = false
        const record = asRecord(info)
        if (record !== undefined && typeof record.id === "string" && typeof record.type === "string") {
          if (foldedPrefix) {
            beforeBarrier.add(record.id)
            continue
          }
          infoById.set(record.id, record)
          if (record.type === "skill" && typeof record.name === "string" && record.name !== "") skillNames.set(record.id, record.name)
        }
      }
    }
    const system: WireSystemProjection[] = []
    let goalReminder: string | undefined
    let goalReminderSlot: 0 | 1 | undefined
    let strippedSystem = 0
    let nonStrippedNonReminder = 0
    const firstListedIdx = nativeWindow === undefined ? -1 :
      messages.findIndex((message) => typeof message.id === "string" && infoById.has(message.id))
    const eventSystemKeys = new Map<string, number>()
    const rows = messages.flatMap((message, index) => {
      if (message.role === "system") {
        if (isStrippedSystemMessage(message.content)) {
          strippedSystem += 1
          return []
        }
        nonStrippedNonReminder += 1
        const raw = rawJoinedText(message.content)
        const systemId = typeof message.id === "string" && message.id !== "" ? message.id : undefined
        const syntheticInfo = systemId === undefined ? undefined : infoById.get(systemId)
        if (systemId !== undefined && syntheticInfo?.type === "synthetic") {
          const synthetic = { id: systemId, text: syntheticInfo.text ?? raw, metadata: syntheticInfo.metadata ?? asRecord(asRecord(message)?.["metadata"]) }
          return classifySyntheticRow(synthetic, promotedChildIDs, suppressedNoticeIds) === "host-context"
            ? [{ id: systemId, kind: "other" as const, wireRole: "user" as const, text: wireSystemProjection(raw) }]
            : [{ id: systemId, kind: "unknown" as const, text: wireSystemProjection(raw) }]
        }
        eventSystemKeys.set(raw, (eventSystemKeys.get(raw) ?? 0) + 1)
        system.push({ text: wireSystemProjection(raw) })
        return []
      }
      const postStripIndex = index - strippedSystem
      const isGoalReminderSlot =
        strippedSystem === 0 ? index === Math.min(1, messages.length - 1) : (postStripIndex === 0 || postStripIndex === 1)
      if (goalReminder === undefined && isGoalReminderSlot) {
        const reminder = ephemeralGoalReminderText(message)
        if (reminder !== undefined) {
          goalReminder = reminder
          goalReminderSlot = postStripIndex === 0 ? 0 : 1
          return []
        }
      }
      const entryIndex = nonStrippedNonReminder
      nonStrippedNonReminder += 1
      if (typeof message.id !== "string" || message.id === "") return []
      const info = infos === undefined ? undefined : infoById.get(message.id)
      const msgRec = asRecord(message)
      const content = message.content ?? (typeof msgRec?.["text"] === "string" ? msgRec["text"] : Array.isArray(msgRec?.["parts"]) ? msgRec["parts"] : undefined)
      const text = joinedText(content)
      const modeled = modeledWireText(content)
      const messageMeta = asRecord(msgRec?.["metadata"])
      // Switching providers can re-expand the native window on wire. The barrier already represents its prefix.
      const inNativeWindowPrefix =
        nativeWindow !== undefined && (firstListedIdx !== -1 ? index < firstListedIdx : entryIndex < nativeWindow.length)
      const contextOnly = beforeBarrier.has(message.id) || inNativeWindowPrefix ||
        (barrier !== undefined && message.role === "user" && (hostNoticeText(text) || isForkNoticeRow({ id: message.id, text })))
      const kind = info !== undefined
        ? classifyContextRow({ id: message.id, type: info.type, text: info.text ?? text, metadata: info.metadata ?? messageMeta },
          promotedChildIDs, suppressedNoticeIds)
        : !contextOnly ? "unknown" as const
        : suppressedNoticeIds?.has(message.id) || isForeignSubagentNoticeMessage(msgRec, undefined) !== undefined
          ? "foreign-notice" as const : "other" as const
      const name = kind === "skill" ? skillNames.get(message.id) : undefined
      return [{
        id: message.id,
        kind,
        text,
        ...(kind === "other" ? { wireRole: message.role === "user" ? "user" as const : "non-user" as const } : {}),
        ...(modeled.text === text ? {} : { wire: modeled.text }),
        ...(modeled.unmodeledMedia.length === 0 ? {} : { unmodeledMedia: modeled.unmodeledMedia }),
        ...(name === undefined ? {} : { name }),
      }]
    })
    const preserveCodeMode =
      hasCodeModeExecuteTool(Reflect.get(event, "tools")) &&
      isBridgeModeEnabled(resolveBridge?.())
    const erroredToolCallIds = extractTrailingErroredToolCallIds(messages)
    const updates = infos === undefined ? [] : infos.flatMap((info) => {
      const record = asPlainRecord(info)
      if (record === undefined || record.type !== "system" || typeof record.id !== "string" || record.id === "" || typeof record.text !== "string" || record.text === "") return []
      const remaining = eventSystemKeys.get(record.text) ?? 0
      if (remaining === 0) return []
      eventSystemKeys.set(record.text, remaining - 1)
      const cleaned = preserveCodeMode ? record.text : stripCodeModeInstructions(record.text)
      return cleaned === "" ? [] : [cleaned]
    })
    const baseline = (Array.isArray(event.system) ? event.system : [])
      .flatMap((part) => {
        if (typeof part?.text !== "string" || part.text === "") return []
        const cleaned = preserveCodeMode ? part.text : stripCodeModeInstructions(part.text)
        return cleaned === "" ? [] : [cleaned]
      }).join("\n\n")
    let folded: readonly FoldedInput[] | "invalid" | undefined
    if (infos !== undefined) {
      const barrierId = barrier === undefined ? undefined : Reflect.get(barrier, "id")
      const stewardCompaction = barrier === undefined ? undefined : extractStewardCompactionMetadata(barrier)
      if (
        barrier !== undefined &&
        stewardCompaction !== undefined &&
        stewardCompaction.harness === profile.id &&
        typeof barrierId === "string" &&
        barrierId.length > 0 &&
        isBarrierSyncedToBinding(barrier, { foreignSessionID: stewardCompaction.foreignSessionID })
      ) {
        await syncInPlaceCompactionBarrier(cell.driverFor(event.sessionID) ?? driver, event.sessionID, barrierId, stewardCompaction.foreignSessionID)
      }
      const metadata = barrier === undefined ? undefined : barrierMetadata(barrier)
      if (metadata?.pendingInputs !== undefined) {
        const anchored = metadata.source === "native-delegation" && typeof barrierId === "string" &&
          rows.some((row) => row.id === barrierId && row.kind === "other")
        if (!anchored) folded = "invalid"
        else {
          const parsed = parsePendingInputs(metadata.pendingInputs)
          folded = parsed === undefined ? "invalid" : parsed
        }
      }
    }
    options[NATIVE_CONSUMED_KEY] = consumedStamp({
      rows,
      system,
      ...(goalReminder === undefined ? {} : {
        goalReminder,
        ...(goalReminderSlot === undefined ? {} : { goalReminderSlot }),
      }),
      evidence: infos === undefined ? "unverified" : "verified",
      role: { agent: String(event.agent), system: baseline, updates },
      ...(preserveCodeMode ? { preserveCodeMode: true } : {}),
      ...(erroredToolCallIds.length === 0 ? {} : { erroredToolCallIds }),
      ...(folded === undefined ? {} : { folded }),
      ...(infos === undefined ? {} : { history: projectHistory(infos, promotedChildIDs, suppressedNoticeIds) }),
    })
  }
}

export const buildSessionCompactionHook = (deps: Omit<SessionHookDeps, "selectionObserver">) => {
  const { ctx, pluginId, profile, cell, driver } = deps
  return async (event: SessionCompaction): Promise<void> => {
    if (event.result !== undefined) return
    sanitizeCompactionReplay(event)
    const checkpoint = await cell.childCheckpoint(event.sessionID)
    if (checkpoint.kind === "corrupt") return
    const messages = Array.isArray(event.messages) ? event.messages : []
    const checkpointSeen = messages.some(isFoldCheckpointRow)
    const lookup = ctx.session.context
    const contextRows = (): Promise<readonly unknown[] | undefined> => typeof lookup === "function"
      ? lookup({ sessionID: event.sessionID }).then((rows) => rows, () => undefined)
      : Promise.resolve(undefined)
    const setResult = async (result: SessionCompactionResult): Promise<void> => {
      event.result = attachChildLineageToCompaction(result, await collectDirectChildLineageIndex(ctx.session, event.sessionID))
    }
    if (checkpoint.kind !== "bound") {
      const infos = await contextRows()
      if (checkpointSeen && infos === undefined) {
        console.error(`[${pluginId}] native-delegation: durable context unavailable for ${event.sessionID} — fold withheld`)
        return
      }
      const prior = infos === undefined ? undefined : newestCompletedBarrier(infos)
      const fold = foldWindow({ sessionID: event.sessionID, kind: "unbound", messages, prior: priorFoldOf(prior, prior === undefined ? undefined : barrierMetadata(prior)), harness: profile.id })
      if (fold.kind !== "folded") { console.error(`[${pluginId}] native-delegation: unbound fold withheld for ${event.sessionID} — ${fold.reason}`); return }
      await setResult({ summary: fold.summary, metadata: { source: "native-delegation", fold: "unbound", transcript: fold.transcript } })
      return
    }
    const bareSummary = checkpoint.summary.split("\n").filter((line) => !line.startsWith("Continue this child on the same binding")).join("\n")
    const bare = { summary: bareSummary, metadata: { source: "native-delegation" } }
    const legacy = checkpoint.turn > 0 && checkpoint.consumedInputs === undefined
    const infos = (!legacy || checkpointSeen) ? await contextRows() : []
    if (infos === undefined) {
      if (legacy) { await setResult(bare); return }
      console.error(`[${pluginId}] native-delegation: durable context unavailable for ${event.sessionID} — checkpoint withheld`)
      return
    }
    const prior = newestCompletedBarrier(infos)
    const priorIdx = prior === undefined ? -1 : infos.lastIndexOf(prior)
    const postBarrierInfos = priorIdx === -1 ? infos : infos.slice(priorIdx + 1)
    const priorMetadata = prior === undefined ? undefined : barrierMetadata(prior)
    let envelope: readonly FoldedInput[] = []
    if (!legacy) {
      const consumed = new Set(checkpoint.consumedInputs ?? [])
      let carried: readonly FoldedInput[] = []
      if (priorMetadata?.pendingInputs !== undefined) {
        if (priorMetadata.source !== "native-delegation") {
          console.error(`[${pluginId}] native-delegation: prior barrier carries foreign pendingInputs — checkpoint withheld`)
          return
        }
        const parsed = parsePendingInputs(priorMetadata.pendingInputs)
        if (parsed === undefined) {
          console.error(`[${pluginId}] native-delegation: prior barrier's pendingInputs is malformed — checkpoint withheld`)
          return
        }
        carried = parsed.filter((entry) => !consumed.has(entry.id))
      }
      const storageGet = (key: string) => readGuardedBindingKey(cell.driverFor(event.sessionID) ?? driver, key)
      const [promotedChildIDs, suppressedNoticeIds] = await Promise.all([
        resolvePromotedForeignChildIDs(storageGet, ctx.session, profile.provider, postBarrierInfos),
        resolveSuppressedNoticeIds(storageGet, event.sessionID, postBarrierInfos, consumed),
      ])
      const fresh = collectFoldablePendingInputs(postBarrierInfos, consumed, promotedChildIDs, suppressedNoticeIds)
      if (fresh === "unsupported") {
        console.error(`[${pluginId}] native-delegation: unconsumed input row cannot fold safely for ${event.sessionID} — checkpoint withheld`)
        return
      }
      const composed = pendingInputsEnvelope(carried, fresh)
      if (composed === undefined) {
        console.error(`[${pluginId}] native-delegation: folded-input envelope cannot be composed for ${event.sessionID} — checkpoint withheld`)
        return
      }
      envelope = composed
    }
    const synced = await runSyncedCompaction(cell.driverFor(event.sessionID) ?? driver, { sessionID: event.sessionID, pendingInputs: envelope })
    if (synced.kind === "synced") { await setResult(synced.result); return }
    const fold = foldWindow({ sessionID: event.sessionID, kind: "bound", provenance: bareSummary, messages, prior: priorFoldOf(prior, priorMetadata), harness: profile.id })
    if (fold.kind === "folded") {
      await setResult({ summary: fold.summary, metadata: { source: "native-delegation", fold: "bound", transcript: fold.transcript, ...(envelope.length === 0 ? {} : { pendingInputs: [...envelope] }) } })
      return
    }
    await setResult(envelope.length === 0
      ? { ...bare, metadata: { source: "native-delegation", fold: "bare" } }
      : { ...bare, metadata: { source: "native-delegation", pendingInputs: [...envelope] } })
  }
}
