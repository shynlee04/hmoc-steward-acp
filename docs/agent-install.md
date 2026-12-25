# Agent-assisted onboarding guide

English is canonical. See also the [Vietnamese agent-assisted onboarding guide](./agent-install.vi.md).

Use this guide when you want an AI coding assistant—or a quick copy-paste prompt inside OpenCode—to check prerequisites, install `hmoc-steward-acp`, wire `opencode.json`, and verify your Harness setup safely. Documentation tracks the live GitHub `main` branch.

## 1. Option A: Drop in the onboarding skill

If your assistant supports `SKILL.md` skills, copy [skills/hmoc-steward-acp-onboarding/SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md) into your personal or project skills directory (for example `.opencode/skills/hmoc-steward-acp-onboarding/SKILL.md`). Then ask your assistant to set up `hmoc-steward-acp`.

## 2. Option B: Copy-paste setup prompt

If you are starting from a fresh assistant session without installing the skill file, paste this prompt verbatim:

```text
Help me install and verify hmoc-steward-acp (GitHub source main first, or live-verified npm) for OpenCode V2 using only verified commands and flags:
1. Run diagnosis and wiring inside the OpenCode server's own runtime environment (for example inside WSL matching the server's checkout and PATH; never mix Windows PATH with a WSL OpenCode server). Never install an unverified npm version pin; check `npm view hmoc-steward-acp version` first if using npm.
2. If I already have a local hmoc-steward-acp checkout, diagnose read-only first without cloning, building, or editing config: run `node bin/hmoc-steward-acp.mjs --check --project /path/to/repo` (or `--check` for global scope) and summarize my OpenCode V2 version, resolved target config path, and which of the five Harnesses (`devin`, `antigravity`, `claude-acp`, `cursor` / Grok Build, `github-copilot`) were detected (remember `--check` alone proves neither `dist/tui.js` presence nor authentication). If a compatibility conflict appears, also run `node bin/hmoc-steward-acp.mjs --diagnostics --project /path/to/repo` (or `--diagnostics` for global scope) for a redacted summary (or `hmoc_steward_doctor` / `/acp-doctor` once loaded in OpenCode).
3. For a fresh primary GitHub source install, clone `https://github.com/shynlee04/hmoc-steward-acp.git` into `~/.local/share/hmoc-steward-acp` (or `$env:LOCALAPPDATA\hmoc-steward-acp` on Windows PowerShell), run `bun install --frozen-lockfile` and `bun scripts/build-npm.ts` (requires `git`, `Bun >= 1.3.0`, `Node.js >= 20`; npm Claude ACP / Copilot CLI routes require `Node >= 22`, see `docs/support.md#five-vendor-prerequisites-and-official-sign-in`), and wire one scope with `node bin/hmoc-steward-acp.mjs --spec "$(pwd)"` (global) or `--spec "$(pwd)" --project /path/to/repo` (project; use `--spec (Get-Location).Path` on Windows PowerShell). If cloning or building fails—or `dist/tui.js` is missing—stop without modifying any existing working `opencode.json` registration. Only use unpinned npm (`opencode plugin add hmoc-steward-acp` or `npx hmoc-steward-acp`) after confirming the live published version via `npm view hmoc-steward-acp version`.
4. Exit code `2` has three distinct causes (conflicting `runtimeVariant`, invalid explicit override, or missing all five Harnesses); pass `--force` only on the missing-all cause, only with my explicit confirmation, and always preserve `--project` when wiring a project. Replace any older `hmoc-steward-acp` entry instead of adding a duplicate, and preserve existing disable selectors (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`).
5. Never write API keys, tokens, or retired keys (such as permission-bypass or model/thinking keys) into `opencode.json`. Inside `plugins[].options.harnesses.<id>`, active keys are `bin`, `bridge` (`boolean | "same-provider" | "same-provider-auto"`), and `runtimeVariant` (`"cli" | "language-server"`); top-level `granularDenyPolicy` accepts `"explicit-only"` (default) or `"persist-plain-reject"`.
6. After wiring, remind me to reload OpenCode configuration and open `/acp-harnesses` (TUI) or Settings > ACP Harnesses (Desktop GUI, requires OpenCode >= 2.6.0) to verify sign-in and models (including Auto / Account default for Free GitHub Copilot), and verify work/enterprise account identity directly in vendor CLI tooling before sending sensitive code.
```

## 3. Verified installer and option reference

The assistant should rely strictly on these verified read-only diagnosis, primary GitHub source clone/build, secondary live-verified npm, and mutually exclusive global vs. project wiring commands (see [Five-vendor prerequisites and official sign-in](./support.md#five-vendor-prerequisites-and-official-sign-in) for vendor CLI install links and `Node >= 22` caveats).

> **Environment & failure guardrails:** Run inside the OpenCode server's own runtime environment (for example inside WSL matching the server checkout and `PATH`, never mixing Windows `PATH` with a WSL server). If cloning or `bun scripts/build-npm.ts` fails—or `dist/tui.js` is missing—stop without modifying any existing working `opencode.json` registration. Preserve existing disable selectors (`"-hmoc-steward-acp"` / `"-hivemind-steward-oc-devin"`). Never assume an unpublished version is live on npm; verify `npm view hmoc-steward-acp version` before running npm install commands.

**Primary install — existing local checkout or fresh GitHub source clone (`main`):**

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
- **Project source scope** (wires the resolved project config—`opencode.json` or existing `.opencode/opencode.jsonc` / `.opencode/opencode.json`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo
  ```
  Confirmed missing-all deferral (preserves `--project`):
  ```bash
  node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo --force
  ```

**Windows PowerShell — clone, build, and choose one scope:**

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

**Secondary option — npm registry (verify live version online first):**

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

Supported flags: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--check`, `--diagnostics [--json]`, `--force`, and `--version`.

When an executable override or bridge mode is required, configure only active keys inside `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "devin": {
            "bin": "devin",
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

## 4. Safety rules and `opencode/big-pickle` privacy notice

> [!IMPORTANT]
> **Data privacy notice for free `opencode/big-pickle` endpoints:** If you drive your setup or coding session with the free no-login `opencode/big-pickle` model, prompts, file context, and completions may be logged and retained by the endpoint provider for model evaluation and training. Do **not** submit confidential, proprietary, regulated, or secret source code, customer data, or credentials while using `opencode/big-pickle`.

- Never paste API keys, OAuth tokens, or passwords into `opencode.json` plugin options.
- Sign in through each Harness's official flow (`devin auth login`, `agy`, `claude auth login`, `grok login` / `cursor-agent login`, or GitHub Copilot OAuth) or via `/acp-harnesses` and OpenCode `/connect`.

## 5. Related guides

- Step-by-step installation and first delegated turn: [Quickstart tutorial](./quickstart.md) ([Vietnamese](./quickstart.vi.md))
- Daily behavior, child sessions, permissions, and options: [Operations guide](./operations.md) ([Vietnamese](./operations.vi.md))
- Troubleshooting, `--diagnostics`, and safety boundaries: [Support and safety reference](./support.md) ([Vietnamese](./support.vi.md))
- Overview and security model: [README](../README.md) · [Security](../SECURITY.md)
