import { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { appendFileSync } from "node:fs"
import {
  classifyDiagnosticFault,
  isUnsupportedOptionalHookError,
  redactDiagnosticText,
  redactDiagnosticValue,
  type DiagnosticRedactionOptions,
} from "../core/conflict-diagnostics.mjs"
import { resolveCrossOsEnv, resolveHome } from "../cross-os-platform"
import { HARNESS_DIAGNOSTIC_LABELS } from "../harness-descriptors.mjs"
import { QUARANTINED_HARNESS_METADATA, REGISTERED_PROFILES } from "../harness-profile"
import { sanitizeUrlsInText } from "../opencode/native-observation-format"
import { PLUGIN_ID } from "../process-ownership"
import { asPlainRecord, isPlainRecord } from "../protocol/plain-record"
import { standardDialect, type ForeignToolFacts, type WireDialect } from "../wire-dialect-core"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
type HookMessage = SessionContext["messages"][number]
type HookPart = HookMessage["content"][number]

// REQ-HARN-33: the carrier set spans the canonical namespace and every
// historical Provider alias. Persisted rows written before the cutover carry
// the legacy key, so filtering on the canonical set alone would let those
// observation pairs replay into a foreign provider. Both spellings name the
// same execution owner. Quarantined profiles stay in this read-compatibility
// set through active metadata; the hook does not register them in runtime.
const CARRIER_PROVIDERS: ReadonlySet<string> = new Set(
  [...REGISTERED_PROFILES, ...QUARANTINED_HARNESS_METADATA].flatMap((profile) => [
    profile.provider,
    ...(profile.historicalProviders ?? []),
  ]),
)

const CARRIER_DIALECT_BY_PROVIDER: ReadonlyMap<string, WireDialect> = new Map(
  REGISTERED_PROFILES.flatMap((profile) => [
    [profile.provider, profile.dialect] as const,
    ...(profile.historicalProviders ?? []).map((provider) => [provider, profile.dialect] as const),
  ]),
)

const REPLAY_SUMMARY_DIALECTS: readonly WireDialect[] = [
  standardDialect,
  ...REGISTERED_PROFILES.map((profile) => profile.dialect),
]

type ToolPart = Extract<HookPart, { readonly type: "tool-call" | "tool-result" }>

const isToolPart = (part: HookPart): part is ToolPart => part.type === "tool-call" || part.type === "tool-result"

// Host replay re-keys a part's providerMetadata under the destination route
// (packages/core session/runner/to-llm-message.ts), so a surviving key names
// the replay's own provider: a carrier key means same-carrier replay, a
// foreign key a same-foreign replay. Carrier observation pairs replayed to a
// different provider lose provenance entirely and arrive unmarked.
const strippablePart = (part: ToolPart, destination: string): boolean => {
  if (part.providerExecuted !== true) return false
  const metadata = part.providerMetadata
  const keys = metadata === null || typeof metadata !== "object" ? [] : Object.keys(metadata)
  const carriers = keys.filter((key) => CARRIER_PROVIDERS.has(key))
  if (carriers.length > 0) return !carriers.includes(destination)
  if (keys.length > 0) return false
  return !CARRIER_PROVIDERS.has(destination)
}

// Pairs drop as one unit on the result's verdict: a stripped result takes its
// paired executed call (an assistant call whose executed result vanished reads
// as a local call waiting on a `tool` message that never arrives), and a
// strippable call whose marked result survived stays with it.
type AssistantHookMessage = Extract<HookMessage, { readonly role: "assistant" }>

const MAX_PRIOR_TOOL_SUMMARY_CHARS = 2_000
const MAX_TOOL_TARGET_CHARS = 120
const MAX_TOOL_OUTCOME_CHARS = 160

const currentRedactOptions = (): DiagnosticRedactionOptions => {
  const osEnv = resolveCrossOsEnv()
  return { homeDir: resolveHome(osEnv), env: osEnv.env, platform: osEnv.platform }
}

const collapseInline = (raw: string, maxChars: number, redactOpts: DiagnosticRedactionOptions): string => {
  const scrubbed = redactDiagnosticText(sanitizeUrlsInText(raw), redactOpts)
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (scrubbed.length <= maxChars) return scrubbed
  if (maxChars <= 1) return scrubbed.slice(0, Math.max(0, maxChars))
  return `${scrubbed.slice(0, maxChars - 1)}…`
}

const dialectForPart = (part: ToolPart): WireDialect | undefined => {
  const metadata = part.providerMetadata
  if (metadata === null || typeof metadata !== "object") return undefined
  for (const key of Object.keys(metadata)) {
    const dialect = CARRIER_DIALECT_BY_PROVIDER.get(key)
    if (dialect !== undefined) return dialect
  }
  return undefined
}

const targetFromFacts = (facts: ForeignToolFacts | undefined): string | undefined =>
  facts === undefined
    ? undefined
    : (facts.path ??
      facts.command ??
      facts.pattern ??
      facts.query ??
      facts.url ??
      facts.observationTarget ??
      facts.options?.description ??
      facts.options?.id)

const summarizeToolInput = (
  name: string,
  input: unknown,
  dialect: WireDialect | undefined,
  redactOpts: DiagnosticRedactionOptions,
): string | undefined => {
  if (typeof input === "string") {
    const clean = collapseInline(input, MAX_TOOL_TARGET_CHARS, redactOpts)
    return clean === "" ? undefined : clean
  }
  const rec = asPlainRecord(input)
  if (rec === undefined) return undefined
  const dialects = dialect === undefined ? REPLAY_SUMMARY_DIALECTS : [dialect, standardDialect]
  for (const candidate of dialects) {
    const target = targetFromFacts(candidate.toolFacts?.({ name, rawInput: rec }))
    if (target !== undefined && target.trim() !== "") {
      return collapseInline(target, MAX_TOOL_TARGET_CHARS, redactOpts)
    }
  }
  const fallbackTarget = rec["target"]
  if (typeof fallbackTarget === "string" && fallbackTarget.trim() !== "") {
    return collapseInline(fallbackTarget, MAX_TOOL_TARGET_CHARS, redactOpts)
  }
  try {
    const json = JSON.stringify(redactDiagnosticValue(rec, redactOpts))
    if (typeof json === "string" && json !== "{}") return collapseInline(json, MAX_TOOL_TARGET_CHARS, redactOpts)
  } catch {}
  return undefined
}

const summarizeToolResult = (rawResult: unknown, redactOpts: DiagnosticRedactionOptions): string | undefined => {
  if (typeof rawResult === "string") {
    const clean = collapseInline(rawResult, MAX_TOOL_OUTCOME_CHARS, redactOpts)
    return clean === "" ? undefined : clean
  }
  const rec = asPlainRecord(rawResult)
  if (rec === undefined) return undefined
  const type = rec["type"]
  const value = rec["value"]
  if (type === "execution-denied") {
    const reason = typeof rec["reason"] === "string"
      ? collapseInline(rec["reason"], MAX_TOOL_OUTCOME_CHARS, redactOpts)
      : "denied"
    return `denied: ${reason}`
  }
  if (type === "error" || type === "error-text" || type === "error-json") {
    const detail = typeof value === "string"
      ? value
      : typeof rec["message"] === "string"
        ? rec["message"]
        : (() => {
            try {
              return JSON.stringify(redactDiagnosticValue(value ?? rec, redactOpts))
            } catch {
              return "error"
            }
          })()
    const clean = collapseInline(detail ?? "error", MAX_TOOL_OUTCOME_CHARS, redactOpts)
    return clean === "" ? "error" : `error: ${clean}`
  }
  if (type === "text" && typeof value === "string") {
    const clean = collapseInline(value, MAX_TOOL_OUTCOME_CHARS, redactOpts)
    return clean === "" ? undefined : clean
  }
  if (type === "content" && Array.isArray(value)) {
    const texts: string[] = []
    for (const item of value) {
      const entry = asPlainRecord(item)
      if (entry?.["type"] === "text" && typeof entry["text"] === "string" && entry["text"].trim() !== "") {
        texts.push(entry["text"])
      }
    }
    if (texts.length > 0) return collapseInline(texts.join(" "), MAX_TOOL_OUTCOME_CHARS, redactOpts)
  }
  if (type === "json" && value !== undefined) {
    try {
      const json = JSON.stringify(redactDiagnosticValue(value, redactOpts))
      if (typeof json === "string") return collapseInline(json, MAX_TOOL_OUTCOME_CHARS, redactOpts)
    } catch {}
  }
  return undefined
}

const summarizeStrippedTools = (stripped: readonly ToolPart[]): string | undefined => {
  if (stripped.length === 0) return undefined
  const redactOpts = currentRedactOptions()
  type Entry = {
    readonly id?: string
    name: string
    target?: string
    outcome?: string
  }
  const entries: Entry[] = []
  const byId = new Map<string, Entry>()
  for (const part of stripped) {
    const id = typeof part.id === "string" && part.id !== "" ? part.id : undefined
    const name = typeof part.name === "string" && part.name !== "" ? collapseInline(part.name, 48, redactOpts) : "tool"
    let entry = id === undefined ? undefined : byId.get(id)
    if (entry === undefined) {
      entry = { ...(id === undefined ? {} : { id }), name }
      entries.push(entry)
      if (id !== undefined) byId.set(id, entry)
    } else if (entry.name === "tool" && name !== "tool") {
      entry.name = name
    }
    if (part.type === "tool-call") {
      const target = summarizeToolInput(entry.name, Reflect.get(part, "input"), dialectForPart(part), redactOpts)
      if (target !== undefined) entry.target = target
    } else {
      const outcome = summarizeToolResult(Reflect.get(part, "result"), redactOpts)
      if (outcome !== undefined) entry.outcome = outcome
    }
  }
  if (entries.length === 0) return undefined
  const formatted = entries.map((entry) => {
    const head = entry.target === undefined ? entry.name : `${entry.name}(${entry.target})`
    return entry.outcome === undefined ? head : `${head} -> ${entry.outcome}`
  })
  const prefix = "[Prior tool activity: "
  const suffix = "]"
  const maxBody = MAX_PRIOR_TOOL_SUMMARY_CHARS - prefix.length - suffix.length
  const parts: string[] = []
  let used = 0
  for (let i = 0; i < formatted.length; i += 1) {
    const item = formatted[i]!
    const sep = parts.length === 0 ? "" : "; "
    const remainingAfter = formatted.length - i - 1
    const overflowReserve = remainingAfter > 0 ? `; … (+${remainingAfter} more)`.length : 0
    if (used + sep.length + item.length + overflowReserve <= maxBody) {
      parts.push(item)
      used += sep.length + item.length
      continue
    }
    if (parts.length === 0) {
      const ellipsisTail = remainingAfter > 0 ? `; … (+${remainingAfter} more)` : ""
      const allowed = Math.max(0, maxBody - ellipsisTail.length)
      parts.push(collapseInline(item, allowed, redactOpts))
      if (remainingAfter > 0) parts.push(`… (+${remainingAfter} more)`)
    } else {
      parts.push(`… (+${formatted.length - i} more)`)
    }
    break
  }
  const summary = `${prefix}${parts.join("; ")}${suffix}`
  return summary.length <= MAX_PRIOR_TOOL_SUMMARY_CHARS
    ? summary
    : `${summary.slice(0, MAX_PRIOR_TOOL_SUMMARY_CHARS - 2)}…]`
}

const sanitizeAssistant = (message: AssistantHookMessage, destination: string): AssistantHookMessage => {
  const content = message.content
  if (!Array.isArray(content)) return message
  const resultDropped = new Map<string, boolean>()
  for (const part of content) {
    if (part?.type === "tool-result" && typeof part.id === "string") resultDropped.set(part.id, strippablePart(part, destination))
  }
  const kept: AssistantHookMessage["content"][number][] = []
  const stripped: ToolPart[] = []
  for (const part of content) {
    if (part === null || typeof part !== "object" || !isToolPart(part)) {
      kept.push(part)
      continue
    }
    const keep = !strippablePart(part, destination)
      ? !(part.type === "tool-call" && part.providerExecuted === true && resultDropped.get(part.id) === true)
      : part.type !== "tool-result" && resultDropped.get(part.id) === false
    if (keep) kept.push(part)
    else stripped.push(part)
  }
  if (stripped.length === 0) return message
  const summary = summarizeStrippedTools(stripped)
  if (summary !== undefined) {
    kept.push({ type: "text", text: summary })
  }
  return { ...message, content: kept }
}

// Provider-executed observation pairs persisted by a Harness turn are replayed
// into every later request. When the destination is not the producing carrier
// the foreign adapter can reject the assistant `tool-result` content outright,
// poisoning the whole session (2026-10-27 audit). Scrub only what the host
// provably cannot route back to a carrier; marked foreign-hosted parts and
// every other part kind pass through untouched. Idempotent by construction.
export const sanitizeContextReplay = (event: Pick<SessionContext, "model" | "messages">): void => {
  const destination = event.model?.providerID
  if (typeof destination !== "string" || !Array.isArray(event.messages)) return
  let changed = false
  const messages: typeof event.messages = []
  for (const message of event.messages) {
    if (message === null || typeof message !== "object" || message.role !== "assistant") {
      messages.push(message)
      continue
    }
    const next = sanitizeAssistant(message, destination)
    if (next !== message) {
      changed = true
      if (Array.isArray(next.content) && next.content.length === 0) continue
    }
    messages.push(next)
  }
  if (changed) event.messages = messages
}

// Cross-provider model-switch compaction hygiene: when a session previously
// bound to an ACP harness compacts on a native model (`openai/*`), scrub
// foreign carrier observation parts and keep any existing barrier metadata valid
// without invoking foreign ACP compaction.
export const sanitizeCompactionReplay = (
  event: Pick<SessionContext, "model" | "messages"> & {
    result?: { readonly summary?: string; metadata?: Record<string, unknown> }
  },
): void => {
  sanitizeContextReplay(event)
  const destination = event.model?.providerID
  const metadata = event.result?.metadata
  if (typeof destination !== "string" || CARRIER_PROVIDERS.has(destination) || metadata === undefined || metadata === null) {
    return
  }
  const pending = metadata["pendingInputs"]
  if (pending === undefined) return
  if (!Array.isArray(pending)) {
    const { pendingInputs: _dropped, ...rest } = metadata
    event.result!.metadata = rest
    return
  }
  const valid = pending.filter(
    (entry): entry is { readonly id: string; readonly text: string } =>
      isPlainRecord(entry) &&
      typeof entry.id === "string" &&
      entry.id.length > 0 &&
      typeof entry.text === "string",
  )
  if (valid.length !== pending.length) {
    if (valid.length === 0) {
      const { pendingInputs: _dropped, ...rest } = metadata
      event.result!.metadata = rest
    } else {
      event.result!.metadata = { ...metadata, pendingInputs: valid }
    }
  }
}

export interface OptionalReplayHookWarning {
  readonly hook: "session.generate"
  readonly severity: "recoverable"
  readonly summary: string
  readonly nextStep: string
  readonly message: string
}

export interface RegisterContextReplayOptions {
  readonly onOptionalHookUnavailable?: (warning: OptionalReplayHookWarning) => void
}

const journalOptionalHookWarning = (warning: OptionalReplayHookWarning): void => {
  const logPath = process.env.ND_BRIDGE_LOG
  if (logPath === undefined) return
  try {
    appendFileSync(logPath, `${JSON.stringify({ event: "optional-hook-absent", ...warning })}\n`)
  } catch {}
}

// Every assembled request gets the same replay sanitization: primary turns,
// title-independent generation (degrading cleanly when an older host omits it),
// and compaction recovery.
export const registerContextReplay = async (
  ctx: PluginContext,
  options?: RegisterContextReplayOptions,
): Promise<{ dispose(): Promise<void> }[]> => {
  const sanitize = (event: SessionContext): void => {
    try {
      sanitizeContextReplay(event)
    } catch {}
  }
  const sanitizeCompaction = (event: SessionContext): void => {
    try {
      sanitizeCompactionReplay(event)
    } catch {}
  }
  const registrations: { dispose(): Promise<void> }[] = []
  try {
    registrations.push(await ctx.session.hook("context", sanitize))
    registrations.push(await ctx.session.hook("compaction", sanitizeCompaction))
    try {
      registrations.push(await ctx.session.hook("generate", sanitize))
    } catch (error) {
      if (!isUnsupportedOptionalHookError(error)) throw error
      const osEnv = resolveCrossOsEnv()
      const redactOpts = { homeDir: resolveHome(osEnv), env: osEnv.env, platform: osEnv.platform }
      const detail = redactDiagnosticText(error instanceof Error ? error.message : String(error), redactOpts).slice(0, 240)
      const verdict = classifyDiagnosticFault({
        kind: "optional-hook-absent",
        detail: `session.hook("generate"): ${detail}`,
        harnessLabels: HARNESS_DIAGNOSTIC_LABELS,
        ...redactOpts,
      })
      const warning: OptionalReplayHookWarning = {
        hook: "session.generate",
        severity: verdict.severity,
        summary: verdict.summary,
        nextStep: verdict.nextStep,
        message: detail,
      }
      console.warn(`[${PLUGIN_ID}] optional session.hook("generate") unavailable — continuing without generate hook (${verdict.summary})`)
      if (options?.onOptionalHookUnavailable !== undefined) options.onOptionalHookUnavailable(warning)
      else journalOptionalHookWarning(warning)
    }
    return registrations
  } catch (error) {
    for (const registration of registrations.splice(0).reverse()) {
      try {
        await registration.dispose()
      } catch {}
    }
    throw error
  }
}
