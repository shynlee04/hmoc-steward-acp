import type { HarnessProfile } from "../../src/harness-profile"
import { cwdScopedSessionListBoundary } from "../../src/session-list-scope"
import {
  asNumber,
  asRecord,
  asString,
  devinDialect,
  parseToolCallFor,
  STANDARD_SPELLINGS,
  standardDialect,
  toolFactsFor,
  type FailureClass,
  type FreebuffAdmissionMarker,
  type FreebuffRunObservation,
  type FreebuffSessionObservation,
  type WireDialect,
} from "../../src/wire-dialect"

export const FREEBUFF_FIXTURE_CONVERSATION_NOT_FOUND = "freebuff-conversation-not-found"

const FREEBUFF_FIXTURE_STATUSES: ReadonlySet<string> = new Set([
  "none", "active", "ended", "superseded", "country_blocked", "model_locked", "model_unavailable", "banned",
  "ip_capped", "rate_limited", "spend_limited", "purchase_claim_released", "purchase_in_use",
  "purchase_capacity", "premium_slot_taken",
])

const FREEBUFF_FIXTURE_FAILURE_CLASSES: ReadonlyMap<string, FailureClass> = new Map<string, FailureClass>([
  ["auth", "auth"],
  ["quota", "quota"],
  ["refusal", "refusal"],
  ["invalid", "invalid"],
  ["retryable", "retryable"],
  ["unknown", "unknown"],
])

const isFixtureInstant = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value))

const parseFixtureFreebuffSession = (value: unknown): FreebuffSessionObservation | undefined => {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const instanceId = asString(record.instanceId)
  const status = asString(record.status)
  const observedAt = asString(record.observedAt)
  if (instanceId === undefined || instanceId === "" || status === undefined || !FREEBUFF_FIXTURE_STATUSES.has(status)) return undefined
  if (observedAt === undefined || !isFixtureInstant(observedAt)) return undefined
  if (record.model !== undefined && asString(record.model) === undefined) return undefined
  if (record.admittedAt !== undefined && !isFixtureInstant(record.admittedAt)) return undefined
  if (record.expiresAt !== undefined && !isFixtureInstant(record.expiresAt)) return undefined
  if (record.remainingMs !== undefined && asNumber(record.remainingMs) === undefined) return undefined
  return {
    instanceId,
    status,
    ...(asString(record.model) === undefined ? {} : { model: asString(record.model) }),
    ...(isFixtureInstant(record.admittedAt) ? { admittedAt: record.admittedAt } : {}),
    ...(isFixtureInstant(record.expiresAt) ? { expiresAt: record.expiresAt } : {}),
    ...(asNumber(record.remainingMs) === undefined ? {} : { remainingMs: asNumber(record.remainingMs) }),
    observedAt,
  }
}

const parseFixtureFreebuffRun = (value: unknown): FreebuffRunObservation | undefined => {
  const record = asRecord(value)
  if (record === undefined) return undefined
  let session: FreebuffSessionObservation | undefined
  if (record.session !== undefined) {
    session = parseFixtureFreebuffSession(record.session)
    if (session === undefined) return undefined
  }
  const usage = asRecord(record.usage)
  return { ...(usage === undefined ? {} : { usage }), ...(session === undefined ? {} : { session }) }
}

const parseFixtureFreebuffAdmission = (rawInput: unknown): FreebuffAdmissionMarker => {
  const raw = asRecord(rawInput)
  if (raw === undefined) return undefined
  const value = raw["freebuff/admission"]
  if (value === undefined) return undefined
  const marker = asRecord(value)
  const key = asString(marker?.key)
  const handle = asString(marker?.handle)
  const instanceId = asString(marker?.instanceId)
  const cwd = asString(marker?.cwd)
  const price = marker?.price
  if (
    marker === undefined ||
    key === undefined || key === "" ||
    handle === undefined || handle === "" ||
    instanceId === undefined || instanceId === "" ||
    cwd === undefined || cwd === "" ||
    typeof price !== "number" || !Number.isFinite(price) || price < 0
  ) {
    return "invalid"
  }
  const balance = marker.balance
  const resetAt = asString(marker.resetAt)
  const expiresAt = asString(marker.expiresAt)
  return {
    key, handle, price, instanceId, cwd,
    ...(typeof balance === "number" && Number.isFinite(balance) ? { balance } : {}),
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
}

export const freebuffFixtureDialect: WireDialect = {
  id: "freebuff",
  displayName: "Freebuff",
  envPreserve: /^(?:HMOC_FREEBUFF_|CODEBUFF_|NEXT_PUBLIC_CODEBUFF_)/i,
  toolFacts: toolFactsFor(STANDARD_SPELLINGS, false),
  parseToolCall: parseToolCallFor(STANDARD_SPELLINGS, false),
  admissionMarker: parseFixtureFreebuffAdmission,
  updateMeta: (update) => {
    const record = asRecord(update)
    if (record?.sessionUpdate !== "session_info_update") return {}
    const session = parseFixtureFreebuffSession(asRecord(record._meta)?.["freebuff/session"])
    return session === undefined ? {} : { freebuffSession: session }
  },
  promptMeta: (meta) => {
    const run = parseFixtureFreebuffRun(meta?.["freebuff/run"])
    return run === undefined ? {} : { freebuffRun: run }
  },
  errorData: (data) => {
    const raw = asString(data["failureClass"])
    return {
      failureClass: raw === undefined ? undefined : FREEBUFF_FIXTURE_FAILURE_CLASSES.get(raw),
      ...(asString(data["errorCode"]) === FREEBUFF_FIXTURE_CONVERSATION_NOT_FOUND ? { loadFailure: "not-found" as const } : {}),
    }
  },
}

// A synthetic third Harness for delegation-seam tests. It carries the full
// HarnessProfile shape (delegation identity included) so registration and
// routing are exercised without a byte of product profile data.
export const syntheticHostedProfile = (overrides: { id?: string; name?: string } = {}): HarnessProfile => {
  const id = overrides.id ?? "fixture"
  const name = overrides.name ?? "Fixture"
  return {
    id,
    provider: `${id}-native`,
    sentinelModel: `${id}-delegate`,
    internalAgent: `${id}-delegate`,
    badge: `${name} · `,
    options: { model: `${id}_model` },
    launch: {
      envOverride: "FIXTURE_BIN",
      precedence: "configured-first",
      defaultCommand: id,
      homeFallback: [{ base: "home", relPath: `.local/bin/${id}` }],
      argv: (bin) => [bin, "acp"],
    },
    dialect: devinDialect,
    delegatedMode: "bypass",
    thinkingFacet: false,
    observation: { tool: `${id}-observation`, metaKey: id, permissionPrefix: `${id}-` },
    pluginSignIn: false,
    copy: {
      signIn: `${id} auth login`,
      install: `install the ${name} CLI or set FIXTURE_BIN`,
      providerName: `${name} (native delegation)`,
      modelName: `${name} delegate`,
      agentDescription: `${name} agent`,
      toolDescription: `${name} tool`,
    },
  }
}

export const THIRD_WIRE = {
  meta: {
    toolName: "fixture.io/inferenceToolName",
    inputTokens: "fixture.io/inputTokens",
    outputTokens: "fixture.io/outputTokens",
  },
  method: {
    turnStats: "_fixture.io/turn_stats",
  },
  errorKind: "fixture.io/errorKind",
} as const

export const THIRD_WIRE_UPDATE = {
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } },
  _meta: {
    "fixture.io/inferenceToolName": "exec",
    "fixture.io/inputTokens": 700,
    "fixture.io/outputTokens": 42,
  },
} as const

export const thirdHarnessDialect: WireDialect = {
  id: "fixture",
  displayName: "Fixture",
  updateMeta: (update) => {
    const meta = asRecord(asRecord(update)?._meta)
    const toolName = asString(meta?.[THIRD_WIRE.meta.toolName])
    const inputTokens = asNumber(meta?.[THIRD_WIRE.meta.inputTokens])
    const outputTokens = asNumber(meta?.[THIRD_WIRE.meta.outputTokens])
    return {
      ...(toolName === undefined ? {} : { toolName }),
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
    }
  },
  notification: (method, params) => {
    if (method !== THIRD_WIRE.method.turnStats) return undefined
    const record = asRecord(params)
    const sessionId = asString(record?.sessionId)
    const turnRequestId = asString(record?.turnRequestId)
    return {
      type: "turnStats",
      stats: {
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(turnRequestId === undefined ? {} : { turnRequestId }),
      },
    }
  },
  errorData: (data) => ({ rawKind: asString(data[THIRD_WIRE.errorKind]) }),
  toolFacts: standardDialect.toolFacts,
}

export const syntheticThirdProfile = (): HarnessProfile => ({
  id: "fixture",
  provider: "fixture-native",
  sentinelModel: "fixture-delegate",
  internalAgent: "fixture-delegate",
  badge: "Fixture · ",
  options: { bin: "fixture_bin" },
  launch: {
    envOverride: "FIXTURE_ACP_BIN",
    precedence: "env-first",
    defaultCommand: "fixture-acp",
    argv: (bin) => [bin, "acp"],
  },
  dialect: thirdHarnessDialect,
  delegatedMode: "bypass",
  thinkingFacet: false,
  observation: { tool: "fixture-observation", metaKey: "fixture", permissionPrefix: "fixture-" },
  pluginSignIn: false,
  copy: {
    signIn: "fixture auth login",
    install: "install the Fixture ACP server or set FIXTURE_ACP_BIN",
    providerName: "Fixture (native delegation)",
    modelName: "Fixture delegate (foreign session default)",
    agentDescription:
      "Delegate a task to Fixture: runs it in a native Fixture ACP session (the foreign session's own default model) and streams the result back as this child session.",
    toolDescription:
      "Delegate a task to Fixture in a genuine native child session. Foreground (default) waits for its result; background returns promptly and the host notifies the parent when it finishes.",
  },
})

// Active tests exercise generic consumers with representative data. The
// quarantined implementations stay loadable only through legacy/tests.
export const freebuffFixtureProfile: HarnessProfile = {
  id: "freebuff",
  provider: "freebuff",
  historicalProviders: ["freebuff-native"],
  sentinelModel: "freebuff-delegate",
  internalAgent: "freebuff-delegate",
  badge: "Freebuff fixture · ",
  options: { model: "freebuff_model", thinking: "freebuff_effort", bin: "freebuff_bin" },
  launch: {
    envOverride: "HMOC_FREEBUFF_BIN",
    precedence: "configured-first",
    defaultCommand: "bun",
    argv: (bin) => [bin, "acp"],
  },
  dialect: freebuffFixtureDialect,
  delegatedMode: "deny",
  defaultRank: false,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["effort"],
  observation: { tool: "freebuff-observation", metaKey: "freebuff", permissionPrefix: "freebuff-" },
  pluginSignIn: false,
  copy: {
    signIn: "Freebuff sign-in is external to this fixture",
    install: "install the fixture Freebuff worker or set HMOC_FREEBUFF_BIN",
    providerName: "Freebuff fixture",
    modelName: "Freebuff fixture delegate",
    agentDescription: "Delegate a fixture task to Freebuff.",
    toolDescription: "Run a fixture Freebuff child session.",
  },
}

export const claudeFixtureProfile: HarnessProfile = {
  id: "claude",
  provider: "claude",
  historicalProviders: ["claude-native"],
  sentinelModel: "claude-delegate",
  internalAgent: "claude-delegate",
  badge: "Claude fixture · ",
  options: { model: "claude_model", thinking: "claude_effort", bin: "claude_bin" },
  launch: {
    envOverride: "CLAUDE_ACP_BIN",
    precedence: "configured-first",
    acpVersion: "0.99.1",
    argv: (bin) => [bin],
  },
  dialect: standardDialect,
  delegatedMode: "default",
  askingMode: "default",
  defaultRank: false,
  modelFacet: true,
  thinkingFacet: true,
  effortOptionIds: ["effort"],
  engineBoundary: cwdScopedSessionListBoundary("claude fixture engine boundary refuses session/list without cwd"),
  tupleIdentity: [
    { identity: "node", detected: "fixture node", configured: "fixture node", verified: "verified" },
    { identity: "claude-agent-acp", detected: "fixture adapter", configured: "fixture adapter", verified: "verified" },
    { identity: "sdk-bundled-claude", detected: "fixture sdk", configured: "fixture sdk", verified: "unproven" },
    { identity: "installed-claude", detected: "fixture cli", configured: "none", verified: "unproven" },
  ],
  subscriptionGuard: { flag: "--hide-claude-auth" },
  observation: { tool: "claude-observation", metaKey: "claude", permissionPrefix: "claude-" },
  pluginSignIn: false,
  copy: {
    signIn: "fixture claude --cli sign-in",
    install: "install the fixture Claude ACP adapter or set CLAUDE_ACP_BIN",
    providerName: "Claude fixture",
    modelName: "Claude fixture delegate",
    agentDescription: "Delegate a fixture task to Claude.",
    toolDescription: "Run a fixture Claude child session.",
  },
}

export const cursorFixtureProfile: HarnessProfile = {
  id: "cursor",
  provider: "cursor",
  historicalProviders: ["cursor-native"],
  sentinelModel: "cursor-delegate",
  internalAgent: "cursor-delegate",
  badge: "Cursor fixture · ",
  options: { model: "cursor_model", thinking: "cursor_thinking", bin: "cursor_bin" },
  launch: {
    envOverride: "CURSOR_AGENT_BIN",
    precedence: "configured-first",
    defaultCommand: "cursor-agent",
    homeFallback: [{ base: "home", relPath: ".local/bin/cursor-agent" }],
    argv: (bin) => [bin, "acp"],
  },
  dialect: standardDialect,
  delegatedMode: "agent",
  defaultRank: false,
  modelFacet: true,
  thinkingFacet: false,
  engineBoundary: cwdScopedSessionListBoundary("cursor fixture engine boundary refuses session/list without cwd"),
  tupleIdentity: [
    { identity: "cursor-agent", detected: "fixture cursor", configured: "fixture cursor", verified: "verified" },
    { identity: "acp-registry-cursor", detected: "fixture registry", configured: "none", verified: "unproven" },
  ],
  observation: { tool: "cursor-observation", metaKey: "cursor", permissionPrefix: "cursor-" },
  pluginSignIn: false,
  copy: {
    signIn: "cursor-agent login",
    signOut: "cursor-agent logout",
    install: "install the fixture Cursor agent or set CURSOR_AGENT_BIN",
    providerName: "Cursor fixture",
    modelName: "Cursor fixture delegate",
    agentDescription: "Delegate a fixture task to Cursor.",
    toolDescription: "Run a fixture Cursor child session.",
  },
}
