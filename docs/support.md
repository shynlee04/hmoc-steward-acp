# Support and safety reference

English is canonical. See also the [Vietnamese support and safety reference](./support.vi.md). Documentation for `0.9.0`.

Use this reference to diagnose failures across the five supported Harnesses, export redacted compatibility diagnostics, compare OpenCode's built-in `google-ai-plan` with Steward's `antigravity/*`, understand the vendor authentication boundary, verify permission and cancellation behavior, and check platform limits.

## Quick troubleshooting

Start from the OpenCode model picker, the exact error message, and the diagnostic surfaces in [Diagnostics and doctor](#diagnostics-and-doctor).

| Symptom or error | Cause | Remedy |
|---|---|---|
| Provider lists only `nd-delegate` | Either the account authenticated without listing concrete models (shown as **Auto / Account default**, such as Free GitHub Copilot `1.0.129`), or no valid cached catalog exists because the Harness is signed out, startup discovery failed/timed out, or discovery was disabled. | If labeled **Auto / Account default**, select it directly. Otherwise verify vendor sign-in and executable resolution, confirm `HMOC_STEWARD_STARTUP_DISCOVERY` is not `off`, and restart OpenCode. |
| Launch failure naming a checked path | `harnesses.<id>.bin`, `DEVIN_BIN`, `AGY_ACP_BIN`, `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, or `COPILOT_ACP_BIN` points to a missing or non-executable path, or a command is absent from `PATH`. | Fix or unset that override so the next resolution candidate applies. Explicit overrides never fall through. |
| Antigravity refuses with no ACP server | No explicit override is set, `agy` is missing from `PATH` and standard home paths, and no verified managed `agy_acp_server.par` (macOS) or `agy_acp_server.exe` (Windows) `1.4.3` fallback is present. | Install `agy` so `agy acp` resolves by default, install the verified `1.4.3` managed fallback on macOS/Windows, or configure `AGY_ACP_BIN` / `harnesses.antigravity.bin`. |
| `Failure class: "auth"` or `signed-out` | The vendor session expired, or a delegated turn hit an authentication failure. | Sign in via vendor tooling (`devin auth login`, Antigravity CLI login, `claude auth login`, `grok login` / `cursor-agent login`, GitHub Copilot OAuth) or configure harness-scoped credentials in `/acp-harnesses` or Desktop **Settings** > **ACP Harnesses**. |
| `Failure class: "quota"` | The vendor account reached its billing or usage limit (kept separate from sign-in errors so your cached model catalog is preserved). | Check account quota; retries halt instead of looping. |
| Model reported unavailable | The requested ID is absent from the published catalog, or the `#variant` is not advertised for that model. | Choose an advertised `provider/model[#variant]`, or select `nd-delegate` for the foreign default. |
| Plugin load refused naming an option | A malformed plugin option, conflicting alias binary override, known credential-shaped key, or retired key (such as permission-bypass or model/thinking keys) inside `harnesses.<id>` (`models` and unknown future keys warn and are ignored). | Remove the named offending key from `opencode.json`. Model selection and permissions belong in OpenCode. |
| `provider-collision` | Another plugin already registered `devin`, `antigravity`, `claude-acp`, `cursor`, or `github-copilot-acp` in this workspace. | Steward isolates only the colliding Harness so the remaining four Harnesses stay active. Disable the conflicting plugin for that workspace, or run `node bin/hmoc-steward-acp.mjs --diagnostics` from your cloned checkout to attach a redacted report to the [Compatibility Conflict form](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml). |
| Child pauses on continuation | The Harness supports neither `session/load` reattach nor `session/resume`, or the binding was left interrupted under the current account (crashed creation admission or unacknowledged turn). | For reattach limits, start a new child session. For an interrupted binding, continue under the same account until it reconciles, or switch the active account to rotate onto a fresh seeded trajectory. |

## Diagnostics and doctor

Use these read-only diagnostic surfaces to inspect your environment without mutating config files, triggering vendor logins, or sending external prompts:

- **CLI diagnostics (`node bin/hmoc-steward-acp.mjs --diagnostics` or `--diagnostics --json` from your cloned checkout):** Automatically redacts home paths, tokens, and secrets, separates normal local states (missing CLI, signed out, quota, user denial) from real host or ACP compatibility conflicts, and generates a prefilled [Compatibility Conflict issue link](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml) only when a true compatibility conflict is detected.
- **In-session `hmoc_steward_doctor` tool:** Preferred inside an active OpenCode session when you need the full redacted JSON report immediately (pass `{}` for all active Harnesses or `{ "harness": "<id>" }` for one).
- **In-session `/acp-doctor [harness]` command:** Emits a bounded, redacted one-line summary and queues the full redacted Markdown report into synthetic session context with `resume: false`. It does not automatically trigger a model reply, and the host UI may show only the one-line summary until the next turn; run `hmoc_steward_doctor` or `node bin/hmoc-steward-acp.mjs --diagnostics` when you need the full report immediately.

## Google AI Ultra vs Antigravity

OpenCode's built-in `google-ai-plan` provider and Steward's Antigravity ACP provider (`antigravity/*`) are separate integration paths with different setup, model discovery, and data-use terms.

| Aspect | OpenCode built-in `google-ai-plan` | Steward Antigravity ACP (`antigravity/*`) |
|---|---|---|
| **Connection** | Built directly into OpenCode via `/connect` (**Google AI Ultra plan** -> **Sign in with Google (AI Ultra)**); no plugin needed. | Runs through `hmoc-steward-acp` via your local `agy acp` CLI or configured Antigravity ACP server (`AGY_ACP_BIN`, `harnesses.antigravity.bin`, or verified managed `1.4.3` fallback on macOS/Windows). |
| **Account eligibility & status** | Documented by OpenCode as a **pilot** requiring an eligible Google AI Ultra plan. Includes a monthly allowance shared across Gemini models, separate from limits in other Google apps. | Uses your Antigravity CLI or ACP authentication (`agy` sign-in, Google Workspace/enterprise or Google Cloud `AGY_ADC_AUTH` where supported, ACP `authenticate`, `/connect`, or `GEMINI_API_KEY`). Eligible plans depend on Google's current Antigravity terms. |
| **Available models** | Serves a Gemini-only subset on Google's per-user quota endpoint; run `/models` after `/connect` to see the current list. | Publishes only the models and effort variants your authenticated local Antigravity ACP server advertises (may include non-Gemini models when exposed by your account and server). |
| **Privacy & data terms** | Requests follow Google's [Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services): Google logs prompts, code, tool calls, and responses to improve its models, including through human review. OpenCode recommends a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) if you need Google's paid API data terms. | Consumer Antigravity CLI usage allows Google to collect and use Interactions data under the [Antigravity CLI Terms of Service & Data Use](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#terms-of-service--data-use) (see [Legal & Privacy Links](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#legal--privacy-links) in the official CLI README) and [Google Privacy Policy](https://policies.google.com/privacy) unless you opt out in your Antigravity settings. Business, Google Workspace, Google Cloud (`AGY_ADC_AUTH`), and enterprise sessions follow their separate organizational terms. |

**How to choose:**

- Choose OpenCode's built-in `google-ai-plan` if you have an eligible Google AI Ultra plan, want zero plugin setup, only need Gemini models, and accept Google's Unpaid Services Terms (or use a Gemini API key when you need paid API terms).
- Choose Steward's `antigravity/*` if you want OpenCode to drive your local Antigravity CLI or ACP server, need whatever model catalog and effort variants your authenticated Antigravity server advertises, or work under a Workspace, business, or Google Cloud Antigravity CLI setup. Before sending sensitive code, verify your account's active terms and Antigravity opt-out settings.

Neither Steward nor this guide guarantees pilot duration, future availability, fixed model catalogs, quota priority, or identical data terms across account tiers. Check the primary documentation for current terms:

- [OpenCode Providers (Google)](https://opencode.ai/docs/providers/#google)
- [Google Gemini API Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services)
- [Google AI Ultra](https://ai.dev/ultra) · [Using your Google AI plan in other apps](https://ai.dev/connect) · [Google AI Studio API keys](https://aistudio.google.com/apikey)
- [Official Antigravity CLI README](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md) ([repository](https://github.com/google-antigravity/antigravity-cli)) · [Antigravity CLI Terms of Service & Data Use](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#terms-of-service--data-use) · [Legal & Privacy Links](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#legal--privacy-links)
- [Google Privacy Policy](https://policies.google.com/privacy)

## Authentication and the vendor boundary

- **No credential extraction or storage.** The plugin never reads, extracts, or copies vendor Keychain entries, SQLite databases, OAuth tokens, or account emails. Credentials remain in each vendor's store or explicit harness-scoped settings.
- **No silent sign-in at startup.** Startup discovery never triggers the ACP `authenticate` handshake automatically. Sign-in runs only through vendor CLIs (`devin auth login`, Antigravity CLI, `claude auth login`, `grok login` / `cursor-agent login`, Copilot OAuth) or explicit actions in `/connect` or `/acp-harnesses` (verified with a zero-prompt session probe before marking manual CLI accounts connected).
- **Account-scoped catalog separation.** Changing accounts or hitting an authentication failure invalidates the previous cached model catalog for that Harness without storing personal account data, with isolated per-account roots (including `GROK_HOME` and Windows `APPDATA`/`LOCALAPPDATA`).
- **Options are not a secret store.** Never place tokens or passwords in `opencode.json`. Plugin loading refuses known credential-shaped keys fail-closed by name; keep sensitive values in harness-scoped environment configuration instead.

## Permissions

- **Foreign asks become host asks.** Every `session/request_permission` request—including prompts from internal Harness subagents—routes through OpenCode's permission pipeline, where explicit denies always win and protected anchors (`.env`, `.ssh`, `.aws`, and credential stores) stay guarded even under broad allow rules.
- **Per-project `Allow always` persistence.** Choosing **Allow always** persists directly in OpenCode's native per-project permission store for clean single shell commands (saved as exact literal commands with zero wildcards) and clean web fetch origins (`https://host/*`) when OpenCode's save and auto-approval controls allow it. Compound shell commands and incomplete streaming asks stay ask-once; unsafe operands (such as tilde-user paths, credentialed URLs, or conflicting path aliases) refuse immediately.
- **No plugin-level permission bypass.** Keys that previously configured a per-Harness authorizer or auto-approval flag refuse plugin load.
- **Saved denies and their scope.** Plain rejections default to one-time refusals (`granularDenyPolicy: "explicit-only"`); set `"granularDenyPolicy": "persist-plain-reject"` in `opencode.json` to persist plain rejections. Clearing one saved deny removes only that exact rule; **Clear all denies** follows the active TUI/GUI scope selector: in global scope it removes every saved deny for that Harness across all projects and accounts, while in project scope it removes only that project's saved denies for that Harness (across accounts). Declining an external-directory gate once does not create a saved deny.
- **Harness-owned native policies.** Unrestricted sessions—including OpenCode's default stock `.env` prompt rules—preserve the selected Harness's own global-plus-project policy from the session working directory.
- **Enforce or refuse restrictions.** Host-configured capability restrictions are enforced before foreign actions or refused before prompt dispatch.
- **CodeMode enforces both gates.** Actions inside `execute` require both the outer `execute` permission and the specific leaf tool permission; approving one foreign card never unlocks the other.

## Cancellation, restart, and recovery

- **Cancellation.** Aborting an active turn sends `session/cancel` to the bound foreign session and awaits settlement before releasing turn ownership.
- **Honest tool settlement.** Foreign tool calls still open at turn end settle with an explicit missing-terminal error; Steward never invents synthetic tool results or reasoning blocks.
- **Durable bindings and echo deduplication.** Child bindings record under their OpenCode `sessionID`. Re-attaching via `session/load` inspects replayed history so an echoed prompt is never sent twice.
- **Same-trajectory recovery.** Same-account reconnects resume the existing foreign trajectory. An active-account switch is the deliberate exception: it rotates to a fresh trajectory seeded from history under the new account, archives the old binding, and never prompts the old trajectory again. A still-running old turn finishes first; interrupted same-account bindings pause by name.

## Platform and Harness limits

- **Active Harnesses.** Devin (`devin`), Antigravity (`antigravity`), Claude Agent ACP (`claude-acp`), Cursor / Grok Build (`cursor`, config aliases `grok-build` and `grok`), and GitHub Copilot (`github-copilot`, OpenCode provider `github-copilot-acp`). Retired or unconfigured namespaces refuse by name.
- **Text-only prompt input.** Steward currently transports text prompt blocks end-to-end; image and audio attachment blocks are not transported to foreign ACP sessions in this release.
- **Cross-OS coverage (macOS, Linux, WSL, Windows).** Executable lookup, PowerShell `.ps1` shims, WSL host executables, bounded `.tar.gz` and `.zip` archive extraction, and process-tree cleanup support `darwin-{arm64,x64}`, `linux-{x64,arm64}` (including WSL), and `win32-{x64,arm64}`.
- **Antigravity launch precedence and Linux `1.5.2` limit.** Steward resolves `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy` on `PATH` or standard home paths (`~/.local/bin/agy`, Windows equivalents, launched as `agy acp`), and falls back to verified managed `1.4.3` (`agy_acp_server.par` on macOS arm64/x64; `agy_acp_server.exe` on Windows arm64/x64) only when `agy` is absent. On Linux, the `1.5.2` release provides archive-level digests without per-member verification manifests, so automatic managed fallback is omitted there; configure `agy acp`, `AGY_ACP_BIN`, or `harnesses.antigravity.bin` explicitly.
- **Separate identities for `agy acp` and `agy_acp_server.par`.** The standalone CLI (`agy acp`) and managed `1.4.3` `agy_acp_server.par` maintain distinct identities and catalogs. Evidence for one never transfers to the other: the managed server's login flow is covered at command-construction level only (no installed-host login receipt is claimed), and standalone `agy` session proof says nothing about the managed artifact.
- **Claude ACP vendor-child visibility.** Claude Agent/Task child sessions correlate through the shared projection, but Claude cold-restart continuity and Desktop visibility of vendor-spawned children are covered by fixtures only and are less established than the lead routes (Devin, Antigravity). A missing Claude child card after restart is a known evidence gap, not proof that no child ran.
- **Management UI and `/connect` sync.** OpenCode owns the session viewer, model picker, and native `/connect` multi-account flows. TUI `/acp-harnesses` (`steward.acp.harnesses`, aliases `/harnesses`, `/acp`, compatible with OpenCode V2 `>=2.1.4 <3`) and Psychoscript Desktop/Web **Settings** > **ACP Harnesses** (`gui/plugin.toml`, contract `1.22`, requiring OpenCode `>= 2.6.0`) stay synchronized with `/connect` while exposing health, binary overrides, bridge modes, runtime variants, and harness-scoped environment variables.
- **Upgrading from `<= 0.8.1` (plugin ID migration & KV cutover).** The unified plugin ID `hmoc-steward-acp` copies missing regular files once from `<dataDir>/hivemind-steward-oc-devin/` (`provider-secrets.json`, `accounts/`, `antigravity-acp/`, `owned-processes/`) with private `0700`/`0600` modes, leaves the legacy directory intact, protects both roots, and honors `"-hivemind-steward-oc-devin"` disable selectors with a deprecation warning. Declarative `opencode.json(c)` options and OpenCode `/connect` accounts carry over automatically; because OpenCode scopes plugin KV storage by plugin ID, KV-only state (pre-`0.9.0` session bindings, cached catalogs, UI-only `/acp-harnesses` overrides, saved granular denies, and Steward-local KV account index metadata) starts fresh under `hmoc-steward-acp`.
- **Builtin `subagent` carrier.** Child delegation uses OpenCode's builtin `subagent` tool with `devin-delegate`, `antigravity-delegate`, `claude-acp-delegate`, `cursor-delegate`, or `github-copilot-delegate`.
- **Distribution and source repository.** Install `hmoc-steward-acp` from GitHub (tag `v0.9.0` at [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp); see [Quickstart tutorial](./quickstart.md)). The public repository ships the product source, root test suite, CI checks, and end-user documentation, and does not accept external pull requests.

## Related guides and security reporting

- Installation, prerequisites, and `opencode/big-pickle` privacy guidance: [Quickstart tutorial](./quickstart.md) ([Vietnamese](./quickstart.vi.md))
- Startup discovery, model selection, child sessions, and permissions: [Operations guide](./operations.md) ([Vietnamese](./operations.vi.md))
- AI-assisted setup workflow: [Agent-assisted onboarding](./agent-install.md) ([Vietnamese](./agent-install.vi.md))
- Vulnerability reporting and threat model: [SECURITY.md](../SECURITY.md)
- Overview and release notes: [README](../README.md) · [Changelog](../CHANGELOG.md)
