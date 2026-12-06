<div align="center">

# hmoc-steward-acp

**Run Devin, Antigravity, Claude Agent ACP, Cursor, and GitHub Copilot as first-class providers inside OpenCode V2.**

<p>
  <strong>English</strong> · <a href="./docs/README.vi.md">Vietnamese</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/hmoc-steward-acp"><img src="https://img.shields.io/badge/npm-0.7.0-CB3837?style=for-the-badge&logo=npm&logoColor=white" alt="npm version 0.7.0" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563EB?style=for-the-badge" alt="MIT License" /></a>
  <a href="https://opencode.ai"><img src="https://img.shields.io/badge/OpenCode_V2-%3E%3D2.1.4_%3C3-111827?style=for-the-badge" alt="OpenCode V2 compatible" /></a>
  <a href="https://www.youtube.com/@Elecosys"><img src="https://img.shields.io/badge/YouTube-%40Elecosys-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="YouTube @Elecosys" /></a>
  <a href="https://ko-fi.com/shynlee04"><img src="https://img.shields.io/badge/Ko--fi-Support-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white" alt="Support on Ko-fi" /></a>
  <a href="https://buymeacoffee.com/shynlee04l"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-Donate-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Donate on Buy Me a Coffee" /></a>
</p>

</div>

`hmoc-steward-acp` turns five ACP coding agents — **Devin**, **Antigravity**, **Claude Agent ACP**, **Cursor**, and **GitHub Copilot** — into native OpenCode V2 providers. Pick any Harness model directly in OpenCode or delegate tasks to child sessions while OpenCode keeps your transcripts, diffs, tool outputs, and permission approvals in one place.

> **Language:** English is canonical ([Vietnamese](./docs/README.vi.md)). Documentation for `0.7.0`.

## Quick install

Install globally with OpenCode:

```bash
opencode plugin add hmoc-steward-acp@0.7.0
```

Or run the bundled installer to verify OpenCode V2 and Harness executables and write `opencode.json`:

```bash
npx hmoc-steward-acp                 # check prerequisites and wire global opencode.json
npx hmoc-steward-acp --project .     # wire <dir>/opencode.json for the current project
npx hmoc-steward-acp --check         # read-only prerequisite and version report
```

Useful installer flags: `--scope global|project`, `--project [dir]`, `--spec <spec>`, `--check`, `--force` (wire `opencode.json` even when no Harness CLI is detected yet), and `--version`. For manual project wiring, add `"hmoc-steward-acp@0.7.0"` to the `plugins` array in `<repo>/opencode.json`.

New to OpenCode or setting up with an AI assistant? Follow the [Agent-assisted onboarding guide](./docs/agent-install.md) or load [skills/hmoc-steward-acp-onboarding/SKILL.md](./skills/hmoc-steward-acp-onboarding/SKILL.md) into your assistant.

## Key features

### 1. Five first-class ACP Harnesses

Each active Harness registers as an OpenCode provider with isolated environment overrides and vendor-native sign-in:

| Harness | OpenCode provider | Delegate agent | Executable resolution order | Sign-in |
|---|---|---|---|---|
| **Devin** | `devin` | `devin-delegate` | `harnesses.devin.bin`, then `DEVIN_BIN`, then `devin acp` (`PATH` / standard install paths) | `devin auth login` |
| **Antigravity** | `antigravity` | `antigravity-delegate` | `AGY_ACP_BIN`, then `harnesses.antigravity.bin`, then `agy acp`, then verified managed `1.4.3` `agy_acp_server.par` (macOS) / `agy_acp_server.exe` (Windows) fallback (Linux offers `1.5.2` archive-only; set `AGY_ACP_BIN` or `harnesses.antigravity.bin` there) | `agy` sign-in, ACP `authenticate`, or `/connect` |
| **Claude Agent ACP** | `claude-acp` | `claude-acp-delegate` | `CLAUDE_ACP_BIN` / `CLAUDE_CODE_ACP`, then `harnesses["claude-acp"].bin`, then `claude-agent-acp`, or pinned `npx -y @agentclientprotocol/claude-agent-acp@0.114.0` | `claude auth login` or `ANTHROPIC_API_KEY` |
| **Cursor** | `cursor` | `cursor-delegate` | `CURSOR_AGENT_BIN`, then `harnesses.cursor.bin`, then verified local `cursor-agent acp` (`2026.12.02`, no unverified auto-download) | `cursor-agent login` or `CURSOR_API_KEY` |
| **GitHub Copilot** | `github-copilot-acp` | `github-copilot-delegate` | `COPILOT_ACP_BIN`, then `harnesses["github-copilot"].bin`, then `copilot --acp` (or `copilot-language-server --acp` with `runtimeVariant: "language-server"`) or pinned `npx` (`@github/copilot@1.0.119` / `@github/copilot-language-server@1.576.0`) | GitHub Copilot OAuth or `COPILOT_GITHUB_TOKEN` / `GITHUB_TOKEN` |

### 2. Zero-setup startup discovery and honest model catalogs

- **No setup wizard or probe prompts:** At plugin load, `hmoc-steward-acp` runs a bounded startup discovery (`session/new` with zero `session/prompt` frames and no silent sign-in) and publishes only the models and effort variants each Harness actually advertises.
- **Exact effort variants:** Select `provider/model` or `provider/model#variant` (such as `devin/swe-2-high#max`) directly in the OpenCode model picker.
- **Honest `nd-delegate` fallback:** Every provider exposes `nd-delegate` (the **Foreign-default route**), which lets the foreign session pick its own default model and appears as the sole row when no live catalog is cached.
- **Per-process bypass:** Set `HMOC_STEWARD_STARTUP_DISCOVERY=off` to skip startup discovery for a single process.

### 3. Whole-session models and native `subagent` delegation

- **Whole-session mode:** Choose `devin/<model>`, `antigravity/<model>`, `claude-acp/<model>`, `cursor/<model>`, or `github-copilot-acp/<model>` in the model picker to run every turn in that session on that Harness.
- **Child-session mode:** Ask your agent to call OpenCode's builtin `subagent` tool with `agent: "devin-delegate"`, `"antigravity-delegate"`, `"claude-acp-delegate"`, `"cursor-delegate"`, or `"github-copilot-delegate"`, optional `model`, and optional `background: true`.
- **Continue and cancel cleanly:** Pass the returned `sessionID` to resume a child conversation through `session/load` when supported. Aborting a turn sends `session/cancel` to the bound foreign session and waits for settlement.

### 4. Multi-account `/connect`, compaction, and restart continuity

- **Native account sync:** Accounts signed in through OpenCode `/connect` stay synchronized with Steward's provider UI without manual credential copying.
- **Transcript ownership:** OpenCode owns your conversation transcript, diffs, tool parts, and checkpoints.
- **Compaction and restarts:** Running `/compact` or restarting OpenCode keeps bound sessions resumable and rotates cleanly onto fresh foreign sessions when needed without losing context.

### 5. Native TUI and Desktop GUI management

- **TUI command:** Run `/acp-harnesses` (aliases `/harnesses` and `/acp`, command `steward.acp.harnesses`).
- **Desktop GUI:** Open **Settings** > **ACP Harnesses** (or run `/acp-harnesses`).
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
- `harnesses.<id>.bridge` accepts `boolean | "same-provider" | "same-provider-auto"` (default `true`, cross-provider `subagent` callbacks enabled; `"same-provider"` and `"same-provider-auto"` limit callbacks to `"self"` and same-provider agents; `false` disables callbacks).
- `harnesses.<id>.runtimeVariant` accepts `"cli"` or `"language-server"` for `github-copilot`.
- Inside `harnesses.<id>`, only `bin`, `bridge`, and `runtimeVariant` are active options. The retired `models` key logs a startup warning and is ignored, `harnesses.claude` warns and maps to `harnesses["claude-acp"]`, and any other unknown key refuses plugin load by name.

### 6. Host-mediated permissions and workspace containment

- **OpenCode rules always govern:** Foreign `session/request_permission` prompts flow through OpenCode's permission pipeline, where explicit denies always win and one-time approvals never escalate.
- **Workspace boundaries:** Client-side file reads and writes verify canonical `realpath` containment inside your workspace root and never expose credentials through plugin options. Read [SECURITY.md](./SECURITY.md) for the complete threat model.

## Requirements and disabling

- **OpenCode V2:** Required on `PATH` matching `@opencode/plugin` `>=2.1.4 <3` (baseline `2.4.5`). OpenCode V1 is not supported.
- **At least one active Harness:** Resolvable via `PATH`, environment override, `harnesses.<id>.bin`, or Antigravity's verified managed `1.4.3` fallback on macOS/Windows. Pass `--force` to `npx hmoc-steward-acp` to wire `opencode.json` before installing a Harness CLI.

To disable the plugin without uninstalling it, exclude its frozen plugin registration ID in `opencode.json`:

```json
{ "plugins": ["-hivemind-steward-oc-devin"] }
```

## End-user guides

- [Quickstart tutorial](./docs/quickstart.md) ([Vietnamese](./docs/quickstart.vi.md)) — prerequisites, installation, `opencode/big-pickle` privacy guidance, and your first turn
- [Operations guide](./docs/operations.md) ([Vietnamese](./docs/operations.vi.md)) — startup discovery, model selection, child sessions, permissions, and options
- [Support and safety reference](./docs/support.md) ([Vietnamese](./docs/support.vi.md)) — troubleshooting, authentication boundaries, recovery, and platform limits
- [Agent-assisted onboarding](./docs/agent-install.md) ([Vietnamese](./docs/agent-install.vi.md)) — copy-paste setup prompt and onboarding checklist for AI assistants
- [Onboarding skill](./skills/hmoc-steward-acp-onboarding/SKILL.md) — drop-in `SKILL.md` for AI coding assistants
- [Changelog](./CHANGELOG.md) · [Security](./SECURITY.md) · [License](./LICENSE)

## Vietnamese documentation

English is canonical, and all five Vietnamese guides stay aligned with `0.7.0`:

- [Vietnamese README](./docs/README.vi.md)
- [Vietnamese Quickstart guide](./docs/quickstart.vi.md)
- [Vietnamese Operations guide](./docs/operations.vi.md)
- [Vietnamese Support and safety reference](./docs/support.vi.md)
- [Vietnamese Agent-assisted onboarding guide](./docs/agent-install.vi.md)

## Distribution and repository scope

Install `hmoc-steward-acp` from npm (`opencode plugin add hmoc-steward-acp@0.7.0` or `npx hmoc-steward-acp`). The GitHub repository at [github.com/shynlee04/hmoc-steward-acp](https://github.com/shynlee04/hmoc-steward-acp) is a product distribution and end-user documentation repository. It is **not** open for external developer contributions or pull requests.

## Sponsorship, referrals, and channels

`hmoc-steward-acp` is 100% free to install and use. Every feature behaves identically with or without donations or referral sign-ups; using a referral link supports the author at no extra cost to you.

| Channel | Link | Notes |
|---|---|---|
| **Ko-fi** | [ko-fi.com/shynlee04](https://ko-fi.com/shynlee04) | Direct tip or monthly support |
| **Buy Me a Coffee** | [buymeacoffee.com/shynlee04l](https://buymeacoffee.com/shynlee04l) | Direct one-off coffee support |
| **Freebuff** *(referral)* | [freebuff.com/?ref=…](https://freebuff.com/?ref=ref-6c980d54-a29a-4270-a160-35f13e62a2ff) | Free coding agent with daily credits |
| **Zap GLM** *(referral)* | [z.ai/subscribe?ic=…](https://z.ai/subscribe?ic=LTWUT4H2RS) | GLM coding subscription |
| **YouTube channel** | [youtube.com/@Elecosys](https://www.youtube.com/@Elecosys) | Tutorials, demos, and release walkthroughs |
| **YouTube demo** | [youtu.be/tgTFweV7bLo](https://youtu.be/tgTFweV7bLo) | Product walkthrough video |
| **Project portal** | [hivemind-portal.vercel.app/vi](https://hivemind-portal.vercel.app/vi) | Official project portal |
| **npm package** | [npmjs.com/package/hmoc-steward-acp](https://www.npmjs.com/package/hmoc-steward-acp) | Official npm distribution |
