import type { JSONObject, LanguageModelV3Usage } from "@ai-sdk/provider"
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
const MAX_USAGE_CURRENCY_CHARS = 16

export type TurnUsageCost = {
  readonly amount: number
  readonly currency: string
}

export interface TurnUsageCumulative {
  readonly inputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly outputTokens?: number
  readonly reasoningTokens?: number
}

export interface TurnUsageState {
  readonly lastObservedUsed?: number
  readonly lastObservedSize?: number
  readonly cumulative?: TurnUsageCumulative
}

// Carries per-turn occupancy bounds across `projectTurnUsage` calls (including
// `PromptResponse.usage` settlement without `update`) without polluting `raw`
// on normal single-step turns.
const turnUsageStates = new WeakMap<LanguageModelV3Usage, TurnUsageState>()

const positiveSafeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined

const nonNegativeSafeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined

const decodeCumulative = (raw: unknown): TurnUsageCumulative | undefined => {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  const inputTokens = nonNegativeSafeInt(rec.inputTokens)
  const cachedReadTokens = nonNegativeSafeInt(rec.cachedReadTokens)
  const cachedWriteTokens = nonNegativeSafeInt(rec.cachedWriteTokens)
  const outputTokens = nonNegativeSafeInt(rec.outputTokens)
  const reasoningTokens = nonNegativeSafeInt(rec.reasoningTokens)
  if (
    inputTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    outputTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined
  }
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

const cumulativeToJson = (cumulative: TurnUsageCumulative): JSONObject | undefined => {
  const out: Record<string, number> = {
    ...(cumulative.inputTokens === undefined ? {} : { inputTokens: cumulative.inputTokens }),
    ...(cumulative.cachedReadTokens === undefined ? {} : { cachedReadTokens: cumulative.cachedReadTokens }),
    ...(cumulative.cachedWriteTokens === undefined ? {} : { cachedWriteTokens: cumulative.cachedWriteTokens }),
    ...(cumulative.outputTokens === undefined ? {} : { outputTokens: cumulative.outputTokens }),
    ...(cumulative.reasoningTokens === undefined ? {} : { reasoningTokens: cumulative.reasoningTokens }),
  }
  return Object.keys(out).length === 0 ? undefined : out
}

const priorUsageState = (previous: LanguageModelV3Usage | undefined): TurnUsageState | undefined => {
  if (previous === undefined) return undefined
  const tracked = turnUsageStates.get(previous)
  if (tracked !== undefined) return tracked
  const rawRec = asPlainRecord(previous.raw)
  const cumulative = decodeCumulative(rawRec?.cumulativeUsage)
  return cumulative === undefined ? undefined : { cumulative }
}

const omitCumulativeRaw = (raw: JSONObject | undefined): JSONObject => {
  if (raw === undefined) return {}
  const { cumulativeUsage: _dropped, ...rest } = raw
  return rest
}

export const decodeUsageCost = (raw: unknown): TurnUsageCost | undefined => {
  const cost = asPlainRecord(raw)
  const amount = cost?.amount
  const rawCurrency = cost?.currency
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || typeof rawCurrency !== "string") {
    return undefined
  }
  const currency = rawCurrency.replace(/\p{Cc}+/gu, "").trim().slice(0, MAX_USAGE_CURRENCY_CHARS)
  return currency !== "" ? { amount, currency } : undefined
}

export const knownModelContextLimit = (
  runtime: ProviderRuntime,
  turn: Turn,
  previous?: LanguageModelV3Usage,
  updateSize?: unknown,
): number | undefined => {
  if (positiveSafeInt(updateSize) !== undefined) return undefined
  if (priorUsageState(previous)?.lastObservedSize !== undefined) return undefined
  const catalog = runtime.sessionCatalogs.getFor(turn.sent.accountId, turn.sent.foreignSessionID)
  const model = catalog?.model?.currentValue ?? currentSettingsView(turn.sent).creationApplied?.model
  return model === undefined
    ? undefined
    : positiveSafeInt(runtime.publishedContextLimits.getFor(turn.sent.accountId, model))
}

export const projectTurnUsage = (
  usage: TokenUsage & Pick<UpdateMeta, "creditCost" | "acuCost">,
  previous?: LanguageModelV3Usage,
  update?: SessionUpdate,
  state?: TurnUsageState,
): LanguageModelV3Usage => {
  const prevState = priorUsageState(previous)
  const lastObservedUsed =
    nonNegativeSafeInt(update?.used) ??
    nonNegativeSafeInt(state?.lastObservedUsed) ??
    prevState?.lastObservedUsed
  const lastObservedSize =
    positiveSafeInt(update?.size) ??
    positiveSafeInt(state?.lastObservedSize) ??
    prevState?.lastObservedSize

  const hasNewInputSignals =
    usage.inputTokens !== undefined ||
    usage.cachedReadTokens !== undefined ||
    usage.cachedWriteTokens !== undefined
  const hasNewOutput = usage.outputTokens !== undefined

  const hasPrevState = prevState !== undefined
  const rawInput = hasNewInputSignals
    ? usage.inputTokens
    : (hasPrevState ? prevState.cumulative?.inputTokens : previous?.inputTokens.total)
  const rawCacheRead = hasNewInputSignals
    ? usage.cachedReadTokens
    : (hasPrevState ? prevState.cumulative?.cachedReadTokens : previous?.inputTokens.cacheRead)
  const rawCacheWrite = hasNewInputSignals
    ? usage.cachedWriteTokens
    : (hasPrevState ? prevState.cumulative?.cachedWriteTokens : previous?.inputTokens.cacheWrite)

  const output = hasNewOutput ? usage.outputTokens : (hasPrevState ? prevState.cumulative?.outputTokens : previous?.outputTokens.total)
  const reasoning = hasNewOutput
    ? usage.reasoningTokens
    : (usage.reasoningTokens ?? (hasPrevState ? prevState.cumulative?.reasoningTokens : previous?.outputTokens.reasoning))

  const cumulative: TurnUsageCumulative = {
    ...(rawInput === undefined ? {} : { inputTokens: rawInput }),
    ...(rawCacheRead === undefined ? {} : { cachedReadTokens: rawCacheRead }),
    ...(rawCacheWrite === undefined ? {} : { cachedWriteTokens: rawCacheWrite }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  }

  let inputTokens: LanguageModelV3Usage["inputTokens"]
  let retainCumulativeRaw = false

  if (rawInput === undefined && rawCacheRead === undefined && rawCacheWrite === undefined) {
    inputTokens =
      lastObservedUsed === undefined
        ? {
            total: undefined,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          }
        : {
            total: lastObservedUsed,
            noCache: lastObservedUsed,
            cacheRead: undefined,
            cacheWrite: undefined,
          }
  } else {
    const cacheSum = (rawCacheRead ?? 0) + (rawCacheWrite ?? 0)
    // Anthropic-style peers report `input_tokens` excluding cache reads/writes;
    // when cache tokens alone exceed `input_tokens`, treat them as additive.
    const isExclusiveCache = rawInput !== undefined && cacheSum > rawInput
    const rawPromptTotal = rawInput === undefined
      ? cacheSum
      : isExclusiveCache
        ? rawInput + cacheSum
        : rawInput
    const exceedsUsed =
      lastObservedUsed !== undefined &&
      (rawPromptTotal > lastObservedUsed || (rawInput ?? 0) > lastObservedUsed || cacheSum > lastObservedUsed)
    const exceedsSizeWithoutUsed =
      lastObservedUsed === undefined &&
      lastObservedSize !== undefined &&
      (rawPromptTotal > lastObservedSize || (rawInput ?? 0) > lastObservedSize || cacheSum > lastObservedSize)

    if (exceedsUsed) {
      // OpenCode `session/compaction.ts` sums `noCache + cacheRead + cacheWrite`;
      // partition `effective` so the exact sum invariant holds while keeping full
      // cumulative billing totals under `raw.cumulativeUsage`.
      const effective = lastObservedUsed
      const cacheWrite = rawCacheWrite === undefined ? undefined : Math.min(rawCacheWrite, effective)
      const cacheRead = rawCacheRead === undefined ? undefined : Math.min(rawCacheRead, Math.max(0, effective - (cacheWrite ?? 0)))
      const noCache = Math.max(0, effective - (cacheRead ?? 0) - (cacheWrite ?? 0))
      inputTokens = { total: effective, noCache, cacheRead, cacheWrite }
      retainCumulativeRaw = true
    } else if (exceedsSizeWithoutUsed) {
      // Ungrounded multi-step sum exceeding the context window without `used`:
      // omit prompt occupancy so OpenCode falls back to local estimation instead
      // of clamping to 100% and tripping an auto-compaction loop.
      inputTokens = { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }
      retainCumulativeRaw = true
    } else if (isExclusiveCache) {
      inputTokens = {
        total: rawInput + cacheSum,
        noCache: rawInput,
        cacheRead: rawCacheRead,
        cacheWrite: rawCacheWrite,
      }
    } else if (rawInput === undefined) {
      inputTokens = {
        total: cacheSum,
        noCache: 0,
        cacheRead: rawCacheRead,
        cacheWrite: rawCacheWrite,
      }
    } else {
      inputTokens = {
        total: rawInput,
        noCache: rawCacheRead === undefined && rawCacheWrite === undefined
          ? undefined
          : Math.max(0, rawInput - cacheSum),
        cacheRead: rawCacheRead,
        cacheWrite: rawCacheWrite,
      }
    }
  }

  const parsedCost = decodeUsageCost(update?.cost)
  const cumulativeJson = retainCumulativeRaw ? cumulativeToJson(cumulative) : undefined
  const raw: JSONObject = {
    ...omitCumulativeRaw(previous?.raw),
    ...(parsedCost === undefined ? {} : { cost: parsedCost }),
    ...(usage.creditCost === undefined ? {} : { creditCost: usage.creditCost }),
    ...(usage.acuCost === undefined ? {} : { acuCost: usage.acuCost }),
    ...(cumulativeJson === undefined ? {} : { cumulativeUsage: cumulativeJson }),
  }

  const projected: LanguageModelV3Usage = {
    inputTokens,
    outputTokens: { total: output, text: output === undefined ? undefined : Math.max(0, output - (reasoning ?? 0)), reasoning },
    ...(Object.keys(raw).length === 0 ? {} : { raw }),
  }
  turnUsageStates.set(projected, {
    ...(lastObservedUsed === undefined ? {} : { lastObservedUsed }),
    ...(lastObservedSize === undefined ? {} : { lastObservedSize }),
    ...(Object.keys(cumulative).length === 0 ? {} : { cumulative }),
  })
  return projected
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
    const knownSize = knownModelContextLimit(runtime, turn, streamState.usage, update.size)
    streamState.usage = projectTurnUsage(
      meta,
      streamState.usage,
      update,
      knownSize === undefined ? undefined : { lastObservedSize: knownSize },
    )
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
