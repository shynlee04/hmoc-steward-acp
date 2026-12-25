import { decodeConfigOptionsResponse } from "./acp-session-catalog"
import {
  asRecord, asString, type AcpEvents, type AcpToolOwnerInput, type AcpToolOwnerResolution,
  type AvailableCommand, type ConfigOption, type ElicitationRequestParams, type PermissionOption,
  type PermissionRequestParams, type SessionUpdate, type ToolCallFact,
} from "./acp-types"
import { acpJsonRecord, extractCallbackError, isReservedAcpProperty, parseReadTextFileParams, parseWriteTextFileParams } from "./acp-frames"
import type { UpdateMeta, WireDialect } from "./wire-dialect-core"

export type ToolCallFactStore = Map<string, Map<string, Map<string, ToolCallFact>>>

export interface AcpInboundRequestContext {
  readonly autoApprove: boolean
  readonly dialect: WireDialect
  readonly events?: AcpEvents
  readonly fsCapabilities: { readonly readTextFile: boolean; readonly writeTextFile: boolean }
  readonly toolCallFacts: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, ToolCallFact>>>
  readonly respond: (id: number | string, result: unknown) => void
  readonly respondError: (id: number | string, code: number, message: string, data?: unknown) => void
}

const TYPED_SESSION_UPDATE_KEYS: ReadonlySet<string> = new Set([
  "sessionUpdate", "content", "availableCommands", "toolCallId", "title", "status", "kind",
  "rawInput", "rawOutput", "locations", "entries", "currentModeId", "configOptions",
  "compactionId", "summary", "error",
])

const nonBlankField = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined

const resolveFactOwner = (
  events: AcpEvents | undefined,
  input: AcpToolOwnerInput,
): AcpToolOwnerResolution => {
  if (events?.resolveToolOwner !== undefined) return events.resolveToolOwner(input)
  const sub = nonBlankField(input.subagentParent)
  return { kind: "owner", ownerKey: JSON.stringify([input.sessionId, sub ?? null]) }
}

const deleteOwnerPartition = (store: ToolCallFactStore, sessionId: string, ownerKey: string): void => {
  const byOwner = store.get(sessionId)
  if (byOwner === undefined) return
  byOwner.delete(ownerKey)
  if (byOwner.size === 0) store.delete(sessionId)
}

export const observeToolCallFact = (
  store: ToolCallFactStore,
  sessionId: string,
  update: SessionUpdate,
  updateMeta: UpdateMeta,
  events: AcpEvents | undefined,
): void => {
  if (update.toolCallId === undefined) return
  const resolved = resolveFactOwner(events, {
    sessionId,
    toolCallId: update.toolCallId,
    ...(updateMeta.subagentParent === undefined ? {} : { subagentParent: updateMeta.subagentParent }),
    ...(updateMeta.subagentSessionId === undefined ? {} : { subagentSessionId: updateMeta.subagentSessionId }),
    meta: Reflect.get(update, "_meta"),
  })
  if (resolved.kind !== "owner") return
  const status = update.status
  if (status === "completed" || status === "failed" || status === "cancelled") {
    const facts = store.get(sessionId)?.get(resolved.ownerKey)
    if (facts === undefined) return
    facts.delete(update.toolCallId)
    if (facts.size === 0) deleteOwnerPartition(store, sessionId, resolved.ownerKey)
    return
  }
  let byOwner = store.get(sessionId)
  if (byOwner === undefined) store.set(sessionId, byOwner = new Map())
  let facts = byOwner.get(resolved.ownerKey)
  if (facts === undefined) byOwner.set(resolved.ownerKey, facts = new Map())
  const prior = facts.get(update.toolCallId)
  if (prior === undefined && facts.size >= 512) {
    const oldestKey = facts.keys().next().value
    if (oldestKey !== undefined) facts.delete(oldestKey)
  }
  const rawContent: unknown = Reflect.get(update, "content")
  const nextTitle = nonBlankField(update.title)
  const nextKind = nonBlankField(update.kind)
  const nextRawInput = update.rawInput !== undefined && update.rawInput !== null ? update.rawInput : undefined
  const nextLocations = update.locations !== undefined && update.locations !== null ? update.locations : undefined
  facts.set(update.toolCallId, {
    ...(prior ?? {}),
    ...(nextTitle === undefined ? {} : { title: nextTitle }),
    ...(nextKind === undefined ? {} : { kind: nextKind }),
    ...(nextRawInput === undefined ? {} : { rawInput: nextRawInput }),
    ...(nextLocations === undefined ? {} : { locations: nextLocations }),
    ...(Array.isArray(rawContent) || rawContent === null ? { content: rawContent } : {}),
  })
}

export const clearRootToolCallFacts = (store: ToolCallFactStore, sessionId: string, events: AcpEvents | undefined): void => {
  const resolved = resolveFactOwner(events, { sessionId })
  if (resolved.kind === "owner") deleteOwnerPartition(store, sessionId, resolved.ownerKey)
}

export const clearCompletedSubagentFacts = (
  store: ToolCallFactStore,
  sessionId: string,
  updateMeta: UpdateMeta,
  events: AcpEvents | undefined,
): void => {
  const agentId = updateMeta.subagentCompleted?.agentId ?? updateMeta.subagentId
  const subagentSessionId = updateMeta.subagentSessionId
  let ownedCrossSession = false
  if (agentId !== undefined || (subagentSessionId !== undefined && subagentSessionId !== sessionId)) {
    const resolved = resolveFactOwner(events, {
      sessionId,
      ...(agentId === undefined ? {} : { subagentParent: agentId }),
      ...(subagentSessionId === undefined ? {} : { subagentSessionId }),
    })
    if (resolved.kind === "owner") {
      deleteOwnerPartition(store, sessionId, resolved.ownerKey)
      ownedCrossSession = events?.resolveToolOwner !== undefined && subagentSessionId !== undefined && subagentSessionId !== sessionId
    }
  }
  if (ownedCrossSession && subagentSessionId !== undefined) store.delete(subagentSessionId)
}

const decodeLocations = (
  raw: unknown,
): ReadonlyArray<{ readonly path?: string; readonly line?: number }> | undefined => {
  if (!Array.isArray(raw)) return undefined
  return raw.flatMap((entry) => {
    const rec = asRecord(entry)
    if (rec === undefined) return []
    const path = asString(rec.path)
    const line = typeof rec.line === "number" && Number.isFinite(rec.line) ? rec.line : undefined
    return [{ ...(path === undefined ? {} : { path }), ...(line === undefined ? {} : { line }) }]
  })
}

const decodeAvailableCommands = (raw: unknown): ReadonlyArray<AvailableCommand> | undefined => {
  if (!Array.isArray(raw)) return undefined
  return raw.flatMap((entry): AvailableCommand[] => {
    const rec = asRecord(entry)
    const name = asString(rec?.name)
    if (rec === undefined || name === undefined) return []
    const description = asString(rec.description)
    const inputRec = asRecord(rec.input)
    const hint = asString(inputRec?.hint)
    const input = inputRec === undefined ? undefined : (hint === undefined ? {} : { hint })
    return [{
      name,
      ...(description === undefined ? {} : { description }),
      ...(input === undefined ? {} : { input }),
    }]
  })
}

const decodePlanEntries = (
  raw: unknown,
): ReadonlyArray<{ readonly content?: string; readonly priority?: string; readonly status?: string }> | undefined => {
  if (!Array.isArray(raw)) return undefined
  return raw.flatMap((entry) => {
    const rec = asRecord(entry)
    if (rec === undefined) return []
    const content = asString(rec.content)
    const priority = asString(rec.priority)
    const status = asString(rec.status)
    return [{
      ...(content === undefined ? {} : { content }),
      ...(priority === undefined ? {} : { priority }),
      ...(status === undefined ? {} : { status }),
    }]
  })
}

export const decodeSessionUpdate = (raw: unknown): SessionUpdate | undefined => {
  const rec = asRecord(raw)
  const sessionUpdate = asString(rec?.sessionUpdate)
  if (rec === undefined || sessionUpdate === undefined) return undefined
  const contentRec = asRecord(rec.content)
  const content = contentRec === undefined
    ? undefined
    : {
        ...(asString(contentRec.type) === undefined ? {} : { type: asString(contentRec.type) }),
        ...(asString(contentRec.text) === undefined ? {} : { text: asString(contentRec.text) }),
        ...(asString(contentRec.name) === undefined ? {} : { name: asString(contentRec.name) }),
        ...(asString(contentRec.uri) === undefined ? {} : { uri: asString(contentRec.uri) }),
        ...(asString(contentRec.mimeType) === undefined ? {} : { mimeType: asString(contentRec.mimeType) }),
      }
  const availableCommands = decodeAvailableCommands(rec.availableCommands)
  const locations = decodeLocations(rec.locations)
  const entries = decodePlanEntries(rec.entries)
  let configOptions: ReadonlyArray<ConfigOption> | undefined
  // `config_option_update` is the same complete carrier contract as
  // `session/new` — a malformed list is dropped at the boundary, never
  // delivered as a schema-invalid option downstream.
  if (sessionUpdate === "config_option_update" && rec.configOptions !== undefined) {
    const decoded = decodeConfigOptionsResponse({ configOptions: rec.configOptions })
    if (decoded.kind === "options") configOptions = decoded.configOptions
  }
  const toolCallId = asString(rec.toolCallId)
  const title = asString(rec.title)
  const status = asString(rec.status)
  const kind = asString(rec.kind)
  const currentModeId = asString(rec.currentModeId)
  const compactionId = asString(rec.compactionId)
  const summary = asString(rec.summary)
  const update: SessionUpdate = {
    sessionUpdate,
    ...(content === undefined ? {} : { content }),
    ...(availableCommands === undefined ? {} : { availableCommands }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(title === undefined ? {} : { title }),
    ...(status === undefined ? {} : { status }),
    ...(kind === undefined ? {} : { kind }),
    ...(rec.rawInput === undefined ? {} : { rawInput: rec.rawInput }),
    ...(rec.rawOutput === undefined ? {} : { rawOutput: rec.rawOutput }),
    ...(locations === undefined ? {} : { locations }),
    ...(entries === undefined ? {} : { entries }),
    ...(currentModeId === undefined ? {} : { currentModeId }),
    ...(configOptions === undefined ? {} : { configOptions }),
    ...(compactionId === undefined ? {} : { compactionId }),
    ...(summary === undefined ? {} : { summary }),
    ...(rec.error === null || typeof rec.error === "string" ? { error: rec.error } : {}),
  }
  for (const [key, value] of Object.entries(rec)) {
    if (isReservedAcpProperty(key)) continue
    if (!TYPED_SESSION_UPDATE_KEYS.has(key) || (key === "content" && (Array.isArray(value) || value === null))) {
      Reflect.set(update, key, value)
    }
  }
  return update
}

const decodePermissionOption = (item: unknown, dialect: WireDialect): PermissionOption | undefined => {
  const opt = asRecord(item)
  if (opt === undefined) return undefined
  const optionId = nonBlankField(opt.optionId)
  const id = nonBlankField(opt.id)
  if ((optionId ?? id) === undefined) return undefined
  const name = asString(opt.name)
  const kind = asString(opt.kind)
  const securityWarning = dialect.permissionOptionMeta?.(asRecord(opt._meta) ?? {})?.securityWarning
  return {
    ...(optionId === undefined ? {} : { optionId }),
    ...(id === undefined ? {} : { id }),
    ...(name === undefined ? {} : { name }),
    ...(kind === undefined ? {} : { kind }),
    ...(opt._meta === undefined ? {} : { _meta: opt._meta }),
    ...(securityWarning === undefined ? {} : { securityWarning }),
  }
}

const decodePermissionToolCall = (raw: unknown): PermissionRequestParams["toolCall"] | undefined => {
  const tc = asRecord(raw)
  if (tc === undefined) return undefined
  const toolCallId = asString(tc.toolCallId)
  const name = asString(tc.name)
  const title = asString(tc.title)
  const kind = asString(tc.kind)
  const locations = decodeLocations(tc.locations)
  const content = tc.content === null || Array.isArray(tc.content) ? tc.content : undefined
  return {
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(name === undefined ? {} : { name }),
    ...(title === undefined ? {} : { title }),
    ...(kind === undefined ? {} : { kind }),
    ...(tc.rawInput === undefined ? {} : { rawInput: tc.rawInput }),
    ...(locations === undefined ? {} : { locations }),
    ...(content === undefined ? {} : { content }),
    ...(tc._meta === undefined ? {} : { _meta: tc._meta }),
  }
}

const wirePermissionOutcome = (produced: unknown, offered: readonly PermissionOption[]): Record<string, unknown> => {
  const record = asRecord(produced)
  if (record === undefined || record.outcome === "cancelled") return { outcome: "cancelled" }
  if (record.outcome === "selected") {
    const optionId = nonBlankField(record.optionId)
    if (optionId !== undefined && offered.some((o) => (nonBlankField(o.optionId) ?? nonBlankField(o.id)) === optionId)) {
      return { outcome: "selected", optionId }
    }
  }
  return { outcome: "cancelled" }
}

const autoPermissionOutcome = (params: PermissionRequestParams, autoApprove: boolean): unknown => {
  if (!autoApprove) return { outcome: "cancelled" }
  const options = params.options ?? []
  const deny = /\b(don'?t|do not|deny|reject|never|no|block|refuse)\b/i
  const allow = /\b(allow|yes|approve|accept|proceed|ok|confirm)\b/i
  const persistent = /\b(always|forever|every time)\b/i
  const optionIdOf = (o: PermissionOption): string | undefined => o.optionId ?? o.id
  const isPlanBypass = (o: PermissionOption): boolean => optionIdOf(o) === "plan_bypass"
  const pick =
    options.find((o) => o.kind === "allow_once" && !isPlanBypass(o)) ??
    options.find(
      (o) =>
        !isPlanBypass(o) &&
        o.kind !== "allow_always" &&
        !persistent.test(o.name ?? "") &&
        allow.test(o.name ?? "") &&
        !deny.test(o.name ?? ""),
    )
  if (!pick) return { outcome: "cancelled" }
  return { outcome: "selected", optionId: optionIdOf(pick) }
}

const handlePermissionRequest = async (
  ctx: AcpInboundRequestContext,
  id: number | string,
  params: unknown,
): Promise<void> => {
  try {
    const rawParams = asRecord(params) ?? {}
    const rawOptions = Array.isArray(rawParams.options) ? rawParams.options : undefined
    // Permission-option `_meta` is vendor space — the dialect turns it
    // into typed facts (e.g. an `allow_always` security warning) before
    // the request crosses into consumers.
    const options: PermissionOption[] | undefined = rawOptions?.flatMap((item): PermissionOption[] => {
      const decoded = decodePermissionOption(item, ctx.dialect)
      return decoded === undefined ? [] : [decoded]
    })
    if (options === undefined || options.length === 0) {
      ctx.respond(id, { outcome: { outcome: "cancelled" } })
      return
    }
    const toolCall = decodePermissionToolCall(rawParams.toolCall)
    const request: PermissionRequestParams = {
      sessionId: asString(rawParams.sessionId) ?? "",
      ...(toolCall === undefined ? {} : { toolCall }),
      options,
      requestId: id,
    }
    const permMeta = ctx.dialect.updateMeta?.({ _meta: request.toolCall?._meta })
    const resolvedOwner = resolveFactOwner(ctx.events, {
      sessionId: request.sessionId,
      ...(request.toolCall?.toolCallId === undefined ? {} : { toolCallId: request.toolCall.toolCallId }),
      ...(permMeta?.subagentParent === undefined ? {} : { subagentParent: permMeta.subagentParent }),
      ...(permMeta?.subagentSessionId === undefined ? {} : { subagentSessionId: permMeta.subagentSessionId }),
      ...(request.toolCall?._meta === undefined ? {} : { meta: request.toolCall._meta }),
    })
    if (resolvedOwner.kind === "ambiguous") {
      ctx.respond(id, { outcome: { outcome: "cancelled" } })
      return
    }
    const cached =
      resolvedOwner.kind === "owner" && request.toolCall?.toolCallId !== undefined
        ? ctx.toolCallFacts.get(request.sessionId)?.get(resolvedOwner.ownerKey)?.get(request.toolCall.toolCallId)
        : undefined
    const delivered: PermissionRequestParams =
      cached === undefined || request.toolCall === undefined
        ? request
        : {
            ...request,
            toolCall: {
              ...cached,
              ...request.toolCall,
              ...(nonBlankField(request.toolCall.title) !== undefined ? {} : cached.title === undefined ? {} : { title: cached.title }),
              ...(nonBlankField(request.toolCall.kind) !== undefined ? {} : cached.kind === undefined ? {} : { kind: cached.kind }),
              ...(request.toolCall.rawInput !== undefined && request.toolCall.rawInput !== null ? {} : cached.rawInput === undefined ? {} : { rawInput: cached.rawInput }),
              ...(request.toolCall.locations !== undefined && request.toolCall.locations !== null ? {} : cached.locations === undefined ? {} : { locations: cached.locations }),
            },
          }
    if (ctx.events?.onPermission) {
      const produced = await ctx.events.onPermission(delivered)
      const record = asRecord(produced)
      // ND-43 (REQ-NDEL-06): a mediation outage produces a distinctly
      // typed error outcome — the pending ask answers one JSON-RPC
      // internal error carrying only the named reason, never a
      // `cancelled` that renders as a user skip.
      if (record?.outcome === "error" && typeof record.reason === "string" && typeof record.message === "string") {
        ctx.respondError(id, -32603, record.message, { reason: record.reason })
        return
      }
      ctx.respond(id, { outcome: wirePermissionOutcome(produced, delivered.options ?? []) })
      return
    }
    ctx.respond(id, { outcome: wirePermissionOutcome(autoPermissionOutcome(delivered, ctx.autoApprove), delivered.options ?? []) })
  } catch {
    // ND-44 (REQ-NDEL-06): a handler-side throw before the answer is a
    // mediation outage — one -32603 with the named reason, never a
    // user-skip `cancelled`; the nested try keeps the settle single-shot.
    try {
      ctx.respondError(id, -32603, "permission mediation failed: the permission handler threw before an outcome was produced", { reason: "permission-unavailable" })
    } catch { }
  }
}

const handleElicitationRequest = async (
  ctx: AcpInboundRequestContext,
  id: number | string,
  params: unknown,
): Promise<void> => {
  const handler = ctx.events?.onElicitation
  if (handler === undefined) {
    ctx.respond(id, { action: "decline" })
    return
  }
  const raw = asRecord(params) ?? {}
  const requestedSchema = asRecord(raw.requestedSchema)
  const req: ElicitationRequestParams = {
    sessionId: asString(raw.sessionId) ?? "",
    message: asString(raw.message) ?? asString(raw.prompt) ?? asString(raw.title) ?? "",
    ...(requestedSchema === undefined ? {} : { requestedSchema }),
    requestId: id,
  }
  try {
    const outcome = await handler(req)
    ctx.respond(id, acpJsonRecord(outcome) ?? { action: "decline" })
  } catch {
    ctx.respond(id, { action: "decline" })
  }
}

const handleReadTextFileRequest = async (
  ctx: AcpInboundRequestContext,
  id: number | string,
  params: unknown,
): Promise<void> => {
  const handler = ctx.events?.onReadTextFile
  if (!ctx.fsCapabilities.readTextFile || handler === undefined) {
    ctx.respondError(id, -32601, "hmoc-steward-acp does not implement fs/read_text_file")
    return
  }
  const parsed = parseReadTextFileParams(params)
  if (!parsed.ok) {
    ctx.respondError(id, -32602, `Invalid fs/read_text_file params: ${parsed.detail}`)
    return
  }
  try {
    const outcome = await handler(parsed.params)
    const record = asRecord(outcome)
    if (record === undefined || typeof record.content !== "string") {
      ctx.respondError(id, -32603, "fs/read_text_file handler returned an invalid response")
      return
    }
    ctx.respond(id, { content: record.content })
  } catch (error) {
    const failure = extractCallbackError(error, "fs/read_text_file failed")
    ctx.respondError(id, failure.code, failure.message, failure.data)
  }
}

const handleWriteTextFileRequest = async (
  ctx: AcpInboundRequestContext,
  id: number | string,
  params: unknown,
): Promise<void> => {
  const handler = ctx.events?.onWriteTextFile
  if (!ctx.fsCapabilities.writeTextFile || handler === undefined) {
    ctx.respondError(id, -32601, "hmoc-steward-acp does not implement fs/write_text_file")
    return
  }
  const parsed = parseWriteTextFileParams(params)
  if (!parsed.ok) {
    ctx.respondError(id, -32602, `Invalid fs/write_text_file params: ${parsed.detail}`)
    return
  }
  try {
    await handler(parsed.params)
    ctx.respond(id, {})
  } catch (error) {
    const failure = extractCallbackError(error, "fs/write_text_file failed")
    ctx.respondError(id, failure.code, failure.message, failure.data)
  }
}

export const handleInboundAcpRequest = async (
  ctx: AcpInboundRequestContext,
  id: number | string,
  method: string,
  params: unknown,
): Promise<void> => {
  if (method === "session/request_permission") {
    await handlePermissionRequest(ctx, id, params)
    return
  }
  if (method === "fs/read_text_file") {
    await handleReadTextFileRequest(ctx, id, params)
    return
  }
  if (method === "fs/write_text_file") {
    await handleWriteTextFileRequest(ctx, id, params)
    return
  }
  if (method === "elicitation/create" || method === "interaction/request" || method === "interaction_request") {
    await handleElicitationRequest(ctx, id, params)
    return
  }
  ctx.respondError(id, -32601, `hmoc-steward-acp does not implement ${method}`)
}
