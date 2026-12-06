import type { SessionRequestKind } from "@opencode/plugin/promise/session"
import type { FrozenAppliedReceipts, FrozenFacetReceipt } from "../continuation-provenance"

export type NativeSelectionRequestKind = SessionRequestKind | "unknown"
export type NativeSelectionOrigin = "explicit-model" | "named-agent-model" | "inherited-parent-model" | "unknown"

export interface NativeModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export type NativeSelectionEvidence =
  | { readonly kind: "model.resolve"; readonly sessionID: string; readonly requestKind: NativeSelectionRequestKind }
  | { readonly kind: "session.get"; readonly sessionID: string; readonly outcome: "root" | "child" | "failed"; readonly parentID?: string; readonly model?: string }
  | { readonly kind: "agent.get"; readonly agentID: string; readonly model?: string }
  | { readonly kind: "subagent.execute.before"; readonly callID: string; readonly parentSessionID: string; readonly agent: string; readonly model?: string }
  | { readonly kind: "subagent.progress"; readonly callID: string; readonly parentSessionID: string; readonly childSessionID: string }
  | { readonly kind: "session.model.selected"; readonly sessionID: string; readonly model: string }

export interface NativeSelectionStamp {
  readonly version: 1
  readonly id: string
  readonly harness: string
  readonly provider: string
  readonly sessionID: string
  readonly agent: string
  readonly kind: NativeSelectionRequestKind
  readonly requested: string | null
  readonly resolved: string
  readonly origin: NativeSelectionOrigin
  readonly observedAt: string
  readonly evidence: readonly NativeSelectionEvidence[]
}

export interface NativeSelectionReceipt extends NativeSelectionStamp {
  readonly confirmed: {
    readonly model: FrozenFacetReceipt | null
    readonly effort: FrozenFacetReceipt | null
  }
}

export const NATIVE_SELECTION_KEY = "nd-selection"

interface PendingSubagent {
  readonly callID: string
  readonly parentSessionID: string
  readonly agent: string
  readonly model?: string
  readonly childSessionID?: string
  readonly observedAtMs: number
}

interface RequestedModel {
  readonly kind: SessionRequestKind
  readonly model: NativeModelRef
  readonly observedAtMs: number
}

export interface NativeSelectionObserverDeps {
  readonly harness: string
  readonly provider: string
  readonly sessionGet: (sessionID: string) => Promise<unknown>
  readonly agentGet: (agentID: string) => Promise<unknown>
  readonly now?: () => Date
  readonly id?: () => string
}

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0

const decodeModelRef = (value: unknown): NativeModelRef | undefined => {
  const row = recordOf(value)
  if (row === undefined || !nonEmptyString(row.providerID) || !nonEmptyString(row.id)) return undefined
  if (row.variant !== undefined && !nonEmptyString(row.variant)) return undefined
  return {
    providerID: row.providerID,
    id: row.id,
    ...(row.variant === undefined ? {} : { variant: row.variant }),
  }
}

const nativeModelText = (model: NativeModelRef): string =>
  model.variant === undefined || model.variant === "default"
    ? `${model.providerID}/${model.id}`
    : `${model.providerID}/${model.id}#${model.variant}`

const decodeModelText = (value: string, provider: string): NativeModelRef | undefined => {
  const prefix = `${provider}/`
  if (!value.startsWith(prefix)) return undefined
  const body = value.slice(prefix.length)
  const hash = body.indexOf("#")
  const id = hash < 0 ? body : body.slice(0, hash)
  const variant = hash < 0 ? undefined : body.slice(hash + 1)
  if (id.length === 0 || (variant !== undefined && (variant.length === 0 || variant.includes("#")))) return undefined
  return { providerID: provider, id, ...(variant === undefined ? {} : { variant }) }
}

const decodeEvidence = (value: unknown): NativeSelectionEvidence | undefined => {
  const row = recordOf(value)
  if (row === undefined || typeof row.kind !== "string") return undefined
  if (row.kind === "model.resolve" && nonEmptyString(row.sessionID)) {
    const requestKind = row.requestKind
    if (requestKind === "primary" || requestKind === "compaction" || requestKind === "title" || requestKind === "generate" || requestKind === "unknown") {
      return { kind: "model.resolve", sessionID: row.sessionID, requestKind }
    }
  }
  if (row.kind === "session.get" && nonEmptyString(row.sessionID)) {
    const model = row.model === undefined ? undefined : nonEmptyString(row.model) ? row.model : null
    if (model === null) return undefined
    const withModel = model === undefined ? {} : { model }
    if (row.outcome === "root" && row.parentID === undefined) return { kind: "session.get", sessionID: row.sessionID, outcome: "root", ...withModel }
    if (row.outcome === "failed" && row.parentID === undefined && model === undefined) return { kind: "session.get", sessionID: row.sessionID, outcome: "failed" }
    if (row.outcome === "child" && nonEmptyString(row.parentID)) {
      return { kind: "session.get", sessionID: row.sessionID, outcome: "child", parentID: row.parentID, ...withModel }
    }
  }
  if (row.kind === "agent.get" && nonEmptyString(row.agentID)) {
    if (row.model === undefined) return { kind: "agent.get", agentID: row.agentID }
    if (nonEmptyString(row.model)) return { kind: "agent.get", agentID: row.agentID, model: row.model }
  }
  if (
    row.kind === "subagent.execute.before" && nonEmptyString(row.callID) &&
    nonEmptyString(row.parentSessionID) && nonEmptyString(row.agent)
  ) {
    if (row.model === undefined) return { kind: "subagent.execute.before", callID: row.callID, parentSessionID: row.parentSessionID, agent: row.agent }
    if (nonEmptyString(row.model)) return { kind: "subagent.execute.before", callID: row.callID, parentSessionID: row.parentSessionID, agent: row.agent, model: row.model }
  }
  if (row.kind === "subagent.progress" && nonEmptyString(row.callID) && nonEmptyString(row.parentSessionID) && nonEmptyString(row.childSessionID)) {
    return { kind: "subagent.progress", callID: row.callID, parentSessionID: row.parentSessionID, childSessionID: row.childSessionID }
  }
  if (row.kind === "session.model.selected" && nonEmptyString(row.sessionID) && nonEmptyString(row.model)) {
    return { kind: "session.model.selected", sessionID: row.sessionID, model: row.model }
  }
  return undefined
}

export const decodeNativeSelectionStamp = (value: unknown):
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "ok"; readonly stamp: NativeSelectionStamp } => {
  if (value === undefined) return { kind: "absent" }
  const row = recordOf(value)
  if (
    row === undefined || row.version !== 1 || !nonEmptyString(row.id) || !nonEmptyString(row.harness)
    || !nonEmptyString(row.provider) || !nonEmptyString(row.sessionID) || !nonEmptyString(row.agent)
    || typeof row.observedAt !== "string" || !Number.isFinite(Date.parse(row.observedAt))
    || new Date(row.observedAt).toISOString() !== row.observedAt || (row.requested !== null && !nonEmptyString(row.requested))
    || !nonEmptyString(row.resolved) || !Array.isArray(row.evidence)
    || (row.origin !== "explicit-model" && row.origin !== "named-agent-model" && row.origin !== "inherited-parent-model" && row.origin !== "unknown")
    || (row.kind !== "primary" && row.kind !== "compaction" && row.kind !== "title" && row.kind !== "generate" && row.kind !== "unknown")
  ) return { kind: "invalid" }
  const evidence: NativeSelectionEvidence[] = []
  for (const item of row.evidence) {
    const decoded = decodeEvidence(item)
    if (decoded === undefined) return { kind: "invalid" }
    evidence.push(decoded)
  }
  const provider = row.provider
  const resolvedModel = decodeModelText(row.resolved, provider)
  const requestedModel = row.requested === null ? undefined : decodeModelText(row.requested, provider)
  if (resolvedModel === undefined || (row.requested !== null && requestedModel === undefined)) {
    return { kind: "invalid" }
  }
  const sessionGets = evidence.filter((item): item is Extract<NativeSelectionEvidence, { kind: "session.get" }> => item.kind === "session.get")
  const nonSessionKinds = evidence.filter((item) => item.kind !== "session.get").map((item) => item.kind)
  if (new Set(nonSessionKinds).size !== nonSessionKinds.length || sessionGets.length > 2) return { kind: "invalid" }
  if (new Set(sessionGets.map((item) => item.sessionID)).size !== sessionGets.length) return { kind: "invalid" }
  const modelResolve = evidence.find((item): item is Extract<NativeSelectionEvidence, { kind: "model.resolve" }> => item.kind === "model.resolve")
  const session = sessionGets.find((item) => item.sessionID === row.sessionID)
  const parentSession = session?.outcome === "child"
    ? sessionGets.find((item) => item.sessionID === session.parentID)
    : undefined
  const agent = evidence.find((item): item is Extract<NativeSelectionEvidence, { kind: "agent.get" }> => item.kind === "agent.get")
  const before = evidence.find((item): item is Extract<NativeSelectionEvidence, { kind: "subagent.execute.before" }> => item.kind === "subagent.execute.before")
  const progress = evidence.find((item): item is Extract<NativeSelectionEvidence, { kind: "subagent.progress" }> => item.kind === "subagent.progress")
  const modelSelected = evidence.find((item): item is Extract<NativeSelectionEvidence, { kind: "session.model.selected" }> => item.kind === "session.model.selected")
  if (
    (modelResolve !== undefined && modelResolve.sessionID !== row.sessionID)
    || sessionGets.some((item) => item !== session && item !== parentSession)
    || sessionGets.some((item) => item.model !== undefined && decodeModelText(item.model, provider) === undefined)
    || (agent !== undefined && (agent.agentID !== row.agent || (agent.model !== undefined && decodeModelText(agent.model, provider) === undefined)))
    || (before !== undefined && (before.agent !== row.agent || (before.model !== undefined && decodeModelText(before.model, provider) === undefined)))
    || (progress !== undefined && progress.childSessionID !== row.sessionID)
    || (modelSelected !== undefined && (modelSelected.sessionID !== row.sessionID || decodeModelText(modelSelected.model, provider) === undefined))
  ) return { kind: "invalid" }
  if (row.origin !== "unknown") {
    if (session?.outcome !== "child" || session.parentID === undefined) return { kind: "invalid" }
    if (row.origin === "explicit-model" && modelSelected !== undefined) {
      if (
        before !== undefined
        || progress !== undefined
        || modelSelected.sessionID !== row.sessionID
        || modelSelected.model !== (row.requested ?? row.resolved)
      ) return { kind: "invalid" }
    } else {
      if (
        modelSelected !== undefined
        || progress === undefined
        || before === undefined
        || before.callID !== progress.callID
        || before.parentSessionID !== progress.parentSessionID
        || session.parentID !== progress.parentSessionID
        || before.agent !== row.agent
      ) return { kind: "invalid" }
      if (row.origin === "explicit-model") {
        if (before.model === undefined || before.model !== (row.requested ?? row.resolved)) return { kind: "invalid" }
      } else if (row.origin === "named-agent-model") {
        if (before.model !== undefined || agent?.model !== row.resolved) return { kind: "invalid" }
      } else if (before.model !== undefined || agent?.model !== undefined || parentSession?.model !== row.resolved) {
        return { kind: "invalid" }
      }
    }
  }
  return {
    kind: "ok",
    stamp: {
      version: 1,
      id: row.id,
      harness: row.harness,
      provider: row.provider,
      sessionID: row.sessionID,
      agent: row.agent,
      kind: row.kind,
      requested: row.requested,
      resolved: row.resolved,
      origin: row.origin,
      observedAt: row.observedAt,
      evidence,
    },
  }
}

export const stampNativeSelection = (options: object, stamp: NativeSelectionStamp): void => {
  Reflect.set(options, NATIVE_SELECTION_KEY, stamp)
}

export const completeNativeSelectionReceipt = (
  stamp: NativeSelectionStamp,
  receipts: FrozenAppliedReceipts | undefined,
): NativeSelectionReceipt => ({
  ...stamp,
  confirmed: {
    model: receipts?.model ?? null,
    effort: receipts?.thinking ?? null,
  },
})

export const createNativeSelectionObserver = (deps: NativeSelectionObserverDeps) => {
  const now = deps.now ?? (() => new Date())
  const id = deps.id ?? (() => crypto.randomUUID())
  const requestedBySession = new Map<string, RequestedModel[]>()
  const pendingSubagents: PendingSubagent[] = []
  const pendingSubagentsByCall = new Map<string, PendingSubagent>()
  const selectedBySession = new Map<string, { readonly model: NativeModelRef; readonly observedAtMs: number }>()
  const staleAfterMs = 5 * 60_000

  const prune = (): void => {
    const cutoff = now().getTime() - staleAfterMs
    for (const [sessionID, rows] of requestedBySession) {
      const live = rows.filter((row) => row.observedAtMs >= cutoff)
      if (live.length === 0) requestedBySession.delete(sessionID)
      else requestedBySession.set(sessionID, live)
    }
    for (let index = pendingSubagents.length - 1; index >= 0; index -= 1) {
      if (pendingSubagents[index]!.observedAtMs < cutoff) {
        pendingSubagentsByCall.delete(pendingSubagents[index]!.callID)
        pendingSubagents.splice(index, 1)
      }
    }
    for (const [sessionID, entry] of selectedBySession) {
      if (entry.observedAtMs < cutoff) selectedBySession.delete(sessionID)
    }
  }

  const observeModelRequest = (event: {
    readonly sessionID?: string
    readonly agent: string
    readonly kind: SessionRequestKind
    readonly model: unknown
  }): void => {
    if (!nonEmptyString(event.sessionID)) return
    const model = decodeModelRef(event.model)
    if (model === undefined || model.providerID !== deps.provider || event.kind !== "primary") return
    prune()
    const rows = requestedBySession.get(event.sessionID) ?? []
    rows.push({ kind: event.kind, model, observedAtMs: now().getTime() })
    requestedBySession.set(event.sessionID, rows)
  }

  const observeSubagentBefore = (event: unknown): void => {
    const row = recordOf(event)
    if (row?.tool !== "subagent" || typeof row.sessionID !== "string") return
    const input = recordOf(row.input)
    if (input === undefined || typeof input.agent !== "string") return
    prune()
    const pending: PendingSubagent = {
      callID: typeof row.id === "string" ? row.id : id(),
      parentSessionID: row.sessionID,
      agent: input.agent,
      ...(typeof input.model === "string" && input.model !== "" ? { model: input.model } : {}),
      observedAtMs: now().getTime(),
    }
    pendingSubagents.push(pending)
    pendingSubagentsByCall.set(pending.callID, pending)
  }

  const observeHostEvent = (event: unknown): void => {
    const row = recordOf(event)
    if (row?.type === "session.deleted") {
      const data = recordOf(row.data)
      if (nonEmptyString(data?.sessionID)) {
        requestedBySession.delete(data.sessionID)
        selectedBySession.delete(data.sessionID)
      }
      return
    }
    if (row?.type === "session.agent.selected") return
    if (row?.type === "session.model.selected") {
      const data = recordOf(row.data)
      if (data === undefined || !nonEmptyString(data.sessionID)) return
      const model = decodeModelRef(data.model)
      prune()
      if (model !== undefined && model.providerID === deps.provider) {
        selectedBySession.set(data.sessionID, { model, observedAtMs: now().getTime() })
      } else {
        selectedBySession.delete(data.sessionID)
      }
      return
    }
    if (row?.type !== "session.tool.progress") return
    const data = recordOf(row.data)
    if (data === undefined || !nonEmptyString(data.sessionID) || !nonEmptyString(data.id)) return
    const metadata = recordOf(data.metadata)
    if (!nonEmptyString(metadata?.sessionID)) return
    const pending = pendingSubagentsByCall.get(data.id)
    if (pending === undefined || pending.parentSessionID !== data.sessionID) return
    const correlated = { ...pending, childSessionID: metadata.sessionID }
    const index = pendingSubagents.indexOf(pending)
    if (index >= 0) pendingSubagents[index] = correlated
    pendingSubagentsByCall.set(data.id, correlated)
  }

  const selectionFor = async (event: {
    readonly sessionID: string
    readonly agent: string
    readonly model: unknown
  }): Promise<NativeSelectionStamp | undefined> => {
    const resolvedModel = decodeModelRef(event.model)
    if (resolvedModel === undefined || resolvedModel.providerID !== deps.provider) return undefined
    prune()
    const requestedRows = requestedBySession.get(event.sessionID)
    const requested = requestedRows?.shift()
    if (requestedRows?.length === 0) requestedBySession.delete(event.sessionID)
    const selected = selectedBySession.get(event.sessionID)
    selectedBySession.delete(event.sessionID)
    const resolved = nativeModelText(resolvedModel)
    const requestKind = requested?.kind ?? "primary"
    const evidence: NativeSelectionEvidence[] = [{
      kind: "model.resolve",
      sessionID: event.sessionID,
      requestKind,
    }]
    let origin: NativeSelectionOrigin = "unknown"
    let parentID: string | undefined
    try {
      const session = recordOf(await deps.sessionGet(event.sessionID))
      if (session?.id !== event.sessionID) throw new Error("session row unavailable")
      const rawParentID = session.parentID
      if (rawParentID !== undefined && !nonEmptyString(rawParentID)) throw new Error("session parent is malformed")
      parentID = rawParentID
      evidence.push(parentID === undefined
        ? { kind: "session.get", sessionID: event.sessionID, outcome: "root" }
        : { kind: "session.get", sessionID: event.sessionID, outcome: "child", parentID })
    } catch {
      evidence.push({ kind: "session.get", sessionID: event.sessionID, outcome: "failed" })
    }

    if (parentID !== undefined) {
      const candidates = pendingSubagents.filter((row) =>
        row.childSessionID === event.sessionID
        && row.parentSessionID === parentID
        && row.agent === event.agent)
      const matched: Array<{ readonly candidate: PendingSubagent; readonly origin: Exclude<NativeSelectionOrigin, "unknown"> }> = []
      let agentLoaded = false
      let agentKnown = false
      let configuredText: string | undefined
      let parentLoaded = false
      let parentModelText: string | undefined
      for (const candidate of candidates) {
        if (candidate.model !== undefined) {
          if (candidate.model === resolved || candidate.model === `${resolved}#default`) matched.push({ candidate, origin: "explicit-model" })
          continue
        }
        if (!agentLoaded) {
          agentLoaded = true
          try {
            const response = recordOf(await deps.agentGet(event.agent))
            const agent = recordOf(response?.data)
            agentKnown = agent !== undefined
            const configured = decodeModelRef(agent?.model)
            configuredText = configured === undefined ? undefined : nativeModelText(configured)
            evidence.push({ kind: "agent.get", agentID: event.agent, ...(configuredText === undefined ? {} : { model: configuredText }) })
          } catch {
            evidence.push({ kind: "agent.get", agentID: event.agent })
          }
        }
        if (configuredText === resolved) {
          matched.push({ candidate, origin: "named-agent-model" })
        } else if (agentKnown && configuredText === undefined) {
          if (!parentLoaded) {
            parentLoaded = true
            try {
              const parent = recordOf(await deps.sessionGet(parentID))
              if (parent?.id !== parentID) throw new Error("parent session row unavailable")
              const rawParent = parent.parentID
              if (rawParent !== undefined && !nonEmptyString(rawParent)) throw new Error("parent session parent is malformed")
              const parentModel = decodeModelRef(parent.model)
              parentModelText = parentModel === undefined ? undefined : nativeModelText(parentModel)
              evidence.push({
                kind: "session.get",
                sessionID: parentID,
                ...(rawParent === undefined ? { outcome: "root" as const } : { outcome: "child" as const, parentID: rawParent }),
                ...(parentModelText === undefined ? {} : { model: parentModelText }),
              })
            } catch {
              evidence.push({ kind: "session.get", sessionID: parentID, outcome: "failed" })
            }
          }
          if (parentModelText === resolved) matched.push({ candidate, origin: "inherited-parent-model" })
        }
      }
      if (matched.length === 1) {
        const { candidate: match, origin: matchedOrigin } = matched[0]!
        origin = matchedOrigin
        evidence.push({
          kind: "subagent.execute.before", callID: match.callID, parentSessionID: match.parentSessionID,
          agent: match.agent, ...(match.model === undefined ? {} : { model: match.model }),
        })
        if (match.childSessionID !== undefined) {
          evidence.push({
            kind: "subagent.progress", callID: match.callID,
            parentSessionID: match.parentSessionID, childSessionID: match.childSessionID,
          })
        }
        const index = pendingSubagents.indexOf(match)
        if (index >= 0) pendingSubagents.splice(index, 1)
        pendingSubagentsByCall.delete(match.callID)
      } else if (selected !== undefined) {
        const expected = requested === undefined ? resolved : nativeModelText(requested.model)
        if (nativeModelText(selected.model) === resolved && expected === resolved) {
          origin = "explicit-model"
          evidence.push({ kind: "session.model.selected", sessionID: event.sessionID, model: resolved })
        }
      }
    }

    return {
      version: 1,
      id: id(),
      harness: deps.harness,
      provider: deps.provider,
      sessionID: event.sessionID,
      agent: event.agent,
      kind: requestKind,
      requested: requested !== undefined
        ? nativeModelText(requested.model)
        : (parentID !== undefined && selected !== undefined ? nativeModelText(selected.model) : null),
      resolved,
      origin,
      observedAt: now().toISOString(),
      evidence,
    }
  }

  return { observeModelRequest, observeSubagentBefore, observeHostEvent, selectionFor }
}
