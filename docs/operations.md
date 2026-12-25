# Operations guide

English is canonical. See also the [Vietnamese operations guide](./operations.vi.md). Documentation tracks the live GitHub `main` branch.

This reference explains how `hmoc-steward-acp` behaves during daily operation: what registers at load, how catalog discovery governs model selection, how child sessions run and cancel, how OpenCode permissions govern foreign actions, and how sessions survive compaction and restarts.

## 1. Registration at plugin load

At startup, the plugin verifies that the OpenCode V2 host exposes its required plugin hooks and session/permission APIs. If a required host capability is missing, registration refuses and names the missing capability; missing optional hooks degrade cleanly with warnings.

Once host checks pass, the plugin registers for each active Harness (`devin`, `antigravity`, `claude-acp`, `cursor`, and `github-copilot`):

- **A native OpenCode provider:** `devin`, `antigravity`, `claude-acp`, `cursor` (Cursor / Grok Build), and `github-copilot-acp` (OpenCode's built-in `github-copilot` and `google-ai-plan` providers stay untouched). Each provider publishes `nd-delegate` plus any model rows verified during startup discovery. If another plugin already owns one provider ID, only that colliding Harness is isolated while the remaining Harnesses stay active. OpenCode's native `google-ai-plan` pilot and Steward's local ACP `antigravity/*` remain separate providers with distinct model discovery and privacy terms; see [Google AI Ultra vs Antigravity](./support.md#google-ai-ultra-vs-antigravity).
- **A `subagent`-role delegate agent:** `devin-delegate`, `antigravity-delegate`, `claude-acp-delegate`, `cursor-delegate`, and `github-copilot-delegate`.
- **Session and language hooks:** Route model prompts, retries, message history, compaction sync, and model resolution to the bound foreign ACP session.
- **Selection validation on builtin `subagent`:** Refuses deprecated or unconfigured provider namespaces with the canonical provider name.
- **Read-only onboarding and diagnostics (when host transforms are available):** Registers the pre-loaded `hmoc-steward-acp-onboarding` skill (`autoinvoke: false`), the `hmoc_steward_doctor` tool, and the `/acp-doctor [harness]` command without writing files, spawning logins, or sending external prompts.

Optional native management views—TUI `/acp-harnesses` (command `steward.acp.harnesses`, aliases `/harnesses`, `/acp`) and Psychoscript Desktop/Web GUI **Settings** > **ACP Harnesses** (`gui/plugin.toml`, contract `1.22`, requiring OpenCode `>= 2.6.0`)—keep account state synchronized bidirectionally with OpenCode `/connect`.

## 2. Model and effort selection

Model references use `provider/model` or `provider/model#variant`. The provider prefix identifies the Harness provider, and the model ID matches the ID advertised by that ACP server.

- **Published rows come from real server discovery.** Startup discovery opens one `session/new` per signed-in Harness, sends zero `session/prompt` frames, and caches the catalog only when the server returns verified session or model evidence. Explicit post-auth discovery also runs when a Harness launches through its pinned `npx` fallback.
- **Scoped cache invalidation.** Cached model rows are scoped to the Harness, resolved ACP executable, account session generation, and project directory. Changing executables or switching accounts withdraws stale rows instead of guessing; quota errors preserve the cached catalog instead of wiping it. Published model context limits also stay scoped to the active executable and sign-in epoch so stale bounds never carry across accounts or upgrades.
- **Effort appears as variants.** Advertised reasoning effort choices publish as `#variant` suffixes (for example `devin/swe-2-high#max` or Cursor / Grok Build `reasoning_effort` variants). There is no plugin-level thinking option.
- **Foreign-default route and Auto / Account default.** `nd-delegate` delegates model choice to the foreign session and makes no capability claim beyond verified evidence. When concrete models are published, `nd-delegate` is deprecated from pickers while staying resolvable for explicit refs. Verified zero-model sessions such as Free GitHub Copilot `1.0.129` keep `nd-delegate` active as **"Auto / Account default"**; unverified or absent caches display **"Foreign-default route"**.

Set `HMOC_STEWARD_STARTUP_DISCOVERY=off` to skip startup discovery for a single process.

## 3. Child sessions, continuation, and cancellation

- **Starting a child session.** Calling OpenCode's builtin `subagent` tool with `agent: "devin-delegate"`, `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, or `"github-copilot-delegate"` creates a genuine OpenCode child session. Pass `model` to pin a published model, or omit it to use the foreign session's default.
- **Concurrent execution on OpenCode `2.6.7`.** Builtin `subagent` children and pooled loopback `opencode_subagent` bridge calls run asynchronously in wake-first mode, returning `sessionID` promptly and waking the parent on completion while `opencode_subagent_cancel` handles explicit running-child aborts.
- **Turn ownership and mid-turn queueing.** Press Enter while a reply streams to queue a prompt until the turn finishes. Choose Steer on a queued prompt to interrupt the active turn and run that prompt next. Background child sessions keep running and do not block an idle parent. Turn state survives plugin reloads and provider switches.
- **Continuation.** Pass the child `sessionID` to resume the conversation. Under the same account, the driver re-attaches to the existing foreign trajectory via `session/load` when supported, or `session/resume` when the Harness prefers resume; if neither is supported, the binding stops with an explicit error instead of silently starting a new session. When the **active account has changed**, continuation instead rotates deliberately: a fresh foreign trajectory is seeded from OpenCode history under the new account and the old binding is archived as switched-out (this also applies when the old binding was left interrupted by a crash). An interrupted binding under the **same** account pauses visibly with a named reason until reconciled. A turn still running under the old account is never interrupted by a switch — a new admission during that turn is refused with a wait-for-settlement message.
- **Cancellation.** Aborting a parent or child turn sends `session/cancel` to the bound foreign session and waits for settlement before releasing the turn lock.
- **Internal Harness subagents.** When a Harness spawns its own internal child agents with verifiable parentage, Steward projects those child sessions under the OpenCode session tree so progress stays visible in the host UI and routes child permission asks onto the child session (bubbling directly to the root session even if the parent turn settles first).

## 4. Permissions and host policy

- **OpenCode rules decide.** Every foreign `session/request_permission` prompt passes through OpenCode's permission pipeline. Configured rules, per-project saved verdicts, protected credential anchors (`.env`, `.ssh`, `.aws`, and token stores), and explicit denies remain enforced, and an explicit deny always wins.
- **Interactive asking and per-project `Allow always` persistence.** Interactive `ask` rules mediate across all five Harnesses (including GitHub Copilot's `allow_all: "off"` facet). Selecting **Allow always** persists in OpenCode's native per-project permission table for clean single shell commands (saved as exact literal commands with zero wildcards) and clean web fetch origins (`https://host/*`) when OpenCode's save and auto-approval policies allow it; compound shell commands and incomplete streaming asks stay ask-once.
- **No plugin-level approval bypass.** There is no per-Harness approval bypass option; retired keys (such as permission-bypass or model/thinking keys) refuse plugin load by name.
- **Saved denies vs declined gates.** By default (`granularDenyPolicy: "explicit-only"`), plain permission rejections are one-time refusals and do not auto-persist; setting `"granularDenyPolicy": "persist-plain-reject"` opts into persisting exact per-project, per-account denials. Clearing **one** saved entry removes only that rule, while **Clear all denies** follows the active TUI/GUI scope selector: global scope removes every saved deny for that Harness across all projects and accounts, and project scope removes only that project's saved denies for that Harness (across accounts). A declined external-directory gate is different: it is a one-time host refusal, not a saved deny, and has no entry to clear.
- **Harness-owned native policies.** Unrestricted sessions—including OpenCode's default stock `.env` prompt rules—preserve the selected executable's own global-plus-project policy in the session working directory while runtime protected-anchor checks still guard sensitive files.
- **Enforce or refuse explicit host restrictions.** Host-configured capability restrictions are enforced before foreign execution or refused before sending a prompt.
- **Hosts without ask mediation are refused at load.** Forced interactive asks (for example protected-anchor and child-scope asks) are enforced by the host's permission-evaluation hook rewriting host decisions. Because that hook is required for the guarantees above, a host that does not provide it is refused during registration with a named diagnostic instead of loading with silently weakened asks. A permission card or host `allow` alone is never presented as workspace containment.
- **Honest tool settlement.** Foreign tool calls still open when a turn ends settle with an explicit missing-terminal error rather than fabricated results.

## 5. History, compaction, and restarts

- **OpenCode owns the transcript.** Messages, tool parts, diffs, and checkpoints live in OpenCode. Context hooks project host messages, system prompts, and selected skill bodies into the bound foreign session.
- **Compaction continuity.** When OpenCode compacts a session (`/compact`), compatible ACP peers synchronize in place while preserving the active agent role. When compaction runs natively in OpenCode or on a cold peer, Steward detects the compaction boundary and rotates cleanly onto a fresh foreign session seeded with the compaction summary and post-compaction turns, re-evaluating fresh host permission rules on root turns.
- **Bindings survive restarts and forks.** Persisted bindings separate owned root/child trajectories from observed foreign child sessions, and forked OpenCode sessions use advertised ACP `session/fork` when supported (or seed safely from history). Three continuation cases stay distinct: same-account reattach resumes the existing trajectory; an active-account switch rotates to a fresh seeded trajectory (never a silent substitution — the rotation is the documented account-switch behavior, and the old binding is archived); an interrupted same-account binding pauses with a named reason. Plain continuation never silently substitutes an unrelated foreign session. Upgrading from `<= 0.8.1` triggers a one-time OpenCode KV namespace cutover to `hmoc-steward-acp`, so pre-`0.9.0` bindings start fresh trajectories from OpenCode history while on-disk data auto-migrates once.

## 6. Executable options and the MCP bridge

Configure options through the guided interactive CLI (`--configure` from your local checkout or verified npm install; fails closed in non-TTY/CI shells), live in OpenCode via `/acp-harnesses` or Desktop **Settings** > **ACP Harnesses**, or declaratively in `opencode.json` (see [Easy configuration and all options](./quickstart.md#6-easy-configuration-and-all-options) and [README](../README.md#easy-configuration-and-all-options) for copy-paste presets and all CLI flags). Active configuration keys under `harnesses.<id>` in `opencode.json` (plus top-level `granularDenyPolicy`) are listed below. See [Five-vendor prerequisites and official sign-in](./support.md#five-vendor-prerequisites-and-official-sign-in) for official vendor install links, `Node >= 22` requirements for npm Claude ACP / Copilot CLI routes, and on-demand runner fallbacks (startup discovery never auto-downloads runners):

| Option | Effect |
|---|---|
| `harnesses.devin.bin` | Explicit Devin ACP executable; outranks `DEVIN_BIN`. |
| `harnesses.antigravity.bin` | Explicit Antigravity override. Resolution order: `AGY_ACP_BIN`, `harnesses.antigravity.bin`, `agy` on `PATH` or standard home locations (`agy acp`), then verified managed `agy_acp_server.{par,exe}` (`1.4.3`) fallback when `agy` is absent. |
| `harnesses["claude-acp"].bin` | Explicit Claude Agent ACP override (`CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP` outrank when env-first; separate on-demand pinned `npx` fallback `@agentclientprotocol/claude-agent-acp@0.118.1` requiring `Node >= 22`); legacy `harnesses.claude.bin` emits a startup warning and maps to `claude-acp`. |
| `harnesses.cursor.bin` | Explicit Cursor / Grok Build ACP override (`CURSOR_AGENT_BIN` / `GROK_AGENT_BIN` outrank when env-first; `harnesses["grok-build"]` and `harnesses.grok` emit a deprecation warning and map to `cursor`). Unverified auto-downloads are refused. |
| `harnesses["github-copilot"].bin` | Explicit GitHub Copilot ACP override (`COPILOT_ACP_BIN` outranks when env-first). |
| `harnesses.<id>.runtimeVariant` | `"cli" \| "language-server"` (selects local `copilot --acp` / on-demand pinned `@github/copilot@1.0.129 --acp` with `Node >= 22` vs local `copilot-language-server --acp` / on-demand `@github/copilot-language-server@1.582.0 --acp` for `github-copilot`). |
| `harnesses.<id>.bridge` | `boolean \| "same-provider" \| "same-provider-auto"`, defaulting to `true` when omitted. Controls the pooled loopback `opencode_subagent` / `opencode_subagent_cancel` MCP callback grant. |
| `granularDenyPolicy` | Top-level `"explicit-only"` (default: plain rejections are one-time) or `"persist-plain-reject"` (opt-in persistence). |

- An explicit `bin` override that fails to resolve fails alone without falling through to another binary. A fresh UI edit in `/acp-harnesses` or Desktop Settings survives per field until the corresponding declarative `opencode.json(c)` option changes; when that declarative option changes, the updated declarative value takes precedence automatically.
- With `bridge: true` (default), foreign sessions can call back into OpenCode agents across providers via builtin `subagent` with the `delegate` capability only; `"same-provider"` and `"same-provider-auto"` allow `"self"`, OpenCode native providers, and same-provider agents while refusing other foreign ACP harnesses, and `false` disables callbacks fail-closed.
- Unknown top-level and non-retired future keys inside `harnesses.<id>` log a startup warning and are ignored; active keys are `bin`, `bridge`, and `runtimeVariant`. The retired `models` key warns and is ignored; `harnesses.claude` (maps to `harnesses["claude-acp"]`), `harnesses["grok-build"]`, and `harnesses.grok` (map to `harnesses.cursor`) emit a deprecation warning and map to their canonical IDs; and known credential-shaped keys alongside retired keys (such as permission-bypass or model/thinking keys) refuse plugin load by name.

## 7. Related guides

- Installation, prerequisites, and `opencode/big-pickle` privacy guidance: [Quickstart tutorial](./quickstart.md) ([Vietnamese](./quickstart.vi.md))
- Failure diagnosis, `--diagnostics`, authentication, recovery, and platform limits: [Support and safety reference](./support.md) ([Vietnamese](./support.vi.md))
- AI-assisted setup workflow: [Agent-assisted onboarding](./agent-install.md) ([Vietnamese](./agent-install.vi.md))
- Overview and security model: [README](../README.md) · [Changelog](../CHANGELOG.md) · [Security](../SECURITY.md)
