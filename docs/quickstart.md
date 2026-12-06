# Quickstart tutorial

English is canonical. The [Vietnamese quickstart snapshot](./quickstart.vi.md) is not kept in sync.

This tutorial takes you from an OpenCode V2 installation to your first Harness turn with `hmoc-steward-acp`: pick a `devin`, `antigravity`, `claude-acp`, `cursor`, or `github-copilot-acp` model, then hand one task to it.

---

## 1. Check prerequisites per Harness

You need an OpenCode V2 host that provides the plugin API this package uses. `opencode --version` must report a version inside the `@opencode/plugin` peer interval `>=2.1.4 <3`; the development baseline is OpenCode `2.4.5`. The plugin refuses to register when a required host contract is missing, and it names the missing contract. Run `npx hmoc-steward-acp --check` to verify OpenCode V2 and Harness prerequisites without modifying any files.

You can configure any subset of the five supported Harnesses together. Each Harness has an `acpBinary` (the ACP stdio server that serves model turns) and, where applicable, an optional `cliCompanion` (the vendor's terminal CLI):

| Harness | Provider ID | Required `acpBinary` | Optional `cliCompanion` | Authentication |
|---|---|---|---|---|
| **Devin** | `devin` | `devin` on `PATH` (or `DEVIN_BIN` / `harnesses.devin.bin`); launched as `devin acp` | The same CLI | `devin auth login` |
| **Antigravity** | `antigravity` | `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy` on `PATH` or standard home locations (`~/.local/bin/agy`, Windows equivalents, launched as `agy acp` by default), then verified managed `agy_acp_server.par` (macOS) or `agy_acp_server.exe` (Windows) `1.4.3` fallback when `agy` is absent (Linux offers a `1.5.2` archive-only download without measured member digests; configure `AGY_ACP_BIN` / `harnesses.antigravity.bin` there) | `agy` (also the default `acpBinary` via `agy acp`; tracked independently from managed `1.4.3`) | Antigravity CLI sign-in or the ACP server's own `authenticate` flow; the plugin never signs you in automatically |
| **Claude Agent ACP** | `claude-acp` | `CLAUDE_ACP_BIN` (or `CLAUDE_CODE_ACP`), then `harnesses["claude-acp"].bin`, then `claude-agent-acp` on `PATH` / `~/.local/bin/claude-agent-acp`, or pinned `npx -y @agentclientprotocol/claude-agent-acp@0.114.0` fallback | Vendor CLI | `claude auth login` or harness-scoped `ANTHROPIC_API_KEY` |
| **Cursor** | `cursor` | `CURSOR_AGENT_BIN`, then `harnesses.cursor.bin`, then local `cursor-agent` (`PATH` or `~/.local/bin/cursor-agent`) launched as `cursor-agent acp` (no unverified auto-download; `2026.12.02`) | The same CLI | `cursor-agent login` or harness-scoped `CURSOR_API_KEY` |
| **GitHub Copilot** | `github-copilot` | `COPILOT_ACP_BIN`, then `harnesses["github-copilot"].bin`, then local `copilot` (`--acp`) or pinned `npx` fallback (`@github/copilot@1.0.119`, or `@github/copilot-language-server@1.576.0` with `runtimeVariant: "language-server"`) | The same CLI | GitHub Copilot OAuth or harness-scoped `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

Rules for executable resolution:

- An Antigravity-only setup works without the `devin` CLI installed.
- Antigravity tracks `acpBinary` and `cliCompanion` separately. With no explicit `AGY_ACP_BIN` or `harnesses.antigravity.bin` override, Steward prefers `agy` on `PATH` or standard home locations (`~/.local/bin/agy` and Windows equivalents) and launches `agy acp` by default, falling back to verified managed `agy_acp_server.{par,exe}` (`1.4.3`) only when `agy` is absent. Existing pinned bindings keep their recorded `harnessPolicy.acpBinary` rather than switching silently.
- An explicit override must name an existing executable, or a command that resolves on `PATH`. A selected candidate that does not resolve fails alone; the plugin does not fall back to another one.

---

## 2. Install hmoc-steward-acp

Documentation for `0.7.0`. Install it through OpenCode, or wire it with the shipped installer (`npx hmoc-steward-acp`). This command adds it globally:

```bash
opencode plugin add hmoc-steward-acp@0.7.0
```

You can also run `npx hmoc-steward-acp` (global scope) or `npx hmoc-steward-acp --project .` (project scope) to check prerequisites and wire `opencode.json` automatically, or `npx hmoc-steward-acp --check` for a read-only prerequisite check.

For a manual project-only install, add `"hmoc-steward-acp@0.7.0"` to `plugins` in `<repo>/opencode.json` instead. Global configuration lives at `~/.config/opencode/opencode.json`. Keep other plugins and settings, and replace an older entry when you upgrade instead of adding a duplicate.

---

## 3. First run with the free opencode/big-pickle model

If you are new to OpenCode V2 and have not connected a paid model provider yet, you can drive the main session with OpenCode's free no-login model (`opencode/big-pickle`) and still hand child turns to a Harness model.

> [!IMPORTANT]
> **Data privacy notice for free `opencode/big-pickle` endpoints:** Prompts, file context, and completions sent through the free no-login `opencode/big-pickle` model may be logged and retained by the endpoint provider to evaluate and train models. Do **not** submit confidential, proprietary, regulated, or secret source code, customer data, or credentials while using `opencode/big-pickle`. Switch your OpenCode host model to a private or enterprise-governed provider before working with sensitive repositories.

---

## 4. Pick a Harness model

At plugin load, and before the first model prompt, the plugin runs a bounded startup discovery for each Harness: one `session/new`, zero `session/prompt` frames, no task and no sign-in. A successful run writes `catalog-evidence/<harnessId>`, and the observed model and effort rows appear in the provider catalog.

1. Open the model picker in the OpenCode TUI.
2. Pick `devin`, `antigravity`, `claude-acp`, `cursor`, or `github-copilot-acp`, then a model under it. The row id is the vendor's own id, so a selection looks like `devin/swe-2-high`, `antigravity/<model>`, `claude-acp/<model>`, `cursor/<model>`, or `github-copilot-acp/<model>`.
3. When the row carries effort variants, select the variant you want: `devin/swe-2-high#max` names the `max` effort of that model.
4. If you do not want to choose a concrete model, pick `nd-delegate` under either provider. That is the **Foreign-default route**: the foreign session keeps its own default, and the plugin claims nothing about the concrete model.

Startup discovery sends no prompt and costs no model turn. It skips a Harness whose recorded state is signed out, and it records a diagnostic receipt instead of publishing rows when the probe fails or times out. Set `HMOC_STEWARD_STARTUP_DISCOVERY=off` to skip discovery for one process. Without catalog evidence, each provider publishes only the foreign-default route.

A child session starts with the model its call named. Continue that conversation with its `sessionID` instead of starting a new child with a different model.

---

## 5. Delegate your first task

Ask your OpenCode agent to call the builtin `subagent` tool, pinned to a Harness agent:

```text
Call subagent with agent "devin-delegate", description "Audit retry logic",
and prompt "Check src/acp.ts for error handling edge cases". Run it in the
foreground and summarize what it found.
```

- The child runs in a genuine native Devin session. Its transcript, tool parts and permission cards appear in OpenCode, and the foreign session stays on the Devin side.
- Add `background: true` to start the child and keep working; the host notifies you when it finishes.
- Pass the returned `sessionID` to continue that same child conversation. The driver resumes the bound foreign session through `session/load` when the Harness advertises it.
- Use `agent: "antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, or `"github-copilot-delegate"` for the other active Harnesses. To pin a model, add `model: "devin/swe-2-high#max"` with an id the provider advertises.

Cancelling the turn sends `session/cancel` to the bound foreign session and waits for settlement. The builtin `subagent` tool itself is unchanged: ordinary OpenCode agents still use it exactly as before.

---

## 6. Set an executable path when the default is wrong

If the Harness executable is not where the plugin looks, set its path in `opencode.json`. Devin prefers `harnesses.devin.bin` over `DEVIN_BIN`; Antigravity checks `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy` on `PATH` or standard home locations (`~/.local/bin/agy`, Windows equivalents) as `agy acp`, and falls back to verified managed `agy_acp_server.{par,exe}` (`1.4.3`) only when no explicit override is set and `agy` is absent.

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "antigravity": {
            "bin": "/opt/antigravity-acp/agy_acp_server.par"
          }
        }
      }
    }
  ]
}
```

A project can also set `"bridge"` (`boolean | "same-provider" | "same-provider-auto"`, defaulting to `true` cross-provider bridging when omitted) on a Harness to control whether that session may call back into OpenCode through the builtin `subagent` tool with the `delegate` capability only (`"same-provider"` and `"same-provider-auto"` restrict targets to `"self"` and same-provider agents, and `false` acts as an explicit kill-switch). On `github-copilot`, `"runtimeVariant"` selects `"cli"` (default `@github/copilot@1.0.119`) vs `"language-server"` (`@github/copilot-language-server@1.576.0`).

Model and effort are not plugin options. Inside `harnesses.<id>`, `bin`, `bridge`, and `runtimeVariant` are active options; the retired `models` key logs a startup warning and is ignored, legacy `harnesses.claude` warns and maps to `harnesses["claude-acp"]`, and any other unknown key refuses the plugin load by name. Select the model in OpenCode instead.

---

## 7. Next steps and related guides

- Startup discovery, model selection, child sessions and permissions: [Operations guide](./operations.md) ([Vietnamese snapshot](./operations.vi.md))
- Failures, authentication, recovery and platform limits: [Support and safety reference](./support.md) ([Vietnamese snapshot](./support.vi.md))
- Repository overview and project documents: [README.md](../README.md), [PROJECT.md](../PROJECT.md), [ROADMAP.md](../ROADMAP.md), [GLOSSARY.md](../GLOSSARY.md), [SECURITY.md](../SECURITY.md)
