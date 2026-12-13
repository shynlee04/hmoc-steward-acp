import type { LanguageModelV3Usage } from "@ai-sdk/provider"
import type { SessionUpdate, UpdateMeta } from "../../acp"
import { currentSettingsView } from "../../core/native-binding"
import { asPlainRecord } from "../../protocol/plain-record"
import type { TokenUsage } from "../../wire-dialect"
import type { TurnSideEffects } from "./quota-failover"
import { accountKeyOf } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"
import type { TurnStreamState } from "./turn-settlement"
import type { Turn } from "./turn-stream"

const USAGE_DEBOUNCE_MS = 25

export type TurnUsageCost = {
  readonly amount: number
  readonly currency: string
}

export const decodeUsageCost = (raw: unknown): TurnUsageCost | undefined => {
  const cost = asPlainRecord(raw)
  const amount = cost?.amount
  const currency = cost?.currency
  return typeof amount === "number" && Number.isFinite(amount) && amount >= 0 && typeof currency === "string" && currency !== ""
    ? { amount, currency }
    : undefined
}

export const projectTurnUsage = (
  usage: TokenUsage & Pick<UpdateMeta, "creditCost" | "acuCost">,
  previous?: LanguageModelV3Usage,
  update?: SessionUpdate,
): LanguageModelV3Usage => {
  const hasNewInput = usage.inputTokens !== undefined
  const hasNewOutput = usage.outputTokens !== undefined
  const input = hasNewInput ? usage.inputTokens : previous?.inputTokens.total
  const output = hasNewOutput ? usage.outputTokens : previous?.outputTokens.total
  const cacheRead = hasNewInput ? usage.cachedReadTokens : (usage.cachedReadTokens ?? previous?.inputTokens.cacheRead)
  const cacheWrite = hasNewInput ? usage.cachedWriteTokens : (usage.cachedWriteTokens ?? previous?.inputTokens.cacheWrite)
  const reasoning = hasNewOutput ? usage.reasoningTokens : (usage.reasoningTokens ?? previous?.outputTokens.reasoning)
  const parsedCost = decodeUsageCost(update?.cost)
  const raw = {
    ...previous?.raw,
    ...(parsedCost === undefined ? {} : { cost: parsedCost }),
    ...(usage.creditCost === undefined ? {} : { creditCost: usage.creditCost }),
    ...(usage.acuCost === undefined ? {} : { acuCost: usage.acuCost }),
  }
  return {
    inputTokens: {
      total: input,
      noCache: input === undefined || (cacheRead === undefined && cacheWrite === undefined)
        ? undefined
        : Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0)),
      cacheRead,
      cacheWrite,
    },
    outputTokens: { total: output, text: output === undefined ? undefined : Math.max(0, output - (reasoning ?? 0)), reasoning },
    ...(Object.keys(raw).length === 0 ? {} : { raw }),
  }
}

export interface UsageBoundTracker {
  observe(update: SessionUpdate, meta: UpdateMeta, turn: Turn): void
  flush(): void
  dispose(): void
}

export const createUsageBoundTracker = (
  runtime: ProviderRuntime,
  streamState: TurnStreamState,
  sideEffects: TurnSideEffects,
): UsageBoundTracker => {
  let pending: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  const flush = (): void => {
    clearTimer()
    const entry = pending
    pending = undefined
    entry?.()
  }

  const observe = (
    update: SessionUpdate,
    meta: UpdateMeta,
    turn: Turn,
  ): void => {
    if (meta.subagentParent !== undefined) {
      sideEffects.subagentEvents += 1
      return
    }
    streamState.usage = projectTurnUsage(meta, streamState.usage, update)
    if (typeof update.size !== "number" || !Number.isSafeInteger(update.size) || update.size <= 0) return
    const slot = runtime.enginePool.slotForForeign(turn.sent.foreignSessionID, accountKeyOf(turn.sent.accountId))
    if (slot === undefined) return
    const { accountId, boundAuthEpoch } = slot
    const provenance = turn.session.provenance
    clearTimer()
    pending = () => {
      void runtime.switchSupport.recordUsageBound(update, {
        sent: currentSettingsView(turn.sent),
        childSessionID: turn.childSessionID,
      }, { accountId, boundAuthEpoch, provenance })?.catch(() => {})
    }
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
