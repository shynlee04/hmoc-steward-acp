---
name: hmoc-steward-acp-onboarding
description: Install, verify, configure, and troubleshoot hmoc-steward-acp (live-verified npm or GitHub main source) in OpenCode V2 for Devin, Antigravity, and Cursor / Grok Build plus opt-in Claude Agent ACP and GitHub Copilot compatibility adapters.
---

# hmoc-steward-acp onboarding

Follow this workflow when helping a user install, configure, verify, or troubleshoot `hmoc-steward-acp` inside OpenCode V2 across macOS, Linux, WSL, and Windows.

## 1. Diagnose read-only first, then install or wire only when needed

Separate read-only diagnosis from installing, building, or writing config. Zero-config by default (no mandatory setup wizard, no hidden login or probe turn); users can run `--configure` anytime in their own interactive terminal.

- **Non-interactive agent execution only:** Run non-interactive commands (live-verified npm via `opencode plugin add hmoc-steward-acp` / `npx hmoc-steward-acp`, or clone + local `scripts/install.sh` / `scripts/install.ps1`, or manual clone + `node bin/hmoc-steward-acp.mjs --spec ...`). **Never pass `--configure` in a non-TTY agent shell** — `--configure` is an opt-in interactive TTY menu for human terminals that fails closed in non-TTY/CI shells so scripts never hang.
- **Live-verified npm or GitHub `main` source (never advertise unpublished npm versions):** npm releases are stable and stay synced with GitHub releases via the release workflow (`Node.js >= 20`, no Bun needed); always confirm the live published version with `npm view hmoc-steward-acp version` before running npm commands and never assume an unreleased version is on npm. Use GitHub source (`https://github.com/shynlee04/hmoc-steward-acp.git`, `main`, requires `git`, `Bun >= 1.3.0`, and `Node.js >= 20`) when tracking `main` directly.
- **WSL / OpenCode server environment:** Diagnose and wire inside the OpenCode server's own runtime environment (for example inside WSL matching the server's checkout and `PATH`; never mix a Windows `PATH` with a WSL OpenCode server).
- **Offline or incomplete build recovery:** If `git clone`, `bun install --frozen-lockfile`, or `bun scripts/build-npm.ts` fails — or `dist/tui.js` is missing — stop without modifying any existing working `opencode.json` registration.

### 1a. Existing local checkout (read-only diagnosis, no build or config writes)

Run the built-in prerequisite check for **one** scope without modifying any OpenCode config files:

- Global scope:
  ```bash
  node bin/hmoc-steward-acp.mjs --check
  node bin/hmoc-steward-acp.mjs --diagnostics
  ```
- Project scope (keep `--project` on every project-scoped check and diagnostic command):
  ```bash
  node bin/hmoc-steward-acp.mjs --check --project /path/to/repo
  node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo
  ```

`--check` prints the resolved target config path and detected binaries; `--check` alone proves **neither `dist/tui.js` presence nor vendor authentication**.

Add `--json` to `--diagnostics` for machine-readable output (it includes a prefilled [Compatibility Conflict link](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml) only when a genuine host or ACP conflict is found).

### 1b. Fresh install — live-verified npm, 1-command GitHub bootstrap, or manual clone-and-build

**GitHub bootstrap** ([install.sh](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.sh) / [install.ps1](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.ps1) — clones or updates shallow `main` into `~/.local/share/hmoc-steward-acp` or `$env:LOCALAPPDATA\hmoc-steward-acp`, installs frozen dependencies, builds `dist/tui.js`, stops without modifying `opencode.json` on failure or a dirty checkout, and wires **one** mutually exclusive scope). For autonomous agents, clone the repository first or inspect the script directly (`https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh` / `https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1`) before executing it locally (human terminal users can also use the one-line bootstrap in [README.md](https://github.com/shynlee04/hmoc-steward-acp/blob/main/README.md#quick-install)):

- macOS / Linux / WSL — global scope:
  ```bash
  git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
  bash ~/.local/share/hmoc-steward-acp/scripts/install.sh --dir ~/.local/share/hmoc-steward-acp
  ```
- macOS / Linux / WSL — project scope:
  ```bash
  bash ~/.local/share/hmoc-steward-acp/scripts/install.sh --dir ~/.local/share/hmoc-steward-acp --project /path/to/repo
  ```
- Windows PowerShell — global scope:
  ```powershell
  git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git "$env:LOCALAPPDATA\hmoc-steward-acp"
  & "$env:LOCALAPPDATA\hmoc-steward-acp\scripts\install.ps1" -InstallDir "$env:LOCALAPPDATA\hmoc-steward-acp"
  ```
- Windows PowerShell — project scope (session-safe `$env:HMOC_PROJECT_DIR`, or pass `-Project "C:\path\to\repo"`):
  ```powershell
  try { $env:HMOC_PROJECT_DIR="C:\path\to\repo"; & "$env:LOCALAPPDATA\hmoc-steward-acp\scripts\install.ps1" -InstallDir "$env:LOCALAPPDATA\hmoc-steward-acp" } finally { Remove-Item Env:HMOC_PROJECT_DIR -ErrorAction SilentlyContinue }
  ```

**Manual clone-and-build** — clone `main` and build `dist/tui.js` (requires `git`, `Bun >= 1.3.0`, and `Node.js >= 20`; npm-based Claude Agent ACP and GitHub Copilot CLI routes require `Node >= 22`, see [Five-vendor prerequisites and official sign-in](https://github.com/shynlee04/hmoc-steward-acp/blob/main/docs/support.md#five-vendor-prerequisites-and-official-sign-in)):

```bash
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

Verify `dist/tui.js` exists before wiring; if cloning or building fails, stop without modifying any existing working `opencode.json` registration. On Windows PowerShell, clone to `$env:LOCALAPPDATA\hmoc-steward-acp` and pass `--spec (Get-Location).Path` when wiring.

**Live-verified npm install (fastest, no Bun required)** — stable and synced with GitHub releases via the release workflow (`Node.js >= 20`); always confirm the live published version with `npm view hmoc-steward-acp version` first (avoid `opencode plugin add github:...` because OpenCode's plugin installer fails on git-dep build preparation, and npm 12 blocks bare `npx github:...` by default via `allow-git=none`):

```bash
npm view hmoc-steward-acp version
opencode plugin add hmoc-steward-acp
```

Inside an active OpenCode session where the plugin is loaded, two strictly read-only, zero-mutation diagnostic surfaces are also available (zero file/config writes, zero login spawns, zero external prompts):
- **`hmoc_steward_doctor` tool:** Preferred when you need the full secret- and home-path-redacted JSON report immediately (pass `{}` for all active harnesses or `{ "harness": "<id>" }` for one).
- **`/acp-doctor [harness]` command:** Emits a bounded, redacted one-line summary (`description`) and queues the full redacted Markdown report into synthetic session context with `resume: false`. It does **not** automatically wake the model and does not guarantee immediate display of the full report — the host UI may show only the one-line summary, and the full synthetic text is delayed until the next turn. Run `hmoc_steward_doctor` or `node bin/hmoc-steward-acp.mjs --diagnostics` (or `npx hmoc-steward-acp --diagnostics` if verified live on npm) whenever you need the full report right away.

Interpret `--check` and installer exit codes accurately:
- `0`: OpenCode V2 (`>=2.1.4 <3`) and at least one active Harness executable resolved (still check `dist/tui.js` and vendor sign-in separately).
- `1`: `opencode` is missing from `PATH` (and `~/.opencode/bin/opencode`) or is not a supported V2 release (V1 and V3 are unsupported). Ask the user to install or upgrade OpenCode V2 before continuing.
- `2`: Two distinct causes — read the emitted message before deciding the recovery step:
  1. **Invalid explicit override:** An explicit `*_BIN` environment variable or `harnesses.<id>.bin` option does not resolve to a regular executable file. Fix or remove that override (`--force` cannot bypass this).
  2. **Zero active Harnesses resolve** (for example, **Missing all five Harnesses**, or only unopted-in compatibility CLIs `claude-acp` / `github-copilot` detected while default Tier-1 CLIs `devin`, `antigravity`, and `cursor` are absent): Zero active Harnesses resolved. This is the **only** exit-2 case where confirmed deferral (`--force`) applies; ask whether the user wants to install an active Harness CLI first or confirm passing `--force` to wire the target config anyway (if they only have Claude Agent ACP or GitHub Copilot installed, remind them to enable the `[OFF · compat]` adapter in `/acp-harnesses` or toggle it in `--configure` after wiring).
- `3`: Invalid CLI flags or malformed `opencode.json` / `opencode.jsonc`.

## 2. Wire OpenCode configuration

Ask the user whether they want a global or project-local installation, then run **one** mutually exclusive scope from the built source checkout (`node bin/hmoc-steward-acp.mjs --spec "$(pwd)"`, or `npx hmoc-steward-acp` after confirming the live npm version; on Windows PowerShell, replace `"$(pwd)"` with `(Get-Location).Path` and `/path/to/repo` with `"C:\path\to\repo"`):

- **Global source install:**
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)"
  ```
  Confirmed missing-all deferral (global scope only):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force
  ```
- **Project-local source install** (wires the resolved project config — `opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`; always preserve `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo
  ```
  Confirmed missing-all deferral (preserving `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```
- **Live-verified npm wiring (project scope example; omit `--project /path/to/repo` for global npm scope):**
  ```bash
  npx hmoc-steward-acp --project /path/to/repo
  ```
  Confirmed missing-all deferral (preserving `--project`):
  ```bash
  npx hmoc-steward-acp --project /path/to/repo --force
  ```
- **Other supported installer flags:**
  - `--scope global|project`
  - `--project [dir]` (targets the resolved project config — `opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`)
  - `--spec <spec>` (absolute checkout path or custom package spec)
  - `--configure [--reset]` (interactive TTY configurator for human terminals only — previews edits, preserves JSONC comments and disable selectors, fails closed in non-TTY/CI shells; add `--reset` with `--configure` to clear saved `optIn` and binary overrides; **never** invoke from a non-TTY agent shell)
  - `--diagnostics [--json]` (redacted diagnostic report; preserve `--project` for project scope)
  - `--force` (deferred wiring ONLY when zero active Harnesses resolve; preserve `--project` for project scope)
  - `--version`

Replace any older plugin entry instead of adding a duplicate entry, and preserve existing disable selectors (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`). Never paste API keys, tokens, or passwords into `opencode.json`.

## 3. Configure `opencode.json` plugin options safely

Users have three ways to customize options (see [Easy configuration and all options](https://github.com/shynlee04/hmoc-steward-acp/blob/main/docs/quickstart.md#6-easy-configuration-and-all-options)):
1. **Guided CLI (`--configure`)** in the user's own interactive terminal (never inside a non-TTY agent shell).
2. **Live in-app UI** via `/acp-harnesses` (TUI) or **Settings** > **ACP Harnesses** (Desktop GUI, OpenCode `>= 2.6.0`).
3. **Declarative `opencode.json` presets** edited directly by the user or assistant.

Only add `options.harnesses.<id>` or top-level `granularDenyPolicy` when the user needs an explicit binary override, a non-default bridge policy (such as `"same-provider"` or `"same-provider-auto"`), compatibility adapter activation (`"optIn": true` or `"optIn": false`), or persistent plain denies:

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "granularDenyPolicy": "explicit-only",
        "harnesses": {
          "devin": {
            "bin": "devin",
            "bridge": true
          },
          "antigravity": {
            "bin": "/opt/antigravity-acp/agy_acp_server.par",
            "bridge": true
          },
          "claude-acp": {
            "optIn": true
          }
        }
      }
    }
  ]
}
```

Option rules:
- Active keys inside `harnesses.<id>`: `bin`, `bridge` (`boolean | "same-provider" | "same-provider-auto"`, default `true`), and (for opt-in compatibility adapters `claude-acp` and `github-copilot`) `optIn` (`true` or `false`). Passing `optIn` on default providers (`devin`, `antigravity`, `cursor`) logs a warning and is ignored.
- Default providers vs compatibility adapters: `devin`, `antigravity`, and `cursor` register out of the box. `claude-acp` and `github-copilot-acp` are opt-in compatibility adapters (shown as `[OFF · compat]` in `/acp-harnesses` when inactive) to avoid duplicate model pickers and auth entries alongside OpenCode's built-in Claude and Copilot providers. Existing setups with saved credentials, binary overrides, environment overrides, or agent references keep their compatibility adapter active automatically unless `"optIn": false` is set.
- Top-level `granularDenyPolicy`: `"explicit-only"` (default: plain rejections are not auto-persisted) or `"persist-plain-reject"`. A fresh UI edit in `/acp-harnesses` or Desktop Settings survives per field until the corresponding declarative `opencode.json(c)` option changes; when that declarative option changes, the updated declarative value takes precedence automatically.
- `harnesses.claude` (maps to `harnesses["claude-acp"]`), `harnesses["grok-build"]`, and `harnesses.grok` (map to `harnesses.cursor`) emit a deprecation warning and map to their canonical IDs.
- `harnesses.<id>.models`, legacy `harnesses.<id>.runtimeVariant` (GitHub Copilot uses `@github/copilot --acp` directly), and unknown future non-retired keys log a warning and are ignored.
- Known credential-shaped keys, retired keys (such as `enabled`, permission-bypass, or model/thinking keys), and conflicting alias overrides refuse plugin load by name.

## 4. Verify in OpenCode TUI or Desktop GUI

After wiring `opencode.json`, instruct the user to reload OpenCode configuration (`opencode reload` or **Reload configuration**) and verify:

- **TUI:** Run `/acp-harnesses` (aliases `/harnesses` and `/acp`).
- **Desktop GUI:** Open **Settings** > **ACP Harnesses** (Psychoscript GUI requires OpenCode `>= 2.6.0`; server and TUI support `>=2.1.4 <3`).
- **Sign-in per Harness (see [Five-vendor prerequisites and official sign-in](https://github.com/shynlee04/hmoc-steward-acp/blob/main/docs/support.md#five-vendor-prerequisites-and-official-sign-in)):**
  - `devin` *(default)*: `devin auth login` or `WINDSURF_API_KEY`
  - `antigravity` *(default)*: `agy acp --login`, `/connect`, ACP `authenticate`, or `GEMINI_API_KEY`
  - `cursor` *(default, Cursor / Grok Build)*: `grok login`, `cursor-agent login`, `XAI_API_KEY`, or `CURSOR_API_KEY`
  - `claude-acp` *(opt-in compatibility adapter)*: `claude auth login` or `ANTHROPIC_API_KEY` (enable via `"optIn": true` or toggle `[OFF · compat]` in `/acp-harnesses`)
  - `github-copilot-acp` *(opt-in compatibility adapter)*: `copilot login` / `/login`, GitHub Copilot OAuth, or `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` (enable via `"optIn": true` or toggle `[OFF · compat]` in `/acp-harnesses`; Free accounts without concrete models display **Auto / Account default** under `nd-delegate`)
  - Remind users to verify active work or enterprise account identity directly inside vendor CLI tooling before sending proprietary code; neither discovered model catalogs nor user-chosen account labels attest vendor identity.
- **Bridged host tools and honest scope boundary:** External ACP sessions on supported providers (`devin`, `antigravity`, `cursor`) can invoke eligible OpenCode host tools (`execute` in Code Mode, `question`, `skill`, and compatible custom plugin tools) alongside wake-first `opencode_subagent` and `opencode_subagent_cancel` over the local session bridge, preserving OpenCode permissions, tool cards, and cancellation. Inform users plainly that vendor-owned built-in filesystem and shell tools (`read`, `edit`, `write`, `shell`) execute inside each vendor CLI itself and remain outside OpenCode's host tool and shell hooks.

If the user is testing with the free `opencode/big-pickle` model, warn them explicitly: prompts and file context sent through `opencode/big-pickle` may be logged and retained by the endpoint provider, so they must not send proprietary, confidential, or secret code or credentials while using it.

## 5. Troubleshoot common issues

- **Provider lists only `nd-delegate`:** When live concrete models are published, `nd-delegate` is deprecated from pickers while remaining resolvable for explicit refs. If labeled **Auto / Account default** (such as Free GitHub Copilot accounts), the account is signed in and ready to use. Otherwise verify vendor sign-in, verify the executable resolves, and confirm `HMOC_STEWARD_STARTUP_DISCOVERY` is not `off`.
- **Upgrading from `<= 0.8.1`:** Plugin ID is now unified on `hmoc-steward-acp`. On-disk data (`provider-secrets.json`, `accounts/`, `antigravity-acp/`, `owned-processes/`) copies once automatically (missing files only, legacy directory left intact). Declarative `opencode.json(c)` options and `/connect` accounts carry over automatically; KV-only state (pre-`0.9.0` session bindings, cached catalogs, UI-only `/acp-harnesses` overrides, saved granular denies, and Steward-local KV account index entries) starts fresh under `hmoc-steward-acp`.
- **`google-ai-plan` vs Antigravity ACP (`antigravity/*`):** OpenCode's built-in `google-ai-plan` provider is a separate zero-plugin Google AI Ultra option for Gemini models (run `/models` after `/connect` for its current list), while Steward's `antigravity/*` routes through your local Antigravity CLI or ACP server and publishes only the models that server advertises. Data-use and opt-out terms differ by provider and account type (consumer vs business, Workspace, or Google Cloud); check [Google AI Ultra vs Antigravity](https://github.com/shynlee04/hmoc-steward-acp/blob/main/docs/support.md#google-ai-ultra-vs-antigravity), [OpenCode Providers](https://opencode.ai/docs/providers/#google), the [official Antigravity CLI README](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md), and [Antigravity CLI Terms of Service & Data Use](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#terms-of-service--data-use) ([Legal & Privacy Links](https://github.com/google-antigravity/antigravity-cli/blob/main/README.md#legal--privacy-links)) before choosing.
- **Canonical troubleshooting and doctor reference:** Link users to [Quick troubleshooting](https://github.com/shynlee04/hmoc-steward-acp/blob/main/docs/support.md#quick-troubleshooting) and [Diagnostics and doctor](https://github.com/shynlee04/hmoc-steward-acp/blob/main/docs/support.md#diagnostics-and-doctor) for full redacted diagnostics and recovery steps.
- **`provider-collision` error:** Another plugin already registered that provider ID in the workspace. Only the colliding Harness is skipped while the other Harnesses stay active; disable the conflicting plugin or run `npx hmoc-steward-acp --diagnostics`.
- **Permissions and `Allow always`:** OpenCode rules govern all foreign asks (including subagent approvals). Choosing **Allow always** saves exact single shell commands (no wildcards) and web origins (`https://host/*`) per project in OpenCode when OpenCode's save policy allows it.
- **Explicit `bin` or env override fails:** Fix or remove the invalid override (`DEVIN_BIN`, `AGY_ACP_BIN`, `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, `COPILOT_ACP_BIN`, or `harnesses.<id>.bin`), because explicit overrides never fall back.
- **Disable without uninstalling:** Add the plugin ID removal selector to `opencode.json` (the legacy alias `"-hivemind-steward-oc-devin"` remains supported with a deprecation warning):
  ```json
  { "plugins": ["-hmoc-steward-acp"] }
  ```
