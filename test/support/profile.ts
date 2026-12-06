import type { HarnessProfile } from "../../src/harness-profile"
import { cwdScopedSessionListBoundary } from "../../src/session-list-scope"
import { asNumber, asRecord, asString, devinDialect, freebuffDialect, standardDialect } from "../../src/wire-dialect"
import type { WireDialect } from "../../src/wire-dialect"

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
  dialect: freebuffDialect,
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
