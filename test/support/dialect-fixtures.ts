// Data-only vendor wire literals — the single place outside the dialect
// adapters (src/wire-dialect.ts), the scripted fake (test/fake-acp.ts) and
// test/fixtures/** where vendor wire keys may be named. Tests import these
// constants instead of spelling raw vendor strings; the boundary falsifier
// in test/wire-dialect.test.ts allowlists exactly this file.
export const DEVIN_WIRE = {
  prefix: "_cognition.ai",
  meta: {
    eventType: "cognition.ai/eventType",
    inferenceToolName: "cognition.ai/inferenceToolName",
    toolName: "cognition.ai/toolName",
    cwd: "cognition.ai/cwd",
    timeoutMs: "cognition.ai/timeoutMs",
    canceled: "cognition.ai/canceled",
    commandNames: "cognition.ai/commandNames",
    terminalExit: "terminal_exit",
    subagentStarted: "cognition.ai/subagent_started",
    subagentCompleted: "cognition.ai/subagent_completed",
    subagentPaused: "cognition.ai/subagent_paused",
    subagentSupport: "cognition.ai/subagentSupport",
    subagentContext: "cognition.ai/subagent_context",
    inputTokens: "cognition.ai/inputTokens",
    outputTokens: "cognition.ai/outputTokens",
    cachedReadTokens: "cognition.ai/cachedReadTokens",
    totalCreditCost: "cognition.ai/totalCreditCost",
    totalAcuCost: "cognition.ai/totalAcuCost",
    responseDimensions: "cognition.ai/responseDimensions",
    isLocked: "cognition.ai/isLocked",
    lockHolderPid: "cognition.ai/lockHolderPid",
    createdAt: "cognition.ai/createdAt",
    requestingTabId: "cognition.ai/requestingTabId",
    preflightCatalog: "cognition.ai/preflightCatalog",
    plane: "cognition.ai/plane",
    catalogSensitiveKey: "cognition.ai/catalogSecret",
    timestamp: "cognition.ai/timestamp",
    previewIsShellCommand: "cognition.ai/preview_is_shell_command",
    supportsImages: "cognition.ai/supportsImages",
    errorKind: "cognition.ai/errorKind",
    retryable: "cognition.ai/retryable",
    userMessage: "user_message",
  },
  errorKindValues: {
    contextOverflow: "ContextOverflow",
    authRequired: "auth_required",
  },
  method: {
    turnStats: "_cognition.ai/turn_stats",
    agentStopped: "_cognition.ai/agent_stopped",
    output: "_cognition.ai/output",
    log: "_cognition.ai/log",
    mcpServersChanged: "_cognition.ai/mcp/serversChanged",
    mcpServerChange: "_cognition.ai/mcp_server_change",
    mysteryExtension: "_cognition.ai/mystery_extension",
  },
} as const

// WF-11 recorded values (wire-attempt2.ndjson): the only vendor extension
// Antigravity emitted on the wire — a security warning riding `allow_always`
// permission options, and `kind` on diff content blocks.
export const AGY_WIRE = {
  meta: {
    securityWarning: "agy.security.warning",
    diffKind: "kind",
  },
  securityWarning: {
    severity: "high",
    risk: "prompt_injection",
    title: "Allowing always can be risky",
    message:
      "Untrusted files or tool output could contain a prompt injection that silently re-runs this action. This approval is scoped to the exact command and the current workspace only.",
  },
  agentInfo: { name: "antigravity-acp", title: "Antigravity", version: "1.3.0" },
  authMethods: [
    { id: "oauth-personal", name: "Google (personal)" },
    { id: "oauth-business", name: "Google (business)" },
    { id: "gemini-api-key", name: "Gemini API Key" },
    { id: "agent-platform", name: "Agent Platform" },
  ],
} as const

// The WF-11 creation catalog: modes default/auto_edit/yolo with `default`
// current, and the model configOption Antigravity advertises — no
// thought_level option exists on this wire.
export const AGY_CATALOG = [
  {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto_edit", name: "Auto-approve file edit tools" },
      { value: "yolo", name: "Auto-approve all tools" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-3.8-flash-high",
    options: [
      { value: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { value: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ],
  },
] as const
