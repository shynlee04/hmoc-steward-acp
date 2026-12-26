# Quickstart tutorial

English is canonical. See also the [Vietnamese quickstart guide](./quickstart.vi.md).

This tutorial takes you from an OpenCode V2 installation to your first turn with `hmoc-steward-acp`: check prerequisites, install the plugin in one command, select a model under default providers `devin`, `antigravity`, or `cursor` (or opt-in compatibility adapters `claude-acp` and `github-copilot-acp`), run your first delegated task, and customize options easily.

## 1. Check prerequisites per Harness

You need OpenCode V2 on `PATH` (or `~/.opencode/bin/opencode`) matching the `@opencode/plugin` peer range `>=2.1.4 <3` (tested baseline `2.6.7`; the Psychoscript Desktop/Web GUI plugin requires OpenCode `>= 2.6.0`), plus `Node.js >= 20` for the CLI installer (and `git` plus `Bun >= 1.3.0` when cloning and building from GitHub source; npm-based Claude Agent ACP and GitHub Copilot CLI routes require `Node >= 22`). OpenCode V1 hosts cannot load this plugin. If you already have a local checkout, run `node bin/hmoc-steward-acp.mjs --check --project /path/to/repo` (or `--check` for global scope) to inspect OpenCode V2, available Harness executables, and the resolved target config path without writing files, or `node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo` (or `--diagnostics` for global scope) for a redacted environment summary. `--check` alone proves neither `dist/tui.js` presence nor vendor authentication.

**Devin** (`devin`), **Antigravity** (`antigravity`), and **Cursor / Grok Build** (`cursor`) register by default. **Claude Agent ACP** (`claude-acp`) and **GitHub Copilot** (`github-copilot-acp`) are **opt-in compatibility adapters** so users who already use OpenCode's built-in Claude and GitHub Copilot providers avoid duplicate model pickers and sign-in entries. Enable them with `"optIn": true` under `options.harnesses.<id>` in `opencode.json(c)` or toggle `[OFF · compat]` live in `/acp-harnesses`; existing setups with saved credentials, binary overrides, environment overrides, or agent references stay active automatically unless `"optIn": false` is set.

You can use any subset of these Harnesses across macOS, Linux, WSL, and Windows. See [Five-vendor prerequisites and official sign-in](./support.md#five-vendor-prerequisites-and-official-sign-in) for official vendor download links, `Node >= 22` requirements, and work-identity verification guidance. Startup discovery never auto-downloads package runners; pinned `npx` fallbacks run on demand only.

| Harness | Default tier | OpenCode provider | Local resolution order (pinned `npx` fallback separate) | Sign-in |
|---|---|---|---|---|
| **Devin** | Default | `devin` | `harnesses.devin.bin`, `DEVIN_BIN`, then `devin` on `PATH` or standard install locations (`devin acp`) | `devin auth login` or harness-scoped `WINDSURF_API_KEY` |
| **Antigravity** | Default | `antigravity` | `AGY_ACP_BIN`, `harnesses.antigravity.bin`, `agy` on `PATH` or standard home locations (`agy acp`), then verified managed `agy_acp_server.par` (macOS) or `agy_acp_server.exe` (Windows) `1.4.3` fallback when `agy` is absent (on Linux, automatic managed fallback is omitted; install `agy` or set `AGY_ACP_BIN` / `harnesses.antigravity.bin`) | `agy acp --login`, `/connect`, ACP `authenticate`, or `GEMINI_API_KEY` |
| **Cursor / Grok Build** | Default | `cursor` | `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, `harnesses.cursor.bin` (aliases `harnesses["grok-build"]`, `harnesses.grok`), then verified local `cursor-agent`, `agent`, `grok`, or `~/.grok/bin/agent-host` launched in ACP mode (`2026.12.10` / unified Grok Build, no unverified auto-download) | `grok login`, `cursor-agent login`, or harness-scoped `XAI_API_KEY` / `CURSOR_API_KEY` |
| **Claude Agent ACP** | Compatibility (opt-in) | `claude-acp` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `harnesses["claude-acp"].bin`, local `claude-agent-acp` on `PATH` or `~/.local/bin/claude-agent-acp` (on-demand fallback: pinned `npx -y @agentclientprotocol/claude-agent-acp@0.118.1`, `Node >= 22`) | `claude auth login` or harness-scoped `ANTHROPIC_API_KEY` |
| **GitHub Copilot** | Compatibility (opt-in) | `github-copilot-acp` | `COPILOT_ACP_BIN`, `harnesses["github-copilot"].bin`, then local `copilot --acp` (on-demand fallback: pinned `npx -y @github/copilot@1.0.129 --acp` with `Node >= 22`) | `copilot login` / `/login`, GitHub Copilot OAuth, or harness-scoped `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

Three rules govern executable detection:

- You do not need all five CLIs installed; a single-Harness setup (such as Antigravity or Cursor / Grok Build alone) works normally.
- On macOS and Windows, `agy acp` is preferred over the managed `1.4.3` `agy_acp_server.{par,exe}` fallback when `agy` is present.
- Explicit binary overrides must point to an executable file; if an explicit override cannot resolve, the plugin stops with an error instead of silently falling back.

> **Built-in `google-ai-plan` vs Steward `antigravity/*`:** If you have an eligible Google AI Ultra plan, only need Gemini models, and accept Google's [Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services), you can use OpenCode's native `google-ai-plan` pilot without installing a plugin (see [OpenCode Providers](https://opencode.ai/docs/providers/#google)). Use Steward's `antigravity/*` when you want to run through your local Antigravity CLI or ACP server and use the models it advertises; consumer Antigravity CLI accounts allow Interactions data collection unless opted out in settings, while business, Workspace, and GCP terms differ. See [Google AI Ultra vs Antigravity](./support.md#google-ai-ultra-vs-antigravity) for full details and primary links.

## 2. Install hmoc-steward-acp

Documentation tracks the live GitHub `main` branch. Zero-config by default (no mandatory setup wizard, no hidden login or probe turn) — add `--configure` anytime in an interactive terminal for guided setup.

Want an AI assistant to install and verify everything for you? Follow the [Agent-assisted onboarding guide](./agent-install.md) or load [skills/hmoc-steward-acp-onboarding/SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md) (non-interactive only — never pass `--configure` in a non-TTY shell).

### 1-line npm install *(fastest, no Bun required)*

Stable and synced with GitHub releases via the release workflow (requires `Node.js >= 20`). Check `npm view hmoc-steward-acp version` to confirm the live published npm release before installing (`opencode plugin add github:...` fails on OpenCode's git-dependency build step, and npm 12 blocks bare `npx github:...` by default via `allow-git=none`):

- **Global npm scope** (wires `OPENCODE_CONFIG_DIR` when set; otherwise XDG `$XDG_CONFIG_HOME/opencode/opencode.json` or `~/.config/opencode/opencode.json`, falling back to `%APPDATA%\opencode` on Windows only when that XDG primary directory is absent and `%APPDATA%\opencode` exists):
  ```bash
  npm view hmoc-steward-acp version
  opencode plugin add hmoc-steward-acp
  # or wire via npx (read-only checks, zero-config install, or interactive --configure):
  npx hmoc-steward-acp --check
  npx hmoc-steward-acp --diagnostics
  npx hmoc-steward-acp
  npx hmoc-steward-acp --configure
  ```
- **Project npm scope** (preserving `--project`; wires `opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`):
  ```bash
  npx hmoc-steward-acp --check --project /path/to/repo
  npx hmoc-steward-acp --diagnostics --project /path/to/repo
  npx hmoc-steward-acp --project /path/to/repo
  ```

### 1-command cross-OS GitHub auto install *(tracks live `main`)*

Requires `git`, `Bun >= 1.3.0`, and `Node.js >= 20` — no Bun? Use the 1-line npm install above. Choose **one** mutually exclusive scope (do not run both unless you want both files wired):

- **macOS / Linux / WSL — global scope:**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash
  # or with interactive guided setup (TTY only):
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- --configure
  ```
- **macOS / Linux / WSL — project scope** (wires resolved project config — `opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- --project /path/to/repo
  ```
- **Windows PowerShell — global scope:**
  ```powershell
  irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex
  # or with interactive guided setup (TTY only):
  try { $env:HMOC_CONFIGURE=1; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_CONFIGURE -ErrorAction SilentlyContinue }
  ```
- **Windows PowerShell — project scope** (session-safe, cleans up `HMOC_PROJECT_DIR` automatically):
  ```powershell
  try { $env:HMOC_PROJECT_DIR="C:\path\to\repo"; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_PROJECT_DIR -ErrorAction SilentlyContinue }
  ```

> **Only have Claude Agent ACP or GitHub Copilot installed?** Pass `--force` to wire OpenCode anyway (for example `npx hmoc-steward-acp --force`, `bash -s -- --force`, or on Windows PowerShell `try { $env:HMOC_FORCE=1; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_FORCE -ErrorAction SilentlyContinue }`), then enable the `[OFF · compat]` adapter in `/acp-harnesses` (or toggle it directly in `--configure`).

The bootstrap script ([install.sh](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.sh) / [install.ps1](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.ps1)) clones or updates shallow `main` into `~/.local/share/hmoc-steward-acp` (`$env:LOCALAPPDATA\hmoc-steward-acp` on Windows), installs frozen dependencies, builds `dist/tui.js`, stops without editing `opencode.json` if the build fails or the checkout is dirty, and wires OpenCode cleanly.

<details>
<summary><strong>Manual clone-and-build, WSL/offline rules, and manual JSON wiring</strong></summary>

Before writing config:

- **WSL / OpenCode server environment:** Diagnose and wire inside the OpenCode server's own runtime environment (for example inside WSL matching the server's checkout and `PATH`, never mixing a Windows `PATH` with a WSL OpenCode server).
- **Offline or incomplete build recovery:** If cloning, `bun install --frozen-lockfile`, or `bun scripts/build-npm.ts` fails — or `dist/tui.js` is missing — stop without modifying any existing working `opencode.json` registration.
- **Preserve disable selectors:** Keep any existing disable selector (`"-hmoc-steward-acp"` or `"-hivemind-steward-oc-devin"`) unless you explicitly intend to re-enable the plugin.

```bash
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

Then wire **one** mutually exclusive scope (on Windows PowerShell, clone to `$env:LOCALAPPDATA\hmoc-steward-acp` and use `--spec (Get-Location).Path`):

- **Global scope:**
  ```bash
  node bin/hmoc-steward-acp.mjs --check          # read-only check + resolved global target config
  node bin/hmoc-steward-acp.mjs --diagnostics    # redacted report (add --json for machine output)
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)"  # wire global config
  ```
  Confirmed missing-all deferral (global scope only):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force
  ```
- **Project scope** (keep `--project` on every project-scoped command):
  ```bash
  node bin/hmoc-steward-acp.mjs --check --project /path/to/repo          # read-only check + resolved project target config
  node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo    # redacted report for that project scope
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo  # wire resolved project config
  ```
  Confirmed missing-all deferral (preserving `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

For manual project-only installation, add the absolute path to your built checkout (for example `"/path/to/hmoc-steward-acp"`, or `"hmoc-steward-acp"` after verifying the live npm version) to the `plugins` array in the resolved project config (`opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`). Keep your existing plugins, preserve any existing disable selector (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`), and replace any older `hmoc-steward-acp` entry instead of adding a duplicate.

</details>

## 3. Run first turns with free opencode/big-pickle

If you have not connected a paid host model provider yet, you can drive the parent OpenCode session with the free no-login model (`opencode/big-pickle`) while delegating child tasks to a Harness model.

> [!IMPORTANT]
> **Data privacy notice for free `opencode/big-pickle` endpoints:** Prompts, file context, and completions sent through `opencode/big-pickle` may be logged and retained by the endpoint provider for model evaluation and training. Do **not** submit confidential, proprietary, regulated, or secret source code, customer data, or credentials while using `opencode/big-pickle`. Switch your OpenCode host model to a private or enterprise-governed provider before working with sensitive repositories.

## 4. Pick a Harness model

At plugin load, before your first prompt, `hmoc-steward-acp` runs a bounded startup discovery pass for each signed-in Harness. It opens one `session/new`, sends zero `session/prompt` frames, starts no task, and publishes only the models and effort variants that server advertises.

1. Open the model picker in the OpenCode TUI or Desktop GUI.
2. Select `devin`, `antigravity`, or `cursor` — or opt-in compatibility adapters `claude-acp` or `github-copilot-acp` once enabled via `"optIn": true`, `/acp-harnesses`, or an auto-preserved existing setup — then pick a model (for example `devin/swe-2-high`, `antigravity/<model>`, `cursor/<model>`, `claude-acp/<model>`, or `github-copilot-acp/<model>`).
3. When a model advertises effort choices, pick a variant such as `devin/swe-2-high#max`.
4. To leave the concrete model choice to the foreign session when no live catalog is cached, pick `nd-delegate` (the **Foreign-default route**; when concrete models are discovered, `nd-delegate` is deprecated from pickers while remaining resolvable for explicit refs). When an authenticated Free account — such as Free GitHub Copilot `1.0.129` — opens a valid session without listing explicit models, `nd-delegate` stays active as **"Auto / Account default"**.

Set `HMOC_STEWARD_STARTUP_DISCOVERY=off` to skip startup discovery for one process.

## 5. Delegate your first task

Ask your OpenCode agent to call OpenCode's builtin `subagent` tool with a Harness role agent:

```text
Call subagent with agent "devin-delegate", description "Audit retry logic",
and prompt "Check src/acp.ts for error handling edge cases". Run it in the
foreground and summarize what it found.
```

- The child runs inside a native Devin ACP session while OpenCode displays its transcript, tool parts, diffs, and permission cards.
- External ACP sessions on supported providers (`devin`, `antigravity`, `cursor`) can invoke eligible OpenCode host tools (`execute` in Code Mode, `question`, `skill`, and compatible custom plugin tools) alongside wake-first `opencode_subagent` and `opencode_subagent_cancel` over the local session bridge, preserving OpenCode permissions, tool cards, error propagation, and mid-turn cancellation.
- **Tool scope boundary:** Vendor-owned built-in filesystem and shell tools (`read`, `edit`, `write`, `shell`) execute inside the vendor CLI itself and remain outside OpenCode's host tool and shell hooks.
- When a Harness or one of its internal child agents requests approval, OpenCode shows the prompt directly on your session tree; selecting **Allow always** on a clean single shell command or web fetch origin saves it per project in OpenCode.
- Pass `background: true` to keep working in the parent session while the child runs; OpenCode notifies you when it finishes.
- Pass the returned `sessionID` to continue the same child conversation via `session/load` when supported.
- Use `"antigravity-delegate"` or `"cursor-delegate"` for the other default Harnesses (and `"claude-acp-delegate"` or `"github-copilot-delegate"` once opted in), with optional `model: "<provider>/<model>[#<variant>]"` to pin a published model.

Cancelling an active turn sends `session/cancel` to the bound foreign session and waits for settlement. The builtin `subagent` tool continues to work identically for standard OpenCode agents.

## 6. Easy configuration and all options

Choose any of three ways to configure binary paths, callback bridging, compatibility adapter opt-in (`optIn`), or deny persistence.

### Way A — Guided CLI configurator (interactive terminal)

Run `--configure` in a live terminal to pick a preset or step through custom options. It previews edits before saving, preserves JSONC comments and disable selectors (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`), never writes credentials, and fails closed cleanly in non-TTY or CI shells so automation never hangs.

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
- **OpenCode Desktop GUI:** Open **Settings** > **ACP Harnesses** (requires OpenCode `>= 2.6.0`).

A fresh UI edit in `/acp-harnesses` or Desktop Settings (including toggling `[OFF · compat]` compatibility adapters live) survives per field until the corresponding declarative `opencode.json(c)` option changes; when that declarative option changes, the updated declarative value takes precedence automatically.

### Way C — Copy-paste `opencode.json` presets

**1. Zero-config default** (auto-discovers installed Harnesses, cross-provider `subagent` bridge `true`, `granularDenyPolicy: "explicit-only"`):

```jsonc
{
  "plugins": [
    // Replace with your absolute built checkout path for GitHub installs,
    // or keep "hmoc-steward-acp" after verifying the live npm version.
    "hmoc-steward-acp"
  ]
}
```

**2. Strict same-provider isolation** (`bridge: "same-provider"` or `"same-provider-auto"`; `"same-provider-auto"` enables same-provider bridging only when eligible tools or custom same-provider subagents exist on Turn 1; a warm `"same-provider-auto"` session that starts with zero eligible tools stays dormant without a bridge until session reconnect or a model/provider switch; omit `claude-acp` / `github-copilot` or set `"optIn": false` if you do not want to activate those compatibility adapters):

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

**4. Enable or explicitly keep off compatibility adapters** (`harnesses.<id>.optIn`):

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

**5. Per-project disable / opt-out** (disables Steward for one repository without changing global config):

```json
{ "plugins": ["-hmoc-steward-acp"] }
```

### Complete options and installer flags reference

| Setting / Flag | Values | Default | Effect |
|---|---|---|---|
| `harnesses.<id>.bin` | Executable path or command | Auto-detected | Explicit executable override; fails closed if unresolved. |
| `harnesses.<id>.bridge` | `true` \| `false` \| `"same-provider"` \| `"same-provider-auto"` | `true` | Controls pooled loopback `opencode_subagent` callbacks (`true`: cross-provider; `"same-provider"` / `"same-provider-auto"`: same provider + OpenCode native + `"self"`; `false`: disabled). Under `"same-provider-auto"`, a warm session that starts with zero eligible tools stays dormant without a bridge until session reconnect or a model/provider switch. |
| `harnesses.<id>.optIn` | `true` \| `false` | `false` (auto-preserved if previously configured) | Enables or explicitly keeps off an opt-in compatibility adapter (`claude-acp` or `github-copilot`). Existing setups with saved credentials, binary overrides, env vars, or agent references stay active unless `"optIn": false` is set. Ignored with a warning on default providers. |
| `granularDenyPolicy` | `"explicit-only"` \| `"persist-plain-reject"` | `"explicit-only"` | Controls whether plain permission rejections persist per project and account. |
| `HMOC_STEWARD_STARTUP_DISCOVERY` | `"off"` (env var) | Unset (enabled) | Skips startup model discovery for one OpenCode process. |
| `--scope` / `--project [dir]` | `global` \| `project` / optional dir | `global` | Selects global vs resolved project config (`opencode.json` or `.opencode/opencode.jsonc` / `.opencode/opencode.json`). |
| `--spec <spec>` | Path or package spec | `"hmoc-steward-acp"` | Package spec written to `plugins`. |
| `--configure [--reset]` | Flags (TTY only) | Off | Guided interactive CLI configurator (add `--reset` to clear saved `optIn` and binary overrides; rejected without `--configure`); fails closed in non-TTY/CI shells. |
| `--check` / `--diagnostics [--json]` | Flags (read-only) | Off | Inspects host/Harnesses or outputs a redacted compatibility report without editing files. |
| `--force` / `--version` | Flags | Off | `--force` defers wiring only when zero active Harnesses resolve; `--version` prints CLI version. |

Inside `harnesses.<id>`, `bin`, `bridge`, and (for compatibility adapters) `optIn` are active options; `harnesses.claude` (maps to `harnesses["claude-acp"]`), `harnesses["grok-build"]`, and `harnesses.grok` (map to `harnesses.cursor`) emit a deprecation warning and map to their canonical IDs, `models`, legacy `runtimeVariant` (GitHub Copilot uses `@github/copilot --acp` directly), and unknown future keys log a warning and are ignored, and known credential-shaped keys alongside retired keys (such as `enabled`, permission-bypass, or model/thinking keys) refuse plugin load by name.

## 7. Related guides

- Daily behavior, child sessions, compaction, and permissions: [Operations guide](./operations.md) ([Vietnamese](./operations.vi.md))
- Troubleshooting, `--diagnostics`, authentication, recovery, and platform limits: [Support and safety reference](./support.md) ([Vietnamese](./support.vi.md))
- Copy-paste AI setup workflow: [Agent-assisted onboarding](./agent-install.md) ([Vietnamese](./agent-install.vi.md))
- Overview and security model: [README](../README.md) · [Changelog](../CHANGELOG.md) · [Security](../SECURITY.md)
