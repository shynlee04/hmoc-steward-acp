---
name: hmoc-steward-acp-onboarding
description: Install, verify, configure, and troubleshoot hmoc-steward-acp@0.7.0 in OpenCode V2 for Devin, Antigravity, Claude Agent ACP, Cursor, and GitHub Copilot.
---

# hmoc-steward-acp onboarding

Follow this workflow when helping a user install, configure, verify, or troubleshoot `hmoc-steward-acp@0.7.0` inside OpenCode V2.

## 1. Check prerequisites first (read-only)

Run the built-in prerequisite check without modifying any files:

```bash
npx hmoc-steward-acp --check
```

Interpret exit codes accurately:
- `0`: OpenCode V2 (`>=2.1.4 <3`) and at least one active Harness executable resolved.
- `1`: `opencode` is missing from `PATH` or is not a supported V2 release (V1 and V3 are unsupported). Ask the user to install or upgrade OpenCode V2 before continuing.
- `2`: OpenCode V2 is present, but none of the five Harnesses resolved (`devin`, `antigravity`, `claude-acp`, `cursor`, `github-copilot`). Ask whether the user wants to install a Harness CLI first or pass `--force` to wire `opencode.json` anyway.
- `3`: Invalid CLI flags or malformed `opencode.json` / `opencode.jsonc`.

## 2. Install and wire OpenCode configuration

Ask the user whether they want a global or project-local installation:

- **Global OpenCode install (recommended):**
  ```bash
  opencode plugin add hmoc-steward-acp@0.7.0
  ```
  Or wire `~/.config/opencode/opencode.json` with the installer:
  ```bash
  npx hmoc-steward-acp
  ```
- **Project-local install:**
  ```bash
  npx hmoc-steward-acp --project .
  ```
- **Other supported installer flags:**
  - `--scope global|project`
  - `--project [dir]` (wires `<dir>/opencode.json`)
  - `--spec <spec>` (custom package spec when requested)
  - `--force` (wire `opencode.json` even when no Harness CLI is detected)
  - `--version`

Replace any older plugin entry instead of adding a duplicate entry. Never paste API keys, tokens, or passwords into `opencode.json`.

## 3. Configure `opencode.json` plugin options safely

Only add `options.harnesses.<id>` when the user needs an explicit binary override, a non-default bridge policy, or Copilot's `runtimeVariant`:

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

Option rules:
- Allowed keys inside `harnesses.<id>`: `bin`, `bridge` (`boolean | "same-provider" | "same-provider-auto"`, default `true`), and `runtimeVariant` (`"cli" | "language-server"` for `github-copilot`).
- `harnesses.claude` is deprecated (maps to `harnesses["claude-acp"]` with a warning).
- `harnesses.<id>.models` is retired (logs a warning and is ignored).
- Any other key inside `harnesses.<id>` refuses plugin load by name.

## 4. Verify in OpenCode TUI or Desktop GUI

After wiring `opencode.json`, instruct the user to reload OpenCode configuration (`opencode reload` or **Reload configuration**) and verify:

- **TUI:** Run `/acp-harnesses` (aliases `/harnesses` and `/acp`).
- **Desktop GUI:** Open **Settings** > **ACP Harnesses**.
- **Sign-in per Harness:**
  - `devin`: `devin auth login`
  - `antigravity`: `agy` sign-in, ACP `authenticate`, or `/connect`
  - `claude-acp`: `claude auth login` or `ANTHROPIC_API_KEY`
  - `cursor`: `cursor-agent login` or `CURSOR_API_KEY`
  - `github-copilot-acp`: GitHub Copilot OAuth or `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN`

If the user is testing with the free `opencode/big-pickle` model, warn them explicitly: prompts and file context sent through `opencode/big-pickle` may be logged and retained by the endpoint provider, so they must not send proprietary, confidential, or secret code or credentials while using it.

## 5. Troubleshoot common issues

- **Provider lists only `nd-delegate`:** Verify vendor sign-in, verify the executable resolves, and confirm `HMOC_STEWARD_STARTUP_DISCOVERY` is not `off`.
- **`provider-collision` error:** Another plugin already registered that provider ID in the workspace; disable the conflicting plugin.
- **Explicit `bin` or env override fails:** Fix or remove the invalid override (`DEVIN_BIN`, `AGY_ACP_BIN`, `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, `CURSOR_AGENT_BIN`, `COPILOT_ACP_BIN`, or `harnesses.<id>.bin`), because explicit overrides never fall back.
- **Disable without uninstalling:** Add the frozen plugin ID removal selector to `opencode.json`:
  ```json
  { "plugins": ["-hivemind-steward-oc-devin"] }
  ```
