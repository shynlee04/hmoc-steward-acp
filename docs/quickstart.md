# Quickstart tutorial

English is canonical. See also the [Vietnamese quickstart guide](./quickstart.vi.md).

This tutorial takes you from an OpenCode V2 installation to your first turn with `hmoc-steward-acp`: check prerequisites, install the plugin, select a model under `devin`, `antigravity`, `claude-acp`, `cursor`, or `github-copilot-acp`, and run your first delegated task.

## 1. Check prerequisites per Harness

You need OpenCode V2 on `PATH` (or `~/.opencode/bin/opencode`) matching the `@opencode/plugin` peer range `>=2.1.4 <3` (tested baseline `2.6.7`; the Psychoscript Desktop/Web GUI plugin requires OpenCode `>= 2.6.0`), plus `git`, `Bun >= 1.3.0`, and `Node.js >= 20` to clone and build from GitHub (npm-based Claude Agent ACP and GitHub Copilot CLI routes require `Node >= 22`). OpenCode V1 hosts cannot load this plugin. If you already have a local checkout, run `node bin/hmoc-steward-acp.mjs --check --project /path/to/repo` (or `--check` for global scope) to inspect OpenCode V2, available Harness executables, and the resolved target config path without writing files, or `node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo` (or `--diagnostics` for global scope) for a redacted environment summary. `--check` alone proves neither `dist/tui.js` presence nor vendor authentication.

You can use any subset of the five active Harnesses across macOS, Linux, WSL, and Windows. See [Five-vendor prerequisites and official sign-in](./support.md#five-vendor-prerequisites-and-official-sign-in) for official vendor download links, `Node >= 22` requirements, and work-identity verification guidance. Startup discovery never auto-downloads package runners; pinned `npx` fallbacks run on demand only.

| Harness | OpenCode provider | Local resolution order (pinned `npx` fallback separate) | Sign-in |
|---|---|---|---|
| **Devin** | `devin` | `harnesses.devin.bin`, `DEVIN_BIN`, then `devin` on `PATH` or standard install locations (`devin acp`) | `devin auth login` or harness-scoped `WINDSURF_API_KEY` |
| **Antigravity** | `antigravity` | `AGY_ACP_BIN`, `harnesses.antigravity.bin`, `agy` on `PATH` or standard home locations (`agy acp`), then verified managed `agy_acp_server.par` (macOS) or `agy_acp_server.exe` (Windows) `1.4.3` fallback when `agy` is absent (on Linux, automatic managed fallback is omitted; install `agy` or set `AGY_ACP_BIN` / `harnesses.antigravity.bin`) | `agy acp --login`, `/connect`, ACP `authenticate`, or `GEMINI_API_KEY` |
| **Claude Agent ACP** | `claude-acp` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `harnesses["claude-acp"].bin`, local `claude-agent-acp` on `PATH` or `~/.local/bin/claude-agent-acp` (on-demand fallback: pinned `npx -y @agentclientprotocol/claude-agent-acp@0.118.1`, `Node >= 22`) | `claude auth login` or harness-scoped `ANTHROPIC_API_KEY` |
| **Cursor / Grok Build** | `cursor` | `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, `harnesses.cursor.bin` (aliases `harnesses["grok-build"]`, `harnesses.grok`), then verified local `cursor-agent`, `agent`, `grok`, or `~/.grok/bin/agent-host` launched in ACP mode (`2026.12.10` / unified Grok Build, no unverified auto-download) | `grok login`, `cursor-agent login`, or harness-scoped `XAI_API_KEY` / `CURSOR_API_KEY` |
| **GitHub Copilot** | `github-copilot-acp` | `COPILOT_ACP_BIN`, `harnesses["github-copilot"].bin`, then local `copilot --acp` / `copilot-language-server --acp` (on-demand fallback: pinned `npx -y @github/copilot@1.0.129 --acp` with `Node >= 22`, or `@github/copilot-language-server@1.582.0` with `runtimeVariant: "language-server"`) | `copilot login`, GitHub Copilot OAuth, or harness-scoped `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

Three rules govern executable detection:

- You do not need all five CLIs installed; a single-Harness setup (such as Antigravity or Cursor / Grok Build alone) works normally.
- On macOS and Windows, `agy acp` is preferred over the managed `1.4.3` `agy_acp_server.{par,exe}` fallback when `agy` is present.
- Explicit binary overrides must point to an executable file; if an explicit override cannot resolve, the plugin stops with an error instead of silently falling back.

> **Built-in `google-ai-plan` vs Steward `antigravity/*`:** If you have an eligible Google AI Ultra plan, only need Gemini models, and accept Google's [Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services), you can use OpenCode's native `google-ai-plan` pilot without installing a plugin (see [OpenCode Providers](https://opencode.ai/docs/providers/#google)). Use Steward's `antigravity/*` when you want to run through your local Antigravity CLI or ACP server and use the models it advertises; consumer Antigravity CLI accounts allow Interactions data collection unless opted out in settings, while business, Workspace, and GCP terms differ. See [Google AI Ultra vs Antigravity](./support.md#google-ai-ultra-vs-antigravity) for full details and primary links.

## 2. Install hmoc-steward-acp

Documentation tracks the live GitHub `main` branch.

Before writing config:

- **WSL / OpenCode server environment:** Diagnose and wire inside the OpenCode server's own runtime environment (for example inside WSL matching the server's checkout and `PATH`, never mixing a Windows `PATH` with a WSL OpenCode server).
- **Offline or incomplete build recovery:** If cloning, `bun install --frozen-lockfile`, or `bun scripts/build-npm.ts` fails—or `dist/tui.js` is missing—stop without modifying any existing working `opencode.json` registration.
- **Preserve disable selectors:** Keep any existing disable selector (`"-hmoc-steward-acp"` or `"-hivemind-steward-oc-devin"`) unless you explicitly intend to re-enable the plugin.

**Primary install — GitHub source checkout (`main`):**

```bash
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

Then choose **one** mutually exclusive scope to wire (do not run both unless you want both files wired):

- **Global scope** — wires your resolved global OpenCode config (`OPENCODE_CONFIG_DIR` when set; otherwise the XDG primary `$XDG_CONFIG_HOME/opencode/opencode.json` or `~/.config/opencode/opencode.json`, falling back on Windows only when that XDG primary directory is absent and an existing `%APPDATA%\opencode` directory is present):
  ```bash
  node bin/hmoc-steward-acp.mjs --check          # read-only check + resolved global target config
  node bin/hmoc-steward-acp.mjs --diagnostics    # redacted report (add --json for machine output)
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)"  # wire global config
  ```
  Confirmed missing-all deferral (global scope only):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force
  ```
- **Project scope** — wires the resolved project config (`opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`); keep `--project` on every project-scoped command:
  ```bash
  node bin/hmoc-steward-acp.mjs --check --project /path/to/repo          # read-only check + resolved project target config
  node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo    # redacted report for that project scope
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo  # wire resolved project config
  ```
  Confirmed missing-all deferral (preserving `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

On Windows PowerShell, clone to `$env:LOCALAPPDATA\hmoc-steward-acp`, build `dist/tui.js`, and wire **one** scope with `--spec (Get-Location).Path` (global) or `--spec (Get-Location).Path --project "C:\path\to\repo"` (project).

**Secondary option — npm registry (verify live version online first):**

Check `npm view hmoc-steward-acp version` first to confirm the published npm release is current before using unpinned npm commands (`opencode plugin add github:...` fails on OpenCode's git-dependency build step, and npm 12 disables bare `npx github:...` by default):

```bash
npm view hmoc-steward-acp version
opencode plugin add hmoc-steward-acp
```

- Global npm scope (`npx hmoc-steward-acp`):
  ```bash
  npx hmoc-steward-acp --check
  npx hmoc-steward-acp --diagnostics
  npx hmoc-steward-acp
  ```
- Project npm scope (preserving `--project`):
  ```bash
  npx hmoc-steward-acp --check --project /path/to/repo
  npx hmoc-steward-acp --diagnostics --project /path/to/repo
  npx hmoc-steward-acp --project /path/to/repo
  ```

For manual project-only installation, add the absolute path to your built checkout (for example `"/path/to/hmoc-steward-acp"`, or `"hmoc-steward-acp"` after verifying the live npm version) to the `plugins` array in the resolved project config (`opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`). Keep your existing plugins, preserve any existing disable selector (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`), and replace any older `hmoc-steward-acp` entry instead of adding a duplicate.

## 3. Run first turns with free opencode/big-pickle

If you have not connected a paid host model provider yet, you can drive the parent OpenCode session with the free no-login model (`opencode/big-pickle`) while delegating child tasks to a Harness model.

> [!IMPORTANT]
> **Data privacy notice for free `opencode/big-pickle` endpoints:** Prompts, file context, and completions sent through `opencode/big-pickle` may be logged and retained by the endpoint provider for model evaluation and training. Do **not** submit confidential, proprietary, regulated, or secret source code, customer data, or credentials while using `opencode/big-pickle`. Switch your OpenCode host model to a private or enterprise-governed provider before working with sensitive repositories.

## 4. Pick a Harness model

At plugin load, before your first prompt, `hmoc-steward-acp` runs a bounded startup discovery pass for each signed-in Harness. It opens one `session/new`, sends zero `session/prompt` frames, starts no task, and publishes only the models and effort variants that server advertises.

1. Open the model picker in the OpenCode TUI or Desktop GUI.
2. Select `devin`, `antigravity`, `claude-acp`, `cursor`, or `github-copilot-acp`, then pick a model (for example `devin/swe-2-high`, `antigravity/<model>`, `claude-acp/<model>`, `cursor/<model>`, or `github-copilot-acp/<model>`).
3. When a model advertises effort choices, pick a variant such as `devin/swe-2-high#max`.
4. To leave the concrete model choice to the foreign session when no live catalog is cached, pick `nd-delegate` (the **Foreign-default route**; when concrete models are discovered, `nd-delegate` is deprecated from pickers while remaining resolvable for explicit refs). When an authenticated Free account—such as Free GitHub Copilot `1.0.129`—opens a valid session without listing explicit models, `nd-delegate` stays active as **"Auto / Account default"**.

Set `HMOC_STEWARD_STARTUP_DISCOVERY=off` to skip startup discovery for one process.

## 5. Delegate your first task

Ask your OpenCode agent to call OpenCode's builtin `subagent` tool with a Harness role agent:

```text
Call subagent with agent "devin-delegate", description "Audit retry logic",
and prompt "Check src/acp.ts for error handling edge cases". Run it in the
foreground and summarize what it found.
```

- The child runs inside a native Devin ACP session while OpenCode displays its transcript, tool parts, diffs, and permission cards.
- When a Harness or one of its internal child agents requests approval, OpenCode shows the prompt directly on your session tree; selecting **Allow always** on a clean single shell command or web fetch origin saves it per project in OpenCode.
- Pass `background: true` to keep working in the parent session while the child runs; OpenCode notifies you when it finishes.
- Pass the returned `sessionID` to continue the same child conversation via `session/load` when supported.
- Use `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, or `"github-copilot-delegate"` for the other active Harnesses, with optional `model: "<provider>/<model>[#<variant>]"` to pin a published model.

Cancelling an active turn sends `session/cancel` to the bound foreign session and waits for settlement. The builtin `subagent` tool continues to work identically for standard OpenCode agents.

## 6. Configure Harness options

When a Harness binary sits outside `PATH`, or when you want to adjust callback bridging or Copilot's runtime variant, configure options in `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "antigravity": {
            "bin": "/opt/antigravity-acp/agy_acp_server.par",
            "bridge": true
          },
          "github-copilot": {
            "runtimeVariant": "cli"
          }
        }
      }
    }
  ]
}
```

- `harnesses.<id>.bin` sets an explicit executable path or command.
- `harnesses.<id>.bridge` accepts `boolean | "same-provider" | "same-provider-auto"` (default `true`, enabling cross-provider `subagent` callbacks).
- `harnesses.<id>.runtimeVariant` selects `"cli"` or `"language-server"` for `github-copilot`.
- Top-level `granularDenyPolicy` accepts `"explicit-only"` (default: plain rejections do not auto-persist) or `"persist-plain-reject"`. A fresh UI edit in `/acp-harnesses` or Desktop Settings survives per field until the corresponding declarative `opencode.json(c)` option changes; when that declarative option changes, the updated declarative value takes precedence automatically.

You can also inspect and edit overrides, accounts, and environment variables interactively through `/acp-harnesses` in the TUI or **Settings** > **ACP Harnesses** in the Desktop GUI (requires OpenCode `>= 2.6.0`). Inside `harnesses.<id>`, `bin`, `bridge`, and `runtimeVariant` are active options; `harnesses.claude` (maps to `harnesses["claude-acp"]`), `harnesses["grok-build"]`, and `harnesses.grok` (map to `harnesses.cursor`) emit a deprecation warning and map to their canonical IDs, `models` and unknown future keys log a warning and are ignored, and known credential-shaped keys alongside retired keys (such as permission-bypass or model/thinking keys) refuse plugin load by name.

## 7. Related guides

- Daily behavior, child sessions, compaction, and permissions: [Operations guide](./operations.md) ([Vietnamese](./operations.vi.md))
- Troubleshooting, `--diagnostics`, authentication, recovery, and platform limits: [Support and safety reference](./support.md) ([Vietnamese](./support.vi.md))
- Copy-paste AI setup workflow: [Agent-assisted onboarding](./agent-install.md) ([Vietnamese](./agent-install.vi.md))
- Overview and security model: [README](../README.md) · [Changelog](../CHANGELOG.md) · [Security](../SECURITY.md)
