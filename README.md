<div align="center">

# hmoc-steward-acp

**Run Devin, Antigravity, Claude Agent ACP, Cursor / Grok Build, and GitHub Copilot as first-class providers inside OpenCode V2.**

<p>
  <strong>English</strong> · <a href="./docs/README.vi.md">Vietnamese</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/hmoc-steward-acp"><img src="https://img.shields.io/badge/npm-0.9.0-CB3837?style=for-the-badge&logo=npm&logoColor=white" alt="npm version 0.9.0" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563EB?style=for-the-badge" alt="MIT License" /></a>
  <a href="https://opencode.ai"><img src="https://img.shields.io/badge/OpenCode_V2-%3E%3D2.1.4_%3C3-111827?style=for-the-badge" alt="OpenCode V2 compatible" /></a>
  <a href="https://www.youtube.com/@Elecosys"><img src="https://img.shields.io/badge/YouTube-%40Elecosys-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="YouTube @Elecosys" /></a>
  <a href="https://ko-fi.com/shynlee04"><img src="https://img.shields.io/badge/Ko--fi-Support-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white" alt="Support on Ko-fi" /></a>
  <a href="https://buymeacoffee.com/shynlee04l"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-Donate-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Donate on Buy Me a Coffee" /></a>
</p>

</div>

`hmoc-steward-acp` turns five ACP coding agents — **Devin**, **Antigravity**, **Claude Agent ACP**, **Cursor / Grok Build**, and **GitHub Copilot** — into native OpenCode V2 providers across macOS, Linux, WSL, and Windows. Pick any Harness model directly in OpenCode or delegate tasks to child sessions while OpenCode keeps your transcripts, diffs, tool outputs, and permission approvals in one place.

> **Language:** English is canonical ([Vietnamese](./docs/README.vi.md)). Documentation for `0.9.0`.

## Quick install

Install globally with OpenCode:

```bash
opencode plugin add hmoc-steward-acp@0.9.0
```

Or run the bundled installer to verify OpenCode V2 and Harness executables, inspect diagnostics, and write `opencode.json`:

```bash
npx hmoc-steward-acp                 # check prerequisites and wire global opencode.json
npx hmoc-steward-acp --project .     # wire <dir>/opencode.json for the current project
npx hmoc-steward-acp --check         # read-only prerequisite and version report
npx hmoc-steward-acp --diagnostics   # redacted diagnostic report (add --json for JSON)
```

Useful installer flags: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--check`, `--diagnostics [--json]`, `--force` (wire `opencode.json` even when no Harness CLI is detected yet), and `--version`. For manual project wiring, add `"hmoc-steward-acp@0.9.0"` to the `plugins` array in `<repo>/opencode.json`.

New to OpenCode or setting up with an AI assistant? Follow the [Agent-assisted onboarding guide](./docs/agent-install.md) or load [skills/hmoc-steward-acp-onboarding/SKILL.md](./skills/hmoc-steward-acp-onboarding/SKILL.md) into your assistant.

## Key features

### 1. Five first-class ACP Harnesses

Each active Harness registers as an OpenCode provider with isolated environment overrides and vendor-native sign-in:

| Harness | OpenCode provider | Delegate agent | Executable resolution order | Sign-in |
|---|---|---|---|---|
| **Devin** | `devin` | `devin-delegate` | `harnesses.devin.bin`, then `DEVIN_BIN`, then `devin acp` (`PATH` / standard install paths) | `devin auth login` or `WINDSURF_API_KEY` |
| **Antigravity** | `antigravity` | `antigravity-delegate` | `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy acp`, then verified managed `1.4.3` `agy_acp_server.par` (macOS) / `agy_acp_server.exe` (Windows) fallback (on Linux, install `agy` or set `AGY_ACP_BIN` / `harnesses.antigravity.bin`) | `agy` sign-in, ACP `authenticate`, `/connect`, or `GEMINI_API_KEY` |
| **Claude Agent ACP** | `claude-acp` | `claude-acp-delegate` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, then `harnesses["claude-acp"].bin`, then `claude-agent-acp`, or pinned `npx -y @agentclientprotocol/claude-agent-acp@0.118.1` | `claude auth login` or `ANTHROPIC_API_KEY` |
| **Cursor / Grok Build** | `cursor` | `cursor-delegate` | `CURSOR_AGENT_BIN` / `GROK_AGENT_BIN`, then `harnesses.cursor.bin` (aliases `harnesses["grok-build"]`, `harnesses.grok`), then verified local `cursor-agent`, `agent`, `grok`, or `~/.grok/bin/agent-host` (`2026.12.10` / unified Grok Build, no unverified auto-download) | `grok login`, `cursor-agent login`, `XAI_API_KEY`, or `CURSOR_API_KEY` |
| **GitHub Copilot** | `github-copilot-acp` | `github-copilot-delegate` | `COPILOT_ACP_BIN`, then `harnesses["github-copilot"].bin`, then `copilot --acp` (or `copilot-language-server --acp` with `runtimeVariant: "language-server"`) or pinned `npx` (`@github/copilot@1.0.129` / `@github/copilot-language-server@1.582.0`) | GitHub Copilot OAuth or `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

> **Built-in `google-ai-plan` vs Steward `antigravity/*`:** OpenCode's native `google-ai-plan` pilot connects an eligible Google AI Ultra plan to Gemini models with zero plugin setup under Google's [Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services). Use Steward's `antigravity/*` when you want OpenCode to drive your local Antigravity CLI or ACP server and expose whatever models it advertises, noting that consumer Antigravity CLI accounts allow Interactions data collection unless opted out in settings (business, Workspace, and GCP terms differ). See [Google AI Ultra vs Antigravity](./docs/support.md#google-ai-ultra-vs-antigravity), [OpenCode Providers](https://opencode.ai/docs/providers/#google), and the [Antigravity CLI documentation repository](https://github.com/google-antigravity/antigravity-cli).

### 2. Zero-setup startup discovery and honest model catalogs

- **No setup wizard or probe prompts:** At plugin load, `hmoc-steward-acp` runs a bounded startup discovery (`session/new` with zero `session/prompt` frames and no silent sign-in) and publishes only the models and effort variants each Harness actually advertises.
- **Exact effort variants:** Select `provider/model` or `provider/model#variant` (such as `devin/swe-2-high#max`) directly in the OpenCode model picker.
- **Honest default routes (`nd-delegate`):** When concrete models are discovered, `nd-delegate` is deprecated from pickers while remaining resolvable for explicit refs. When no live catalog is cached, it stays active as **Foreign-default route**, and on verified zero-model sessions such as Free GitHub Copilot `1.0.129`, the picker displays **"Auto / Account default"** (`nd-delegate`) without fabricating vendor model IDs.
- **Per-process bypass:** Set `HMOC_STEWARD_STARTUP_DISCOVERY=off` to skip startup discovery for a single process.

### 3. Whole-session models and native `subagent` delegation

- **Whole-session mode:** Choose `devin/<model>`, `antigravity/<model>`, `claude-acp/<model>`, `cursor/<model>`, or `github-copilot-acp/<model>` in the model picker to run every turn in that session on that Harness.
- **Child-session mode:** Ask your agent to call OpenCode's builtin `subagent` tool with `agent: "devin-delegate"`, `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, or `"github-copilot-delegate"`, optional `model`, and optional `background: true`.
- **Continue and cancel cleanly:** Pass the returned `sessionID` to resume a child conversation through `session/load` when supported. Aborting a turn sends `session/cancel` to the bound foreign session and waits for settlement.

### 4. Multi-account `/connect`, compaction, and restart continuity

- **Native account sync:** Accounts signed in through OpenCode `/connect` stay synchronized with Steward's provider UI without manual credential copying, with isolated per-account directories (including `GROK_HOME` and Windows `APPDATA`/`LOCALAPPDATA`).
- **Transcript ownership:** OpenCode owns your conversation transcript, diffs, tool parts, and checkpoints.
- **Compaction and restarts:** Running `/compact` or restarting OpenCode keeps bound sessions resumable, preserves active agent permissions, and rotates cleanly onto fresh foreign sessions when needed without losing context.

### 5. Native TUI and Desktop GUI management

- **TUI command:** Run `/acp-harnesses` (aliases `/harnesses` and `/acp`, command `steward.acp.harnesses`).
- **Desktop GUI:** Open **Settings** > **ACP Harnesses** (or run `/acp-harnesses`). The Psychoscript Desktop/Web GUI plugin (`gui/plugin.toml`, contract `1.22`) requires OpenCode `>= 2.6.0`, while server and TUI stay compatible across OpenCode V2 `>=2.1.4 <3`.
- **Per-project options in `opencode.json`:** Configure explicit binary paths, subagent callback bridging, and Copilot runtime variants:

```jsonc
{
  "plugins": [
    {
      "package": "hmoc-steward-acp",
      "options": {
        "harnesses": {
          "devin": {
            "bin": "devin"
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

- `harnesses.<id>.bin` sets an explicit executable path or command and fails closed without falling through if unresolved.
- `harnesses.<id>.bridge` accepts `boolean | "same-provider" | "same-provider-auto"` (default `true`, cross-provider `subagent` callbacks enabled; `"same-provider"` and `"same-provider-auto"` allow `"self"`, OpenCode native providers, and same-provider agents while refusing other foreign ACP harnesses; `false` disables callbacks).
- `harnesses.<id>.runtimeVariant` accepts `"cli"` or `"language-server"` for `github-copilot`.
- Top-level `granularDenyPolicy` accepts `"explicit-only"` (default: plain rejections are one-time and not auto-persisted) or `"persist-plain-reject"` (opt-in persistence for plain rejections). Declarative `opencode.json(c)` options take per-field precedence over UI-saved KV overrides.
- Inside `harnesses.<id>`, `bin`, `bridge`, and `runtimeVariant` are active options. `harnesses.claude` (maps to `harnesses["claude-acp"]`), `harnesses["grok-build"]`, and `harnesses.grok` (map to `harnesses.cursor`) emit a deprecation warning and map to their canonical IDs, the retired `models` key and unknown future keys log a startup warning and are ignored, and known credential-shaped keys alongside retired keys (such as permission-bypass or model/thinking keys) refuse plugin load by name.

### 6. Host-mediated permissions, per-project persistence, and diagnostics

- **OpenCode rules always govern:** Foreign `session/request_permission` prompts—including approvals from internal Harness subagents—flow through OpenCode's permission pipeline onto your active session tree, where explicit denies always win and sensitive credential paths (`.env`, `.ssh`, `.aws`) stay protected even under broad allow rules.
- **Per-project `Allow always` persistence:** Selecting **Allow always** on clean single shell commands (saved as exact literal commands without wildcards) or web fetch origins (`https://host/*`) persists in OpenCode's per-project permissions across turns and restarts while honoring OpenCode's save and auto-approval controls. Plain rejections default to one-time refusals (`granularDenyPolicy: "explicit-only"`).
- **Workspace boundaries and redacted diagnostics:** Client-side file reads and writes verify canonical `realpath` containment inside your workspace root and never expose credentials through plugin options. Inspect read-only diagnostics via `npx hmoc-steward-acp --diagnostics` (which includes a prefilled [compatibility conflict issue link](https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml) when a true host or Harness conflict is found), or inside an active OpenCode session via `hmoc_steward_doctor` and `/acp-doctor`. Read [SECURITY.md](./SECURITY.md) for the complete threat model.

## Requirements and disabling

- **OpenCode V2:** Required on `PATH` (or `~/.opencode/bin/opencode`) matching `@opencode/plugin` `>=2.1.4 <3` (tested baseline `2.6.7`; Psychoscript Desktop/Web GUI requires `>= 2.6.0`). OpenCode V1 is not supported.
- **At least one active Harness:** Resolvable via `PATH`, environment override, `harnesses.<id>.bin`, or Antigravity's verified managed `1.4.3` fallback on macOS/Windows. Pass `--force` to `npx hmoc-steward-acp` to wire `opencode.json` before installing a Harness CLI.
- **Upgrading from `<= 0.8.1`:** The plugin registration ID is now unified on `hmoc-steward-acp`. On first startup, on-disk data (`provider-secrets.json`, `accounts/`, `antigravity-acp/`, `owned-processes/`) copies once (missing files only, private modes, legacy directory left intact). Declarative `opencode.json(c)` options and OpenCode `/connect` accounts carry over automatically; because OpenCode scopes plugin KV storage by plugin ID, KV-only state (pre-`0.9.0` session bindings, cached catalogs, UI-only `/acp-harnesses` overrides, saved granular denies, and Steward-local KV account index entries) starts fresh cleanly under `hmoc-steward-acp`.

To disable the plugin without uninstalling it, exclude its plugin ID in `opencode.json` (the legacy alias `"-hivemind-steward-oc-devin"` remains supported with a deprecation warning):

```json
{ "plugins": ["-hmoc-steward-acp"] }
```

## End-user guides

- [Quickstart tutorial](./docs/quickstart.md) ([Vietnamese](./docs/quickstart.vi.md)) — prerequisites, installation, `opencode/big-pickle` privacy guidance, and your first turn
- [Operations guide](./docs/operations.md) ([Vietnamese](./docs/operations.vi.md)) — startup discovery, model selection, child sessions, permissions, and options
- [Support and safety reference](./docs/support.md) ([Vietnamese](./docs/support.vi.md)) — troubleshooting, `--diagnostics` and doctor, `google-ai-plan` vs `antigravity/*`, authentication boundaries, recovery, and platform limits
- [Agent-assisted onboarding](./docs/agent-install.md) ([Vietnamese](./docs/agent-install.vi.md)) — copy-paste setup prompt and onboarding checklist for AI assistants
- [Onboarding skill](./skills/hmoc-steward-acp-onboarding/SKILL.md) — drop-in `SKILL.md` for AI coding assistants
- [Changelog](./CHANGELOG.md) · [Security](./SECURITY.md) · [License](./LICENSE)

## Vietnamese documentation

English is canonical, and all five Vietnamese guides stay aligned with `0.9.0`:

- [Vietnamese README](./docs/README.vi.md)
- [Vietnamese Quickstart guide](./docs/quickstart.vi.md)
- [Vietnamese Operations guide](./docs/operations.vi.md)
- [Vietnamese Support and safety reference](./docs/support.vi.md)
- [Vietnamese Agent-assisted onboarding guide](./docs/agent-install.vi.md)

## Distribution and repository scope

Install `hmoc-steward-acp` from npm (`opencode plugin add hmoc-steward-acp@0.9.0` or `npx hmoc-steward-acp`). The public GitHub repository at [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) ships the cleaned runtime source, root test suite, CI checks, and end-user documentation. It is **not** open for external developer contributions or pull requests.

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
| **npm package** | [npmjs.com/package/hmoc-steward-acp](https://www.npmjs.com/package/hmoc-steward-acp) | Official npm distribution |
