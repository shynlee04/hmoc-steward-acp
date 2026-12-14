# Support and safety reference

English is canonical. See also the [Vietnamese support and safety reference](./support.vi.md). Documentation for `0.8.1`.

Use this reference to diagnose failures across the five supported Harnesses, export redacted compatibility diagnostics, understand the vendor authentication boundary, verify permission and cancellation behavior, and check platform limits.

## 1. Failure diagnosis and redacted diagnostics

Start from the OpenCode model picker, the exact error message, and `npx hmoc-steward-acp --diagnostics` (or `--diagnostics --json`). The diagnostic report automatically redacts home paths, tokens, and secrets, separates normal local states (missing CLI, signed out, quota, user denial) from real host or ACP compatibility conflicts, and generates a prefilled [Compatibility Conflict issue link](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml) only when a true compatibility conflict is detected.

| Symptom or error | Cause | Remedy |
|---|---|---|
| Provider lists only `nd-delegate` | Either the account authenticated without listing concrete models (shown as **Auto / Account default**, such as Free GitHub Copilot `1.0.125`), or no valid cached catalog exists because the Harness is signed out, startup discovery failed/timed out, or discovery was disabled. | If labeled **Auto / Account default**, select it directly. Otherwise verify vendor sign-in and executable resolution, confirm `HMOC_STEWARD_STARTUP_DISCOVERY` is not `off`, and restart OpenCode. |
| Launch failure naming a checked path | `harnesses.<id>.bin`, `DEVIN_BIN`, `AGY_ACP_BIN`, `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, or `COPILOT_ACP_BIN` points to a missing or non-executable path, or a command is absent from `PATH`. | Fix or unset that override so the next resolution candidate applies. Explicit overrides never fall through. |
| Antigravity refuses with no ACP server | No explicit override is set, `agy` is missing from `PATH` and standard home paths, and no verified managed `agy_acp_server.par` (macOS) or `agy_acp_server.exe` (Windows) `1.4.3` fallback is present. | Install `agy` so `agy acp` resolves by default, install the verified `1.4.3` managed fallback on macOS/Windows, or configure `AGY_ACP_BIN` / `harnesses.antigravity.bin`. |
| `Failure class: "auth"` or `signed-out` | The vendor session expired, or a delegated turn hit an authentication failure. | Sign in via vendor tooling (`devin auth login`, Antigravity CLI login, `claude auth login`, `grok login` / `cursor-agent login`, GitHub Copilot OAuth) or configure harness-scoped credentials in `/acp-harnesses` or Desktop **Settings** > **ACP Harnesses**. |
| `Failure class: "quota"` | The vendor account reached its billing or usage limit (kept separate from sign-in errors so your cached model catalog is preserved). | Check account quota; retries halt instead of looping. |
| Model reported unavailable | The requested ID is absent from the published catalog, or the `#variant` is not advertised for that model. | Choose an advertised `provider/model[#variant]`, or select `nd-delegate` for the foreign default. |
| Plugin load refused naming an option | A malformed plugin option, conflicting alias binary override, known credential-shaped key, or retired key (such as permission-bypass or model/thinking keys) inside `harnesses.<id>` (`models` and unknown future keys warn and are ignored). | Remove the named offending key from `opencode.json`. Model selection and permissions belong in OpenCode. |
| `provider-collision` | Another plugin already registered `devin`, `antigravity`, `claude-acp`, `cursor`, or `github-copilot-acp` in this workspace. | Steward isolates only the colliding Harness so the remaining four Harnesses stay active. Disable the conflicting plugin for that workspace, or run `npx hmoc-steward-acp --diagnostics` to attach a redacted report to the [Compatibility Conflict form](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml). |
| Child pauses on continuation | The Harness supports neither `session/load` reattach nor `session/resume`, or the binding was left interrupted under the current account (crashed creation admission or unacknowledged turn). | For reattach limits, start a new child session. For an interrupted binding, continue under the same account until it reconciles, or switch the active account to rotate onto a fresh seeded trajectory. |

## 2. Authentication and the vendor boundary

- **No credential extraction or storage.** The plugin never reads, extracts, or copies vendor Keychain entries, SQLite databases, OAuth tokens, or account emails. Credentials remain in each vendor's store or explicit harness-scoped settings.
- **No silent sign-in at startup.** Startup discovery never triggers the ACP `authenticate` handshake automatically. Sign-in runs only through vendor CLIs (`devin auth login`, Antigravity CLI, `claude auth login`, `grok login` / `cursor-agent login`, Copilot OAuth) or explicit actions in `/connect` or `/acp-harnesses` (verified with a zero-prompt session probe before marking manual CLI accounts connected).
- **Account-scoped catalog separation.** Changing accounts or hitting an authentication failure invalidates the previous cached model catalog for that Harness without storing personal account data, with isolated per-account roots (including `GROK_HOME` and Windows `APPDATA`/`LOCALAPPDATA`).
- **Options are not a secret store.** Never place tokens or passwords in `opencode.json`. Plugin loading refuses known credential-shaped keys fail-closed by name; keep sensitive values in harness-scoped environment configuration instead.

## 3. Permissions

- **Foreign asks become host asks.** Every `session/request_permission` request—including prompts from internal Harness subagents—routes through OpenCode's permission pipeline, where explicit denies always win and protected anchors (`.env`, `.ssh`, `.aws`, and credential stores) stay guarded even under broad allow rules.
- **Per-project `Allow always` persistence.** Choosing **Allow always** persists directly in OpenCode's native per-project permission store for clean single shell commands (saved as exact literal commands with zero wildcards) and clean web fetch origins (`https://host/*`) when OpenCode's save and auto-approval controls allow it. Compound shell commands and incomplete streaming asks stay ask-once; unsafe operands (such as tilde-user paths, credentialed URLs, or conflicting path aliases) refuse immediately.
- **No plugin-level permission bypass.** Keys that previously configured a per-Harness authorizer or auto-approval flag refuse plugin load.
- **Saved denies and their scope.** Clearing one saved deny removes only that exact rule; **Clear all denies** removes every saved deny for the Harness across all projects and accounts. Declining an external-directory gate once does not create a saved deny.
- **Harness-owned native policies.** Unrestricted sessions—including OpenCode's default stock `.env` prompt rules—preserve the selected Harness's own global-plus-project policy from the session working directory.
- **Enforce or refuse restrictions.** Host-configured capability restrictions are enforced before foreign actions or refused before prompt dispatch.
- **CodeMode enforces both gates.** Actions inside `execute` require both the outer `execute` permission and the specific leaf tool permission; approving one foreign card never unlocks the other.

## 4. Cancellation, restart, and recovery

- **Cancellation.** Aborting an active turn sends `session/cancel` to the bound foreign session and awaits settlement before releasing turn ownership.
- **Honest tool settlement.** Foreign tool calls still open at turn end settle with an explicit missing-terminal error; Steward never invents synthetic tool results or reasoning blocks.
- **Durable bindings and echo deduplication.** Child bindings record under their OpenCode `sessionID`. Re-attaching via `session/load` inspects replayed history so an echoed prompt is never sent twice.
- **Same-trajectory recovery.** Same-account reconnects resume the existing foreign trajectory. An active-account switch is the deliberate exception: it rotates to a fresh trajectory seeded from history under the new account, archives the old binding, and never prompts the old trajectory again. A still-running old turn finishes first; interrupted same-account bindings pause by name.

## 5. Platform and Harness limits

- **Active Harnesses.** Devin (`devin`), Antigravity (`antigravity`), Claude Agent ACP (`claude-acp`), Cursor / Grok Build (`cursor`, config aliases `grok-build` and `grok`), and GitHub Copilot (`github-copilot`, OpenCode provider `github-copilot-acp`). Retired or unconfigured namespaces refuse by name.
- **Text-only prompt input.** Steward currently transports text prompt blocks end-to-end; image and audio attachment blocks are not transported to foreign ACP sessions in this release.
- **Cross-OS coverage (macOS, Linux, WSL, Windows).** Executable lookup, PowerShell `.ps1` shims, WSL host executables, bounded `.tar.gz` and `.zip` archive extraction, and process-tree cleanup support `darwin-{arm64,x64}`, `linux-{x64,arm64}` (including WSL), and `win32-{x64,arm64}`.
- **Antigravity launch precedence and Linux `1.5.2` limit.** Steward resolves `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy` on `PATH` or standard home paths (`~/.local/bin/agy`, Windows equivalents, launched as `agy acp`), and falls back to verified managed `1.4.3` (`agy_acp_server.par` on macOS arm64/x64; `agy_acp_server.exe` on Windows arm64/x64) only when `agy` is absent. On Linux, the `1.5.2` release provides archive-level digests without per-member verification manifests, so automatic managed fallback is omitted there; configure `agy acp`, `AGY_ACP_BIN`, or `harnesses.antigravity.bin` explicitly.
- **Separate identities for `agy acp` and `agy_acp_server.par`.** The standalone CLI (`agy acp`) and managed `1.4.3` `agy_acp_server.par` maintain distinct identities and catalogs. Evidence for one never transfers to the other: the managed server's login flow is covered at command-construction level only (no installed-host login receipt is claimed), and standalone `agy` session proof says nothing about the managed artifact.
- **Claude ACP vendor-child visibility.** Claude Agent/Task child sessions correlate through the shared projection, but Claude cold-restart continuity and Desktop visibility of vendor-spawned children are covered by fixtures only and are less established than the lead routes (Devin, Antigravity). A missing Claude child card after restart is a known evidence gap, not proof that no child ran.
- **Management UI and `/connect` sync.** OpenCode owns the session viewer, model picker, and native `/connect` multi-account flows. TUI `/acp-harnesses` (`steward.acp.harnesses`, aliases `/harnesses`, `/acp`) and Desktop **Settings** > **ACP Harnesses** stay synchronized with `/connect` while exposing health, binary overrides, bridge modes, runtime variants, and harness-scoped environment variables.
- **Builtin `subagent` carrier.** Child delegation uses OpenCode's builtin `subagent` tool with `devin-delegate`, `antigravity-delegate`, `claude-acp-delegate`, `cursor-delegate`, or `github-copilot-delegate`.
- **Distribution and source repository.** Install the package from npm (`opencode plugin add hmoc-steward-acp@0.8.1` or `npx hmoc-steward-acp`). The public repository at [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) ships the product source, root test suite, CI checks, and end-user documentation, and does not accept external pull requests.

## 6. Related guides and security reporting

- Installation, prerequisites, and `opencode/big-pickle` privacy guidance: [Quickstart tutorial](./quickstart.md) ([Vietnamese](./quickstart.vi.md))
- Startup discovery, model selection, child sessions, and permissions: [Operations guide](./operations.md) ([Vietnamese](./operations.vi.md))
- AI-assisted setup workflow: [Agent-assisted onboarding](./agent-install.md) ([Vietnamese](./agent-install.vi.md))
- Vulnerability reporting and threat model: [SECURITY.md](../SECURITY.md)
- Overview and release notes: [README](../README.md) · [Changelog](../CHANGELOG.md)
