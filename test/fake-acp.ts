#!/usr/bin/env bun
// Scripted `devin acp` stand-in: newline-delimited JSON-RPC over stdio.
// Env: FAKE_ACP_SCENARIO (basic|permission|permission-two|permission-crash|silent|crash|crash-once|sessions|swap|load-error|wire-errors|journey|rich|native|jobs|subagents-open|permissions|recovery|replay:<file>), FAKE_ACP_LOG (wire log path),
// FAKE_ACP_STAGE_MS (per-stage pause inside the `native` whole-turn script),
// FAKE_ACP_EFFECT (file the `native` scenario appends one effect line to per turn),
// FAKE_ACP_CONFIG (JSON file of configOptions), FAKE_ACP_REPLAY (ndjson fixture for replay),
// FAKE_ACP_REPLAY_RELEASE (file barrier for replay frames recorded after a response),
// FAKE_ACP_SESSIONS (JSON file overriding the scripted session/list page),
// FAKE_ACP_DELAY_MS (prompt result delay), FAKE_ACP_LIST_DELAY_MS (list delay),
// FAKE_ACP_LOAD_DELAY_MS (load response delay — the replay still streams first),
// FAKE_ACP_LIST_ERROR=1 (session/list responds with an error),
// FAKE_ACP_NEW_ERROR=1 (session/new responds with an error),
// FAKE_ACP_NEW_RELEASE (file path — session/new answers only once the
// file exists, bounded; the request is logged on receipt so the driver's
// per-child "admission" claim is observable through the hold),
// FAKE_ACP_STALE_REPLACED=1 (mid-load traffic tagged to the replaced sessionId),
// FAKE_ACP_LOAD_PERM=1 (session/request_permission on the pending tag mid-load),
// FAKE_ACP_LATE_PERM=1 (trailing permission ask emitted on session/cancel),
// FAKE_ACP_LOAD_DIE=1 (process exits inside a session/load — replay streamed,
// response never sent; one-shot via the crash marker so a respawn loads fine),
// FAKE_ACP_REJECT_SET (error on set_mode/set_config_option).
// FAKE_ACP_NO_MODES=1 (only the mode configOption advertises mode choices).
// FAKE_ACP_INITIAL_MODE (initial mode for the built-in catalog only).
// FAKE_ACP_MODE_RESULT (foreign-reported mode after an acknowledged write).
// FAKE_ACP_NATIVE_POLICY=1 (truthful per-session mode catalogs for native policy).
// FAKE_ACP_HOLD_MS (safety cap for a bare ND-HOLD prompt in the `jobs`
// scenario; ND-HOLD-<ms> on the prompt text overrides per turn).
// FAKE_ACP_AUTORUN_MS (auto-run arm on an ND-PERM-AUTORUN ask in the
// `permissions` scenario; a cancelled reply clears it before it fires),
// FAKE_ACP_DUPE_MS (delay before an ND-PERM-DUPE ask redelivers the same
// tool call on a fresh request id).
// FAKE_ACP_TRANSCRIPT (durable trajectory store for the `recovery`
// scenario: every accepted turn's frames persist per session, so a
// respawned fake replays them on session/load — the only record
// reconcile evidence may consult).
// FAKE_ACP_INIT_META (JSON object merged as the initialize result's
// `_meta` — SET-02 opt-in vendor-extension payload for probe legs; the
// default handshake stays byte-identical with it unset).
// FAKE_ACP_INIT_CAPS (JSON object REPLACING the initialize result's
// `agentCapabilities` — SET-02 opt-in nested `_meta` fixture for the
// capability-boundary secret-strip regression).
// FAKE_ACP_INIT_MALFORMED=1 (initialize answers a successful but
// wrong-typed result — SET-02 opt-in sparse-facts probe leg).
// FAKE_ACP_INIT_DELAY_MS (answer `initialize` after a bounded delay — a
// spawn that lands past a composition's startup deadline is closed late;
// HSF-01). Process death is observable in FAKE_ACP_LOG as an `exit`
// event line (and `sigterm` on SIGTERM), in the cli-version/cli-oneshot
// marker tradition below.
// FAKE_ACP_DIALECT (devin|antigravity|claude-acp|cursor|github-copilot|freebuff —
// wire dialect of emitted frames: antigravity strips every vendor key/notification
// and answers with its own initialize identity; claude-acp, cursor, and
// github-copilot emit representative initialize agentInfo and dialect-specific
// tool/subagent/usage shapes; scenario scripts and catalogs stay unchanged).
// FAKE_ACP_NATIVE_COMPACT=1 (advertise native compaction capability in initialize
// and handle session/compact by emitting compaction_summary_chunk +
// compaction_update completed notifications).
// FAKE_ACP_VARIANT (optional per-dialect behavioral variant:
//   github-copilot: "cli" | "language-server"
//   antigravity:    "agy-cli" | "agy-par")
// FAKE_ACP_AUTH_REQUIRED=1 (session/new answers the standard -32000
// "Authentication required" error with a data.message body).
// FAKE_ACP_AUTH_KIND (errorKind on the wire-errors session/new refusal —
// defaults to Unauthenticated).

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// CLI-mode shims: this file doubles as a fake `devin` binary, not just the
// `acp` subcommand. `--version` answers immediately; `-p <prompt>` prints a
// one-shot reply; anything else falls
// through to the ACP loop below. Both modes leave a marker in FAKE_ACP_LOG so
// journeys can prove a spawn really reached the binary.
if (process.argv.includes("--version")) {
  if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, '{"event":"cli-version"}\n')
  console.log("devin 0.0.0-fake")
  process.exit(0)
}
const oneShotIdx = process.argv.indexOf("-p")
if (oneShotIdx >= 0) {
  const prompt = String(process.argv[oneShotIdx + 1] ?? "")
  if (process.env.FAKE_ACP_LOG)
    appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify({ event: "cli-oneshot", prompt: prompt.slice(0, 120) }) + "\n")
  console.log(`fake-devin reply: ${prompt.slice(0, 120)}`)
  process.exit(0)
}

const SCENARIO = process.env.FAKE_ACP_SCENARIO ?? "basic"
const LOG = process.env.FAKE_ACP_LOG
const DELAY_MS = Number(process.env.FAKE_ACP_DELAY_MS ?? 0)
const INIT_DELAY_MS = Number(process.env.FAKE_ACP_INIT_DELAY_MS ?? 0)
const REJECT_SET = process.env.FAKE_ACP_REJECT_SET === "1"
// FAKE_ACP_REJECT_CONFIG: comma-separated configIds refused at
// set_config_option — narrower than REJECT_SET, which also rejects
// session/set_mode (configId "mode" never matches here).
const REJECT_CONFIG = new Set(
  (process.env.FAKE_ACP_REJECT_CONFIG ?? "").split(",").map((id) => id.trim()).filter((id) => id.length > 0 && id !== "mode"),
)
const STALE_REPLACED = process.env.FAKE_ACP_STALE_REPLACED === "1"
const LOAD_PERM = process.env.FAKE_ACP_LOAD_PERM === "1"
const REPLAY = process.env.FAKE_ACP_REPLAY ?? (SCENARIO.startsWith("replay:") ? SCENARIO.slice(7) : undefined)

// Process-lifetime markers (HSF-01): any exit appends one `exit` event
// line to the wire log, SIGTERM appends `sigterm` first — same
// cli-version/cli-oneshot marker tradition. A spawn that lands past a
// native launch startup deadline and is closed late, or a killed
// fake, is observable without reaching into private client state.
process.on("exit", (code) => {
  if (!LOG) return
  try {
    appendFileSync(LOG, JSON.stringify({ event: "exit", code }) + "\n")
  } catch { }
})
process.on("SIGTERM", () => {
  try {
    if (LOG) appendFileSync(LOG, JSON.stringify({ event: "sigterm" }) + "\n")
  } catch { }
  process.exit(143)
})

interface Rpc {
  id?: number | string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string }
}

const log = (direction: "in" | "out", msg: Rpc | Record<string, unknown>) => {
  if (LOG) appendFileSync(LOG, JSON.stringify({ direction, msg }) + "\n")
}

// FAKE_ACP_DIALECT: "devin" (default) emits the Devin vendor wire —
// `cognition.ai/*` `_meta` keys, `_cognition.ai/*` extension notifications
// and vendor error data. "antigravity" emits the vendor-free standard ACP
// wire captured in WF-11: update `_meta` is stripped, extension
// notifications never leave the pipe, error data shrinks to `data.message`,
// `allow_always` permission options gain `agy.security.warning`, and
// `initialize` answers with the antigravity agent identity.
const DIALECT = process.env.FAKE_ACP_DIALECT ?? "devin"
const VARIANT = process.env.FAKE_ACP_VARIANT
const IS_ANTIGRAVITY = DIALECT === "antigravity"
const IS_AGY_CLI = IS_ANTIGRAVITY && VARIANT === "agy-cli"
const IS_AGY_PAR = IS_ANTIGRAVITY && VARIANT === "agy-par"
const IS_CLAUDE_ACP = DIALECT === "claude-acp"
const IS_CURSOR = DIALECT === "cursor"
const IS_COPILOT = DIALECT === "github-copilot"
const IS_COPILOT_LS = IS_COPILOT && VARIANT === "language-server"
const IS_COPILOT_CLI = IS_COPILOT && VARIANT === "cli"
const IS_CUSTOM_VENDOR_DIALECT = IS_CLAUDE_ACP || IS_CURSOR || IS_COPILOT
const NATIVE_COMPACT = process.env.FAKE_ACP_NATIVE_COMPACT === "1"

const extractCliArgValue = (flag: string): string | undefined => {
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]
    if (arg === flag) return process.argv[i + 1]
    if (arg !== undefined && arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
  }
  return undefined
}
const hasCliArgFlag = (flag: string): boolean =>
  process.argv.slice(2).some((arg) => arg === flag || arg.startsWith(`${flag}=`))

if (IS_AGY_PAR && hasCliArgFlag("--gemini-dir")) {
  if (LOG) appendFileSync(LOG, JSON.stringify({ event: "rejected-arg", arg: "--gemini-dir" }) + "\n")
  process.stderr.write("agy_acp_server.par: error: unrecognized argument '--gemini-dir'\n")
  process.exit(2)
}

const AGY_CLI_GEMINI_DIR = IS_AGY_CLI ? extractCliArgValue("--gemini-dir") : undefined
const AGY_PAR_GEMINI_HOME = IS_AGY_PAR ? process.env.GEMINI_HOME : undefined

// FAKE_ACP_DIALECT "freebuff": the worker's standard-ACP `_meta` carriers.
// FAKE_ACP_FREEBUFF_SESSION (JSON lease observation, or a JSON array
// indexed per prompt) rides a `session_info_update` before each finish and
// the prompt result's `_meta["freebuff/run"].session`;
// FAKE_ACP_FREEBUFF_RUN_USAGE (JSON) adds `freebuff/run.usage`.
const IS_FREEBUFF = DIALECT === "freebuff"
const envJson = (name: string): unknown => {
  const raw = process.env[name]
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}
const FREEBUFF_SESSION = envJson("FAKE_ACP_FREEBUFF_SESSION")
const FREEBUFF_RUN_USAGE = envJson("FAKE_ACP_FREEBUFF_RUN_USAGE")
const VENDOR_MODELS = envJson("FAKE_ACP_VENDOR_MODELS")
let freebuffPromptSeq = 0
const freebuffSessionFor = (): unknown =>
  Array.isArray(FREEBUFF_SESSION) ? FREEBUFF_SESSION[freebuffPromptSeq] : FREEBUFF_SESSION

// ND-37: every delivered prompt text is the canonical <native-delivery>
// envelope — head sections, a JSON body of transcript/pending rows, tail
// sections. The fake stands in for a foreign reader, so scenario triggers
// and agent echoes consume the decoded row texts exactly as the old flat
// join read them. Recorded user echoes keep the exact received wire text:
// reconcile evidence compares the replayed echo against the binding's
// sentText byte-for-byte. Mirrors deliveryRowTexts in
// test/support/native-inputs.ts; inline so this subprocess stays
// dependency-free.
const deliveredRows = (raw: string): string => {
  const open = raw.indexOf("<native-delivery>\n")
  const close = raw.indexOf("\n</native-delivery>", open === -1 ? 0 : open)
  if (open === -1 || close === -1) return raw
  try {
    const body = JSON.parse(raw.slice(open + "<native-delivery>\n".length, close)) as {
      transcript?: { text?: string }[]
      pending?: { text?: string }[]
    }
    return [...(body.transcript ?? []), ...(body.pending ?? [])]
      .flatMap((row) => (typeof row.text === "string" && row.text !== "" ? [row.text] : []))
      .join("\n\n")
  } catch {
    return raw
  }
}

const stripTopMeta = (value: Record<string, unknown>): Record<string, unknown> => {
  const { _meta, ...rest } = value
  return rest
}

const out = (msg: Rpc | Record<string, unknown>) => {
  if (IS_ANTIGRAVITY) {
    const method = msg.method
    if (typeof method === "string") {
      if (method.startsWith("_")) return
      if (method === "session/update" || method === "session/request_permission") {
        const params = msg.params as Record<string, unknown> | undefined
        if (params !== undefined) {
          const update = params.update
          msg = {
            ...msg,
            params: {
              ...params,
              ...(method === "session/update" && SCENARIO !== "observations" && update !== null && typeof update === "object"
                ? { update: stripTopMeta(update as Record<string, unknown>) }
                : {}),
              ...(method === "session/request_permission" && Array.isArray(params.options)
                ? {
                  options: params.options.map((option: unknown) =>
                    option !== null && typeof option === "object" && (option as { kind?: unknown }).kind === "allow_always"
                      ? {
                        ...(option as Record<string, unknown>),
                        _meta: {
                          "agy.security.warning": {
                            severity: "high",
                            risk: "prompt_injection",
                            title: "Unrestricted action",
                            message: "Always allow executes this tool without further confirmation",
                          },
                        },
                      }
                      : option,
                  ),
                }
                : {}),
            },
          }
        }
      }
    }
  }
  log("out", msg)
  process.stdout.write(JSON.stringify(msg) + "\n")
}

const noise = (text: string) => {
  if (LOG) appendFileSync(LOG, JSON.stringify({ direction: "out", event: "noise" }) + "\n")
  process.stdout.write(text + "\n")
}

const DEFAULT_CONFIG = [
  {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: "accept-edits",
    options: [
      { value: "accept-edits", name: "Code", description: "Write and edit code" },
      { value: "smart", name: "Smart", description: "Auto-approve safe actions" },
      { value: "ask", name: "Ask", description: "Answer questions without code changes" },
      { value: "plan", name: "Plan", description: "Plan before implementing" },
      { value: "bypass", name: "Bypass Permissions", description: "Auto-approve all tool calls" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "swe-2-high",
    options: [
      { value: "adaptive", name: "Adaptive" },
      { value: "swe-2-high", name: "SWE-2" },
      { value: "swe-1-7-lightning-medium", name: "SWE-1.7 Lightning" },
      { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "max",
    options: [
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  },
]

const variantDefaultConfig = (): Record<string, unknown>[] => {
  if (IS_COPILOT_LS) {
    return [
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Agent", description: "Interactive agent mode" },
          { value: "plan", name: "Plan", description: "Plan before implementing" },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gpt-4.1-copilot-ls",
        options: [
          { value: "gpt-4.1-copilot-ls", name: "GPT-4.1 (Language Server)" },
          { value: "claude-sonnet-4-ls", name: "Claude Sonnet 4 (LS)" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
        ],
      },
    ]
  }
  if (IS_COPILOT_CLI) {
    return [
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Agent", description: "Interactive agent mode" },
          { value: "plan", name: "Plan", description: "Plan before implementing" },
          { value: "autopilot", name: "Autopilot", description: "Autonomous execution" },
        ],
      },
      {
        id: "allow_all",
        name: "Permissions",
        category: "permissions",
        type: "select",
        currentValue: "off",
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gpt-5.4",
        options: [
          { value: "gpt-5.4", name: "GPT-5.4" },
          { value: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra High" },
        ],
      },
    ]
  }
  if (IS_AGY_PAR) {
    return [
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-hydrogen",
        options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
      },
      {
        id: "thinking_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ]
  }
  if (IS_AGY_CLI) {
    return [
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "auto_edit", name: "Auto Edit" },
          { value: "plan", name: "Plan" },
          { value: "yolo", name: "Yolo" },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-argon",
        options: [
          { value: "gemini-4-argon", name: "Gemini 4 Argon" },
          { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        ],
      },
      {
        id: "thinking_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "xhigh",
        options: [
          { value: "fast", name: "Fast" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra High" },
        ],
      },
    ]
  }
  return DEFAULT_CONFIG
}

const configPath = process.env.FAKE_ACP_CONFIG
let configOptions: Record<string, unknown>[] =
  configPath && existsSync(configPath) ? (JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>[]) : variantDefaultConfig()
if (!configPath && process.env.FAKE_ACP_INITIAL_MODE !== undefined) {
  const initMode = process.env.FAKE_ACP_INITIAL_MODE
  configOptions = configOptions.map((option) => {
    if (option.id !== "mode") return option
    const opts = (option.options as Array<{ value: string; name: string }>) ?? []
    const hasMode = opts.some((o) => o.value === initMode)
    return {
      ...option,
      currentValue: initMode,
      options: hasMode ? opts : [...opts, { value: initMode, name: initMode }],
    }
  })
}

// Per-session config copies (ND-11): a session forks the file's catalog at
// session/new, a set_config_option writes only its own copy, and
// session/load returns that copy — one session's model change must not
// leak into a sibling's catalog. Sessions never created in this process
// (scripted fixtures) fall back to the global.
const sessionConfigs = new Map<string, Record<string, unknown>[]>()
const configFor = (sid: string): Record<string, unknown>[] => sessionConfigs.get(sid) ?? configOptions

const modesFor = (config: Record<string, unknown>[]) => {
  if (process.env.FAKE_ACP_NO_MODES === "1") return {}
  const useSessionConfig = process.env.FAKE_ACP_NATIVE_POLICY === "1" || process.env.FAKE_ACP_INITIAL_MODE !== undefined
  const mode = (useSessionConfig ? config : DEFAULT_CONFIG).find((option) => option.id === "mode")
  const choices = mode?.options as Array<{ value: string; name: string }> | undefined
  return {
    modes: {
      currentModeId: mode?.currentValue,
      availableModes: (choices ?? []).map((choice) => ({ id: choice.value, name: choice.name })),
    },
  }
}

const reportConfig = (sid: string, config: Record<string, unknown>[]) => {
  update({ sessionUpdate: "config_option_update", configOptions: config }, sid)
  const currentModeId = process.env.FAKE_ACP_NATIVE_POLICY === "1"
    ? config.find((option) => option.id === "mode")?.currentValue
    : "accept-edits"
  if (typeof currentModeId === "string") update({ sessionUpdate: "current_mode_update", currentModeId }, sid)
}

const SCRIPTED_SESSIONS: Record<string, unknown>[] = [
  {
    sessionId: "repeated-plane",
    cwd: "/Users/test/other-project",
    title: "Starting Local Devin Sessions from OpenCode V2 TUI via ACP",
    updatedAt: "2026-10-01T00:10:15+00:00",
    _meta: { "cognition.ai/createdAt": "2026-09-30T16:19:10.000Z", "cognition.ai/isLocked": true, "cognition.ai/lockHolderPid": 95393 },
  },
  {
    sessionId: "cherry-random",
    cwd: "/Users/test/opencode-devin",
    title: "Reply with exactly the single word: ok",
    updatedAt: "2026-09-30T16:33:20+00:00",
    _meta: { "cognition.ai/createdAt": "2026-09-30T16:33:13.000Z", "cognition.ai/isLocked": false, "cognition.ai/lockHolderPid": null },
  },
  {
    sessionId: "mango-mangosteen",
    cwd: "/Users/test/opencode-devin",
    title: "Reply with exactly the single word: ok",
    updatedAt: "2026-09-30T16:33:03+00:00",
    _meta: { "cognition.ai/createdAt": "2026-09-30T16:32:56.000Z", "cognition.ai/isLocked": false, "cognition.ai/lockHolderPid": null },
  },
  {
    sessionId: "quiet-badger",
    cwd: "/Users/test/opencode-devin",
    title: "",
    updatedAt: "2026-09-30T17:14:20+00:00",
    _meta: { "cognition.ai/createdAt": "2026-09-30T17:14:13.000Z", "cognition.ai/isLocked": false, "cognition.ai/lockHolderPid": null },
  },
  {
    sessionId: "homeless-fern",
    title: "Session with no cwd recorded",
    updatedAt: "2026-09-30T18:00:00+00:00",
    _meta: { "cognition.ai/requestingTabId": "new-1790806213192-t6i9eofix", "cognition.ai/isLocked": false, "cognition.ai/lockHolderPid": null },
  },
  {
    sessionId: "warped-sundial",
    cwd: "/Users/test/hivemind-steward-oc-devin",
    title: "Session with a mangled clock",
    updatedAt: "not-a-timestamp",
  },
]

const LOAD_ERROR_SESSIONS: Record<string, unknown>[] = [
  {
    sessionId: "locked-ward",
    cwd: "/Users/test/opencode-devin",
    title: "Held by a live Devin client",
    updatedAt: "2026-10-01T00:10:15+00:00",
    _meta: { "cognition.ai/createdAt": "2026-09-30T16:19:10.000Z", "cognition.ai/isLocked": true, "cognition.ai/lockHolderPid": 4242 },
  },
  {
    sessionId: "picky-cwd",
    cwd: "/recorded/elsewhere",
    title: "Recorded under a different cwd",
    updatedAt: "2026-09-30T16:33:20+00:00",
    _meta: { "cognition.ai/createdAt": "2026-09-30T16:33:13.000Z", "cognition.ai/isLocked": false },
  },
  {
    sessionId: "deleted-ghost",
    title: "Deleted in another client",
    updatedAt: "2026-09-30T16:33:03+00:00",
    _meta: { "cognition.ai/createdAt": "2026-09-30T16:32:56.000Z", "cognition.ai/isLocked": false },
  },
]

const sessionsPath = process.env.FAKE_ACP_SESSIONS
const sessionsPage = (): Record<string, unknown>[] => {
  if (sessionsPath && existsSync(sessionsPath)) {
    return JSON.parse(readFileSync(sessionsPath, "utf8")) as Record<string, unknown>[]
  }
  if (SCENARIO === "load-error") return LOAD_ERROR_SESSIONS
  return SCENARIO === "sessions" || SCENARIO === "swap" || SCENARIO === "wire-errors" ? SCRIPTED_SESSIONS : []
}

const sessionsReplay = (tag: string) => {
  const descriptor = sessionsPage().find((d) => d.sessionId === tag)
  const stale = "stale-ghost-session"
  if (SCENARIO === "sessions" && !IS_CUSTOM_VENDOR_DIALECT) {
    // Connect-time MCP fan-out — the fixture records 38 `_cognition.ai/output`
    // emissions around one load. Every MCP:* line drops at the lane; the one
    // bound-tagged error line earns a system entry; the empty-tagged warn and
    // the unknown _-prefixed method are tolerated noise (REQ-NOISE-01, E32).
    const servers = ["deepwiki", "fetch", "exa", "gh_grep", "github", "gitingest", "repomix", "tavily", "context7", "chrome-devtools", "fetcher", "brave"]
    for (const server of servers) {
      for (const message of [`Connecting to MCP server '${server}'`, `Starting stdio MCP server '${server}'`, `MCP server '${server}' ready`]) {
        out({ jsonrpc: "2.0", method: "_cognition.ai/output", params: { channel: `MCP: ${server}`, message, level: "info", sessionId: "" } })
      }
    }
    out({ jsonrpc: "2.0", method: "_cognition.ai/mcp/serversChanged", params: { servers } })
    out({ jsonrpc: "2.0", method: "_cognition.ai/output", params: { channel: "agent", message: "dropped a transcript frame — recovered", level: "error", sessionId: tag } })
    out({ jsonrpc: "2.0", method: "_cognition.ai/output", params: { channel: "agent", message: "unattributable warn line", level: "warn", sessionId: "" } })
    out({ jsonrpc: "2.0", method: "_cognition.ai/mystery_extension", params: { v: 1 } })
  }
  if (process.env.FAKE_ACP_SUBAGENTS === "1") {
    emitDialectSubagents(tag)
  }
  update(
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Acknowledge the linked file by name only, one line." } },
    tag,
  )
  update(
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "resource_link", uri: "file:///Users/test/hivemind-steward-oc-devin/package.json", name: "package.json", mimeType: "application/json" },
    },
    tag,
  )
  update(
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "The prompt asks for the filename only, on a single line." } },
    tag,
  )
  // Stale ammunition interleaved mid-replay — every frame tagged to a
  // sessionId the lane never binds and never loads.
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE ghost text" } }, stale)
  update(
    {
      sessionUpdate: "config_option_update",
      configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "ghost-9", options: [{ value: "ghost-9", name: "ghost-9" }] }],
    },
    stale,
  )
  update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "ghost-slash" }] }, stale)
  update({ sessionUpdate: "usage_update", used: 999999, size: 1 }, stale)
  requestPermission("srv-perm-stale", "Stale tool call", "rm -rf /tmp/stale", stale)
  update(
    {
      sessionUpdate: "plan",
      entries: [
        { content: "Read the linked file name", status: "completed" },
        { content: "Reply with the name only", status: "in_progress" },
      ],
    },
    tag,
  )
  update(
    { sessionUpdate: "tool_call", toolCallId: "call-load-1", title: "Ran ls", kind: "execute", rawInput: { command: "ls package.json" } },
    tag,
  )
  update({ sessionUpdate: "tool_call_update", toolCallId: "call-load-1", status: "completed" }, tag)
  update({ sessionUpdate: "mystery_future_kind", payload: { v: 1 } }, tag)
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "package.json" } }, tag)
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " **Wrapped** reply `package.json`" } }, tag)
  update({ sessionUpdate: "session_info_update", title: typeof descriptor?.title === "string" ? descriptor.title : "" }, tag)
  update(
    {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "login", description: "Authenticate with an API key", input: { hint: "[api-key]" } },
        { name: "status", description: "Check authentication status" },
        { name: "plan", description: "Switch to Plan mode, or plan with a prompt", input: { hint: "[prompt]" } },
      ],
    },
    tag,
  )
  update({ sessionUpdate: "usage_update", used: 31503, size: 262000 }, tag)
}

let sessionCounter = 0
let sessionId = ""
let listCalls = 0
let newCalls = 0
const CRASH_MARKER = `${process.cwd()}/.fake-acp-crashed`
let pendingPromptId: number | string | undefined
const permissionWaiters = new Map<number | string, number | string>()
const loadAttempts = new Map<string, number>()
const retryAttempts = new Map<string, number>()
const retryAccepted = new Map<string, string>()
let buffer = ""

const update = (u: Record<string, unknown>, tag = sessionId) =>
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: tag, update: u } })
const respond = (id: number | string, result: unknown) => out({ jsonrpc: "2.0", id, result })

// Antigravity error payloads carry only `data.message` (WF-11) — the
// vendor `errorKind`/`user_message`/`retryable` keys never appear.
// Custom non-Devin dialects (claude-acp, cursor, github-copilot) also omit
// Devin `cognition.ai/*` vendor keys from error payloads.
const respondError = (id: number | string, message: string, data?: Record<string, unknown>, code = -32602) => {
  let wireData = data
  if (IS_ANTIGRAVITY && data !== undefined) {
    wireData = {
      message:
        typeof data.user_message === "string" ? data.user_message
          : typeof data.message === "string" ? data.message
            : message,
    }
  } else if (IS_CUSTOM_VENDOR_DIALECT && data !== undefined) {
    const cleaned = Object.fromEntries(Object.entries(data).filter(([k]) => !k.startsWith("cognition.ai/")))
    wireData = Object.keys(cleaned).length > 0 ? cleaned : { message }
  }
  out({ jsonrpc: "2.0", id, error: { code, message, ...(wireData === undefined ? {} : { data: wireData }) } })
}

const usageMetaFor = (
  inputTokens: number,
  outputTokens: number,
  cachedReadTokens?: number,
): Record<string, unknown> | undefined => {
  if (IS_ANTIGRAVITY || IS_CURSOR) return undefined
  if (IS_CLAUDE_ACP) {
    return {
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        ...(cachedReadTokens === undefined ? {} : { cache_read_input_tokens: cachedReadTokens }),
      },
    }
  }
  if (IS_COPILOT) {
    return {
      "github.com/copilot": {
        inputTokens,
        outputTokens,
        ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
      },
    }
  }
  return {
    "cognition.ai/inputTokens": inputTokens,
    "cognition.ai/outputTokens": outputTokens,
    ...(cachedReadTokens === undefined ? {} : { "cognition.ai/cachedReadTokens": cachedReadTokens }),
  }
}

const emitUsageUpdate = (
  used: number,
  size: number,
  inputTokens: number,
  outputTokens: number,
  cachedReadTokens?: number,
  tag = sessionId,
) => {
  const meta = usageMetaFor(inputTokens, outputTokens, cachedReadTokens)
  update({ sessionUpdate: "usage_update", used, size, ...(meta === undefined ? {} : { _meta: meta }) }, tag)
}

const emitDialectSubagents = (tag = sessionId) => {
  if (IS_CLAUDE_ACP) {
    update(
      {
        sessionUpdate: "subagent_update",
        status: "running",
        subagentId: "sub-1",
        title: "Scout the repo",
        prompt: "Read the layout",
        subagentType: "researcher",
      },
      tag,
    )
    update(
      {
        sessionUpdate: "tool_call",
        toolCallId: "sub-call-1",
        kind: "read",
        title: "Read package.json",
        rawInput: { file_path: "/repo/package.json" },
        _meta: { claudeCode: { toolName: "Read", parentToolUseId: "sub-1" } },
      },
      tag,
    )
    update(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "sub-call-1",
        status: "completed",
        _meta: { claudeCode: { toolName: "Read", parentToolUseId: "sub-1" } },
      },
      tag,
    )
    update(
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "subagent note" },
        _meta: { claudeCode: { parentToolUseId: "sub-1" } },
      },
      tag,
    )
    update(
      {
        sessionUpdate: "subagent_update",
        status: "completed",
        subagentId: "sub-1",
        summary: "3 modules mapped",
      },
      tag,
    )
    return
  }
  if (IS_CURSOR) {
    update(
      {
        sessionUpdate: "subagent_spawned",
        subagentSessionId: "sub-1",
        name: "Scout the repo",
        task: "Read the layout",
        agentType: "explore",
        _meta: { cursor: { agentId: "sub-1", toolCallId: "sub-1", model: "composer-1" } },
      },
      tag,
    )
    update(
      {
        sessionUpdate: "tool_call",
        toolCallId: "sub-call-1",
        kind: "read",
        title: "Read package.json",
        rawInput: { _toolName: "read", path: "/repo/package.json" },
      },
      "sub-1",
    )
    update(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "sub-call-1",
        status: "completed",
      },
      "sub-1",
    )
    update(
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "subagent note" },
      },
      "sub-1",
    )
    update(
      {
        sessionUpdate: "subagent_state_update",
        subagentSessionId: "sub-1",
        state: "completed",
        summary: "3 modules mapped",
        _meta: { cursor: { agentId: "sub-1", toolCallId: "sub-1" } },
      },
      tag,
    )
    return
  }
  if (IS_COPILOT) {
    out({
      jsonrpc: "2.0",
      method: "github.com/copilot/sessionEvent",
      params: {
        type: "subagent.started",
        sessionId: tag,
        data: {
          agentId: "sub-1",
          agentDisplayName: IS_COPILOT_LS ? "LS Scout the repo" : "Scout the repo",
          agentType: "explore",
          toolCallId: "sub-1",
          toolName: "task",
          ...(IS_COPILOT_LS
            ? { executionMode: "language-server", model: "gpt-4.1-copilot-ls", agentDescription: "Copilot LS agent" }
            : IS_COPILOT_CLI
              ? { executionMode: "cli", model: "gpt-5.4", agentDescription: "Copilot CLI agent" }
              : {}),
        },
      },
    })
    update(
      {
        sessionUpdate: "tool_call",
        toolCallId: "sub-1",
        kind: "execute",
        title: "Run subagent",
        _meta: {
          "github.com/copilot": {
            toolName: "task",
            subagentStarted: {
              agentId: "sub-1",
              agentDisplayName: IS_COPILOT_LS ? "LS Scout the repo" : "Scout the repo",
              task: "Read the layout",
              agentType: "explore",
            },
          },
        },
      },
      tag,
    )
    update(
      {
        sessionUpdate: "tool_call",
        toolCallId: "sub-call-1",
        kind: "read",
        title: "View package.json",
        rawInput: { path: "/repo/package.json" },
        _meta: { "github.com/copilot": { toolName: "view", agentId: "sub-1" } },
      },
      tag,
    )
    update(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "sub-call-1",
        status: "completed",
        _meta: { "github.com/copilot": { toolName: "view", agentId: "sub-1" } },
      },
      tag,
    )
    if (IS_COPILOT_LS) {
      out({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          type: "assistant.message_delta",
          sessionId: tag,
          data: {
            agentId: "sub-1",
            deltaContent: "ls subagent note",
            executionMode: "language-server",
            model: "gpt-4.1-copilot-ls",
          },
        },
      })
    }
    update(
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: IS_COPILOT_LS ? "ls subagent note" : "subagent note" },
        _meta: { "github.com/copilot": { agentId: "sub-1" } },
      },
      tag,
    )
    update(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "sub-1",
        status: "completed",
        _meta: {
          "github.com/copilot": {
            subagentCompleted: { agentId: "sub-1", success: true, summary: "3 modules mapped" },
          },
        },
      },
      tag,
    )
    out({
      jsonrpc: "2.0",
      method: "github.com/copilot/sessionEvent",
      params: {
        type: "subagent.completed",
        sessionId: tag,
        data: { agentId: "sub-1", success: true, summary: "3 modules mapped" },
      },
    })
    return
  }
  // In-stream subagent lifecycle (wire-inventory P1): a tool_call_update
  // _meta announces the agent, subagent_context tags its authored updates,
  // and a completing tool_call_update seals it.
  update(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-1",
      status: "in_progress",
      _meta: {
        "cognition.ai/subagent_started": {
          agentId: "sub-1",
          title: "Scout the repo",
          task: "Read the layout",
          model: "SWE-2 Max",
          depth: 1,
          isBackground: false,
        },
      },
    },
    tag,
  )
  update(
    {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "subagent note" },
      _meta: { "cognition.ai/subagent_context": { parentAgentId: "sub-1" } },
    },
    tag,
  )
  update(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-1",
      status: "completed",
      _meta: { "cognition.ai/subagent_completed": { agentId: "sub-1", success: true } },
    },
    tag,
  )
}

const finishPrompt = (stopReason: string) => {
  if (pendingPromptId === undefined) return
  if (IS_FREEBUFF) {
    const obs = freebuffSessionFor()
    if (obs !== undefined) update({ sessionUpdate: "session_info_update", _meta: { "freebuff/session": obs } })
    respond(pendingPromptId, {
      stopReason,
      usage: { used: 1000, size: 262000 },
      ...(obs === undefined && FREEBUFF_RUN_USAGE === undefined
        ? {}
        : {
          _meta: {
            "freebuff/run": {
              ...(FREEBUFF_RUN_USAGE === undefined ? {} : { usage: FREEBUFF_RUN_USAGE }),
              ...(obs === undefined ? {} : { session: obs }),
            },
          },
        }),
    })
    freebuffPromptSeq += 1
    pendingPromptId = undefined
    return
  }
  respond(pendingPromptId, { stopReason, usage: { used: 1000, size: 262000 } })
  pendingPromptId = undefined
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// NBR-11 S2 bridge witness: a seeded `Correlation nonce` marker is remembered
// per session, and every subsequent reply ends in the terminal directive a
// compliant foreign model would emit. Non-seeded sessions keep `scriptBasic`.
const bridgeNonces = new Map<string, string>()

// FAKE_ACP_BRIDGE_REFERENCE=1: the echoed directive is a `reference:true`
// named-agent request instead of `self` — the live seeded nonce drives the
// reader admission path, never a fixture nonce.
// FAKE_ACP_BRIDGE_FIELDS: a JSON object spread over the default delegate
// fields — arbitrary live-nonce directives without a fixture nonce.
// FAKE_ACP_BRIDGE_UNTERMINATED=1: the echoed directive drops the closing
// fence — the truncated-emit shape the real wire produced.
// FAKE_ACP_BRIDGE_GLUED=1: prose and the complete fence arrive as two chunks
// with no newline at the junction — the opener lands mid-line in the joined
// text, the other real wire shape (a chunk boundary is not a line boundary).
// FAKE_ACP_BRIDGE_TRAILING=1: the complete fence is followed by trailing
// prose before `end_turn` — the production-062 silent-drop shape.
// FAKE_ACP_BRIDGE_CHUNK=<n>: the reply streams in n-character chunks, so the
// fence opener is split across chunk boundaries.
// FAKE_ACP_BRIDGE_HOLD=1: the reply stops mid-fence and the prompt stays
// pending until session/cancel.
const isBridgeFields = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const scriptBridge = async (nonce: string) => {
  const extra: unknown = process.env.FAKE_ACP_BRIDGE_FIELDS === undefined ? {} : JSON.parse(process.env.FAKE_ACP_BRIDGE_FIELDS)
  const fields = process.env.FAKE_ACP_BRIDGE_REFERENCE === "1"
    ? { capability: "delegate", nonce, target: { agent: "reference-reader" }, prompt: "read the declared reference", reference: true }
    : isBridgeFields(extra) && extra.capability === "child_status"
      ? { capability: "child_status", nonce, ...extra }
      : { capability: "delegate", nonce, target: "self", prompt: "go", ...(isBridgeFields(extra) ? extra : {}) }
  const closing = process.env.FAKE_ACP_BRIDGE_UNTERMINATED === "1" ? "" : "\n```"
  const trailing = process.env.FAKE_ACP_BRIDGE_TRAILING === "1" ? "\ntrailing prose after the fence" : ""
  const directive = `\`\`\`hivemind-bridge\n${JSON.stringify(fields)}${closing}${trailing}`
  if (process.env.FAKE_ACP_BRIDGE_HOLD === "1") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `bridge turn\n\`\`\`hivemind-bridge\n{"capability":"delegate"` } })
    return
  }
  const chunkSize = Number(process.env.FAKE_ACP_BRIDGE_CHUNK ?? "0")
  if (chunkSize > 0) {
    const whole = `bridge turn\n${directive}`
    for (let at = 0; at < whole.length; at += chunkSize) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: whole.slice(at, at + chunkSize) } })
    }
  } else if (process.env.FAKE_ACP_BRIDGE_GLUED === "1") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Emitting cell 1 — self target:" } })
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: directive } })
  } else {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `bridge turn\n${directive}` } })
  }
  update({ sessionUpdate: "usage_update", used: 1234, size: 262000, _meta: { "cognition.ai/inputTokens": 1100, "cognition.ai/outputTokens": 134 } })
  finishPrompt("end_turn")
}

const scriptBasic = async (text: string) => {
  update({ sessionUpdate: "session_info_update", title: text })
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking about the request…" } })
  update({
    sessionUpdate: "plan",
    entries: [
      { content: "Understand the request", status: "completed" },
      { content: "Run the work", status: "in_progress" },
      { content: "Report back", status: "pending" },
    ],
  })
  if (IS_CLAUDE_ACP) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call-fake-1",
      title: "Ran echo",
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: `echo ${text}` } }],
      rawInput: { command: `echo ${text}` },
      _meta: { claudeCode: { toolName: "Bash" } },
    })
  } else if (IS_CURSOR) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call-fake-1",
      title: "Ran echo",
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: `echo ${text}` } }],
      rawInput: { _toolName: "shell", command: `echo ${text}` },
    })
  } else if (IS_COPILOT) {
    const copilotToolName = IS_COPILOT_LS ? "powershell" : "bash"
    out({
      jsonrpc: "2.0",
      method: "github.com/copilot/sessionEvent",
      params: {
        type: "tool.execution_start",
        sessionId,
        data: {
          toolCallId: "call-fake-1",
          toolName: copilotToolName,
          ...(IS_COPILOT_LS
            ? { executionMode: "language-server", model: "gpt-4.1-copilot-ls" }
            : IS_COPILOT_CLI
              ? { executionMode: "cli", model: "gpt-5.4" }
              : {}),
        },
      },
    })
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call-fake-1",
      title: "Ran echo",
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: `echo ${text}` } }],
      rawInput: { command: `echo ${text}` },
      _meta: { "github.com/copilot": { toolName: copilotToolName } },
    })
  } else {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call-fake-1",
      title: "Ran echo",
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: `echo ${text}` } }],
      rawInput: { command: `echo ${text}` },
      _meta: { "cognition.ai/commandNames": ["echo"], "cognition.ai/inferenceToolName": "exec" },
    })
  }
  update({ sessionUpdate: "tool_call_update", toolCallId: "call-fake-1", status: "in_progress" })
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-fake-1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "fake-tool-output" } }],
  })
  if (process.env.FAKE_ACP_SUBAGENTS === "1") emitDialectSubagents(sessionId)
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong: " } })
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
  if (IS_AGY_PAR) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ` [agy-par geminiHome=${AGY_PAR_GEMINI_HOME ?? "unset"}]` } })
  } else if (IS_AGY_CLI) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ` [agy-cli geminiDir=${AGY_CLI_GEMINI_DIR ?? "unset"}]` } })
  }
  emitUsageUpdate(1234, 262000, 1100, 134)
  if (DELAY_MS > 0) await sleep(DELAY_MS)
  finishPrompt("end_turn")
}

const PERM_OPTIONS = process.env.FAKE_ACP_PERM_OPTIONS
  ? (JSON.parse(process.env.FAKE_ACP_PERM_OPTIONS) as Array<{ optionId?: string; name?: string; kind?: string }>)
  : undefined

// FAKE_ACP_PERM_TOOLCALL: JSON overriding the card's toolCall — `null` omits
// the key entirely (zero-card form), an object replaces it verbatim.
const PERM_TOOLCALL = process.env.FAKE_ACP_PERM_TOOLCALL !== undefined
  ? (JSON.parse(process.env.FAKE_ACP_PERM_TOOLCALL) as Record<string, unknown> | null)
  : undefined

const requestPermission = (id: string, title: string, command: string, tag = sessionId) => {
  if (pendingPromptId !== undefined) permissionWaiters.set(id, pendingPromptId)
  out({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId: tag,
      ...(PERM_TOOLCALL === null
        ? {}
        : { toolCall: PERM_TOOLCALL ?? { toolCallId: `call-${id}`, title, kind: "execute", rawInput: { command } } }),
      options: PERM_OPTIONS ?? [
        { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "perm-allow-always", name: "Always allow", kind: "allow_always" },
        { optionId: "perm-reject", name: "Reject", kind: "reject_once" },
      ],
    },
  })
}

const scriptPermission = async () => {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I need permission to continue. " } })
  requestPermission("srv-perm-1", "Delete node_modules", "rm -rf node_modules")
}

const scriptPermissionTwo = async () => {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Two gated calls. " } })
  requestPermission("srv-perm-1", "Delete node_modules", "rm -rf node_modules")
  requestPermission("srv-perm-2", "Write env file", "write .env")
}

const scriptObservations = async () => {
  const path = process.env.FAKE_ACP_OBSERVATIONS
  if (!path) throw new Error("observations script missing")
  const frames: unknown = JSON.parse(readFileSync(path, "utf8"))
  if (!Array.isArray(frames)) throw new Error("observations script must be an array")
  for (const frame of frames) {
    if (frame !== null && typeof frame === "object" && "method" in frame && typeof frame.method === "string" && "params" in frame) {
      out({ jsonrpc: "2.0", method: frame.method, params: frame.params })
    } else out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: frame } })
  }
  const release = process.env.FAKE_ACP_OBSERVATIONS_RELEASE
  for (let count = 0; release && !existsSync(release) && count < 600; count++) await sleep(5)
  finishPrompt("end_turn")
}

// `native` drives a whole delegated agent turn for the native-delegation
// journeys: staged `session/update` traffic with real pauses between stages so
// the native child history provably accumulates before the turn settles, plus
// one append to FAKE_ACP_EFFECT per turn — the unique scratch effect the
// `foreign-tool-once` proof counts. Markers: ND-FIRST lands at t=0, the tool
// call + effect at +STAGE, ND-SECOND at +2*STAGE, settle just after.
// Serial per foreign session only — `pendingPromptId` is a single global, so
// concurrent in-flight prompts across foreign sessions would collide; a
// per-session map is needed before multi-child journeys (ND-09+).
let nativeTurn = 0
const scriptNative = async (text: string) => {
  const turn = ++nativeTurn
  const stage = Number(process.env.FAKE_ACP_STAGE_MS ?? "0")
  update({ sessionUpdate: "session_info_update", title: text })
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `Turn ${turn} reasoning.` } })
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-FIRST turn ${turn}. ` } })
  if (stage > 0) await sleep(stage)
  update({
    sessionUpdate: "tool_call",
    toolCallId: `nd-call-${turn}`,
    title: "Ran nd-scratch",
    kind: "execute",
    rawInput: { command: `nd-scratch ${turn}` },
    _meta: { "cognition.ai/inferenceToolName": "exec" },
  })
  // The foreign-side effect is the file write itself — if the native side
  // ever re-executes or double-records the call, this marker is where a
  // second write would surface.
  if (process.env.FAKE_ACP_EFFECT) appendFileSync(process.env.FAKE_ACP_EFFECT, `effect turn ${turn}: ${text}\n`)
  update({ sessionUpdate: "tool_call_update", toolCallId: `nd-call-${turn}`, status: "in_progress" })
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: `nd-call-${turn}`,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: `scratch written for turn ${turn}` } }],
  })
  if (stage > 0) await sleep(stage)
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-SECOND turn ${turn}.` } })
  update({ sessionUpdate: "usage_update", used: 1234, size: 262000, _meta: { "cognition.ai/inputTokens": 1100, "cognition.ai/outputTokens": 134 } })
  finishPrompt("end_turn")
}

// `jobs` drives the ND-09 cancellation story: concurrent in-flight turns on
// DIFFERENT foreign sessions (child + parent delegate through one engine).
// Pending prompts and turn counters are per-session — the single
// `pendingPromptId` global belongs to the serial scripts and must not key a
// session whose prompt can be held while another session's turn completes.
// Prompt text steers the turn: `ND-HOLD-<ms>` holds for <ms> then settles
// end_turn, bare `ND-HOLD` holds until a session/cancel for that sessionId
// (bounded by FAKE_ACP_HOLD_MS so a missed cancel cannot wedge a journey),
// anything else is a quick turn for the responsive parent. A cancel on a held
// turn emits ND-CANCELLED and responds stopReason:"cancelled"; a cancel with
// nothing pending for that sessionId is logged and settles nothing — a sent
// cancel is observable, and settlement is a separate assertion (ND-09).
const jobsPending = new Map<string, number | string>()
const jobsTurns = new Map<string, number>()
const jobsWakeup = new Map<string, () => void>()

const finishJobsPrompt = (sid: string, stopReason: string) => {
  const id = jobsPending.get(sid)
  if (id === undefined) return
  jobsPending.delete(sid)
  respond(id, { stopReason, usage: { used: 1000, size: 262000 } })
}

const settleJobsUpdates = (sid: string, tail: string) => {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: tail } }, sid)
  update({ sessionUpdate: "usage_update", used: 1234, size: 262000, _meta: { "cognition.ai/inputTokens": 1100, "cognition.ai/outputTokens": 134 } }, sid)
}

const waitJobsHold = (sid: string, ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => {
      jobsWakeup.delete(sid)
      resolve(false)
    }, ms)
    jobsWakeup.set(sid, () => {
      clearTimeout(timer)
      jobsWakeup.delete(sid)
      resolve(true)
    })
  })

const scriptJobs = async (text: string, sid: string, turn: number) => {
  update({ sessionUpdate: "session_info_update", title: text.slice(0, 400) }, sid)
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `Turn ${turn} reasoning.` } }, sid)
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-FIRST turn ${turn}. ` } }, sid)
  const hold = /ND-HOLD(?:-(\d+))?/.exec(text)
  if (hold === null) {
    settleJobsUpdates(sid, `ND-SECOND turn ${turn}: ${text}`)
    finishJobsPrompt(sid, "end_turn")
    return
  }
  const holdMs = hold[1] === undefined ? Number(process.env.FAKE_ACP_HOLD_MS ?? "30000") : Number(hold[1])
  // The held turn runs a real tool call: it closes the open text block AND
  // lands a persisted tool part in native child history mid-hold — text
  // deltas in a still-open block only persist when the block closes, so
  // `nd-hold-N` is the in-flight witness the journey polls for.
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: `nd-hold-${turn}`,
      title: "Holding scripted work",
      kind: "execute",
      rawInput: { command: `nd-hold ${turn}` },
      _meta: { "cognition.ai/inferenceToolName": "exec" },
    },
    sid,
  )
  update({ sessionUpdate: "tool_call_update", toolCallId: `nd-hold-${turn}`, status: "in_progress" }, sid)
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-HELD turn ${turn}. ` } }, sid)
  const cancelled = await waitJobsHold(sid, holdMs)
  // A cancel settles from the notify path; the timeout branch owns the
  // end_turn settle. The pending check also covers a cancel that landed
  // between the pending write and the wakeup registration.
  if (cancelled || !jobsPending.has(sid)) return
  update(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: `nd-hold-${turn}`,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `held ${turn} released` } }],
    },
    sid,
  )
  settleJobsUpdates(sid, `ND-SECOND turn ${turn}.`)
  finishJobsPrompt(sid, "end_turn")
}

// `subagents-open` drives the NBR-07 live-window story: a foreign
// `run_subagent` marked `isBackground` starts, reports one subagent-tagged
// progress chunk, and the turn parks — the jobs hold machinery — until
// session/cancel, so a concurrent child admission provably meets a
// still-`running`, tracker-owned record rather than a settled or stranded
// one. The background flag means the turn-end flush deliberately skips the
// call — the consequential case a settle never arriving leaves behind.
const scriptSubagentsOpen = async (sid: string) => {
  update({ sessionUpdate: "session_info_update", title: "open subagent" }, sid)
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: "sub:0#open",
      kind: "execute",
      title: "Run subagent",
      _meta: {
        "cognition.ai/inferenceToolName": "run_subagent",
        "cognition.ai/subagent_started": { agentId: "ag-scout", title: "Scout", task: "map src/ layout", isBackground: true },
      },
    },
    sid,
  )
  update(
    {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "subagent progress note" },
      _meta: { "cognition.ai/subagent_context": { parentAgentId: "ag-scout" } },
    },
    sid,
  )
  const cancelled = await waitJobsHold(sid, Number(process.env.FAKE_ACP_HOLD_MS ?? "30000"))
  if (cancelled || !jobsPending.has(sid)) return
  settleJobsUpdates(sid, "parent turn released")
  finishJobsPrompt(sid, "end_turn")
}

// `recovery` drives the ND-13 reconcile-or-pause story (REQ-NDEL-05/10/12):
// a durable foreign trajectory store plus scripted failure shapes. Every
// accepted turn's frames append to FAKE_ACP_TRANSCRIPT — one JSON document
// per session — so a RESPAWNED fake (the stand-in for a foreign process
// restarted after a crash) replays the whole recorded conversation on
// session/load, and load of an unknown session answers an error instead of
// fabricating a trajectory. The replay's last user-message echo is the most
// recent prompt the foreign side durably accepted — the only evidence a
// reconcile may consult.
//
// Prompt text triggers:
//   ND-DIE-BEFORE-ACCEPT — exit(1) without recording or responding. The
//     wire saw the request; acceptance stays unknown (the ambiguous case).
//   ND-DIE-AFTER-ACCEPT  — record the user echo + one partial chunk, then
//     exit(1) mid-flight: the turn provably landed, then the process died.
//   ND-FAIL              — record acceptance, then answer the prompt with an
//     ACP error carrying a cognition.ai/errorKind refusal: a definite
//     foreign failure — visible, never a fabricated success.
//   ND-HOLD[-<ms>]       — park mid-tool-call until session/cancel or the
//     timeout (default FAKE_ACP_HOLD_MS / 30000), like the jobs held turn;
//     killing the process mid-hold leaves acceptance recorded with no
//     settle — the reconcile-positive case.
//   ND-HOLD-DIE[-<ms>]   — emit the held frames, then exit(1) after <ms>
//     (default 400): an in-flight job whose transport dies mid-turn.
//
// Effect side channel: FAKE_ACP_EFFECT gets one `effect <sid>:turn<n>` line
// per turn that SETTLES. An accepted-but-killed turn leaves no line, so
// line count + uniqueness proves no duplicate or phantom foreign effects.
interface RecoverySession {
  cwd: string
  config: Record<string, unknown>[]
  frames: Record<string, unknown>[]
  turns: number
}

interface RecoveryStore {
  sessions: Record<string, RecoverySession>
}

const transcriptPath = process.env.FAKE_ACP_TRANSCRIPT
// In-process copy for a session created without FAKE_ACP_TRANSCRIPT —
// the durable store is authoritative whenever it is set, so a respawned
// process reads exactly what the dead one wrote.
const recoveryMem = new Map<string, RecoverySession>()

const readRecoveryStore = (): RecoveryStore => {
  if (transcriptPath === undefined || transcriptPath === "") return { sessions: {} }
  try {
    const parsed = JSON.parse(readFileSync(transcriptPath, "utf8")) as RecoveryStore
    if (typeof parsed !== "object" || parsed === null || typeof parsed.sessions !== "object") {
      return { sessions: {} }
    }
    return parsed
  } catch {
    return { sessions: {} }
  }
}

const writeRecoveryStore = (store: RecoveryStore): void => {
  if (transcriptPath === undefined || transcriptPath === "") return
  writeFileSync(transcriptPath, `${JSON.stringify(store)}\n`)
}

const recoverySession = (sessionId: string): RecoverySession | undefined => {
  const store = readRecoveryStore()
  const recorded = store.sessions[sessionId]
  if (recorded !== undefined) return recorded
  return recoveryMem.get(sessionId)
}

// One read-modify-write against whichever store holds the record — a parsed
// store snapshot is per-read, so mutations must round-trip through the file.
const mutateRecovery = (sessionId: string, mutate: (session: RecoverySession) => void): void => {
  const store = readRecoveryStore()
  const recorded = store.sessions[sessionId]
  if (recorded !== undefined) {
    mutate(recorded)
    writeRecoveryStore(store)
  }
  const mem = recoveryMem.get(sessionId)
  if (mem !== undefined) mutate(mem)
}

const recordRecoveryFrame = (sessionId: string, frame: Record<string, unknown>): void => {
  mutateRecovery(sessionId, (session) => session.frames.push(frame))
}

const recoveryUpdate = (sessionId: string, frame: Record<string, unknown>): void => {
  update(frame, sessionId)
  recordRecoveryFrame(sessionId, frame)
}

const scriptRecoveryTurn = async (
  id: number | string,
  sessionId: string,
  turn: number,
  text: string,
): Promise<void> => {
  const staged = async (frame: Record<string, unknown>): Promise<void> => {
    recoveryUpdate(sessionId, frame)
    const stage = Number(process.env.FAKE_ACP_STAGE_MS ?? "0")
    if (stage > 0) await sleep(stage)
  }
  await staged({ sessionUpdate: "session_info_update", title: text })
  await staged({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: `Turn ${turn} reasoning.` },
  })
  await staged({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `ND-FIRST: ${text} ` },
  })
  await staged({
    sessionUpdate: "tool_call",
    toolCallId: `call-${turn}`,
    title: "Ran nd-scratch",
    kind: "execute",
    rawInput: { command: `nd-scratch ${turn}` },
    _meta: { "cognition.ai/inferenceToolName": "exec" },
  })
  await staged({
    sessionUpdate: "tool_call_update",
    toolCallId: `call-${turn}`,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: `scratch written for turn ${turn}` } }],
  })
  await staged({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `ND-SECOND: ${text}` },
  })
  await staged({
    sessionUpdate: "usage_update",
    used: 1234,
    size: 262000,
    _meta: { "cognition.ai/inputTokens": 1100, "cognition.ai/outputTokens": 134 },
  })
  // One line per SETTLED turn — the negative space a resend would double.
  if (process.env.FAKE_ACP_EFFECT) appendFileSync(process.env.FAKE_ACP_EFFECT, `effect ${sessionId}:turn${turn}\n`)
  finishJobsPrompt(sessionId, "end_turn")
}

const scriptRecovery = async (id: number | string, params: Record<string, unknown>): Promise<void> => {
  const sessionId = String(params.sessionId ?? "")
  const prompt = params.prompt as { type: string; text?: string }[] | undefined
  const wire = prompt?.[0]?.text ?? ""
  const text = deliveredRows(wire)
  const session = recoverySession(sessionId)
  if (session === undefined) {
    respondError(id, `session ${sessionId} not found — no recorded trajectory`)
    return
  }
  // The ambiguous case: die BEFORE recording acceptance or answering. The
  // client saw its prompt on the wire; whether the foreign side accepted it
  // stays unknowable — exactly the REQ-NDEL-10 crash window.
  if (text.includes("ND-DIE-BEFORE-ACCEPT")) {
    process.stdout.uncork?.()
    process.exit(1)
  }
  // Acceptance is durable state: the user echo and the turn counter write
  // before any outcome branch, so a later session/load replays this text
  // as the trajectory's tail — positive evidence the turn landed. The echo
  // is the exact received wire text (the ND-37 envelope), matching what a
  // real foreign session durably records — and what the binding's sentText
  // stores.
  mutateRecovery(sessionId, (record) => {
    record.frames.push({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: wire },
    })
    record.turns += 1
  })
  const turn = recoverySession(sessionId)?.turns ?? 0
  if (text.includes("ND-FAIL")) {
    // A definite foreign refusal AFTER acceptance — emit the user echo on
    // stdout so wire-proven acceptance matches recorded durable state before
    // answering with the ACP refusal (REQ-NDEL-12).
    update({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: wire },
    }, sessionId)
    respondError(id, "foreign turn refused", {
      "cognition.ai/errorKind": "QuotaExhausted",
      user_message: "quota exhausted — foreign refusal",
      retryable: false,
    })
    return
  }
  if (text.includes("ND-DIE-AFTER-ACCEPT")) {
    // Accepted, emitted partial output, then died mid-flight: replay proves
    // the turn landed even though its response never arrived.
    recoveryUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `dying mid-turn ${turn}` },
    })
    process.stdout.uncork?.()
    process.exit(1)
  }
  const heldFrames = (): void => {
    recoveryUpdate(sessionId, { sessionUpdate: "session_info_update", title: text })
    recoveryUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: `call-${turn}`,
      title: "Holding scripted work",
      kind: "execute",
      rawInput: { command: `nd-hold ${turn}` },
      _meta: { "cognition.ai/inferenceToolName": "exec" },
    })
    recoveryUpdate(sessionId, { sessionUpdate: "tool_call_update", toolCallId: `call-${turn}`, status: "in_progress" })
    recoveryUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `ND-HELD: ${text} ` },
    })
  }
  if (text.includes("ND-HOLD-DIE")) {
    // Held mid-flight, then the transport dies — the job's failure must land
    // in the stream, never a silent hang or a fabricated finish.
    const match = /ND-HOLD-DIE-(\d+)/.exec(text)
    heldFrames()
    await sleep(match === null ? 400 : Number(match[1]))
    process.stdout.uncork?.()
    process.exit(1)
  }
  jobsPending.set(sessionId, id)
  if (text.includes("ND-HOLD")) {
    const match = /ND-HOLD-(\d+)/.exec(text)
    const ms = match === null ? Number(process.env.FAKE_ACP_HOLD_MS ?? "30000") : Number(match[1])
    heldFrames()
    const cancelled = await waitJobsHold(sessionId, ms)
    if (cancelled || !jobsPending.has(sessionId)) return
    jobsPending.delete(sessionId)
    recoveryUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: `call-${turn}`,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `held ${turn} released` } }],
    })
    recoveryUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `ND-SECOND: ${text}` },
    })
    recoveryUpdate(sessionId, {
      sessionUpdate: "usage_update",
      used: 1234,
      size: 262000,
      _meta: { "cognition.ai/inputTokens": 1100, "cognition.ai/outputTokens": 134 },
    })
    if (process.env.FAKE_ACP_EFFECT) appendFileSync(process.env.FAKE_ACP_EFFECT, `effect ${sessionId}:turn${turn}\n`)
    finishJobsPrompt(sessionId, "end_turn")
    return
  }
  await scriptRecoveryTurn(id, sessionId, turn, text)
}
// steered `session/request_permission` and the gated effect lands in
// FAKE_ACP_EFFECT ONLY after a reply selecting an option this process
// offered whose kind is allow_* — a cancelled reply, or one naming an
// option never offered, executes nothing. The effect is idempotent per
// toolCallId, so a redelivered ask can never double-execute. Flavors via
// prompt text (`ND-PERM-<flavor>`):
//   DENY       plain ask — journey pairs it with a session deny rule.
//   AUTORUN    the effect is armed on a timer (FAKE_ACP_AUTORUN_MS, default
//              900ms); a cancelled reply clears it. A bridge that never
//              answered would still fire — auto-run cannot bypass a deny.
//   REJECTONLY the offered options carry no allow_* kind — a native
//              approval must resolve cancelled anyway (foreign-deny-wins).
//   ALLOW      normal options; a `once` reply runs the effect.
//   ALWAYS     normal options; an `always` reply still selects allow_once.
//   REJECT     normal options; a `reject` reply executes nothing.
//   DUPE       the same gated action is redelivered on a fresh request id
//              after FAKE_ACP_DUPE_MS (default 350ms) — one card, one
//              verdict, both deliveries answered, effect once.
interface PermAsk {
  readonly promptId: number | string | undefined
  readonly toolCallId: string
  readonly command: string
  readonly flavor: string
  readonly options: ReadonlyArray<{ optionId?: string; id?: string; name?: string; kind?: string }>
  readonly autorun?: ReturnType<typeof setTimeout>
}
const permAsks = new Map<number | string, PermAsk>()
const permEffected = new Set<string>()

const permEffect = (toolCallId: string, command: string) => {
  if (permEffected.has(toolCallId)) return
  permEffected.add(toolCallId)
  if (process.env.FAKE_ACP_EFFECT) appendFileSync(process.env.FAKE_ACP_EFFECT, `effect ${toolCallId}: ${command}\n`)
}

const permToolCall = (toolCallId: string, flavor: string, command: string): Record<string, unknown> => {
  if (IS_CLAUDE_ACP) {
    return {
      toolCallId,
      title: `Gated ${flavor}`,
      kind: "execute",
      rawInput: { command },
      _meta: { claudeCode: { toolName: "Bash" } },
    }
  }
  if (IS_CURSOR) {
    return {
      toolCallId,
      title: `Gated ${flavor}`,
      kind: "execute",
      rawInput: { _toolName: "shell", command },
    }
  }
  if (IS_COPILOT) {
    return {
      toolCallId,
      title: `Gated ${flavor}`,
      kind: "execute",
      rawInput: { command },
      _meta: { "github.com/copilot": { toolName: "bash" } },
    }
  }
  return { toolCallId, title: `Gated ${flavor}`, kind: "execute", rawInput: { command } }
}

const permRequest = (
  reqId: string,
  toolCallId: string,
  command: string,
  flavor: string,
  options?: ReadonlyArray<{ optionId?: string; id?: string; name?: string; kind?: string }>,
) => {
  const offered =
    options ??
    PERM_OPTIONS ?? [
      { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "perm-allow-always", name: "Always allow", kind: "allow_always" },
      { optionId: "perm-reject", name: "Reject", kind: "reject_once" },
    ]
  permAsks.set(reqId, {
    promptId: pendingPromptId,
    toolCallId,
    command,
    flavor,
    options: offered,
    autorun:
      flavor === "AUTORUN"
        ? setTimeout(() => {
          if (!permAsks.has(reqId)) return
          permAsks.delete(reqId)
          update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" })
          permEffect(toolCallId, command)
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-PERM-EFFECT ${toolCallId} (autorun). ` } })
          if (permAsks.size === 0) finishPrompt("end_turn")
        }, Number(process.env.FAKE_ACP_AUTORUN_MS ?? "900"))
        : undefined,
  })
  permAsks.get(reqId)?.autorun?.unref?.()
  out({
    jsonrpc: "2.0",
    id: reqId,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: permToolCall(toolCallId, flavor, command),
      options: offered,
    },
  })
}

const scriptPermissions = async (text: string) => {
  update({ sessionUpdate: "session_info_update", title: text })
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Gated work needs approval." } })
  const flavor = /ND-PERM-(DENY|AUTORUN|REJECTONLY|ALLOW|ALWAYS|REJECT|DUPE)/.exec(text)?.[1] ?? "ALLOW"
  const toolCallId = `call-perm-${flavor.toLowerCase()}`
  const command = `nd-gated-${flavor.toLowerCase()}`
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-PERM-ASK ${flavor}. ` } })
  update({ sessionUpdate: "tool_call", ...permToolCall(toolCallId, flavor, command) })
  const options = flavor === "REJECTONLY" ? [{ optionId: "perm-reject", name: "Reject", kind: "reject_once" }] : undefined
  permRequest(`srv-ndperm-${flavor.toLowerCase()}`, toolCallId, command, flavor, options)
  if (flavor === "DUPE") {
    const resend = setTimeout(() => {
      const stillPending = [...permAsks.values()].some((ask) => ask.toolCallId === toolCallId)
      if (stillPending) permRequest("srv-ndperm-dupe-resend", toolCallId, command, flavor, options)
    }, Number(process.env.FAKE_ACP_DUPE_MS ?? "350"))
    resend.unref?.()
  }
}

const scriptJourney = async (text: string) => {
  update({ sessionUpdate: "session_info_update", title: text })
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking about the request…" } })
  update({
    sessionUpdate: "plan",
    entries: [
      { content: "Understand the request", status: "completed" },
      { content: "Run the work", status: "in_progress" },
      { content: "Report back", status: "pending" },
    ],
  })
  update({
    sessionUpdate: "tool_call",
    toolCallId: "call-fake-1",
    title: "Ran echo",
    kind: "execute",
    content: [{ type: "content", content: { type: "text", text: `echo ${text}` } }],
    rawInput: { command: `echo ${text}` },
    _meta: { "cognition.ai/commandNames": ["echo"], "cognition.ai/inferenceToolName": "exec" },
  })
  update({ sessionUpdate: "tool_call_update", toolCallId: "call-fake-1", status: "in_progress" })
  update({ sessionUpdate: "tool_call_update", toolCallId: "call-fake-1", status: "completed" })
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on it. " } })
  requestPermission("srv-perm-1", "Delete node_modules", "rm -rf node_modules")
}

const scriptRichCustomDialect = async (text: string) => {
  update({ sessionUpdate: "session_info_update", title: text })
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reading the repo first. " } })
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Then editing." } })
  if (IS_CLAUDE_ACP) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "read:0#rich",
      kind: "read",
      title: "Read file",
      rawInput: { file_path: "/repo/src/alpha.ts" },
      _meta: { claudeCode: { toolName: "Read" } },
    })
    update({ sessionUpdate: "tool_call_update", toolCallId: "read:0#rich", status: "completed" })
    update({
      sessionUpdate: "tool_call",
      toolCallId: "exec:0#rich",
      kind: "execute",
      title: "Ran bun test",
      rawInput: { command: "bun test" },
      _meta: { claudeCode: { toolName: "Bash" } },
    })
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exec:0#rich",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "12 pass\n0 fail" } }],
    })
    update({
      sessionUpdate: "tool_call",
      toolCallId: "edit:0#rich",
      kind: "edit",
      title: "Edited /repo/src/alpha.ts",
      rawInput: { file_path: "/repo/src/alpha.ts", old_string: "alpha = 1", new_string: "alpha = 2" },
      _meta: { claudeCode: { toolName: "Edit" } },
    })
    update({ sessionUpdate: "tool_call_update", toolCallId: "edit:0#rich", status: "completed" })
  } else if (IS_CURSOR) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "read:0#rich",
      kind: "read",
      title: "Read file",
      rawInput: { _toolName: "read", path: "/repo/src/alpha.ts" },
    })
    update({ sessionUpdate: "tool_call_update", toolCallId: "read:0#rich", status: "completed" })
    update({
      sessionUpdate: "tool_call",
      toolCallId: "exec:0#rich",
      kind: "execute",
      title: "Ran bun test",
      rawInput: { _toolName: "shell", command: "bun test" },
    })
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exec:0#rich",
      status: "completed",
      rawOutput: { stdout: "12 pass", stderr: "", exitCode: 0 },
    })
    update({
      sessionUpdate: "tool_call",
      toolCallId: "write:0#rich",
      kind: "edit",
      title: "Wrote /repo/src/new.ts",
      rawInput: { _toolName: "write", path: "/repo/src/new.ts" },
      content: [{ type: "diff", path: "/repo/src/new.ts", oldText: null, newText: "export const created = true\n" }],
    })
    update({ sessionUpdate: "tool_call_update", toolCallId: "write:0#rich", status: "completed" })
  } else if (IS_COPILOT) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "read:0#rich",
      kind: "read",
      title: "View file",
      rawInput: { path: "/repo/src/alpha.ts", view_range: [1, 20] },
      _meta: { "github.com/copilot": { toolName: "view" } },
    })
    update({ sessionUpdate: "tool_call_update", toolCallId: "read:0#rich", status: "completed" })
    update({
      sessionUpdate: "tool_call",
      toolCallId: "exec:0#rich",
      kind: "execute",
      title: "Ran bun test",
      rawInput: { command: "bun test" },
      _meta: { "github.com/copilot": { toolName: "bash" } },
    })
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "exec:0#rich",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "12 pass\n0 fail" } }],
    })
    update({
      sessionUpdate: "tool_call",
      toolCallId: "edit:0#rich",
      kind: "edit",
      title: "Edited /repo/src/alpha.ts",
      rawInput: { path: "/repo/src/alpha.ts", old_str: "alpha = 1", new_str: "alpha = 2" },
      _meta: { "github.com/copilot": { toolName: "edit" } },
    })
    update({ sessionUpdate: "tool_call_update", toolCallId: "edit:0#rich", status: "completed" })
  }
  emitDialectSubagents(sessionId)
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } })
  emitUsageUpdate(31700, 262000, 31638, 40, 31494)
  finishPrompt("end_turn")
}

// The `rich` prompt streams the full real-wire shape set: inferenceToolName
// meta, shell previews, diff content blocks, terminal_exit exits, command
// metadata, and a cancelled call — the fields the lane surfaces natively.
const scriptRich = async (text: string) => {
  if (IS_CUSTOM_VENDOR_DIALECT) return scriptRichCustomDialect(text)
  update({ sessionUpdate: "session_info_update", title: text })
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reading the repo first. " } })
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Then editing." } })
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: "read:0#rich",
      kind: "read",
      title: "Read file",
      rawInput: { file_path: "/repo/src/alpha.ts" },
      _meta: { "cognition.ai/inferenceToolName": "read" },
    },
  )
  update({ sessionUpdate: "tool_call_update", toolCallId: "read:0#rich", status: "completed" })
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: "read:1#rich",
      kind: "read",
      title: "Read file",
      rawInput: { file_path: "/repo/src/beta.ts" },
      _meta: { "cognition.ai/inferenceToolName": "read" },
    },
  )
  update({ sessionUpdate: "tool_call_update", toolCallId: "read:1#rich", status: "completed" })
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: "exec:0#rich",
      kind: "execute",
      title: "Ran bun test",
      rawInput: { command: "bun test" },
      content: [
        {
          type: "content",
          content: { type: "resource", resource: { mimeType: "text/x-shellscript", text: "bun test", uri: "tool://preview" } },
          _meta: { "cognition.ai/preview_is_shell_command": true },
        },
      ],
      _meta: {
        "cognition.ai/inferenceToolName": "exec",
        "cognition.ai/commandNames": ["bun"],
        "cognition.ai/timeoutMs": 120000,
      },
    },
  )
  update(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "exec:0#rich",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "bun test v1.4.2\n\n 12 pass\n 0 fail" } }],
      _meta: {
        "cognition.ai/inferenceToolName": "exec",
        "cognition.ai/cwd": "/repo",
        terminal_exit: { terminal_id: "a1b2c3", exit_code: 0, signal: null },
      },
    },
  )
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: "exec:1#rich",
      kind: "execute",
      title: "Ran rm -rf dist",
      rawInput: { command: "rm -rf dist" },
      _meta: { "cognition.ai/inferenceToolName": "exec", "cognition.ai/commandNames": ["rm"] },
    },
  )
  update(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "exec:1#rich",
      status: "failed",
      _meta: { "cognition.ai/inferenceToolName": "exec", "cognition.ai/canceled": true },
    },
  )
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: "edit:0#rich",
      kind: "edit",
      title: "Edited /repo/src/alpha.ts",
      rawInput: { file_path: "/repo/src/alpha.ts", old_string: "alpha = 1", new_string: "alpha = 2" },
      content: [{ type: "diff", path: "/repo/src/alpha.ts", oldText: "export const alpha = 1", newText: "export const alpha = 2" }],
      _meta: { "cognition.ai/inferenceToolName": "edit" },
    },
  )
  update({ sessionUpdate: "tool_call_update", toolCallId: "edit:0#rich", status: "completed" })
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: "write:0#rich",
      kind: "edit",
      title: "Wrote /repo/src/new.ts",
      rawInput: { file_path: "/repo/src/new.ts" },
      content: [{ type: "diff", path: "/repo/src/new.ts", newText: "export const created = true\n" }],
      _meta: { "cognition.ai/inferenceToolName": "write" },
    },
  )
  update({ sessionUpdate: "tool_call_update", toolCallId: "write:0#rich", status: "completed" })
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: "sub:0#rich",
      kind: "execute",
      title: "Run subagent",
      _meta: {
        "cognition.ai/inferenceToolName": "run_subagent",
        "cognition.ai/subagent_started": {
          agentId: "ag-scout",
          title: "Scout the repo",
          task: "map src/ layout",
          model: "SWE-2",
          isBackground: true,
        },
      },
    },
  )
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId: "sub:1#rich",
      kind: "execute",
      title: "Run subagent",
      _meta: {
        "cognition.ai/inferenceToolName": "run_subagent",
        "cognition.ai/subagent_started": { agentId: "ag-docs", title: "Read docs", task: "summarize readme" },
      },
    },
  )
  update(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "sub:0#rich",
      status: "completed",
      _meta: {
        "cognition.ai/subagent_completed": { agentId: "ag-scout", success: true, summary: "3 modules mapped" },
      },
    },
  )
  update(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "sub:1#rich",
      status: "failed",
      _meta: {
        "cognition.ai/subagent_completed": { agentId: "ag-docs", success: false, summary: "readme missing" },
      },
    },
  )
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } })
  update({
    sessionUpdate: "usage_update",
    used: 31700,
    size: 262000,
    _meta: {
      "cognition.ai/inputTokens": 31638,
      "cognition.ai/outputTokens": 40,
      "cognition.ai/cachedReadTokens": 31494,
      "cognition.ai/totalCreditCost": 0.42,
      "cognition.ai/totalAcuCost": 1.7,
      "cognition.ai/responseDimensions": [
        {
          uid: "input_tokens",
          groupTitle: "Token Usage",
          label: "Input tokens",
          kind: { type: "cumulativeMetric", value: 31638, prefix: "", tail: " token", pluralTail: " tokens" },
        },
      ],
    },
  })
  out({
    jsonrpc: "2.0",
    method: "_cognition.ai/turn_stats",
    params: {
      sessionId,
      turnClientMessageId: "cm-rich-1",
      turnRequestId: "req-rich-1",
      responseDimensions: [
        { uid: "model", groupTitle: "Response Statistics", label: "Model", kind: { type: "metric", value: "SWE-2 Max" } },
      ],
    },
  })
  out({
    jsonrpc: "2.0",
    method: "_cognition.ai/agent_stopped",
    params: {
      sessionId,
      cause: "complete",
      stats: {
        toolCalls: 6,
        filesChanged: 2,
        commandsRun: 2,
        inputTokens: 31638,
        outputTokens: 40,
        ttftMs: 118,
        tokensPerSec: 512.5,
        totalTimeMs: 2340,
        requestId: "req-rich-1",
        modelLabel: "SWE-2 Max",
      },
    },
  })
  finishPrompt("end_turn")
}

interface ReplayRound {
  notifications: Record<string, unknown>[]
  afterResponse: Record<string, unknown>[]
  response?: Rpc
}
let replayRounds: Map<string, ReplayRound[]> | undefined
const replayRelease = process.env.FAKE_ACP_REPLAY_RELEASE

const loadReplay = () => {
  replayRounds = new Map()
  if (!REPLAY || !existsSync(REPLAY)) return
  let current: ReplayRound | undefined
  let sendId: number | string | undefined
  for (const line of readFileSync(REPLAY, "utf8").split("\n")) {
    if (!line.trim()) continue
    const frame = JSON.parse(line) as { direction: string; msg: Rpc }
    if (frame.direction === "send") {
      current = { notifications: [], afterResponse: [] }
      sendId = frame.msg.id
      const list = replayRounds.get(frame.msg.method ?? "") ?? []
      list.push(current)
      replayRounds.set(frame.msg.method ?? "", list)
      continue
    }
    if (!current) continue
    const isResponse = frame.msg.id !== undefined && frame.msg.id === sendId && (frame.msg.result !== undefined || frame.msg.error !== undefined)
    if (isResponse) current.response = frame.msg
    else if (replayRelease !== undefined && current.response !== undefined) current.afterResponse.push(frame.msg as Record<string, unknown>)
    else current.notifications.push(frame.msg as Record<string, unknown>)
  }
}

const replayRound = (method: string, id: number | string, params?: Record<string, unknown>): boolean => {
  const round = replayRounds?.get(method)?.shift()
  if (!round) return false
  if (method === "session/load" && typeof params?.sessionId === "string") sessionId = params.sessionId
  const named = (round.response?.result as { sessionId?: unknown } | undefined)?.sessionId
  if (method === "session/new" && typeof named === "string" && named) sessionId = named
  const roundSession = sessionId
  const send = (note: Record<string, unknown>): void => {
    const noteParams = (note as Rpc).params
    if (noteParams && typeof noteParams === "object" && "sessionId" in noteParams && roundSession) {
      noteParams.sessionId = roundSession
    }
    out(note)
  }
  round.notifications.forEach(send)
  if (round.response) {
    // The recorded error rides the wire verbatim — code and data
    // (errorKind/user_message/lockHolderPid) are part of the contract under
    // test, so nothing is rewritten to the -32602 default (REQ-ERRDATA-01).
    if (round.response.error) out({ jsonrpc: "2.0", id, error: round.response.error })
    else respond(id, round.response.result)
  }
  if (replayRelease !== undefined && round.afterResponse.length > 0) {
    void (async () => {
      for (let i = 0; i < 600 && !existsSync(replayRelease); i++) await sleep(5)
      if (existsSync(replayRelease)) round.afterResponse.forEach(send)
    })()
  }
  return true
}

// FAKE_ACP_SET_REMOVE: comma-separated `triggerId:removedId` pairs — when a
// session/set_config_option write targets `triggerId`, the foreign side
// drops every `removedId` facet out of that session's catalog entirely (the
// write's own complete response and every later read no longer carry it).
// e.g. "model:thought_level,model:mode" — a model change collapses the
// effort and mode facets, the ACP v1 complete-list response proves removal.
const SET_REMOVE = new Map<string, Set<string>>(
  (process.env.FAKE_ACP_SET_REMOVE ?? "")
    .split(",")
    .map((pair) => pair.trim())
    .filter((pair) => pair.includes(":"))
    .reduce((entries, pair) => {
      const [trigger, removed] = pair.split(":")
      const list = entries.find(([key]) => key === trigger)
      if (list === undefined) entries.push([trigger!, new Set([removed!])])
      else list[1].add(removed!)
      return entries
    }, [] as [string, Set<string>][]),
)

// FAKE_ACP_SET_RESULT: comma-separated `configId:appliedValue` pairs — the
// write is answered with `appliedValue` as the facet's own currentValue
// instead of the requested one: a server-side canonicalization or
// misconfirmation the complete response reports honestly. e.g.
// "model:swe-2-low" — a model write applies swe-2-low.
const SET_RESULT = new Map<string, string>(
  (process.env.FAKE_ACP_SET_RESULT ?? "")
    .split(",")
    .map((pair) => pair.trim())
    .filter((pair) => pair.includes(":"))
    .map((pair) => {
      const [configId, applied] = pair.split(":")
      return [configId!, applied!] as [string, string]
    }),
)

// FAKE_ACP_SET_RESULT_ONCE: comma-separated `configId:appliedValue` pairs —
// like SET_RESULT but each pair answers `appliedValue` only for the FIRST
// write to that configId in this process; later writes apply what was asked.
// A one-shot server-side canonicalization — the honest tool for a partial
// in-place write that must not poison the fallback mint's own init writes.
const setResultOnceSpent = new Set<string>()
const SET_RESULT_ONCE = new Map<string, string>(
  (process.env.FAKE_ACP_SET_RESULT_ONCE ?? "")
    .split(",")
    .map((pair) => pair.trim())
    .filter((pair) => pair.includes(":"))
    .map((pair) => {
      const [configId, applied] = pair.split(":")
      return [configId!, applied!] as [string, string]
    }),
)

// FAKE_ACP_SET_FAIL_ONCE: the first session/set_config_option call in
// this process errors once, then writes normally — a transient
// bookkeeping failure the caller's one retry is expected to absorb.
let setFailOnceSpent = false

// FAKE_ACP_SET_MODE_ACK: session/set_mode still applies the mode (and its
// notifications) but answers `{}` — the normative ACP v1
// SetSessionModeResponse the pinned claude adapter actually sends. The
// applied state arrives on the emitted updates, not the response body.
// FAKE_ACP_UNSUPPORTED_SET_MODE: session/set_mode answers -32601 "method
// not found" — the proven unsupported-method shape that lets a caller's
// configOption mirror fallback engage; session/set_config_option stays
// healthy so the mirror's single retry can land.
const MODEL_THINKING = process.env.FAKE_ACP_MODEL_THINKING === undefined
  ? undefined
  : (JSON.parse(process.env.FAKE_ACP_MODEL_THINKING) as Record<
      string,
      | null
      | {
          readonly optionId?: string
          readonly currentValue?: string
          readonly options?: readonly Record<string, unknown>[]
        }
    >)

const setConfigValue = (id: number | string, configId: string, value: string | boolean, sid: string, ackOnly = false) => {
  if (SCENARIO === "wire-errors") {
    respondError(id, "ERR_SET raw", {
      "cognition.ai/errorKind": "ServerError",
      retryable: true,
      user_message: "Devin backend hiccup — retry in a moment",
    })
    return
  }
  if (REJECT_SET || REJECT_CONFIG.has(configId)) {
    respondError(id, `fake rejects ${configId}=${value}`)
    return
  }
  if (process.env.FAKE_ACP_SET_FAIL_ONCE !== undefined && !setFailOnceSpent) {
    setFailOnceSpent = true
    respondError(id, `fake transient failure on ${configId}=${value}`, undefined, -32603)
    return
  }
  if (configId === "mode" && process.env.FAKE_ACP_MODE_RESULT !== undefined) value = process.env.FAKE_ACP_MODE_RESULT
  const onceValue = SET_RESULT_ONCE.get(configId)
  const appliedValue = onceValue !== undefined && !setResultOnceSpent.has(configId)
    ? (setResultOnceSpent.add(configId), onceValue)
    : (SET_RESULT.get(configId) ?? value)
  let target = configFor(sid).map((o) => (o.id === configId ? { ...o, currentValue: appliedValue } : o))
  // Antigravity 1.4.3 / agy acp 1.5.22 re-advertises or omits the effort facet per active model.
  const hasModelThinking =
    configId === "model" && typeof appliedValue === "string" && MODEL_THINKING !== undefined && Object.hasOwn(MODEL_THINKING, appliedValue)
  if (hasModelThinking) {
    const modelThinking = MODEL_THINKING[appliedValue]
    if (modelThinking === null) {
      target = target.filter((o) => o.id !== "thinking_level" && o.id !== "thought_level" && o.category !== "thought_level")
    } else if (modelThinking !== undefined) {
      const targetOptionId = modelThinking.optionId ?? "thinking_level"
      const matchesEffort = (o: Record<string, unknown>): boolean => o.id === targetOptionId || o.category === "thought_level"
      if (target.some(matchesEffort)) {
        target = target.map((o) =>
          matchesEffort(o)
            ? {
                ...o,
                ...(modelThinking.currentValue === undefined ? {} : { currentValue: modelThinking.currentValue }),
                ...(modelThinking.options === undefined ? {} : { options: [...modelThinking.options] }),
              }
            : o,
        )
      } else {
        target = [
          ...target,
          {
            id: targetOptionId,
            name: "Thought Level",
            category: "thought_level",
            type: "select",
            ...(modelThinking.currentValue === undefined ? {} : { currentValue: modelThinking.currentValue }),
            ...(modelThinking.options === undefined ? {} : { options: [...modelThinking.options] }),
          },
        ]
      }
    }
  }
  const dropped = SET_REMOVE.get(configId)
  if (dropped !== undefined) target = target.filter((o) => !dropped.has(String(o.id)))
  if (sid === "") configOptions = target
  else sessionConfigs.set(sid, target)
  if (SCENARIO === "recovery" && sid !== "") {
    mutateRecovery(sid, (session) => {
      session.config = target
    })
  }
  const tag = sid === "" ? sessionId : sid
  update({ sessionUpdate: "config_option_update", configOptions: target }, tag)
  if (configId === "mode" && typeof appliedValue === "string") update({ sessionUpdate: "current_mode_update", currentModeId: appliedValue }, tag)
  respond(id, ackOnly ? {} : { configOptions: target })
}

// Freebuff request-_meta selection (the worker's own keys): bound at
// session/new|load onto the session's config copy — unadvertised rows and
// effort choices refuse the same way the worker's gates do. Returns the
// refusal wire message, or undefined when the selection applied.
const applyFreebuffSelection = (sid: string, params: unknown): string | undefined => {
  const selMeta = (params as { _meta?: unknown } | undefined)?._meta as Record<string, unknown> | undefined
  const rawModel = typeof selMeta?.["freebuff/model"] === "string" ? selMeta["freebuff/model"] : undefined
  const selEffort = typeof selMeta?.["freebuff/effort"] === "string" ? selMeta["freebuff/effort"] : undefined
  if (rawModel === undefined && selEffort === undefined) return undefined
  if (!sessionConfigs.has(sid)) sessionConfigs.set(sid, configOptions.map((o) => ({ ...o })))
  const key = rawModel?.startsWith("freebuff-native/") ? rawModel.slice("freebuff-native/".length) : rawModel
  const cfg = sessionConfigs.get(sid)!
  const modelOpt = cfg.find((o) => o.id === "model")
  const advertised = key === undefined || ((modelOpt?.options ?? []) as Array<{ value?: unknown }>).some((choice) => choice.value === key)
  if (!advertised) return `freebuff-model-ineligible: ${JSON.stringify(key)} is not an open selectable catalog row`
  if (key !== undefined && modelOpt !== undefined) modelOpt.currentValue = key
  if (selEffort === undefined) return undefined
  const effortOpt = cfg.find((o) => o.id === "effort")
  const offered = ((effortOpt?.options ?? []) as Array<{ value?: unknown }>).some((choice) => choice.value === selEffort)
  if (!offered) return `freebuff-effort-ineligible: ${JSON.stringify(selEffort)} is not an effort choice of the selected model`
  if (effortOpt !== undefined) effortOpt.currentValue = selEffort
  return undefined
}

const agentCapabilitiesForInit = (): Record<string, unknown> => {
  if (process.env.FAKE_ACP_INIT_CAPS !== undefined) {
    return JSON.parse(process.env.FAKE_ACP_INIT_CAPS) as Record<string, unknown>
  }
  return {
    loadSession: true,
    promptCapabilities: { embeddedContext: true },
    ...(NATIVE_COMPACT ? { compaction: true, sessionCapabilities: { compaction: {} } } : {}),
  }
}

const agentInfoForDialect = (): Record<string, unknown> => {
  if (IS_AGY_CLI) return { name: "agy-acp", title: "Antigravity CLI", version: "1.5.26" }
  if (IS_AGY_PAR) return { name: "agy-acp-server", title: "Antigravity Managed Server", version: "1.4.3" }
  if (IS_ANTIGRAVITY) return { name: "antigravity-acp", title: "Antigravity", version: "0.0.0-agy" }
  if (IS_CLAUDE_ACP) return { name: "claude-agent-acp", title: "Claude Agent ACP", version: "0.115.1" }
  if (IS_CURSOR) return { name: "cursor-agent-acp", title: "Cursor", version: "2026.12.04" }
  if (IS_COPILOT_LS) return { name: "copilot-language-server", title: "GitHub Copilot Language Server", version: "1.578.0" }
  if (IS_COPILOT) return { name: "github-copilot-acp", title: "GitHub Copilot", version: "1.0.122" }
  return { name: "fake-devin", title: "Fake Devin", version: "0.0.0-fake" }
}

const onRequest = async (msg: Rpc) => {
  const { id, method, params } = msg
  if (id === undefined) return
  switch (method) {
    case "initialize":
      // FAKE_ACP_SILENT_INIT=1 — accept the handshake frame but never answer;
      // exercises the view's 30s spawn deadline.
      if (process.env.FAKE_ACP_SILENT_INIT === "1") return
      if (process.env.FAKE_ACP_INIT_MALFORMED === "1") {
        // A successful JSON-RPC result with wrong-typed facts — the wire
        // seam must report what arrived as sparse typed data, never crash
        // or invent the missing fields.
        respond(id, { protocolVersion: "one", agentCapabilities: "nope", authMethods: 42, agentInfo: null })
        return
      }
      // FAKE_ACP_INIT_DELAY_MS — answer the handshake after a bounded
      // delay so a spawn can land past a composition's startup deadline;
      // the `exit` marker makes the late-arriving close observable.
      if (INIT_DELAY_MS > 0) await sleep(INIT_DELAY_MS)
      respond(
        id,
        IS_ANTIGRAVITY
          ? {
            protocolVersion: 1,
            agentCapabilities: agentCapabilitiesForInit(),
            agentInfo: agentInfoForDialect(),
            // Recorded in the WF-11 initialize frame.
            authMethods: [
              { id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" },
              { id: "oauth-business", name: "Log in with Gemini Enterprise", description: "Log in with your Gemini Enterprise account" },
              { id: "gemini-api-key", name: "Gemini API key", description: "Use an API key with Gemini Developer API" },
              { id: "agent-platform", name: "Gemini Enterprise Agent Platform", description: "Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials or an API key" },
            ],
          }
          : {
            protocolVersion: 1,
            agentCapabilities: agentCapabilitiesForInit(),
            agentInfo: agentInfoForDialect(),
            authMethods: [],
            ...(process.env.FAKE_ACP_INIT_META === undefined
              ? {}
              : { _meta: JSON.parse(process.env.FAKE_ACP_INIT_META) as Record<string, unknown> }),
          },
      )
      noise("this is not json {{{ — the client must ignore it")
      return
    case "session/close":
      if (process.env.FAKE_ACP_CLOSE_NOT_FOUND === "1") respondError(id, "Session not found", undefined, -32002)
      else respond(id, process.env.FAKE_ACP_CLOSE_MALFORMED === "1" ? [] : {})
      return
    case "session/list": {
      if (replayRounds && replayRound(method ?? "", id, params)) return
      if (SCENARIO === "wire-errors" && listCalls++ === 0) {
        respondError(id, "ERR_RATELIMIT raw", {
          "cognition.ai/errorKind": "RateLimited",
          retryable: true,
          user_message: "Devin rate limit reached — retry shortly",
        })
        return
      }
      if (process.env.FAKE_ACP_LIST_ERROR) {
        respondError(id, "fake cannot list sessions")
        return
      }
      const listDelay = Number(process.env.FAKE_ACP_LIST_DELAY_MS ?? "0")
      if (listDelay > 0) await sleep(listDelay)
      const page = IS_ANTIGRAVITY || IS_CUSTOM_VENDOR_DIALECT ? sessionsPage().map((row) => stripTopMeta(row)) : sessionsPage()
      const cursor = typeof params?.cursor === "string" ? params.cursor : undefined
      // Two finite pages: the first half rides page one behind nextCursor,
      // the second half answers cursor-page-2 with no further cursor. An
      // unknown cursor answers an empty page — degenerate wires must still
      // terminate the client's follow loop. FAKE_ACP_LIST_LOOP=1 makes page
      // two echo its own cursor to exercise the repeated-cursor guard.
      const mid = Math.ceil(page.length / 2)
      if (cursor === undefined) {
        const first = page.slice(0, mid)
        respond(id, first.length ? { sessions: first, nextCursor: "cursor-page-2" } : { sessions: [] })
      } else if (cursor === "cursor-page-2") {
        const rest = page.slice(mid)
        respond(id, process.env.FAKE_ACP_LIST_LOOP ? { sessions: rest, nextCursor: "cursor-page-2" } : { sessions: rest })
      } else {
        respond(id, { sessions: [] })
      }
      return
    }
    case "session/new": {
      if (replayRounds && replayRound(method, id, params)) return
      if (
        process.env.FAKE_ACP_AUTH_REQUIRED === "1" ||
        (IS_AGY_PAR && AGY_PAR_GEMINI_HOME !== undefined && AGY_PAR_GEMINI_HOME !== "" && existsSync(join(AGY_PAR_GEMINI_HOME, "auth-required"))) ||
        (IS_AGY_CLI && AGY_CLI_GEMINI_DIR !== undefined && AGY_CLI_GEMINI_DIR !== "" && existsSync(join(AGY_CLI_GEMINI_DIR, "auth-required")))
      ) {
        respondError(
          id,
          "Authentication required",
          { message: "Sign in to continue — run the agent's login flow, then retry." },
          -32000,
        )
        return
      }
      if (SCENARIO === "wire-errors" && newCalls++ === 0) {
        respondError(id, "ERR_AUTH raw", {
          "cognition.ai/errorKind": process.env.FAKE_ACP_AUTH_KIND ?? "Unauthenticated",
          user_message: "Devin credentials expired",
        })
        return
      }
      if (process.env.FAKE_ACP_NEW_ERROR) {
        respondError(id, "fake cannot create a session")
        return
      }
      const newRelease = process.env.FAKE_ACP_NEW_RELEASE
      for (let count = 0; newRelease !== undefined && !existsSync(newRelease) && count < 600; count++) await sleep(5)
      sessionCounter += 1
      sessionId = `fake-session-${process.env.FAKE_ACP_SESSION_PREFIX ?? process.pid}-${sessionCounter}`
      // The vendor catalog can change between sessions: re-read the file
      // each session/new so a rewritten config is a new wire truth.
      if (configPath !== undefined && existsSync(configPath)) {
        configOptions = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>[]
      }
      sessionConfigs.set(sessionId, configOptions.map((o) => ({ ...o })))
      if (IS_FREEBUFF) {
        const refusal = applyFreebuffSelection(sessionId, params)
        if (refusal !== undefined) {
          respondError(id, refusal)
          return
        }
      }
      if (SCENARIO === "recovery") {
        // The trajectory record is born at session/new: a respawned fake
        // answers loads only for sessions a previous process durably
        // recorded — never a fabricated or guessed trajectory.
        const created: RecoverySession = { cwd: String(params?.cwd ?? ""), config: configFor(sessionId), frames: [], turns: 0 }
        recoveryMem.set(sessionId, created)
        const store = readRecoveryStore()
        store.sessions[sessionId] = created
        writeRecoveryStore(store)
      }
      if (process.env.FAKE_ACP_FS_ON_NEW !== undefined && process.env.FAKE_ACP_FS_ON_NEW !== "") {
        const preResp = await sendServerRpc("fs/read_text_file", {
          sessionId,
          path: process.env.FAKE_ACP_FS_ON_NEW,
        })
        log("out", { event: "fs-on-new", sessionId, result: preResp.result, error: preResp.error })
      }
      respond(id, { sessionId, ...modesFor(configFor(sessionId)), configOptions: configFor(sessionId), ...(VENDOR_MODELS === undefined ? {} : { models: VENDOR_MODELS }) })
      reportConfig(sessionId, configFor(sessionId))
      return
    }
    case "session/resume": {
      const resumeSid = typeof params?.sessionId === "string" ? params.sessionId : ""
      if (!sessionConfigs.has(resumeSid)) {
        respondError(id, "Session not found", { sessionId: resumeSid }, -32002)
        return
      }
      respond(id, { ...modesFor(configFor(resumeSid)), configOptions: configFor(resumeSid) })
      return
    }
    case "session/load": {
      if (SCENARIO === "retry") {
        const target = String(params?.sessionId ?? "")
        const accepted = retryAccepted.get(target)
        if (accepted !== undefined) update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: accepted } }, target)
        const attempt = (loadAttempts.get(target) ?? 0) + 1
        loadAttempts.set(target, attempt)
        if (attempt <= Number(process.env.FAKE_ACP_RETRY_LOAD_FAILURES ?? "0")) {
          respondError(id, "test admission rejected before execution", { "cognition.ai/errorKind": "RateLimited", retryable: true }, -32099)
          return
        }
      }
      if (replayRounds && replayRound(method, id, params)) return
      // FB-04 S1/S2: the real refused-continuation wire order. A
      // session_info_update carrying the server-reported stop facts on
      // `_meta["freebuff/session"]` (src/freebuff-worker.ts emitStopObservation,
      // sessionObservation field order), then a terminal load error with the
      // worker's own code (-32000) and refinement ({ failureClass: "refusal" }).
      if (SCENARIO === "load-refuse-stop") {
        const target = String(params?.sessionId ?? "")
        const stop = envJson("FAKE_ACP_LOAD_REFUSE_STOP")
        if (stop !== undefined) {
          update({ sessionUpdate: "session_info_update", _meta: { "freebuff/session": stop } }, target)
        }
        respondError(
          id,
          "freebuff-conversation-context-unavailable: the re-bound instance is no longer live",
          { failureClass: "refusal" },
          -32000,
        )
        return
      }
      if (SCENARIO === "wire-errors") {
        respondError(id, "session is locked by a live client (pid 4242)")
        return
      }
      if (SCENARIO === "load-error") {
        const target = String(params?.sessionId ?? "")
        const attempts = (loadAttempts.get(target) ?? 0) + 1
        loadAttempts.set(target, attempts)
        if (target === "locked-ward") {
          respondError(id, "session is locked by a live client (pid 4242)")
          return
        }
        if (target === "picky-cwd" && attempts === 1) {
          respondError(id, `cwd mismatch — session was recorded under ${String(params?.cwd)}`)
          return
        }
        if (target === "deleted-ghost") {
          // A delete-between-list-and-pick can still stream a partial replay
          // before the failure lands — none of it may survive the lane's
          // restore (E24, REQ-LOCK-01). The mid-load config update and the
          // pending-tag permissions (one presented, one queued) belong to the
          // failed session: config rolls back, both wire requests answer
          // cancelled, and no card may dangle over the restored log.
          update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "GHOST fragment" } }, target)
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "GHOST partial replay" } }, target)
          update(
            {
              sessionUpdate: "config_option_update",
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  type: "select",
                  currentValue: "ghost-model",
                  options: [{ value: "ghost-model", name: "ghost-model" }],
                },
              ],
            },
            target,
          )
          requestPermission("srv-perm-ghost", "Ghost mid-load call", "rm -rf /tmp/ghost", target)
          requestPermission("srv-perm-ghost-queued", "Ghost queued call", "rm -rf /tmp/ghost-queued", target)
          respondError(id, "session not found — deleted in another client")
          return
        }
      }
      const replaced = sessionId
      sessionId = String(params?.sessionId ?? "")
      if (SCENARIO === "recovery") {
        // Reattach replays the recorded trajectory verbatim — the frames a
        // reconcile counts as evidence. An unrecorded session is an error,
        // not a fresh empty conversation.
        const recorded = recoverySession(sessionId)
        if (recorded === undefined) {
          respondError(id, `session ${sessionId} not found — no recorded trajectory`)
          return
        }
        for (const frame of recorded.frames) update(frame, sessionId)
        respond(id, { ...modesFor(recorded.config), configOptions: recorded.config, ...(VENDOR_MODELS === undefined ? {} : { models: VENDOR_MODELS }) })
        reportConfig(sessionId, recorded.config)
        return
      }
      if (SCENARIO === "sessions" || SCENARIO === "swap") sessionsReplay(sessionId)
      // The outgoing session keeps streaming while the lane rebuilds — frames
      // tagged to the replaced id must be dropped, its permission cancelled.
      if (STALE_REPLACED && replaced) {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE replaced tail" } }, replaced)
        requestPermission("srv-perm-replaced", "Replaced session tool call", "rm -rf /tmp/replaced", replaced)
      }
      // Devin re-issuing a permission mid-load on the pending tag: accepted via
      // loadingId while the lane is still unbound.
      if (LOAD_PERM) requestPermission("srv-perm-load", "Mid-load tool call", "touch /tmp/mid-load", sessionId)
      const loadDelay = Number(process.env.FAKE_ACP_LOAD_DELAY_MS ?? "0")
      if (loadDelay > 0) await sleep(loadDelay)
      // E43: death mid-load — the replay already streamed, the response never
      // arrives. One-shot so the lazily respawned engine serves the re-bind.
      if (process.env.FAKE_ACP_LOAD_DIE === "1" && !existsSync(CRASH_MARKER)) {
        appendFileSync(CRASH_MARKER, "1")
        process.stdout.uncork?.()
        process.exit(1)
      }
      if (process.env.FAKE_ACP_FS_ON_LOAD !== undefined && process.env.FAKE_ACP_FS_ON_LOAD !== "") {
        const preResp = await sendServerRpc("fs/read_text_file", {
          sessionId,
          path: process.env.FAKE_ACP_FS_ON_LOAD,
        })
        log("out", { event: "fs-on-load", sessionId, result: preResp.result, error: preResp.error })
      }
      if (IS_FREEBUFF) {
        const refusal = applyFreebuffSelection(sessionId, params)
        if (refusal !== undefined) {
          respondError(id, refusal)
          return
        }
      }
      respond(id, { ...modesFor(configFor(sessionId)), configOptions: configFor(sessionId), ...(VENDOR_MODELS === undefined ? {} : { models: VENDOR_MODELS }) })
      reportConfig(sessionId, configFor(sessionId))
      // The swap bleed: after the load resolves, Devin can still emit traffic
      // for the replaced session (fixture-real — available_commands_update for
      // mango-mangosteen arriving while cherry-random was bound). Everything
      // tagged `replaced` must drop; its permission resolves cancelled.
      if (SCENARIO === "swap" && replaced) {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE swap bleed" } }, replaced)
        update(
          {
            sessionUpdate: "config_option_update",
            configOptions: [
              { id: "model", name: "Model", type: "select", currentValue: "stale-model", options: [{ value: "stale-model", name: "stale-model" }] },
            ],
          },
          replaced,
        )
        update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "stale-cmd" }] }, replaced)
        requestPermission("srv-perm-swap-stale", "Stale swap tool call", "rm -rf /tmp/swap-stale", replaced)
      }
      return
    }
    case "session/prompt": {
      if (SCENARIO === "retry") {
        const sid = String(params?.sessionId ?? "")
        const attempt = (retryAttempts.get(sid) ?? 0) + 1
        retryAttempts.set(sid, attempt)
        if (attempt <= Number(process.env.FAKE_ACP_RETRY_FAILURES ?? "1")) {
          if (process.env.FAKE_ACP_RETRY_ACCEPTED === "1") {
            const text = (params?.prompt as { text?: string }[] | undefined)?.[0]?.text ?? ""
            retryAccepted.set(sid, text)
            update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } }, sid)
          }
          // Normally a pre-execution rejection. RETRY_ACCEPTED deliberately
          // contradicts that claim: observed acceptance must prevent a resend.
          // Production must verify its own rejection contract; the boolean hint
          // does not prove delivery. Evidence-only tests name this fake's contract.
          respondError(id, "test admission rejected before execution", {
            ...(process.env.FAKE_ACP_RETRY_KIND === "" ? {} : { "cognition.ai/errorKind": process.env.FAKE_ACP_RETRY_KIND ?? "RateLimited" }),
            retryable: process.env.FAKE_ACP_RETRY_HINT !== "0",
            ...(process.env.FAKE_ACP_RETRY_AFTER_MS === undefined ? {} : { retryAfterMs: Number(process.env.FAKE_ACP_RETRY_AFTER_MS) }),
          }, Number(process.env.FAKE_ACP_RETRY_CODE ?? "-32099"))
          return
        }
      }
      if (SCENARIO === "wire-errors") {
        respondError(id, "ERR_QUOTA raw", {
          "cognition.ai/errorKind": "QuotaExhausted",
          user_message: "Devin quota exhausted for this billing period",
        })
        return
      }
      const firstText = (params?.prompt as { text?: string }[] | undefined)?.[0]?.text ?? ""
      const rowsText = deliveredRows(firstText)
      const fsMatch = /ND-FS-OP:(\{[^\n]+\})/.exec(rowsText)
      if (fsMatch !== null) {
        const sid = String(params?.sessionId ?? sessionId)
        const spec = JSON.parse(fsMatch[1]!) as FakeFsOperation
        return scriptFsPrompt(id, sid, spec)
      }
      if (rowsText.includes("ND-TERM-OP")) {
        return scriptTermPrompt(id, String(params?.sessionId ?? sessionId))
      }
      if (SCENARIO === "jobs") {
        const sid = String(params?.sessionId ?? "")
        const turn = (jobsTurns.get(sid) ?? 0) + 1
        jobsTurns.set(sid, turn)
        jobsPending.set(sid, id)
        return scriptJobs(rowsText, sid, turn)
      }
      if (SCENARIO === "subagents-open") {
        const sid = String(params?.sessionId ?? "")
        const turn = (jobsTurns.get(sid) ?? 0) + 1
        jobsTurns.set(sid, turn)
        jobsPending.set(sid, id)
        return scriptSubagentsOpen(sid)
      }
      if (SCENARIO === "recovery") return scriptRecovery(id, params ?? {})
      // FAKE_ACP_FREEBUFF_OBS_MIDTURN=1: the observation rides a mid-turn
      // session_info_update at prompt receipt — the real worker's
      // post-admission notify — so a prompt that then errors has already
      // left lease evidence on the wire.
      if (IS_FREEBUFF && process.env.FAKE_ACP_FREEBUFF_OBS_MIDTURN === "1") {
        const obs = freebuffSessionFor()
        if (obs !== undefined) update({ sessionUpdate: "session_info_update", _meta: { "freebuff/session": obs } })
      }
      const text = rowsText.slice(0, 400)
      const overflow = rowsText.match(/ND-CONTEXT-OVERFLOW-(\d+)/)
      if (overflow) {
        respondError(id, "context overflow — prompt exceeds the selected model's bound", {
          "cognition.ai/errorKind": "ContextOverflow",
          contextLimitTokens: Number(overflow[1]),
        })
        return
      }
      pendingPromptId = id
      if (SCENARIO === "silent") return
      if (SCENARIO === "crash") {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "dying…" } })
        process.stdout.uncork?.()
        process.exit(1)
      }
      if (SCENARIO === "crash-once" && !existsSync(CRASH_MARKER)) {
        appendFileSync(CRASH_MARKER, "1")
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "dying…" } })
        process.stdout.uncork?.()
        process.exit(1)
      }
      if (SCENARIO === "permission") return scriptPermission()
      if (SCENARIO === "permission-two") return scriptPermissionTwo()
      if (SCENARIO === "permission-crash") {
        if (existsSync(CRASH_MARKER)) return scriptPermission()
        appendFileSync(CRASH_MARKER, "1")
        await scriptPermission()
        process.stdout.uncork?.()
        process.exit(1)
      }
      if (SCENARIO === "journey") return scriptJourney(text)
      if (SCENARIO === "rich") return scriptRich(text)
      if (SCENARIO === "native") return scriptNative(text)
      if (SCENARIO === "observations") return scriptObservations()
      if (SCENARIO === "permissions") return scriptPermissions(text)
      if (replayRounds) {
        if (replayRound(method, id)) {
          pendingPromptId = undefined
          return
        }
        respondError(id, "no replay round for session/prompt")
        pendingPromptId = undefined
        return
      }
      // The seeded nonce block rides the envelope's head/tail verbatim, so
      // search the whole delivered text — never the 400-char scenario slice.
      const hasBridgeEnv = Object.entries(process.env).some(
        ([key, value]) => key.startsWith("FAKE_ACP_BRIDGE_") && value !== undefined && value !== "",
      )
      if (process.env.FAKE_ACP_DISABLE_BRIDGE_AUTO !== "1" || hasBridgeEnv) {
        const bridgeNonce = firstText.match(/Correlation nonce \(send verbatim\): (\S+)/)?.[1] ?? bridgeNonces.get(String(params?.sessionId ?? ""))
        if (bridgeNonce !== undefined) {
          bridgeNonces.set(String(params?.sessionId ?? ""), bridgeNonce)
          return scriptBridge(bridgeNonce)
        }
      }
      return scriptBasic(text)
    }
    case "session/compact": {
      if (!NATIVE_COMPACT) {
        if (replayRounds && replayRound(method ?? "", id)) return
        respondError(id, `method not found: ${method}`, undefined, -32601)
        return
      }
      const sid = typeof params?.sessionId === "string" && params.sessionId !== "" ? params.sessionId : sessionId
      const compactionId = `cmp-${sid}`
      const summary = `Native ACP compaction summary for ${sid}.`
      update(
        {
          sessionUpdate: "compaction_summary_chunk",
          compactionId,
          content: { type: "text", text: summary },
        },
        sid,
      )
      update(
        {
          sessionUpdate: "compaction_update",
          compactionId,
          status: "completed",
          summary,
        },
        sid,
      )
      emitUsageUpdate(500, 262000, 400, 100, 50, sid)
      respond(id, { summary })
      return
    }
    case "session/set_mode":
      if (process.env.FAKE_ACP_UNSUPPORTED_SET_MODE === "1") {
        return respondError(id, "method not found: session/set_mode", undefined, -32601)
      }
      return setConfigValue(id, "mode", String(params?.modeId ?? ""), String(params?.sessionId ?? ""), process.env.FAKE_ACP_SET_MODE_ACK === "1")
    case "session/set_config_option": {
      const value = params?.value
      return setConfigValue(
        id,
        String(params?.configId ?? ""),
        typeof value === "string" || typeof value === "boolean" ? value : String(value ?? ""),
        String(params?.sessionId ?? ""),
      )
    }
    default:
      if (replayRounds && replayRound(method ?? "", id)) return
      respondError(id, `fake-devin does not implement ${method}`)
  }
}

interface FakeFsOperation {
  readonly op: "read" | "write"
  readonly path: string
  readonly content?: string
  readonly line?: number | null
  readonly limit?: number | null
  readonly sessionId?: string
  readonly holdAfterMs?: number
  readonly next?: FakeFsOperation
}

let fsReqCounter = 0
const fsWaiters = new Map<number | string, (msg: Rpc) => void>()
let termReqCounter = 0
const termWaiters = new Map<number | string, (msg: Rpc) => void>()
const fsPendingPrompts = new Map<string, number | string>()

const sendServerRpc = (method: string, params: Record<string, unknown>): Promise<Rpc> => {
  fsReqCounter += 1
  const reqId = `srv-fs-${fsReqCounter}`
  return new Promise<Rpc>((resolve) => {
    fsWaiters.set(reqId, resolve)
    out({ jsonrpc: "2.0", id: reqId, method, params })
  })
}

const runFakeFsOp = async (sid: string, spec: FakeFsOperation): Promise<void> => {
  const targetSessionId = spec.sessionId ?? sid
  const resp =
    spec.op === "read"
      ? await sendServerRpc("fs/read_text_file", {
          sessionId: targetSessionId,
          path: spec.path,
          ...(spec.line === undefined ? {} : { line: spec.line }),
          ...(spec.limit === undefined ? {} : { limit: spec.limit }),
        })
      : await sendServerRpc("fs/write_text_file", {
          sessionId: targetSessionId,
          path: spec.path,
          content: spec.content ?? "",
        })
  log("out", { event: "fs-settled", sessionId: sid, targetSessionId, op: spec.op, result: resp.result, error: resp.error })
  if (!fsPendingPrompts.has(sid)) return
  if (resp.error !== undefined) {
    update(
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `ND-FS-ERR(${resp.error.code}): ${resp.error.message} ` },
      },
      sid,
    )
  } else {
    const contentText =
      spec.op === "read"
        ? String((resp.result as { content?: unknown } | undefined)?.content ?? "")
        : "written"
    update(
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `ND-FS-OK(${spec.op}): ${contentText} ` },
      },
      sid,
    )
  }
  if (spec.next !== undefined && fsPendingPrompts.has(sid)) {
    await runFakeFsOp(sid, spec.next)
  }
}

const sendTermRpc = (method: string, params: Record<string, unknown>): Promise<Rpc> => {
  termReqCounter += 1
  const reqId = `srv-term-${termReqCounter}`
  return new Promise<Rpc>((resolve) => {
    termWaiters.set(reqId, resolve)
    out({ jsonrpc: "2.0", id: reqId, method, params })
  })
}

const scriptTermPrompt = async (id: number | string, sid: string): Promise<void> => {
  update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "ND-TERM-OP" } }, sid)
  const created = await sendTermRpc("terminal/create", {
    sessionId: sid,
    command: "echo",
    args: ["hi"],
    env: [{ name: "ND_TERM", value: "1" }],
    cwd: "/tmp",
  })
  const createdResult = created.result as { terminalId?: unknown } | undefined
  const terminalId = typeof createdResult?.terminalId === "string" ? createdResult.terminalId : ""
  const output = await sendTermRpc("terminal/output", { sessionId: sid, terminalId })
  const exit = await sendTermRpc("terminal/wait_for_exit", { sessionId: sid, terminalId })
  const killed = await sendTermRpc("terminal/kill", { sessionId: sid, terminalId })
  const released = await sendTermRpc("terminal/release", { sessionId: sid, terminalId })
  update(
    {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `ND-TERM-RESULT ${JSON.stringify({
          created: created.result,
          output: output.result,
          exit: exit.result,
          killed: killed.result,
          released: released.result,
        })}`,
      },
    },
    sid,
  )
  respond(id, { stopReason: "end_turn" })
}

const scriptFsPrompt = async (id: number | string, sid: string, spec: FakeFsOperation): Promise<void> => {
  fsPendingPrompts.set(sid, id)
  update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: `ND-FS-OP:${JSON.stringify(spec)}` } }, sid)
  await runFakeFsOp(sid, spec)
  if (spec.holdAfterMs !== undefined && spec.holdAfterMs > 0 && fsPendingPrompts.has(sid)) {
    await sleep(spec.holdAfterMs)
  }
  const pendingId = fsPendingPrompts.get(sid)
  if (pendingId === id) {
    fsPendingPrompts.delete(sid)
    respond(id, { stopReason: "end_turn" })
  }
}

const onNotification = (msg: Rpc) => {
  if (msg.method === "session/cancel") {
    // FAKE_ACP_CANCEL_IGNORE=1: model a foreign side that drops the
    // notification entirely — the prompt stays pending forever, so the
    // driver's settle wait hits its deadline instead of resolving.
    if (process.env.FAKE_ACP_CANCEL_IGNORE === "1") {
      log("out", {
        event: "cancel-ignored",
        sessionId: msg.params?.sessionId ?? null,
      })
      return
    }
    const cancelSid = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : ""
    if (cancelSid !== "" && fsPendingPrompts.has(cancelSid)) {
      const promptId = fsPendingPrompts.get(cancelSid)!
      fsPendingPrompts.delete(cancelSid)
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-FS-CANCELLED ${cancelSid}.` } }, cancelSid)
      respond(promptId, { stopReason: "cancelled" })
      return
    }
    // `jobs` scopes cancellation to the notified sessionId: only that
    // session's held prompt settles (cancelled marker + cancelled result);
    // a cancel with nothing pending is logged and settles nothing, so the
    // journey can distinguish "cancel observed" from "turn settled".
    if (SCENARIO === "jobs" || SCENARIO === "subagents-open") {
      const sid = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : ""
      if (sid !== "" && jobsPending.has(sid)) {
        const turn = jobsTurns.get(sid) ?? 0
        jobsWakeup.get(sid)?.()
        if (SCENARIO === "jobs") {
          update(
            {
              sessionUpdate: "tool_call_update",
              toolCallId: `nd-hold-${turn}`,
              status: "cancelled",
              _meta: { "cognition.ai/inferenceToolName": "exec", "cognition.ai/canceled": true },
            },
            sid,
          )
        }
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-CANCELLED turn ${turn}.` } }, sid)
        finishJobsPrompt(sid, "cancelled")
        return
      }
      log("out", { event: "cancel-idle", sessionId: sid })
      return
    }
    if (SCENARIO === "recovery") {
      // Same per-session settle semantics as `jobs`, but the cancelled
      // frames join the durable transcript — replay of a killed-held turn
      // shows the cancel the same way a real foreign store would.
      const sid = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : ""
      if (sid !== "" && jobsPending.has(sid)) {
        const session = recoverySession(sid)
        const turn = session?.turns ?? 0
        jobsWakeup.get(sid)?.()
        recoveryUpdate(sid, {
          sessionUpdate: "tool_call_update",
          toolCallId: `call-${turn}`,
          status: "cancelled",
          _meta: { "cognition.ai/inferenceToolName": "exec", "cognition.ai/canceled": true },
        })
        recoveryUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-CANCELLED turn ${turn}.` } })
        finishJobsPrompt(sid, "cancelled")
        return
      }
      log("out", { event: "cancel-idle", sessionId: sid })
      return
    }
    if (SCENARIO === "permissions") {
      for (const ask of permAsks.values()) {
        if (ask.autorun !== undefined) clearTimeout(ask.autorun)
      }
      permAsks.clear()
      finishPrompt("cancelled")
      return
    }
    const gated = permissionWaiters.values().next().value
    if (gated !== undefined) pendingPromptId = gated
    permissionWaiters.clear()
    finishPrompt("cancelled")
    if (process.env.FAKE_ACP_LATE_PERM === "1") {
      requestPermission("srv-perm-late", "Late tool call", "echo late")
    }
  }
}

const onResponse = (msg: Rpc) => {
  if (msg.id === undefined) return
  const termWaiter = termWaiters.get(msg.id)
  if (termWaiter !== undefined) {
    termWaiters.delete(msg.id)
    termWaiter(msg)
    return
  }
  const fsWaiter = fsWaiters.get(msg.id)
  if (fsWaiter !== undefined) {
    fsWaiters.delete(msg.id)
    fsWaiter(msg)
    return
  }
  const perm = permAsks.get(msg.id)
  if (perm !== undefined) {
    permAsks.delete(msg.id)
    if (perm.autorun !== undefined) clearTimeout(perm.autorun)
    const outcome = (msg.result as { outcome?: { outcome?: unknown; optionId?: unknown } } | undefined)?.outcome
    const selected = outcome?.outcome === "selected" && typeof outcome.optionId === "string" ? outcome.optionId : undefined
    // The effect only runs on a reply selecting an allow_* option this
    // process actually offered — a client naming an option off the wire
    // never unlocks the gated action.
    const option = perm.options.find((o) => (o.optionId ?? o.id) === selected)
    const allowed = option !== undefined && typeof option.kind === "string" && option.kind.startsWith("allow")
    log("out", { event: "perm-settled", requestId: msg.id, toolCallId: perm.toolCallId, selected, allowed })
    update({ sessionUpdate: "tool_call_update", toolCallId: perm.toolCallId, status: allowed ? "completed" : "cancelled" })
    if (allowed) permEffect(perm.toolCallId, perm.command)
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ND-PERM-${allowed ? "EFFECT" : "NOEFFECT"} ${perm.toolCallId}. ` } })
    if (permAsks.size === 0) finishPrompt("end_turn")
    return
  }
  const gated = permissionWaiters.get(msg.id)
  if (gated === undefined) return
  permissionWaiters.delete(msg.id)
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Permission answered, continuing. " } })
  if (permissionWaiters.size === 0) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } })
    update({ sessionUpdate: "usage_update", used: 2200, size: 262000, _meta: { "cognition.ai/inputTokens": 2000, "cognition.ai/outputTokens": 200 } })
    respond(gated, { stopReason: "end_turn" })
    pendingPromptId = undefined
  }
}

if (REPLAY) loadReplay()

const decoder = new TextDecoder()
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  let idx = buffer.indexOf("\n")
  while (idx !== -1) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    idx = buffer.indexOf("\n")
    if (!line) continue
    let msg: Rpc
    try {
      msg = JSON.parse(line) as Rpc
    } catch {
      continue
    }
    log("in", msg)
    if (msg.method !== undefined && msg.id !== undefined) void onRequest(msg)
    else if (msg.method !== undefined) onNotification(msg)
    else if (msg.id !== undefined) onResponse(msg)
  }
}
