import type { SessionUpdate, UpdateMeta } from "../../acp"
import { parseCatalogEvidence } from "../../core/catalog-evidence"
import { currentSettingsView } from "../../core/native-binding"
import type { OwnedTrajectoryBinding } from "../provider-types"
import { asNumber } from "./language-stream"
import type { TurnSideEffects } from "./quota-failover"
import type { ProviderRuntime } from "./state"
import type { TurnStreamState } from "./turn-settlement"

const USAGE_DEBOUNCE_MS = 25

interface PendingUsageBound {
  readonly update: SessionUpdate
  readonly sent: OwnedTrajectoryBinding
  readonly childSessionID: string
  readonly size: number
  readonly model: string | undefined
}

export interface UsageBoundTracker {
  observe(update: SessionUpdate, meta: UpdateMeta, sent: OwnedTrajectoryBinding, childSessionID: string): void
  flush(): void
  dispose(): void
}

export const createUsageBoundTracker = (
  runtime: ProviderRuntime,
  streamState: TurnStreamState,
  sideEffects: TurnSideEffects,
): UsageBoundTracker => {
  let pending: PendingUsageBound | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  const flushEntry = (entry: PendingUsageBound): void => {
    const view = currentSettingsView(entry.sent)
    const write = runtime.switchSupport.recordUsageBound(entry.update, {
      sent: view,
      childSessionID: entry.childSessionID,
    })
    if (write === undefined || entry.model === undefined) return
    const targetModel = entry.model
    const targetSize = entry.size
    void write.then(async () => {
      if (runtime.publishedContextLimits.get(targetModel) === targetSize) return
      const observer = runtime.options.onCatalogObservation
      if (observer === undefined) {
        runtime.publishedContextLimits.set(targetModel, targetSize)
        return
      }
      const raw = await runtime.options.storage.get(runtime.evidenceKey).catch(() => undefined)
      const doc = parseCatalogEvidence(raw)
      if (doc !== undefined) await observer(doc)
      runtime.publishedContextLimits.set(targetModel, targetSize)
    }).catch(() => { })
  }

  const flush = (): void => {
    clearTimer()
    const entry = pending
    pending = undefined
    if (entry !== undefined) flushEntry(entry)
  }

  const observe = (
    update: SessionUpdate,
    meta: UpdateMeta,
    sent: OwnedTrajectoryBinding,
    childSessionID: string,
  ): void => {
    if (meta.subagentParent !== undefined) {
      sideEffects.subagentEvents += 1
      return
    }
    const input = meta.inputTokens ?? asNumber(update.used)
    const output = meta.outputTokens
    streamState.usage = {
      inputTokens: { total: input, noCache: undefined, cacheRead: meta.cachedReadTokens, cacheWrite: undefined },
      outputTokens: { total: output, text: output, reasoning: undefined },
    }
    const size = typeof update.size === "number" && Number.isSafeInteger(update.size) && update.size > 0
      ? update.size
      : undefined
    if (size === undefined) return
    const view = currentSettingsView(sent)
    const model =
      runtime.sessionCatalogs.getFor(sent.accountId, view.foreignSessionID)?.model?.currentValue ??
      view.creationApplied?.model
    clearTimer()
    pending = { update, sent, childSessionID, size, model }
    timer = setTimeout(flush, USAGE_DEBOUNCE_MS)
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref()
    }
  }

  return {
    observe,
    flush,
    dispose: () => {
      clearTimer()
      pending = undefined
    },
  }
}
