# Agent-assisted onboarding guide

English is canonical. See also the [Vietnamese agent-assisted onboarding guide](./agent-install.vi.md).

Use this guide when you want an AI coding assistant—or a quick copy-paste prompt inside OpenCode—to check prerequisites, install `hmoc-steward-acp`, wire `opencode.json`, and verify your Harness setup safely. Documentation for `0.9.0`.

## 1. Option A: Drop in the onboarding skill

If your assistant supports `SKILL.md` skills, copy [skills/hmoc-steward-acp-onboarding/SKILL.md](../skills/hmoc-steward-acp-onboarding/SKILL.md) into your personal or project skills directory (for example `.opencode/skills/hmoc-steward-acp-onboarding/SKILL.md`). Then ask your assistant to set up `hmoc-steward-acp`.

## 2. Option B: Copy-paste setup prompt

If you are starting from a fresh assistant session without installing the skill file, paste this prompt verbatim:

```text
Help me install and verify hmoc-steward-acp (v0.9.0 from GitHub) for OpenCode V2 using only verified commands and flags:
1. Clone tag `v0.9.0` from `https://github.com/shynlee04/hmoc-steward-acp.git` into `~/.local/share/hmoc-steward-acp` (or `$env:LOCALAPPDATA\hmoc-steward-acp` on Windows), run `bun install --frozen-lockfile` and `bun scripts/build-npm.ts`.
2. Run `node bin/hmoc-steward-acp.mjs --check` first (read-only) and summarize my OpenCode V2 version and which of the five Harnesses (`devin`, `antigravity`, `claude-acp`, `cursor` / Grok Build, `github-copilot`) were detected. If a compatibility conflict appears, also run `node bin/hmoc-steward-acp.mjs --diagnostics` for a redacted summary (or `hmoc_steward_doctor` / `/acp-doctor` once loaded in OpenCode).
3. Ask whether I want a global install (`node bin/hmoc-steward-acp.mjs --spec "$(pwd)"`) or a project-local install (`node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo`), and pass `--force` only if I confirm wiring before installing a Harness CLI. Replace any older `hmoc-steward-acp` entry instead of adding a duplicate.
4. Never write API keys, tokens, or retired keys (such as permission-bypass or model/thinking keys) into `opencode.json`. Inside `plugins[].options.harnesses.<id>`, active keys are `bin`, `bridge` (`boolean | "same-provider" | "same-provider-auto"`), and `runtimeVariant` (`"cli" | "language-server"`); top-level `granularDenyPolicy` accepts `"explicit-only"` (default) or `"persist-plain-reject"`.
5. After wiring, remind me to reload OpenCode configuration and open `/acp-harnesses` (TUI) or Settings > ACP Harnesses (Desktop GUI, requires OpenCode >= 2.6.0) to verify sign-in and models (including Auto / Account default for Free GitHub Copilot).
```

## 3. Verified installer and option reference

The assistant should rely strictly on these verified GitHub clone, build, and installer commands:

```bash
git clone --depth 1 --branch v0.9.0 https://github.com/shynlee04/hmoc-steward-acp.git ~/.local/share/hmoc-steward-acp
cd ~/.local/share/hmoc-steward-acp
bun install --frozen-lockfile
bun scripts/build-npm.ts

node bin/hmoc-steward-acp.mjs --check                                  # read-only check of OpenCode V2 and Harness binaries
node bin/hmoc-steward-acp.mjs --diagnostics                            # redacted diagnostic report (add --json for JSON)
node bin/hmoc-steward-acp.mjs --spec "$(pwd)"                          # verify prerequisites and wire global opencode.json
node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project /path/to/repo  # wire <repo>/opencode.json
node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --force                  # wire opencode.json even when no Harness CLI is detected yet
```

Supported flags: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--check`, `--diagnostics [--json]`, `--force`, and `--version`.

When an executable override or bridge mode is required, configure only active keys inside `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/hmoc-steward-acp",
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
