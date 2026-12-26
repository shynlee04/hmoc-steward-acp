# Agent-assisted onboarding guide

English is canonical. See also the [Vietnamese agent-assisted onboarding guide](./agent-install.vi.md).

Use this guide when you want an AI coding assistant — or a quick copy-paste prompt inside OpenCode — to check prerequisites, install `hmoc-steward-acp`, wire `opencode.json`, and verify your Harness setup safely. Documentation tracks the live GitHub `main` branch.

## 1. Option A: Drop in the onboarding skill

If your assistant supports `SKILL.md` skills, copy [skills/hmoc-steward-acp-onboarding/SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md) into your personal or project skills directory (for example `.opencode/skills/hmoc-steward-acp-onboarding/SKILL.md`). Then ask your assistant to set up `hmoc-steward-acp`.

## 2. Option B: Copy-paste setup prompt

If you are starting from a fresh assistant session without installing the skill file, paste this prompt verbatim:

```text
Help me install and verify hmoc-steward-acp (live-verified npm or GitHub source main) for OpenCode V2 using only verified non-interactive commands and flags:
1. Run diagnosis and wiring inside the OpenCode server's own runtime environment (for example inside WSL matching the server's checkout and PATH; never mix Windows PATH with a WSL OpenCode server). Never install an unverified npm version pin; check `npm view hmoc-steward-acp version` first when using npm (stable, synced with GitHub releases, requires Node.js >= 20, no Bun needed). Never pass `--configure` in a non-TTY assistant shell — `--configure` is an interactive TTY menu for my own terminal that fails closed in non-TTY shells.
2. If I already have a local hmoc-steward-acp checkout, diagnose read-only first without cloning, building, or editing config: run `node bin/hmoc-steward-acp.mjs --check --project /path/to/repo` (or `--check` for global scope) and summarize my OpenCode V2 version, resolved target config path, and which of the five Harnesses (`devin`, `antigravity`, `claude-acp`, `cursor` / Grok Build, `github-copilot`) were detected (remember `--check` alone proves neither `dist/tui.js` presence nor authentication). If a compatibility conflict appears, also run `node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo` (or `--diagnostics` for global scope) for a redacted summary (or `hmoc_steward_doctor` / `/acp-doctor` once loaded in OpenCode).
3. For a fresh install, wire ONE mutually exclusive scope (global or project):
   - Fast npm path (no Bun required; verify `npm view hmoc-steward-acp version` first): `opencode plugin add hmoc-steward-acp` or `npx hmoc-steward-acp` (add `--project /path/to/repo` for project scope). Never use `opencode plugin add github:...` (fails on git-dep build prep) or bare `npx github:...` (blocked by npm 12 `allow-git=none`).
   - GitHub `main` source path (requires `git`, `Bun >= 1.3.0`, and `Node.js >= 20`; npm Claude ACP / Copilot CLI routes require `Node >= 22`, see `docs/support.md#five-vendor-prerequisites-and-official-sign-in`): prefer cloning `https://github.com/shynlee04/hmoc-steward-acp.git` into `~/.local/share/hmoc-steward-acp` (`$env:LOCALAPPDATA\hmoc-steward-acp` on Windows PowerShell) and running the local `scripts/install.sh` / `scripts/install.ps1` (or inspecting the raw script `https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh` / `https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1` before running it locally; for project scope on PowerShell, wrap `$env:HMOC_PROJECT_DIR="C:\path\to\repo"` in `try { ... } finally { Remove-Item Env:HMOC_PROJECT_DIR -ErrorAction SilentlyContinue }`), or run manual `bun install --frozen-lockfile`, `bun scripts/build-npm.ts`, and `node bin/hmoc-steward-acp.mjs --spec "$(pwd)"` (`--spec (Get-Location).Path` on PowerShell; add `--project /path/to/repo` for project scope). If cloning or building fails — or `dist/tui.js` is missing — stop without modifying any existing working `opencode.json` registration.
4. Exit code `2` has two distinct causes (invalid explicit override, or zero active Harnesses resolving — including setups where only unopted-in Claude Agent ACP or GitHub Copilot are installed); pass `--force` only when zero active Harnesses resolve, only with my explicit confirmation, and always preserve `--project` when wiring a project. Replace any older `hmoc-steward-acp` entry instead of adding a duplicate, and preserve existing disable selectors (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`).
5. Never write API keys, tokens, `enabled`, or other retired keys (such as permission-bypass or model/thinking keys) into `opencode.json`. Inside `plugins[].options.harnesses.<id>`, active keys are `bin`, `bridge` (`boolean | "same-provider" | "same-provider-auto"`), and (for opt-in compatibility adapters `claude-acp` and `github-copilot`) `optIn` (`true` or `false`); top-level `granularDenyPolicy` accepts `"explicit-only"` (default) or `"persist-plain-reject"`.
6. After wiring, remind me to run `opencode reload`, note that `devin`, `antigravity`, and `cursor` register by default while `claude-acp` and `github-copilot-acp` are opt-in compatibility adapters (shown as `[OFF · compat]` in `/acp-harnesses` unless enabled via `"optIn": true` or preserved from existing configs/credentials/overrides), tell me I can run `--configure` (or `--configure --reset` to clear saved opt-in and binary overrides) in my own interactive terminal or open `/acp-harnesses` (TUI) / Settings > ACP Harnesses (Desktop GUI, requires OpenCode >= 2.6.0) to adjust options and verify sign-in and models (including Auto / Account default for Free GitHub Copilot), and verify work/enterprise account identity directly in vendor CLI tooling before sending sensitive code.
```

## 3. Verified installer and option reference

The assistant should rely strictly on these verified **non-interactive** commands (see [Five-vendor prerequisites and official sign-in](./support.md#five-vendor-prerequisites-and-official-sign-in) for vendor CLI install links and `Node >= 22` caveats, and [Easy configuration and all options](./quickstart.md#6-easy-configuration-and-all-options) for guided CLI presets and all options).

> **AI agent & failure guardrails:**
> - **Non-interactive commands only:** Assistants use live-verified npm (`opencode plugin add hmoc-steward-acp` / `npx hmoc-steward-acp`), or clone + run local `scripts/install.sh` / `scripts/install.ps1` (or inspect the raw script before running), or manual clone + `node bin/hmoc-steward-acp.mjs --spec ...`. **Never pass `--configure` in a non-TTY agent shell** — `--configure` is an opt-in interactive TTY menu for human terminals and fails closed in non-TTY/CI shells so scripts never hang.
> - **WSL / OpenCode server environment:** Diagnose and wire inside the OpenCode server's own runtime environment (for example inside WSL matching the server checkout and `PATH`, never mixing Windows `PATH` with a WSL server).
> - **Stop without rewiring on failure:** If cloning or `bun scripts/build-npm.ts` fails — or `dist/tui.js` is missing — stop without modifying any existing working `opencode.json` registration.
> - **Preserve disable selectors:** Keep existing disable selectors (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`). Never assume an unpublished version is live on npm; verify `npm view hmoc-steward-acp version` before running npm commands.

### 1-command GitHub bootstrap (clone + local script for agents, or inspect raw script first)

For autonomous agents, prefer cloning the repository first and running the local script (`scripts/install.sh` / `scripts/install.ps1`) or inspecting the raw script ([install.sh](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.sh) / [install.ps1](https://github.com/shynlee04/hmoc-steward-acp/blob/main/scripts/install.ps1)) before executing it locally. Requires `git`, `Bun >= 1.3.0`, and `Node.js >= 20` (no Bun? use the npm path below). Choose **one** mutually exclusive scope:

- **macOS / Linux / WSL — global scope** (human terminal one-liner, or clone and run `bash ~/.local/share/hmoc-steward-acp/scripts/install.sh --dir ~/.local/share/hmoc-steward-acp`):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash
  ```
- **macOS / Linux / WSL — project scope** (wires resolved project config — `opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.sh | bash -s -- --project /path/to/repo
  ```
- **Windows PowerShell — global scope** (human terminal one-liner, or clone and run `& "$env:LOCALAPPDATA\hmoc-steward-acp\scripts\install.ps1" -InstallDir "$env:LOCALAPPDATA\hmoc-steward-acp"`):
  ```powershell
  irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex
  ```
- **Windows PowerShell — project scope** (session-safe, cleans up `HMOC_PROJECT_DIR` automatically):
  ```powershell
  try { $env:HMOC_PROJECT_DIR="C:\path\to\repo"; irm https://raw.githubusercontent.com/shynlee04/hmoc-steward-acp/main/scripts/install.ps1 | iex } finally { Remove-Item Env:HMOC_PROJECT_DIR -ErrorAction SilentlyContinue }
  ```

### Manual clone-and-build and read-only diagnosis (inspect every step)

Read-only diagnosis on an existing checkout (no build or config writes; proves neither `dist/tui.js` nor auth):

- Global scope:
  ```bash
  node bin/hmoc-steward-acp.mjs --check        # OpenCode V2, Harnesses, and resolved global target config
  node bin/hmoc-steward-acp.mjs --diagnostics  # redacted diagnostic report (add --json for JSON)
  ```
- Project scope (keep `--project` on every project-scoped command):
  ```bash
  node bin/hmoc-steward-acp.mjs --check --project /path/to/repo        # OpenCode V2, Harnesses, and resolved project config
  node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo  # redacted report for that project scope
  ```

Fresh source clone and build `dist/tui.js` (POSIX):

```bash
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

Choose **one** scope to wire (mutually exclusive):

- **Global source scope:**
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)"
  ```
  Confirmed missing-all deferral (global scope only):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force
  ```
- **Project source scope** (wires resolved project config — `opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo
  ```
  Confirmed missing-all deferral (preserves `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

**Windows PowerShell — manual clone, build, and choose one scope:**

```powershell
git clone --depth 1 https://github.com/shynlee04/hmoc-steward-acp.git "$env:LOCALAPPDATA\hmoc-steward-acp"
Set-Location "$env:LOCALAPPDATA\hmoc-steward-acp"
bun install --frozen-lockfile
bun scripts/build-npm.ts
```

- Global scope (PowerShell):
  ```powershell
  node bin/hmoc-steward-acp.mjs --spec (Get-Location).Path
  ```
- Project scope (PowerShell, preserving `--project` on check, diagnostics, wiring, and confirmed missing-all `--force`):
  ```powershell
  node bin/hmoc-steward-acp.mjs --check --project "C:\path\to\repo"
  node bin/hmoc-steward-acp.mjs --spec (Get-Location).Path --project "C:\path\to\repo"
  ```

### npm registry install (fast, no Bun required — verify live version first)

Stable and synced with GitHub releases via the release workflow (requires `Node.js >= 20`). Do not use `opencode plugin add github:...` (OpenCode's embedded installer fails on git-dependency build prep) or bare `npx github:...` (blocked by npm 12 `allow-git=none`). Verify the live npm version first:

```bash
npm view hmoc-steward-acp version
opencode plugin add hmoc-steward-acp
```

- **Global npm scope:**
  ```bash
  npx hmoc-steward-acp --check
  npx hmoc-steward-acp --diagnostics
  npx hmoc-steward-acp
  ```
  Confirmed missing-all deferral (global scope only):
  ```bash
  npx hmoc-steward-acp --force
  ```
- **Project npm scope** (preserves `--project` on every command):
  ```bash
  npx hmoc-steward-acp --check --project /path/to/repo
  npx hmoc-steward-acp --diagnostics --project /path/to/repo
  npx hmoc-steward-acp --project /path/to/repo
  ```
  Confirmed missing-all deferral (preserves `--project`):
  ```bash
  npx hmoc-steward-acp --project /path/to/repo --force
  ```

Supported flags: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--configure [--reset]` (human interactive TTY only — never run inside a non-TTY agent shell; `--reset` clears saved `optIn` and binary overrides and requires `--configure`), `--check`, `--diagnostics [--json]`, `--force`, and `--version`.

When an executable override, bridge mode, compatibility adapter `optIn`, or deny policy is required, configure only active keys inside `opencode.json` (see [Easy configuration and all options](./quickstart.md#6-easy-configuration-and-all-options) for all copy-paste presets):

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
          "claude-acp": {
            "optIn": true
          }
        }
      }
    }
  ]
}
```

## 4. Safety rules and `opencode/big-pickle` privacy notice

> [!IMPORTANT]
> **Data privacy notice for free `opencode/big-pickle` endpoints:** If you drive your setup or coding session with the free no-login `opencode/big-pickle` model, prompts, file context, and completions may be logged and retained by the endpoint provider for model evaluation and training. Do **not** submit confidential, proprietary, regulated, or secret source code, customer data, or credentials while using `opencode/big-pickle`.

- Never paste API keys, OAuth tokens, or passwords into `opencode.json` plugin options.
- Sign in through each Harness's official flow (`devin auth login`, `agy`, `claude auth login`, `grok login` / `cursor-agent login`, or GitHub Copilot OAuth) or via `/acp-harnesses` and OpenCode `/connect`.

## 5. Related guides

- Step-by-step installation, easy configuration, and first delegated turn: [Quickstart tutorial](./quickstart.md) ([Vietnamese](./quickstart.vi.md))
- Daily behavior, child sessions, permissions, and options: [Operations guide](./operations.md) ([Vietnamese](./operations.vi.md))
- Troubleshooting, `--diagnostics`, and safety boundaries: [Support and safety reference](./support.md) ([Vietnamese](./support.vi.md))
- Overview and security model: [README](../README.md) · [Security](../SECURITY.md)
