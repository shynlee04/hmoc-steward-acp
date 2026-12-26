<div align="center">

# hmoc-steward-acp

**Run Devin, Antigravity, and Cursor / Grok Build — plus opt-in Claude Agent ACP and GitHub Copilot compatibility adapters — as first-class providers inside OpenCode V2.**

<p>
  <strong>English</strong> · <a href="./docs/README.vi.md">Vietnamese</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/hmoc-steward-acp"><img src="https://img.shields.io/npm/v/hmoc-steward-acp?style=for-the-badge&logo=npm&logoColor=white&color=CB3837" alt="Live npm version" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563EB?style=for-the-badge" alt="MIT License" /></a>
  <a href="https://opencode.ai"><img src="https://img.shields.io/badge/OpenCode_V2-%3E%3D2.1.4_%3C3-111827?style=for-the-badge" alt="OpenCode V2 compatible" /></a>
  <a href="https://www.youtube.com/@Elecosys"><img src="https://img.shields.io/badge/YouTube-%40Elecosys-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="YouTube @Elecosys" /></a>
  <a href="https://ko-fi.com/shynlee04"><img src="https://img.shields.io/badge/Ko--fi-Support-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white" alt="Support on Ko-fi" /></a>
  <a href="https://buymeacoffee.com/shynlee04l"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-Donate-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Donate on Buy Me a Coffee" /></a>
</p>

</div>

`hmoc-steward-acp` turns ACP coding agents — **Devin**, **Antigravity**, and **Cursor / Grok Build** by default, plus opt-in compatibility adapters for **Claude Agent ACP** and **GitHub Copilot** — into native OpenCode V2 providers across macOS, Linux, WSL, and Windows. Pick any Harness model directly in OpenCode, let external ACP sessions call eligible OpenCode host tools, or delegate tasks to child sessions while OpenCode keeps your transcripts, diffs, tool outputs, and permission approvals in one place.

> **Language:** English is canonical ([Vietnamese](./docs/README.vi.md)). Documentation tracks the live GitHub `main` branch.

## Quick install

Zero-config by default (no mandatory setup wizard, no hidden login or probe turn) — add `--configure` anytime for interactive guided setup. Pick **one** method and **one** scope (global or project):

### 1. Paste into your AI coding assistant *(easiest for vibecoders)*

Paste these 3 lines into OpenCode, Claude Code, Cursor, Antigravity, or Codex — your agent checks your setup read-only, installs non-interactively (never passing `--configure` in a non-TTY shell), and verifies everything safely ([full agent guide](./docs/agent-install.md) · [SKILL.md](./skills/hmoc-steward-acp-onboarding/SKILL.md)):

```text
Install and verify hmoc-steward-acp for OpenCode V2 using https://github.com/shynlee04/hmoc-steward-acp/blob/main/skills/hmoc-steward-acp-onboarding/SKILL.md (see also https://github.com/shynlee04/hmoc-steward-acp/blob/main/docs/agent-install.md).
Diagnose read-only first, wire one non-interactive scope (global or this project — never pass --configure in a non-TTY shell), and stop without editing opencode.json if anything fails.
When done, tell me to run `opencode reload` and list ready Harnesses plus any `[OFF · compat]` adapters I can enable in `/acp-harnesses`.
```

### 2. 1-line npm install *(fastest, no Bun required)*

Stable and synced with GitHub releases via the release workflow (requires `Node.js >= 20`). Confirm the live published version with `npm view hmoc-steward-acp version`, then install globally with **one** command (for a single project, expand the section below):

```bash
npm view hmoc-steward-acp version      # confirm the live published npm version
opencode plugin add hmoc-steward-acp   # 1-line global install in OpenCode
# or via npx (zero-config or interactive guided setup in your terminal):
npx hmoc-steward-acp
npx hmoc-steward-acp --configure
```

### 3. 1-command cross-OS GitHub auto install *(tracks live `main`)*

Requires `git`, `Bun >= 1.3.0`, and `Node.js >= 20` — no Bun? Use the 1-line npm install above. Add `-s -- --configure` (macOS/Linux/WSL) or `$env:HMOC_CONFIGURE=1` (Windows PowerShell) for interactive guided setup right after building.

**macOS / Linux / WSL (global):**

```bash
curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash
# or with interactive guided setup (TTY only):
curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- --configure
```

**Windows PowerShell (global):**

```powershell
irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex
# or with interactive guided setup (TTY only):
try { $env:HMOC_CONFIGURE=1; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_CONFIGURE -ErrorAction SilentlyContinue }
```

> **Only have Claude Agent ACP or GitHub Copilot installed?** Pass `--force` to wire OpenCode anyway (for example `npx hmoc-steward-acp --force`, `bash -s -- --force`, or on Windows PowerShell `try { $env:HMOC_FORCE=1; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_FORCE -ErrorAction SilentlyContinue }`), then enable the `[OFF · compat]` adapter in `/acp-harnesses` (or toggle it directly in `--configure`).

### First turn in 30 seconds

1. **Reload OpenCode:** Run `opencode reload` (or **Reload configuration** in Desktop).
2. **Sign in and pick a model:** Open `/connect` if you have not signed in to a vendor CLI yet, then open `/models` and choose `devin/<model>`, `antigravity/<model>`, or `cursor/<model>` (or enable `claude-acp` / `github-copilot-acp` first).
3. **Manage live anytime:** Open `/acp-harnesses` in the TUI, or **Settings** > **ACP Harnesses** in Desktop GUI (requires OpenCode `>= 2.6.0`).

<details>
<summary><strong>Project-scoped installs (1-command GitHub and npm)</strong></summary>

Wire only **one** scope (global or project — do not wire both unless you want both files updated). Project scope wires the resolved project config (`opencode.json`, or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`):

- **macOS / Linux / WSL — project scope (GitHub auto install):**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- --project /path/to/repo
  ```
- **Windows PowerShell — project scope (session-safe, cleans up `HMOC_PROJECT_DIR` automatically):**
  ```powershell
  try { $env:HMOC_PROJECT_DIR="C:\path\to\repo"; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_PROJECT_DIR -ErrorAction SilentlyContinue }
  ```
- **Project scope via npm** (keep `--project` on every project-scoped command; confirm `npm view hmoc-steward-acp version` first):
  ```bash
  npx hmoc-steward-acp --check --project /path/to/repo
  npx hmoc-steward-acp --diagnostics --project /path/to/repo
  npx hmoc-steward-acp --project /path/to/repo
  ```
- **Global read-only checks via npm:**
  ```bash
  npx hmoc-steward-acp --check
  npx hmoc-steward-acp --diagnostics
  ```

</details>

<details>
<summary><strong>Manual clone-and-build and read-only diagnostics (<code>--check</code> / <code>--diagnostics</code>)</strong></summary>

What the 1-command bootstrap ([install.sh](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.sh) / [install.ps1](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.ps1)) does safely: it clones or updates shallow `main` into `~/.local/share/hmoc-steward-acp` (`$env:LOCALAPPDATA\hmoc-steward-acp` on Windows), installs frozen dependencies (`bun install --frozen-lockfile`), builds `dist/tui.js`, stops without modifying any existing `opencode.json` if anything fails or the directory is dirty, and wires OpenCode cleanly while preserving existing plugins, comments, and disable selectors.

Prefer running each step explicitly? Clone `main` and build `dist/tui.js` (requires `git`, `Bun >= 1.3.0`, and `Node.js >= 20`):

```bash
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

Then wire **one** mutually exclusive scope from the cloned directory (on Windows PowerShell, clone to `$env:LOCALAPPDATA\hmoc-steward-acp` and replace `"$(pwd)"` with `(Get-Location).Path`):

- **Global scope:**
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)"
  ```
  Confirmed deferred wiring (global scope only, when exit code `2` reports zero active Harnesses resolve):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force
  ```
- **Project scope** (keep `--project` on every project-scoped command):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo
  ```
  Confirmed missing-all deferral (preserving `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

**Already have a local checkout? Diagnose read-only first (no build or config writes):**

- Global scope:
  ```bash
  node bin/hmoc-steward-acp.mjs --check        # host, Harnesses, and resolved global target config
  node bin/hmoc-steward-acp.mjs --diagnostics  # redacted diagnostic report (add --json for JSON)
  ```
- Project scope (keep `--project` on every command):
  ```bash
  node bin/hmoc-steward-acp.mjs --check --project /path/to/repo        # host, Harnesses, and resolved project config
  node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo  # redacted report for that project scope
  ```

`--check` prints the resolved target config path and detected binaries; alone it proves neither `dist/tui.js` presence nor vendor authentication.

</details>

<details>
<summary><strong>Runtime environment rules (WSL, offline recovery, disable selectors, and <code>github:...</code> caveat)</strong></summary>

- **WSL / OpenCode server environment:** Diagnose and wire inside the OpenCode server's own runtime environment (for example inside WSL matching the server's checkout and `PATH`; never mix a Windows `PATH` with a WSL OpenCode server).
- **Offline or incomplete build recovery:** If `git clone`, `bun install --frozen-lockfile`, or `bun scripts/build-npm.ts` fails — or `dist/tui.js` is missing — stop without modifying any existing working `opencode.json` registration.
- **Preserve disable selectors:** Never remove existing disable selectors (`"-hmoc-steward-acp"` or `"-hivemind-steward-oc-devin"`) unless you explicitly intend to re-enable the plugin.
- **Why not `opencode plugin add github:...` or bare `npx github:...`?** OpenCode's embedded plugin installer currently fails on git-dependency build preparation, and npm 12 blocks git specs by default (`allow-git=none`). Use the 1-line npm install, 1-command GitHub auto install, or manual clone-and-build flow above.

</details>

## Easy configuration and all options

The zero-config default works immediately after install. When you want to customize binary paths, subagent isolation, compatibility adapter opt-in (`optIn`), or deny persistence, pick whichever of the three paths fits best.

### Way A — Guided CLI configurator (interactive terminal)

Run `--configure` in an interactive terminal to choose a ready-made preset or walk through custom options (add `--configure --reset` to clear saved `optIn` and binary overrides or recover from conflicting options). It previews exact edits before writing, preserves JSONC comments and disable selectors (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`), never writes credentials, and fails closed cleanly in non-TTY or CI shells so scripts never hang.

- **From GitHub install — global scope (macOS / Linux / WSL):**
  ```bash
  node ~/.local/share/hmoc-steward-acp/bin/hmoc-steward-acp.mjs --spec ~/.local/share/hmoc-steward-acp --configure
  ```
- **From GitHub install — project scope (macOS / Linux / WSL):**
  ```bash
  node ~/.local/share/hmoc-steward-acp/bin/hmoc-steward-acp.mjs --spec ~/.local/share/hmoc-steward-acp --project /path/to/repo --configure
  ```
- **From GitHub install — global scope (Windows PowerShell):**
  ```powershell
  node "$env:LOCALAPPDATA\hmoc-steward-acp\bin\hmoc-steward-acp.mjs" --spec "$env:LOCALAPPDATA\hmoc-steward-acp" --configure
  ```
- **From GitHub install — project scope (Windows PowerShell):**
  ```powershell
  node "$env:LOCALAPPDATA\hmoc-steward-acp\bin\hmoc-steward-acp.mjs" --spec "$env:LOCALAPPDATA\hmoc-steward-acp" --project "C:\path\to\repo" --configure
  ```
- **From verified npm install — global scope:**
  ```bash
  npx hmoc-steward-acp --configure
  ```
- **From verified npm install — project scope:**
  ```bash
  npx hmoc-steward-acp --project /path/to/repo --configure
  ```

### Way B — Live in-app UI (zero JSON editing)

- **OpenCode TUI:** Run `/acp-harnesses` (aliases `/harnesses` and `/acp`, command `steward.acp.harnesses`).
- **OpenCode Desktop GUI:** Open **Settings** > **ACP Harnesses** (requires OpenCode `>= 2.6.0`; server and TUI support OpenCode V2 `>=2.1.4 <3`).

Manage health checks, binary overrides, bridge modes, `[OFF · compat]` compatibility adapter toggles, saved denies, accounts, and harness-scoped environment variables directly inside OpenCode. A fresh UI edit in `/acp-harnesses` or Desktop Settings survives per field until the corresponding declarative `opencode.json(c)` option changes; when that declarative option changes, the updated declarative value takes precedence automatically. This per-field precedence covers `harnesses.<id>.bin`, `harnesses.<id>.bridge`, and compatibility-adapter `harnesses.<id>.optIn` (`true | false`, compatibility adapters only).

### Way C — Copy-paste `opencode.json` presets

For manual wiring or version-controlled project configs, place one preset inside `opencode.json` (or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`), replacing any older `hmoc-steward-acp` entry instead of adding a duplicate.

**1. Zero-config default** — registers Devin, Antigravity, and Cursor / Grok Build by default (leaving Claude Agent ACP and GitHub Copilot off as `[OFF · compat]` compatibility adapters unless opted in or preserved from existing setups), with cross-provider `subagent` bridge (`true`) and `granularDenyPolicy: "explicit-only"`:

```jsonc
{
  "plugins": [
    // Use your local built checkout path (for example "/path/to/hmoc-steward-acp") for GitHub installs,
    // or "hmoc-steward-acp" after verifying the live npm version.
    "hmoc-steward-acp"
  ]
}
```

**2. Strict same-provider isolation** — lets each Harness call `"self"`, OpenCode native providers, and same-provider agents while refusing other foreign ACP Harnesses (`"same-provider-auto"` enables same-provider bridging only when eligible tools or custom same-provider subagents exist on Turn 1; a warm `"same-provider-auto"` session that starts with zero eligible tools stays dormant without a bridge until session reconnect or a model/provider switch; omit `claude-acp` / `github-copilot` or set `"optIn": false` if you do not want to activate those compatibility adapters):

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "devin": { "bridge": "same-provider" },
          "antigravity": { "bridge": "same-provider" },
          "cursor": { "bridge": "same-provider" },
          "claude-acp": { "optIn": true, "bridge": "same-provider" },
          "github-copilot": { "optIn": true, "bridge": "same-provider-auto" }
        }
      }
    }
  ]
}
```

**3. Custom binary paths and persistent plain denies:**

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "granularDenyPolicy": "persist-plain-reject",
        "harnesses": {
          "devin": { "bin": "devin" },
          "antigravity": {
            "bin": "/opt/antigravity-acp/agy_acp_server.par",
            "bridge": true
          }
        }
      }
    }
  ]
}
```

**4. Enable or explicitly keep off compatibility adapters** — activates Claude Agent ACP and explicitly keeps GitHub Copilot off (useful when an existing environment variable or saved credential would otherwise auto-preserve it):

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "claude-acp": { "optIn": true },
          "github-copilot": { "optIn": false }
        }
      }
    }
  ]
}
```

**5. Per-project disable / opt-out** — disables Steward in one repository without touching your global OpenCode config (the legacy alias `"-hivemind-steward-oc-devin"` remains supported with a deprecation warning):

```json
{ "plugins": ["-hmoc-steward-acp"] }
```

### Complete options and installer flags reference

| Setting / Flag | Values | Default | Effect |
|---|---|---|---|
| `harnesses.<id>.bin` | Non-empty executable path or command | Auto-detected | Explicit executable override for `devin`, `antigravity`, `claude-acp`, `cursor`, or `github-copilot`. Fails closed if unresolved without falling through. |
| `harnesses.<id>.bridge` | `true` \| `false` \| `"same-provider"` \| `"same-provider-auto"` | `true` | Controls pooled loopback `opencode_subagent` / `opencode_subagent_cancel` and bridged host tool callbacks. `true` enables cross-provider calls; `"same-provider"` / `"same-provider-auto"` block other foreign ACP Harnesses; `false` disables callbacks fail-closed. Under `"same-provider-auto"`, a warm session that starts with zero eligible tools stays dormant without a bridge until session reconnect or a model/provider switch. |
| `harnesses.<id>.optIn` | `true` \| `false` | `false` (auto-preserved if previously configured) | Enables or explicitly keeps off an opt-in compatibility adapter (`claude-acp` or `github-copilot`). Existing users with saved credentials, binary overrides, env vars, or agent references stay active unless `"optIn": false` is set. Follows the same per-field precedence as `bin` and `bridge`, so changing `optIn` in `opencode.json(c)` supersedes older UI toggles. Ignored with a warning on default providers (`devin`, `antigravity`, `cursor`). |
| `granularDenyPolicy` | `"explicit-only"` \| `"persist-plain-reject"` | `"explicit-only"` | Top-level option. `"explicit-only"` keeps plain permission rejections one-time; `"persist-plain-reject"` persists exact per-project, per-account denials. |
| `HMOC_STEWARD_STARTUP_DISCOVERY` | `"off"` (env var) | Unset (enabled) | Skips startup model discovery for a single OpenCode process. |
| `--scope` | `global` \| `project` | `global` | Chooses global vs project target config (mutually exclusive with `--project` when set to `global`). |
| `--project [dir]` | Optional directory path | Current working directory | Targets resolved project config (`opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`). Keep `--project` on every project-scoped command. |
| `--spec <spec>` | Local checkout path or package spec | `"hmoc-steward-acp"` | Package spec written to `plugins` (use `"$(pwd)"` or `(Get-Location).Path` for local GitHub builds). |
| `--configure [--reset]` | Flag (interactive TTY only) | Off | Launches the guided interactive CLI configurator (presets or custom walkthrough); previews edits, preserves JSONC comments and disable selectors, and fails closed in non-TTY/CI shells. Add `--reset` with `--configure` to clear saved `optIn` and binary overrides (rejected without `--configure`). |
| `--check` | Flag (read-only) | Off | Prints OpenCode V2 detection, resolved Harness binaries, and resolved target config path without writing files (proves neither `dist/tui.js` presence nor vendor auth). |
| `--diagnostics [--json]` | Flag (read-only) | Off | Emits a secret- and home-path-redacted compatibility report (`--json` for raw JSON) with a prefilled issue link only when a true conflict is found. |
| `--force` | Flag | Off | Permits deferred wiring **only** when exit code `2` is caused by zero active Harnesses resolving (never bypasses invalid explicit overrides; keep `--project` for project scope). |
| `--version` | Flag | Off | Prints the installed CLI package version and exits. |

Inside `harnesses.<id>`, active keys are `bin`, `bridge`, and (for compatibility adapters) `optIn`. `harnesses.claude` (maps to `harnesses["claude-acp"]`), `harnesses["grok-build"]`, and `harnesses.grok` (map to `harnesses.cursor`) emit a deprecation warning and map to their canonical IDs. The retired `models` and `runtimeVariant` keys (GitHub Copilot uses `@github/copilot --acp` directly) and unknown future keys log a startup warning and are ignored, while known credential-shaped keys and retired keys (such as `enabled`, permission-bypass, or model/thinking keys) refuse plugin load by name.

## Key features

### 1. Three default ACP Harnesses plus two opt-in compatibility adapters

**Devin** (`devin`), **Antigravity** (`antigravity`), and **Cursor / Grok Build** (`cursor`) register out of the box as default providers. **Claude Agent ACP** (`claude-acp`) and **GitHub Copilot** (`github-copilot-acp`) are **opt-in compatibility adapters** so users who already rely on OpenCode's built-in Claude and GitHub Copilot providers do not get duplicate model pickers or duplicate sign-in entries.

- **Enable or disable a compatibility adapter:** Set `"optIn": true` (or `"optIn": false` to explicitly stay off) under `options.harnesses["claude-acp"]` or `options.harnesses["github-copilot"]` in `opencode.json(c)`, or toggle it live in `/acp-harnesses` (shown with `[OFF · compat]` when inactive).
- **Existing setups stay active automatically:** If you already have saved credentials, binary overrides, environment overrides (`CLAUDE_ACP_BIN`, `CLAUDE_CODE_ACP`, `COPILOT_ACP_BIN`), or agent references for a compatibility adapter, Steward keeps it active automatically unless you explicitly set `"optIn": false`.

Each active Harness registers as an OpenCode provider with isolated environment overrides and vendor-native sign-in. See the single canonical [Five-vendor prerequisites and official sign-in](./docs/support.md#five-vendor-prerequisites-and-official-sign-in) table for official vendor download links, `Node >= 22` requirements for npm Claude ACP / Copilot CLI routes, and vendor identity verification guidance. Startup discovery never auto-downloads package runners; pinned `npx` fallbacks run on demand only.

| Harness | Default tier | OpenCode provider | Delegate agent | Local resolution order (pinned `npx` fallback separate) | Sign-in |
|---|---|---|---|---|---|
| **Devin** | Default | `devin` | `devin-delegate` | `harnesses.devin.bin`, then `DEVIN_BIN`, then `devin acp` (`PATH` / standard install paths) | `devin auth login` or `WINDSURF_API_KEY` |
| **Antigravity** | Default | `antigravity` | `antigravity-delegate` | `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy acp`, then verified managed `1.4.3` `agy_acp_server.par` (macOS) / `agy_acp_server.exe` (Windows) fallback (on Linux, install `agy` or set `AGY_ACP_BIN` / `harnesses.antigravity.bin`) | `agy acp --login`, `/connect`, ACP `authenticate`, or `GEMINI_API_KEY` |
| **Cursor / Grok Build** | Default | `cursor` | `cursor-delegate` | `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, then `harnesses.cursor.bin` (aliases `harnesses["grok-build"]`, `harnesses.grok`), then verified local `cursor-agent`, `agent`, `grok`, or `~/.grok/bin/agent-host` (`2026.12.10` / unified Grok Build, no unverified auto-download) | `grok login`, `cursor-agent login`, `XAI_API_KEY`, or `CURSOR_API_KEY` |
| **Claude Agent ACP** | Compatibility (opt-in) | `claude-acp` | `claude-acp-delegate` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, then `harnesses["claude-acp"].bin`, then local `claude-agent-acp` (on-demand fallback: pinned `npx -y @agentclientprotocol/claude-agent-acp@0.118.1`, `Node >= 22`) | `claude auth login` or `ANTHROPIC_API_KEY` |
| **GitHub Copilot** | Compatibility (opt-in) | `github-copilot-acp` | `github-copilot-delegate` | `COPILOT_ACP_BIN`, then `harnesses["github-copilot"].bin`, then local `copilot --acp` (on-demand fallback: pinned `npx -y @github/copilot@1.0.129 --acp` with `Node >= 22`) | `copilot login` / `/login`, GitHub Copilot OAuth, or `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

> **Built-in `google-ai-plan` vs Steward `antigravity/*`:** OpenCode's native `google-ai-plan` pilot connects an eligible Google AI Ultra plan to Gemini models with zero plugin setup under Google's [Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services). Use Steward's `antigravity/*` when you want OpenCode to drive your local Antigravity CLI or ACP server and expose whatever models it advertises, noting that consumer Antigravity CLI accounts allow Interactions data collection unless opted out in settings (business, Workspace, and GCP terms differ). See [Google AI Ultra vs Antigravity](./docs/support.md#google-ai-ultra-vs-antigravity), [OpenCode Providers](https://opencode.ai/docs/providers/#google), and the [Antigravity CLI documentation repository](https://github.com/google-antigravity/antigravity-cli).

### 2. Zero-setup startup discovery and honest model catalogs

- **No setup wizard or probe prompts:** At plugin load, `hmoc-steward-acp` runs a bounded startup discovery (`session/new` with zero `session/prompt` frames and no silent sign-in) and publishes only the models and effort variants each Harness actually advertises.
- **Exact effort variants:** Select `provider/model` or `provider/model#variant` (such as `devin/swe-2-high#max`) directly in the OpenCode model picker.
- **Honest default routes (`nd-delegate`):** When concrete models are discovered, `nd-delegate` is deprecated from pickers while remaining resolvable for explicit refs. When no live catalog is cached, it stays active as **Foreign-default route**, and on verified zero-model sessions such as Free GitHub Copilot `1.0.129`, the picker displays **"Auto / Account default"** (`nd-delegate`) without fabricating vendor model IDs.
- **Per-process bypass:** Set `HMOC_STEWARD_STARTUP_DISCOVERY=off` to skip startup discovery for a single process.

### 3. Whole-session models, bridged host tools, and native `subagent` delegation

- **Whole-session mode:** Choose `devin/<model>`, `antigravity/<model>`, or `cursor/<model>` (plus `claude-acp/<model>` or `github-copilot-acp/<model>` when opted in) in the model picker to run every turn in that session on that Harness.
- **OpenCode host tools over the local session bridge:** External ACP sessions on supported providers (`devin`, `antigravity`, `cursor`) can invoke eligible OpenCode host tools — `execute` (in Code Mode), `question`, `skill`, and compatible custom plugin tools — alongside wake-first `opencode_subagent` and `opencode_subagent_cancel`, preserving OpenCode permissions, tool cards, error propagation, and mid-turn cancellation without duplicate observation cards.
- **Tool scope boundary:** Vendor-owned built-in filesystem and shell tools (`read`, `edit`, `write`, `shell`) continue to execute inside each vendor CLI itself and remain outside OpenCode's host tool and shell hooks.
- **Child-session mode:** Ask your agent to call OpenCode's builtin `subagent` tool with `agent: "devin-delegate"`, `"antigravity-delegate"`, or `"cursor-delegate"` (and `"claude-acp-delegate"` or `"github-copilot-delegate"` when opted in), optional `model`, and optional `background: true`.
- **Continue and cancel cleanly:** Pass the returned `sessionID` to resume a child conversation through `session/load` when supported. Aborting a turn sends `session/cancel` to the bound foreign session and waits for settlement.

### 4. Multi-account `/connect`, compaction, and restart continuity

- **Native account sync:** Accounts signed in through OpenCode `/connect` stay synchronized with Steward's provider UI without manual credential copying, with isolated per-account directories (including `GROK_HOME` and Windows `APPDATA`/`LOCALAPPDATA`).
- **Transcript ownership:** OpenCode owns your conversation transcript, diffs, tool parts, and checkpoints.
- **Compaction and restarts:** Running `/compact` or restarting OpenCode keeps bound sessions resumable, preserves active agent permissions, and rotates cleanly onto fresh foreign sessions when needed without losing context.

### 5. Native TUI, Desktop GUI, and guided CLI management

- **TUI and Desktop GUI:** Run `/acp-harnesses` (aliases `/harnesses` and `/acp`, command `steward.acp.harnesses`) in the TUI, or open **Settings** > **ACP Harnesses** in Desktop GUI (`gui/plugin.toml`, contract `1.22`, requiring OpenCode `>= 2.6.0`; server and TUI stay compatible across OpenCode V2 `>=2.1.4 <3`).
- **Guided CLI and presets:** Run `--configure` for an interactive terminal walkthrough or copy a verified `opencode.json` preset from [Easy configuration and all options](#easy-configuration-and-all-options).

### 6. Host-mediated permissions, per-project persistence, and diagnostics

- **OpenCode rules always govern:** Foreign `session/request_permission` prompts — including approvals from internal Harness subagents — flow through OpenCode's permission pipeline onto your active session tree, where explicit denies always win and sensitive credential paths (`.env`, `.ssh`, `.aws`) stay protected even under broad allow rules.
- **Per-project `Allow always` persistence:** Selecting **Allow always** on clean single shell commands (saved as exact literal commands without wildcards) or web fetch origins (`https://host/*`) persists in OpenCode's per-project permissions across turns and restarts while honoring OpenCode's save and auto-approval controls. Plain rejections default to one-time refusals (`granularDenyPolicy: "explicit-only"`).
- **Workspace boundaries and redacted diagnostics:** Client-side file reads and writes verify canonical `realpath` containment inside your workspace root and never expose credentials through plugin options. Inspect read-only diagnostics via `node bin/hmoc-steward-acp.mjs --diagnostics` from your cloned checkout (or `npx hmoc-steward-acp --diagnostics` once the live npm version is verified), which includes a prefilled [compatibility conflict issue link](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml) when a true host or Harness conflict is found, or inside an active OpenCode session via `hmoc_steward_doctor` and `/acp-doctor`. Read [SECURITY.md](./SECURITY.md) for the complete threat model.

## Requirements and disabling

- **OpenCode V2:** Required on `PATH` (or `~/.opencode/bin/opencode`) matching `@opencode/plugin` `>=2.1.4 <3` (tested baseline `2.6.7`; Psychoscript Desktop/Web GUI requires `>= 2.6.0`). OpenCode V1 is not supported.
- **Runtime and source-build tools:** `Node.js >= 20` for the CLI installer (`git` and `Bun >= 1.3.0` when cloning and building from GitHub source). npm-based Claude Agent ACP and GitHub Copilot CLI routes require `Node >= 22` (see [Five-vendor prerequisites and official sign-in](./docs/support.md#five-vendor-prerequisites-and-official-sign-in)).
- **At least one active Harness:** Resolvable via `PATH`, environment override, `harnesses.<id>.bin`, or Antigravity's verified managed `1.4.3` fallback on macOS/Windows. When zero active Harnesses resolve, pass `--force` only after confirming deferred wiring (`node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force` for a project config, or `node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force` for global scope).
- **Upgrading from `<= 0.8.1`:** The plugin registration ID is now unified on `hmoc-steward-acp`. On first startup, on-disk data (`provider-secrets.json`, `accounts/`, `antigravity-acp/`, `owned-processes/`) copies once (missing files only, private modes, legacy directory left intact). Declarative `opencode.json(c)` options and OpenCode `/connect` accounts carry over automatically; because OpenCode scopes plugin KV storage by plugin ID, KV-only state (pre-`0.9.0` session bindings, cached catalogs, UI-only `/acp-harnesses` overrides, saved granular denies, and Steward-local KV account index entries) starts fresh cleanly under `hmoc-steward-acp`.

To disable the plugin without uninstalling it, exclude its plugin ID in `opencode.json` (the legacy alias `"-hivemind-steward-oc-devin"` remains supported with a deprecation warning):

```json
{ "plugins": ["-hmoc-steward-acp"] }
```

## End-user guides

- [Quickstart tutorial](./docs/quickstart.md) ([Vietnamese](./docs/quickstart.vi.md)) — prerequisites, 1-command installation, easy configuration, `opencode/big-pickle` privacy guidance, and your first turn
- [Operations guide](./docs/operations.md) ([Vietnamese](./docs/operations.vi.md)) — startup discovery, model selection, child sessions, permissions, and options
- [Support and safety reference](./docs/support.md) ([Vietnamese](./docs/support.vi.md)) — troubleshooting, `--diagnostics` and doctor, `google-ai-plan` vs `antigravity/*`, authentication boundaries, recovery, and platform limits
- [Agent-assisted onboarding](./docs/agent-install.md) ([Vietnamese](./docs/agent-install.vi.md)) — copy-paste setup prompt and onboarding checklist for AI assistants
- [Onboarding skill](./skills/hmoc-steward-acp-onboarding/SKILL.md) — drop-in `SKILL.md` for AI coding assistants
- [Changelog](./CHANGELOG.md) · [Security](./SECURITY.md) · [License](./LICENSE)

## Vietnamese documentation

English is canonical, and all five Vietnamese guides stay aligned with GitHub `main`:

- [Vietnamese README](./docs/README.vi.md)
- [Vietnamese Quickstart guide](./docs/quickstart.vi.md)
- [Vietnamese Operations guide](./docs/operations.vi.md)
- [Vietnamese Support and safety reference](./docs/support.vi.md)
- [Vietnamese Agent-assisted onboarding guide](./docs/agent-install.vi.md)

## Distribution and repository scope

Install `hmoc-steward-acp` from npm (`opencode plugin add hmoc-steward-acp` / `npx hmoc-steward-acp`, kept synced with GitHub releases via the release workflow — verify the live release anytime with `npm view hmoc-steward-acp version`), or from the public GitHub repository at [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) (see [Quick install](#quick-install)). The repository ships the cleaned runtime source, root test suite, CI checks, and end-user documentation. It is **not** open for external developer contributions or pull requests.

## Sponsorship, referrals, and channels

`hmoc-steward-acp` is 100% free to install and use. Every feature behaves identically with or without donations or referral sign-ups; using a referral link supports the author at no extra cost to you.

| Channel | Link | Notes |
|---|---|---|
| **Ko-fi** | [ko-fi.com/shynlee04](https://ko-fi.com/shynlee04) | Direct tip or monthly support |
| **Buy Me a Coffee** | [buymeacoffee.com/shynlee04l](https://buymeacoffee.com/shynlee04l) | Direct one-off coffee support |
| **Freebuff** *(referral)* | [freebuff.com/?ref=…](https://freebuff.com/?ref=ref-6c980d54-a29a-4270-a160-35f13e62a2ff) | External third-party coding tool (author referral; not a bundled Steward harness) |
| **Zap GLM** *(referral)* | [z.ai/subscribe?ic=…](https://z.ai/subscribe?ic=LTWUT4H2RS) | External third-party coding tool (author referral; not a bundled Steward harness) |
| **YouTube channel** | [youtube.com/@Elecosys](https://www.youtube.com/@Elecosys) | Tutorials, demos, and release walkthroughs |
| **YouTube demo** | [youtu.be/tgTFweV7bLo](https://youtu.be/tgTFweV7bLo) | Product walkthrough video |
| **Project portal** | [hivemind-portal.vercel.app/vi](https://hivemind-portal.vercel.app/vi) | Official project portal |
| **GitHub repository** | [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) | Primary source repository and releases |
