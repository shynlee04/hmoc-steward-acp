import { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { appendFileSync } from "node:fs"
import { classifyDiagnosticFault, isUnsupportedOptionalHookError, redactDiagnosticText } from "../core/conflict-diagnostics.mjs"
import { resolveCrossOsEnv, resolveHome } from "../cross-os-platform"
import { QUARANTINED_HARNESS_METADATA, REGISTERED_PROFILES } from "../harness-profile"
import { PLUGIN_ID } from "../process-ownership"
import { isPlainRecord } from "../protocol/plain-record"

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

const sanitizeAssistant = (message: AssistantHookMessage, destination: string): AssistantHookMessage => {
  const content = message.content
  if (!Array.isArray(content)) return message
  const resultDropped = new Map<string, boolean>()
  for (const part of content) {
    if (part?.type === "tool-result" && typeof part.id === "string") resultDropped.set(part.id, strippablePart(part, destination))
  }
  const kept = content.filter((part) => {
    if (part === null || typeof part !== "object" || !isToolPart(part)) return true
    if (!strippablePart(part, destination)) {
      return !(part.type === "tool-call" && part.providerExecuted === true && resultDropped.get(part.id) === true)
    }
    if (part.type === "tool-result") return false
    return resultDropped.get(part.id) === false
  })
  return kept.length === content.length ? message : { ...message, content: kept }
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
